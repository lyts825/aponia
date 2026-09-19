import assert from "node:assert/strict";
import test from "node:test";
import { NativeEventValidator, NativeFrameDecoder, OutputCollector, encodeNativeFrame, NATIVE_MAX_FRAME_BYTES } from "../src/core/process.js";

test("namespace waits allow only explicit pre-start cancellation or timeout terminal frames", () => {
  const hello = { protocolVersion: 1, type: "hello", maxFrameBytes: NATIVE_MAX_FRAME_BYTES };
  for (const [outcome, code] of [["cancelled", 130], ["timed-out", 124]] as const) {
    const value = { protocolVersion: 1, type: "exit", outcome, code };
    const ordinary = new NativeEventValidator(); ordinary.accept(hello);
    assert.throws(() => ordinary.accept(value), /exit event/);
    const waiting = new NativeEventValidator(true); waiting.accept(hello);
    assert.deepEqual(waiting.accept(value), value);
    assert.throws(() => waiting.accept({ protocolVersion: 1, type: "started", pid: 1 }), /terminal/);
  }
  for (const [outcome, code] of [["exited", 0], ["crashed", 1], ["cancelled", 0], ["timed-out", 130]] as const) {
    const waiting = new NativeEventValidator(true); waiting.accept(hello);
    assert.throws(() => waiting.accept({ protocolVersion: 1, type: "exit", outcome, code }), /exit event/);
    assert.throws(() => waiting.accept({ protocolVersion: 1, type: "stdout", data: "YQ==" }), /before started/);
  }
});

function random(seed = 0x5eed) { return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; }; }

test("frame decoder round-trips randomized Unicode frames at arbitrary chunk boundaries", () => {
  const next = random();
  for (let run = 0; run < 300; run += 1) {
    const expected = Array.from({ length: next() % 12 + 1 }, (_, index) => ({ index, text: "a中😀\\\n".repeat(next() % 30), value: next(), nested: [null, true, ""] }));
    const bytes = Buffer.concat(expected.map(encodeNativeFrame));
    const decoder = new NativeFrameDecoder(), actual: unknown[] = [];
    for (let offset = 0; offset < bytes.length;) {
      const size = next() % 97 + 1;
      actual.push(...decoder.push(bytes.subarray(offset, offset + size))); offset += size;
    }
    decoder.finish(); assert.deepEqual(actual, expected);
  }
});

test("decoder rejects invalid UTF-8, zero, oversize and every incomplete frame prefix", () => {
  for (const payload of [Buffer.from([0x22, 0xc0, 0xaf, 0x22]), Buffer.from("{bad"), Buffer.alloc(0)]) {
    const header = Buffer.alloc(4); header.writeUInt32LE(payload.length);
    assert.throws(() => new NativeFrameDecoder().push(Buffer.concat([header, payload])), (error: any) => error.code === "NATIVE_FRAME_INVALID");
  }
  const oversize = Buffer.alloc(4); oversize.writeUInt32LE(NATIVE_MAX_FRAME_BYTES + 1);
  assert.throws(() => new NativeFrameDecoder().push(oversize), (error: any) => error.code === "NATIVE_FRAME_TOO_LARGE");
  const frame = encodeNativeFrame({ text: "partial中😀" });
  for (let end = 1; end < frame.length; end += 1) {
    const decoder = new NativeFrameDecoder(); decoder.push(frame.subarray(0, end));
    assert.throws(() => decoder.finish(), (error: any) => error.code === "NATIVE_FRAME_TRUNCATED");
  }
});

test("output ring equals a reference head/tail model for randomized sizes and chunkings", () => {
  const next = random(42);
  for (let run = 0; run < 1200; run += 1) {
    const limit = next() % 100 + 1, length = next() % 1200;
    const input = Buffer.from(Array.from({ length }, () => next() & 255));
    const collector = new OutputCollector(limit);
    for (let offset = 0; offset < input.length;) {
      const size = next() % 99 + 1, chunk = Buffer.from(input.subarray(offset, offset + size));
      collector.push(chunk); chunk.fill(0); offset += size; // Must own retained bytes.
    }
    const head = Math.ceil(limit / 2), tail = Math.floor(limit / 2);
    const expected = length <= limit ? input : Buffer.concat([input.subarray(0, head), Buffer.from("\n[PosixLoom OUTPUT TRUNCATED]\n"), tail ? input.subarray(-tail) : Buffer.alloc(0)]);
    const result = collector.finish();
    assert.equal(result.truncated, length > limit); assert.equal(collector.totalBytes, length); assert.deepEqual(result.data, expected);
    assert.deepEqual(collector.finish(), result);
  }
});

test("output capture does not allocate the configured ceiling for a small result", () => {
  const collector = new OutputCollector(Number.MAX_SAFE_INTEGER);
  collector.push(Buffer.from("small output"));
  assert.deepEqual(collector.finish(), { data: Buffer.from("small output"), truncated: false });
});

test("output capture keeps owned bytes across capacity growth, wraparound and intermediate snapshots", () => {
  const limit = 32769, collector = new OutputCollector(limit);
  const input = Buffer.from(Array.from({ length: limit * 3 }, (_, index) => index % 251));
  const sizes = [1, 63, 4096, 7, 8192, 1024];
  let offset = 0, index = 0;
  while (offset < input.length) {
    const chunk = Buffer.from(input.subarray(offset, offset + sizes[index++ % sizes.length]));
    collector.push(chunk); offset += chunk.length; chunk.fill(0);
    const previous = collector.finish();
    const expected = offset <= limit ? input.subarray(0, offset) : Buffer.concat([
      input.subarray(0, Math.ceil(limit / 2)), Buffer.from("\n[PosixLoom OUTPUT TRUNCATED]\n"),
      input.subarray(offset - Math.floor(limit / 2), offset),
    ]);
    assert.deepEqual(previous.data, expected);
    previous.data.fill(0);
    assert.deepEqual(collector.finish().data, expected, "caller mutation must not change retained output");
  }
});

test("native output accepts large canonical Base64 without a regex stack overflow", () => {
  const validator = new NativeEventValidator();
  validator.accept({ protocolVersion: 1, type: "hello", maxFrameBytes: NATIVE_MAX_FRAME_BYTES });
  validator.accept({ protocolVersion: 1, type: "started", pid: 1 });
  for (const data of [Buffer.alloc(0), Buffer.from("f"), Buffer.from("fo"), Buffer.from("foo"), Buffer.alloc(8 * 1024 * 1024, 0xa5)]) {
    const event = { protocolVersion: 1, type: "stdout", data: data.toString("base64") };
    assert.ok(encodeNativeFrame(event).length < NATIVE_MAX_FRAME_BYTES);
    assert.deepEqual(validator.accept(event).decodedData, data);
  }
  for (const data of ["Zh==", "Zm9=", "YQ", "Y Q==", "YQ==\n", "AA-_", "A===", "=AAA", "====", "AA==AA==", null]) {
    assert.throws(() => validator.accept({ protocolVersion: 1, type: "stdout", data }), { code: "NATIVE_PROTOCOL_INVALID" });
  }
});
