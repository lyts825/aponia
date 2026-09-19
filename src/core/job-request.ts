import { PosixLoomError } from "./errors.js";
import { isRecord, parseExecutionRequest, type ExecutionRequest } from "./execution-request.js";
import { normalizeVirtual } from "./path.js";

type JobRequestFields = { sessionId?: string; label?: string; artifacts?: string[]; approvalToken?: string };
export type ParsedJobRequest = JobRequestFields & (
  { kind: "task"; taskId: string; parameters?: Record<string, unknown> }
  | { kind: "execution"; execution: ExecutionRequest }
);

/** Shared, side-effect-free validation before either transport creates resources. */
export function parseJobRequest(value: unknown, options: { code?: string; requireSession?: boolean } = {}): ParsedJobRequest {
  const invalid = (message: string): never => { throw new PosixLoomError(options.code ?? "HTTP_WORKBENCH_INVALID", message); };
  if (!isRecord(value)) return invalid("Job request must be an object");
  if (value.sessionId === undefined) {
    if (options.requireSession !== false) return invalid("sessionId is required");
  } else if (typeof value.sessionId !== "string" || !value.sessionId.length) return invalid("sessionId is required");
  if (value.label !== undefined && (typeof value.label !== "string" || value.label.length > 256 || value.label.includes("\0"))) return invalid("Job label must be a NUL-free string of at most 256 characters");
  let artifacts: string[] | undefined;
  if (value.artifacts !== undefined) {
    if (!Array.isArray(value.artifacts) || value.artifacts.length > 64) return invalid("Expected at most 64 artifact paths");
    artifacts = value.artifacts.map((path) => {
      if (typeof path !== "string" || path.length > 32768 || !path.startsWith("/") || path.includes(":") || path.includes("\0")) return invalid("Artifacts require normalized absolute virtual file paths");
      let normalized: string;
      try { normalized = normalizeVirtual(path); }
      catch { return invalid("Artifacts require normalized absolute virtual file paths"); }
      if (normalized !== path) return invalid("Artifacts require normalized absolute virtual file paths");
      return path;
    });
  }
  if (value.approvalToken !== undefined && (typeof value.approvalToken !== "string" || !/^[A-Za-z0-9_-]{32,256}$/.test(value.approvalToken))) return invalid("approvalToken must be a bounded opaque token");
  const fields = { sessionId: value.sessionId as string | undefined, label: value.label as string | undefined, artifacts, approvalToken: value.approvalToken as string | undefined };
  if (value.taskId !== undefined) {
    if (typeof value.taskId !== "string" || !value.taskId.length || value.input !== undefined || value.terminal !== undefined) return invalid("Task jobs require a taskId and cannot also specify input or terminal");
    if (value.parameters !== undefined && !isRecord(value.parameters)) return invalid("Task parameters must be an object");
    return { ...fields, kind: "task", taskId: value.taskId, parameters: value.parameters as Record<string, unknown> | undefined };
  }
  const execution = parseExecutionRequest(value, { code: options.code ?? "HTTP_WORKBENCH_INVALID" });
  // Standalone job requests carry approvalToken at the same top level as task
  // jobs. The shared execution parser also validates it, so expose it through
  // the common parsed shape without including it in the approval fingerprint.
  return { ...fields, approvalToken: execution.approvalToken ?? fields.approvalToken, kind: "execution", execution };
}
