import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ApprovalManager, approvalReasons } from "../src/core/approvals.js";
import { JobManager, type JobStep } from "../src/core/jobs.js";
import { resolveSecretRefs } from "../src/core/secrets.js";
import { parseTaskDefinition } from "../src/core/tasks.js";
import { PosixLoomService } from "../src/core/service.js";
import { scaffoldPlugin, validatePluginFile } from "../src/plugins/developer.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";

const nodeStep = (id: string, code: string, extra: Partial<JobStep> = {}): JobStep => ({
  id,
  input: { kind: "argv", argv: ["node", "-e", code] },
  statePolicy: "isolated",
  ...extra,
});

test("approval tokens are bound to the exact request and are one-use", () => {
  const approvals = new ApprovalManager(10_000);
  const subject = { sessionId: "session-1", request: { input: { kind: "argv", argv: ["rm", "file.txt"] } } };
  const issue = approvals.issue(subject);
  assert.equal(issue.required, true);
  assert.ok(issue.token);
  assert.throws(() => approvals.assert(subject, undefined), { code: "APPROVAL_REQUIRED" });
  approvals.assert(subject, issue.token);
  assert.throws(() => approvals.assert(subject, issue.token), { code: "APPROVAL_INVALID" });
  assert.throws(() => approvals.assert({ ...subject, request: { input: { kind: "argv", argv: ["rm", "other.txt"] } } }, issue.token), { code: "APPROVAL_INVALID" });
  assert.ok(approvalReasons({ input: { kind: "argv", argv: ["git", "reset", "--hard"] } }).includes("destructive git operation"));
  assert.ok(approvalReasons({ input: { kind: "argv", argv: ["npm", "install"] } }).includes("dependency mutation"));
});

test("secret references resolve through a provider without exposing values in the reference map", async () => {
  const resolved = await resolveSecretRefs({ API_TOKEN: "ci-token" }, { get: (reference) => reference === "ci-token" ? "value-from-vault" : undefined });
  assert.deepEqual({ ...resolved }, { API_TOKEN: "value-from-vault" });
  await assert.rejects(resolveSecretRefs({ API_TOKEN: "missing" }, { get: () => undefined }), { code: "SECRET_NOT_FOUND" });
});

test("task definitions accept dependency, retry and secret metadata while rejecting cycles", () => {
  const definition = parseTaskDefinition({
    id: "pipeline",
    parameters: { environment: { type: "string", default: "ci" } },
    steps: [
      { id: "build", input: { kind: "argv", argv: ["node", "-e", "process.exit(0)"] }, retry: { maxAttempts: 2, backoffMs: 0 } },
      { id: "publish", input: { kind: "argv", argv: ["node", "-e", "process.exit(0)"] }, dependsOn: ["build"], secretRefs: { TOKEN: "deploy-${environment}" } },
    ],
  });
  assert.deepEqual(definition.steps[1].dependsOn, ["build"]);
  assert.deepEqual(definition.steps[1].retry, undefined);
  assert.deepEqual(definition.steps[1].secretRefs, { TOKEN: "deploy-${environment}" });
  assert.throws(() => parseTaskDefinition({ ...definition, steps: [
    { ...definition.steps[0], dependsOn: ["publish"] },
    { ...definition.steps[1], dependsOn: ["build"] },
  ] }), { code: "TASK_INVALID" });
});

test("jobs execute retries and dependencies, stream completed events, and resume incomplete work", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime);
  const marker = join(root, "retry-once.txt");
  const manager = await JobManager.create(service, { secretProvider: { get: (reference) => reference === "token" ? "secret-value" : undefined } });
  context.after(() => manager.close());
  const sessionId = service.createSession();
  const request = await manager.submit({ sessionId, steps: [
    nodeStep("retry", `const fs=require("node:fs");const p=${JSON.stringify(marker)};if(!fs.existsSync(p)){fs.writeFileSync(p,"done");process.exit(9)}`,
      { retry: { maxAttempts: 2, backoffMs: 0 } }),
    nodeStep("dependent", "if (process.env.DEPLOY_TOKEN !== 'secret-value') process.exit(4)", { dependsOn: ["retry"], secretRefs: { DEPLOY_TOKEN: "token" } }),
  ] });
  const result = await manager.wait(request.jobId);
  assert.equal(result.status, "completed");
  assert.equal(result.steps[0].attempts, 2);
  assert.equal(result.steps[1].status, "completed");
  const events = await manager.events(request.jobId, -1, 256);
  assert.ok(events.events.some((event) => event.type === "step" && event.status === "retrying"));
  const streamed: string[] = [];
  await manager.streamEvents(request.jobId, -1, new AbortController().signal, (event) => { streamed.push(event.type); });
  assert.ok(streamed.includes("completed"));

  const resumeMarker = join(root, "resume-once.txt");
  const failed = await manager.submit({ sessionId, steps: [nodeStep("resume", `const fs=require("node:fs");const p=${JSON.stringify(resumeMarker)};if(!fs.existsSync(p)){fs.writeFileSync(p,"done");process.exit(3)}`)] });
  assert.equal((await manager.wait(failed.jobId)).status, "failed");
  const resumed = await manager.resume(failed.jobId);
  assert.equal(resumed.resumedFrom, failed.jobId);
  assert.equal((await manager.wait(resumed.jobId)).status, "completed");
});

test("artifact preview and diff expose text changes without reading host paths", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime);
  const manager = await JobManager.create(service);
  context.after(() => manager.close());
  const sessionId = service.createSession();
  const artifact = join(root, "report.txt");
  await writeFile(artifact, "before\n", "utf8");
  const first = await manager.submit({ sessionId, artifacts: ["/workspace/report.txt"], steps: [nodeStep("noop", "process.exit(0)")] });
  const firstResult = await manager.wait(first.jobId);
  await writeFile(artifact, "after\n", "utf8");
  const second = await manager.submit({ sessionId, artifacts: ["/workspace/report.txt"], steps: [nodeStep("noop", "process.exit(0)")] });
  const secondResult = await manager.wait(second.jobId);
  const currentArtifact = secondResult.artifacts.find((item) => item.virtualPath === "/workspace/report.txt");
  assert.ok(currentArtifact);
  const preview = await manager.previewArtifact(second.jobId, currentArtifact.artifactId);
  assert.equal(preview.kind, "text");
  assert.match(String(preview.content), /after/);
  const diff = await manager.diffArtifact(second.jobId, currentArtifact.artifactId, firstResult.jobId);
  assert.equal(diff.changed, true);
  assert.match(String(diff.diff), /-before/);
  assert.match(String(diff.diff), /\+after/);
});

test("plugin developer helpers scaffold and validate a declarative manifest", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "posixloom-plugin-dev-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const result = await scaffoldPlugin(directory, "example-tools");
  const manifest = await validatePluginFile(result.manifestPath);
  assert.equal(manifest.id, "example-tools");
  assert.match(await readFile(result.readmePath, "utf8"), /plugin validate/);
  await assert.rejects(scaffoldPlugin(directory, "example-tools"), { code: "PLUGIN_SCAFFOLD_EXISTS" });
});
