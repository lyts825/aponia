import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const cli = join(process.cwd(), "dist", "src", "cli", "main.js");

test("REPL returns the exit status of its last nonempty line, including timeouts", async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "posixloom-cli-repl-"));
  context.after(() => rm(dataRoot, { recursive: true, force: true }));
  await mkdir(join(dataRoot, "config"));
  await writeFile(join(dataRoot, "config", "config.json"), JSON.stringify({ updates: { enabled: false }, process: { defaultTimeoutMs: 1000 } }));
  const failed = 'node -e "process.exit(7)"\n';
  const succeeded = "node --version\n";
  const timeout = 'node -e "setInterval(function(){},10000)"\n';
  for (const [input, expected] of [[timeout, 124], [failed + succeeded, 0], [succeeded + failed + "\n  \n", 7], [timeout + succeeded, 0]] as const) {
    const result = spawnSync(process.execPath, [cli, "repl"], {
      cwd: process.cwd(), input, encoding: "utf8", timeout: 10000, windowsHide: true,
      env: { ...process.env, POSIXLOOM_DATA_ROOT: dataRoot, POSIXLOOM_UPDATE_FEED_URL: "" },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, expected, `Unexpected status for ${JSON.stringify(input)}: ${result.stderr}`);
    if (input.includes(succeeded)) assert.match(result.stdout, /v\d+\.\d+\.\d+/);
  }
});
