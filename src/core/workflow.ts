import { PosixLoomError } from "./errors.js";
import { isRecord } from "./execution-request.js";
import { normalizeVirtual } from "./path.js";
import { envMutationClass, isSensitiveEnvKey } from "./env.js";

export type StepCondition = "success" | "failure" | "always";
export interface StepCache { inputs: string[]; outputs: string[] }
export interface ReportDeclaration { path: string; format: "junit" | "json" }
export interface WorkflowOptions {
  maxParallel?: number;
  failFast?: boolean;
  checkpointEnvKeys?: string[];
  recoveryInputs?: string[];
  reports?: ReportDeclaration[];
}
/** Root cleanup steps implicitly depend on all ordinary work. Validate those edges too. */
export function expandCleanupDependencies<T extends { id: string; when?: StepCondition; dependsOn?: string[] }>(steps: T[]): void {
  const ordinary = steps.filter((step) => (step.when ?? "success") === "success").map((step) => step.id);
  for (const step of steps) if (step.when && step.when !== "success" && !step.dependsOn?.length) step.dependsOn = [...ordinary];
}
function invalid(message: string): never { throw new PosixLoomError("WORKFLOW_INVALID", message); }
export function fileList(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length > 64 || value.some((path) => typeof path !== "string" || path.length > 1024 || !path.startsWith("/") || normalizeVirtual(path) !== path || path === "/")) invalid(name + " requires at most 64 normalized absolute virtual file paths");
  return [...new Set(value as string[])];
}
export function parseCache(value: unknown): StepCache | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).some((key) => !["inputs", "outputs"].includes(key))) invalid("cache requires inputs and outputs");
  const inputs = fileList(value.inputs, "cache.inputs"), outputs = fileList(value.outputs, "cache.outputs");
  if (!inputs.length || !outputs.length) invalid("Cache inputs and outputs cannot be empty");
  return { inputs, outputs };
}
export function parseCondition(value: unknown): StepCondition | undefined {
  if (value === undefined || value === "success" || value === "failure" || value === "always") return value;
  return invalid("when must be success, failure or always");
}
export function parseWorkflow(value: unknown): WorkflowOptions {
  if (value === undefined) return {};
  if (!isRecord(value) || Object.keys(value).some((key) => !["maxParallel", "failFast", "checkpointEnvKeys", "recoveryInputs", "reports"].includes(key))) invalid("Unknown workflow option");
  const result: WorkflowOptions = {};
  if (value.maxParallel !== undefined) {
    if (!Number.isSafeInteger(value.maxParallel) || (value.maxParallel as number) < 1 || (value.maxParallel as number) > 16) invalid("maxParallel must be 1..16");
    result.maxParallel = value.maxParallel as number;
  }
  if (value.failFast !== undefined) {
    if (typeof value.failFast !== "boolean") invalid("failFast must be boolean");
    result.failFast = value.failFast;
  }
  if (value.checkpointEnvKeys !== undefined) {
    if (!Array.isArray(value.checkpointEnvKeys) || value.checkpointEnvKeys.length > 64 || value.checkpointEnvKeys.some((key) => typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || isSensitiveEnvKey(key) || envMutationClass(key) !== "user-mutable")) invalid("checkpointEnvKeys must name non-sensitive, user-mutable environment keys");
    result.checkpointEnvKeys = [...new Set(value.checkpointEnvKeys as string[])];
  }
  if (value.recoveryInputs !== undefined) result.recoveryInputs = fileList(value.recoveryInputs, "recoveryInputs");
  if (value.reports !== undefined) {
    if (!Array.isArray(value.reports) || value.reports.length > 16) invalid("reports accepts at most 16 files");
    result.reports = value.reports.map((entry) => {
      if (!isRecord(entry) || !["junit", "json"].includes(entry.format as string) || Object.keys(entry).some((key) => !["path", "format"].includes(key))) invalid("Report requires path and format");
      return { path: fileList([entry.path], "reports.path")[0], format: entry.format as "junit" | "json" };
    });
  }
  return result;
}
