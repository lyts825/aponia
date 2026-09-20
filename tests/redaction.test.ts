import assert from "node:assert/strict";
import test from "node:test";
import { SecretRedactor, redactBytes } from "../src/core/redaction.js";

/** Independent greedy reference: at each byte choose the longest matching literal. */
function reference(input: Buffer, values: string[]): Buffer {
  const patterns = values.filter(Boolean).map((value) => Buffer.from(value)).sort((a, b) => b.length - a.length);
  const output: Buffer[] = [];
  for (let offset = 0; offset < input.length;) {
    const match = patterns.find((pattern) => input.subarray(offset, offset + pattern.length).equals(pattern));
    output.push(match ? Buffer.from("[REDACTED]") : input.subarray(offset, offset + 1));
    offset += match?.length ?? 1;
  }
  return Buffer.concat(output);
}

test("streaming redaction equals longest-literal matching for randomized binary chunks", () => {
  let seed = 0x5eed;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const values = ["abc", "abcde", "bcd", "密钥", "😀", "[REDACTED]", "\0", "abc", "", "absent-secret"];
  const fragments = [Buffer.from("abcde"), Buffer.from("abcd"), Buffer.from("密钥😀"), Buffer.from("[REDACTED]"), Buffer.from([0xff, 0, 0x80, 0xfe]), Buffer.from("plain")];
  for (let run = 0; run < 300; run++) {
    const input = Buffer.concat(Array.from({ length: random() % 80 }, () => fragments[random() % fragments.length]));
    const expected = reference(input, values), redactor = new SecretRedactor(values), chunks: Buffer[] = [];
    for (let offset = 0; offset < input.length;) {
      const length = random() % 29 + 1, chunk = Buffer.from(input.subarray(offset, offset + length));
      chunks.push(redactor.write(chunk)); offset += chunk.length;
      chunk.fill(0); // Retained tails and returned bytes cannot alias producer buffers.
    }
    chunks.push(redactor.finish());
    assert.deepEqual(Buffer.concat(chunks), expected);
    assert.deepEqual(redactor.finish(), Buffer.alloc(0));
    assert.deepEqual(redactBytes(input, values), expected);
  }
});

test("redaction handles dense matches mixed with absent, later and overlapping patterns", () => {
  const values = ["token", "token-long", "later", ...Array.from({ length: 16 }, (_, index) => `absent-${index}`)];
  const input = Buffer.from("token ".repeat(10000) + "token-long later token");
  const expected = Buffer.from("[REDACTED] ".repeat(10000) + "[REDACTED] [REDACTED] [REDACTED]");
  assert.deepEqual(redactBytes(input, values), expected);
});

test("empty and unmatched secret lists preserve binary output", () => {
  const input = Buffer.from([0xff, 0x00, 0x80, 0x41]);
  for (const values of [[], [""], ["unmatched"]]) {
    const redactor = new SecretRedactor(values);
    assert.deepEqual(Buffer.concat([redactor.write(input.subarray(0, 1)), redactor.write(input.subarray(1)), redactor.finish()]), input);
  }
});
