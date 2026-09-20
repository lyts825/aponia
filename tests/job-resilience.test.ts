import assert from "node:assert/strict";
import test from "node:test";
import { JobManager, type JobEvent, type JobStep } from "../src/core/jobs.js";
import { PosixLoomError } from "../src/core/errors.js";
import type { ProcessRunResult } from "../src/core/process.js";
import { PosixLoomService } from "../src/core/service.js";
import { EXECUTION_BACKENDS, type ExecutionBackend } from "../src/plugins/contracts.js";
import type { RuntimePlugin } from "../src/plugins/kernel.js";
import { deferred, runtimeFixture } from "./helpers/runtime-fixture.js";

const step = (id: string, extra: Partial<JobStep> = {}): JobStep => ({ id, input: { kind: "argv", argv: ["node", "-e", id] }, statePolicy: "isolated", ...extra });
const result = (outcome: ProcessRunResult["outcome"] = { kind: "exited", exitCode: 0 }): ProcessRunResult => ({ outcome, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), report: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, truncated: false, processMode: "node-fallback" });
function backend(execute: ExecutionBackend["execute"]): RuntimePlugin {
  return {
    manifest: { id: "test.job-resilience", version: "1.0.0", description: "Deterministic job execution", provides: [EXECUTION_BACKENDS.id] },
    activate(context) { context.provide(EXECUTION_BACKENDS, { id: "job-resilience", mode: "native" as const, execute }, { priority: 10000 }); },
  };
}

test("log search advances through large histories and preserves exhausted cursors", async (context) => {
  const chunk = Buffer.alloc(64 * 1024, "x");
  const { runtime } = await runtimeFixture(context, {}, [backend(async ({ onOutput }) => {
    for (let sequence = 0; sequence < 160; sequence++) await onOutput?.({ sequence, stream: "stdout", data: chunk });
    await onOutput?.({ sequence: 160, stream: "stdout", data: Buffer.from("needle") });
    return result();
  })]);
  const service = new PosixLoomService(runtime), jobs = await JobManager.create(service);
  context.after(() => jobs.close());
  const job = await jobs.wait((await jobs.submit({ sessionId: service.createSession(), steps: [step("emit")] })).jobId);
  assert.equal(job.status, "completed");
  let cursor = -1, count = 0, pages = 0;
  for (;;) {
    const page = await jobs.searchOutput(job.jobId, "needle", { after: cursor });
    assert.ok(page.nextSequence > cursor, "Each search page must advance beyond the requested cursor");
    cursor = page.nextSequence; count += page.matches.length;
    assert.ok(++pages <= 3, "A bounded history must be searchable in a bounded number of requests");
    if (!page.hasMore) break;
  }
  assert.ok(pages > 1, "The fixture must exceed one search budget");
  assert.equal(count, 1);
  const unmatched = await jobs.searchOutput(job.jobId, "needle", { stream: "stderr" });
  assert.equal(unmatched.matches.length, 0);
  assert.equal(unmatched.hasMore, true, "Filtered-out output must still count toward the scan budget");
  for (const after of [cursor, cursor + 100]) {
    assert.deepEqual(await jobs.searchOutput(job.jobId, "needle", { after }), { matches: [], nextSequence: after, hasMore: false });
  }
  for (const after of [-2, -0.5, NaN, Infinity]) await assert.rejects(jobs.searchOutput(job.jobId, "needle", { after }), { code: "JOB_REQUEST_INVALID" });
});

test("log search keeps split Unicode matches across pagination and separate streams", async (context) => {
  const first = Buffer.from("first 中文 second"), second = Buffer.from("中文 third");
  const { runtime } = await runtimeFixture(context, {}, [backend(async ({ onOutput }) => {
    const chunks = [first.subarray(0, 7), first.subarray(7), second.subarray(0, 2), second.subarray(2)];
    for (const [sequence, data] of chunks.entries()) {
      await onOutput?.({ sequence: sequence * 2, stream: "stdout", data });
      await onOutput?.({ sequence: sequence * 2 + 1, stream: "stderr", data: Buffer.from("unrelated") });
    }
    return result();
  })]);
  const service = new PosixLoomService(runtime), jobs = await JobManager.create(service);
  context.after(() => jobs.close());
  const job = await jobs.wait((await jobs.submit({ sessionId: service.createSession(), steps: [step("unicode")] })).jobId);
  const firstPage = await jobs.searchOutput(job.jobId, "中文", { limit: 1, stream: "stdout" });
  const secondPage = await jobs.searchOutput(job.jobId, "中文", { limit: 1, stream: "stdout", after: firstPage.nextSequence });
  assert.equal(firstPage.matches.length, 1); assert.equal(secondPage.matches.length, 1);
  assert.ok(secondPage.nextSequence > firstPage.nextSequence);
  assert.match(firstPage.matches[0].snippet, /中文/); assert.match(secondPage.matches[0].snippet, /中文/);
});

test("scheduler persistence failures cancel and drain parallel steps before completing the job", async (context) => {
  const started = deferred(), release = deferred(), injected = deferred();
  let runningSignal: AbortSignal | undefined, finished = false;
  const { runtime } = await runtimeFixture(context, {}, [backend(async ({ plan, signal }) => {
    if (plan.mode === "native" && plan.argv.at(-1) === "slow") {
      runningSignal = signal; started.resolve();
      await release.promise;
      finished = true;
      return result(signal?.aborted ? { kind: "cancelled" } : { kind: "exited", exitCode: 0 });
    }
    await started.promise;
    return result({ kind: "exited", exitCode: 1 });
  })]);
  const service = new PosixLoomService(runtime), jobs = await JobManager.create(service), sessionId = service.createSession();
  const journal = jobs as unknown as { append(job: unknown, event: Omit<JobEvent, "sequence" | "time">, final?: boolean): void };
  const append = journal.append.bind(jobs);
  const mock = context.mock.method(journal, "append", (job: unknown, event: Omit<JobEvent, "sequence" | "time">, final?: boolean) => {
    if (event.type === "step" && event.status === "skipped") {
      injected.resolve();
      throw new PosixLoomError("JOB_LOG_WRITE_FAILED", "Injected scheduler persistence failure");
    }
    append(job, event, final);
  });
  let completion: ReturnType<JobManager["wait"]> | undefined;
  try {
    const job = await jobs.submit({ sessionId, workflow: { maxParallel: 2 }, steps: [step("slow"), step("failure"), step("skipped", { dependsOn: ["failure"] })] });
    let completed = false;
    completion = jobs.wait(job.jobId).then((record) => { completed = true; return record; });
    await injected.promise;
    await new Promise<void>((done) => setImmediate(done));
    assert.equal(runningSignal?.aborted, true, "A scheduler failure must cancel remaining commands");
    assert.equal(completed, false, "Job completion must wait for command cleanup");
    assert.equal(finished, false);
    assert.throws(() => service.sessions.close(sessionId), { code: "SESSION_BUSY" });
    release.resolve();
    const record = await completion;
    assert.equal(finished, true);
    assert.equal(record.status, "failed");
    assert.equal(record.error?.code, "JOB_LOG_WRITE_FAILED");
    assert.equal(runtime.admission.snapshot().active, 0);
    assert.equal((await jobs.events(job.jobId)).events.at(-1)?.type, "completed");
    service.sessions.close(sessionId);
  } finally {
    mock.mock.restore(); release.resolve();
    await completion; await new Promise<void>((done) => setImmediate(done)); await jobs.close();
  }
});
