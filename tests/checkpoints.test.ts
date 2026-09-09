import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SessionCheckpointStore } from "../src/core/checkpoints.js";
import { PosixLoomService } from "../src/core/service.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";
import { stateStoreWorker } from "./helpers/state-store-worker.js";

test("checkpoints survive service reconstruction with only explicitly selected environment values", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  await mkdir(join(root, "src"));
  const original = new PosixLoomService(runtime);
  const sessionId = original.createSession();
  original.sessions.commit(sessionId, { baseStateVersion: 0n, cwd: "/workspace/src", setEnv: { SAVED_VAR: "a b 'value'", UNSAVED_SECRET: "never-on-disk" }, removeEnv: [] }, "cwd-env");
  const store = new SessionCheckpointStore(original);
  const saved = await store.save(sessionId, { name: "Before experiment", envKeys: ["saved_var"] });
  assert.deepEqual(saved.envKeys, ["SAVED_VAR"]);
  assert.equal(JSON.stringify(saved).includes("a b 'value'"), false);
  const disk = await readFile(join(store.directory, `${saved.checkpointId}.json`), "utf8");
  assert.equal(disk.includes("never-on-disk"), false);
  assert.equal(disk.includes("a b 'value'"), true);
  original.sessions.close(sessionId);
  const restarted = new PosixLoomService(runtime);
  const newStore = new SessionCheckpointStore(restarted);
  assert.equal((await newStore.list())[0].name, "Before experiment");
  const restored = restarted.sessionSnapshot(await newStore.restore(saved.checkpointId));
  assert.equal(restored.version, 0n);
  assert.equal(restored.cwd, "/workspace/src");
  assert.equal(restored.exportedEnv.SAVED_VAR, "a b 'value'");
  assert.equal(restored.exportedEnv.UNSAVED_SECRET, undefined);
});

test("checkpoint saves default to no environment values and reject reserved or absent keys", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime);
  const sessionId = service.createSession();
  const store = new SessionCheckpointStore(service);
  const saved = await store.save(sessionId);
  assert.deepEqual(saved.envKeys, []);
  assert.deepEqual(JSON.parse(await readFile(join(store.directory, `${saved.checkpointId}.json`), "utf8")).exportedEnv, {});
  for (const envKeys of [["HOME"], ["MSYS2_ARG_CONV_EXCL"], ["POSIXLOOM_RUNTIME_ROOT"], ["KEY_THAT_DOES_NOT_EXIST"], ["PATH", "Path"]]) await assert.rejects(store.save(sessionId, { envKeys }));
});

test("checkpoint restore rechecks current policy and directory existence", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  await mkdir(join(root, "temporary"));
  const service = new PosixLoomService(runtime);
  const store = new SessionCheckpointStore(service);
  const saved = await store.save(service.createSession("/workspace/temporary"));
  await rm(join(root, "temporary"), { recursive: true });
  await assert.rejects(store.restore(saved.checkpointId), { code: "SESSION_CWD_INVALID" });
  const path = join(store.directory, `${saved.checkpointId}.json`);
  const tampered = JSON.parse(await readFile(path, "utf8"));
  tampered.cwd = "/c/Windows";
  await writeFile(path, JSON.stringify(tampered));
  await assert.rejects(store.restore(saved.checkpointId), { code: "SESSION_CWD_INVALID" });
});

test("fork creates independent version-zero state, preserving deletions and filtering runtime keys", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime);
  const sessionId = service.createSession();
  service.sessions.commit(sessionId, { baseStateVersion: 0n, setEnv: { FORK_VALUE: "old" }, removeEnv: ["USERNAME"] }, "cwd-env");
  const store = new SessionCheckpointStore(service);
  const forkId = await store.fork(sessionId);
  assert.notEqual(forkId, sessionId);
  const fork = service.sessionSnapshot(forkId);
  assert.equal(fork.version, 0n);
  assert.equal(fork.exportedEnv.FORK_VALUE, "old");
  assert.equal(fork.exportedEnv.USERNAME, undefined);
  assert.equal(fork.exportedEnv.HOME, undefined);
  service.sessions.commit(forkId, { baseStateVersion: 0n, setEnv: { FORK_VALUE: "new" }, removeEnv: [] }, "cwd-env");
  assert.equal(service.sessionSnapshot(sessionId).exportedEnv.FORK_VALUE, "old");
});

test("checkpoint tampering and identifier traversal cannot restore or delete arbitrary files", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime);
  const store = new SessionCheckpointStore(service);
  const saved = await store.save(service.createSession());
  for (const id of ["../tasks", "..\\tasks", "", `${saved.checkpointId}/../other`]) {
    await assert.rejects(store.restore(id), { code: "CHECKPOINT_INVALID" });
    await assert.rejects(store.delete(id), { code: "CHECKPOINT_INVALID" });
  }
  const path = join(store.directory, `${saved.checkpointId}.json`);
  const tampered = JSON.parse(await readFile(path, "utf8"));
  tampered.exportedEnv = { PATH: "/evil" }; tampered.envKeys = ["PATH"];
  await writeFile(path, JSON.stringify(tampered));
  await assert.rejects(store.restore(saved.checkpointId), { code: "STATE_PATCH_REJECTED" });
  tampered.exportedEnv = { HOME: "/evil" }; tampered.envKeys = ["HOME"];
  await writeFile(path, JSON.stringify(tampered));
  await assert.rejects(store.restore(saved.checkpointId), { code: "STATE_PATCH_REJECTED" });
  await store.delete(saved.checkpointId);
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.restore(saved.checkpointId), { code: "CHECKPOINT_NOT_FOUND" });
});

test("checkpoint capture waits for the session lane to commit", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime);
  const sessionId = service.createSession();
  let release!: () => void;
  const waiting = new Promise<void>((done) => { release = done; });
  const operation = service.sessions.inStateLane(sessionId, async () => {
    await waiting;
    service.sessions.commit(sessionId, { baseStateVersion: 0n, setEnv: { LATEST_VALUE: "committed" }, removeEnv: [] }, "cwd-env");
  });
  const store = new SessionCheckpointStore(service);
  const pending = store.save(sessionId, { envKeys: ["LATEST_VALUE"] });
  release();
  await operation;
  const saved = await pending;
  const restored = service.sessionSnapshot(await store.restore(saved.checkpointId));
  assert.equal(restored.exportedEnv.LATEST_VALUE, "committed");
});

test("explicit session environments are validated before creating restored state", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime);
  assert.throws(() => service.createSession("/workspace", { HOME: "/tmp" }), { code: "STATE_PATCH_REJECTED" });
  assert.throws(() => service.createSession("/workspace", { BAD: "a\0b" }), { code: "STATE_PATCH_REJECTED" });
  assert.equal(service.sessionSnapshot(service.createSession("/workspace", { my_value: "safe" })).exportedEnv.MY_VALUE, "safe");
});

test("checkpoint transactions enforce the entry quota across processes", { timeout: 15_000 }, async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), store = new SessionCheckpointStore(service);
  const saved = await store.save(service.createSession());
  const record = JSON.parse(await readFile(join(store.directory, `${saved.checkpointId}.json`), "utf8"));
  for (let index = 0; index < 126; index += 1) {
    const checkpointId = randomUUID();
    await writeFile(join(store.directory, `${checkpointId}.json`), JSON.stringify({ ...record, checkpointId }));
  }
  const options = { root, dataRoot: runtime.config.dataRoot, kind: "checkpoints" as const };
  const first = stateStoreWorker(context, { ...options, pauseAfterRead: true });
  assert.equal((await first.waitFor("read")).count, 127);
  const second = stateStoreWorker(context, options);
  try {
    await second.waitFor("started");
    await delay(100);
    assert.equal(second.messages.some((message) => message.type === "read"), false);
  } finally { first.release(); }
  assert.equal((await first.waitFor("result")).ok, true);
  assert.deepEqual(await second.waitFor("result"), { type: "result", ok: false, code: "CHECKPOINT_LIMIT_REACHED" });
  await Promise.all([first.exited, second.exited]);
  assert.equal((await store.list()).length, 128);
  assert.equal((await readdir(store.directory)).length, 128, "Transaction lock files must not become checkpoint entries");
});

for (const phase of ["listing", "list-file", "restore-file"] as const) {
  test(`checkpoint deletion waits for another process at the ${phase} read boundary`, { timeout: 15_000 }, async (context) => {
    const { runtime, root } = await runtimeFixture(context);
    const service = new PosixLoomService(runtime), store = new SessionCheckpointStore(service);
    const saved = await store.save(service.createSession());
    const reader = stateStoreWorker(context, {
      root, dataRoot: runtime.config.dataRoot, kind: "checkpoints", checkpointId: saved.checkpointId,
      action: phase === "restore-file" ? "restore" : "list",
      pauseAfterListing: phase === "listing", pauseDuringRead: phase !== "listing",
    });
    await reader.waitFor(phase === "listing" ? "listed" : "reading");
    let deleted = false;
    const deletion = store.delete(saved.checkpointId).then(() => { deleted = true; });
    void deletion.catch(() => undefined);
    try {
      await delay(100);
      assert.equal(deleted, false, "Deleting must wait for the complete checkpoint read transaction");
    } finally { reader.release(); }
    const result = await reader.waitFor("result");
    assert.equal(result.ok, true);
    if (phase === "restore-file") assert.equal(result.label, "/workspace");
    else assert.deepEqual(result.ids, [saved.checkpointId]);
    await Promise.all([deletion, reader.exited]);
    assert.deepEqual(await store.list(), []);
  });
}

test("public checkpoint lists wait for a writing process without reentering its transaction", { timeout: 15_000 }, async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), store = new SessionCheckpointStore(service);
  const saved = await store.save(service.createSession());
  const writer = stateStoreWorker(context, { root, dataRoot: runtime.config.dataRoot, kind: "checkpoints", pauseAfterRead: true });
  assert.equal((await writer.waitFor("read")).count, 1);
  let finished = false;
  const listed = store.list().finally(() => { finished = true; });
  void listed.catch(() => undefined);
  try {
    await delay(100);
    assert.equal(finished, false);
  } finally { writer.release(); }
  assert.equal((await writer.waitFor("result")).ok, true);
  const entries = await listed;
  assert.equal(entries.length, 2);
  assert.ok(entries.some((entry) => entry.checkpointId === saved.checkpointId));
  await writer.exited;
});

test("checkpoint lists remain valid while same-process deletions change the directory", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), store = new SessionCheckpointStore(service), sessionId = service.createSession();
  const ids: string[] = [];
  for (let index = 0; index < 20; index += 1) ids.push((await store.save(sessionId)).checkpointId);
  await Promise.all([
    (async () => { for (const id of ids) await store.delete(id); })(),
    (async () => { for (let index = 0; index < 50; index += 1) await store.list(); })(),
  ]);
  assert.deepEqual(await store.list(), []);
});

test("missing checkpoint reads do not create storage directories or locks", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const store = new SessionCheckpointStore(new PosixLoomService(runtime));
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.restore(randomUUID()), { code: "CHECKPOINT_NOT_FOUND" });
  assert.equal((await readdir(runtime.config.dataRoot)).includes("checkpoints"), false);
  await mkdir(dirname(store.directory));
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.restore(randomUUID()), { code: "CHECKPOINT_NOT_FOUND" });
  assert.deepEqual(await readdir(dirname(store.directory)), []);
});

test("checkpoints remain listable and restorable without permission to create transaction locks", async (context) => {
  if (process.platform !== "win32" && process.getuid?.() === 0) { context.skip("Root bypasses directory write permissions"); return; }
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), store = new SessionCheckpointStore(service);
  const saved = await store.save(service.createSession());
  const directory = dirname(store.directory);
  assert.equal(directory, join(runtime.config.dataRoot, "checkpoints"));
  let restore: () => Promise<void>;
  if (process.platform === "win32") {
    const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const sid = execFileSync(join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }).match(/S-1-(?:\d+-)+\d+/)?.[0];
    assert.ok(sid);
    const icacls = join(system32, "icacls.exe");
    execFileSync(icacls, [directory, "/deny", `*${sid}:(WD,AD,DC)`], { windowsHide: true, stdio: "pipe" });
    restore = async () => { execFileSync(icacls, [directory, "/remove:d", `*${sid}`], { windowsHide: true, stdio: "pipe" }); };
  } else {
    await chmod(directory, 0o555);
    restore = () => chmod(directory, 0o700);
  }
  try {
    assert.equal((await store.list())[0].checkpointId, saved.checkpointId);
    assert.equal(service.sessionSnapshot(await store.restore(saved.checkpointId)).cwd, "/workspace");
    await assert.rejects(store.delete(saved.checkpointId), (error: NodeJS.ErrnoException) => error.code === "EACCES" || error.code === "EPERM");
    assert.deepEqual(await readdir(directory), [store.directory.slice(directory.length + 1)]);
  } finally { await restore(); }
  await store.delete(saved.checkpointId);
});
