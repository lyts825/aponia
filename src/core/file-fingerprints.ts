import { Worker } from "node:worker_threads";
import { PosixLoomError } from "./errors.js";

export interface FileFingerprint { hash: string; size: number }
/** Shared only within one scan, never across ticks or policy decisions. */
export class FingerprintScan {
  readonly files = new Map<string, Promise<FileFingerprint>>();
  readonly paths = new Set<string>();
  bytesRead = 0;
  fileReads = 0;
}
interface Pending {
  resolve(value: FileFingerprint): void;
  reject(error: unknown): void;
  cleanup(): void;
}
export class FileFingerprinter {
  private worker?: Worker;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private closed = false;
  hash(path: string, signal?: AbortSignal): Promise<FileFingerprint> {
    if (this.closed) return Promise.reject(new PosixLoomError("JOB_MANAGER_CLOSED", "File fingerprint worker is closed"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.pending.size >= 32) return Promise.reject(new PosixLoomError("WORKFLOW_INPUT_LIMIT", "Too many pending file fingerprints"));
    if (!this.worker) {
      const worker = new Worker(new URL("./file-fingerprints-worker.js", import.meta.url), { execArgv: [] });
      this.worker = worker;
      worker.on("message", (message: { id: number; value?: FileFingerprint; error?: { code: string; message: string } }) => {
        if (this.worker !== worker) return;
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id); pending.cleanup();
        if (message.error) pending.reject(new PosixLoomError(message.error.code, message.error.message));
        else pending.resolve(message.value!);
        if (!this.pending.size) worker.unref();
      });
      worker.on("error", (error) => { if (this.worker === worker) this.failed(error); });
      worker.on("exit", () => { if (this.worker === worker) this.failed(new PosixLoomError("WORKFLOW_INPUT_FAILED", "File fingerprint worker exited")); });
    }
    const worker = this.worker;
    worker.ref();
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const aborted = (): void => reject(signal!.reason);
      // Aborted work retains its capacity slot until the bounded read finishes.
      const timer = setTimeout(() => {
        if (this.worker === worker) this.failed(new PosixLoomError("WORKFLOW_INPUT_TIMEOUT", "File fingerprint exceeded 30 seconds"));
      }, 30_000);
      this.pending.set(id, { resolve, reject, cleanup: () => { clearTimeout(timer); signal?.removeEventListener("abort", aborted); } });
      signal?.addEventListener("abort", aborted, { once: true });
      worker.postMessage({ id, path });
    });
  }
  private failed(error: unknown): void {
    const worker = this.worker; this.worker = undefined;
    for (const pending of this.pending.values()) { pending.cleanup(); pending.reject(error); }
    this.pending.clear();
    void worker?.terminate();
  }
  async close(): Promise<void> {
    this.closed = true;
    const worker = this.worker;
    this.failed(new PosixLoomError("JOB_MANAGER_CLOSED", "File fingerprint worker is closing"));
    if (worker) await worker.terminate();
  }
}
