import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, futimesSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface FileLockOwner { pid: number; token?: string }
export interface FileLockOptions {
  isStale(owner: FileLockOwner, mtimeMs: number): boolean;
  readLegacy(contents: string): FileLockOwner;
  busyError(): Error;
  unsafeError?(): Error;
}
export interface FileLock { release(): void; refresh(): void }

const tokenPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const absent = (error: unknown) => code(error) === "ENOENT" || code(error) === "ENOTDIR";
const occupied = (error: unknown) => ["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR", "EPERM", "EACCES"].includes(code(error) ?? "");

/**
 * Publish a nonempty ownership directory atomically. Release and stale recovery
 * remove only the observed owner's unique child, then the empty directory. A
 * replacement's different child prevents a delayed remover from deleting it.
 */
export function acquireFileLock(path: string, options: FileLockOptions): FileLock {
  path = resolve(path);
  const unsafe = () => options.unsafeError?.() ?? options.busyError();
  const noLinks = (target: string): void => {
    for (let current = target; ; current = dirname(current)) {
      if (lstatSync(current).isSymbolicLink()) throw unsafe();
      if (dirname(current) === current) break;
    }
  };
  const openOwner = (target: string, writable = false): number => {
    noLinks(dirname(target));
    const before = lstatSync(target);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 1024) throw unsafe();
    const fd = openSync(target, (writable ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0));
    try {
      const actual = fstatSync(fd);
      const after = lstatSync(target);
      if (!actual.isFile() || actual.nlink !== 1 || actual.size > 1024 || after.isSymbolicLink() || before.dev !== actual.dev || before.ino !== actual.ino || after.dev !== actual.dev || after.ino !== actual.ino) throw unsafe();
      return fd;
    } catch (error) { closeSync(fd); throw error; }
  };
  const readOwner = (target: string, legacy: boolean): { owner: FileLockOwner; mtimeMs: number } => {
    const fd = openOwner(target);
    try {
      let owner: FileLockOwner;
      try { owner = legacy ? options.readLegacy(readFileSync(fd, "utf8")) : JSON.parse(readFileSync(fd, "utf8")); }
      catch { throw options.busyError(); }
      if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || (owner.token !== undefined && typeof owner.token !== "string")) throw options.busyError();
      return { owner, mtimeMs: fstatSync(fd).mtimeMs };
    } finally { closeSync(fd); }
  };
  const removeEmpty = (): void => {
    try { rmdirSync(path); }
    catch (error) { if (!absent(error) && !occupied(error)) throw error; }
  };

  mkdirSync(dirname(path), { recursive: true });
  noLinks(dirname(path));
  const token = randomUUID();
  const name = `${token}.json`;
  const prepared = `${path}.next-${token}`;
  const preparedOwner = join(prepared, name);
  mkdirSync(prepared, { mode: 0o700 });
  try {
    writeFileSync(preparedOwner, JSON.stringify({ pid: process.pid, token }), { flag: "wx", mode: 0o600 });
    // Inspect before publishing: Windows rename can replace a regular legacy
    // lock file with a directory instead of reporting an occupied destination.
    try {
      const details = lstatSync(path);
      if (details.isSymbolicLink()) throw unsafe();
      if (details.isDirectory()) {
        const names = readdirSync(path);
        if (names.length > 0) {
          if (names.length !== 1 || !names[0].endsWith(".json") || !tokenPattern.test(names[0].slice(0, -5))) throw options.busyError();
          const observed = join(path, names[0]);
          const { owner, mtimeMs } = readOwner(observed, false);
          if (owner.token !== names[0].slice(0, -5) || !options.isStale(owner, mtimeMs)) throw options.busyError();
          // This path cannot name a replacement owner's child.
          unlinkSync(observed);
        }
        removeEmpty();
      } else {
        const { owner, mtimeMs } = readOwner(path, true);
        if (!options.isStale(owner, mtimeMs)) throw options.busyError();
        // Legacy file migration cannot unlink a newly published directory.
        unlinkSync(path);
      }
    } catch (error) {
      if (!absent(error)) {
        if (occupied(error)) throw options.busyError();
        throw error;
      }
    }
    try { renameSync(prepared, path); }
    catch (error) { if (occupied(error)) throw options.busyError(); throw error; }
  } finally {
    try { unlinkSync(preparedOwner); } catch (error) { if (!absent(error)) throw error; }
    try { rmdirSync(prepared); } catch (error) { if (!absent(error)) throw error; }
  }

  const ownerPath = join(path, name);
  return {
    release(): void {
      try { noLinks(path); unlinkSync(ownerPath); }
      catch (error) { if (absent(error)) return; throw error; }
      removeEmpty();
    },
    refresh(): void {
      let fd: number;
      try { fd = openOwner(ownerPath, true); }
      catch (error) { if (absent(error)) return; throw error; }
      try { const now = new Date(); futimesSync(fd, now, now); }
      finally { closeSync(fd); }
    },
  };
}
