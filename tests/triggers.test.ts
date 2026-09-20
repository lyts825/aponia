import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import { JobManager } from "../src/core/jobs.js";
import { PosixLoomService } from "../src/core/service.js";
import { ProjectTaskStore } from "../src/core/tasks.js";
import { TriggerManager } from "../src/core/triggers.js";
import { deferred, runtimeFixture } from "./helpers/runtime-fixture.js";

const definition = { id: "clock", taskId: "noop", kind: "interval", everyMs: 300000 };
async function fixture(context: TestContext) {
  const { runtime } = await runtimeFixture(context), service = new PosixLoomService(runtime);
  const jobs = await JobManager.create(service), tasks = new ProjectTaskStore(service);
  const triggers = new TriggerManager(service, tasks, async () => jobs);
  context.after(async () => { await triggers.stop().catch(() => undefined); await jobs.close(); await triggers.drain().catch(() => undefined); });
  await tasks.save({ id: "noop", steps: [{ id: "noop", input: { kind: "argv", argv: ["node", "-e", ""] }, statePolicy: "isolated" }] });
  return { service, jobs, tasks, triggers };
}

/** Hold the actual atomic replacement so readers can run while persistence is pending. */
function holdWrite(context: TestContext, path: string, fail = false) {
  const entered = deferred(), release = deferred(), original = fs.rename;
  let armed = true;
  const mock = context.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    if (armed && args[1] === path) {
      armed = false; entered.resolve(); await release.promise;
      if (fail) throw Object.assign(new Error("Injected trigger storage failure"), { code: "EIO" });
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  return { entered: entered.promise, release: release.resolve, restore() { mock.mock.restore(); syncBuiltinESMExports(); } };
}

test("an uncommitted trigger is neither visible nor runnable when its save fails", async (context) => {
  const { triggers, jobs } = await fixture(context), held = holdWrite(context, triggers.path, true);
  const saving = triggers.save(definition), rejected = assert.rejects(saving, { code: "EIO" });
  try {
    await held.entered;
    assert.deepEqual(await triggers.list(), []);
    await assert.rejects(triggers.fire("clock"), { code: "TRIGGER_NOT_FOUND" });
    held.release(); await rejected;
    assert.deepEqual(await triggers.list(), []);
    assert.equal(jobs.list().length, 0);
    await assert.rejects(fs.readFile(triggers.path), { code: "ENOENT" });
  } finally { held.release(); await rejected; held.restore(); }
});

for (const action of ["replace", "pause", "delete"] as const) {
  test(`a failed trigger ${action} preserves the last committed configuration`, async (context) => {
    const { triggers } = await fixture(context);
    await triggers.save(definition);
    const before = await triggers.list(), persisted = await fs.readFile(triggers.path, "utf8");
    const held = holdWrite(context, triggers.path, true);
    const changing = action === "replace" ? triggers.save({ ...definition, everyMs: 600000 }) : action === "pause" ? triggers.setEnabled("clock", false) : triggers.delete("clock");
    const rejected = assert.rejects(changing, { code: "EIO" });
    try {
      await held.entered;
      assert.deepEqual(await triggers.list(), before, "Readers must observe only committed definitions");
      held.release(); await rejected;
      assert.deepEqual(await triggers.list(), before);
      assert.equal(await fs.readFile(triggers.path, "utf8"), persisted);
      await triggers.setEnabled("clock", false);
      assert.equal((await triggers.list())[0].enabled, false, "A failed write must not poison later updates");
    } finally { held.release(); await rejected; held.restore(); }
  });
}

test("a prior trigger write rejection cannot prevent shutdown and job-store release", async (context) => {
  const { triggers, jobs, service } = await fixture(context);
  await triggers.save(definition);
  const held = holdWrite(context, triggers.path, true);
  try {
    const rejected = assert.rejects(triggers.setEnabled("clock", false), { code: "EIO" });
    await held.entered; held.release(); await rejected;
    await assert.doesNotReject(triggers.stop());
    await jobs.close(); await assert.doesNotReject(triggers.drain());
    const reopened = await JobManager.create(service); await reopened.close();
  } finally { held.release(); held.restore(); }
});

test("successful trigger changes become visible after persistence and survive restart", async (context) => {
  const { triggers, jobs, service, tasks } = await fixture(context);
  await triggers.save(definition);
  const held = holdWrite(context, triggers.path), changing = triggers.setEnabled("clock", false);
  try {
    await held.entered;
    assert.equal((await triggers.list())[0].enabled, true);
    held.release(); await changing;
    assert.equal((await triggers.list())[0].enabled, false);
    await assert.rejects(triggers.fire("clock"), { code: "TRIGGER_PAUSED" });
  } finally { held.release(); await changing; held.restore(); }
  await triggers.stop(); await triggers.drain();
  const restored = new TriggerManager(service, tasks, async () => jobs);
  try { assert.deepEqual(JSON.parse(JSON.stringify(await restored.list())), JSON.parse(JSON.stringify(await triggers.list()))); }
  finally { await restored.stop(); await restored.drain(); }
});

test("queued trigger saves cannot persist a preceding rejected definition", async (context) => {
  const { triggers } = await fixture(context), held = holdWrite(context, triggers.path, true);
  const rejected = assert.rejects(triggers.save(definition), { code: "EIO" });
  let following: ReturnType<TriggerManager["save"]> | undefined;
  try {
    await held.entered;
    following = triggers.save({ ...definition, id: "following", enabled: false });
    held.release(); await rejected; await following;
    assert.deepEqual((await triggers.list()).map((record) => record.id), ["following"]);
    assert.deepEqual(JSON.parse(await fs.readFile(triggers.path, "utf8")).triggers.map((record: { id: string }) => record.id), ["following"]);
  } finally { held.release(); await rejected; await following; held.restore(); }
});

test("trigger parameters are owned during persistence and completion updates the committed record", async (context) => {
  const { tasks, triggers, jobs } = await fixture(context);
  await tasks.save({ id: "noop", parameters: { value: { type: "string", required: true } }, steps: [{ id: "noop", input: { kind: "argv", argv: ["node", "-e", ""] }, statePolicy: "isolated", envDelta: { VALUE: "${value}" } }] });
  const request = { ...definition, parameters: { value: "approved" } };
  const held = holdWrite(context, triggers.path), saving = triggers.save(request);
  try {
    await held.entered; request.parameters.value = "changed";
    held.release(); await saving;
    assert.equal((await triggers.list())[0].parameters.value, "approved");
    const run = await triggers.fire("clock");
    assert.equal((await jobs.wait(run.jobId!)).status, "completed");
    await triggers.drain();
    const record = (await triggers.list())[0];
    assert.equal(record.lastJobId, run.jobId); assert.equal(record.lastStatus, "completed");
    assert.equal(JSON.parse(await fs.readFile(triggers.path, "utf8")).triggers[0].lastStatus, "completed");
  } finally { held.release(); await saving; held.restore(); }
});

test("shutdown during job-store activation cannot publish a new trigger", async (context) => {
  const { service, tasks, jobs } = await fixture(context), entered = deferred(), release = deferred();
  const triggers = new TriggerManager(service, tasks, async () => { entered.resolve(); await release.promise; return jobs; });
  const saving = triggers.save(definition), rejected = assert.rejects(saving, { code: "SERVER_BUSY" });
  try {
    await entered.promise; await triggers.stop();
    release.resolve(); await rejected;
    assert.deepEqual(await triggers.list(), []);
    await assert.rejects(fs.readFile(triggers.path), { code: "ENOENT" });
  } finally { release.resolve(); await rejected; await triggers.stop(); await triggers.drain(); }
});

test("a due tick queued behind a pause neither executes nor records a false trigger error", async (context) => {
  const { triggers, jobs } = await fixture(context), saved = await triggers.save(definition);
  const held = holdWrite(context, triggers.path), pausing = triggers.setEnabled("clock", false);
  let ticking: Promise<void> | undefined;
  try {
    await held.entered;
    ticking = triggers.tick(Date.parse(saved.nextRunAt!));
    held.release(); await pausing; await ticking;
    const record = (await triggers.list())[0];
    assert.equal(record.enabled, false); assert.equal(record.error, undefined);
    assert.equal(jobs.list().length, 0);
  } finally { held.release(); await pausing; await ticking; held.restore(); }
});
