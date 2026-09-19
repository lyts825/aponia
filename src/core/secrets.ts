import { PosixLoomError } from "./errors.js";
import { EXECUTION_LIMITS } from "./execution-request.js";

/** A secret provider is intentionally tiny so hosts can bridge a vault without
 * handing credentials to the runtime's persistence layer. */
export interface SecretProvider {
  get(reference: string): Promise<string | undefined> | string | undefined;
}

/** Development/CI provider backed by POSIXLOOM_SECRET_<REFERENCE> variables. */
export class EnvironmentSecretProvider implements SecretProvider {
  constructor(private readonly environment: NodeJS.ProcessEnv = process.env) {}
  get(reference: string): string | undefined {
    const key = `POSIXLOOM_SECRET_${reference.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase()}`;
    return this.environment[key];
  }
}

/** Resolve references into a transient env delta. Values are never returned by
 * the job metadata APIs; callers should merge this result only for execution. */
export async function resolveSecretRefs(
  refs: Record<string, string> | undefined,
  provider: SecretProvider = new EnvironmentSecretProvider(),
): Promise<Record<string, string>> {
  if (!refs) return {};
  const resolved: Record<string, string> = Object.create(null);
  let bytes = 0;
  for (const [key, reference] of Object.entries(refs)) {
    const value = await provider.get(reference);
    if (value === undefined) throw new PosixLoomError("SECRET_NOT_FOUND", `Secret reference is not available: ${reference}`, { key, reference });
    if (typeof value !== "string" || value.includes("\0")) throw new PosixLoomError("SECRET_INVALID", `Secret reference returned an invalid value: ${reference}`, { reference });
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    if (bytes > EXECUTION_LIMITS.maxEnvironmentBytes) throw new PosixLoomError("SECRET_INVALID", "Resolved secret environment exceeds its size limit");
    resolved[key] = value;
  }
  return resolved;
}

/** Return a copy suitable for a response while keeping secret values opaque. */
export function redactSecretRefs(refs: Record<string, string> | undefined): Record<string, string> | undefined {
  return refs ? Object.fromEntries(Object.keys(refs).map((key) => [key, "[SECRET_REF]"])) : undefined;
}
