import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MountTable, normalizeVirtual, physicalCheck } from "../src/core/path.js";
import { PolicyGate } from "../src/core/policy.js";
import { RuntimeManager } from "../src/core/runtime.js";

test("mount table performs longest-prefix virtual to host translation", () => {
  const table = new MountTable({
    "/workspace": "C:\\work\\repo",
    "/workspace/cache": "D:\\cache",
  });
  assert.equal(table.toHost("/workspace/src"), "C:\\work\\repo\\src");
  assert.equal(table.toHost("/workspace/cache/a"), "D:\\cache\\a");
});

test("drive and UNC paths round trip", () => {
  const table = new MountTable({ "/workspace": "C:\\work" });
  assert.equal(table.toHost("/d/tmp/a"), "D:\\tmp\\a");
  assert.equal(table.toHost("//server/share/a"), "\\\\server\\share\\a");
  assert.equal(table.toVirtual("D:\\tmp\\a"), "/d/tmp/a");
  assert.equal(table.toVirtual("\\\\server\\share\\a"), "//server/share/a");
});

test("virtual root traversal is rejected", () => {
  assert.throws(() => normalizeVirtual("/workspace/../../Windows"), /escapes virtual root/);
});

test("virtual normalization preserves canonical data and handles every segment boundary", () => {
  for (const [input, expected] of [
    ["/", "/"], ["/workspace/a.ts", "/workspace/a.ts"], ["/workspace/.git/config", "/workspace/.git/config"],
    ["/workspace/.../a..", "/workspace/.../a.."], ["/workspace/中文\u00a0.txt", "/workspace/中文\u00a0.txt"],
    ["/workspace/", "/workspace"], ["/workspace/.", "/workspace"], ["/workspace/..", "/"],
    ["/workspace/a/../b", "/workspace/b"], ["/workspace/./a", "/workspace/a"],
    ["//workspace///a//", "/workspace/a"], ["/workspace\\a\\..\\b", "/workspace/b"],
    ["/workspace/.\\a", "/workspace/a"], ["relative/../path", "relative/../path"],
  ]) {
    assert.equal(normalizeVirtual(input), expected, input);
    assert.equal(normalizeVirtual(expected), expected, expected);
  }
  for (const input of ["/..", "/../workspace", "/workspace/../..", "/workspace\\..\\..", "/./../../workspace"]) {
    assert.throws(() => normalizeVirtual(input), { code: "PATH_BOUNDARY_DENIED" }, input);
  }
});

test("physical checks report current existence without retaining filesystem results", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "posixloom-physical-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const future = join(root, "new", "file.txt");
  const roots = [root, join(root, "absent-root")];
  assert.equal(physicalCheck(root, roots, "read"), "passed");
  assert.equal(physicalCheck(future, roots, "create"), "best-effort");
  await mkdir(join(root, "new"));
  await writeFile(future, "data");
  assert.equal(physicalCheck(future, roots, "read"), "passed");
  await unlink(future);
  assert.equal(physicalCheck(future, roots, "create"), "best-effort");
  assert.throws(() => physicalCheck(root, [], "read"), { code: "POLICY_PATH_DENIED" });
  assert.throws(() => physicalCheck(root, [join(root, "new")], "read"), { code: "POLICY_PATH_DENIED" });
});

test("physical checks re-resolve allowed roots and reject dangling roots after a matching root", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "posixloom-physical-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const inside = join(root, "inside"), outside = join(root, "outside"), alias = join(root, "alias");
  await mkdir(inside);
  await mkdir(outside);
  const file = join(inside, "file.txt");
  await writeFile(file, "data");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(inside, alias, linkType);
  assert.equal(physicalCheck(file, [alias], "read"), "passed");
  assert.equal(physicalCheck(join(alias, "file.txt"), [inside], "read"), "passed");
  await unlink(alias);
  await symlink(outside, alias, linkType);
  assert.throws(() => physicalCheck(file, [alias], "read"), { code: "POLICY_PATH_DENIED" });
  await unlink(alias);
  await symlink(join(root, "absent"), alias, linkType);
  assert.throws(() => physicalCheck(file, [inside, alias], "read"), { code: "POLICY_PATH_DENIED" });
  assert.throws(() => physicalCheck(alias, [root], "read"), { code: "POLICY_PATH_DENIED" });
  assert.throws(() => physicalCheck(join(alias, "future.txt"), [root], "create"), { code: "POLICY_PATH_DENIED" });
  await unlink(alias);
});

test("host-to-virtual translation chooses the most specific host mount", () => {
  const table = new MountTable([
    { virtualPath: "/very-long-general-name", hostPath: "C:\\work" },
    { virtualPath: "/short", hostPath: "C:\\work\\nested" },
  ]);
  assert.equal(table.toVirtual("C:\\work\\nested\\file.txt"), "/short/file.txt");
});

test("virtual root mounts and policy roots contain all descendants", async () => {
  const table = new MountTable({ "/": "C:\\sandbox" });
  assert.equal(table.toHost("/nested/file.txt"), "C:\\sandbox\\nested\\file.txt");
  assert.equal(table.findMount("/nested")?.virtualPath, "/");

  const runtime = await RuntimeManager.create(process.cwd());
  const nestedGate = new PolicyGate("workspace-guard", {
    mode: "guardrail",
    knownReadRoots: ["/workspace"],
    knownWriteRoots: ["/workspace"],
    runtimeReadOnly: true,
  }, table, runtime.snapshot);
  assert.deepEqual(nestedGate.allowedHostRoots("read"), ["C:\\sandbox\\workspace"]);

  const gate = new PolicyGate("workspace-guard", {
    mode: "guardrail",
    knownReadRoots: ["/"],
    knownWriteRoots: ["/"],
    runtimeReadOnly: true,
  }, runtime.mountTable, runtime.snapshot);
  assert.deepEqual(new Set(gate.allowedHostRoots("read")), new Set(runtime.mountTable.entries.map((entry) => entry.hostPath)));
});
