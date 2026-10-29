import { PosixLoomError } from "../core/errors.js";
import { ApprovalManager, approvalReasons } from "../core/approvals.js";
import { parseJobRequest } from "../core/job-request.js";
import { JobManager, type JobEvent, type JobStep } from "../core/jobs.js";
import { RuntimeSecretProvider } from "../core/secret-store.js";
import { TriggerManager } from "../core/triggers.js";
import type { WorkflowOptions } from "../core/workflow.js";
import { ProjectTaskStore, type ResolvedProjectTask } from "../core/tasks.js";
import { SessionCheckpointStore } from "../core/checkpoints.js";
import { diagnosticReport } from "../core/diagnostics.js";
import type { PosixLoomService } from "../core/service.js";
import { redactEnvForTransport } from "../core/env.js";
import type { SessionState } from "../core/types.js";

export const WORKBENCH_CAPABILITIES = ["jobs-v1", "job-output-resume", "job-events-stream-v1", "job-resume-v1", "artifacts-v1", "artifact-preview-v1", "artifact-diff-v1", "project-tasks-v1", "session-checkpoints", "session-fork", "terminal-jobs", "diagnostic-export", "approvals-v1", "secret-refs-v1", "job-recovery-v1", "workflow-parallel-v1", "step-cache-v1", "job-search-v1", "job-summary-v1", "test-reports-v1", "secrets-v1", "task-triggers-v1"];

export function isWorkbenchRoute(path: string): boolean {
  return /^\/api\/v1\/(?:jobs|tasks|checkpoints|diagnostics|approvals|secrets|triggers|reports|cache)(?:\/|$)/.test(path)
    || /^\/api\/v1\/sessions\/[^/]+\/(?:checkpoint|fork)$/.test(path);
}

const invalid = (message: string): never => { throw new PosixLoomError("HTTP_WORKBENCH_INVALID", message); };
function jsonState(state: SessionState): Record<string, unknown> {
  return { version: state.version.toString(), cwd: state.cwd, exportedEnv: redactEnvForTransport(state.exportedEnv) };
}
function segment(value: string): string {
  let decoded: string;
  try { decoded = decodeURIComponent(value); } catch { return invalid("Invalid path encoding"); }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(decoded)) return invalid("Invalid resource identifier");
  return decoded;
}
function integer(value: string | null, fallback: number, minimum: number, maximum: number): number {
  const result = value === null ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) return invalid(`Expected an integer between ${minimum} and ${maximum}`);
  return result;
}
function stringList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64 || value.some((item) => typeof item !== "string" || item.length > 32768 || item.includes("\0"))) return invalid("Expected at most 64 paths");
  return value as string[];
}

/** Optional resources are opened lazily so legacy execution remains lightweight. */
export class WorkbenchHttp {
  private jobsPromise?: Promise<JobManager>;
  private stopped = false;
  readonly tasks: ProjectTaskStore;
  readonly checkpoints: SessionCheckpointStore;
  readonly secretProvider: RuntimeSecretProvider;
  readonly triggers: TriggerManager;
  constructor(readonly service: PosixLoomService, readonly approvals = new ApprovalManager()) {
    this.tasks = new ProjectTaskStore(service);
    this.checkpoints = new SessionCheckpointStore(service);
    this.secretProvider = new RuntimeSecretProvider(service.runtime.config.dataRoot);
    this.triggers = new TriggerManager(service, this.tasks, () => this.jobs());
  }
  private jobs(): Promise<JobManager> {
    if (this.stopped) throw new PosixLoomError("SERVER_BUSY", "Job service is shutting down");
    this.jobsPromise ??= JobManager.create(this.service, { secretProvider: this.secretProvider }).catch((error) => { this.jobsPromise = undefined; throw error; });
    return this.jobsPromise;
  }
  private approvalBody(body: Record<string, unknown>): Record<string, unknown> {
    const copy = { ...body };
    delete copy.approvalToken;
    return copy;
  }
  private async approvalPreview(body: Record<string, unknown>): Promise<{ sessionId: string; request: unknown; preview?: unknown; resolved?: ResolvedProjectTask }> {
    if (body.trigger !== undefined) {
      const subject = await this.triggers.describe(body.trigger);
      return { sessionId: "trigger:" + subject.trigger.id, request: subject, preview: subject };
    }
    const parsed = parseJobRequest(this.approvalBody(body), { code: "HTTP_WORKBENCH_INVALID" });
    if (!parsed.sessionId) throw new PosixLoomError("HTTP_WORKBENCH_INVALID", "sessionId is required");
    this.service.sessionSnapshot(parsed.sessionId);
    if (parsed.kind === "execution") {
      const statePolicy = parsed.execution.secretRefs && Object.keys(parsed.execution.secretRefs).length ? "isolated" as const : parsed.execution.statePolicy;
      const request = { sessionId: parsed.sessionId, input: parsed.execution.input, cwd: parsed.execution.cwd, envDelta: parsed.execution.envDelta, secretRefs: parsed.execution.secretRefs, timeoutMs: parsed.execution.timeoutMs, statePolicy };
      const preview = approvalReasons(request).length ? await this.service.explain({ sessionId: parsed.sessionId, ...(parsed.execution.input.kind === "argv" ? { kind: "argv", argv: parsed.execution.input.argv } : { kind: "text", raw: parsed.execution.input.raw }), cwd: parsed.execution.cwd, envDelta: parsed.execution.envDelta, statePolicy, timeoutMs: parsed.execution.timeoutMs }) : undefined;
      return { sessionId: parsed.sessionId, request, preview };
    }
    const resolved = await this.tasks.resolve(parsed.taskId, parsed.parameters);
    const request = { sessionId: parsed.sessionId, taskId: parsed.taskId, parameters: parsed.parameters, artifacts: parsed.artifacts ?? resolved.artifacts, steps: resolved.steps, workflow: resolved.workflow };
    const first = resolved.steps[0];
    const preview = approvalReasons(request).length ? await this.service.explain({ sessionId: parsed.sessionId, ...(first.input.kind === "argv" ? { kind: "argv", argv: first.input.argv } : { kind: "text", raw: first.input.raw }), cwd: first.cwd, envDelta: first.envDelta, statePolicy: first.statePolicy, timeoutMs: first.timeoutMs }) : undefined;
    return { sessionId: parsed.sessionId, request, preview, resolved };
  }
  async start(): Promise<void> { await this.triggers.start(); }
  async close(): Promise<void> {
    await this.triggers.stop();
    this.stopped = true;
    if (this.jobsPromise) await (await this.jobsPromise).close();
    await this.triggers.drain();
  }
  async handle(method: string, url: URL, body: Record<string, unknown>, clientId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    if (this.stopped) throw new PosixLoomError("SERVER_BUSY", "Job service is shutting down");
    const path = url.pathname;
    const ok = (result: Record<string, unknown>, status = 200) => ({ status, body: result });
    if (path === "/api/v1/secrets" && method === "GET") return ok({ secrets: await this.secretProvider.vault.list(), unlocked: this.secretProvider.vault.unlocked });
    const secret = path.match(/^\/api\/v1\/secrets\/([^/]+)$/);
    if (secret) {
      const reference = decodeURIComponent(secret[1]);
      if (method === "PUT") { await this.secretProvider.vault.put(reference, body.value as string); return ok({ saved: true }); }
      if (method === "DELETE") { await this.secretProvider.vault.delete(reference); return ok({ deleted: true }); }
    }
    if (path === "/api/v1/cache" && method === "DELETE") return ok({ cleared: (await this.jobs()).clearCache() });
    if (path === "/api/v1/reports" && method === "GET") return ok({ history: (await this.jobs()).reportHistory(url.searchParams.get("taskId") ?? undefined) });
    if (path === "/api/v1/triggers") {
      if (method === "GET") return ok({ triggers: await this.triggers.list() });
      if (method === "POST") {
        const subject = await this.triggers.describe(body.trigger);
        this.approvals.assert({ sessionId: "trigger:" + subject.trigger.id, request: subject }, body.approvalToken as string | undefined);
        return ok({ trigger: await this.triggers.save(subject.trigger, subject.fingerprint) }, 201);
      }
    }
    const trigger = path.match(/^\/api\/v1\/triggers\/([^/]+)(?:\/(pause|resume|run))?$/);
    if (trigger) {
      const id = segment(trigger[1]);
      if (!trigger[2] && method === "DELETE") { await this.triggers.delete(id); return ok({ deleted: true }); }
      if (trigger[2] === "run" && method === "POST") return ok(await this.triggers.fire(id), 202);
      if (method === "POST" && (trigger[2] === "pause" || trigger[2] === "resume")) { await this.triggers.setEnabled(id, trigger[2] === "resume"); return ok({ updated: true }); }
    }
    if (path === "/api/v1/diagnostics" && method === "GET") {
      const id = url.searchParams.get("jobId");
      return ok({ report: diagnosticReport(this.service, id ? (await this.jobs()).get(segment(id)) : undefined) });
    }
    if (path === "/api/v1/approvals" && method === "POST") {
      const subject = await this.approvalPreview(body);
      const issue = this.approvals.issue({ sessionId: subject.sessionId, request: subject.request });
      return ok({ approval: { ...issue, preview: subject.preview } }, 201);
    }
    if (path === "/api/v1/tasks") {
      if (method === "GET") return ok({ tasks: await this.tasks.list() });
      if (method === "POST") return ok({ ...await this.tasks.saveManifest(body) });
    }
    const task = path.match(/^\/api\/v1\/tasks\/([^/]+)$/);
    if (task && method === "DELETE") { await this.tasks.delete(segment(task[1])); return ok({ deleted: true }); }
    if (path === "/api/v1/checkpoints" && method === "GET") return ok({ checkpoints: await this.checkpoints.list() });
    const checkpoint = path.match(/^\/api\/v1\/checkpoints\/([^/]+)(\/restore)?$/);
    if (checkpoint) {
      const id = segment(checkpoint[1]);
      if (checkpoint[2] && method === "POST") {
        const sessionId = await this.checkpoints.restore(id);
        return ok({ sessionId, state: jsonState(this.service.sessionSnapshot(sessionId)) }, 201);
      }
      if (!checkpoint[2] && method === "DELETE") { await this.checkpoints.delete(id); return ok({ deleted: true }); }
    }
    const session = path.match(/^\/api\/v1\/sessions\/([^/]+)\/(checkpoint|fork)$/);
    if (session && method === "POST") {
      const id = segment(session[1]);
      if (session[2] === "fork") {
        const sessionId = await this.checkpoints.fork(id);
        return ok({ sessionId, state: jsonState(this.service.sessionSnapshot(sessionId)) }, 201);
      }
      if (body.name !== undefined && typeof body.name !== "string") return invalid("Checkpoint name must be a string");
      return ok({ checkpoint: await this.checkpoints.save(id, { name: body.name as string | undefined, envKeys: stringList(body.envKeys) }) }, 201);
    }
    if (path === "/api/v1/jobs") {
      const jobs = await this.jobs();
      if (method === "GET") {
        const { view, ...query } = Object.fromEntries(url.searchParams);
        if (view !== undefined && view !== "full" && view !== "summary") return invalid("Job view must be full or summary");
        const parsed = { ...query, limit: integer(url.searchParams.get("limit"), 50, 1, 200) };
        return ok(view === "summary" ? jobs.querySummaries(parsed) : jobs.query(parsed));
      }
      if (method === "POST") {
        const parsed = parseJobRequest(body);
        const sessionId = parsed.sessionId!;
        this.service.sessionSnapshot(sessionId);
        const approvalSubject = await this.approvalPreview(body);
        this.approvals.assert({ sessionId: approvalSubject.sessionId, request: approvalSubject.request }, parsed.approvalToken);
        let steps: JobStep[];
        let { artifacts, label } = parsed;
        let terminal;
        let workflow: WorkflowOptions | undefined;
        if (parsed.kind === "task") {
          const resolved = approvalSubject.resolved!;
          steps = resolved.steps;
          artifacts = artifacts ?? resolved.artifacts;
          label ??= resolved.label;
          workflow = resolved.workflow;
        } else {
          const { input, cwd, envDelta, statePolicy, timeoutMs } = parsed.execution;
          steps = [{ id: "command", input, cwd, envDelta, secretRefs: parsed.execution.secretRefs, statePolicy: parsed.execution.secretRefs && Object.keys(parsed.execution.secretRefs).length ? "isolated" : statePolicy, timeoutMs }];
          terminal = parsed.execution.terminal;
        }
        return ok({ job: await jobs.submit({ sessionId, label, steps, artifacts, terminal, clientId, workflow, taskId: parsed.kind === "task" ? parsed.taskId : undefined }) }, 202);
      }
    }
    const job = path.match(/^\/api\/v1\/jobs\/([^/]+)(?:\/(events|stream|resume|recovery|search|reports|cancel|input|resize|eof|artifacts|preview|diff)(?:\/([^/]+))?)?$/);
    if (job) {
      const id = segment(job[1]);
      const action = job[2];
      const jobs = await this.jobs();
      if (!action && method === "GET") return ok({ job: jobs.get(id) });
      if (!action && method === "DELETE") { await jobs.delete(id); return ok({ deleted: true }); }
      if (action === "events" && method === "GET") return ok(await jobs.events(id, integer(url.searchParams.get("after"), -1, -1, Number.MAX_SAFE_INTEGER), integer(url.searchParams.get("limit"), 256, 1, 1024)));
      if (action === "resume" && method === "POST") return ok({ job: await jobs.resume(id, clientId, body) }, 202);
      if (action === "recovery" && method === "GET") return ok({ recovery: jobs.recovery(id) });
      if (action === "reports" && method === "GET") { const record = jobs.get(id); return ok({ reports: record.reports ?? [], errors: record.reportErrors ?? [] }); }
      if (action === "search" && method === "GET") return ok(await jobs.searchOutput(id, url.searchParams.get("q") ?? "", { after: integer(url.searchParams.get("after"), -1, -1, Number.MAX_SAFE_INTEGER), limit: integer(url.searchParams.get("limit"), 50, 1, 200), stepId: url.searchParams.get("stepId") ?? undefined, stream: url.searchParams.get("stream") ?? undefined }));
      if (action === "cancel" && method === "POST") { await jobs.cancel(id); return ok({ job: jobs.get(id) }); }
      if (action === "input" && method === "POST") {
        const encoded = body.dataBase64;
        if (typeof encoded !== "string" || encoded.length % 4 !== 0 || encoded.length > 87384 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return invalid("Terminal input must be canonical Base64 up to 64 KiB");
        const data = Buffer.from(encoded, "base64");
        if (data.toString("base64") !== encoded || data.length > 64 * 1024) return invalid("Terminal input must be canonical Base64 up to 64 KiB");
        await jobs.input(id, data); return ok({ delivered: true });
      }
      if (action === "resize" && method === "POST") { await jobs.resize(id, body.columns as number, body.rows as number); return ok({ resized: true }); }
      if (action === "eof" && method === "POST") { await jobs.eof(id); return ok({ delivered: true }); }
      if (action === "artifacts" && job[3] && method === "GET") {
        const chunk = await jobs.readArtifact(id, segment(job[3]), integer(url.searchParams.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER), integer(url.searchParams.get("limit"), 262144, 1, 1024 * 1024));
        const { data, ...metadata } = chunk;
        return ok({ ...metadata, dataBase64: data.toString("base64") });
      }
      if (action === "preview" && job[3] && method === "GET") return ok({ preview: await jobs.previewArtifact(id, job[3], integer(url.searchParams.get("maximum"), 256 * 1024, 1, 1024 * 1024)) });
      if (action === "diff" && job[3] && method === "GET") {
        const against = url.searchParams.get("against");
        if (!against) throw new PosixLoomError("HTTP_QUERY_INVALID", "against job id is required");
        return ok({ diff: await jobs.diffArtifact(id, job[3], segment(against)) });
      }
    }
    throw new PosixLoomError("HTTP_METHOD_NOT_ALLOWED", "Method is not supported for this workbench resource");
  }

  async streamJobEvents(id: string, after: number, signal: AbortSignal, onEvent: (event: JobEvent) => Promise<void> | void): Promise<void> {
    return (await this.jobs()).streamEvents(id, after, signal, onEvent);
  }
  async getJob(id: string): Promise<ReturnType<JobManager["get"]>> {
    return (await this.jobs()).get(id);
  }
}
