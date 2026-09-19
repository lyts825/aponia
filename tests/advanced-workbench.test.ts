import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { JobManager, type JobStep } from "../src/core/jobs.js";
import { PosixLoomService } from "../src/core/service.js";
import { SecretRedactor } from "../src/core/redaction.js";
import { SecretStore } from "../src/core/secret-store.js";
import { ProjectTaskStore, parseTaskDefinition } from "../src/core/tasks.js";
import { TriggerManager } from "../src/core/triggers.js";
import { parseTestReport } from "../src/core/test-reports.js";
import { pluginTemplate } from "../src/plugins/developer.js";
import { packPlugin, verifyPluginBundle, pluginLock, verifyPluginLock, testPlugin, previewPlugin } from "../src/plugins/release.js";
import { deferred, runtimeFixture } from "./helpers/runtime-fixture.js";

const step = (id: string, code: string, extra: Partial<JobStep> = {}): JobStep => ({ id, input: { kind: "argv", argv: ["node", "-e", code] }, statePolicy: "isolated", ...extra });
async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10000;
  while (!await check()) { if (Date.now() > deadline) throw new Error("Condition did not complete"); await new Promise((done) => setTimeout(done, 20)); }
}

test("secret redaction covers every byte split, overlapping tokens and independent streams", () => {
  const original = Buffer.from("before 密钥-abcdef after abc ending");
  for (let index = 0; index <= original.length; index++) {
    const redactor = new SecretRedactor(["密钥-abcdef", "abc", "abcdef"]);
    const output = Buffer.concat([redactor.write(original.subarray(0, index)), redactor.write(original.subarray(index)), redactor.finish()]).toString();
    assert.equal(output, "before [REDACTED] after [REDACTED] ending");
  }
});

test("vault encrypts values, serializes updates, rejects wrong keys and never returns values from listing", async (context) => {
  const { root } = await runtimeFixture(context), key = randomBytes(32).toString("base64");
  const vault = new SecretStore(root, () => key);
  await Promise.all([vault.put("token-a", "do-not-persist-in-clear"), vault.put("token-b", "second-secret")]);
  assert.equal(await vault.get("token-a"), "do-not-persist-in-clear");
  assert.equal((await vault.list()).length, 2);
  assert.equal((await readFile(vault.path, "utf8")).includes("do-not-persist-in-clear"), false);
  assert.equal(JSON.stringify(await vault.list()).includes("second-secret"), false);
  const wrong = new SecretStore(root, () => randomBytes(32).toString("base64"));
  await assert.rejects(wrong.get("token-a"), { code: "SECRET_VAULT_INVALID" });
  await assert.rejects(wrong.put("token-c", "bad"), { code: "SECRET_VAULT_INVALID" });
  await assert.rejects(wrong.delete("token-a"), { code: "SECRET_VAULT_INVALID" });
  await assert.rejects(new SecretStore(root, () => undefined).put("token", "value"), { code: "SECRET_VAULT_LOCKED" });
  await vault.delete("token-a"); assert.equal(await vault.get("token-a"), undefined);
});

test("workflow runs independent steps concurrently, then failure branches and cleanup", async (context) => {
  const { runtime, root } = await runtimeFixture(context), service = new PosixLoomService(runtime);
  const jobs = await JobManager.create(service); context.after(() => jobs.close());
  const barrier = (id: string, other: string) => step(id, "const fs=require('fs');fs.writeFileSync(" + JSON.stringify(join(root, id)) + ",'ready');const end=Date.now()+5000;const t=setInterval(()=>{if(fs.existsSync(" + JSON.stringify(join(root, other)) + ")){clearInterval(t)}else if(Date.now()>end){process.exit(3)}},10)");
  const submitted = await jobs.submit({ sessionId: service.createSession(), workflow: { maxParallel: 2, failFast: false }, steps: [
    barrier("one", "two"), barrier("two", "one"),
    step("failure", "process.exit(8)", { dependsOn: ["one", "two"] }),
    step("skipped", "process.exit(99)", { dependsOn: ["failure"] }),
    step("recover", "console.log('recover')", { when: "failure", dependsOn: ["failure"] }),
    step("cleanup", "console.log('cleanup')", { when: "always", dependsOn: ["failure", "recover", "skipped"] }),
  ] });
  const result = await jobs.wait(submitted.jobId);
  assert.deepEqual(result.steps.map((item) => item.status), ["completed", "completed", "failed", "skipped", "completed", "completed"]);
  assert.equal(result.status, "failed");
  assert.ok(Date.parse(result.steps[1].startedAt!) < Date.parse(result.steps[0].completedAt!));
  await assert.rejects(jobs.submit({ sessionId: service.createSession(), workflow: { maxParallel: 2 }, steps: [step("stateful", "", { statePolicy: "cwd-env" })] }), { code: "WORKFLOW_INVALID" });
  await assert.rejects(jobs.submit({ sessionId: service.createSession(), steps: [step("ordinary", "", { dependsOn: ["cleanup"] }), step("cleanup", "", { when: "always" })] }), { code: "JOB_REQUEST_INVALID" });
});

test("restart recovery restores selected environment, detects changed inputs and skips completed work", async (context) => {
  const { runtime, root } = await runtimeFixture(context), firstService = new PosixLoomService(runtime);
  const first = await JobManager.create(firstService);
  await writeFile(join(root, "input.txt"), "original");
  const counter = JSON.stringify(join(root, "count")), marker = JSON.stringify(join(root, "ready"));
  const original = await first.submit({ sessionId: firstService.createSession("/workspace", { BUILD_MODE: "checked" }), workflow: { checkpointEnvKeys: ["BUILD_MODE"], recoveryInputs: ["/workspace/input.txt"] }, steps: [
    step("done", "require('fs').appendFileSync(" + counter + ",'x')"),
    step("pending", "if(process.env.BUILD_MODE!=='checked') process.exit(9);if(!require('fs').existsSync(" + marker + "))process.exit(7)"),
  ] });
  assert.equal((await first.wait(original.jobId)).status, "failed");
  await first.close();
  const service = new PosixLoomService(runtime), restored = await JobManager.create(service); context.after(() => restored.close());
  assert.throws(() => service.sessionSnapshot(original.sessionId), { code: "SESSION_NOT_FOUND" });
  await writeFile(join(root, "input.txt"), "changed");
  assert.deepEqual(restored.recovery(original.jobId).changes, ["/workspace/input.txt"]);
  await assert.rejects(restored.resume(original.jobId), { code: "JOB_RECOVERY_CHANGED" });
  await writeFile(join(root, "ready"), "ready");
  const resumed = await restored.resume(original.jobId, undefined, { acceptChanges: true });
  assert.equal((await restored.wait(resumed.jobId)).status, "completed");
  assert.notEqual(resumed.sessionId, original.sessionId);
  assert.equal(await readFile(join(root, "count"), "utf8"), "x");
  assert.equal(service.sessionSnapshot(resumed.sessionId).exportedEnv.BUILD_MODE, "checked");
  assert.throws(() => parseTaskDefinition({ id: "bad", workflow: { checkpointEnvKeys: ["API_TOKEN"] }, steps: [step("noop", "")] }), { code: "WORKFLOW_INVALID" });
});

test("cache verifies input, output, command and runtime signatures across job-store restart", async (context) => {
  const { runtime, root } = await runtimeFixture(context), service = new PosixLoomService(runtime);
  let jobs = await JobManager.create(service); context.after(() => jobs.close());
  await writeFile(join(root, "source"), "a");
  const code = "const fs=require('fs');fs.copyFileSync(" + JSON.stringify(join(root, "source")) + "," + JSON.stringify(join(root, "result")) + ");fs.appendFileSync(" + JSON.stringify(join(root, "runs")) + ",'x')";
  const request = { sessionId: service.createSession(), steps: [step("build", code, { cache: { inputs: ["/workspace/source"], outputs: ["/workspace/result"] } })] };
  const run = async () => jobs.wait((await jobs.submit(request)).jobId);
  const first = await run(); assert.equal(first.status, "completed");
  await jobs.close(); jobs = await JobManager.create(service);
  const cached = await run(); assert.equal(cached.steps[0].cacheHit, first.jobId);
  assert.equal(await readFile(join(root, "runs"), "utf8"), "x");
  await writeFile(join(root, "result"), "corrupt"); assert.equal((await run()).steps[0].cacheHit, undefined);
  await writeFile(join(root, "source"), "b"); assert.equal((await run()).steps[0].cacheHit, undefined);
  assert.equal(await readFile(join(root, "runs"), "utf8"), "xxx");
  assert.ok(jobs.clearCache() >= 3);
  assert.equal((await run()).steps[0].cacheHit, undefined);
});

test("job history pagination and cross-chunk UTF-8 searches use only redacted durable output", async (context) => {
  const { runtime } = await runtimeFixture(context), service = new PosixLoomService(runtime), secret = "secret-output-value";
  const jobs = await JobManager.create(service, { secretProvider: { get: () => secret } }); context.after(() => jobs.close());
  const job = await jobs.submit({ sessionId: service.createSession(), taskId: "searchable", label: "Unicode build", steps: [step("emit", "const b=Buffer.from('前缀中文内容后缀');process.stdout.write(b.subarray(0,4));setTimeout(()=>{process.stdout.write(b.subarray(4));process.stderr.write(process.env.TOKEN.slice(0,5));setTimeout(()=>process.stderr.write(process.env.TOKEN.slice(5)),20)},20)", { secretRefs: { TOKEN: "token" } })] });
  assert.equal((await jobs.wait(job.jobId)).status, "completed");
  const result = await jobs.searchOutput(job.jobId, "中文内容", { stream: "stdout" });
  assert.equal(result.matches.length, 1); assert.match(result.matches[0].snippet, /中文内容/);
  const output = (await jobs.events(job.jobId)).events.filter((event) => event.type === "output").map((event) => Buffer.from(event.dataBase64!, "base64").toString()).join("");
  assert.equal(output.includes(secret), false); assert.match(output, /\[REDACTED\]/);
  assert.equal((await readFile(join(jobs.directory, job.jobId, "output.ndjson"), "utf8")).includes(Buffer.from(secret).toString("base64")), false);
  for (let index = 0; index < 2; index++) await jobs.wait((await jobs.submit({ sessionId: service.createSession(), label: "other", steps: [step("empty", "")] })).jobId);
  const page = jobs.query({ limit: 2 }); assert.equal(page.jobs.length, 2); assert.ok(page.nextCursor);
  const second = jobs.query({ limit: 2, cursor: page.nextCursor }); assert.equal(second.jobs.length, 1);
  assert.equal(new Set([...page.jobs, ...second.jobs].map((entry) => entry.jobId)).size, 3);
  assert.equal(jobs.query({ q: "unicode", status: "completed", taskId: "searchable" }).total, 1);
});

test("JUnit and JSON reports reject unsafe XML and retain aggregates when details are bounded", () => {
  const report = parseTestReport(Buffer.from('<testsuites><testsuite name="suite"><testcase name="pass" time="0.5"/><testcase name="fail"><failure message="bad &amp; worse"><![CDATA[details]]></failure></testcase><testcase name="skip"><skipped/></testcase></testsuite></testsuites>'), "junit");
  assert.equal(report.total, 3); assert.equal(report.failed, 1); assert.equal(report.skipped, 1); assert.equal(report.durationMs, 500); assert.equal(report.passRate, 0.5);
  assert.match(report.cases[0].message!, /bad & worsedetails/);
  assert.throws(() => parseTestReport(Buffer.from('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///a">]><testsuite/>'), "junit"), { code: "TEST_REPORT_INVALID" });
  assert.throws(() => parseTestReport(Buffer.from("<testsuite><testcase></testsuite>"), "junit"), { code: "TEST_REPORT_INVALID" });
  const json = parseTestReport(Buffer.from(JSON.stringify({ tests: Array.from({ length: 100 }, (_, index) => ({ name: String(index), status: index === 99 ? "failed" : "passed" })) })), "json");
  assert.equal(json.total, 100); assert.equal(json.cases.length, 50); assert.equal(json.cases[0].name, "99"); assert.equal(json.truncated, true);
});

test("failed commands collect structured reports and history trends without losing their outcome", async (context) => {
  const { runtime, root } = await runtimeFixture(context), service = new PosixLoomService(runtime);
  const jobs = await JobManager.create(service); context.after(() => jobs.close());
  await writeFile(join(root, "junit.xml"), '<testsuite><testcase name="broken" time="0.02"><failure message="assertion"/></testcase></testsuite>');
  const job = await jobs.submit({ sessionId: service.createSession(), taskId: "tests", steps: [step("tests", "process.exit(1)")], workflow: { reports: [{ path: "/workspace/junit.xml", format: "junit" }] } });
  const result = await jobs.wait(job.jobId);
  assert.equal(result.status, "failed"); assert.equal(result.reports?.[0].failed, 1);
  assert.equal(result.artifacts.some((entry) => entry.virtualPath === "/workspace/junit.xml"), true);
  assert.equal(jobs.reportHistory("tests")[0].durationMs, 20);
});

test("triggers coalesce overlapping runs, persist pause, debounce file changes and invalidate edited tasks", async (context) => {
  const { runtime, root } = await runtimeFixture(context), service = new PosixLoomService(runtime);
  const jobs = await JobManager.create(service), tasks = new ProjectTaskStore(service);
  let triggers = new TriggerManager(service, tasks, async () => jobs);
  context.after(async () => { await triggers.stop(); await jobs.close(); await triggers.drain(); });
  await tasks.save({ id: "check", steps: [step("wait", "setTimeout(()=>console.log('done'),200)")] });
  await triggers.save({ id: "interval", taskId: "check", kind: "interval", everyMs: 300000, overlap: "queue-one" });
  const run = await triggers.fire("interval");
  assert.equal((await triggers.fire("interval")).queued, true);
  assert.equal((await triggers.fire("interval")).queued, true);
  await eventually(() => jobs.list().length === 2 && jobs.list().every((job) => job.status === "completed"));
  assert.ok(run.jobId);
  await triggers.setEnabled("interval", false); await triggers.stop(); await triggers.drain();
  triggers = new TriggerManager(service, tasks, async () => jobs); await triggers.start();
  assert.equal((await triggers.list())[0].enabled, false);
  await writeFile(join(root, "watched"), "a");
  await triggers.save({ id: "watch", taskId: "check", kind: "watch", paths: ["/workspace/watched"], debounceMs: 100 });
  const time = Date.now(); await triggers.tick(time);
  await writeFile(join(root, "watched"), "b"); await triggers.tick(time + 10);
  await writeFile(join(root, "watched"), "c"); await triggers.tick(time + 20);
  assert.equal(jobs.list().length, 2); await triggers.tick(time + 130);
  await eventually(() => jobs.list().length === 3 && jobs.list().every((job) => job.status === "completed"));
  await tasks.save({ id: "check", steps: [step("changed", "")] });
  await assert.rejects(triggers.fire("watch"), { code: "TRIGGER_TASK_CHANGED" });
  assert.equal((await triggers.list()).find((entry) => entry.id === "watch")!.enabled, false);
});

test("plugin releases verify signatures, reject tampering and enforce installed version locks", () => {
  const keys = generateKeyPairSync("ed25519"), other = generateKeyPairSync("ed25519");
  const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const manifest = pluginTemplate("release-test"), bundle = packPlugin(manifest, privateKey);
  assert.equal(verifyPluginBundle(bundle, publicKey).signed, true);
  assert.throws(() => verifyPluginBundle(bundle), { code: "PLUGIN_RELEASE_INVALID" });
  assert.throws(() => verifyPluginBundle(bundle, other.publicKey.export({ type: "spki", format: "pem" }).toString()), { code: "PLUGIN_RELEASE_INVALID" });
  assert.throws(() => verifyPluginBundle({ ...bundle, manifest: { ...manifest, version: "9.0.0" } }, publicKey), { code: "PLUGIN_RELEASE_INVALID" });
  const installed = [{ recordVersion: 1 as const, installedAt: new Date().toISOString(), source: "local", manifest }];
  const lock = pluginLock(installed); verifyPluginLock(lock, installed);
  assert.throws(() => verifyPluginLock(lock, [{ ...installed[0], manifest: { ...manifest, version: "2.0.0" } }]), { code: "PLUGIN_RELEASE_INVALID" });
});

test("missed trigger intervals coalesce into one run and advance their persistent deadline", async (context) => {
  const { runtime } = await runtimeFixture(context), service = new PosixLoomService(runtime);
  const jobs = await JobManager.create(service), tasks = new ProjectTaskStore(service);
  const triggers = new TriggerManager(service, tasks, async () => jobs);
  context.after(async () => { await triggers.stop(); await jobs.close(); await triggers.drain(); });
  await tasks.save({ id: "tick", steps: [step("noop", "")] });
  const saved = await triggers.save({ id: "clock", taskId: "tick", kind: "interval", everyMs: 300000 });
  const time = Date.parse(saved.nextRunAt!) + 3600000;
  await triggers.tick(time);
  assert.equal(jobs.list().length, 1);
  await triggers.tick(time); assert.equal(jobs.list().length, 1);
  assert.equal(Date.parse((await triggers.list())[0].nextRunAt!), time + 300000);
  await jobs.wait(jobs.list()[0].jobId);
  await triggers.stop(); await triggers.drain();
});

test("shutdown during a due trigger preserves its enabled configuration and starts no new process", async (context) => {
  const { runtime } = await runtimeFixture(context), service = new PosixLoomService(runtime);
  const jobs = await JobManager.create(service), tasks = new ProjectTaskStore(service);
  const triggers = new TriggerManager(service, tasks, async () => jobs);
  context.after(async () => { await triggers.stop(); await jobs.close(); await triggers.drain(); });
  await tasks.save({ id: "shutdown", steps: [step("noop", "")] });
  const saved = await triggers.save({ id: "shutdown", taskId: "shutdown", kind: "interval", everyMs: 300000 });
  const entered = deferred(), release = deferred(), original = tasks.resolve.bind(tasks);
  tasks.resolve = async (...args) => { entered.resolve(); await release.promise; return original(...args); };
  const ticking = triggers.tick(Date.parse(saved.nextRunAt!));
  await entered.promise;
  const stopping = triggers.stop(); release.resolve();
  await Promise.all([ticking, stopping]); await triggers.drain();
  assert.equal((await triggers.list())[0].enabled, true);
  assert.equal(jobs.list().length, 0);
});

test("plugin previews are inert and fixtures execute through the policy-gated runtime", async (context) => {
  const { runtime } = await runtimeFixture(context), service = new PosixLoomService(runtime);
  const manifest = pluginTemplate("fixtures");
  manifest.commands = [{ id: "hello", title: "Hello", description: "fixture", input: { kind: "argv", argv: ["node", "-e", "console.log('hello')"] } }];
  assert.ok(await previewPlugin(service, manifest, "hello"));
  const result = await testPlugin(service, manifest, { tests: [{ command: "hello", expect: { exitCode: 0, stdoutIncludes: "hello" } }, { command: "hello", expect: { exitCode: 1 } }] });
  assert.equal(result.passed, 1); assert.equal(result.failed, 1);
});
