import assert from "node:assert/strict";
import test from "node:test";
import { isRuntimeRelease } from "../src/core/update/feed.js";
import { readStandardInput } from "../src/cli/stdin.js";

const release = {
  runtimeId: "runtime-1",
  runtimeSemver: "1.2.3",
  platform: "win32-x64",
  archiveUrl: "runtime.zip",
  archiveSha256: "a".repeat(64),
};

test("Runtime release validation enforces SemVer numeric and prerelease rules", () => {
  for (const runtimeSemver of ["01.2.3", "1.02.3", "1.2.03", "1.2.3-01", "1.2.3-foo..bar", "1.2.3-"]) {
    assert.equal(isRuntimeRelease({ ...release, runtimeSemver }), false, runtimeSemver);
  }
  for (const runtimeSemver of ["0.0.0", "1.2.3", "1.2.3-0", "1.2.3-alpha.1", "1.2.3-alpha-1"]) {
    assert.equal(isRuntimeRelease({ ...release, runtimeSemver }), true, runtimeSemver);
  }
});

test("shell stdin rejects malformed UTF-8 instead of replacing bytes", async () => {
  async function* malformed(): AsyncIterable<Buffer> {
    yield Buffer.from([0x65, 0xff]);
  }
  await assert.rejects(readStandardInput(malformed()), /not valid UTF-8/);

  async function* valid(): AsyncIterable<Buffer> {
    yield Buffer.from([0xef]);
    yield Buffer.from([0xbb, 0xbf, 0xe4, 0xb8]);
    yield Buffer.from([0xad]);
  }
  assert.equal(await readStandardInput(valid()), "中");
});
