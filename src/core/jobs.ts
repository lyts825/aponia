/** Durable, bounded background jobs. HTTP request lifetimes never own these executions. */
import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { TextDecoder } from "node:util";
import { JobLogWriter, jobLines } from "./job-storage.js";
import { FileFingerprinter, FingerprintScan } from "./file-fingerprints.js";
import { PosixLoomError, asPosixLoomError } from "./errors.js";
import { acquireFileLock } from "./file-lock.js";
import { isRecord, parseExecutionRequest } from "./execution-request.js";
import { resolveSecretRefs, type SecretProvider } from "./secrets.js";
import { RuntimeSecretProvider } from "./secret-store.js";
import { SecretRedactor, redactBytes } from "./redaction.js";
import { canonicalEnvKey, isSensitiveEnvKey, initialSessionEnv, envMutationClass } from "./env.js";
import { expandCleanupDependencies, parseCache, parseCondition, parseWorkflow, type StepCache, type StepCondition, type WorkflowOptions } from "./workflow.js";
import { parseTestReport, type TestReport } from "./test-reports.js";
import { setTimeout as delay } from "node:timers/promises";
import { isHostPathInside, normalizeVirtual, physicalCheck } from "./path.js";
import { PolicyGate } from "./policy.js";
import { InteractiveProcessController, validateTerminalSize } from "./process.js";
import type { PosixLoomService } from "./service.js";
import type { CommandOutcome, ExecutionPreview, StatePolicy, TerminalSize } from "./types.js";

export interface JobStep {
  id: string;
  input: { kind: "argv"; argv: string[] } | { kind: "text"; raw: string };
  cwd?: string;
  envDelta?: Record<string, string | null>;
  secretRefs?: Record<string, string>;
  statePolicy?: StatePolicy;
  timeoutMs?: number;
  dependsOn?: string[];
  retry?: RetryPolicy;
  when?: StepCondition;
  cache?: StepCache;
}
export interface RetryPolicy { maxAttempts: number; backoffMs?: number; maxBackoffMs?: number }
export type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
export interface JobError { code: string; message: string }
export interface JobStepRecord extends JobStep {
  status: "pending" | "running" | "completed" | "failed" | "cancelled" | "skipped" | "interrupted";
  startedAt?: string;
  completedAt?: string;
  outcome?: CommandOutcome;
  state?: Record<string, unknown>;
  error?: JobError;
  planId?: string;
  commandId?: string;
  /** Deliberately excludes argv, executable paths, environment values and path decisions. */
  preview?: Pick<ExecutionPreview, "snapshotId" | "mode" | "backend" | "commandKind" | "timeoutMs" | "statePolicy" | "policyProfile" | "checks">;
  stdoutBytes?: number;
  stderrBytes?: number;
  attempts?: number;
  cacheKey?: string;
  cacheOutputs?: Record<string, string>;
  cacheHit?: string;
}
export interface JobArtifact {
  artifactId: string;
  name: string;
  size: number;
  sha256: string;
  virtualPath?: string;
  mediaType: string;
}
export interface JobRecord {
  jobId: string;
  sessionId: string;
  label: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  steps: JobStepRecord[];
  artifacts: JobArtifact[];
  artifactPaths: string[];
  /** Per-file capture failures after a failed command; original step failure is preserved. */
  artifactErrors?: Array<{ virtualPath: string; error: JobError }>;
  terminal?: TerminalSize;
  error?: JobError;
  truncated: boolean;
  logBytes: number;
  nextSequence: number;
  resumedFrom?: string;
  taskId?: string;
  workflow?: WorkflowOptions;
  checkpoint?: JobCheckpoint;
  reports?: TestReport[];
  reportErrors?: Array<{ path: string; error: JobError }>;
}
export interface JobCheckpoint { cwd: string; exportedEnv: Record<string, string>; snapshotId: string; workspace: string; inputs: Record<string, string>; capturedAt: string }
export interface JobQuery { sessionId?: string; taskId?: string; q?: string; status?: string; from?: string; to?: string; cursor?: string; limit?: number }
export interface JobSummary extends Pick<JobRecord, "jobId" | "sessionId" | "label" | "status" | "createdAt" | "updatedAt" | "completedAt" | "taskId" | "truncated" | "logBytes"> {
  stepCount: number;
  completedStepCount: number;
  hasCommand: boolean;
}
export interface ResumeOptions { sessionId?: string; acceptChanges?: boolean }
export interface SubmitJobOptions {
  sessionId: string;
  label?: string;
  steps: JobStep[];
  /** Explicit absolute virtual file paths, never host paths or globs. */
  artifacts?: string[];
  terminal?: TerminalSize;
  clientId?: string;
  resumedFrom?: string;
  taskId?: string;
  workflow?: WorkflowOptions;
}
export interface JobManagerOptions {
  directory?: string;
  maxJobs?: number;
  maxActiveJobs?: number;
  maxLogBytes?: number;
  maxArtifactBytes?: number;
  maxTotalBytes?: number;
  retentionMs?: number;
  secretProvider?: SecretProvider;
}
export type JobEvent = {
  sequence: number;
  time: string;
  type: "started" | "step" | "output" | "completed" | "keepalive";
  stepId?: string;
  stream?: "stdout" | "stderr";
  dataBase64?: string;
  status?: string;
  attempt?: number;
  outcome?: CommandOutcome;
  error?: JobError;
};
interface StoredJob {
  record: JobRecord;
  metadataBytes: number;
  /** Space reserved for final status, error and step outcomes. */
  reserve: number;
  diskBytes: number;
  abort?: AbortController;
  interactive?: InteractiveProcessController;
  done?: Promise<JobRecord>;
  logHash: ReturnType<typeof createHash>;
  writer?: JobLogWriter;
  logLane?: Promise<void>;
  pendingLogBytes?: number;
  revision: number;
  listeners: Set<() => void>;
  /** Sparse byte offsets keep reconnect reads independent of prior log volume. */
  logOffsets: Map<number, number>;
  lastIndexedLogByte: number;
}
const DEFAULTS = { maxJobs: 256, maxActiveJobs: 32, maxLogBytes: 64 * 1024 * 1024, maxArtifactBytes: 64 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024, retentionMs: 7 * 24 * 60 * 60 * 1000 };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_PENDING_LOG_BYTES = 2 * 1024 * 1024;
const MAX_LOG_INDEX_BYTES = 256 * 1024;
const activeStores = new Set<string>();
const terminal = (status: JobStatus) => status !== "queued" && status !== "running";
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const now = () => new Date().toISOString();
function fail(code: string, message: string): never { throw new PosixLoomError(code, message); }
function jobError(error: unknown): JobError {
  const parsed = asPosixLoomError(error, "JOB_FAILED");
  return { code: parsed.code.slice(0, 128), message: parsed.message.slice(0, 1024) };
}
function safeInteger(value: number, minimum: number, maximum: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) fail("JOB_REQUEST_INVALID", `${field} must be an integer between ${minimum} and ${maximum}`);
}
/** Reject every symbolic link/junction in a path, including ancestor directories. */
function noLinks(path: string): void {
  let current = resolve(path);
  while (true) {
    if (lstatSync(current).isSymbolicLink()) fail("JOB_PATH_DENIED", "Job files cannot use symbolic links or junctions");
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
function secureFile(path: string, flags = constants.O_RDONLY): number {
  noLinks(path);
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1) fail("JOB_PATH_DENIED", "Job files must be regular files without hard links");
  const fd = openSync(path, flags | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = fstatSync(fd);
    noLinks(path);
    const after = lstatSync(path);
    if (!actual.isFile() || actual.nlink !== 1 || before.dev !== actual.dev || before.ino !== actual.ino || after.dev !== actual.dev || after.ino !== actual.ino) fail("JOB_PATH_DENIED", "Job file changed while opening");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}
export class JobManager {
  readonly directory: string;
  readonly options: typeof DEFAULTS;
  private readonly jobs = new Map<string, StoredJob>();
  private storeLock?: ReturnType<typeof acquireFileLock>;
  private readonly storeKey: string;
  private totalBytes = 0;
  private closed = false;
  private closing?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private readonly policy: PolicyGate;
  private readonly secretProvider: SecretProvider;
  private readonly fingerprinter = new FileFingerprinter();
  private readonly ioMetrics = { appends: 0, writeMs: 0, maxWriteMs: 0, maxPendingBytes: 0, restoreMs: 0 };
  storageMetrics(): Readonly<typeof this.ioMetrics> { return { ...this.ioMetrics }; }

  private constructor(private readonly service: PosixLoomService, options: JobManagerOptions) {
    const configured = (service.runtime.config.runtime as typeof service.runtime.config.runtime & { jobs?: JobManagerOptions }).jobs;
    this.options = { ...DEFAULTS, ...configured };
    for (const key of Object.keys(DEFAULTS) as Array<keyof typeof DEFAULTS>) {
      if (options[key] !== undefined) this.options[key] = options[key]!;
      const value = this.options[key];
      if (!Number.isSafeInteger(value) || value <= 0) fail("JOB_OPTIONS_INVALID", `${key} must be a positive safe integer`);
    }
    const workspace = resolve(service.runtime.config.runtime.runtime.workspace);
    const workspaceId = createHash("sha256").update(process.platform === "win32" ? workspace.toLowerCase() : workspace).digest("hex");
    this.directory = resolve(options.directory ?? join(service.runtime.config.dataRoot, "jobs", workspaceId));
    this.storeKey = process.platform === "win32" ? this.directory.toLowerCase() : this.directory;
    const policy = service.runtime.config.runtime.policy;
    this.policy = new PolicyGate(policy.defaultProfile, policy.profiles[policy.defaultProfile], service.runtime.mountTable, service.runtime.snapshot);
    this.secretProvider = options.secretProvider ?? new RuntimeSecretProvider(service.runtime.config.dataRoot);
  }

  static async create(service: PosixLoomService, options: JobManagerOptions = {}): Promise<JobManager> {
    const manager = new JobManager(service, options);
    manager.acquireLock();
    try {
      const started = performance.now();
      await manager.restore();
      manager.ioMetrics.restoreMs = performance.now() - started;
      manager.prune();
      if (manager.totalBytes > manager.options.maxTotalBytes) fail("JOB_STORAGE_FULL", "Existing job storage exceeds the configured quota");
      manager.timer = setInterval(() => {
        try { manager.prune(); } catch { /* A failed prune is retried by the next explicit operation. */ }
      }, Math.min(manager.options.retentionMs, 60_000));
      manager.timer.unref();
      return manager;
    } catch (error) { manager.releaseLock(); throw error; }
  }

  private acquireLock(): void {
    if (activeStores.has(this.storeKey)) fail("JOB_STORE_LOCKED", "This job store already has an active manager");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    noLinks(this.directory);
    this.storeLock = acquireFileLock(join(this.directory, ".lock"), {
      readLegacy: (contents) => JSON.parse(contents),
      isStale: ({ pid }) => {
        try { process.kill(pid, 0); return false; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
      },
      busyError: () => new PosixLoomError("JOB_STORE_LOCKED", "Another process owns this job store"),
      unsafeError: () => new PosixLoomError("JOB_STORE_LOCKED", "Job store lock is invalid"),
    });
    activeStores.add(this.storeKey);
  }

  private releaseLock(): void {
    try { this.storeLock?.release(); }
    finally { this.storeLock = undefined; activeStores.delete(this.storeKey); }
  }
  private jobDirectory(id: string): string {
    if (!UUID.test(id)) fail("JOB_NOT_FOUND", "Unknown job");
    const target = resolve(this.directory, id);
    if (dirname(target) !== this.directory) fail("JOB_PATH_DENIED", "Job directory is outside its store");
    return target;
  }
  private require(id: string): StoredJob {
    const job = this.jobs.get(id);
    if (!job) fail("JOB_NOT_FOUND", `Unknown job: ${id}`);
    return job;
  }
  private ensureOpen(): void { if (this.closed) fail("JOB_MANAGER_CLOSED", "Job manager is closed"); }

  private async restore(): Promise<void> {
    for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
      if (!UUID.test(entry.name)) continue;
      const directory = this.jobDirectory(entry.name);
      noLinks(directory);
      if (!entry.isDirectory()) fail("JOB_STORE_CORRUPT", "Job storage contains a non-directory job");
      const metadata = join(directory, "record.json");
      if (!existsSync(metadata)) { this.removeDirectory(directory); continue; }
      const fd = secureFile(metadata);
      let record: JobRecord, metadataBytes: number, originalMetadata: string;
      try {
        metadataBytes = fstatSync(fd).size;
        if (metadataBytes > MAX_METADATA_BYTES) fail("JOB_STORE_CORRUPT", "Job metadata exceeds its size limit");
        originalMetadata = readFileSync(fd, "utf8");
        record = JSON.parse(originalMetadata);
      } finally { closeSync(fd); }
      if (!isRecord(record) || record.jobId !== entry.name || !Array.isArray(record.steps) || record.steps.length > 128 || !Array.isArray(record.artifacts)
        || !["queued", "running", "completed", "failed", "cancelled", "interrupted"].includes(record.status)
        || !Number.isFinite(Date.parse(record.updatedAt))) fail("JOB_STORE_CORRUPT", "Invalid saved job record");
      const output = join(directory, "output.ndjson");
      if (!existsSync(output)) writeFileSync(output, "", { flag: "wx", mode: 0o600 });
      const logSize = statSync(output).size;
      if (logSize > this.options.maxLogBytes) fail("JOB_STORAGE_FULL", "Existing job log exceeds the configured log quota");
      let validBytes = 0, sequence = 0, lastIndexedLogByte = 0;
      const hash = createHash("sha256");
      const offsets = new Map<number, number>();
      for await (const item of jobLines(output, logSize)) {
        let event: JobEvent;
        try { event = JSON.parse(item.line); } catch { break; }
        if (!isRecord(event) || event.sequence !== sequence) break;
        if (sequence % 64 === 0 || validBytes - lastIndexedLogByte >= MAX_LOG_INDEX_BYTES) {
          offsets.set(sequence, validBytes); lastIndexedLogByte = validBytes;
        }
        hash.update(`${item.line}\n`);
        sequence++;
        validBytes = item.end;
      }
      if (validBytes !== logSize) { const logFd = secureFile(output, constants.O_RDWR); try { ftruncateSync(logFd, validBytes); } finally { closeSync(logFd); } }
      record.nextSequence = sequence;
      record.logBytes = validBytes;
      let diskBytes = metadataBytes + validBytes;
      const artifactDirectory = join(directory, "artifacts");
      mkdirSync(artifactDirectory, { recursive: true, mode: 0o700 });
      noLinks(artifactDirectory);
      const expected = new Set<string>();
      for (const artifact of record.artifacts) {
        if (artifact.artifactId === "output") continue;
        if (!UUID.test(artifact.artifactId)) fail("JOB_STORE_CORRUPT", "Invalid saved artifact identifier");
        const file = join(artifactDirectory, `${artifact.artifactId}.bin`);
        const artifactFd = secureFile(file);
        try {
          const size = fstatSync(artifactFd).size;
          if (size !== artifact.size || size > this.options.maxArtifactBytes) fail("JOB_STORE_CORRUPT", "Saved artifact size is invalid");
          diskBytes += size;
        } finally { closeSync(artifactFd); }
        expected.add(`${artifact.artifactId}.bin`);
      }
      for (const file of readdirSync(artifactDirectory)) {
        if (!expected.has(file)) { const target = join(artifactDirectory, file); noLinks(target); if (!lstatSync(target).isFile()) fail("JOB_STORE_CORRUPT", "Invalid artifact storage entry"); unlinkSync(target); }
      }
      for (const file of readdirSync(directory)) {
        if (file === "record.json" || file === "output.ndjson" || file === "artifacts") continue;
        const target = join(directory, file);
        noLinks(target);
        if (!file.endsWith(".tmp") || !lstatSync(target).isFile()) fail("JOB_STORE_CORRUPT", "Unknown file in job storage");
        unlinkSync(target);
      }
      const job: StoredJob = { record, metadataBytes, reserve: 0, diskBytes, logHash: hash, logOffsets: offsets, lastIndexedLogByte, revision: 0, listeners: new Set() };
      this.jobs.set(record.jobId, job);
      this.totalBytes += diskBytes;
      if (!terminal(record.status)) {
        record.status = "interrupted";
        record.completedAt = record.updatedAt = now();
        record.error = { code: "JOB_INTERRUPTED", message: "The service stopped before this job finished; the command was not replayed" };
        for (const step of record.steps) { if (step.status === "running") step.status = "interrupted"; else if (step.status === "pending") step.status = "skipped"; }
      }
      this.outputArtifact(job);
      if (JSON.stringify(job.record) !== originalMetadata) this.persist(job);
    }
  }

  private persist(job: StoredJob, plannedReclamation = 0, record = job.record): void {
    const bytes = Buffer.from(JSON.stringify(record));
    if (bytes.length > MAX_METADATA_BYTES) fail("JOB_STORAGE_FULL", "Job metadata exceeds its limit");
    const delta = bytes.length - job.metadataBytes;
    const reservationUsed = Math.min(job.reserve, Math.max(0, delta));
    if (this.totalBytes + delta - reservationUsed - plannedReclamation > this.options.maxTotalBytes) fail("JOB_STORAGE_FULL", "Job storage quota was reached");
    const directory = this.jobDirectory(job.record.jobId);
    noLinks(directory);
    const temporary = join(directory, `${randomUUID()}.tmp`);
    try { writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 }); renameSync(temporary, join(directory, "record.json")); }
    finally { if (existsSync(temporary)) unlinkSync(temporary); }
    job.reserve -= reservationUsed;
    job.metadataBytes = bytes.length;
    job.diskBytes += delta;
    this.totalBytes += delta - reservationUsed;
  }

  private async append(job: StoredJob, event: Omit<JobEvent, "sequence" | "time">, final = false): Promise<void> {
    const pending = Buffer.byteLength(JSON.stringify(event)) + 128;
    if ((job.pendingLogBytes ?? 0) + pending > MAX_PENDING_LOG_BYTES) fail("JOB_LOG_QUEUE_FULL", "Job log write queue exceeds 2 MiB");
    job.pendingLogBytes = (job.pendingLogBytes ?? 0) + pending;
    this.ioMetrics.maxPendingBytes = Math.max(this.ioMetrics.maxPendingBytes, job.pendingLogBytes);
    const previous = job.logLane;
    let release!: () => void;
    job.logLane = new Promise<void>((done) => { release = done; });
    await previous;
    try { await this.appendCommitted(job, event, final); }
    finally { job.pendingLogBytes -= pending; release(); }
  }
  private async appendCommitted(job: StoredJob, event: Omit<JobEvent, "sequence" | "time">, final: boolean): Promise<void> {
    const item: JobEvent = { ...event, sequence: job.record.nextSequence, time: now() };
    const bytes = Buffer.from(`${JSON.stringify(item)}\n`);
    const tail = final ? 0 : Math.min(2048, Math.floor(this.options.maxLogBytes / 4));
    if (job.record.logBytes + bytes.length > this.options.maxLogBytes - tail) {
      job.record.truncated = true;
      fail("JOB_LOG_QUOTA", "Job output reached the configured log quota");
    }
    const reservationUsed = final ? Math.min(job.reserve, bytes.length) : 0;
    if (this.totalBytes + bytes.length - reservationUsed > this.options.maxTotalBytes) {
      job.record.truncated = true;
      fail("JOB_STORAGE_FULL", "Job output reached the total storage quota");
    }
    // Reserve globally before yielding to disk I/O; concurrent jobs cannot spend it.
    this.totalBytes += bytes.length - reservationUsed;
    job.reserve -= reservationUsed;
    job.writer ??= new JobLogWriter(join(this.jobDirectory(job.record.jobId), "output.ndjson"));
    const started = performance.now();
    try {
      await job.writer.write(bytes, job.record.logBytes);
    } catch (error) {
      this.totalBytes -= bytes.length - reservationUsed;
      job.reserve += reservationUsed;
      throw error;
    } finally { const elapsed = performance.now() - started; this.ioMetrics.writeMs += elapsed; this.ioMetrics.maxWriteMs = Math.max(this.ioMetrics.maxWriteMs, elapsed); }
    this.ioMetrics.appends++;
    job.logHash.update(bytes);
    if (job.record.nextSequence % 64 === 0 || job.record.logBytes - job.lastIndexedLogByte >= MAX_LOG_INDEX_BYTES) {
      job.logOffsets.set(job.record.nextSequence, job.record.logBytes); job.lastIndexedLogByte = job.record.logBytes;
    }
    job.record.nextSequence++;
    job.record.logBytes += bytes.length;
    job.diskBytes += bytes.length;
    this.notify(job);
  }

  private notify(job: StoredJob): void { job.revision++; for (const listener of [...job.listeners]) listener(); }
  private changed(job: StoredJob, revision: number, signal: AbortSignal, timeoutMs: number): Promise<void> {
    return new Promise((done) => {
      const finish = (): void => { clearTimeout(timer); job.listeners.delete(finish); signal.removeEventListener("abort", finish); done(); };
      const timer = setTimeout(finish, Math.max(1, timeoutMs));
      job.listeners.add(finish); signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted || this.closed || job.revision !== revision) finish();
    });
  }

  private validateArtifactPath(path: string, existing: boolean): string {
    if (typeof path !== "string" || path.length > 32768 || !path.startsWith("/") || path.includes(":") || path.includes("\0") || normalizeVirtual(path) !== path) fail("JOB_ARTIFACT_PATH_INVALID", "Artifacts require normalized absolute virtual file paths");
    const mount = this.service.runtime.mountTable.findMount(path);
    if (!mount) fail("JOB_ARTIFACT_PATH_INVALID", "Artifact path must belong to a configured mount");
    const host = this.service.runtime.mountTable.toHost(path);
    if (!isHostPathInside(mount.hostPath, host) || path === mount.virtualPath) fail("JOB_ARTIFACT_PATH_INVALID", "Artifact path must name a file inside a mount");
    // assertCwd applies virtual policy roots as well as physical roots.
    this.policy.assertCwd(path, host);
    physicalCheck(host, [mount.hostPath], existing ? "read" : "create");
    if (existing) { noLinks(host); if (!lstatSync(host).isFile()) fail("JOB_ARTIFACT_PATH_INVALID", "Artifacts must be regular files"); }
    else {
      let ancestor = host;
      while (!existsSync(ancestor)) { const parent = dirname(ancestor); if (parent === ancestor) break; ancestor = parent; }
      noLinks(ancestor);
    }
    return host;
  }

  async submit(options: SubmitJobOptions): Promise<JobRecord> {
    this.ensureOpen();
    if (!isRecord(options) || typeof options.sessionId !== "string" || !Array.isArray(options.steps) || !options.steps.length || options.steps.length > 128) fail("JOB_REQUEST_INVALID", "A job requires a session and between 1 and 128 steps");
    if (options.label !== undefined && (typeof options.label !== "string" || options.label.includes("\0") || Buffer.byteLength(options.label) > 1024)) fail("JOB_REQUEST_INVALID", "Job label must be a NUL-free string of at most 1024 bytes");
    const workflow = parseWorkflow(options.workflow);
    if (options.taskId !== undefined && (typeof options.taskId !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(options.taskId))) fail("JOB_REQUEST_INVALID", "Invalid task id");
    const ids = new Set<string>();
    const steps = options.steps.map((step): JobStepRecord => {
      if (!isRecord(step) || typeof step.id !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(step.id) || ids.has(step.id)) fail("JOB_REQUEST_INVALID", "Step ids must be unique identifiers of at most 128 characters");
      ids.add(step.id);
      const parsed = parseExecutionRequest(step, { code: "JOB_REQUEST_INVALID" });
      const dependsOn = step.dependsOn;
      if (dependsOn !== undefined && (!Array.isArray(dependsOn) || dependsOn.length > 128 || dependsOn.some((dependency) => typeof dependency !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(dependency) || dependency === step.id))) fail("JOB_REQUEST_INVALID", "dependsOn must contain unique safe step ids");
      const retry = step.retry;
      if (retry !== undefined && (!isRecord(retry) || !Number.isSafeInteger(retry.maxAttempts) || retry.maxAttempts < 1 || retry.maxAttempts > 10 || (retry.backoffMs !== undefined && (!Number.isSafeInteger(retry.backoffMs) || retry.backoffMs < 0 || retry.backoffMs > 300_000)) || (retry.maxBackoffMs !== undefined && (!Number.isSafeInteger(retry.maxBackoffMs) || retry.maxBackoffMs < 0 || retry.maxBackoffMs > 3_600_000)))) fail("JOB_REQUEST_INVALID", "retry must specify maxAttempts 1..10 and bounded backoff values");
      return {
        id: step.id,
        input: parsed.input,
        cwd: parsed.cwd,
        envDelta: parsed.envDelta,
        secretRefs: parsed.secretRefs,
        statePolicy: parsed.secretRefs && Object.keys(parsed.secretRefs).length ? "isolated" : parsed.statePolicy,
        timeoutMs: parsed.timeoutMs,
        dependsOn: dependsOn ? [...new Set(dependsOn as string[])] : undefined,
        retry: retry ? { maxAttempts: retry.maxAttempts as number, backoffMs: retry.backoffMs as number | undefined, maxBackoffMs: retry.maxBackoffMs as number | undefined } : undefined,
        when: parseCondition(step.when),
        cache: parseCache(step.cache),
        status: "pending",
      };
    });
    for (const step of steps) {
      if ((workflow.maxParallel ?? 1) > 1 && step.statePolicy !== "isolated") fail("WORKFLOW_INVALID", "Parallel workflows require isolated steps");
      if (step.cache && (step.statePolicy !== "isolated" || Object.keys(step.secretRefs ?? {}).length)) fail("WORKFLOW_INVALID", "Cached steps require isolated state and cannot use secret references");
      for (const path of [...(step.cache?.inputs ?? []), ...(step.cache?.outputs ?? [])]) this.validateArtifactPath(path, false);
    }
    expandCleanupDependencies(steps);
    const stepIds = new Set(steps.map((step) => step.id));
    for (const step of steps) for (const dependency of step.dependsOn ?? []) if (!stepIds.has(dependency)) fail("JOB_REQUEST_INVALID", `Unknown step dependency: ${dependency}`);
    // Validate that the dependency graph is acyclic before anything is persisted.
    const visiting = new Set<string>(), visited = new Set<string>();
    const visit = (id: string): void => {
      if (visiting.has(id)) fail("JOB_REQUEST_INVALID", "Step dependency graph contains a cycle");
      if (visited.has(id)) return;
      visiting.add(id);
      for (const dependency of steps.find((step) => step.id === id)!.dependsOn ?? []) visit(dependency);
      visiting.delete(id); visited.add(id);
    };
    for (const step of steps) visit(step.id);
    if (options.terminal) { validateTerminalSize(options.terminal); if (steps.length !== 1) fail("JOB_REQUEST_INVALID", "Terminal jobs require exactly one step"); }
    if (options.artifacts !== undefined && (!Array.isArray(options.artifacts) || options.artifacts.length > 64)) fail("JOB_REQUEST_INVALID", "A job accepts at most 64 explicit artifact paths");
    const artifacts = [...new Set([...(options.artifacts ?? []), ...(workflow.reports ?? []).map((report) => report.path)])];
    for (const path of artifacts) this.validateArtifactPath(path, false);
    this.service.sessionSnapshot(options.sessionId);
    this.prune();
    if ([...this.jobs.values()].filter((job) => job.abort).length >= this.options.maxActiveJobs) fail("JOB_LIMIT_REACHED", "The active job limit has been reached");
    // Plan count-based evictions first; a rejected replacement must not erase history.
    const evictionCount = Math.max(0, this.jobs.size - this.options.maxJobs + 1);
    const evictions = [...this.jobs.values()].filter((job) => terminal(job.record.status) && !job.abort)
      .sort((a, b) => a.record.updatedAt.localeCompare(b.record.updatedAt)).slice(0, evictionCount);
    if (evictions.length < evictionCount) fail("JOB_LIMIT_REACHED", "All retained job slots are active");
    const created = now();
    const record: JobRecord = { jobId: randomUUID(), sessionId: options.sessionId, label: options.label ?? "Untitled job", status: "queued", createdAt: created, updatedAt: created, steps, artifacts: [], artifactPaths: artifacts, terminal: options.terminal ? { ...options.terminal } : undefined, truncated: false, logBytes: 0, nextSequence: 0, resumedFrom: options.resumedFrom, taskId: options.taskId, workflow, checkpoint: this.checkpoint(options.sessionId, workflow) };
    const metadataBytes = Buffer.byteLength(JSON.stringify(record));
    const reserve = 4096 + (workflow.reports?.length ?? 0) * 64 * 1024 + steps.length * 2048 + steps.filter((step) => step.cache).length * 16384 + artifacts.reduce((bytes, path) => bytes + Buffer.byteLength(path) + 4096, 0);
    const reclaimedBytes = evictions.reduce((bytes, job) => bytes + job.diskBytes + job.reserve, 0);
    if (metadataBytes + reserve > MAX_METADATA_BYTES || this.totalBytes - reclaimedBytes + metadataBytes + reserve > this.options.maxTotalBytes) fail("JOB_STORAGE_FULL", "Insufficient space to retain this job and its final result");
    const job: StoredJob = { record, metadataBytes: 0, reserve, diskBytes: 0, abort: new AbortController(), interactive: options.terminal ? new InteractiveProcessController() : undefined, logHash: createHash("sha256"), logOffsets: new Map(), lastIndexedLogByte: 0, revision: 0, listeners: new Set() };
    const directory = this.jobDirectory(record.jobId);
    this.totalBytes += reserve;
    try {
      mkdirSync(join(directory, "artifacts"), { recursive: true, mode: 0o700 });
      writeFileSync(join(directory, "output.ndjson"), "", { flag: "wx", mode: 0o600 });
      // Keep the old history until every initial file is in place. This brief,
      // synchronous staging phase may use its planned reclamation as quota credit.
      job.reserve = 0;
      this.persist(job, reclaimedBytes);
      job.reserve = reserve;
      for (const retained of evictions) this.remove(retained);
      this.jobs.set(record.jobId, job);
    } catch (error) {
      this.totalBytes -= reserve + job.diskBytes;
      job.interactive?.terminate();
      if (existsSync(directory)) this.removeDirectory(directory);
      throw error;
    }
    const submitted = clone(record);
    // withLease enters synchronously, keeping the session alive before submit resolves.
    job.done = this.service.sessions.withLease(record.sessionId, async () => {
      await new Promise<void>((done) => setImmediate(done));
      return this.run(job, options.clientId);
    });
    // Execution errors become persisted job results; no detached rejection is permitted.
    void job.done.catch(() => undefined);
    return submitted;
  }

  /** File content fingerprints are bounded and refuse links, even for cache lookups. */
  fingerprintFiles(paths: string[]): Record<string, string> {
    const result: Record<string, string> = Object.create(null);
    let total = 0;
    for (const path of paths) {
      const host = this.validateArtifactPath(path, false);
      if (!existsSync(host)) { result[path] = "missing"; continue; }
      const fd = secureFile(host);
      try {
        const before = fstatSync(fd);
        if ((total += before.size) > 128 * 1024 * 1024) fail("WORKFLOW_INPUT_LIMIT", "Declared input/output files exceed 128 MiB");
        const hash = createHash("sha256"), chunk = Buffer.alloc(64 * 1024);
        let bytes: number, consumed = 0;
        // Read at most the original size plus one growth-detection byte. A live
        // producer must not extend this synchronous hash beyond its declared bound.
        while ((bytes = readSync(fd, chunk, 0, Math.min(chunk.length, before.size - consumed + 1), consumed))) {
          consumed += bytes;
          if (consumed > before.size) fail("WORKFLOW_INPUT_CHANGED", "A declared file changed while hashing");
          hash.update(chunk.subarray(0, bytes));
        }
        const after = fstatSync(fd);
        if (consumed !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) fail("WORKFLOW_INPUT_CHANGED", "A declared file changed while hashing");
        result[path] = hash.digest("hex");
      } finally { closeSync(fd); }
    }
    return result;
  }
  async fingerprintFilesAsync(paths: string[], scan = new FingerprintScan(), signal?: AbortSignal): Promise<Record<string, string>> {
    this.ensureOpen();
    const result: Record<string, string> = Object.create(null);
    let total = 0;
    for (const path of paths) {
      signal?.throwIfAborted();
      const host = this.validateArtifactPath(path, false), key = process.platform === "win32" ? host.toLowerCase() : host;
      let pending = scan.files.get(key);
      if (!pending) {
        pending = this.fingerprinter.hash(host, signal).then((value) => { scan.bytesRead += value.size; scan.fileReads++; return value; });
        scan.files.set(key, pending);
      }
      const value = await pending;
      signal?.throwIfAborted();
      this.ensureOpen(); this.validateArtifactPath(path, false);
      if ((total += value.size) > 128 * 1024 * 1024) fail("WORKFLOW_INPUT_LIMIT", "Declared input/output files exceed 128 MiB");
      result[path] = value.hash;
      scan.paths.add(path);
    }
    return result;
  }
  private checkpoint(sessionId: string, workflow: WorkflowOptions): JobCheckpoint {
    const state = this.service.sessionSnapshot(sessionId);
    const env: Record<string, string> = Object.create(null);
    for (const name of workflow.checkpointEnvKeys ?? []) {
      const key = canonicalEnvKey(name), value = state.exportedEnv[key];
      if (value !== undefined) env[key] = value;
    }
    return { cwd: state.cwd, exportedEnv: env, snapshotId: this.service.runtime.snapshot.snapshotId, workspace: realpathSync(this.service.runtime.config.runtime.runtime.workspace), inputs: this.fingerprintFiles(workflow.recoveryInputs ?? []), capturedAt: now() };
  }
  private cacheKey(record: JobRecord, step: JobStepRecord): string | undefined {
    if (!step.cache) return undefined;
    const state = this.service.sessionSnapshot(record.sessionId);
    const inputs = this.fingerprintFiles(step.cache.inputs);
    if (Object.values(inputs).includes("missing")) return undefined;
    return createHash("sha256").update(JSON.stringify({ input: step.input, cwd: step.cwd ?? state.cwd, env: Object.entries({ ...state.exportedEnv, ...step.envDelta }).sort(([a], [b]) => a.localeCompare(b)), runtime: this.service.runtime.snapshot.snapshotId, workspace: record.checkpoint?.workspace, cache: step.cache, inputs })).digest("hex");
  }
  private async executeStep(job: StoredJob, step: JobStepRecord, clientId?: string): Promise<void> {
    const record = job.record, signal = job.abort!.signal;
    step.startedAt = now();
    const key = this.cacheKey(record, step);
    if (key) {
      const outputs = this.fingerprintFiles(step.cache!.outputs);
      const hit = [...this.jobs.values()].find((other) => other !== job && terminal(other.record.status) && other.record.steps.some((candidate) => candidate.status === "completed" && candidate.cacheKey === key && JSON.stringify(candidate.cacheOutputs) === JSON.stringify(outputs) && !Object.values(outputs).includes("missing")));
      if (hit) {
        step.cacheKey = key; step.cacheOutputs = outputs; step.cacheHit = hit.record.jobId;
        step.status = "completed"; step.completedAt = now(); step.attempts = 0;
        await this.append(job, { type: "step", stepId: step.id, status: "cached" });
        this.persist(job); return;
      }
    }
    const maxAttempts = step.retry?.maxAttempts ?? 1;
    for (let attempt = 1; attempt <= maxAttempts && !signal.aborted; attempt++) {
      step.status = "running"; step.attempts = attempt; step.error = undefined;
      record.updatedAt = now();
      await this.append(job, { type: "step", stepId: step.id, status: "running", attempt }); this.persist(job);
      let secrets: string[] = [];
      const output = async (stream: "stdout" | "stderr", data: Buffer): Promise<void> => {
        if (record.error) return;
        try {
          for (let offset = 0; offset < data.length; offset += 64 * 1024) await this.append(job, { type: "output", stepId: step.id, stream, dataBase64: data.subarray(offset, offset + 64 * 1024).toString("base64") });
        } catch (error) { record.error = jobError(error); record.truncated = true; job.abort!.abort(); }
      };
      let redactors: Record<"stdout" | "stderr", SecretRedactor> | undefined;
      try {
        const secretEnv = await resolveSecretRefs(step.secretRefs, this.secretProvider);
        secrets = [...Object.values(secretEnv), ...Object.entries(step.envDelta ?? {}).filter(([key, value]) => isSensitiveEnvKey(key) && value !== null).map(([, value]) => value!)];
        redactors = { stdout: new SecretRedactor(secrets), stderr: new SecretRedactor(secrets) };
        const completion = await this.service.execute({ ...step.input, sessionId: record.sessionId, clientId, cwd: step.cwd, envDelta: { ...step.envDelta, ...secretEnv }, statePolicy: Object.keys(secretEnv).length ? "isolated" : step.statePolicy, timeoutMs: step.timeoutMs, terminal: record.terminal, interactive: job.interactive, signal }, {
          onStarted: (preview) => {
            step.planId = preview.planId; step.commandId = preview.commandId;
            step.preview = { snapshotId: preview.snapshotId, mode: preview.mode, backend: preview.backend, commandKind: preview.commandKind, timeoutMs: preview.timeoutMs, statePolicy: preview.statePolicy, policyProfile: preview.policyProfile, checks: { ...preview.checks } };
            this.persist(job);
          },
          onOutput: (event) => output(event.stream, redactors![event.stream].write(event.data)),
        });
        step.outcome = completion.command;
        step.state = JSON.parse(JSON.stringify(completion.state, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : typeof value === "string" ? redactBytes(Buffer.from(value), secrets).toString("utf8") : value));
        step.planId = completion.planId; step.stdoutBytes = completion.stdoutBytes; step.stderrBytes = completion.stderrBytes;
        if (record.error) { step.error = record.error; step.status = "failed"; }
        else if (completion.command.kind === "cancelled") { step.status = "cancelled"; job.abort!.abort(); }
        else if (completion.command.kind === "exited" && completion.command.exitCode === 0 && completion.state.kind !== "rejected" && completion.state.kind !== "protocol-failed") step.status = "completed";
        else { step.status = "failed"; step.error = { code: "JOB_STEP_FAILED", message: "Command did not complete successfully" }; }
      } catch (error) {
        const parsed = jobError(error);
        step.error = { code: parsed.code, message: redactBytes(Buffer.from(parsed.message), secrets).toString("utf8") };
        step.status = "failed";
      } finally {
        if (redactors) for (const stream of ["stdout", "stderr"] as const) await output(stream, redactors[stream].finish());
      }
      step.completedAt = record.updatedAt = now();
      if (step.status === "completed") {
        // Only cache an execution when its declared inputs stayed unchanged.
        if (key && this.cacheKey(record, step) === key) {
          const outputs = this.fingerprintFiles(step.cache!.outputs);
          if (!Object.values(outputs).includes("missing")) { step.cacheKey = key; step.cacheOutputs = outputs; }
        }
        record.checkpoint = this.checkpoint(record.sessionId, record.workflow ?? {});
      }
      await this.append(job, { type: "step", stepId: step.id, status: step.status, attempt, outcome: step.outcome, error: step.error }, true); this.persist(job);
      if (step.status === "completed" || signal.aborted) return;
      if (attempt < maxAttempts) {
        await this.append(job, { type: "step", stepId: step.id, status: "retrying", attempt }); this.persist(job);
        await delay(Math.min(step.retry?.maxBackoffMs ?? 30000, (step.retry?.backoffMs ?? 250) * 2 ** (attempt - 1)), undefined, { signal }).catch((error) => { if (error.name !== "AbortError") throw error; });
      }
    }
  }
  private async schedule(job: StoredJob, clientId?: string): Promise<void> {
    const record = job.record, active = new Map<string, Promise<void>>();
    const pending = new Set(record.steps.map((step) => step.id));
    const maximum = record.workflow?.maxParallel ?? 1;
    let fatal: unknown;
    const settled = (step: JobStepRecord) => !["pending", "running"].includes(step.status) && !active.has(step.id);
    try {
      while ((pending.size || active.size) && !job.abort!.signal.aborted) {
        for (const step of record.steps) {
          if (!pending.has(step.id) || active.size >= maximum) continue;
          const dependencies = (step.dependsOn ?? []).map((id) => record.steps.find((candidate) => candidate.id === id)!);
          if (!dependencies.every(settled)) continue;
          const failed = dependencies.some((dependency) => dependency.status !== "completed");
          const anyFailed = record.steps.some((candidate) => candidate.status === "failed" && settled(candidate));
          const condition = step.when ?? "success";
          const run = condition === "always" || (condition === "failure" ? (dependencies.length ? failed : anyFailed) : !failed && !(anyFailed && record.workflow?.failFast !== false));
          pending.delete(step.id);
          if (!run) {
            step.status = "skipped"; step.completedAt = now();
            await this.append(job, { type: "step", stepId: step.id, status: "skipped" }, true); this.persist(job); continue;
          }
          const execution = this.executeStep(job, step, clientId).catch((error) => { fatal ??= error; job.abort!.abort(); }).finally(() => active.delete(step.id));
          active.set(step.id, execution);
        }
        if (active.size) await Promise.race(active.values());
        else if (pending.size) fail("WORKFLOW_INVALID", "Workflow cannot make progress");
      }
    } catch (error) {
      fatal ??= error;
      job.abort!.abort();
    } finally {
      // Scheduler-side journal failures must drain commands just like step failures.
      // The caller still owns the abort controller, storage reservation and session lease.
      await Promise.all(active.values());
    }
    if (fatal) throw fatal;
  }
  private async collectReports(job: StoredJob): Promise<void> {
    for (const declaration of job.record.workflow?.reports ?? []) {
      try {
        const artifact = job.record.artifacts.find((item) => item.virtualPath === declaration.path);
        if (!artifact || artifact.size > 1024 * 1024) fail("TEST_REPORT_INVALID", "Report is absent or exceeds 1 MiB");
        const chunk = await this.readArtifact(job.record.jobId, artifact.artifactId, 0, 1024 * 1024);
        (job.record.reports ??= []).push(parseTestReport(chunk.data, declaration.format, declaration.path));
      } catch (error) { (job.record.reportErrors ??= []).push({ path: declaration.path, error: jobError(error) }); }
    }
  }
  private async run(job: StoredJob, clientId?: string): Promise<JobRecord> {
    const record = job.record;
    let status = record.status;
    let executionFailed = false;
    try {
      if (job.abort!.signal.aborted) status = "cancelled";
      else {
        status = record.status = "running";
        record.updatedAt = now();
        await this.append(job, { type: "started", status: "running" });
        this.persist(job);
        await this.schedule(job, clientId);
        executionFailed = record.steps.some((step) => step.status === "failed" || step.status === "interrupted");
        const infrastructure = record.steps.find((step) => step.error && step.error.code !== "JOB_STEP_FAILED" && step.status === "failed");
        record.error ??= infrastructure?.error;
        if (job.abort!.signal.aborted) status = record.error && record.error.code !== "JOB_CANCELLED" ? "failed" : "cancelled";
        if (status === "running") {
          for (const path of record.artifactPaths) {
            if (job.abort!.signal.aborted) { status = record.error && record.error.code !== "JOB_CANCELLED" ? "failed" : "cancelled"; break; }
            try { await this.captureArtifact(job, path); }
            catch (error) {
              if (!executionFailed || job.abort!.signal.aborted) throw error;
              record.artifactErrors ??= [];
              record.artifactErrors.push({ virtualPath: path.slice(0, 1024), error: jobError(error) });
            }
          }
          await this.collectReports(job);
          if (status === "running") status = job.abort!.signal.aborted ? (record.error && record.error.code !== "JOB_CANCELLED" ? "failed" : "cancelled") : executionFailed ? "failed" : "completed";
        }
      }
    } catch (error) { record.error = jobError(error); status = record.error.code === "JOB_CANCELLED" ? "cancelled" : "failed"; }
    finally {
      for (const step of record.steps) {
        if (step.status === "pending") step.status = "skipped";
        else if (step.status === "running") { step.status = status === "cancelled" ? "cancelled" : "failed"; step.error = record.error; step.completedAt = now(); }
      }
      // Polling clients must not observe completion before the final log is readable.
      record.completedAt = record.updatedAt = now();
      // Observe handle-close failures before publishing the one terminal event.
      try { await job.writer?.close(); }
      catch (error) { record.error ??= jobError(error); record.truncated = true; status = "failed"; }
      try { await this.append(job, { type: "completed", status, error: record.error }, true); }
      catch (error) { record.error ??= jobError(error); record.truncated = true; status = "failed"; }
      try { await job.writer?.close(); }
      catch (error) { record.error ??= jobError(error); status = "failed"; }
      this.outputArtifact(job);
      try { this.persist(job, 0, { ...record, status }); }
      catch (error) { record.error = jobError(error); status = "failed"; }
      record.status = status;
      this.totalBytes -= job.reserve;
      job.reserve = 0;
      job.interactive?.terminate();
      job.abort = undefined;
      this.notify(job);
    }
    return clone(record);
  }

  private outputArtifact(job: StoredJob): void {
    job.record.artifacts = job.record.artifacts.filter((item) => item.artifactId !== "output");
    job.record.artifacts.push({ artifactId: "output", name: "output.ndjson", size: job.record.logBytes, sha256: job.logHash.copy().digest("hex"), mediaType: "application/x-ndjson" });
  }

  private async captureArtifact(job: StoredJob, path: string): Promise<void> {
    const host = this.validateArtifactPath(path, true);
    const sourceFd = secureFile(host);
    let destination: string | undefined;
    let reservedBytes = 0, captured = false;
    try {
      const before = fstatSync(sourceFd);
      const actualPath = realpathSync.native(host);
      const artifactId = randomUUID();
      destination = join(this.jobDirectory(job.record.jobId), "artifacts", `${artifactId}.bin`);
      if (before.size > this.options.maxArtifactBytes) fail("JOB_ARTIFACT_QUOTA", "Artifact exceeds the per-file size limit");
      if (this.totalBytes + before.size > this.options.maxTotalBytes) fail("JOB_STORAGE_FULL", "Artifact exceeds the total storage quota");
      this.totalBytes += before.size;
      reservedBytes = before.size;
      const destinationHandle = await open(destination, "wx", 0o600);
      try {
        const hash = createHash("sha256");
        const buffer = Buffer.alloc(64 * 1024);
        let offset = 0;
        while (offset < before.size) {
          if (job.abort?.signal.aborted) fail("JOB_CANCELLED", "Artifact capture was cancelled");
          const bytes = readSync(sourceFd, buffer, 0, Math.min(buffer.length, before.size - offset), offset);
          if (!bytes) fail("JOB_ARTIFACT_CHANGED", "Artifact was shortened while being captured");
          hash.update(buffer.subarray(0, bytes));
          let written = 0;
          while (written < bytes) {
            const { bytesWritten } = await destinationHandle.write(buffer, written, bytes - written, offset + written);
            if (bytesWritten <= 0) fail("JOB_ARTIFACT_WRITE_FAILED", "Artifact write made no progress");
            written += bytesWritten;
          }
          offset += bytes;
        }
        const after = fstatSync(sourceFd);
        this.validateArtifactPath(path, true);
        const current = lstatSync(host);
        if (current.dev !== before.dev || current.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || realpathSync.native(host) !== actualPath) fail("JOB_ARTIFACT_CHANGED", "Artifact changed while being captured");
        job.record.artifacts.push({ artifactId, name: basename(host), virtualPath: path, size: offset, sha256: hash.digest("hex"), mediaType: "application/octet-stream" });
        job.diskBytes += offset;
        captured = true;
      } finally { await destinationHandle.close(); }
    } finally {
      closeSync(sourceFd);
      if (!captured) { this.totalBytes -= reservedBytes; if (destination && existsSync(destination)) unlinkSync(destination); }
    }
  }

  list(sessionId?: string): JobRecord[] {
    this.ensureOpen();
    this.prune();
    return [...this.jobs.values()].map((job) => job.record).filter((record) => sessionId === undefined || record.sessionId === sessionId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(clone);
  }
  get(id: string): JobRecord { this.ensureOpen(); return clone(this.require(id).record); }
  async events(id: string, after = -1, limit = 256): Promise<{ events: JobEvent[]; nextSequence: number; hasMore: boolean }> {
    this.ensureOpen();
    safeInteger(after, -1, Number.MAX_SAFE_INTEGER, "after");
    safeInteger(limit, 1, 1024, "limit");
    const job = this.require(id);
    const events: JobEvent[] = [];
    let bytes = 0, nextSequence = after;
    const available = job.record.nextSequence;
    if (after >= available - 1) return { events, nextSequence, hasMore: false };
    const first = Math.floor((after + 1) / 64) * 64;
    // Retain the sequence checkpoints while bounding large-output lookbehind by
    // bytes. The nearest checkpoint needs at most 64 map probes, never a scan.
    let indexed = after + 1;
    while (indexed > first && !job.logOffsets.has(indexed)) indexed--;
    const start = job.logOffsets.get(indexed);
    let expected = start === undefined ? 0 : indexed, limited = false;
    for await (const item of jobLines(join(this.jobDirectory(id), "output.ndjson"), job.record.logBytes, start ?? 0)) {
      let event: JobEvent;
      try { event = JSON.parse(item.line); }
      catch { fail("JOB_STORE_CORRUPT", "Job log contains an invalid record"); }
      if (!isRecord(event) || event.sequence !== expected || expected >= available) fail("JOB_STORE_CORRUPT", "Job log sequence differs from its committed index");
      expected++;
      if (event.sequence <= after) continue;
      if (events.length >= limit || (events.length > 0 && bytes + Buffer.byteLength(item.line) > MAX_PAGE_BYTES)) { limited = true; break; }
      events.push(event);
      bytes += Buffer.byteLength(item.line);
      nextSequence = event.sequence;
    }
    // An incomplete committed tail must fail instead of returning a nonadvancing
    // page that would make searches and subscribers reread it indefinitely.
    if (!limited && expected !== available) fail("JOB_STORE_CORRUPT", "Job log is missing committed records");
    return { events, nextSequence, hasMore: nextSequence + 1 < available };
  }
  async wait(id: string): Promise<JobRecord> { this.ensureOpen(); const job = this.require(id); return clone(job.done ? await job.done : job.record); }
  /** Create a new job that starts at the first incomplete step of a terminal job. */
  recovery(id: string): { checkpoint?: JobCheckpoint; changes: string[]; incomplete: string[] } {
    const record = this.get(id), checkpoint = record.checkpoint, changes: string[] = [];
    if (!checkpoint) changes.push("checkpoint-unavailable");
    else {
      if (checkpoint.snapshotId !== this.service.runtime.snapshot.snapshotId) changes.push("runtime");
      if (checkpoint.workspace !== realpathSync(this.service.runtime.config.runtime.runtime.workspace)) changes.push("workspace");
      const current = this.fingerprintFiles(Object.keys(checkpoint.inputs));
      for (const [path, hash] of Object.entries(checkpoint.inputs)) if (current[path] !== hash) changes.push(path);
    }
    return { checkpoint: checkpoint ? { ...checkpoint, exportedEnv: Object.fromEntries(Object.keys(checkpoint.exportedEnv).map((key) => [key, "[SAVED]"])) } : undefined, changes, incomplete: record.steps.filter((step) => step.status !== "completed").map((step) => step.id) };
  }
  async resume(id: string, clientId?: string, options: ResumeOptions = {}): Promise<JobRecord> {
    this.ensureOpen();
    const source = this.require(id);
    if (!terminal(source.record.status)) fail("JOB_NOT_TERMINAL", "Only a finished or interrupted job can be resumed");
    const included = source.record.steps.filter((step) => step.status !== "completed").map((step) => step.id);
    if (!included.length) fail("JOB_ALREADY_COMPLETED", "The job has no incomplete steps to resume");
    const includedSet = new Set(included);
    if (!isRecord(options) || Object.keys(options).some((key) => !["sessionId", "acceptChanges"].includes(key)) || (options.acceptChanges !== undefined && typeof options.acceptChanges !== "boolean") || (options.sessionId !== undefined && typeof options.sessionId !== "string")) fail("JOB_REQUEST_INVALID", "Invalid resume options");
    const recovery = this.recovery(id);
    if (recovery.changes.length && !options.acceptChanges) throw new PosixLoomError("JOB_RECOVERY_CHANGED", "Review recovery changes and resubmit with acceptChanges: true", { changes: recovery.changes });
    const steps: JobStep[] = source.record.steps.filter((step) => includedSet.has(step.id)).map((step) => ({
      id: step.id,
      input: step.input,
      cwd: step.cwd,
      envDelta: step.envDelta,
      secretRefs: step.secretRefs,
      statePolicy: step.statePolicy,
      timeoutMs: step.timeoutMs,
      retry: step.retry,
      when: step.when,
      cache: step.cache,
      dependsOn: (step.dependsOn ?? []).filter((dependency) => includedSet.has(dependency)),
    }));
    const checkpoint = source.record.checkpoint;
    const sessionId = options.sessionId ?? this.service.createSession(checkpoint?.cwd, checkpoint ? { ...Object.fromEntries(Object.entries(initialSessionEnv()).filter(([key]) => key === "PATH" || envMutationClass(key) === "user-mutable")), ...checkpoint.exportedEnv } : undefined);
    try {
      return await this.submit({ sessionId, label: source.record.label + " (resumed)", steps, artifacts: source.record.artifactPaths, terminal: source.record.terminal, clientId, resumedFrom: id, taskId: source.record.taskId, workflow: source.record.workflow });
    } catch (error) { if (!options.sessionId) this.service.sessions.close(sessionId); throw error; }
  }
  query(query: JobQuery = {}): { jobs: JobRecord[]; nextCursor?: string; total: number } {
    const page = this.queryRecords(query);
    return { ...page, jobs: page.jobs.map(clone) };
  }
  querySummaries(query: JobQuery = {}): { jobs: JobSummary[]; nextCursor?: string; total: number } {
    const page = this.queryRecords(query);
    return { ...page, jobs: page.jobs.map((record) => ({
      jobId: record.jobId, sessionId: record.sessionId, label: record.label, status: record.status,
      createdAt: record.createdAt, updatedAt: record.updatedAt, completedAt: record.completedAt,
      taskId: record.taskId, truncated: record.truncated, logBytes: record.logBytes,
      stepCount: record.steps.length, completedStepCount: record.steps.filter((step) => step.status === "completed").length,
      hasCommand: Boolean(record.steps[0]?.input),
    })) };
  }
  private queryRecords(query: JobQuery): { jobs: JobRecord[]; nextCursor?: string; total: number } {
    const limit = query.limit ?? 50;
    safeInteger(limit, 1, 200, "limit");
    if (query.q !== undefined && (typeof query.q !== "string" || query.q.length > 256)) fail("JOB_QUERY_INVALID", "Search text exceeds 256 characters");
    if (query.status && !["queued", "running", "completed", "failed", "cancelled", "interrupted"].includes(query.status)) fail("JOB_QUERY_INVALID", "Invalid job status");
    for (const value of [query.from, query.to]) if (value !== undefined && !Number.isFinite(Date.parse(value))) fail("JOB_QUERY_INVALID", "Invalid date filter");
    const q = query.q?.toLowerCase(), from = query.from === undefined ? undefined : Date.parse(query.from), to = query.to === undefined ? undefined : Date.parse(query.to);
    this.ensureOpen(); this.prune();
    // Filter and page internal records before copying. Only the returned page needs
    // independent nested metadata, not every retained step, report and artifact.
    const matches = [...this.jobs.values()].map((job) => job.record).filter((job) => (query.sessionId === undefined || job.sessionId === query.sessionId)
      && (!query.taskId || job.taskId === query.taskId) && (!query.status || job.status === query.status)
      && (!q || job.jobId.toLowerCase().includes(q) || job.label.toLowerCase().includes(q) || job.taskId?.toLowerCase().includes(q) || job.steps.some((step) => step.id.toLowerCase().includes(q)))
      && (from === undefined || Date.parse(job.createdAt) >= from) && (to === undefined || Date.parse(job.createdAt) <= to))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId));
    let start = 0;
    if (query.cursor) {
      const decoded = Buffer.from(query.cursor, "base64url").toString("utf8"), separator = decoded.indexOf("|");
      if (separator < 0 || !UUID.test(decoded.slice(separator + 1)) || !Number.isFinite(Date.parse(decoded.slice(0, separator)))) fail("JOB_QUERY_INVALID", "Invalid history cursor");
      start = matches.findIndex((job) => job.createdAt < decoded.slice(0, separator) || (job.createdAt === decoded.slice(0, separator) && job.jobId < decoded.slice(separator + 1)));
      if (start < 0) start = matches.length;
    }
    const jobs = matches.slice(start, start + limit), last = jobs.at(-1);
    return { jobs, total: matches.length, ...(last && start + jobs.length < matches.length ? { nextCursor: Buffer.from(last.createdAt + "|" + last.jobId).toString("base64url") } : {}) };
  }
  async searchOutput(id: string, q: string, options: { after?: number; limit?: number; stepId?: string; stream?: string } = {}): Promise<{ matches: Array<{ sequence: number; stepId?: string; stream?: string; snippet: string }>; nextSequence: number; hasMore: boolean }> {
    this.ensureOpen();
    if (typeof q !== "string" || !q || q.length > 256) fail("JOB_QUERY_INVALID", "Log query requires 1..256 characters");
    if (options.stream && !["stdout", "stderr"].includes(options.stream)) fail("JOB_QUERY_INVALID", "Invalid output stream");
    const limit = options.limit ?? 50; safeInteger(limit, 1, 200, "limit");
    const target = options.after ?? -1; safeInteger(target, -1, Number.MAX_SAFE_INTEGER, "after");
    if (target >= this.require(id).record.nextSequence - 1) return { matches: [], nextSequence: target, hasMore: false };
    let cursor = Math.max(-1, target - 256), scanned = 0, hasMore = true;
    const matches: Array<{ sequence: number; stepId?: string; stream?: string; snippet: string }> = [], tails = new Map<string, string>(), decoders = new Map<string, TextDecoder>();
    // The bounded lookbehind rebuilds decoder/tail state; only new output spends
    // the scan budget, otherwise a large history can consume it without advancing.
    while (hasMore && scanned < 8 * 1024 * 1024 && matches.length < limit) {
      const page = await this.events(id, cursor, 256);
      for (const event of page.events) {
        cursor = event.sequence;
        if (event.type === "output") {
          // Bound filtered searches too, and count bytes rather than UTF-16 characters.
          if (event.sequence > target) scanned += Buffer.byteLength(event.dataBase64 ?? "", "base64");
          if ((!options.stepId || options.stepId === event.stepId) && (!options.stream || options.stream === event.stream)) {
            const key = event.stepId + ":" + event.stream;
            if (!decoders.has(key)) decoders.set(key, new TextDecoder());
            const bytes = Buffer.from(event.dataBase64 ?? "", "base64"), data = decoders.get(key)!.decode(bytes, { stream: true });
            const text = (tails.get(key) ?? "") + data;
            const index = text.indexOf(q);
            if (index >= 0 && event.sequence > target) matches.push({ sequence: event.sequence, stepId: event.stepId, stream: event.stream, snippet: text.slice(Math.max(0, index - 100), index + q.length + 200) });
            tails.set(key, q.length > 1 ? text.slice(-(q.length - 1)) : "");
          }
        }
        if (matches.length >= limit || scanned >= 8 * 1024 * 1024) break;
      }
      hasMore = cursor + 1 < this.require(id).record.nextSequence;
    }
    return { matches, nextSequence: Math.max(target, cursor), hasMore };
  }
  reportHistory(taskId?: string): Array<{ jobId: string; taskId?: string; createdAt: string; total: number; passed: number; failed: number; skipped: number; durationMs: number }> {
    return this.list().filter((job) => (!taskId || job.taskId === taskId) && job.reports?.length).slice(0, 100).map((job) => ({
      jobId: job.jobId, taskId: job.taskId, createdAt: job.createdAt,
      total: job.reports!.reduce((sum, report) => sum + report.total, 0), passed: job.reports!.reduce((sum, report) => sum + report.passed, 0), failed: job.reports!.reduce((sum, report) => sum + report.failed, 0), skipped: job.reports!.reduce((sum, report) => sum + report.skipped, 0), durationMs: job.reports!.reduce((sum, report) => sum + report.durationMs, 0),
    }));
  }
  clearCache(): number {
    this.ensureOpen();
    let count = 0;
    for (const job of this.jobs.values()) if (terminal(job.record.status) && !job.abort) {
      const cached = job.record.steps.filter((step) => step.cacheKey);
      if (!cached.length) continue;
      const steps = job.record.steps.map((step) => {
        if (!step.cacheKey) return step;
        const cleared = { ...step };
        delete cleared.cacheKey; delete cleared.cacheOutputs;
        return cleared;
      });
      // Publish only index changes that reached disk. A failed cache write
      // leaves this job's committed index available for a later retry.
      this.persist(job, 0, { ...job.record, steps });
      job.record.steps = steps;
      count += cached.length;
    }
    return count;
  }
  /** Stream persisted and newly produced events until the job reaches a terminal state. */
  async streamEvents(id: string, after: number, signal: AbortSignal, onEvent: (event: JobEvent) => Promise<void> | void): Promise<void> {
    this.ensureOpen();
    safeInteger(after, -1, Number.MAX_SAFE_INTEGER, "after");
    let cursor = after;
    let lastKeepalive = Date.now();
    while (!signal.aborted) {
      const job = this.require(id), revision = job.revision;
      const page = await this.events(id, cursor, 256);
      for (const event of page.events) { if (signal.aborted) return; cursor = event.sequence; await onEvent(event); }
      const current = this.require(id);
      if (cursor + 1 >= current.record.nextSequence && terminal(current.record.status) && !current.abort) return;
      if (!page.events.length && Date.now() - lastKeepalive >= 15_000) {
        await onEvent({ sequence: cursor, time: now(), type: "keepalive" });
        lastKeepalive = Date.now();
      }
      if (!page.hasMore) await this.changed(job, revision, signal, 15_000 - (Date.now() - lastKeepalive));
    }
  }
  async cancel(id: string): Promise<JobRecord> {
    this.ensureOpen();
    const job = this.require(id);
    job.abort?.abort();
    return clone(job.done ? await job.done : job.record);
  }
  private controller(id: string): InteractiveProcessController {
    this.ensureOpen();
    const job = this.require(id);
    if (terminal(job.record.status)) fail("JOB_NOT_RUNNING", "The terminal job has finished");
    if (!job.interactive) fail("TERMINAL_MODE_REQUIRED", "This job has no interactive terminal");
    return job.interactive;
  }
  async input(id: string, data: Buffer): Promise<void> { return this.controller(id).write(data); }
  async resize(id: string, columns: number, rows: number): Promise<void> { return this.controller(id).resize(columns, rows); }
  async eof(id: string): Promise<void> { return this.controller(id).end(); }

  async readArtifact(id: string, artifactId: string, offset = 0, limit = MAX_PAGE_BYTES): Promise<JobArtifact & { data: Buffer; offset: number; nextOffset: number; eof: boolean }> {
    this.ensureOpen();
    safeInteger(offset, 0, Number.MAX_SAFE_INTEGER, "offset");
    safeInteger(limit, 1, MAX_PAGE_BYTES, "limit");
    const job = this.require(id);
    const artifact = job.record.artifacts.find((item) => item.artifactId === artifactId);
    if (!artifact) fail("JOB_ARTIFACT_NOT_FOUND", "Unknown job artifact");
    const path = artifactId === "output" ? join(this.jobDirectory(id), "output.ndjson") : join(this.jobDirectory(id), "artifacts", `${artifactId}.bin`);
    const fd = secureFile(path);
    try {
      if (fstatSync(fd).size !== artifact.size) fail("JOB_ARTIFACT_CHANGED", "Stored artifact size has changed");
      const data = Buffer.alloc(Math.min(limit, Math.max(0, artifact.size - offset)));
      let count = 0;
      while (count < data.length) { const bytes = readSync(fd, data, count, data.length - count, offset + count); if (!bytes) break; count += bytes; }
      return { ...clone(artifact), data: data.subarray(0, count), offset, nextOffset: offset + count, eof: offset + count >= artifact.size };
    } finally { closeSync(fd); }
  }

  async previewArtifact(id: string, artifactId: string, maximum = 256 * 1024): Promise<Record<string, unknown>> {
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 1024 * 1024) fail("JOB_ARTIFACT_PREVIEW_INVALID", "Preview size is outside the allowed range");
    const artifact = this.require(id).record.artifacts.find((item) => item.artifactId === artifactId);
    if (!artifact) fail("JOB_ARTIFACT_NOT_FOUND", "Unknown job artifact");
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < Math.min(artifact.size, maximum)) {
      const chunk = await this.readArtifact(id, artifactId, offset, Math.min(MAX_PAGE_BYTES, maximum - offset));
      chunks.push(chunk.data); offset = chunk.nextOffset;
      if (chunk.eof || !chunk.data.length) break;
    }
    const data = Buffer.concat(chunks);
    const truncated = data.length < artifact.size;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
      const mediaType = artifact.mediaType === "application/octet-stream" ? this.mediaType(artifact.name) : artifact.mediaType;
      let content = text;
      if (/\.(?:json|ndjson)$/i.test(artifact.name) && !truncated) {
        try { content = JSON.stringify(JSON.parse(text), null, 2); } catch { /* keep original text */ }
      }
      return { artifact: clone(artifact), kind: "text", mediaType, content, truncated };
    } catch {
      return { artifact: clone(artifact), kind: "binary", mediaType: artifact.mediaType, dataBase64: data.toString("base64"), truncated };
    }
  }

  async diffArtifact(id: string, artifactId: string, againstId: string): Promise<Record<string, unknown>> {
    const current = this.require(id).record.artifacts.find((item) => item.artifactId === artifactId);
    if (!current) fail("JOB_ARTIFACT_NOT_FOUND", "Unknown job artifact");
    const otherJob = this.require(againstId);
    const previous = otherJob.record.artifacts.find((item) => item.artifactId === artifactId || (item.virtualPath && item.virtualPath === current.virtualPath) || item.name === current.name);
    if (!previous) return { changed: true, kind: "missing", current: clone(current), againstJobId: againstId };
    if (current.sha256 === previous.sha256) return { changed: false, kind: "text", current: clone(current), previous: clone(previous), againstJobId: againstId, diff: "" };
    const left = await this.previewArtifact(againstId, previous.artifactId, 256 * 1024);
    const right = await this.previewArtifact(id, current.artifactId, 256 * 1024);
    if (left.kind !== "text" || right.kind !== "text") return { changed: true, kind: "binary", current: clone(current), previous: clone(previous), againstJobId: againstId };
    const diff = this.unifiedDiff(String(left.content), String(right.content));
    return { changed: true, kind: "text", current: clone(current), previous: clone(previous), againstJobId: againstId, diff, truncated: Boolean(left.truncated || right.truncated) };
  }
  private mediaType(name: string): string {
    if (/\.json$/i.test(name)) return "application/json";
    if (/\.(?:txt|log|md|csv|tsv)$/i.test(name)) return "text/plain; charset=utf-8";
    if (/\.html?$/i.test(name)) return "text/html; charset=utf-8";
    return "application/octet-stream";
  }
  private unifiedDiff(left: string, right: string): string {
    const a = left.split(/\r?\n/).slice(0, 4000), b = right.split(/\r?\n/).slice(0, 4000);
    const lines: string[] = ["--- previous", "+++ current"];
    const length = Math.max(a.length, b.length);
    for (let index = 0; index < length; index += 1) {
      if (a[index] === b[index]) lines.push(` ${a[index] ?? ""}`);
      else { if (a[index] !== undefined) lines.push(`-${a[index]}`); if (b[index] !== undefined) lines.push(`+${b[index]}`); }
    }
    return lines.join("\n");
  }

  private removeDirectory(directory: string): void {
    const target = resolve(directory);
    if (dirname(target) !== this.directory || !UUID.test(basename(target)) || relative(this.directory, target).startsWith("..")) fail("JOB_PATH_DENIED", "Refusing to remove a path outside job storage");
    noLinks(target);
    rmSync(target, { recursive: true, force: true });
  }
  private remove(job: StoredJob): void {
    this.removeDirectory(this.jobDirectory(job.record.jobId));
    this.jobs.delete(job.record.jobId);
    this.totalBytes -= job.diskBytes + job.reserve;
    this.notify(job);
  }
  private prune(): void {
    for (const job of this.jobs.values()) if (terminal(job.record.status) && !job.abort && Date.now() - Date.parse(job.record.updatedAt) >= this.options.retentionMs) this.remove(job);
    while (this.jobs.size > this.options.maxJobs) {
      const oldest = [...this.jobs.values()].filter((job) => terminal(job.record.status) && !job.abort).sort((a, b) => a.record.updatedAt.localeCompare(b.record.updatedAt))[0];
      if (!oldest) break;
      this.remove(oldest);
    }
  }
  async delete(id: string): Promise<void> { this.ensureOpen(); const job = this.require(id); if (!terminal(job.record.status) || job.abort) fail("JOB_BUSY", "Cancel and wait for a job before deleting it"); this.remove(job); }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    clearInterval(this.timer);
    this.closing = (async () => {
      for (const job of this.jobs.values()) { job.abort?.abort(); this.notify(job); }
      try { await Promise.all([this.fingerprinter.close(), Promise.allSettled([...this.jobs.values()].map((job) => job.done))]); }
      finally { this.releaseLock(); }
    })();
    return this.closing;
  }
}
