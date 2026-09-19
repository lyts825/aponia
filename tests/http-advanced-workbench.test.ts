import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import test from "node:test";
import { startRemoteHttpServer } from "../src/http/server.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";

async function poll(origin: string, id: string): Promise<any> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const { job } = await (await fetch(origin + "/api/v1/jobs/" + id)).json() as any;
    if (!["queued", "running"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Job timeout");
}
function client(origin: string) {
  return async (path: string, method = "GET", body?: unknown): Promise<any> => {
    const response = await fetch(origin + "/api/v1" + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json(); assert.ok(response.ok, JSON.stringify(result)); return result;
  };
}
test("HTTP vault, direct streaming redaction, task reports, search and recovery survive a server restart", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const previous = process.env.POSIXLOOM_VAULT_KEY;
  process.env.POSIXLOOM_VAULT_KEY = randomBytes(32).toString("base64");
  context.after(() => { if (previous === undefined) delete process.env.POSIXLOOM_VAULT_KEY; else process.env.POSIXLOOM_VAULT_KEY = previous; });
  let server = await startRemoteHttpServer(runtime, { port: 0 }); context.after(() => server.close());
  let api = client(server.origin);
  const { sessionId } = await api("/sessions", "POST", {});
  const value = "vault-secret-over-http";
  await api("/secrets/deploy-token", "PUT", { value });
  assert.equal(JSON.stringify(await api("/secrets")).includes(value), false);
  const response = await fetch(server.origin + "/api/v1/sessions/" + sessionId + "/execute", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: { kind: "argv", argv: ["node", "-e", "process.stdout.write(process.env.DEPLOY.slice(0,4));setTimeout(()=>process.stdout.write(process.env.DEPLOY.slice(4)),30)"] }, secretRefs: { DEPLOY: "deploy-token" }, stream: true }),
  });
  assert.equal(response.status, 200);
  const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
  const output = events.filter((event) => event.type === "output").map((event) => Buffer.from(event.dataBase64, "base64").toString()).join("");
  assert.equal(output, "[REDACTED]");
  assert.equal(Buffer.from(events.at(-1).result.stdoutBase64, "base64").toString(), "[REDACTED]");
  const invalidEnvironment = await fetch(server.origin + "/api/v1/sessions/" + sessionId + "/execute", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: { kind: "argv", argv: ["node", "-e", ""] }, secretRefs: { PATH: "deploy-token" } }),
  });
  assert.equal(invalidEnvironment.ok, false);
  assert.equal((await invalidEnvironment.text()).includes(value), false);
  const marker = JSON.stringify(join(root, "ready"));
  await writeFile(join(root, "tests.json"), JSON.stringify({ tests: [{ name: "report", status: "failed", durationMs: 24, message: "expected" }] }));
  await api("/tasks", "POST", { schemaVersion: 1, tasks: [{
    id: "pipeline", workflow: { maxParallel: 2, reports: [{ path: "/workspace/tests.json", format: "json" }] },
    steps: [
      { id: "one", input: { kind: "argv", argv: ["node", "-e", "console.log('lookup-marker')"] }, statePolicy: "isolated" },
      { id: "two", input: { kind: "argv", argv: ["node", "-e", "if(!require('fs').existsSync(" + marker + "))process.exit(2)"] }, statePolicy: "isolated", dependsOn: ["one"] },
    ],
  }] });
  const job = (await api("/jobs", "POST", { sessionId, taskId: "pipeline" })).job;
  const result = await poll(server.origin, job.jobId);
  assert.equal(result.status, "failed"); assert.equal(result.reports[0].failed, 1);
  assert.equal((await api("/jobs?taskId=pipeline&status=failed&q=pipeline")).jobs.length, 1);
  assert.equal((await api("/jobs/" + job.jobId + "/search?q=lookup-marker")).matches.length, 1);
  assert.equal((await api("/reports?taskId=pipeline")).history[0].durationMs, 24);
  await server.close(); server = await startRemoteHttpServer(runtime, { port: 0 }); api = client(server.origin);
  assert.deepEqual((await api("/jobs/" + job.jobId + "/recovery")).recovery.changes, []);
  await writeFile(join(root, "ready"), "yes");
  const resumed = (await api("/jobs/" + job.jobId + "/resume", "POST", {})).job;
  assert.equal((await poll(server.origin, resumed.jobId)).status, "completed");
  assert.notEqual(resumed.sessionId, sessionId);
  assert.equal((await api("/cache", "DELETE")).cleared, 0);
});

test("HTTP trigger approvals bind parameters and changed definitions; paused triggers persist", async (context) => {
  const { runtime } = await runtimeFixture(context);
  let server = await startRemoteHttpServer(runtime, { port: 0 }); context.after(() => server.close());
  let api = client(server.origin);
  const task = { id: "guarded", steps: [{ id: "print", input: { kind: "argv", argv: ["node", "-e", "console.log('remove-item')"] }, statePolicy: "isolated" }] };
  await api("/tasks", "POST", { schemaVersion: 1, tasks: [task] });
  const trigger = { id: "timer", taskId: "guarded", kind: "interval", everyMs: 60000 };
  const approval = (await api("/approvals", "POST", { trigger })).approval;
  assert.equal(approval.required, true);
  const denied = await fetch(server.origin + "/api/v1/triggers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ trigger }) });
  assert.equal(denied.status, 403);
  await api("/triggers", "POST", { trigger, approvalToken: approval.token });
  const run = await api("/triggers/timer/run", "POST", {});
  assert.equal((await poll(server.origin, run.jobId)).status, "completed");
  await api("/triggers/timer/pause", "POST", {});
  await server.close(); server = await startRemoteHttpServer(runtime, { port: 0 }); api = client(server.origin);
  assert.equal((await api("/triggers")).triggers[0].enabled, false);
  await api("/triggers/timer/resume", "POST", {});
  await api("/tasks", "POST", { schemaVersion: 1, tasks: [{ ...task, title: "Changed" }] });
  const changed = await fetch(server.origin + "/api/v1/triggers/timer/run", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(changed.status, 409);
  assert.equal((await api("/triggers")).triggers[0].enabled, false);
});

test("a listen failure releases a restored trigger's job-store owner", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const first = await startRemoteHttpServer(runtime, { port: 0 }), api = client(first.origin);
  await api("/tasks", "POST", { schemaVersion: 1, tasks: [{ id: "timer", steps: [{ id: "noop", input: { kind: "argv", argv: ["node", "-e", ""] }, statePolicy: "isolated" }] }] });
  await api("/triggers", "POST", { trigger: { id: "timer", taskId: "timer", kind: "interval", everyMs: 300000 } });
  await first.close();
  const occupied = createServer(); await new Promise<void>((done) => occupied.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => occupied.close(() => done())));
  const port = (occupied.address() as { port: number }).port;
  await assert.rejects(startRemoteHttpServer(runtime, { port }), { code: "EADDRINUSE" });
  const reopened = await startRemoteHttpServer(runtime, { port: 0 }); context.after(() => reopened.close());
  assert.equal((await client(reopened.origin)("/triggers")).triggers.length, 1);
});
