/** Bounded JSON storage shared by task manifests and session checkpoints. */
import { randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PosixLoomError } from "./errors.js";
import { acquireFileLock, type FileLock } from "./file-lock.js";

const lanes = new Map<string, Promise<unknown>>();

export function fileLaneKey(path: string): string {
  let ancestor = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      const physical = join(realpathSync.native(ancestor), ...missing);
      return process.platform === "win32" ? physical.toLowerCase() : physical;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      missing.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

interface ReadOnlyLane<T> { readOnly: true; ifMissing(): T }

function lockCreationDenied(error: unknown, lockPath: string): boolean {
  const failure = error as NodeJS.ErrnoException;
  if (!["EACCES", "EPERM"].includes(failure.code ?? "") || typeof failure.path !== "string" || !["mkdir", "open"].includes(failure.syscall ?? "")) return false;
  const prepared = failure.syscall === "mkdir" ? failure.path : dirname(failure.path);
  const prefix = `${lockPath}.next-`;
  const token = prepared.slice(prefix.length);
  return prepared.startsWith(prefix) && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(token)
    && (failure.syscall === "mkdir" || basename(failure.path) === `${token}.json`);
}

async function withStateLock<T>(path: string, key: string, operation: () => Promise<T>, readOnly?: ReadOnlyLane<T>): Promise<T> {
  // Check the original spelling before using its physical path for lock storage.
  // Workspace aliases are allowed, but a linked state directory or target is not.
  if (!await plainDirectory(dirname(path), !readOnly)) return readOnly!.ifMissing();
  try {
    if ((await lstat(path)).isSymbolicLink()) throw new PosixLoomError("STATE_STORAGE_UNSAFE", "State storage must not be a link");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (readOnly) return readOnly.ifMissing();
  }
  const lockPath = join(dirname(key), `.${basename(key)}.lock`);
  const deadline = performance.now() + 30_000;
  let lock: FileLock;
  for (;;) {
    try {
      lock = acquireFileLock(lockPath, {
        isStale: ({ pid }) => {
          try { process.kill(pid, 0); return false; }
          catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
        },
        readLegacy: JSON.parse,
        busyError: () => new PosixLoomError("STATE_STORAGE_BUSY", "State storage is busy in another process"),
        unsafeError: () => new PosixLoomError("STATE_STORAGE_UNSAFE", "State lock storage must not contain links"),
      });
      break;
    } catch (error) {
      // Read-only projects remain readable when a new lock cannot be created.
      // Never bypass an occupied/unsafe lock or an error opening its owner.
      if (readOnly && lockCreationDenied(error, lockPath)) {
        try {
          if ((await lstat(lockPath)).isSymbolicLink()) throw new PosixLoomError("STATE_STORAGE_UNSAFE", "State lock storage must not contain links");
        } catch (inspectionError) {
          if ((inspectionError as NodeJS.ErrnoException).code === "ENOENT") return operation();
          throw inspectionError;
        }
        error = new PosixLoomError("STATE_STORAGE_BUSY", "State storage is busy in another process");
      }
      if ((error as NodeJS.ErrnoException).code !== "STATE_STORAGE_BUSY" || performance.now() >= deadline) throw error;
      await delay(25);
    }
  }
  try { return await operation(); }
  finally { lock.release(); }
}

export async function inFileLane<T>(key: string, operation: () => Promise<T>, readOnly?: ReadOnlyLane<T>): Promise<T> {
  // Resolve existing ancestors synchronously so aliases share a lane even on the first save.
  const path = resolve(key);
  key = fileLaneKey(key);
  const previous = lanes.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => withStateLock(path, key, operation, readOnly));
  lanes.set(key, current);
  try { return await current; }
  finally { if (lanes.get(key) === current) lanes.delete(key); }
}

export async function plainDirectory(path: string, create = false): Promise<boolean> {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new PosixLoomError("STATE_STORAGE_UNSAFE", "State storage must be a plain directory");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !create) return false;
    throw error;
  }
}

export async function readBoundedJson(path: string, maximum: number): Promise<unknown | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new PosixLoomError("STATE_STORAGE_UNSAFE", "State storage must be a regular file without links");
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      const current = await lstat(path);
      if (!opened.isFile() || opened.nlink !== 1 || current.isSymbolicLink() || opened.dev !== info.dev || opened.ino !== info.ino || opened.dev !== current.dev || opened.ino !== current.ino) throw new PosixLoomError("STATE_STORAGE_UNSAFE", "State file changed while opening");
      if (!opened.isFile() || opened.size > maximum) throw new PosixLoomError("STATE_FILE_TOO_LARGE", "State file exceeds its size limit");
      // Reserve for the observed file, not its quota. Keep one detection byte
      // and grow geometrically if a writer appends after the size check.
      let buffer = Buffer.allocUnsafe(Math.min(opened.size + 1, maximum + 1));
      let used = 0;
      for (;;) {
        if (used === buffer.length) {
          const grown = Buffer.allocUnsafe(Math.min(maximum + 1, buffer.length * 2));
          buffer.copy(grown, 0, 0, used);
          buffer = grown;
        }
        const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
        if (used > maximum) throw new PosixLoomError("STATE_FILE_TOO_LARGE", "State file exceeds its size limit");
      }
      try { return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, used))); }
      catch { throw new PosixLoomError("STATE_FILE_INVALID", "State file contains invalid JSON"); }
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeAtomicJson(path: string, value: unknown, maximum: number): Promise<void> {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  if (bytes.length > maximum) throw new PosixLoomError("STATE_FILE_TOO_LARGE", "State file exceeds its size limit");
  await plainDirectory(dirname(path), true);
  const temporary = join(dirname(path), `.state-${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}
