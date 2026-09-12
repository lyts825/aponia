import test from "node:test";
import assert from "node:assert/strict";
import { buildNativeEnv, initialSessionEnv, isSensitiveEnvKey, normalizeEnv, redactEnvForTransport, validateStatePatch } from "../src/core/env.js";
import { SessionStateStore } from "../src/core/session.js";

test("environment keys are case-folded and collisions are rejected", () => {
  assert.deepEqual(normalizeEnv({ Foo: "a" }), { FOO: "a" });
  assert.throws(() => normalizeEnv({ PATH: "a", Path: "b" }), /collide/);
});

test("initial session environment excludes credential-like host variables", (context) => {
  const entries = {
    GITHUB_TOKEN: "gh-secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    POSIXLOOM_NATIVE_SAFE_TEST: "safe-value",
  } as const;
  const previous = Object.fromEntries(Object.keys(entries).map((key) => [key, process.env[key]]));
  context.after(() => {
    for (const key of Object.keys(entries)) {
      const value = previous[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  for (const [key, value] of Object.entries(entries)) process.env[key] = value;

  const env = initialSessionEnv();
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.POSIXLOOM_NATIVE_SAFE_TEST, "safe-value");
  assert.equal(isSensitiveEnvKey("github_token"), true);
  assert.equal(isSensitiveEnvKey("MYSECRET"), true);
  assert.equal(isSensitiveEnvKey("TOKENVALUE"), true);
  assert.equal(isSensitiveEnvKey("POSIXLOOM_NATIVE_SAFE_TEST"), false);
  assert.deepEqual(redactEnvForTransport({ GITHUB_TOKEN: "gh-secret", SAFE_VALUE: "visible" }), { GITHUB_TOKEN: "[REDACTED]", SAFE_VALUE: "visible" });
});

test("native command environment removal does not restore a host variable", (context) => {
  const key = "POSIXLOOM_NATIVE_DELTA_TEST", previous = process.env[key];
  context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = "host-value";
  const store = new SessionStateStore(), id = store.create();
  const state = store.snapshot(id);

  const removed = buildNativeEnv(state, { [key.toLowerCase()]: null }, "C:\\runtime", "C:\\data", "C:\\workspace");
  assert.equal(Object.hasOwn(removed, key), false);
  assert.equal(store.snapshot(id).exportedEnv[key], "host-value");
  assert.equal(buildNativeEnv(state, undefined, "C:\\runtime", "C:\\data", "C:\\workspace")[key], "host-value");
  assert.equal(buildNativeEnv(state, { [key]: "command-value" }, "C:\\runtime", "C:\\data", "C:\\workspace")[key], "command-value");
});

test("native environment omits sensitive host-only names", (context) => {
  const key = "AWS-SECRET", previous = process.env[key];
  context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = "must-not-leak";
  const store = new SessionStateStore(), id = store.create();
  const native = buildNativeEnv(store.snapshot(id), undefined, "C:\\runtime", "C:\\data", "C:\\workspace");
  assert.equal(native[key], undefined);
});

test("native environments preserve committed removals from session state", (context) => {
  const key = "POSIXLOOM_NATIVE_COMMIT_TEST", previous = process.env[key];
  context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = "host-value";
  const store = new SessionStateStore(), id = store.create();
  store.commit(id, { baseStateVersion: 0n, setEnv: {}, removeEnv: [key] }, "cwd-env");

  const native = buildNativeEnv(store.snapshot(id), undefined, "C:\\runtime", "C:\\data", "C:\\workspace");
  assert.equal(Object.hasOwn(native, key), false);
  assert.equal(process.env[key], "host-value");
});

test("native environments respect explicit restored state and retain runtime fields", (context) => {
  const key = "POSIXLOOM_NATIVE_RESTORE_TEST", previous = process.env[key];
  context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = "host-value";
  const store = new SessionStateStore(), id = store.create("/workspace", { RESTORED: "saved-value" });

  const native = buildNativeEnv(store.snapshot(id), undefined, "C:\\runtime", "C:\\data", "C:\\workspace");
  assert.equal(Object.hasOwn(native, key), false);
  assert.equal(native.RESTORED, "saved-value");
  assert.equal(native.HOME, "C:\\data\\home");
  assert.equal(native.TMP, "C:\\data\\tmp");
  assert.equal(native.TMPDIR, native.TMP);
  assert.equal(native.PWD, "C:\\workspace");
  assert.equal(native.POSIXLOOM_RUNTIME_ROOT, "C:\\runtime");
  assert.equal(native.POSIXLOOM_RUNTIME, "portable-posix");
  assert.equal(native.HOST_PLATFORM, "win32");
  assert.equal(native.RUNTIME_PLATFORM, "posix-win32");
  assert.ok(native.PATH.startsWith("C:\\runtime\\node;"));
});

test("native environments retain host names that cannot be represented in session state", (context) => {
  const key = "POSIXLOOM-NATIVE-HOST-TEST", previous = process.env[key];
  context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = "host-only-value";
  const store = new SessionStateStore(), id = store.create();

  assert.equal(Object.hasOwn(store.snapshot(id).exportedEnv, key), false);
  const native = buildNativeEnv(store.snapshot(id), undefined, "C:\\runtime", "C:\\data", "C:\\workspace");
  assert.equal(native[key], "host-only-value");
});

test("session state commits with a monotonic version", () => {
  const store = new SessionStateStore();
  const id = store.create("/workspace", { FOO: "one" });
  const first = store.snapshot(id);
  const next = store.commit(id, { baseStateVersion: first.version, cwd: "/workspace/src", setEnv: { BAR: "two" }, removeEnv: [] }, "cwd-env");
  assert.equal(next.version, 1n);
  assert.equal(next.cwd, "/workspace/src");
  assert.equal(next.exportedEnv.BAR, "two");
  assert.throws(() => store.commit(id, { baseStateVersion: 0n, setEnv: {}, removeEnv: [] }, "cwd-env"), /stale/);
});

test("runtime-owned environment cannot be committed", () => {
  const state = { version: 0n, cwd: "/workspace", exportedEnv: {} };
  assert.throws(() => validateStatePatch({ baseStateVersion: 0n, setEnv: { HOME: "/tmp" }, removeEnv: [] }, state, "cwd-env"), /cannot be committed/);
});

test("PATH preserves complete runtime entries and cannot be removed", () => {
  const store = new SessionStateStore();
  const id = store.create("/workspace", { PATH: "/posixloom/bin:/usr/bin" });
  assert.throws(() => store.commit(id, { baseStateVersion: 0n, setEnv: { PATH: "/posixloom/bin:/usr/bin-evil" }, removeEnv: [] }, "cwd-env"), /complete/);
  assert.throws(() => store.commit(id, { baseStateVersion: 0n, setEnv: {}, removeEnv: ["PATH"] }, "cwd-env"), /cannot be removed/);
});

test("SDK state commits reject case-colliding environment keys before changing state", () => {
  const store = new SessionStateStore();
  const path = "/posixloom/bin:/usr/bin";
  const id = store.create("/workspace", { PATH: path, KEEP: "original" });
  const initial = store.snapshot(id);
  const collisions: Array<Record<string, string>> = [
    { PATH: path, Path: "/invalid" },
    { Path: "/invalid", PATH: path },
    { PATH: path, path: `${path}:/workspace/bin` },
    { Value: "first", VALUE: "second" },
  ];
  for (const setEnv of collisions) {
    assert.throws(() => store.commit(id, { baseStateVersion: 0n, cwd: "/workspace/changed", setEnv, removeEnv: ["KEEP"] }, "cwd-env"), { code: "ENV_KEY_COLLISION" });
    assert.deepEqual(store.snapshot(id), initial, "Rejected patches must preserve cwd, environment and version");
  }
  const committed = store.commit(id, { baseStateVersion: 0n, setEnv: { Path: `${path}:/workspace/bin`, Value: "accepted" }, removeEnv: [] }, "cwd-env");
  assert.equal(committed.version, 1n);
  assert.equal(committed.exportedEnv.PATH, `${path}:/workspace/bin`);
  assert.equal(committed.exportedEnv.VALUE, "accepted");
  assert.doesNotThrow(() => buildNativeEnv(committed, undefined, "C:\\runtime", "C:\\data", "C:\\workspace"));
});

test("session store expires idle records and evicts the least recently used inactive session", () => {
  let now = 0;
  const store = new SessionStateStore({ maxSessions: 2, idleTimeoutMs: 10, now: () => now });
  const first = store.create("/workspace", {});
  now = 1;
  const second = store.create("/workspace", {});
  now = 2;
  store.snapshot(first);
  const third = store.create("/workspace", {});
  assert.throws(() => store.snapshot(second), (error: any) => error?.code === "SESSION_NOT_FOUND");
  assert.equal(store.snapshot(first).cwd, "/workspace");
  assert.equal(store.snapshot(third).cwd, "/workspace");

  now = 12;
  assert.deepEqual(store.list(), []);
});

test("active session lanes cannot be evicted to satisfy the capacity limit", async () => {
  let now = 0;
  const store = new SessionStateStore({ maxSessions: 1, idleTimeoutMs: 10, now: () => now });
  const id = store.create("/workspace", {});
  let release!: () => void;
  let started!: () => void;
  const hasStarted = new Promise<void>((resolve) => { started = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const running = store.inStateLane(id, async () => { started(); await blocked; });
  await hasStarted;
  now = 20;
  assert.throws(() => store.create("/workspace", {}), (error: any) => error?.code === "SESSION_LIMIT_REACHED");
  release();
  await running;
  now = 31;
  assert.equal(store.list().length, 0);
});
