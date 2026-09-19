import assert from "node:assert/strict";
import test from "node:test";
import { parseIsolatedReport, parseStateReport } from "../src/core/state-report.js";
import { PosixLoomService } from "../src/core/service.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { nativeShellNamespaceIdentity, shellNamespaceIdentity } from "../src/core/shell-namespace.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";

const receipt = (code: string | number) => Buffer.from(`__POSIXLOOM_COMPLETION_V1\nexit-code=${code}\n__POSIXLOOM_REPORT_END\n`);

test("Git wrapper and direct Bash share the actual DLL namespace identity", async (context) => {
  const { root } = await runtimeFixture(context);
  const wrapper = join(root, "git", "bin", "bash.exe"), direct = join(root, "git", "usr", "bin", "bash.exe");
  await mkdir(join(root, "git", "bin"), { recursive: true });
  await mkdir(join(root, "git", "usr", "bin"), { recursive: true });
  for (const path of [wrapper, direct, join(root, "git", "usr", "bin", "msys-2.0.dll")]) await writeFile(path, "fixture");
  assert.equal(shellNamespaceIdentity(wrapper), shellNamespaceIdentity(direct));
});

test("native Git layouts and adjacent MSYS executables coordinate the same DLL without serializing unrelated tools", async (context) => {
  const { root } = await runtimeFixture(context);
  const installation = join(root, "git"), bash = join(installation, "usr", "bin", "bash.exe");
  await mkdir(dirname(bash), { recursive: true });
  await writeFile(bash, "fixture");
  await writeFile(join(dirname(bash), "msys-2.0.dll"), "fixture");
  const expected = shellNamespaceIdentity(bash);
  for (const relative of ["cmd/git.exe", "bin/git.exe", "mingw64/bin/git.exe", "mingw64/libexec/git-core/git.exe", "usr/bin/cat.exe"]) {
    const executable = join(installation, relative);
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, "fixture");
    assert.equal(nativeShellNamespaceIdentity(executable), expected, relative);
  }
  const node = join(installation, "bin", "node.exe"), standaloneGit = join(root, "standalone", "git.exe");
  await mkdir(dirname(standaloneGit));
  for (const executable of [node, standaloneGit]) {
    await writeFile(executable, "fixture");
    assert.equal(nativeShellNamespaceIdentity(executable), undefined);
  }
  assert.equal(nativeShellNamespaceIdentity(join(root, "missing.exe")), undefined);
});

test("native MSYS helpers require Host coordination while ordinary native tools retain Node fallback", { skip: process.platform !== "win32" }, async (context) => {
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const preview = await service.explain({ sessionId, kind: "argv", argv: ["git", "--version"] });
  if (preview.backend !== "native" || !nativeShellNamespaceIdentity(preview.executable)) {
    context.skip("Git with MSYS helpers unavailable"); return;
  }
  context.mock.method(runtime, "findNativeHost", () => undefined);
  await assert.rejects(service.execute({ sessionId, kind: "argv", argv: ["git", "--version"] }), { code: "NATIVE_HOST_MISSING" });
  const result = await service.execute({ sessionId, kind: "argv", argv: ["node", "-p", "42"] });
  assert.deepEqual(result.command, { kind: "exited", exitCode: 0 }, result.stderr.toString());
  assert.equal(result.stdout.toString().trim(), "42");
});

test("isolated receipts reject truncation, trailing bytes and invalid codes without weakening StateReport", () => {
  assert.equal(parseIsolatedReport(Buffer.alloc(0)), undefined);
  for (const code of [0, 7, 255]) assert.deepEqual(parseIsolatedReport(receipt(code)), { exitCode: code });
  const valid = receipt(7);
  for (let size = 1; size < valid.length; size++) assert.throws(() => parseIsolatedReport(valid.subarray(0, size)));
  for (const code of ["-1", "256", "01", "1.0", "+1", "", "NaN"]) assert.throws(() => parseIsolatedReport(receipt(code)));
  for (const suffix of ["\n", "extra", "\0"]) assert.throws(() => parseIsolatedReport(Buffer.concat([valid, Buffer.from(suffix)])));
  assert.throws(() => parseStateReport(valid), /header/);
  const legacy = Buffer.from("__POSIXLOOM_REPORT_V1\nexit-code=7\ncwd-b64=L3dvcmtzcGFjZQ==\nenv-bytes=0\n__POSIXLOOM_REPORT_END\n");
  assert.equal(parseIsolatedReport(legacy)?.exitCode, 7);
});

test("isolated shell preserves output and exit code without collecting cwd or environment", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const before = service.sessionSnapshot(sessionId);
  const result = await service.execute({ sessionId, statePolicy: "isolated", raw: [
    "env() { return 99; }; base64() { return 99; }; wc() { return 99; }; tr() { return 99; }; function [ { return 1; }",
    "export ISOLATED_VALUE='不应提交'; cd /tmp",
    "builtin printf '你好 stdout'; builtin printf 'stderr' >&2; printf() { return 99; }; finish() { return 7; }; finish",
  ].join("\n") });
  assert.deepEqual(result.command, { kind: "exited", exitCode: 7 });
  assert.deepEqual(result.state, { kind: "not-applicable" });
  assert.equal(result.stdout.toString(), "你好 stdout");
  assert.equal(result.stderr.toString(), "stderr");
  assert.deepEqual(service.sessionSnapshot(sessionId), before);
  const stateful = await service.execute({ sessionId, statePolicy: "cwd-env", raw: "function [ { return 0; }; true" });
  assert.equal(stateful.state.kind, "committed", inspect(stateful.state));
});

test("isolated early exit, exec, errexit and receipt write failure retain failure semantics", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  for (const [raw, exitCode] of [["exit 9", 9], ["exec /usr/bin/true", 0], ["set -e; false", 1], ["POSIXLOOM_STATE_REPORT_PATH=/workspace; true", 240]] as const) {
    const result = await service.execute({ sessionId, statePolicy: "isolated", raw });
    assert.deepEqual(result.command, { kind: "exited", exitCode }, result.stderr.toString());
    assert.equal(result.state.kind, "not-produced");
    assert.equal(service.sessionSnapshot(sessionId).version, 0n);
  }
  const controller = new AbortController();
  const result = await service.execute({ sessionId, statePolicy: "isolated", raw: "sleep 10", signal: controller.signal }, {
    onOutput: () => undefined,
    onStarted: () => { setTimeout(() => controller.abort(), 100); },
  });
  assert.equal(result.command.kind, "cancelled");
  assert.equal(result.state.kind, "not-produced");
});
