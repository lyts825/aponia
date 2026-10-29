import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { PosixLoomError, asPosixLoomError } from "./errors.js";
import { isRecord } from "./execution-request.js";
import { approvalFingerprint } from "./approvals.js";
import { inFileLane, readBoundedJson, writeAtomicJson } from "./state-files.js";
import { fileList } from "./workflow.js";
import type { JobManager } from "./jobs.js";
import { FingerprintScan } from "./file-fingerprints.js";
import type { ProjectTaskStore, ResolvedProjectTask } from "./tasks.js";
import type { PosixLoomService } from "./service.js";

export interface TaskTrigger {
  id: string; taskId: string; parameters: Record<string, string>; kind: "interval" | "watch";
  everyMs?: number; paths?: string[]; debounceMs: number; overlap: "skip" | "queue-one"; enabled: boolean;
}
export interface TriggerRecord extends TaskTrigger {
  taskFingerprint: string; nextRunAt?: string; lastRunAt?: string; lastJobId?: string;
  lastStatus?: string; error?: string; updatedAt: string;
}
export interface TriggerManagerOptions { automatic?: boolean; scanBudgetBytes?: number; scanBudgetMs?: number }
function invalid(message: string): never { throw new PosixLoomError("TRIGGER_INVALID", message); }
export function parseTrigger(value: unknown): TaskTrigger {
  if (!isRecord(value) || Object.keys(value).some((key) => !["id", "taskId", "parameters", "kind", "everyMs", "paths", "debounceMs", "overlap", "enabled"].includes(key))) invalid("Unknown trigger field");
  if (typeof value.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value.id) || typeof value.taskId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value.taskId)) invalid("Trigger and task ids must be safe identifiers");
  if (value.kind !== "interval" && value.kind !== "watch") invalid("Trigger kind must be interval or watch");
  const parameters = value.parameters ?? {};
  if (!isRecord(parameters) || Object.keys(parameters).length > 32 || Object.values(parameters).some((item) => typeof item !== "string" || item.length > 32768)) invalid("Invalid trigger parameters");
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") invalid("enabled must be boolean");
  if (value.overlap !== undefined && !["skip", "queue-one"].includes(value.overlap as string)) invalid("overlap must be skip or queue-one");
  const debounceMs = value.debounceMs ?? 1000;
  if (!Number.isSafeInteger(debounceMs) || (debounceMs as number) < 100 || (debounceMs as number) > 60000) invalid("debounceMs must be 100..60000");
  const trigger: TaskTrigger = { id: value.id, taskId: value.taskId, parameters: { ...parameters } as Record<string, string>, kind: value.kind, debounceMs: debounceMs as number, overlap: value.overlap as TaskTrigger["overlap"] ?? "skip", enabled: value.enabled as boolean ?? true };
  if (trigger.kind === "interval") {
    if (!Number.isSafeInteger(value.everyMs) || (value.everyMs as number) < 1000 || (value.everyMs as number) > 31 * 86400000 || value.paths !== undefined) invalid("Interval requires everyMs 1000..2678400000 and no paths");
    trigger.everyMs = value.everyMs as number;
  } else {
    trigger.paths = fileList(value.paths, "trigger.paths");
    if (!trigger.paths.length || value.everyMs !== undefined) invalid("Watch trigger requires explicit files and no interval");
  }
  return trigger;
}

/** Runs only while the persistent HTTP service is alive; missed intervals coalesce. */
export class TriggerManager {
  readonly path: string;
  private records: TriggerRecord[] = [];
  private jobs?: JobManager;
  private timer?: NodeJS.Timeout;
  private starting?: Promise<void>;
  private lane: Promise<unknown> = Promise.resolve();
  private ticking = false;
  private tickDone?: Promise<void>;
  private stopped = false;
  private active = new Map<string, Promise<void>>();
  private queued = new Set<string>();
  private watches = new Map<string, { fingerprint: string; due?: number }>();
  private readonly scanAbort = new AbortController();
  private nextWatch = 0;
  private lastScan = { files: 0, bytes: 0, durationMs: 0, deferred: 0 };
  scanMetrics(): Readonly<typeof this.lastScan> { return { ...this.lastScan }; }
  constructor(private service: PosixLoomService, private tasks: ProjectTaskStore, private getJobs: () => Promise<JobManager>, private readonly options: TriggerManagerOptions = {}) {
    for (const value of [options.scanBudgetBytes, options.scanBudgetMs]) if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) invalid("Scan budgets must be positive safe integers");
    const workspace = resolve(service.runtime.config.runtime.runtime.workspace);
    const hash = createHash("sha256").update(process.platform === "win32" ? workspace.toLowerCase() : workspace).digest("hex");
    this.path = join(service.runtime.config.dataRoot, "triggers", hash + ".json");
  }
  async start(): Promise<void> {
    this.starting ??= (async () => {
      const value = await inFileLane(this.path, () => readBoundedJson(this.path, 1024 * 1024), { readOnly: true, ifMissing: () => undefined });
      if (value !== undefined) {
        if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.triggers) || value.triggers.length > 128) invalid("Trigger store is invalid");
        this.records = value.triggers.map((record) => {
          if (!isRecord(record) || typeof record.taskFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(record.taskFingerprint)) invalid("Trigger fingerprint is invalid");
          const { taskFingerprint, nextRunAt, lastRunAt, lastJobId, lastStatus, error, updatedAt, ...definition } = record;
          return { ...parseTrigger(definition), taskFingerprint, nextRunAt, lastRunAt, lastJobId, lastStatus, error, updatedAt } as TriggerRecord;
        });
        if (new Set(this.records.map((record) => record.id)).size !== this.records.length) invalid("Duplicate trigger id");
        if (this.records.length) await this.activate();
      }
    })();
    return this.starting;
  }
  private async activate(): Promise<void> {
    if (this.stopped) throw new PosixLoomError("SERVER_BUSY", "Triggers are stopping");
    this.jobs ??= await this.getJobs();
    if (this.stopped) throw new PosixLoomError("SERVER_BUSY", "Triggers are stopping");
    if (!this.timer && this.options.automatic !== false) { this.timer = setInterval(() => { void this.tick().catch(() => undefined); }, 500); this.timer.unref(); }
  }
  private update<T>(operation: (records: TriggerRecord[]) => T, committed?: () => void): Promise<T> {
    const next = this.lane.then(async () => {
      // Readers and executions see only committed state while replacement is pending.
      const records = this.records.map((record) => structuredClone(record));
      const originals = new Map(records.map((record, index) => [record, this.records[index]]));
      const result = operation(records);
      await inFileLane(this.path, () => writeAtomicJson(this.path, { schemaVersion: 1, triggers: records }, 1024 * 1024));
      this.records = records.map((record) => {
        const original = originals.get(record);
        if (!original) return record;
        // Keep identity for active runs; replacing a definition deliberately gets a new one.
        for (const key of Object.keys(original)) if (!Object.hasOwn(record, key)) Reflect.deleteProperty(original, key);
        return Object.assign(original, record);
      });
      committed?.();
      return result;
    });
    // The caller receives the write failure; later updates and shutdown can still drain.
    this.lane = next.catch(() => undefined); return next;
  }
  private updateRecord(record: TriggerRecord, operation: (draft: TriggerRecord) => void): Promise<void> {
    return this.update((records) => {
      const index = this.records.indexOf(record);
      if (index >= 0) operation(records[index]);
    });
  }
  async list(): Promise<TriggerRecord[]> { await this.start(); return structuredClone(this.records); }
  async describe(value: unknown): Promise<{ trigger: TaskTrigger; task: ResolvedProjectTask; fingerprint: string }> {
    const trigger = parseTrigger(value), task = await this.tasks.resolve(trigger.taskId, trigger.parameters);
    const fingerprint = approvalFingerprint({ sessionId: "trigger", request: task });
    return { trigger, task, fingerprint };
  }
  async save(value: unknown, expectedFingerprint?: string): Promise<TriggerRecord> {
    await this.start();
    const { trigger, fingerprint } = await this.describe(value);
    if (expectedFingerprint && expectedFingerprint !== fingerprint) throw new PosixLoomError("TRIGGER_TASK_CHANGED", "Task changed after approval; review it again");
    await this.activate();
    if (trigger.paths) await this.jobs!.fingerprintFilesAsync(trigger.paths, undefined, this.scanAbort.signal);
    if (this.stopped) throw new PosixLoomError("SERVER_BUSY", "Triggers are stopping");
    return this.update((records) => {
      const index = records.findIndex((item) => item.id === trigger.id);
      if (index < 0 && records.length >= 128) invalid("Trigger limit reached");
      const record: TriggerRecord = { ...trigger, taskFingerprint: fingerprint, updatedAt: new Date().toISOString(), ...(trigger.everyMs ? { nextRunAt: new Date(Date.now() + trigger.everyMs).toISOString() } : {}) };
      if (index < 0) records.push(record); else records[index] = record;
      return structuredClone(record);
    }, () => { this.watches.delete(trigger.id); this.queued.delete(trigger.id); });
  }
  async setEnabled(id: string, enabled: boolean): Promise<void> {
    await this.start();
    await this.update((records) => {
      const record = this.require(id, records); record.enabled = enabled; record.updatedAt = new Date().toISOString();
      if (record.everyMs) record.nextRunAt = new Date(Date.now() + record.everyMs).toISOString();
    }, () => { this.queued.delete(id); this.watches.delete(id); });
  }
  async delete(id: string): Promise<void> {
    await this.start();
    await this.update((records) => { const record = this.require(id, records); records.splice(records.indexOf(record), 1); }, () => { this.queued.delete(id); this.watches.delete(id); });
  }
  private require(id: string, records = this.records): TriggerRecord {
    const record = records.find((item) => item.id === id);
    if (!record) throw new PosixLoomError("TRIGGER_NOT_FOUND", "Unknown trigger");
    return record;
  }
  async tick(time = Date.now()): Promise<void> {
    if (this.ticking || this.stopped || !this.jobs) return;
    this.ticking = true;
    let finish!: () => void;
    this.tickDone = new Promise<void>((done) => { finish = done; });
    const scan = new FingerprintScan();
    const watches = this.records.filter((record) => record.enabled && record.kind === "watch");
    const offset = watches.length ? this.nextWatch % watches.length : 0;
    const records = [...this.records.filter((record) => record.kind === "interval"), ...watches.slice(offset), ...watches.slice(0, offset)];
    let started = 0, visited = 0;
    try {
      for (const record of records) {
        if (this.stopped) break;
        if (!this.records.includes(record) || !record.enabled) continue;
        try {
          let due = false;
          if (record.kind === "interval") {
            if (Date.parse(record.nextRunAt ?? "") <= time || !record.nextRunAt) {
              due = true;
              await this.updateRecord(record, (draft) => { draft.nextRunAt = new Date(time + draft.everyMs!).toISOString(); });
            }
          } else {
            // Finish at most one bounded trigger beyond the budget, then rotate fairly.
            if (visited && record.paths!.some((path) => !scan.paths.has(path)) && (scan.bytesRead >= (this.options.scanBudgetBytes ?? 256 * 1024 * 1024) || performance.now() - started >= (this.options.scanBudgetMs ?? 100))) break;
            if (!visited) started = performance.now();
            visited++;
            const fingerprint = JSON.stringify(await this.jobs.fingerprintFilesAsync(record.paths!, scan, this.scanAbort.signal)), previous = this.watches.get(record.id);
            if (this.stopped || !this.records.includes(record) || !record.enabled) continue;
            if (!previous) this.watches.set(record.id, { fingerprint });
            else if (previous.fingerprint !== fingerprint) { previous.fingerprint = fingerprint; previous.due = time + record.debounceMs; }
            else if (previous.due !== undefined && previous.due <= time) { previous.due = undefined; due = true; }
          }
          if (due && !this.stopped && this.records.includes(record) && record.enabled) await this.fire(record.id);
        } catch (error) {
          if (this.stopped) break;
          // A normal save may overlap hashing. Retry after another debounce window.
          if ((error as { code?: string }).code === "WORKFLOW_INPUT_CHANGED" || (error as { code?: string }).code === "ENOENT") {
            const previous = this.watches.get(record.id);
            if (previous) previous.due = time + record.debounceMs;
            continue;
          }
          await this.updateRecord(record, (draft) => {
            if (draft.enabled) { draft.error = asPosixLoomError(error).message.slice(0, 512); draft.enabled = false; }
          });
        }
      }
    } finally {
      this.nextWatch = watches.length ? (offset + visited) % watches.length : 0;
      this.lastScan = { files: scan.fileReads, bytes: scan.bytesRead, durationMs: started ? performance.now() - started : 0, deferred: watches.length - visited };
      this.ticking = false; finish(); this.tickDone = undefined;
    }
  }
  async fire(id: string): Promise<{ queued: boolean; jobId?: string }> {
    await this.start(); await this.activate();
    const record = this.require(id);
    if (!record.enabled) throw new PosixLoomError("TRIGGER_PAUSED", "Resume the trigger before running it");
    if (this.active.has(id)) { if (record.overlap === "queue-one") this.queued.add(id); return { queued: this.queued.has(id), jobId: record.lastJobId }; }
    // Reserve ownership before awaiting task resolution so concurrent callers cannot overlap.
    let release!: () => void;
    const reserved = new Promise<void>((done) => { release = done; });
    this.active.set(id, reserved);
    let sessionId: string | undefined;
    let submitted = false;
    try {
      const task = await this.tasks.resolve(record.taskId, record.parameters);
      if (approvalFingerprint({ sessionId: "trigger", request: task }) !== record.taskFingerprint) {
        const message = "Task definition changed; review and save this trigger again";
        await this.updateRecord(record, (draft) => { draft.enabled = false; draft.error = message; });
        throw new PosixLoomError("TRIGGER_TASK_CHANGED", message);
      }
      if (this.stopped || !this.records.includes(record) || !record.enabled) throw new PosixLoomError("TRIGGER_PAUSED", "Trigger changed before execution");
      sessionId = this.service.createSession();
      const job = await this.jobs!.submit({ sessionId, ...task, clientId: "trigger:" + id });
      submitted = true;
      const ownedSession = sessionId;
      const execution = this.jobs!.wait(job.jobId).then(async (result) => {
        await this.updateRecord(record, (draft) => { draft.lastStatus = result.status; });
      }).finally(() => {
        this.service.sessions.close(ownedSession); this.active.delete(id); release();
        if (this.queued.delete(id) && !this.stopped && this.records.includes(record) && record.enabled) void this.fire(id).catch(() => undefined);
      });
      this.active.set(id, execution);
      void execution.catch(() => undefined);
      await this.updateRecord(record, (draft) => { draft.lastJobId = job.jobId; draft.lastRunAt = new Date().toISOString(); draft.lastStatus = "running"; delete draft.error; });
      return { queued: false, jobId: job.jobId };
    } catch (error) {
      if (!submitted) {
        this.active.delete(id); release();
        if (sessionId) this.service.sessions.close(sessionId);
      }
      throw error;
    }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.scanAbort.abort();
    if (this.timer) clearInterval(this.timer);
    this.queued.clear();
    await this.tickDone;
    await this.lane;
  }
  async drain(): Promise<void> { await Promise.allSettled(this.active.values()); await this.lane; }
}
