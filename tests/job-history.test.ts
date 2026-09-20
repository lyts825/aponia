import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { JobManager, type JobStep } from "../src/core/jobs.js";
import { PosixLoomService } from "../src/core/service.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";

test("history filters and cursors return independent records without losing pagination order", async (context) => {
  const { runtime } = await runtimeFixture(context), service = new PosixLoomService(runtime), jobs = await JobManager.create(service);
  context.after(() => jobs.close());
  const sessions = [service.createSession(), service.createSession()], ids: string[] = [];
  for (let index = 0; index < 8; index++) {
    const steps: JobStep[] = [{ id: "phase", input: { kind: "argv", argv: ["node", "-e", "throw new Error('must not start')"] }, statePolicy: "isolated", envDelta: { HISTORY_TEST: "original" } }];
    const job = await jobs.submit({ sessionId: sessions[index % 2], taskId: "task-" + index % 2, label: "history " + index, steps });
    await jobs.cancel(job.jobId); ids.push(job.jobId);
  }
  const found: string[] = [];
  let cursor: string | undefined;
  do {
    const page = jobs.query({ limit: 3, cursor, status: "cancelled", q: "phase" });
    assert.equal(page.total, ids.length);
    found.push(...page.jobs.map((job) => job.jobId)); cursor = page.nextCursor;
    assert.ok(found.length <= ids.length);
    for (const job of page.jobs) { job.label = "changed"; job.steps[0].envDelta!.HISTORY_TEST = "changed"; job.steps.length = 0; }
  } while (cursor);
  const expected = jobs.list().sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.jobId.localeCompare(left.jobId));
  assert.deepEqual(found, expected.map((job) => job.jobId));
  assert.equal(new Set(found).size, ids.length);
  for (const job of expected) { assert.match(job.label, /^history /); assert.equal(job.steps[0].envDelta!.HISTORY_TEST, "original"); }
  const filtered = jobs.query({ sessionId: sessions[1], taskId: "task-1", q: "history", status: "cancelled", from: expected.at(-1)!.createdAt, to: expected[0].createdAt, limit: 2 });
  assert.equal(filtered.total, 4); assert.equal(filtered.jobs.length, 2); assert.ok(filtered.nextCursor);
  assert.equal(jobs.query({ q: "absent" }).total, 0);
  await jobs.close();
  assert.throws(() => jobs.query(), { code: "JOB_MANAGER_CLOSED" });
});

test("file fingerprints stop at the initial size when a producer keeps growing the file", async (context) => {
  const { runtime, root } = await runtimeFixture(context), service = new PosixLoomService(runtime), jobs = await JobManager.create(service);
  context.after(() => jobs.close());
  const path = join(root, "growing"), input = Buffer.from("initial contents");
  fs.writeFileSync(path, input);
  assert.deepEqual({ ...jobs.fingerprintFiles(["/workspace/growing", "/workspace/missing"]) }, { "/workspace/growing": createHash("sha256").update(input).digest("hex"), "/workspace/missing": "missing" });
  const originalOpen = fs.openSync, originalRead = fs.readSync;
  let sourceFd: number | undefined, calls = 0, bytes = 0;
  const opened = context.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = originalOpen(...args);
    if (args[0] === path && typeof args[1] === "number" && !(args[1] & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND))) sourceFd = fd;
    return fd;
  });
  const read = context.mock.method(fs, "readSync", (...args: any[]) => {
    if (args[0] === sourceFd && ++calls > 8) throw new Error("Fingerprint reader followed an unbounded producer");
    const count = (originalRead as (...args: any[]) => number)(...args);
    if (args[0] === sourceFd) { bytes += count; fs.appendFileSync(path, Buffer.alloc(64 * 1024, "x")); }
    return count;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => jobs.fingerprintFiles(["/workspace/growing"]), { code: "WORKFLOW_INPUT_CHANGED" });
    assert.ok(bytes <= input.length + 1, "Hashing must not chase appended data beyond one detection byte");
    assert.ok(sourceFd !== undefined);
    assert.throws(() => fs.fstatSync(sourceFd!), { code: "EBADF" });
  } finally { read.mock.restore(); opened.mock.restore(); syncBuiltinESMExports(); }
});
