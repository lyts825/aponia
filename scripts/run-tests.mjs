/** Fast module tests and bounded integration-file scheduling for the shared MSYS installation. */
import { readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
const mode = process.argv[2];
if (!["all", "unit", "integration"].includes(mode)) throw new Error("Use: node scripts/run-tests.mjs all|unit|integration");
const unit = new Set(["admission", "classifier", "env-session", "executable", "execution-request", "gui-output", "idempotency", "path", "plugin-kernel", "process-properties", "redaction", "replay-window", "trace", "trace-recorder"]);
const files = (await readdir("dist/tests")).filter((name) => name.endsWith(".test.js"))
  .filter((name) => mode === "all" || unit.has(name.slice(0, -".test.js".length)) === (mode === "unit")).sort().map((name) => resolve("dist/tests", name));
if (!files.length) throw new Error("No compiled test files; run npm run build first");
// Default Node concurrency scales with host CPUs, but Windows Shell fixtures
// share one MSYS mount namespace. Bound competing files; the explicit runtime
// concurrency, cancellation and namespace tests still run their concurrent work.
const concurrency = process.platform === "win32" && mode !== "unit" ? ["--test-concurrency=4"] : [];
const result = spawnSync(process.execPath, ["--test", ...concurrency, ...files], { stdio: "inherit", windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
