import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startRemoteHttpServer } from "../src/http/server.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";

const headers = { "content-type": "application/json" };
const terminal = (status: string): boolean => !["queued", "running"].includes(status);
async function waitForJob(origin: string, jobId: string): Promise<any> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${origin}/api/v1/jobs/${jobId}`);
    const body = await response.json() as any;
    if (terminal(body.job.status)) return body.job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${jobId}`);
}

test("HTTP approvals, secret refs, event streaming, resume and artifact tools work together", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const server = await startRemoteHttpServer(runtime, { port: 0 });
  context.after(() => server.close());
  const api = async (path: string, method = "GET", body?: unknown): Promise<any> => {
    const response = await fetch(server.origin + "/api/v1" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const payload = await response.json();
    assert.ok(response.ok, JSON.stringify(payload));
    return payload;
  };
  const { sessionId } = await api("/sessions", "POST", {});

  const approvalRequest = { sessionId, input: { kind: "argv", argv: ["node", "-e", "process.stdout.write('remove-item')"] } };
  const approval = await api("/approvals", "POST", approvalRequest);
  assert.equal(approval.approval.required, true);
  assert.ok(approval.approval.token);
  assert.ok(approval.approval.reasons.length);
  const denied = await fetch(server.origin + "/api/v1/jobs", { method: "POST", headers, body: JSON.stringify(approvalRequest) });
  assert.equal(denied.status, 403);
  const approved = await api("/jobs", "POST", { ...approvalRequest, approvalToken: approval.approval.token });
  assert.equal((await waitForJob(server.origin, approved.job.jobId)).status, "completed");

  const previousSecret = process.env.POSIXLOOM_SECRET_HTTP_FEATURE_TOKEN;
  process.env.POSIXLOOM_SECRET_HTTP_FEATURE_TOKEN = "secret-from-environment";
  context.after(() => { if (previousSecret === undefined) delete process.env.POSIXLOOM_SECRET_HTTP_FEATURE_TOKEN; else process.env.POSIXLOOM_SECRET_HTTP_FEATURE_TOKEN = previousSecret; });
  const secretJob = await api("/jobs", "POST", {
    sessionId,
    secretRefs: { FEATURE_TOKEN: "http-feature-token" },
    input: { kind: "argv", argv: ["node", "-e", "if (process.env.FEATURE_TOKEN?.length !== 23) process.exit(5)"] },
  });
  const secretResult = await waitForJob(server.origin, secretJob.job.jobId);
  assert.equal(secretResult.status, "completed");
  assert.equal(secretResult.steps[0].secretRefs.FEATURE_TOKEN, "http-feature-token");
  assert.equal(JSON.stringify(secretResult).includes("secret-from-environment"), false);

  const resumeMarker = join(root, "http-resume-marker.txt");
  const resumable = await api("/jobs", "POST", { sessionId, input: { kind: "argv", argv: ["node", "-e", `const fs=require('node:fs');const p=${JSON.stringify(resumeMarker)};if(!fs.existsSync(p)){fs.writeFileSync(p,'done');process.exit(7)}`] } });
  assert.equal((await waitForJob(server.origin, resumable.job.jobId)).status, "failed");
  const resumed = await api(`/jobs/${resumable.job.jobId}/resume`, "POST", {});
  const resumedResult = await waitForJob(server.origin, resumed.job.jobId);
  assert.equal(resumedResult.status, "completed");
  assert.equal(resumedResult.resumedFrom, resumable.job.jobId);

  const streamJob = await api("/jobs", "POST", { sessionId, input: { kind: "argv", argv: ["node", "-e", "console.log('stream-event')"] } });
  const streamResponse = await fetch(`${server.origin}/api/v1/jobs/${streamJob.job.jobId}/stream?after=-1`, { headers: { accept: "application/x-ndjson" } });
  assert.equal(streamResponse.status, 200);
  const streamLines = (await streamResponse.text()).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(streamLines.some((event: any) => event.type === "output"));
  assert.equal(streamLines.at(-1).type, "completed");

  const artifactPath = join(root, "http-preview.txt");
  await writeFile(artifactPath, "first\n", "utf8");
  const first = await api("/jobs", "POST", { sessionId, artifacts: ["/workspace/http-preview.txt"], input: { kind: "argv", argv: ["node", "-e", "process.exit(0)"] } });
  const firstResult = await waitForJob(server.origin, first.job.jobId);
  await writeFile(artifactPath, "second\n", "utf8");
  const second = await api("/jobs", "POST", { sessionId, artifacts: ["/workspace/http-preview.txt"], input: { kind: "argv", argv: ["node", "-e", "process.exit(0)"] } });
  const secondResult = await waitForJob(server.origin, second.job.jobId);
  const current = secondResult.artifacts.find((item: any) => item.virtualPath === "/workspace/http-preview.txt");
  assert.ok(current);
  const preview = await api(`/jobs/${second.job.jobId}/preview/${current.artifactId}`);
  assert.equal(preview.preview.kind, "text");
  assert.match(preview.preview.content, /second/);
  const diff = await api(`/jobs/${second.job.jobId}/diff/${current.artifactId}?against=${firstResult.jobId}`);
  assert.equal(diff.diff.changed, true);
  assert.match(diff.diff.diff, /-first/);
  assert.match(diff.diff.diff, /\+second/);
});
