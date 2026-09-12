import assert from "node:assert/strict";
import test from "node:test";
import { PosixLoomError } from "../src/core/errors.js";
import { startRemoteHttpServer } from "../src/http/server.js";
import { WorkbenchHttp } from "../src/http/workbench.js";
import { PosixLoomService } from "../src/core/service.js";
import { EXECUTION_BACKENDS } from "../src/plugins/contracts.js";
import type { RuntimePlugin } from "../src/plugins/kernel.js";
import { deferred, runtimeFixture } from "./helpers/runtime-fixture.js";

const headers = { "content-type": "application/json" };
async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20000;
  while (true) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for job");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const done = (job: any) => !["queued", "running"].includes(job.status);

for (const rejection of ["JOB_LIMIT_REACHED", "JOB_STORAGE_FULL"] as const) {
  test(`HTTP job retries recover from ${rejection} without repeating accepted jobs`, async (context) => {
    const entered = deferred(), release = deferred();
    let calls = 0;
    const plugin: RuntimePlugin = {
      manifest: { id: "test.http-job-retry", version: "1.0.0", description: "Controlled job submission fixture", provides: [EXECUTION_BACKENDS.id] },
      activate(ctx) { ctx.provide(EXECUTION_BACKENDS, { id: "test.job-retry", mode: "native", async execute() {
        if (++calls !== 1) throw new PosixLoomError(rejection, "Backend failed after a side effect");
        entered.resolve(); await release.promise;
        return { outcome: { kind: "exited", exitCode: 0 }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), report: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, truncated: false, processMode: "node-fallback" };
      } }, { priority: 10000 }); },
    };
    const { runtime } = await runtimeFixture(context, { jobs: rejection === "JOB_LIMIT_REACHED" ? { maxActiveJobs: 1 } : { maxTotalBytes: 12000 } }, [plugin]);
    const server = await startRemoteHttpServer(runtime, { port: 0 });
    try {
      const created = await fetch(server.origin + "/api/v1/sessions", { method: "POST", headers, body: "{}" });
      const { sessionId } = await created.json();
      const request = { sessionId, input: { kind: "argv", argv: ["node"] } };
      const send = (key: string, body: unknown = request) => fetch(server.origin + "/api/v1/jobs", { method: "POST", headers: { ...headers, "idempotency-key": key }, body: JSON.stringify(body) });
      const readJob = async (id: string) => (await (await fetch(`${server.origin}/api/v1/jobs/${id}`)).json()).job;
      const active = await send("active");
      assert.equal(active.status, 202);
      const first = (await active.json()).job;
      await entered.promise;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const rejected = await send("retry");
        assert.equal(rejected.status, 429);
        assert.equal(rejected.headers.get("retry-after"), "1");
        assert.equal(rejected.headers.get("idempotency-replayed"), null);
        assert.equal((await rejected.json()).error.code, rejection);
      }
      const conflict = await send("retry", { ...request, label: "different request" });
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.json()).error.code, "IDEMPOTENCY_CONFLICT");
      assert.equal(calls, 1);
      release.resolve();
      assert.equal((await until(() => readJob(first.jobId), done)).status, "completed");
      const retried = await send("retry");
      assert.equal(retried.status, 202);
      assert.equal(retried.headers.get("idempotency-replayed"), null);
      const accepted = (await retried.json()).job;
      const failed = await until(() => readJob(accepted.jobId), done);
      assert.equal(failed.status, "failed");
      assert.equal(failed.error.code, rejection);
      const replay = await send("retry");
      assert.equal(replay.status, 202);
      assert.equal(replay.headers.get("idempotency-replayed"), "true");
      assert.deepEqual((await replay.json()).job, accepted);
      assert.equal(calls, 2);
      const listing = await (await fetch(server.origin + "/api/v1/jobs")).json();
      assert.equal(listing.jobs.length, 2);
    } finally { release.resolve(); await server.close(); }
  });
}

test("HTTP job retries recover after another service releases its job store lock", async (context) => {
  let calls = 0;
  const plugin: RuntimePlugin = {
    manifest: { id: "test.http-job-store-retry", version: "1.0.0", description: "Shared job store retry fixture", provides: [EXECUTION_BACKENDS.id] },
    activate(ctx) { ctx.provide(EXECUTION_BACKENDS, { id: "test.store-retry", mode: "native", async execute() {
      if (++calls > 1) throw new PosixLoomError("JOB_STORE_LOCKED", "Backend failed after a side effect");
      return { outcome: { kind: "exited", exitCode: 0 }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), report: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, truncated: false, processMode: "node-fallback" };
    } }, { priority: 10000 }); },
  };
  const { runtime } = await runtimeFixture(context, {}, [plugin]);
  const owner = await startRemoteHttpServer(runtime, { port: 0 });
  let server: Awaited<ReturnType<typeof startRemoteHttpServer>> | undefined;
  try {
    server = await startRemoteHttpServer(runtime, { port: 0 });
    const locked = await fetch(owner.origin + "/api/v1/jobs");
    assert.equal(locked.status, 200);
    assert.deepEqual((await locked.json()).jobs, []);
    const created = await fetch(server.origin + "/api/v1/sessions", { method: "POST", headers, body: "{}" });
    const { sessionId } = await created.json();
    const request = { sessionId, input: { kind: "argv", argv: ["node"] } };
    const send = (key: string, body: unknown = request) => fetch(server!.origin + "/api/v1/jobs", { method: "POST", headers: { ...headers, "idempotency-key": key }, body: JSON.stringify(body) });
    const readJob = async (id: string) => (await (await fetch(`${server!.origin}/api/v1/jobs/${id}`)).json()).job;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const rejected = await send("store-retry");
      assert.equal(rejected.status, 409);
      assert.equal(rejected.headers.get("idempotency-replayed"), null);
      assert.equal((await rejected.json()).error.code, "JOB_STORE_LOCKED");
    }
    const conflict = await send("store-retry", { ...request, label: "changed request" });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(calls, 0);
    await owner.close();
    const accepted = await send("store-retry");
    assert.equal(accepted.status, 202);
    assert.equal(accepted.headers.get("idempotency-replayed"), null);
    const original = (await accepted.json()).job;
    assert.equal((await until(() => readJob(original.jobId), done)).status, "completed");
    const replay = await send("store-retry");
    assert.equal(replay.status, 202);
    assert.equal(replay.headers.get("idempotency-replayed"), "true");
    assert.deepEqual((await replay.json()).job, original);
    assert.equal(calls, 1);

    // The same error code after acceptance belongs to a job and cannot reopen its key.
    const failing = await send("admitted-failure");
    assert.equal(failing.status, 202);
    const submitted = (await failing.json()).job;
    const failed = await until(() => readJob(submitted.jobId), done);
    assert.equal(failed.status, "failed");
    assert.equal(failed.error.code, "JOB_STORE_LOCKED");
    const failedReplay = await send("admitted-failure");
    assert.equal(failedReplay.status, 202);
    assert.equal(failedReplay.headers.get("idempotency-replayed"), "true");
    assert.deepEqual((await failedReplay.json()).job, submitted);
    assert.equal(calls, 2);
  } finally { await owner.close(); await server?.close(); }
});

test("HTTP jobs survive client disconnect, deduplicate submission, archive binary artifacts and resume output after restart", async (context) => {
  const { runtime } = await runtimeFixture(context);
  let server = await startRemoteHttpServer(runtime, { port: 0 });
  context.after(() => server.close());
  const api = async (path: string, method = "GET", body?: unknown, key?: string) => {
    const response = await fetch(server.origin + "/api/v1" + path, { method, headers: { ...headers, ...(key ? { "idempotency-key": key } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  };
  const { sessionId } = await api("/sessions", "POST", {});
  const secret = "never-export-command-secret-72931";
  const request = { sessionId, label: secret, input: { kind: "argv", argv: ["node", "-e", `process.stdout.write('first\\n'); setTimeout(()=>{require('fs').writeFileSync('report.bin',Buffer.from([0,255,1,2,3]));process.stdout.write('last 中文\\n')},400)`] }, artifacts: ["/workspace/report.bin"] };
  const submitted = await fetch(server.origin + "/api/v1/jobs", { method: "POST", headers: { ...headers, "idempotency-key": "archived-job" }, body: JSON.stringify(request) });
  assert.equal(submitted.status, 202);
  const { job } = await submitted.json();
  // This response's socket has no ownership of the persistent job.
  const controller = new AbortController();
  const observation = fetch(`${server.origin}/api/v1/jobs/${job.jobId}/events`, { signal: controller.signal }).catch(() => undefined);
  controller.abort(); await observation;
  const replay = await api("/jobs", "POST", request, "archived-job");
  assert.equal(replay.job.jobId, job.jobId);
  const completed = await until(async () => (await api(`/jobs/${job.jobId}`)).job, done);
  assert.equal(completed.status, "completed");
  assert.equal((await api("/jobs")).jobs.length, 1);
  const all: any[] = [];
  let after = -1;
  do {
    const page = await api(`/jobs/${job.jobId}/events?after=${after}&limit=1`);
    for (const event of page.events) { assert.ok(event.sequence > after); all.push(event); }
    after = page.nextSequence;
    if (!page.hasMore) break;
  } while (true);
  const stdout = Buffer.concat(all.filter((event) => event.type === "output" && event.stream === "stdout").map((event) => Buffer.from(event.dataBase64, "base64"))).toString("utf8");
  assert.match(stdout, /first\n/); assert.match(stdout, /last 中文\n/);
  const artifact = completed.artifacts.find((item: any) => item.name === "report.bin");
  assert.ok(artifact); assert.equal(artifact.size, 5); assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
  const chunk = await api(`/jobs/${job.jobId}/artifacts/${artifact.artifactId}?offset=1&limit=2`);
  assert.deepEqual(Buffer.from(chunk.dataBase64, "base64"), Buffer.from([255, 1])); assert.equal(chunk.eof, false);
  const diagnostic = await api(`/diagnostics?jobId=${job.jobId}`);
  const serialized = JSON.stringify(diagnostic);
  assert.ok(!serialized.includes(secret)); assert.ok(!serialized.includes("report.bin")); assert.ok(!serialized.includes(runtime.config.workspace));
  assert.equal(diagnostic.report.schemaVersion, 1);
  await server.close();
  server = await startRemoteHttpServer(runtime, { port: 0 });
  assert.equal((await api(`/jobs/${job.jobId}`)).job.status, "completed");
  assert.equal((await api(`/jobs/${job.jobId}/events?after=${after}`)).events.length, 0);
  assert.equal((await api("/sessions")).sessions.length, 0);
});

test("HTTP project tasks preserve argv parameters, stop after failure, and checkpoints restore a new session", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const server = await startRemoteHttpServer(runtime, { port: 0 });
  context.after(() => server.close());
  const api = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(server.origin + "/api/v1" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json(); assert.ok(response.ok, JSON.stringify(result)); return result;
  };
  const { sessionId } = await api("/sessions", "POST", {});
  const manifest = { schemaVersion: 1, tasks: [{ id: "check", title: "Check task", parameters: { value: { type: "string", required: true } }, artifacts: ["/workspace/failed-report.txt", "/workspace/missing-report.json"], steps: [
    { id: "echo", input: { kind: "argv", argv: ["node", "-e", "require('fs').writeFileSync('failed-report.txt','failure report');process.stdout.write(process.argv[1]);process.exit(7)", "--", "${value}"] } },
    { id: "never", input: { kind: "argv", argv: ["node", "-e", "process.stdout.write('SHOULD_NOT_RUN')"] } },
  ] }] };
  await api("/tasks", "POST", manifest);
  assert.equal((await api("/tasks")).tasks[0].id, "check");
  const literal = "a b; echo injected & $(echo bad) 中文";
  const { job } = await api("/jobs", "POST", { sessionId, taskId: "check", parameters: { value: literal } });
  const result = await until(async () => (await api(`/jobs/${job.jobId}`)).job, done);
  assert.equal(result.status, "failed");
  assert.equal(result.steps[0].outcome.exitCode, 7);
  assert.ok(result.artifacts.some((artifact: any) => artifact.name === "failed-report.txt"));
  assert.equal(result.artifactErrors[0].virtualPath, "/workspace/missing-report.json");
  const report = (await api(`/diagnostics?jobId=${job.jobId}`)).report;
  assert.equal(report.job.steps[0].plan.backend, "native");
  assert.equal(report.traces[0].commandId, result.steps[0].commandId);
  const page = await api(`/jobs/${job.jobId}/events`);
  const output = Buffer.concat(page.events.filter((event: any) => event.type === "output").map((event: any) => Buffer.from(event.dataBase64, "base64"))).toString("utf8");
  assert.equal(output, literal);
  const { checkpoint } = await api(`/sessions/${sessionId}/checkpoint`, "POST", { name: "saved" });
  assert.deepEqual(checkpoint.envKeys, []); assert.ok(!("exportedEnv" in checkpoint));
  const fork = await api(`/sessions/${sessionId}/fork`, "POST", {});
  assert.notEqual(fork.sessionId, sessionId); assert.equal(fork.state.version, "0");
  await api(`/sessions/${sessionId}`, "DELETE");
  const restored = await api(`/checkpoints/${checkpoint.checkpointId}/restore`, "POST", {});
  assert.equal(restored.state.cwd, "/workspace"); assert.equal(restored.state.version, "0");
  await api(`/checkpoints/${checkpoint.checkpointId}`, "DELETE");
  assert.equal((await api("/checkpoints")).checkpoints.length, 0);
  const openapi = await api("/openapi.json");
  assert.ok(openapi.paths["/api/v1/jobs/{id}/artifacts/{artifactId}"]); assert.ok(openapi.components.schemas.JobSubmission);
});

test("Workbench checkpoint responses redact sensitive session environment values", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime);
  const workbench = new WorkbenchHttp(service);
  context.after(() => workbench.close());
  const sessionId = service.createSession();
  service.sessions.commit(sessionId, { baseStateVersion: 0n, setEnv: { MYSECRET: "checkpoint-secret" }, removeEnv: [] }, "cwd-env");
  const fork = await workbench.handle("POST", new URL(`/api/v1/sessions/${sessionId}/fork`, "http://localhost"), {}, "test");
  assert.equal((fork.body.state as any).exportedEnv.MYSECRET, "[REDACTED]");
  const checkpoint = await workbench.checkpoints.save(sessionId, { name: "secret", envKeys: ["MYSECRET"] });
  const restored = await workbench.handle("POST", new URL(`/api/v1/checkpoints/${checkpoint.checkpointId}/restore`, "http://localhost"), {}, "test");
  assert.equal((restored.body.state as any).exportedEnv.MYSECRET, "[REDACTED]");
});

test("HTTP terminal jobs support real ConPTY input, resize and cancellation", { skip: process.platform !== "win32" }, async (context) => {
  const { runtime } = await runtimeFixture(context);
  const server = await startRemoteHttpServer(runtime, { port: 0 });
  context.after(() => server.close());
  const api = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(server.origin + "/api/v1" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json(); assert.ok(response.ok, JSON.stringify(result)); return result;
  };
  const { sessionId } = await api("/sessions", "POST", {});
  const { job } = await api("/jobs", "POST", { sessionId, terminal: { columns: 80, rows: 24 }, timeoutMs: 10000, input: { kind: "argv", argv: ["node", "-e", "process.stdin.setEncoding('utf8');process.stdin.on('data',s=>{console.log('heard:'+s.trim());process.exit(0)})"] } });
  await api(`/jobs/${job.jobId}/resize`, "POST", { columns: 100, rows: 30 });
  const oversized = await fetch(server.origin + `/api/v1/jobs/${job.jobId}/input`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dataBase64: "AAAA".repeat(21_846) }),
  });
  assert.equal(oversized.status, 400);
  await api(`/jobs/${job.jobId}/input`, "POST", { dataBase64: Buffer.from("terminal-test\r").toString("base64") });
  const completed = await until(async () => (await api(`/jobs/${job.jobId}`)).job, done);
  assert.equal(completed.status, "completed");
  const events = await api(`/jobs/${job.jobId}/events`);
  const text = Buffer.concat(events.events.filter((item: any) => item.type === "output").map((item: any) => Buffer.from(item.dataBase64, "base64"))).toString("utf8");
  assert.match(text, /heard:terminal-test/);
  const waiting = (await api("/jobs", "POST", { sessionId, input: { kind: "argv", argv: ["node", "-e", "setInterval(()=>{},1000)"] } })).job;
  await api(`/jobs/${waiting.jobId}/cancel`, "POST", {});
  assert.equal((await until(async () => (await api(`/jobs/${waiting.jobId}`)).job, done)).status, "cancelled");
});
