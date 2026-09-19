import assert from "node:assert/strict";
import test from "node:test";
import { classify, tokenizeSimple } from "../src/core/classifier.js";
import { PosixLoomService } from "../src/core/service.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";

test("native-eligible tokenization agrees with Bash on quoted and escaped argument boundaries", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const bash = runtime.findBash();
  if (!bash) { context.skip("Bash is unavailable"); return; }
  const cases = [
    "left\u00a0right\u00a0", "left\u3000right", "left\vright", "left\fright",
    "trailing\\ ", "\\\n value", "a\\\nb", '"a\\\nb"',
    "'' \"\"", "one\ttwo", "'line\nbreak'", String.raw`"\$HOME" 'literal *' "a\q"`,
  ];
  const fragments = ["plain", "'a b'", '"a b"', "''", '""', "\\ ", "\\\t", "\\\n", "\u00a0", "中文", "\\$", "\\*", "\\#", String.raw`"a\q"`, String.raw`"a\\b"`, '"\'"'];
  let seed = 0x5eed;
  const next = (limit: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 0x1_0000_0000 * limit); };
  for (let sample = 0; sample < 200; sample += 1) {
    let input = "arg";
    for (let part = 0; part < 6; part += 1) input += (next(3) === 0 ? " " : "") + fragments[next(fragments.length)];
    cases.push(input);
  }
  // Use the shell backend's namespace lock so this reference cannot race other
  // integration tests sharing the same MSYS installation. Only builtins run.
  const script = cases.map((input) => `builtin printf '%s\\0' ${input}; builtin printf '\\1'`).join("\n");
  const service = new PosixLoomService(runtime);
  const result = await service.execute({ sessionId: service.createSession(), raw: script, statePolicy: "isolated" });
  assert.equal(result.backend, "msys2");
  assert.deepEqual(result.command, { kind: "exited", exitCode: 0 }, result.stderr.toString());
  const records = result.stdout.toString().split("\x01");
  assert.equal(records.pop(), "");
  assert.equal(records.length, cases.length, JSON.stringify({ stderr: result.stderr.toString(), initial: records.slice(0, 16) }));
  for (let index = 0; index < cases.length; index += 1) {
    const raw = `rg ${cases[index]}`;
    const expected = ["rg", ...records[index].split("\0").slice(0, -1)];
    assert.deepEqual(tokenizeSimple(raw), expected, JSON.stringify(raw));
    assert.equal(classify(raw).kind, "simple", JSON.stringify(raw));
    assert.deepEqual(classify(raw).argv, expected, JSON.stringify(raw));
  }
});

test("non-shell whitespace is not silently accepted as an empty command", async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const preview = await service.explain({ sessionId, raw: "\u00a0" });
  assert.equal(preview.backend, "msys2");
  const result = await service.execute({ sessionId, raw: "\u00a0", statePolicy: "isolated" });
  assert.deepEqual(result.command, { kind: "exited", exitCode: 127 }, result.stderr.toString());
});
