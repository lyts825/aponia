import test from "node:test";
import assert from "node:assert/strict";
import { classify, tokenizeSimple } from "../src/core/classifier.js";

test("classifier keeps simple argv commands native-eligible", () => {
  assert.deepEqual(tokenizeSimple("rg -n \"TODO\" src"), ["rg", "-n", "TODO", "src"]);
  assert.equal(classify("rg TODO src").kind, "simple");
  assert.equal(classify("cd /workspace").kind, "builtin");
});

test("classifier sends shell syntax to bash", () => {
  assert.equal(classify("cat a | grep b").kind, "shell-required");
  assert.equal(classify("echo $(pwd)").kind, "shell-required");
  for (const raw of [
    "echo one\necho two",
    "echo (one)",
    "echo {one,two}",
    "echo ~",
    "echo # comment",
  ]) assert.equal(classify(raw).kind, "shell-required", raw);
  assert.equal(classify('echo "$HOME"').kind, "shell-required");
  assert.equal(classify('echo "`pwd`"').kind, "shell-required");
  assert.equal(classify("bash -c 'echo hi'").kind, "explicit-shell");
  assert.equal(classify("./build.sh").kind, "explicit-shell");
});

test("simple tokenizer follows POSIX double-quote backslash rules", () => {
  assert.deepEqual(tokenizeSimple(String.raw`echo "a\q"`), ["echo", String.raw`a\q`]);
  assert.deepEqual(tokenizeSimple(String.raw`echo "\$HOME"`), ["echo", "$HOME"]);
  assert.equal(classify(String.raw`echo "\$HOME"`).kind, "simple");
  assert.equal(classify("echo '$HOME'").kind, "simple");
  assert.equal(classify("echo 'unterminated").kind, "shell-required");
});

test("classifier preserves non-shell whitespace and trailing escaped data", () => {
  for (const character of ["\u00a0", "\u2003", "\u3000", "\v", "\f", "\r"]) {
    const raw = `rg left${character}right${character}`;
    assert.deepEqual(tokenizeSimple(raw), ["rg", `left${character}right${character}`], JSON.stringify(raw));
    if (character !== "\r") assert.deepEqual(classify(raw).argv, ["rg", `left${character}right${character}`]);
  }
  assert.deepEqual(classify("rg needle\\ ").argv, ["rg", "needle "]);
  assert.deepEqual(classify("\u00a0rg needle").argv, ["\u00a0rg", "needle"]);
  assert.deepEqual(tokenizeSimple("rg \\\r"), ["rg", "\r"]);
  assert.deepEqual(tokenizeSimple('rg "a\\\rb"'), ["rg", "a\\\rb"]);
  for (const raw of ["rg \\\r", 'rg "a\\\rb"', "rg 'a\rb'", 'rg "a\rb"']) {
    assert.equal(classify(raw).kind, "shell-required", JSON.stringify(raw));
  }
});

test("line continuations disappear without creating empty arguments", () => {
  assert.deepEqual(tokenizeSimple("rg \\\n needle"), ["rg", "needle"]);
  assert.deepEqual(tokenizeSimple("rg \\\n"), ["rg"]);
  assert.deepEqual(tokenizeSimple("rg a\\\nb"), ["rg", "ab"]);
  assert.deepEqual(tokenizeSimple('rg "a\\\nb"'), ["rg", "ab"]);
  assert.deepEqual(tokenizeSimple("rg '' \"\""), ["rg", "", ""]);
  assert.deepEqual(classify("\n \trg needle\n\t ").argv, ["rg", "needle"]);
  assert.equal(classify("rg needle\nrg other").kind, "shell-required");
  assert.equal(classify("rg needle\n''").kind, "shell-required");
  assert.equal(classify("rg needle\n\\other").kind, "shell-required");
});

test("long plain argv preserves literal text and still detects trailing shell syntax", () => {
  const argv = ["rg", "needle", ...Array.from({ length: 128 }, (_, index) => `/workspace/文件-${index}\u00a0.ts`)];
  const plain = ` \t${argv.join(" \t ")}\t `;
  assert.deepEqual(classify(plain), { kind: "simple", argv, reason: "simple argv command" });
  assert.deepEqual(tokenizeSimple(plain), argv);
  assert.deepEqual(classify(`${plain}''`).argv, [...argv, ""]);
  assert.deepEqual(classify(`${plain}tail\\ `).argv, [...argv, "tail "]);
  for (const tail of ["| cat", "; pwd", "$HOME", "`pwd`", "*", "?", "[ab]", "~", "# comment", "\nrg other", "\r"]) {
    assert.equal(classify(plain + tail).kind, "shell-required", JSON.stringify(tail));
  }
  for (const blank of ["", " ", "\t\t "]) {
    assert.deepEqual(classify(blank).argv, []);
    assert.equal(tokenizeSimple(blank), null);
  }
});
