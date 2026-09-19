import { randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { PosixLoomError } from "../core/errors.js";
import { JobManager } from "../core/jobs.js";
import { parseJobRequest } from "../core/job-request.js";
import { parseTaskDefinition, ProjectTaskStore, resolveTaskDefinition } from "../core/tasks.js";
import { PosixLoomService } from "../core/service.js";
import { diagnosticReport } from "../core/diagnostics.js";
import type { RuntimeManager } from "../core/runtime.js";

function json(value: unknown): string { return JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item, 2); }
function compactJson(value: unknown): string { return JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item); }
const usage = () => new PosixLoomError("CLI_WORKBENCH_INVALID", "Use secret keygen|list|set|delete [reference] [--request secret-value-file]; trigger list|preview|save|pause|resume|run|delete [id] [--request trigger.json]; report [--taskId id]; cache clear; task list|show|run <id> [--param name=value] [--json]; job list|show|events|stream|recovery|resume|search|reports|cancel|delete|preview|diff|submit [id] [--request file] [--artifact id] [--against job-id] [--q text] [--status status] [--from ISO-date] [--to ISO-date] [--taskId id] [--cursor token] [--limit n] [--accept-changes] [--api-url url]; checkpoint list|save|restore|fork|delete [id] [--env-key name] [--api-url url]; diagnostics [--job id] [--api-url url] [--output file]");

class RemoteRequestError extends PosixLoomError {
  constructor(code: string, message: string, readonly status: number) { super(code, message); }
}
// These responses are emitted before job admission. Other failures, including
// broken connections or a lost success body, leave ownership uncertain.
const submissionRejections = new Set(["HTTP_WORKBENCH_INVALID", "TASK_NOT_FOUND", "TASK_INVALID", "JOB_REQUEST_INVALID", "JOB_ARTIFACT_PATH_INVALID", "JOB_LIMIT_REACHED", "JOB_STORAGE_FULL", "SESSION_NOT_FOUND", "JOB_STORE_LOCKED", "SERVER_BUSY", "HTTP_BODY_TOO_LARGE", "HTTP_UNAUTHORIZED", "HTTP_FORBIDDEN"]);

/** Project tasks run locally; jobs and checkpoints address a persistent HTTP service. */
export async function workbenchCommand(runtime: RuntimeManager, args: string[]): Promise<void> {
  const [group] = args;
  const positional: string[] = [];
  const params: Record<string, string> = Object.create(null);
  const envKeys: string[] = [];
  let apiUrl: string | undefined;
  let token = process.env.POSIXLOOM_HTTP_TOKEN;
  let requestFile: string | undefined;
  let output: string | undefined;
  let name: string | undefined;
  let sessionId: string | undefined;
  let jobId: string | undefined;
  let artifactId: string | undefined;
  let againstJobId: string | undefined;
  let maximum: number | undefined;
  let after = -1;
  let asJson = false;
  let acceptChanges = false;
  const filters = new URLSearchParams();
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--accept-changes") { acceptChanges = true; continue; }
    if (arg === "--json") { asJson = true; continue; }
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    const value = args[++index];
    if (!value || value.startsWith("--")) throw usage();
    if (["--q", "--status", "--from", "--to", "--taskId", "--cursor", "--limit", "--stepId", "--stream"].includes(arg)) filters.set(arg.slice(2), value);
    else if (arg === "--api-url") apiUrl = value;
    else if (arg === "--token") token = value;
    else if (arg === "--request") requestFile = value;
    else if (arg === "--output") output = value;
    else if (arg === "--session") sessionId = value;
    else if (arg === "--job") jobId = value;
    else if (arg === "--artifact") artifactId = value;
    else if (arg === "--against") againstJobId = value;
    else if (arg === "--maximum") {
      maximum = Number(value);
      if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 1024 * 1024) throw usage();
    }
    else if (arg === "--name") name = value;
    else if (arg === "--env-key") envKeys.push(value);
    else if (arg === "--after") {
      after = Number(value);
      if (!Number.isSafeInteger(after) || after < -1) throw usage();
    } else if (arg === "--param") {
      const equal = value.indexOf("=");
      if (equal < 1) throw usage();
      params[value.slice(0, equal)] = value.slice(equal + 1);
    } else throw usage();
  }
  const [action, id] = positional;
  const service = new PosixLoomService(runtime);
  const emit = async (value: unknown): Promise<void> => {
    const text = json(value) + "\n";
    if (output) await writeFile(output, text, { encoding: "utf8", flag: "wx" });
    else process.stdout.write(text);
  };
  if (group === "secret" && action === "keygen") { await emit({ key: randomBytes(32).toString("base64") }); return; }
  if (group === "task") {
    if (positional.length > (action === "list" ? 1 : 2)) throw usage();
    const tasks = new ProjectTaskStore(service);
    if (action === "list") { await emit({ tasks: await tasks.list() }); return; }
    if (!id) throw usage();
    if (action === "show") {
      const definition = (await tasks.list()).find((task) => task.id === id);
      if (!definition) throw new PosixLoomError("TASK_NOT_FOUND", "Unknown project task");
      await emit(definition); return;
    }
    if (action !== "run") throw usage();
    const resolved = await tasks.resolve(id, params);
    const jobs = await JobManager.create(service);
    const createdSession = service.createSession();
    let activeId: string | undefined;
    let cursor = -1;
    let polling = false;
    const poll = async (): Promise<void> => {
      if (polling || !activeId || asJson) return;
      polling = true;
      try {
        let more = true;
        while (more) {
          const page = await jobs.events(activeId, cursor, 256);
          for (const event of page.events) {
            if (event.type === "output") {
              const stream = event.stream === "stderr" ? process.stderr : process.stdout;
              stream.write(Buffer.from(event.dataBase64 as string, "base64"));
            }
          }
          cursor = page.nextSequence; more = page.hasMore;
        }
      } finally { polling = false; }
    };
    const cancel = (): void => { if (activeId) void jobs.cancel(activeId).catch(() => undefined); };
    process.once("SIGINT", cancel);
    let timer: NodeJS.Timeout | undefined;
    try {
      const job = await jobs.submit({ sessionId: createdSession, ...resolved });
      activeId = job.jobId;
      timer = setInterval(() => { void poll().catch(() => undefined); }, 100);
      const result = await jobs.wait(job.jobId);
      clearInterval(timer);
      // Join an in-progress read before the final drain.
      while (polling) await new Promise((resolve) => setTimeout(resolve, 10));
      await poll();
      if (asJson) await emit({ job: result });
      else process.stderr.write(`\nJob ${result.jobId}: ${result.status}\n`);
      if (result.status !== "completed") process.exitCode = result.status === "cancelled" ? 130 : 1;
    } finally {
      if (timer) clearInterval(timer);
      process.off("SIGINT", cancel);
      await jobs.close();
    }
    return;
  }
  if (group === "diagnostics" && !apiUrl && !jobId) { await emit(diagnosticReport(service)); return; }
  let origin: URL;
  try { origin = new URL(apiUrl ?? "http://127.0.0.1:7331"); } catch { throw usage(); }
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password) throw usage();
  const api = async (path: string, method = "GET", body?: unknown): Promise<any> => {
    const response = await fetch(new URL(`/api/v1${path}`, origin.origin), {
      method, signal: AbortSignal.timeout(30000),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(path === "/jobs" && method === "POST" ? { "idempotency-key": randomUUID() } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new RemoteRequestError(result.error?.code ?? "HTTP_REQUEST_FAILED", result.error?.message ?? `HTTP ${response.status}`, response.status);
    return result;
  };
  const streamApi = async (path: string): Promise<void> => {
    if (output) throw usage();
    const response = await fetch(new URL(`/api/v1${path}`, origin.origin), {
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept: "application/x-ndjson" },
    });
    if (!response.ok) {
      let result: any = {};
      try { result = await response.json(); } catch { /* keep an empty error */ }
      throw new RemoteRequestError(result.error?.code ?? "HTTP_REQUEST_FAILED", result.error?.message ?? `HTTP ${response.status}`, response.status);
    }
    if (!response.body) throw new PosixLoomError("HTTP_STREAM_FAILED", "The server did not return an event stream");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    try {
      while (true) {
        const chunk = await reader.read();
        pending += decoder.decode(chunk.value ?? new Uint8Array(), { stream: !chunk.done });
        let newline = pending.indexOf("\n");
        while (newline >= 0) {
          const line = pending.slice(0, newline).trim();
          pending = pending.slice(newline + 1);
          if (line) process.stdout.write(`${compactJson(JSON.parse(line))}\n`);
          newline = pending.indexOf("\n");
        }
        if (chunk.done) break;
      }
      const tail = pending.trim();
      if (tail) process.stdout.write(`${compactJson(JSON.parse(tail))}\n`);
    } finally { reader.releaseLock(); }
  };
  if (group === "diagnostics") { await emit((await api(`/diagnostics${jobId ? `?jobId=${encodeURIComponent(jobId)}` : ""}`)).report); return; }
  if (group === "secret") {
    if (action === "list") await emit(await api("/secrets"));
    else if (action === "delete" && id) await emit(await api("/secrets/" + encodeURIComponent(id), "DELETE"));
    else if (action === "set" && id && requestFile) {
      const value = await readFile(requestFile, "utf8");
      if (Buffer.byteLength(value) > 32768) throw usage();
      await emit(await api("/secrets/" + encodeURIComponent(id), "PUT", { value }));
    } else throw usage();
    return;
  }
  if (group === "trigger") {
    if (action === "list") await emit(await api("/triggers"));
    else if ((action === "save" || action === "preview") && requestFile) {
      const bytes = await readFile(requestFile); if (bytes.length > 1024 * 1024) throw usage();
      const body = JSON.parse(bytes.toString("utf8"));
      await emit(await api(action === "preview" ? "/approvals" : "/triggers", "POST", body.trigger ? body : { trigger: body }));
    } else if (id && ["pause", "resume", "run", "delete"].includes(action)) await emit(await api("/triggers/" + encodeURIComponent(id) + (action === "delete" ? "" : "/" + action), action === "delete" ? "DELETE" : "POST", action === "delete" ? undefined : {}));
    else throw usage();
    return;
  }
  if (group === "report") { await emit(await api("/reports?" + filters)); return; }
  if (group === "cache" && action === "clear") { await emit(await api("/cache", "DELETE")); return; }
  if (group === "job") {
    if (sessionId) filters.set("sessionId", sessionId);
    if (action === "list") { await emit(await api("/jobs?" + filters)); return; }
    if (action === "submit") {
      if (!requestFile) throw usage();
      const bytes = await readFile(requestFile);
      if (bytes.length > 1024 * 1024) throw new PosixLoomError("CLI_WORKBENCH_INVALID", "Job request exceeds 1 MiB");
      const body = JSON.parse(bytes.toString("utf8"));
      if (!body || typeof body !== "object" || Array.isArray(body)) throw usage();
      body.sessionId ??= sessionId;
      const parsed = parseJobRequest(body, { code: "CLI_WORKBENCH_INVALID", requireSession: false });
      if (parsed.kind === "task") {
        const listing = await api("/tasks");
        const definition = Array.isArray(listing.tasks) ? listing.tasks.find((task: any) => task?.id === parsed.taskId) : undefined;
        if (!definition) throw new PosixLoomError("TASK_NOT_FOUND", "Unknown project task");
        resolveTaskDefinition(parseTaskDefinition(definition), parsed.parameters);
      }
      const createdSession = parsed.sessionId === undefined ? (await api("/sessions", "POST", {})).sessionId as string : undefined;
      body.sessionId ??= createdSession;
      let result;
      try { result = await api("/jobs", "POST", body); }
      catch (error) {
        if (createdSession && error instanceof RemoteRequestError && error.status >= 400 && error.status < 500 && submissionRejections.has(error.code)) {
          await api(`/sessions/${encodeURIComponent(createdSession)}`, "DELETE").catch(() => undefined);
        }
        throw error;
      }
      await emit(result); return;
    }
    if (!id) throw usage();
    const path = `/jobs/${encodeURIComponent(id)}`;
    if (action === "show") await emit(await api(path));
    else if (action === "events") await emit(await api(`${path}/events?after=${after}`));
    else if (action === "stream") await streamApi(`${path}/stream?after=${after}`);
    else if (action === "resume") await emit(await api(`${path}/resume`, "POST", { ...(sessionId ? { sessionId } : {}), ...(acceptChanges ? { acceptChanges: true } : {}) }));
    else if (action === "recovery" || action === "reports") await emit(await api(path + "/" + action));
    else if (action === "search") { filters.set("after", String(after)); await emit(await api(path + "/search?" + filters)); }
    else if (action === "preview") {
      if (!artifactId) throw usage();
      const query = maximum === undefined ? "" : `?maximum=${maximum}`;
      await emit(await api(`${path}/preview/${encodeURIComponent(artifactId)}${query}`));
    } else if (action === "diff") {
      if (!artifactId || !againstJobId) throw usage();
      await emit(await api(`${path}/diff/${encodeURIComponent(artifactId)}?against=${encodeURIComponent(againstJobId)}`));
    }
    else if (action === "cancel") await emit(await api(`${path}/cancel`, "POST", {}));
    else if (action === "delete") await emit(await api(path, "DELETE"));
    else throw usage();
    return;
  }
  if (group === "checkpoint") {
    if (action === "list") { await emit(await api("/checkpoints")); return; }
    if (!id) throw usage();
    if (action === "save") await emit(await api(`/sessions/${encodeURIComponent(id)}/checkpoint`, "POST", { name, envKeys }));
    else if (action === "fork") await emit(await api(`/sessions/${encodeURIComponent(id)}/fork`, "POST", {}));
    else if (action === "restore") await emit(await api(`/checkpoints/${encodeURIComponent(id)}/restore`, "POST", {}));
    else if (action === "delete") await emit(await api(`/checkpoints/${encodeURIComponent(id)}`, "DELETE"));
    else throw usage();
    return;
  }
  throw usage();
}
