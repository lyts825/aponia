import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { PolicyGate } from "../src/core/policy.js";
import { NativeRegistry } from "../src/core/registry.js";
import { RuntimeManager } from "../src/core/runtime.js";

test("git init translates its explicit virtual destination as a create path", async () => {
  const runtime = await RuntimeManager.create(process.cwd());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const resolved = runtime.registry.resolve("git", ["git", "init", "/workspace/仓 库"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(resolved);
  assert.equal(resolved.adapter.argv[2], join(runtime.config.workspace, "仓 库"));
  assert.equal(resolved.adapter.decisions[0]?.intent, "create");
});

test("git init distinguishes template reads and separate directory creates", async () => {
  const runtime = await RuntimeManager.create(process.cwd());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const resolved = runtime.registry.resolve("git", ["git", "init", "--template", "/workspace/template", "--separate-git-dir", "/workspace/metadata", "/workspace/repository"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(resolved);
  assert.equal(resolved.adapter.argv[3], join(runtime.config.workspace, "template"));
  assert.equal(resolved.adapter.argv[5], join(runtime.config.workspace, "metadata"));
  assert.equal(resolved.adapter.argv[6], join(runtime.config.workspace, "repository"));
  assert.deepEqual(resolved.adapter.decisions.map((decision) => decision.intent), ["read", "create", "create"]);
});

test("git resolves a subcommand after global options", async () => {
  const runtime = await RuntimeManager.create(process.cwd());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const resolved = runtime.registry.resolve("git", ["git", "-C", "/workspace", "init", "/tmp/repository"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(resolved);
  assert.equal(resolved.adapter.argv[2], runtime.config.workspace);
  assert.equal(resolved.adapter.argv[4], join(runtime.config.dataRoot, "tmp", "repository"));
  assert.deepEqual(resolved.adapter.decisions.map((decision) => decision.intent), ["read", "create"]);
});

test("git translates a combined global -C option", async () => {
  const runtime = await RuntimeManager.create(process.cwd());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const resolved = runtime.registry.resolve("git", ["git", "-C/workspace", "status"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(resolved);
  assert.equal(resolved.adapter.argv[1], `-C${runtime.config.workspace}`);
});

test("git translates positional repository and path arguments", async () => {
  const runtime = await RuntimeManager.create(process.cwd());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const resolved = runtime.registry.resolve("git", ["git", "clone", "/workspace/source", "/workspace/destination"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(resolved);
  assert.deepEqual(resolved.adapter.argv, ["git", "clone", join(runtime.config.workspace, "source"), join(runtime.config.workspace, "destination")]);
  assert.deepEqual(resolved.adapter.decisions.map((decision) => decision.argumentIndex), [2, 3]);
});

test("git leaves magic pathspecs untouched after the separator", async () => {
  const runtime = await RuntimeManager.create(process.cwd());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const resolved = runtime.registry.resolve("git", ["git", "status", "--", ":(exclude)/workspace/generated", "/workspace/source"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(resolved);
  assert.equal(resolved.adapter.argv[3], ":(exclude)/workspace/generated");
  assert.equal(resolved.adapter.argv[4], join(runtime.config.workspace, "source"));
  assert.deepEqual(resolved.adapter.decisions.map((decision) => decision.argumentIndex), [4]);
});

test("ripgrep distinguishes patterns and option values from path positions", async () => {
  const runtime = await RuntimeManager.create(process.cwd());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  // This tests argument adaptation without launching ripgrep. Use an available
  // executable explicitly so resolution does not depend on the machine's PATH.
  const registry = new NativeRegistry(runtime.registry.list().map((descriptor) => (
    descriptor.name === "rg" ? { ...descriptor, executable: process.execPath } : descriptor
  )));
  const resolved = registry.resolve("rg", ["rg", "/a/", "--glob", "/generated/", "/workspace"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(resolved);
  assert.equal(resolved.executable, process.execPath);
  assert.equal(resolved.adapter.argv[1], "/a/");
  assert.equal(resolved.adapter.argv[3], "/generated/");
  assert.equal(resolved.adapter.argv[4], runtime.config.workspace);
  assert.deepEqual(resolved.adapter.decisions.map((decision) => decision.argumentIndex), [4]);

  const files = registry.resolve("rg", ["rg", "--files", "/workspace"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(files);
  assert.equal(files.adapter.argv[2], runtime.config.workspace);
});

test("node translates an entrypoint after options without rewriting script arguments", async () => {
  const runtime = await RuntimeManager.create(process.cwd());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const resolved = runtime.registry.resolve(
    "node",
    ["node", "--preserve-symlinks", "--require", "/workspace/preload.cjs", "/workspace/app.js", "/workspace/script-argument"],
    runtime.snapshot,
    runtime.mountTable,
    gate,
  );
  assert.ok(resolved);
  assert.equal(resolved.adapter.argv[3], join(runtime.config.workspace, "preload.cjs"));
  assert.equal(resolved.adapter.argv[4], join(runtime.config.workspace, "app.js"));
  assert.equal(resolved.adapter.argv[5], "/workspace/script-argument");
  assert.deepEqual(resolved.adapter.decisions.map((decision) => decision.argumentIndex), [3, 4]);

  const stdin = runtime.registry.resolve("node", ["node", "-", "/workspace/stdin-argument"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(stdin);
  assert.equal(stdin.adapter.argv[2], "/workspace/stdin-argument");
  assert.deepEqual(stdin.adapter.decisions, []);
});

test("ripgrep consumes separate option values before locating a path-like pattern", async (context) => {
  const runtime = await RuntimeManager.create(process.cwd());
  context.after(() => runtime.close());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const registry = new NativeRegistry(runtime.registry.list().map((descriptor) => (
    descriptor.name === "rg" ? { ...descriptor, executable: process.execPath } : descriptor
  )));
  for (const options of [
    ["--color", "never"], ["--colors", "match:fg:red"], ["--engine", "auto"], ["-d", "3"],
    ["--iglob", "/workspace/*.txt"], ["--context-separator", "/workspace/separator"],
    ["--color=never"], ["--color", "never", "--"],
  ]) {
    const argv = ["rg", ...options, "/workspace", "/workspace/input.txt"];
    const resolved = registry.resolve("rg", argv, runtime.snapshot, runtime.mountTable, gate);
    assert.ok(resolved);
    assert.deepEqual(resolved.adapter.argv, [...argv.slice(0, -1), join(runtime.config.workspace, "input.txt")]);
    assert.deepEqual(resolved.adapter.decisions.map((decision) => decision.argumentIndex), [argv.length - 1]);
  }
});

test("node consumes required option values and preserves arguments after the entrypoint", async (context) => {
  const runtime = await RuntimeManager.create(process.cwd());
  context.after(() => runtime.close());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  for (const options of [
    ["--conditions", "development"], ["-C", "development"], ["--title", "/workspace/title"],
    ["--unhandled-rejections", "strict"], ["--max-old-space-size", "128"], ["--conditions=development"],
    ["--inspect"], ["--conditions", "development", "--"],
  ]) {
    const argv = ["node", ...options, "/workspace/app.cjs", "/workspace/argument", "--conditions", "/workspace/script-condition"];
    const resolved = runtime.registry.resolve("node", argv, runtime.snapshot, runtime.mountTable, gate);
    assert.ok(resolved);
    const expected = [...argv];
    expected[options.length + 1] = join(runtime.config.workspace, "app.cjs");
    assert.deepEqual(resolved.adapter.argv, expected);
    assert.deepEqual(resolved.adapter.decisions.map((decision) => decision.argumentIndex), [options.length + 1]);
  }
  for (const options of [["--eval", "console.log('ok')"], ["--run", "build"], ["--run=build"]]) {
    const argv = ["node", ...options, "/workspace/argument"];
    const resolved = runtime.registry.resolve("node", argv, runtime.snapshot, runtime.mountTable, gate);
    assert.ok(resolved);
    assert.deepEqual(resolved.adapter.argv, argv);
    assert.deepEqual(resolved.adapter.decisions, []);
  }
});

test("node distinguishes env-file reads from the executable script", async (context) => {
  const runtime = await RuntimeManager.create(process.cwd());
  context.after(() => runtime.close());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const resolved = runtime.registry.resolve("node", ["node", "--env-file", "/workspace/options.env", "--env-file-if-exists=/workspace/override.env", "/workspace/app.cjs", "--env-file=/workspace/argument"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(resolved);
  assert.deepEqual(resolved.adapter.argv, ["node", "--env-file", join(runtime.config.workspace, "options.env"), `--env-file-if-exists=${join(runtime.config.workspace, "override.env")}`, join(runtime.config.workspace, "app.cjs"), "--env-file=/workspace/argument"]);
  assert.deepEqual(resolved.adapter.decisions.map(({ argumentIndex, intent }) => [argumentIndex, intent]), [[2, "read"], [3, "read"], [4, "execute"]]);
});

test("git treats option-like pathspecs after the separator as literal data", async (context) => {
  const runtime = await RuntimeManager.create(process.cwd());
  context.after(() => runtime.close());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const paths = ["--git-dir=/workspace", "--work-tree=/workspace", "--template=/workspace", "--separate-git-dir=/workspace", "-C/workspace", "-C", "/workspace/source"];
  const resolved = runtime.registry.resolve("git", ["git", "ls-files", "--", ...paths], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(resolved);
  assert.deepEqual(resolved.adapter.argv, ["git", "ls-files", "--", ...paths.slice(0, -1), join(runtime.config.workspace, "source")]);
  assert.deepEqual(resolved.adapter.decisions.map(({ argumentIndex, kind, intent }) => [argumentIndex, kind, intent]), [[9, "pathspec", "read"]]);

  const init = runtime.registry.resolve("git", ["git", "init", "--", "/workspace/new-repository"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(init);
  assert.equal(init.adapter.argv[3], join(runtime.config.workspace, "new-repository"));
  assert.equal(init.adapter.decisions[0].intent, "create");
});

test("native path adapters do not pass unmounted or UNC paths through", async (context) => {
  const runtime = await RuntimeManager.create(process.cwd());
  context.after(() => runtime.close());
  const registry = new NativeRegistry(runtime.registry.list().map((descriptor) => (
    descriptor.name === "rg" || descriptor.name === "git" ? { ...descriptor, executable: process.execPath } : descriptor
  )));
  const trusted = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);

  assert.throws(
    () => registry.resolve("rg", ["rg", "needle", "/unmounted-root"], runtime.snapshot, runtime.mountTable, trusted),
    (error: any) => error?.code === "PATH_UNMOUNTED",
  );
  const unc = registry.resolve("rg", ["rg", "needle", "//server/share"], runtime.snapshot, runtime.mountTable, trusted);
  assert.ok(unc);
  assert.equal(unc.adapter.argv[2], "\\\\server\\share");

  const guarded = new PolicyGate("workspace-guard", runtime.config.runtime.policy.profiles["workspace-guard"], runtime.mountTable, runtime.snapshot);
  assert.throws(
    () => registry.resolve("rg", ["rg", "needle", "//server/share"], runtime.snapshot, runtime.mountTable, guarded),
    (error: any) => error?.code === "POLICY_PATH_DENIED",
  );
});

test("git grep preserves slash-prefixed patterns", async (context) => {
  const runtime = await RuntimeManager.create(process.cwd());
  context.after(() => runtime.close());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const registry = new NativeRegistry(runtime.registry.list().map((descriptor) => (
    descriptor.name === "git" ? { ...descriptor, executable: process.execPath } : descriptor
  )));
  const resolved = registry.resolve("git", ["git", "grep", "/foo"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(resolved);
  assert.deepEqual(resolved.adapter.argv, ["git", "grep", "/foo"]);
  assert.deepEqual(resolved.adapter.decisions, []);
});

test("git write commands use write/create policy intents", async (context) => {
  const runtime = await RuntimeManager.create(process.cwd());
  context.after(() => runtime.close());
  const gate = new PolicyGate("trusted", runtime.config.runtime.policy.profiles.trusted, runtime.mountTable, runtime.snapshot);
  const registry = new NativeRegistry(runtime.registry.list().map((descriptor) => (
    descriptor.name === "git" ? { ...descriptor, executable: process.execPath } : descriptor
  )));
  const clone = registry.resolve("git", ["git", "clone", "/workspace/source", "/workspace/destination"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(clone);
  assert.deepEqual(clone.adapter.decisions.map(({ intent }) => intent), ["read", "create"]);
  const cloneWithOptions = registry.resolve("git", ["git", "clone", "--local", "--reference", "/workspace/cache", "/workspace/source", "/workspace/destination"], runtime.snapshot, runtime.mountTable, gate);
  assert.ok(cloneWithOptions);
  assert.deepEqual(cloneWithOptions.adapter.decisions.map(({ intent }) => intent), ["read", "read", "create"]);
  for (const command of ["mv", "rm", "clean"] as const) {
    const resolved = registry.resolve("git", ["git", command, "/workspace/path"], runtime.snapshot, runtime.mountTable, gate);
    assert.ok(resolved);
    assert.equal(resolved.adapter.decisions[0]?.intent, "write");
  }

  const guarded = new PolicyGate("workspace-guard", runtime.config.runtime.policy.profiles["workspace-guard"], runtime.mountTable, runtime.snapshot);
  for (const command of ["clone", "mv", "rm", "clean"] as const) {
    const argv = command === "clone"
      ? ["git", command, "/workspace/source", "/posixloom/runtime/evil"]
      : ["git", command, "/posixloom/runtime/evil"];
    assert.throws(
      () => registry.resolve("git", argv, runtime.snapshot, runtime.mountTable, guarded),
      (error: any) => error?.code === "POLICY_RUNTIME_READ_ONLY" || error?.code === "POLICY_PATH_DENIED",
    );
  }
  assert.throws(
    () => registry.resolve("git", ["git", "worktree", "add", "/posixloom/runtime/evil"], runtime.snapshot, runtime.mountTable, guarded),
    (error: any) => error?.code === "POLICY_RUNTIME_READ_ONLY" || error?.code === "POLICY_PATH_DENIED",
  );
});
