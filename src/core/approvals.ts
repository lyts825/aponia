import { createHash, randomBytes } from "node:crypto";
import { PosixLoomError } from "./errors.js";

export interface ApprovalSubject {
  sessionId: string;
  request: unknown;
}

export interface ApprovalIssue {
  required: boolean;
  token?: string;
  expiresAt?: string;
  fingerprint: string;
  reasons: string[];
}

interface ApprovalRecord { sessionId: string; fingerprint: string; expiresAt: number; used: boolean }

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}

function strings(value: unknown, output: string[] = []): string[] {
  if (typeof value === "string") output.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, output);
  else if (value && typeof value === "object") for (const item of Object.values(value as Record<string, unknown>)) strings(item, output);
  return output;
}

export function approvalFingerprint(subject: ApprovalSubject): string {
  return createHash("sha256").update(JSON.stringify(canonical(subject))).digest("hex");
}

/** Conservative, explainable guardrail for commands with common destructive or
 * dependency-changing verbs. PolicyGate remains the enforcement boundary. */
export function approvalReasons(request: unknown): string[] {
  // JSON punctuation separates argv elements with commas, so also inspect a
  // whitespace-joined view to recognize `git reset --hard` and package-manager
  // verbs without treating argv as shell text.
  const text = JSON.stringify(request).toLocaleLowerCase();
  const words = strings(request).join(" ").toLocaleLowerCase();
  const reasons: string[] = [];
  if (/(^|\s)(?:rm(?:\.exe)?|rmdir|remove-item|del(?:\.exe)?)(?=\s|$)/.test(words) || /remove-item/.test(text)) reasons.push("file deletion");
  if (/\bgit\s+(?:reset\s+--hard|clean\b|checkout\s+--(?:\s|$)|restore\s+--source)/.test(words)) reasons.push("destructive git operation");
  if (/\b(?:npm|pnpm|yarn)\s+(?:install|add|remove|uninstall|update|upgrade)\b/.test(words)) reasons.push("dependency mutation");
  if (/(^|\s)(?:format|diskpart|shutdown|reboot)(?:\.exe)?(?=\s|$)/.test(words)) reasons.push("system operation");
  if (/(\bset-content\b|\bout-file\b|\bnew-item\b|\bremove-item\b|\bmkdir\b)/.test(text)) reasons.push("file mutation");
  return [...new Set(reasons)];
}

export function requiresApproval(request: unknown): boolean {
  return approvalReasons(request).length > 0;
}

/** Process-local, one-use approval tokens bound to the exact request body. */
export class ApprovalManager {
  private readonly records = new Map<string, ApprovalRecord>();
  constructor(private readonly ttlMs = 5 * 60 * 1000) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 86_400_000) throw new PosixLoomError("APPROVAL_OPTIONS_INVALID", "Approval TTL must be between 1ms and one day");
  }

  issue(subject: ApprovalSubject): ApprovalIssue {
    const fingerprint = approvalFingerprint(subject);
    const reasons = approvalReasons(subject.request);
    if (!reasons.length) return { required: false, fingerprint, reasons };
    const token = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + this.ttlMs;
    this.records.set(token, { sessionId: subject.sessionId, fingerprint, expiresAt, used: false });
    this.prune();
    return { required: true, token, expiresAt: new Date(expiresAt).toISOString(), fingerprint, reasons };
  }

  assert(subject: ApprovalSubject, token: string | undefined): void {
    const reasons = approvalReasons(subject.request);
    if (!reasons.length) return;
    if (!token) throw new PosixLoomError("APPROVAL_REQUIRED", "This operation requires an explicit approval token", { reasons, fingerprint: approvalFingerprint(subject) });
    const record = this.records.get(token);
    const fingerprint = approvalFingerprint(subject);
    if (!record || record.used || record.expiresAt <= Date.now() || record.sessionId !== subject.sessionId || record.fingerprint !== fingerprint) {
      throw new PosixLoomError("APPROVAL_INVALID", "Approval token is expired, already used, or does not match this request", { reasons, fingerprint });
    }
    record.used = true;
    this.records.delete(token);
  }

  private prune(): void {
    const now = Date.now();
    for (const [token, record] of this.records) if (record.used || record.expiresAt <= now) this.records.delete(token);
    while (this.records.size > 2048) this.records.delete(this.records.keys().next().value!);
  }
}
