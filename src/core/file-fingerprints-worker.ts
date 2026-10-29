import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parentPort } from "node:worker_threads";
import { PosixLoomError, asPosixLoomError } from "./errors.js";

const changed = () => new PosixLoomError("WORKFLOW_INPUT_CHANGED", "A declared file changed while hashing");
function noLinks(path: string, missing = false): void {
  let current = resolve(path);
  for (;;) {
    try {
      if (lstatSync(current).isSymbolicLink()) throw new PosixLoomError("JOB_PATH_DENIED", "Fingerprint paths cannot contain links");
    } catch (error) { if (!missing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}
function fingerprint(path: string): { hash: string; size: number } {
  noLinks(path, true);
  let before;
  try { before = lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { hash: "missing", size: 0 }; throw error; }
  if (!before.isFile() || before.nlink !== 1) throw new PosixLoomError("JOB_PATH_DENIED", "Fingerprint requires a regular file without hard links");
  if (before.size > 128 * 1024 * 1024) throw new PosixLoomError("WORKFLOW_INPUT_LIMIT", "Declared files exceed 128 MiB");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 || !opened.isFile()) throw changed();
    noLinks(path);
    const hash = createHash("sha256"), chunk = Buffer.allocUnsafe(64 * 1024);
    let consumed = 0, bytes: number;
    while ((bytes = readSync(fd, chunk, 0, Math.min(chunk.length, before.size - consumed + 1), consumed))) {
      consumed += bytes;
      if (consumed > before.size) throw changed();
      hash.update(chunk.subarray(0, bytes));
    }
    const after = fstatSync(fd), current = lstatSync(path);
    noLinks(path);
    if (consumed !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
      || after.nlink !== 1 || current.nlink !== 1 || current.dev !== before.dev || current.ino !== before.ino) throw changed();
    return { hash: hash.digest("hex"), size: consumed };
  } finally { closeSync(fd); }
}
parentPort!.on("message", ({ id, path }: { id: number; path: string }) => {
  try { parentPort!.postMessage({ id, value: fingerprint(path) }); }
  catch (error) { const parsed = (error as NodeJS.ErrnoException).code === "ENOENT" ? changed() : asPosixLoomError(error, "WORKFLOW_INPUT_FAILED"); parentPort!.postMessage({ id, error: { code: parsed.code, message: parsed.message } }); }
});
