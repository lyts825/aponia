import { PosixLoomError } from "../errors.js";
import { acquireFileLock } from "../file-lock.js";
import type { UpdateLock } from "./contracts.js";

/** Ownership directories serialize both normal acquisition and stale recovery. */
export async function acquireUpdateLock(path: string): Promise<UpdateLock> {
  const lock = acquireFileLock(path, {
    busyError: () => new PosixLoomError("UPDATE_ALREADY_RUNNING", "Another Runtime update is already running", { path }),
    isStale: (owner) => {
      try { process.kill(owner.pid, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    },
    readLegacy: (contents) => {
      const [pid, _createdAt, token] = contents.split(/\r?\n/);
      return { pid: Number(pid), token };
    },
  });
  const heartbeat = setInterval(() => { try { lock.refresh(); } catch { /* Retry on the next heartbeat. */ } }, 60_000);
  heartbeat.unref();
  return {
    async release(): Promise<void> {
      clearInterval(heartbeat);
      lock.release();
    },
  };
}
