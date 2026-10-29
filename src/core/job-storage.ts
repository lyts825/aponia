/** Checked file handles and asynchronous journal I/O. No filesystem identity is cached. */
import { constants, type Stats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { PosixLoomError } from "./errors.js";

const denied = () => new PosixLoomError("JOB_PATH_DENIED", "Job file or an ancestor changed, or is a link");
async function noLinks(path: string): Promise<void> {
  let current = resolve(path);
  for (;;) {
    if ((await lstat(current)).isSymbolicLink()) throw denied();
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}
function regular(info: Stats): boolean { return info.isFile() && info.nlink === 1 && !info.isSymbolicLink(); }
export async function checkFile(path: string, handle: FileHandle): Promise<Stats> {
  await noLinks(path);
  const [actual, current] = await Promise.all([handle.stat(), lstat(path)]);
  if (!regular(actual) || !regular(current) || actual.dev !== current.dev || actual.ino !== current.ino) throw denied();
  return actual;
}
export async function openJobFile(path: string, flags = constants.O_RDONLY): Promise<FileHandle> {
  await noLinks(path);
  const before = await lstat(path);
  if (!regular(before)) throw denied();
  const handle = await open(path, flags | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await checkFile(path, handle);
    if (before.dev !== actual.dev || before.ino !== actual.ino) throw denied();
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

/** Only complete lines in the committed prefix are visible to readers. */
export async function* jobLines(path: string, length: number, start = 0): AsyncGenerator<{ line: string; end: number }> {
  const handle = await openJobFile(path);
  try {
    let offset = start, remainder = Buffer.alloc(0), consumed = start;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (offset < length) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, length - offset), offset);
      if (!bytesRead) throw new PosixLoomError("JOB_STORE_CORRUPT", "Job log is shorter than its committed length");
      offset += bytesRead;
      remainder = Buffer.concat([remainder, chunk.subarray(0, bytesRead)]);
      let index: number;
      while ((index = remainder.indexOf(10)) !== -1) {
        if (index > 128 * 1024) throw new PosixLoomError("JOB_STORE_CORRUPT", "Job log record exceeds its size limit");
        let line: string;
        try { line = decoder.decode(remainder.subarray(0, index)); }
        catch { throw new PosixLoomError("JOB_STORE_CORRUPT", "Job log contains invalid UTF-8"); }
        consumed += index + 1;
        remainder = remainder.subarray(index + 1);
        yield { line, end: consumed };
      }
      if (remainder.length > 128 * 1024) throw new PosixLoomError("JOB_STORE_CORRUPT", "Job log record exceeds its size limit");
    }
    await checkFile(path, handle);
  } finally { await handle.close(); }
}

/** The owning job serializes calls and publishes offsets only after write succeeds. */
export class JobLogWriter {
  private handle?: FileHandle;
  private repair = false;
  constructor(readonly path: string) {}
  async write(bytes: Buffer, position: number): Promise<void> {
    this.handle ??= await openJobFile(this.path, constants.O_RDWR);
    const handle = this.handle;
    const info = await checkFile(this.path, handle);
    if (this.repair) { await handle.truncate(position); this.repair = false; }
    else if (info.size !== position) throw new PosixLoomError("JOB_LOG_WRITE_FAILED", "Job log length changed outside the writer");
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, position + offset);
        if (bytesWritten <= 0) throw new PosixLoomError("JOB_LOG_WRITE_FAILED", "Job log write made no progress");
        offset += bytesWritten;
      }
      await checkFile(this.path, handle);
    } catch (error) {
      this.repair = true;
      try { await handle.truncate(position); this.repair = false; } catch { /* Retry before the next append. */ }
      throw error;
    }
  }
  async close(): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    await handle?.close();
  }
}
