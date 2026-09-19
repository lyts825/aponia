import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "node:util";
import { RuntimeManager } from "../src/core/runtime.js";
import { PosixLoomService, quotePosix } from "../src/core/service.js";
import { buildNativeEnv } from "../src/core/env.js";
import { InteractiveProcessController } from "../src/core/process.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";

test("native execution respects one-command removals of inherited environment variables", async (context) => {
  const key = "POSIXLOOM_NATIVE_ENV_TEST", previous = process.env[key];
  context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = "host-value";
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const argv = ["node", "-p", `process.env.${key} ?? 'missing'`];

  const removed = await service.execute({ kind: "argv", argv, sessionId, envDelta: { [key]: null } });
  assert.deepEqual(removed.command, { kind: "exited", exitCode: 0 }, removed.stderr.toString());
  assert.equal(removed.stdout.toString().trim(), "missing");
  const inherited = await service.execute({ kind: "argv", argv, sessionId });
  assert.deepEqual(inherited.command, { kind: "exited", exitCode: 0 }, inherited.stderr.toString());
  assert.equal(inherited.stdout.toString().trim(), "host-value");
});

test("Shell unset remains absent in the next native execution", async (context) => {
  const key = "POSIXLOOM_SHELL_UNSET_TEST", previous = process.env[key];
  context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = "host-value";
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();

  const unset = await service.execute({ raw: `unset ${key}`, sessionId });
  assert.deepEqual(unset.command, { kind: "exited", exitCode: 0 }, unset.stderr.toString());
  assert.equal(unset.state.kind, "committed", inspect(unset.state));
  assert.equal(Object.hasOwn(service.sessionSnapshot(sessionId).exportedEnv, key), false);
  const native = await service.execute({ kind: "argv", argv: ["node", "-p", `process.env.${key} ?? 'missing'`], sessionId });
  assert.deepEqual(native.command, { kind: "exited", exitCode: 0 }, native.stderr.toString());
  assert.equal(native.stdout.toString().trim(), "missing");
  assert.equal(process.env[key], "host-value");
});

test("batch Shell stdin readers see EOF without consuming the state-report wrapper", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime);
  for (const statePolicy of ["cwd-env", "isolated"] as const) {
    const sessionId = service.createSession();
    const cat = await service.execute({ kind: "argv", argv: ["cat"], sessionId, statePolicy });
    assert.deepEqual(cat.command, { kind: "exited", exitCode: 0 }, cat.stderr.toString());
    assert.equal(cat.stdout.toString(), "");
    assert.equal(cat.state.kind, statePolicy === "cwd-env" ? "committed" : "not-applicable", inspect(cat.state));
    const read = await service.execute({ sessionId, statePolicy, raw: "export POSIXLOOM_BEFORE_READ=yes; read -r VALUE" });
    assert.deepEqual(read.command, { kind: "exited", exitCode: 1 }, read.stderr.toString());
    assert.equal(read.stdout.toString(), "");
    assert.equal(read.state.kind, statePolicy === "cwd-env" ? "committed" : "not-applicable", inspect(read.state));
    assert.equal(service.sessionSnapshot(sessionId).exportedEnv.POSIXLOOM_BEFORE_READ, statePolicy === "cwd-env" ? "yes" : undefined);
  }
});

test("batch Shell preserves heredoc, pipeline and explicit file input", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const completion = await service.execute({ sessionId, raw: [
    "cat <<'POSIXLOOM_INPUT'",
    "literal $HOME 'quotes'",
    "POSIXLOOM_INPUT",
    "printf 'pipeline\\n' | cat",
    "printf 'redirect\\n' >/tmp/stdin-fixture",
    "read -r VALUE </tmp/stdin-fixture",
    "printf 'read:%s\\n' \"$VALUE\"",
    "export POSIXLOOM_INPUT_RESULT=\"$VALUE\"",
  ].join("\n") });
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  assert.equal(completion.stdout.toString(), "literal $HOME 'quotes'\npipeline\nread:redirect\n");
  assert.equal(completion.state.kind, "committed", inspect(completion.state));
  assert.equal(service.sessionSnapshot(sessionId).exportedEnv.POSIXLOOM_INPUT_RESULT, "redirect");
});

test("batch Shell scripts exceeding the Windows command-line limit still finish and commit", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const raw = `#${"x".repeat(40000)}\ncat; printf 'long-command\\n'; export POSIXLOOM_LONG_COMMAND=yes`;
  const completion = await service.execute({ sessionId, raw });
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  assert.equal(completion.stdout.toString(), "long-command\n");
  assert.equal(completion.state.kind, "committed", inspect(completion.state));
  assert.equal(service.sessionSnapshot(sessionId).exportedEnv.POSIXLOOM_LONG_COMMAND, "yes");
});

test("terminal Shell materializes long scripts, retains stdin and cleans up bootstrap files", { skip: process.platform !== "win32" }, async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const interactive = new InteractiveProcessController();
  const pending = service.execute({ sessionId, interactive, terminal: { columns: 100, rows: 24 },
    envDelta: { POSIXLOOM_LONG_VALUE: "v".repeat(8000) },
    raw: `#${"x".repeat(40000)}\nread -r VALUE; printf 'long-terminal:%s\\n' "$VALUE"; export POSIXLOOM_LONG_COMMAND=yes`,
  });
  const [completion] = await Promise.all([pending, interactive.write("input preserved\r")]);
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stdout.toString());
  assert.match(completion.stdout.toString(), /long-terminal:input preserved/);
  assert.equal(completion.state.kind, "committed", inspect(completion.state));
  assert.equal(service.sessionSnapshot(sessionId).exportedEnv.POSIXLOOM_LONG_COMMAND, "yes");
  assert.deepEqual((await readdir(join(runtime.config.dataRoot, "tmp"))).filter((name) => name.startsWith("posixloom-")), []);
});

test("terminal Shell removes temporary scripts after early exit and cancellation", { skip: process.platform !== "win32" }, async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const exited = await service.execute({ sessionId, raw: "exit 9", terminal: { columns: 80, rows: 24 }, interactive: new InteractiveProcessController() });
  assert.deepEqual(exited.command, { kind: "exited", exitCode: 9 });
  assert.deepEqual((await readdir(join(runtime.config.dataRoot, "tmp"))).filter((name) => name.startsWith("posixloom-")), []);
  const controller = new AbortController();
  let output = "";
  const cancelled = await service.execute({ sessionId, raw: "printf 'cleanup-ready'; read -r WAIT", signal: controller.signal,
    terminal: { columns: 80, rows: 24 }, interactive: new InteractiveProcessController(),
  }, { onOutput(event) {
    output += event.data.toString();
    if (output.includes("cleanup-ready")) controller.abort();
  } });
  assert.equal(cancelled.command.kind, "cancelled");
  assert.deepEqual((await readdir(join(runtime.config.dataRoot, "tmp"))).filter((name) => name.startsWith("posixloom-")), []);
});

test("Shell reports use runtime tools while preserving the user's command functions", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const completion = await service.execute({ sessionId, raw: [
    "pwd() { builtin printf '/tmp\\n'; }; printf() { builtin printf 'user:%s\\n' \"$*\"; }",
    "env() { return 99; }; tr() { return 99; }; base64() { return 99; }; wc() { return 99; }",
    "source() { return 99; }; local() { return 99; }; read() { return 99; }; mapfile() { return 99; }; wait() { return 99; }; set() { return 99; }; exit() { return 99; }",
    "builtin pwd -P; printf visible; export POSIXLOOM_REPORT_VALUE=kept",
  ].join("\n") });
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  assert.equal(completion.stdout.toString(), "/workspace\nuser:visible\n");
  assert.equal(completion.stderr.toString(), "");
  assert.equal(completion.state.kind, "committed", inspect(completion.state));
  assert.equal(service.sessionSnapshot(sessionId).cwd, "/workspace");
  const next = await service.execute({ sessionId, raw: "builtin pwd -P; printf '%s\\n' \"$POSIXLOOM_REPORT_VALUE\"" });
  assert.deepEqual(next.command, { kind: "exited", exitCode: 0 }, next.stderr.toString());
  assert.equal(next.stdout.toString(), "/workspace\nkept\n");
});

test("Shell xtrace preserves user traces without exposing collected environment values", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const secret = "private-state-report-sentinel-4c29";
  service.sessions.commit(sessionId, { baseStateVersion: 0n, setEnv: { POSIXLOOM_PRIVATE_VALUE: secret }, removeEnv: [] }, "cwd-env");
  const streamed: Buffer[] = [];
  const completion = await service.execute({ sessionId, raw: "set -x; true" }, { onOutput(event) { streamed.push(event.data); } });
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  assert.equal(completion.state.kind, "committed", inspect(completion.state));
  assert.match(completion.stderr.toString(), /\+ true/);
  assert.equal(completion.stdout.includes(Buffer.from(secret)), false);
  assert.equal(completion.stderr.includes(Buffer.from(secret)), false);
  assert.equal(Buffer.concat(streamed).includes(Buffer.from(secret)), false);
  assert.equal(service.sessionSnapshot(sessionId).exportedEnv.POSIXLOOM_PRIVATE_VALUE, secret);
});

for (const shellopts of ["xtrace", "verbose", "verbose:xtrace"]) {
  test(`inherited Shell ${shellopts} respects trace suppression around command secrets`, async (context) => {
    const { runtime } = await runtimeFixture(context);
    if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
    const service = new PosixLoomService(runtime), secret = "private-command-sentinel-5812";
    for (const terminal of process.platform === "win32" ? [false, true] : [false]) {
      const sessionId = service.createSession();
      const streamed: Buffer[] = [];
      const completion = await service.execute({ sessionId, envDelta: { SHELLOPTS: shellopts },
        interactive: terminal ? new InteractiveProcessController() : undefined,
        terminal: terminal ? { columns: 160, rows: 24 } : undefined, timeoutMs: 10000,
        raw: [
          "# POSIXLOOM_COMMAND_VERBOSE_MARKER",
          "builtin printf '%s\\n' command-trace-marker",
          "builtin set +x +v",
          `export POSIXLOOM_COMMAND_SECRET=${quotePosix(secret)}`,
          "builtin printf '%s\\n' public-output",
        ].join("\n"),
      }, { onOutput(event) { streamed.push(event.data); } });
      const output = Buffer.concat([completion.stdout, completion.stderr]);
      assert.equal(output.includes(Buffer.from(secret)), false, `${terminal ? "terminal" : "batch"} command secrets must stay out of captured output`);
      assert.equal(Buffer.concat(streamed).includes(Buffer.from(secret)), false, "Command secrets must stay out of streamed output");
      assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, output.toString());
      assert.equal(completion.state.kind, "committed", inspect(completion.state));
      assert.match(output.toString(), /public-output/);
      if (shellopts.includes("xtrace")) assert.match(output.toString(), /\+ builtin printf .*command-trace-marker/);
      if (shellopts.includes("verbose")) assert.match(output.toString(), /# POSIXLOOM_COMMAND_VERBOSE_MARKER/);
      if (!terminal) assert.equal(completion.stdout.toString(), "command-trace-marker\npublic-output\n");
      assert.equal(service.sessionSnapshot(sessionId).exportedEnv.POSIXLOOM_COMMAND_SECRET, secret);
    }
  });
}

test("Shell preserves options that change parsing of later commands", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const completion = await service.execute({ sessionId, raw: [
    "shopt -s expand_aliases",
    "alias posixloom_alias=\"printf '%s ' alias-ok\"",
    "posixloom_alias",
    "shopt -s extglob",
    "case foo in @(foo|bar)) printf 'extglob-ok\n';; esac",
  ].join("\n") });
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  assert.equal(completion.stdout.toString(), "alias-ok extglob-ok\n");
  assert.equal(completion.state.kind, "committed", inspect(completion.state));
});

for (const options of ["-x", "-v", "-aeuxv"]) {
  test(`inherited Shell trace options ${options} hide bootstrap values and retain user tracing`, async (context) => {
    const { runtime } = await runtimeFixture(context);
    if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
    const service = new PosixLoomService(runtime), sessionId = service.createSession();
    const secret = "private-bootstrap-sentinel-c1b7";
    service.sessions.commit(sessionId, { baseStateVersion: 0n, setEnv: { POSIXLOOM_PRIVATE_VALUE: secret }, removeEnv: [] }, "cwd-env");
    const setup = await service.execute({ sessionId, raw: `shopt -s lastpipe; set ${options}; export SHELLOPTS BASHOPTS; true` });
    assert.deepEqual(setup.command, { kind: "exited", exitCode: 0 });
    assert.equal(setup.state.kind, "committed", inspect(setup.state));
    const expected = service.sessionSnapshot(sessionId).exportedEnv;
    const streamed: Buffer[] = [];
    const completion = await service.execute({ sessionId, raw: [
      "# POSIXLOOM_VERBOSE_BODY_MARKER",
      "builtin printf '%s\\n' user-trace-marker",
      "builtin printf '%s\\n%s\\n' \"$SHELLOPTS\" \"$BASHOPTS\"",
    ].join("\n") }, { onOutput(event) { streamed.push(event.data); } });
    assert.equal(completion.stdout.includes(Buffer.from(secret)), false, "bootstrap values must stay out of stdout");
    assert.equal(completion.stderr.includes(Buffer.from(secret)), false, "bootstrap values must stay out of stderr");
    assert.equal(Buffer.concat(streamed).includes(Buffer.from(secret)), false, "bootstrap values must stay out of streamed output");
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, Buffer.concat([completion.stdout, completion.stderr]).toString());
    assert.equal(completion.state.kind, "committed", inspect(completion.state));
    assert.equal(completion.stdout.toString(), `user-trace-marker\n${expected.SHELLOPTS}\n${expected.BASHOPTS}\n`);
    if (options.includes("x")) assert.match(completion.stderr.toString(), /\+ builtin printf .*user-trace-marker/);
    if (options.includes("v")) assert.match(completion.stderr.toString(), /# POSIXLOOM_VERBOSE_BODY_MARKER/);
    assert.doesNotMatch(completion.stderr.toString(), /readonly variable/);
    const actual = service.sessionSnapshot(sessionId).exportedEnv;
    assert.equal(actual.POSIXLOOM_PRIVATE_VALUE, secret);
    assert.equal(actual.SHELLOPTS, expected.SHELLOPTS);
    assert.equal(actual.BASHOPTS, expected.BASHOPTS);
    assert.deepEqual(Object.keys(actual).filter((key) => key.startsWith("__POSIXLOOM_")), []);
  });
}

test("inherited Shell trace options from envDelta protect batch and terminal bootstrap", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), secret = "private-delta-bootstrap-sentinel-c1b7";
  for (const terminal of process.platform === "win32" ? [false, true] : [false]) {
    const sessionId = service.createSession();
    service.sessions.commit(sessionId, { baseStateVersion: 0n, setEnv: { POSIXLOOM_PRIVATE_VALUE: secret }, removeEnv: [] }, "cwd-env");
    const interactive = terminal ? new InteractiveProcessController() : undefined;
    const streamed: Buffer[] = [];
    const pending = service.execute({ sessionId, envDelta: { SHELLOPTS: "verbose:xtrace" },
      interactive, terminal: terminal ? { columns: 160, rows: 24 } : undefined, timeoutMs: 10000,
      raw: [
        "# POSIXLOOM_VERBOSE_DELTA_MARKER",
        ...(terminal ? ["read -r VALUE; export POSIXLOOM_TERMINAL_INPUT=\"$VALUE\""] : []),
        "builtin printf '%s\\n' delta-user-trace-marker",
      ].join("\n"),
    }, { onOutput(event) { streamed.push(event.data); } });
    const [completion] = await Promise.all([pending, interactive?.write("traced terminal input\r")]);
    const output = Buffer.concat([completion.stdout, completion.stderr]);
    assert.equal(output.includes(Buffer.from(secret)), false, `${terminal ? "terminal" : "batch"} bootstrap values must stay private`);
    assert.equal(Buffer.concat(streamed).includes(Buffer.from(secret)), false, "bootstrap values must stay out of streamed output");
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, output.toString());
    assert.equal(completion.state.kind, "committed", inspect(completion.state));
    assert.match(output.toString(), /# POSIXLOOM_VERBOSE_DELTA_MARKER/);
    assert.match(output.toString(), /\+ builtin printf .*delta-user-trace-marker/);
    assert.doesNotMatch(output.toString(), /readonly variable/);
    const actual = service.sessionSnapshot(sessionId).exportedEnv;
    assert.ok(actual.SHELLOPTS?.split(":").includes("verbose"));
    assert.ok(actual.SHELLOPTS?.split(":").includes("xtrace"));
    assert.equal(actual.POSIXLOOM_PRIVATE_VALUE, secret);
    if (terminal) assert.equal(actual.POSIXLOOM_TERMINAL_INPUT, "traced terminal input");
  }
});

test("Shell reports preserve exact environment values when IFS is readonly", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), value = "  首行\t=value\nnext line  \t\n";
  for (const separator of [" ", "\n\t", "="]) {
    const sessionId = service.createSession();
    const completion = await service.execute({ sessionId, raw: `readonly IFS=${quotePosix(separator)}; export POSIXLOOM_IFS_VALUE=${quotePosix(value)}; builtin printf '%s' "$POSIXLOOM_IFS_VALUE"` });
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
    assert.equal(completion.stdout.toString(), value);
    assert.equal(completion.stderr.toString(), "");
    assert.equal(completion.state.kind, "committed", inspect(completion.state));
    assert.equal(service.sessionSnapshot(sessionId).exportedEnv.POSIXLOOM_IFS_VALUE, value);
    const next = await service.execute({ kind: "argv", sessionId, argv: ["node", "-p", "JSON.stringify(process.env.POSIXLOOM_IFS_VALUE)"] });
    assert.deepEqual(next.command, { kind: "exited", exitCode: 0 }, next.stderr.toString());
    assert.equal(JSON.parse(next.stdout.toString()), value);
  }
});

test("Shell uses one environment snapshot while retaining exported shell options", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime);
  for (const options of ["-a", "-eu", "-axu"]) {
    const sessionId = service.createSession();
    const completion = await service.execute({ sessionId, raw: [
      `set ${options}; shopt -s lastpipe; export SHELLOPTS BASHOPTS`,
      "POSIXLOOM_OPTION_VALUE=kept; export POSIXLOOM_OPTION_VALUE",
      "builtin printf '%s\\n%s\\n' \"$SHELLOPTS\" \"$BASHOPTS\"",
    ].join("\n") });
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
    assert.equal(completion.state.kind, "committed", inspect(completion.state));
    const [shellopts, bashopts] = completion.stdout.toString().trim().split("\n");
    const snapshot = service.sessionSnapshot(sessionId);
    assert.equal(snapshot.exportedEnv.POSIXLOOM_OPTION_VALUE, "kept");
    assert.equal(snapshot.exportedEnv.SHELLOPTS, shellopts);
    assert.equal(snapshot.exportedEnv.BASHOPTS, bashopts);
    assert.deepEqual(Object.keys(snapshot.exportedEnv).filter((key) => key.startsWith("__POSIXLOOM_")), []);
    const next = await service.execute({ kind: "argv", sessionId, argv: ["node", "-p", "JSON.stringify([process.env.POSIXLOOM_OPTION_VALUE,process.env.SHELLOPTS,process.env.BASHOPTS])"] });
    assert.deepEqual(next.command, { kind: "exited", exitCode: 0 }, next.stderr.toString());
    assert.deepEqual(JSON.parse(next.stdout.toString()), ["kept", shellopts, bashopts]);
  }
});

test("Shell keeps top-level and sourced declare/typeset exports at script scope", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  await writeFile(join(root, "declared-env.sh"), "declare -x POSIXLOOM_SOURCED_DECLARE='sourced declaration'\ntypeset -x POSIXLOOM_SOURCED_TYPESET='sourced typeset'\n");
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const values = ["顶层 declaration", "top-level typeset", "sourced declaration", "sourced typeset"];
  const keys = ["POSIXLOOM_DECLARE", "POSIXLOOM_TYPESET", "POSIXLOOM_SOURCED_DECLARE", "POSIXLOOM_SOURCED_TYPESET"];
  const completion = await service.execute({ sessionId, raw: [
    "declare -x POSIXLOOM_DECLARE='顶层 declaration'; typeset -x POSIXLOOM_TYPESET='top-level typeset'",
    "source /workspace/declared-env.sh",
    "user_scope() { declare -x POSIXLOOM_LOCAL_DECLARE=private; }; user_scope",
  ].join("\n") });
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  assert.equal(completion.state.kind, "committed", inspect(completion.state));
  const snapshot = service.sessionSnapshot(sessionId);
  assert.deepEqual(keys.map((key) => snapshot.exportedEnv[key]), values);
  assert.equal(Object.hasOwn(snapshot.exportedEnv, "POSIXLOOM_LOCAL_DECLARE"), false);
  const next = await service.execute({ kind: "argv", sessionId, argv: ["node", "-p", `JSON.stringify(${JSON.stringify(keys)}.map(key => process.env[key]))`] });
  assert.deepEqual(next.command, { kind: "exited", exitCode: 0 }, next.stderr.toString());
  assert.deepEqual(JSON.parse(next.stdout.toString()), values);
});

test("exported Bash functions remain callable without invalidating unrelated session state", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const completion = await service.execute({ sessionId, raw: [
    "cd /tmp; export POSIXLOOM_FUNCTION_VALUE='line one",
    "line two=value'; export BASH_FUNC_ORDINARY='kept%%=literal",
    "second=more%%=value'",
    "reusable() { printf 'child function\\n'; }; export -f reusable",
    "/usr/bin/bash --noprofile --norc -c reusable",
  ].join("\n") });
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  assert.equal(completion.stdout.toString(), "child function\n");
  assert.equal(completion.state.kind, "committed", inspect(completion.state));
  const snapshot = service.sessionSnapshot(sessionId);
  assert.equal(snapshot.cwd, "/tmp");
  assert.equal(snapshot.exportedEnv.POSIXLOOM_FUNCTION_VALUE, "line one\nline two=value");
  assert.equal(snapshot.exportedEnv.BASH_FUNC_ORDINARY, "kept%%=literal\nsecond=more%%=value");
  assert.ok(Object.keys(snapshot.exportedEnv).every((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)));
  const next = await service.execute({ sessionId, raw: "builtin pwd -P; printf '%s\\n' \"$POSIXLOOM_FUNCTION_VALUE\"" });
  assert.deepEqual(next.command, { kind: "exited", exitCode: 0 }, next.stderr.toString());
  assert.equal(next.stdout.toString(), "/tmp\nline one\nline two=value\n");
});

test("terminal Shell commands retain interactive stdin", { skip: process.platform !== "win32" }, async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const interactive = new InteractiveProcessController();
  const pending = service.execute({ sessionId, interactive, terminal: { columns: 80, rows: 24 }, timeoutMs: 10000,
    raw: "read -r VALUE; printf 'heard:%s\\n' \"$VALUE\"; export POSIXLOOM_TERMINAL_INPUT=\"$VALUE\"",
  });
  const [completion] = await Promise.all([pending, interactive.write("interactive input\r")]);
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  assert.match(completion.stdout.toString(), /heard:interactive input/);
  assert.equal(completion.state.kind, "committed", inspect(completion.state));
  assert.equal(service.sessionSnapshot(sessionId).exportedEnv.POSIXLOOM_TERMINAL_INPUT, "interactive input");
});

test("TEMP deletion survives Shell bootstrap and subsequent native execution", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  service.sessions.commit(sessionId, { baseStateVersion: 0n, setEnv: { TEMP: "original-temp" }, removeEnv: [] }, "cwd-env");
  const removed = await service.execute({ sessionId, raw: "unset TEMP" });
  assert.deepEqual(removed.command, { kind: "exited", exitCode: 0 }, removed.stderr.toString());
  assert.equal(removed.state.kind, "committed", inspect(removed.state));
  assert.equal(Object.hasOwn(service.sessionSnapshot(sessionId).exportedEnv, "TEMP"), false);
  const shell = await service.execute({ sessionId, raw: "test -d /tmp && printf '%s|%s|%s' \"${TEMP-unset}\" \"$TMP\" \"$TMPDIR\"" });
  assert.deepEqual(shell.command, { kind: "exited", exitCode: 0 }, shell.stderr.toString());
  assert.equal(shell.stdout.toString(), "unset|/tmp|/tmp");
  assert.equal(shell.state.kind, "committed", inspect(shell.state));
  assert.equal(Object.hasOwn(service.sessionSnapshot(sessionId).exportedEnv, "TEMP"), false);
  const native = await service.execute({ kind: "argv", argv: ["node", "-p", "process.env.TEMP ?? 'unset'"], sessionId });
  assert.deepEqual(native.command, { kind: "exited", exitCode: 0 }, native.stderr.toString());
  assert.equal(native.stdout.toString().trim(), "unset");
});

test("Shell TEMP deltas restore absence, empty and explicit values after MSYS startup", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime);
  for (const value of [null, "", "/tmp/explicit 'quoted' $value"] as const) {
    const sessionId = service.createSession();
    service.sessions.commit(sessionId, { baseStateVersion: 0n, setEnv: { TEMP: "original-temp" }, removeEnv: [] }, "cwd-env");
    const envDelta = { TEMP: value };
    const native = await service.execute({ kind: "argv", argv: ["node", "-p", "JSON.stringify(process.env.TEMP ?? null)"], sessionId, envDelta });
    assert.deepEqual(native.command, { kind: "exited", exitCode: 0 }, native.stderr.toString());
    assert.equal(JSON.parse(native.stdout.toString()), value);
    const shell = await service.execute({ sessionId, envDelta, raw: "test -d /tmp && printf '%s|%s' \"${TEMP+present}\" \"${TEMP-}\"" });
    assert.deepEqual(shell.command, { kind: "exited", exitCode: 0 }, shell.stderr.toString());
    assert.equal(shell.stdout.toString(), value === null ? "|" : `present|${value}`);
    assert.equal(shell.state.kind, "committed", inspect(shell.state));
    assert.equal(Object.hasOwn(service.sessionSnapshot(sessionId).exportedEnv, "TEMP"), value !== null);
    assert.equal(service.sessionSnapshot(sessionId).exportedEnv.TEMP, value ?? undefined);
    const next = await service.execute({ kind: "argv", argv: ["node", "-p", "JSON.stringify(process.env.TEMP ?? null)"], sessionId });
    assert.deepEqual(next.command, { kind: "exited", exitCode: 0 }, next.stderr.toString());
    assert.equal(JSON.parse(next.stdout.toString()), value);
  }
});

test("one-shot shell preserves cwd and exported env in a SessionState", { skip: !existsSync("C:\\Program Files\\Git\\usr\\bin\\bash.exe") }, async () => {
  const previous = process.env.POSIXLOOM_BASH;
  process.env.POSIXLOOM_BASH = "C:\\Program Files\\Git\\usr\\bin\\bash.exe";
  try {
    const runtime = await RuntimeManager.create(process.cwd());
    const service = new PosixLoomService(runtime);
    const sessionId = service.createSession("/workspace");
    const cd = await service.execute({ raw: "cd /workspace/tests", sessionId });
    assert.equal(cd.command.kind, "exited");
    assert.equal(cd.state.kind, "committed");
    const pwd = await service.execute({ raw: "pwd", sessionId });
    assert.equal(pwd.stdout.toString().trim(), "/workspace/tests", pwd.stderr.toString());
    const exportResult = await service.execute({ raw: "export POSIXLOOM_INTEGRATION_OK=yes", sessionId });
    assert.equal(exportResult.state.kind, "committed");
    const print = await service.execute({ raw: "printf '%s\\n' \"$POSIXLOOM_INTEGRATION_OK\"", sessionId });
    assert.equal(print.stdout.toString().trim(), "yes");
    const state = service.sessionSnapshot(sessionId);
    assert.equal(state.exportedEnv.PATH, "/posixloom/bin:/usr/bin");
    const nativeEnv = buildNativeEnv(state, undefined, runtime.snapshot.runtimeRoot, runtime.config.dataRoot, runtime.mountTable.toHost(state.cwd));
    assert.match(nativeEnv.PATH, /native[\\/]mingit[\\/]cmd/i);
    assert.equal(nativeEnv.PATH.includes("/posixloom/bin:/usr/bin"), false);
  } finally {
    if (previous === undefined) delete process.env.POSIXLOOM_BASH;
    else process.env.POSIXLOOM_BASH = previous;
  }
});

test("Shell bootstraps /tmp in a fresh temporary-drive workspace before POSIX exports", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime);
  const completion = await service.execute({ sessionId: service.createSession(), raw: "test -d /tmp && printf '%s|%s' \"$TMP\" \"$TMPDIR\"" });
  assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
  assert.equal(completion.stdout.toString(), "/tmp|/tmp");
  assert.equal(completion.state.kind, "committed", inspect(completion.state));
});

test("Windows Shell keeps physical cwd and temporary mounts virtual through a directory alias", { skip: process.platform !== "win32" }, async (context) => {
  const outer = await runtimeFixture(context);
  if (!outer.runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const physical = join(outer.root, "physical temporary directory"), alias = join(outer.root, "temporary alias");
  await mkdir(physical);
  // Junctions exercise the same physical/lexical mismatch as NTFS 8.3 TEMP
  // paths, even on volumes where short-name generation has been disabled.
  await symlink(physical, alias, "junction");
  const previousTmp = process.env.TMP, previousTemp = process.env.TEMP;
  let fixture: Awaited<ReturnType<typeof runtimeFixture>>;
  try {
    process.env.TMP = alias;
    process.env.TEMP = alias;
    fixture = await runtimeFixture(context);
  } finally {
    if (previousTmp === undefined) delete process.env.TMP; else process.env.TMP = previousTmp;
    if (previousTemp === undefined) delete process.env.TEMP; else process.env.TEMP = previousTemp;
  }
  try {
    assert.ok(fixture.root.startsWith(alias));
    await mkdir(join(fixture.root, "tests"));
    await writeFile(join(fixture.runtime.config.dataRoot, "tmp", "marker.txt"), "temporary mount\n");
    const service = new PosixLoomService(fixture.runtime), sessionId = service.createSession();
    const completion = await service.execute({ sessionId, raw: "cd /workspace/tests && /usr/bin/cat /tmp/marker.txt && builtin pwd -P && printf '%s|%s' \"$TMP\" \"$TMPDIR\"" });
    assert.deepEqual(completion.command, { kind: "exited", exitCode: 0 }, completion.stderr.toString());
    assert.equal(completion.stdout.toString(), "temporary mount\n/workspace/tests\n/tmp|/tmp");
    assert.equal(completion.state.kind, "committed", inspect(completion.state));
    assert.equal(service.sessionSnapshot(sessionId).cwd, "/workspace/tests");
  } finally {
    // The outer fixture's cleanup hook removes this nested directory first.
    await fixture.runtime.close();
  }
});
