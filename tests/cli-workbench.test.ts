import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { workbenchCommand } from "../src/cli/workbench-commands.js";
import { startRemoteHttpServer } from "../src/http/server.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";

const headers = { "content-type": "application/json" };

test("CLI rejects invalid jobs and task parameters before evicting a remote session", async (context) => {
  const { runtime, root } = await runtimeFixture(context, { session: { maxSessions: 1 } });
  await mkdir(join(root, "original"));
  const server = await startRemoteHttpServer(runtime, { port: 0 });
  const requestFile = join(root, "job.json"), output = join(root, "receipt.json");
  const api = async (path: string, body?: unknown) => fetch(server.origin + "/api/v1" + path, body === undefined ? undefined : { method: "POST", headers, body: JSON.stringify(body) });
  const invoke = () => workbenchCommand(runtime, ["job", "submit", "--request", requestFile, "--api-url", server.origin, "--output", output]);
  try {
    assert.equal((await api("/tasks", { schemaVersion: 1, tasks: [{ id: "echo", parameters: { message: { type: "enum", values: ["hello"], required: true } }, steps: [{ id: "print", input: { kind: "argv", argv: ["node", "-e", "console.log(process.argv[1])", "--", "${message}"] } }] }] })).status, 200);
    const original = await (await api("/sessions", { cwd: "/workspace/original" })).json();
    const command = { input: { kind: "argv", argv: ["node", "--version"] } };
    const invalid = [
      {}, { input: { kind: "argv", argv: [] } }, { ...command, timeoutMs: -1 },
      { ...command, label: "bad\0label" }, { ...command, artifacts: ["relative.txt"] },
      { ...command, taskId: "echo" }, { taskId: "echo", parameters: [] },
      { taskId: "missing" }, { taskId: "echo" },
      { taskId: "echo", parameters: { message: "outside-enum" } },
      { taskId: "echo", parameters: { message: 42 } },
      { taskId: "echo", parameters: { message: "hello", unknown: "value" } },
    ];
    for (const body of invalid) {
      await writeFile(requestFile, JSON.stringify(body));
      await assert.rejects(invoke(), (error: any) => ["CLI_WORKBENCH_INVALID", "TASK_NOT_FOUND", "TASK_INVALID"].includes(error.code));
      const rejected = await api("/jobs", { ...body, sessionId: original.sessionId });
      assert.ok(rejected.status >= 400 && rejected.status < 500, "HTTP must reject the same invalid job");
      await rejected.arrayBuffer();
      const snapshot = await api(`/sessions/${original.sessionId}`);
      assert.equal(snapshot.status, 200, `Rejected ${JSON.stringify(body)} must preserve the existing session`);
      assert.equal((await snapshot.json()).state.cwd, "/workspace/original");
      assert.equal((await (await api("/sessions")).json()).sessions.length, 1);
    }
    assert.equal((await (await api("/jobs")).json()).jobs.length, 0);
    for (const [index, body] of [command, { taskId: "echo", parameters: { message: "hello" } }].entries()) {
      await writeFile(requestFile, JSON.stringify(body));
      const receiptPath = `${output}-${index}`;
      await workbenchCommand(runtime, ["job", "submit", "--request", requestFile, "--api-url", server.origin, "--output", receiptPath]);
      const { job } = JSON.parse(await readFile(receiptPath, "utf8"));
      assert.ok(job.sessionId);
      assert.notEqual(job.sessionId, original.sessionId);
      const deadline = Date.now() + 15000;
      let current;
      do {
        current = (await (await api(`/jobs/${job.jobId}`)).json()).job;
        if (!["queued", "running"].includes(current.status)) break;
        assert.ok(Date.now() < deadline, "Submitted job did not finish");
        await new Promise((resolve) => setTimeout(resolve, 20));
      } while (true);
      assert.equal(current.status, "completed");
      assert.equal((await api(`/sessions/${job.sessionId}`)).status, 200);
    }
  } finally { await server.close(); }
});

for (const failure of ["rejected", "disconnected", "malformed-success", "server-error", "output", "provided-session"] as const) {
  test(`CLI ${failure === "rejected" ? "cleans up a definitely rejected" : "retains the session of an uncertain or accepted"} submission (${failure})`, async (context) => {
    const { runtime, root } = await runtimeFixture(context);
    const requestFile = join(root, "job.json"), output = join(root, "receipt.json");
    await writeFile(requestFile, JSON.stringify({ input: { kind: "argv", argv: ["node", "--version"] }, ...(failure === "provided-session" ? { sessionId: "existing-session" } : {}) }));
    if (failure === "output") await writeFile(output, "existing receipt");
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      request.resume();
      response.setHeader("content-type", "application/json");
      if (request.method === "POST" && request.url === "/api/v1/sessions") response.end(JSON.stringify({ sessionId: "owned-session" }));
      else if (request.method === "DELETE") response.end(JSON.stringify({ closed: true }));
      else if (failure === "disconnected") request.socket.destroy();
      else if (failure === "malformed-success") { response.writeHead(202); response.end("{"); }
      else if (failure === "output") { response.writeHead(202); response.end(JSON.stringify({ job: { jobId: "accepted", sessionId: "owned-session" } })); }
      else { response.writeHead(failure === "server-error" ? 500 : 429); response.end(JSON.stringify({ error: { code: "JOB_LIMIT_REACHED", message: "No active job slots" } })); }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await assert.rejects(workbenchCommand(runtime, ["job", "submit", "--request", requestFile, "--api-url", origin, "--output", output]));
      assert.deepEqual(requests, [...(failure === "provided-session" ? [] : ["POST /api/v1/sessions"]), "POST /api/v1/jobs", ...(failure === "rejected" ? ["DELETE /api/v1/sessions/owned-session"] : [])]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
}
