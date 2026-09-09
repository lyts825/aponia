/** Separate process used to interleave real stale-lock checks in job-store tests. */
import { existsSync, writeFileSync } from "node:fs";
import { JobManager } from "../../src/core/jobs.js";
import { RuntimeManager } from "../../src/core/runtime.js";
import { PosixLoomService } from "../../src/core/service.js";

const [root, directory, gate, stalePidText] = process.argv.slice(2);
if (gate && stalePidText) {
  const originalKill = process.kill.bind(process);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  process.kill = (pid, signal) => {
    try { return originalKill(pid, signal); }
    catch (error) {
      if (pid === Number(stalePidText) && signal === 0 && (error as NodeJS.ErrnoException).code === "ESRCH") {
        writeFileSync(`${gate}.ready`, "ready");
        const deadline = Date.now() + 20_000;
        while (!existsSync(gate)) {
          if (Date.now() >= deadline) throw new Error("Stale-lock test barrier timed out");
          Atomics.wait(sleeper, 0, 0, 10);
        }
      }
      throw error;
    }
  };
}

let runtime: RuntimeManager | undefined, manager: JobManager | undefined;
try {
  runtime = await RuntimeManager.create(root);
  manager = await JobManager.create(new PosixLoomService(runtime), { directory });
  const released = new Promise<void>((done) => {
    process.once("message", () => done());
    process.once("disconnect", () => done());
  });
  process.send?.({ status: "acquired" });
  await released;
} catch (error) {
  process.send?.({ status: "rejected", code: (error as { code?: string }).code, message: String(error) });
} finally {
  await manager?.close();
  await runtime?.close();
  if (process.connected) process.disconnect();
}
