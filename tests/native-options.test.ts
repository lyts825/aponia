import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { PosixLoomService } from "../src/core/service.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";

test("native ripgrep searches path-like patterns after separate option values", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  if ((await service.explain({ kind: "argv", sessionId, argv: ["rg", "--version"] })).backend !== "native") {
    context.skip("Native ripgrep is unavailable"); return;
  }
  await writeFile(join(root, "input.txt"), "literal /workspace marker\n");
  for (const options of [[], ["--color", "never"], ["--color=never"], ["--engine", "auto", "--color", "never"]]) {
    const completion = await service.execute({ kind: "argv", sessionId, argv: ["rg", ...options, "/workspace", "/workspace/input.txt"] });
    assert.equal(completion.backend, "native");
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
    assert.equal(completion.stdout.toString().trim(), "literal /workspace marker");
  }
});

test("native ripgrep accepts late patterns, clustered flags and a dash pattern", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  if ((await service.explain({ kind: "argv", sessionId, argv: ["rg", "--version"] })).backend !== "native") {
    context.skip("Native ripgrep is unavailable"); return;
  }
  await writeFile(join(root, "input.txt"), "literal /marker - value\n");
  await writeFile(join(root, "patterns.txt"), "/marker\n");
  for (const args of [
    ["/workspace/input.txt", "-e", "/marker"],
    ["/workspace/input.txt", "--regexp=/marker"],
    ["-ie/marker", "/workspace/input.txt"],
    ["-ie", "/marker", "/workspace/input.txt"],
    ["-if/workspace/patterns.txt", "/workspace/input.txt"],
    ["-if", "/workspace/patterns.txt", "/workspace/input.txt"],
    ["-", "/workspace/input.txt"],
  ]) {
    const completion = await service.execute({ kind: "argv", sessionId, argv: ["rg", ...args] });
    assert.equal(completion.backend, "native");
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, `${JSON.stringify(args)}: ${completion.stderr}`);
    assert.equal(completion.stdout.toString().trim(), "literal /marker - value");
  }
  const files = await service.execute({ kind: "argv", sessionId, argv: ["rg", "/workspace/input.txt", "--files"] });
  assert.deepEqual(files.command, { kind: "exited", exitCode: 0 }, files.stderr.toString());
  assert.equal(files.stdout.toString().trim(), join(root, "input.txt"));
});

test("text native commands preserve Unicode whitespace and escaped trailing spaces", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  await writeFile(join(root, "args.cjs"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
  for (const [suffix, expected] of [
    ["left\u00a0right\u00a0", ["left\u00a0right\u00a0"]],
    ["left\u3000right", ["left\u3000right"]],
    ["trailing\\ ", ["trailing "]],
    ["\\\n value", ["value"]],
  ] as const) {
    const completion = await service.execute({ sessionId, raw: `node /workspace/args.cjs ${suffix}` });
    assert.equal(completion.backend, "native");
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
    assert.deepEqual(JSON.parse(completion.stdout.toString()), expected);
  }
});

test("native git clones and adds worktrees with explicit option separators", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  for (const argv of [
    ["git", "init", "/workspace/source"],
    ["git", "-C", "/workspace/source", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture"],
    ["git", "clone", "--", "/workspace/source", "/workspace/clone-separated"],
    ["git", "-c", "core.autocrlf=false", "clone", "/workspace/source", "/workspace/clone-configured"],
    ["git", "-C", "/workspace/source", "worktree", "add", "--", "/workspace/worktree"],
  ]) {
    const completion = await service.execute({ kind: "argv", sessionId, argv });
    assert.equal(completion.backend, "native");
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, `${JSON.stringify(argv)}: ${completion.stderr}`);
  }
  for (const directory of ["clone-separated", "clone-configured", "worktree"]) {
    assert.ok(await stat(join(root, directory, ".git")));
  }
});

test("native node executes virtual scripts after separate condition values", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  await writeFile(join(root, "app.cjs"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
  for (const options of [[], ["--conditions", "development"], ["--conditions=development"], ["-C", "development", "--unhandled-rejections", "strict"]]) {
    const completion = await service.execute({ kind: "argv", sessionId, argv: ["node", ...options, "/workspace/app.cjs", "/workspace/argument"] });
    assert.equal(completion.backend, "native");
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
    assert.deepEqual(JSON.parse(completion.stdout.toString()), ["/workspace/argument"]);
  }
});

test("native node preserves virtual env-file support for inline commands", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  await writeFile(join(root, "options.env"), "POSIXLOOM_OPTION_FIXTURE=loaded\n");
  const completion = await service.execute({ kind: "argv", sessionId, argv: ["node", "--conditions", "development", "--env-file", "/workspace/options.env", "-p", "process.env.POSIXLOOM_OPTION_FIXTURE"] });
  assert.equal(completion.backend, "native");
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  assert.equal(completion.stdout.toString().trim(), "loaded");
});

test("native node reads env files without losing the following virtual entrypoint", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  await writeFile(join(root, "options.env"), "POSIXLOOM_OPTION_FIXTURE=loaded\n");
  await writeFile(join(root, "app.cjs"), "console.log(JSON.stringify([process.env.POSIXLOOM_OPTION_FIXTURE, ...process.argv.slice(2)]));\n");
  for (const options of [
    ["--env-file", "/workspace/options.env"], ["--env-file=/workspace/options.env"],
    ["--env-file-if-exists", "/workspace/options.env"], ["--env-file-if-exists=/workspace/options.env"],
    ["--env-file-if-exists", "/workspace/missing.env", "--env-file", "/workspace/options.env"],
  ]) {
    const completion = await service.execute({ kind: "argv", sessionId, argv: ["node", ...options, "/workspace/app.cjs", "/workspace/argument"] });
    assert.equal(completion.backend, "native");
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
    assert.deepEqual(JSON.parse(completion.stdout.toString()), ["loaded", "/workspace/argument"]);
  }
});

test("native node translates path options that follow inline code", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  await writeFile(join(root, "options.env"), "POSIXLOOM_OPTION_FIXTURE=loaded\n");
  await writeFile(join(root, "preload.cjs"), "globalThis.POSIXLOOM_PRELOADED = 'loaded';\n");
  for (const argv of [
    ["node", "-p", "process.env.POSIXLOOM_OPTION_FIXTURE", "--env-file", "/workspace/options.env"],
    ["node", "-p", "process.env.POSIXLOOM_OPTION_FIXTURE", "--env-file=/workspace/options.env"],
    ["node", "-p", "globalThis.POSIXLOOM_PRELOADED", "--require", "/workspace/preload.cjs"],
    ["node", "-p", "globalThis.POSIXLOOM_PRELOADED", "--no-warnings", "--require", "/workspace/preload.cjs"],
  ]) {
    const completion = await service.execute({ kind: "argv", sessionId, argv });
    assert.equal(completion.backend, "native");
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
    assert.equal(completion.stdout.toString().trim(), "loaded");
  }
});

test("native git finds tracked option-like filenames after the separator", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  for (const name of ["--git-dir=", "-C"]) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, "workspace"), "tracked\n");
  }
  for (const argv of [["git", "init"], ["git", "add", "--", "./--git-dir=", "./-C"]]) {
    const completion = await service.execute({ kind: "argv", sessionId, argv });
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  }
  for (const path of ["--git-dir=/workspace", "-C/workspace"]) {
    const completion = await service.execute({ kind: "argv", sessionId, argv: ["git", "ls-files", "--", path] });
    assert.equal(completion.backend, "native");
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
    assert.equal(completion.stdout.toString().trim(), path);
  }
});
