import { spawn } from "node:child_process";
import type { TestContext } from "node:test";

interface WorkerOptions {
  root: string;
  dataRoot: string;
  kind: "tasks" | "checkpoints";
  taskId?: string;
  checkpointId?: string;
  action?: "save" | "delete" | "list" | "resolve" | "restore";
  pauseAfterRead?: boolean;
  pauseDuringRead?: boolean;
  pauseAfterListing?: boolean;
}
export interface StateWorkerMessage { type: string; ids?: string[]; count?: number; ok?: boolean; code?: string; label?: string }

/** A real process with an optional read barrier inside the public store operation. */
export function stateStoreWorker(context: TestContext, options: WorkerOptions) {
  const source = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    import { RuntimeManager } from ${JSON.stringify(new URL("../../src/core/runtime.js", import.meta.url).href)};
    import { PosixLoomService } from ${JSON.stringify(new URL("../../src/core/service.js", import.meta.url).href)};
    import { ProjectTaskStore } from ${JSON.stringify(new URL("../../src/core/tasks.js", import.meta.url).href)};
    import { SessionCheckpointStore } from ${JSON.stringify(new URL("../../src/core/checkpoints.js", import.meta.url).href)};
    const options = JSON.parse(process.argv[1]);
    const runtime = await RuntimeManager.create(options.root);
    try {
      const service = new PosixLoomService(runtime);
      const store = options.kind === "tasks" ? new ProjectTaskStore(service) : new SessionCheckpointStore(service);
      const readMethod = options.kind === "tasks" ? "readManifest" : "readList";
      const list = store[readMethod].bind(store);
      store[readMethod] = async () => {
        const records = await list();
        process.send({ type: "read", count: records.length, ids: records.map(record => record.id ?? record.checkpointId) });
        if (options.pauseAfterRead) await new Promise(resolve => process.once("message", resolve));
        return records;
      };
      if (options.pauseDuringRead) {
        const open = fs.open;
        const target = options.kind === "tasks" ? store.manifestPath : join(store.directory, options.checkpointId + ".json");
        let armed = true;
        fs.open = async (...args) => {
          const handle = await open(...args);
          if (armed && args[0] === target) {
            armed = false;
            const read = handle.read.bind(handle);
            handle.read = async (...readArgs) => {
              const result = await read(...readArgs);
              process.send({ type: "reading" });
              await new Promise(resolve => process.once("message", resolve));
              handle.read = read;
              return result;
            };
          }
          return handle;
        };
        syncBuiltinESMExports();
      }
      if (options.pauseAfterListing) {
        const readdir = fs.readdir;
        let armed = true;
        fs.readdir = async (...args) => {
          const names = await readdir(...args);
          if (armed && args[0] === store.directory) {
            armed = false;
            process.send({ type: "listed" });
            await new Promise(resolve => process.once("message", resolve));
          }
          return names;
        };
        syncBuiltinESMExports();
      }
      process.send({ type: "started" });
      try {
        let result;
        if (options.action === "list") result = { ids: (await store.list()).map(record => record.id ?? record.checkpointId) };
        else if (options.action === "resolve") result = { label: (await store.resolve(options.taskId)).label };
        else if (options.action === "restore") result = { label: service.sessionSnapshot(await store.restore(options.checkpointId)).cwd };
        else if (options.action === "delete") await store.delete(options.kind === "tasks" ? options.taskId : options.checkpointId);
        else if (options.kind === "checkpoints") await store.save(service.createSession());
        else await store.save({ id: options.taskId, steps: [{ id: "step", input: { kind: "argv", argv: ["node", "-e", "0"] } }] });
        process.send({ type: "result", ok: true, ...result });
      } catch (error) { process.send({ type: "result", ok: false, code: error.code ?? error.message }); }
    } finally { await runtime.close(); process.disconnect(); }
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, JSON.stringify(options)], {
    windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { ...process.env, POSIXLOOM_DATA_ROOT: options.dataRoot },
  });
  const messages: StateWorkerMessage[] = [];
  const waiters = new Set<{ type: string; resolve: (message: StateWorkerMessage) => void; reject: (error: Error) => void }>();
  let stderr = "", ended: Error | undefined;
  child.stderr!.on("data", (data: Buffer) => { stderr += data.toString(); });
  child.on("message", (message: StateWorkerMessage) => {
    messages.push(message);
    for (const waiter of waiters) if (waiter.type === message.type) { waiters.delete(waiter); waiter.resolve(message); }
  });
  const exited = new Promise<void>((resolve) => {
    const finish = (error: Error) => {
      ended = error;
      for (const waiter of waiters) waiter.reject(error);
      waiters.clear(); resolve();
    };
    child.once("error", finish);
    child.once("close", (code, signal) => finish(new Error(`State worker exited (${code ?? signal}): ${stderr}`)));
  });
  async function stop(): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  context.after(stop);
  return {
    messages, exited, stop,
    release: () => { if (child.connected) child.send({ release: true }); },
    waitFor(type: string): Promise<StateWorkerMessage> {
      const prior = messages.find((message) => message.type === type);
      if (prior) return Promise.resolve(prior);
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => { waiters.add({ type, resolve, reject }); });
    },
  };
}
