import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { serveControlPlane } from "../src/core/control.js";
import { PosixLoomError } from "../src/core/errors.js";
import { encodeNativeFrame, NATIVE_MAX_FRAME_BYTES, NativeFrameDecoder } from "../src/core/process.js";
import { EXECUTION_BACKENDS } from "../src/plugins/contracts.js";
import type { RuntimePlugin } from "../src/plugins/kernel.js";
import { deferred, runtimeFixture } from "./helpers/runtime-fixture.js";

function client() {
  const input = new PassThrough(), output = new PassThrough(), decoder = new NativeFrameDecoder();
  const pending: any[] = [];
  const waiters: Array<(value: any) => void> = [];
  output.on("data", (chunk) => { for (const value of decoder.push(chunk)) { const waiter = waiters.shift(); if (waiter) waiter(value); else pending.push(value); } });
  return {
    input, output,
    send: (frame: Record<string, unknown>) => input.write(encodeNativeFrame({ protocolVersion: 1, ...frame })),
    next: (): Promise<any> => pending.length ? Promise.resolve(pending.shift()) : new Promise((resolve) => waiters.push(resolve)),
  };
}

async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Control response did not arrive")), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

test("terminal input rejects oversized frames without breaking the active terminal", async (context) => {
  const entered = deferred(), release = deferred();
  const received: Buffer[] = [];
  const plugin: RuntimePlugin = {
    manifest: { id: "test.terminal-input-limit", version: "1.0.0", description: "Terminal input boundary fixture", provides: [EXECUTION_BACKENDS.id] },
    activate(ctx) { ctx.provide(EXECUTION_BACKENDS, { id: "terminal-input", mode: "native", async execute({ interactive }) {
      interactive!.attach(async (event) => { if (event.type === "input") received.push(event.data); });
      entered.resolve(); await release.promise;
      return { outcome: { kind: "exited", exitCode: 0 }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), report: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, truncated: false, processMode: "node-fallback" };
    } }, { priority: 10000 }); },
  };
  const { runtime } = await runtimeFixture(context, {}, [plugin]);
  const peer = client(), server = serveControlPlane(runtime, peer.input, peer.output);
  void server.catch(() => undefined);
  try {
    await within(peer.next());
    peer.send({ type: "session.create", id: "session" });
    const sessionId = (await within(peer.next())).result.sessionId;
    peer.send({ type: "execute", id: "terminal", sessionId, input: { kind: "argv", argv: ["node"] }, stream: true, terminal: { columns: 80, rows: 24 } });
    assert.equal((await within(peer.next())).event, "started");
    await within(entered.promise);
    for (const size of [64 * 1024 + 1, 8 * 1024 * 1024]) {
      peer.send({ type: "terminal.input", id: `oversize-${size}`, targetId: "terminal", dataBase64: Buffer.alloc(size).toString("base64") });
      const rejected = await within(peer.next());
      assert.equal(rejected.code, "CONTROL_REQUEST_INVALID");
      assert.match(rejected.message, /64 KiB/);
    }
    assert.equal(received.length, 0);
    const allowed = Buffer.alloc(64 * 1024, 0xa5);
    peer.send({ type: "terminal.input", id: "allowed", targetId: "terminal", dataBase64: allowed.toString("base64") });
    assert.equal((await within(peer.next())).result.acceptedBytes, allowed.length);
    assert.deepEqual(received, [allowed]);
    release.resolve();
    assert.equal((await within(peer.next())).id, "terminal");
  } finally { release.resolve(); peer.input.end(); await server; }
});

for (const busy of [false, true]) {
  test(`control rejects malformed request types ${busy ? "at capacity" : "without closing active executions"}`, async (context) => {
    const entered = deferred(), release = deferred();
    let signal: AbortSignal | undefined;
    const plugin: RuntimePlugin = {
      manifest: { id: "test.control-invalid-type", version: "1.0.0", description: "Controlled active execution fixture", provides: [EXECUTION_BACKENDS.id] },
      activate(ctx) { ctx.provide(EXECUTION_BACKENDS, { id: "blocked", mode: "native", async execute(options) {
        signal = options.signal; entered.resolve(); await release.promise;
        return { outcome: { kind: "exited", exitCode: 0 }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), report: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, truncated: false, processMode: "node-fallback" };
      } }, { priority: 10000 }); },
    };
    const { runtime } = await runtimeFixture(context, { protocol: { maxPendingRequests: busy ? 1 : 4 } }, [plugin]);
    const peer = client(), server = serveControlPlane(runtime, peer.input, peer.output);
    void server.catch(() => undefined);
    try {
      await within(peer.next());
      peer.send({ type: "session.create", id: "session" });
      const sessionId = (await within(peer.next())).result.sessionId;
      await new Promise<void>((resolve) => setImmediate(resolve));
      peer.send({ type: "execute", id: "running", sessionId, input: { kind: "argv", argv: ["node"] } });
      await within(entered.promise);
      for (const [index, type] of [{ toString: null }, ["cancel"], null, 42, ""].entries()) {
        peer.send({ type, id: `invalid-${index}` });
        const response = await within(peer.next());
        assert.equal(response.id, `invalid-${index}`);
        assert.equal(response.type, "error");
        assert.equal(response.code, busy ? "SERVER_BUSY" : "CONTROL_REQUEST_INVALID");
        assert.equal(signal?.aborted, false);
      }
      if (!busy) {
        peer.send({ type: "metrics", id: "while-running" });
        const response = await within(peer.next());
        assert.equal(response.type, "result");
        assert.equal(response.id, "while-running");
        assert.equal(signal?.aborted, false);
      }
      release.resolve();
      const completed = await within(peer.next());
      assert.equal(completed.id, "running");
      assert.deepEqual(completed.result.command, { kind: "exited", exitCode: 0 });
      await new Promise<void>((resolve) => setImmediate(resolve));
      peer.send({ type: "metrics", id: "after-running" });
      assert.equal((await within(peer.next())).id, "after-running");
    } finally { release.resolve(); peer.input.end(); await server; }
  });
}

for (const busy of [false, true]) {
  test(`control ${busy ? "capacity" : "validation"} errors omit frame-sized invalid IDs and keep the connection usable`, async (context) => {
    const entered = deferred(), release = deferred();
    const plugin: RuntimePlugin = {
      manifest: { id: "test.control-invalid-id", version: "1.0.0", description: "Controlled request capacity fixture", provides: [EXECUTION_BACKENDS.id] },
      activate(ctx) { ctx.provide(EXECUTION_BACKENDS, { id: "blocked", mode: "native", async execute() {
        entered.resolve(); await release.promise;
        return { outcome: { kind: "exited", exitCode: 0 }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), report: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, truncated: false, processMode: "node-fallback" };
      } }, { priority: 10000 }); },
    };
    const { runtime } = await runtimeFixture(context, { protocol: { maxPendingRequests: 1 } }, [plugin]);
    const peer = client(), server = serveControlPlane(runtime, peer.input, peer.output);
    void server.catch(() => undefined);
    try {
      await within(peer.next());
      if (busy) {
        peer.send({ type: "session.create", id: "session" });
        const sessionId = (await within(peer.next())).result.sessionId;
        await new Promise<void>((resolve) => setImmediate(resolve));
        peer.send({ type: "execute", id: "running", sessionId, input: { kind: "argv", argv: ["node"] } });
        await within(entered.promise);
      }
      const request = { protocolVersion: 1, type: "metrics", id: "" };
      request.id = "x".repeat(NATIVE_MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify(request)));
      const frame = encodeNativeFrame(request);
      assert.equal(frame.length - 4, NATIVE_MAX_FRAME_BYTES);
      peer.input.write(frame);
      const rejected = await within(peer.next());
      assert.equal(rejected.type, "error");
      assert.equal(rejected.code, busy ? "SERVER_BUSY" : "CONTROL_REQUEST_INVALID");
      assert.equal(Object.hasOwn(rejected, "id"), false);
      assert.ok(encodeNativeFrame(rejected).length < 1024);
      if (busy) {
        release.resolve();
        assert.equal((await within(peer.next())).id, "running");
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      peer.send({ type: "metrics", id: "probe" });
      const probe = await within(peer.next());
      assert.equal(probe.type, "result");
      assert.equal(probe.id, "probe");
    } finally {
      release.resolve(); peer.input.end(); await server;
    }
  });
}

for (const field of ["cwd", "type"] as const) {
  test(`control bounds errors from frame-sized ${field} while preserving request IDs and active executions`, async (context) => {
    const entered = deferred(), release = deferred();
    let signal: AbortSignal | undefined;
    const plugin: RuntimePlugin = {
      manifest: { id: "test.control-large-request", version: "1.0.0", description: "Active execution during oversized errors", provides: [EXECUTION_BACKENDS.id] },
      activate(ctx) { ctx.provide(EXECUTION_BACKENDS, { id: "blocked", mode: "native", async execute(options) {
        signal = options.signal; entered.resolve(); await release.promise;
        return { outcome: { kind: "exited", exitCode: 0 }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), report: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, truncated: false, processMode: "node-fallback" };
      } }, { priority: 10000 }); },
    };
    const { runtime } = await runtimeFixture(context, {}, [plugin]);
    const peer = client(), server = serveControlPlane(runtime, peer.input, peer.output);
    void server.catch(() => undefined);
    try {
      await within(peer.next());
      peer.send({ type: "session.create", id: "session" });
      const sessionId = (await within(peer.next())).result.sessionId;
      peer.send({ type: "execute", id: "running", sessionId, input: { kind: "argv", argv: ["node"] } });
      await within(entered.promise);
      const id = `错误"\\\n${field}`;
      const request = { protocolVersion: 1, id, type: "session.create", cwd: "", [field]: "" };
      request[field] = "x".repeat(NATIVE_MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify(request)));
      const frame = encodeNativeFrame(request);
      assert.equal(frame.length - 4, NATIVE_MAX_FRAME_BYTES);
      peer.input.write(frame);
      const rejected = await within(peer.next());
      assert.equal(rejected.type, "error");
      assert.equal(rejected.id, id);
      assert.equal(rejected.code, field === "cwd" ? "SESSION_CWD_INVALID" : "CONTROL_REQUEST_UNKNOWN");
      assert.equal(rejected.details.truncated, true);
      assert.ok(encodeNativeFrame(rejected).length < 8192);
      assert.equal(signal?.aborted, false);
      peer.send({ type: "metrics", id: "probe" });
      const probe = await within(peer.next());
      assert.equal(probe.type, "result");
      assert.equal(probe.id, "probe");
      release.resolve();
      const completed = await within(peer.next());
      assert.equal(completed.id, "running");
      assert.deepEqual(completed.result.command, { kind: "exited", exitCode: 0 });
    } finally { release.resolve(); peer.input.end(); await server; }
  });
}

test("control delivers bounded backend errors with oversized or non-JSON details", async (context) => {
  const entered = deferred(), release = deferred();
  let signal: AbortSignal | undefined, calls = 0;
  let failure = new PosixLoomError("TEST_BACKEND_FAILED", "Backend failed", { reason: "normal details" });
  const plugin: RuntimePlugin = {
    manifest: { id: "test.control-large-error", version: "1.0.0", description: "Backend error serialization fixture", provides: [EXECUTION_BACKENDS.id] },
    activate(ctx) { ctx.provide(EXECUTION_BACKENDS, { id: "controlled-errors", mode: "native", async execute(options) {
      if (++calls > 1) throw failure;
      signal = options.signal; entered.resolve(); await release.promise;
      return { outcome: { kind: "exited", exitCode: 0 }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), report: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, truncated: false, processMode: "node-fallback" };
    } }, { priority: 10000 }); },
  };
  const { runtime } = await runtimeFixture(context, {}, [plugin]);
  const peer = client(), server = serveControlPlane(runtime, peer.input, peer.output);
  void server.catch(() => undefined);
  try {
    await within(peer.next());
    peer.send({ type: "session.create", id: "session" });
    const sessionId = (await within(peer.next())).result.sessionId;
    const execution = { type: "execute", sessionId, statePolicy: "isolated", input: { kind: "argv", argv: ["node"] } };
    peer.send({ ...execution, id: "running" });
    await within(entered.promise);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const huge = "\u0000".repeat(NATIVE_MAX_FRAME_BYTES / 4);
    for (const [index, error] of [
      failure,
      new PosixLoomError("TEST_BACKEND_FAILED", "Backend failed", { output: huge }),
      new PosixLoomError("TEST_BACKEND_FAILED", huge),
      new PosixLoomError("TEST_BACKEND_FAILED", "Backend failed", circular),
      new PosixLoomError("TEST_BACKEND_FAILED", "Backend failed", { version: 1n }),
    ].entries()) {
      failure = error;
      peer.send({ ...execution, id: `failed-${index}` });
      const rejected = await within(peer.next());
      assert.equal(rejected.id, `failed-${index}`);
      assert.equal(rejected.type, "error");
      assert.equal(rejected.code, "TEST_BACKEND_FAILED");
      assert.deepEqual(rejected.details, index === 0 ? { reason: "normal details" } : { truncated: true });
      assert.ok(encodeNativeFrame(rejected).length < 8192);
      assert.equal(signal?.aborted, false);
      peer.send({ type: "metrics", id: `probe-${index}` });
      const probe = await within(peer.next());
      assert.equal(probe.type, "result");
      assert.equal(probe.id, `probe-${index}`);
    }
    release.resolve();
    const completed = await within(peer.next());
    assert.equal(completed.id, "running");
    assert.deepEqual(completed.result.command, { kind: "exited", exitCode: 0 });
  } finally { release.resolve(); peer.input.end(); await server; }
});

test("long-lived control connection advertises and enforces bounded replay history", async (context) => {
  const { runtime } = await runtimeFixture(context, { protocol: { replayWindowSize: 3, replayWindowTtlMs: 60000 } });
  const peer = client(), server = serveControlPlane(runtime, peer.input, peer.output);
  assert.equal((await peer.next()).replayWindow.maximum, 3);
  for (let index = 0; index < 1000; index += 1) {
    peer.send({ type: "metrics", id: String(index) });
    const result = await peer.next();
    assert.ok(result.result.replayIds <= 5);
  }
  peer.send({ type: "metrics", id: "999" });
  assert.equal((await peer.next()).code, "CONTROL_REQUEST_DUPLICATE_ID");
  peer.send({ type: "metrics", id: "0" });
  assert.equal((await peer.next()).type, "result");
  peer.send({ type: "trace.summary", id: "summary" });
  assert.equal((await peer.next()).result.summary.sample.events, 0);
  peer.send({ type: "shutdown", id: "done" }); await peer.next(); await server;
});

test("control reserves cancel/shutdown capacity and cancels queued plan previews", async (context) => {
  const entered = deferred();
  const plugin: RuntimePlugin = {
    manifest: { id: "test.control-block", version: "1.0.0", description: "Cancellation fixture", provides: [EXECUTION_BACKENDS.id] },
    activate(ctx) { ctx.provide(EXECUTION_BACKENDS, { id: "blocking", mode: "native", async execute({ signal }) {
      entered.resolve();
      await new Promise<void>((resolve) => { if (signal?.aborted) resolve(); else signal?.addEventListener("abort", () => resolve(), { once: true }); });
      return { outcome: { kind: "cancelled" }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), report: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, truncated: false, processMode: "node-fallback" };
    } }, { priority: 10000 }); },
  };
  const { runtime } = await runtimeFixture(context, { protocol: { maxPendingRequests: 2 }, process: { maxConcurrent: 1, maxQueued: 1 } }, [plugin]);
  const peer = client(), server = serveControlPlane(runtime, peer.input, peer.output);
  await peer.next();
  peer.send({ type: "session.create", id: "session" });
  const sessionId = (await peer.next()).result.sessionId;
  peer.send({ type: "execute", id: "running", sessionId, input: { kind: "argv", argv: ["node"] } });
  await entered.promise;
  peer.send({ type: "execute.plan", id: "plan", sessionId, input: { kind: "argv", argv: ["node"] } });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(runtime.admission.snapshot().queued, 1);
  peer.send({ type: "runtime.info", id: "overload" });
  assert.equal((await peer.next()).code, "SERVER_BUSY");
  peer.send({ type: "cancel", id: "cancel-plan", targetId: "plan" });
  const responses = [await peer.next(), await peer.next()];
  assert.equal(responses.find((frame) => frame.id === "cancel-plan").result.cancelling, true);
  assert.equal(responses.find((frame) => frame.id === "plan").code, "EXECUTION_CANCELLED");
  peer.send({ type: "shutdown", id: "done" });
  await server;
  assert.equal(runtime.admission.snapshot().active + runtime.admission.snapshot().queued, 0);
});

test("pending terminal inputs cannot exhaust cancel and shutdown capacity", async (context) => {
  const entered = deferred();
  const plugin: RuntimePlugin = {
    manifest: { id: "test.control-terminal-capacity", version: "1.0.0", description: "Queued terminal cancellation fixture", provides: [EXECUTION_BACKENDS.id] },
    activate(ctx) { ctx.provide(EXECUTION_BACKENDS, { id: "blocking", mode: "native", async execute({ signal }) {
      entered.resolve();
      await new Promise<void>((resolve) => { if (signal?.aborted) resolve(); else signal?.addEventListener("abort", () => resolve(), { once: true }); });
      return { outcome: { kind: "cancelled" }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), report: Buffer.alloc(0), stdoutBytes: 0, stderrBytes: 0, truncated: false, processMode: "node-fallback" };
    } }, { priority: 10000 }); },
  };
  const { runtime } = await runtimeFixture(context, { protocol: { maxPendingRequests: 2 }, process: { maxConcurrent: 1, maxQueued: 1 } }, [plugin]);
  const peer = client(), server = serveControlPlane(runtime, peer.input, peer.output);
  void server.catch(() => undefined);
  try {
    await within(peer.next());
    peer.send({ type: "session.create", id: "session" });
    const sessionId = (await within(peer.next())).result.sessionId;
    peer.send({ type: "execute", id: "running", sessionId, input: { kind: "argv", argv: ["node"] } });
    await within(entered.promise);
    peer.send({ type: "execute", id: "terminal", sessionId, input: { kind: "argv", argv: ["node"] }, stream: true, terminal: { columns: 80, rows: 24 } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(runtime.admission.snapshot().queued, 1);
    for (let index = 0; index < 16; index++) peer.send({ type: "terminal.input", id: `input-${index}`, targetId: "terminal", dataBase64: "eA==" });
    peer.send({ type: "cancel", id: "cancel-running", targetId: "running" });
    peer.send({ type: "shutdown", id: "shutdown" });
    const frames: any[] = [];
    while (!frames.some((frame) => frame.id === "shutdown") || !frames.some((frame) => frame.id === "cancel-running")) frames.push(await within(peer.next()));
    assert.equal(frames.find((frame) => frame.id === "cancel-running").result?.cancelling, true);
    assert.equal(frames.find((frame) => frame.id === "shutdown").result?.shuttingDown, true);
    await within(server);
    while (frames.filter((frame) => frame.id?.startsWith("input-")).length < 16) frames.push(await within(peer.next()));
    for (const frame of frames.filter((frame) => frame.id?.startsWith("input-"))) assert.equal(frame.code, "TERMINAL_CLOSED");
    assert.equal(runtime.admission.snapshot().active + runtime.admission.snapshot().queued, 0);
  } finally { peer.input.end(); await server; }
});

test("unresponsive control output fails on a deadline instead of hanging shutdown", async (context) => {
  const { runtime } = await runtimeFixture(context, { process: { outputDrainTimeoutMs: 25 } });
  const output = new Writable({ write(_chunk, _encoding, _callback) {} }), input = new PassThrough();
  await assert.rejects(serveControlPlane(runtime, input, output), (error: any) => error.code === "CONTROL_OUTPUT_TIMEOUT");
  assert.equal(input.destroyed, true); assert.equal(output.destroyed, true);
});

test("large binary completions fit the frame limit while retaining outcomes and streamed bytes", async (context) => {
  const stdout = Buffer.alloc(7 * 1024 * 1024, 0xff), stderr = Buffer.alloc(7 * 1024 * 1024, 0x80);
  stdout.fill(0x41, stdout.length - 16); stderr.fill(0x42, stderr.length - 16);
  let includeStderr = true;
  const plugin: RuntimePlugin = {
    manifest: { id: "test.control-output", version: "1.0.0", description: "Large binary output fixture", provides: [EXECUTION_BACKENDS.id] },
    activate(ctx) { ctx.provide(EXECUTION_BACKENDS, { id: "large-output", mode: "native", async execute({ onOutput }) {
      const currentStderr = includeStderr ? stderr : Buffer.alloc(0);
      if (onOutput) {
        let sequence = 0;
        for (const [stream, data] of [["stdout", stdout], ["stderr", currentStderr]] as const) {
          for (let offset = 0; offset < data.length; offset += 64 * 1024) await onOutput({ stream, sequence: sequence++, data: data.subarray(offset, offset + 64 * 1024) });
        }
      }
      return { outcome: { kind: "exited", exitCode: 23 }, stdout, stderr: currentStderr, report: Buffer.alloc(0), stdoutBytes: stdout.length, stderrBytes: currentStderr.length, truncated: false, processMode: "node-fallback" };
    } }, { priority: 10000 }); },
  };
  const { runtime } = await runtimeFixture(context, {}, [plugin]);
  const peer = client(), server = serveControlPlane(runtime, peer.input, peer.output);
  try {
    await peer.next();
    peer.send({ type: "session.create", id: "session" });
    const sessionId = (await peer.next()).result.sessionId;
    for (const stream of [false, true]) {
      const hashes = { stdout: createHash("sha256"), stderr: createHash("sha256") };
      let sequence = 0;
      peer.send({ type: "execute", id: `输出"\\\n${stream}`, sessionId, stream, input: { kind: "argv", argv: ["node"] } });
      let frame: any;
      do {
        frame = await peer.next();
        if (frame.event === "output") {
          assert.equal(frame.sequence, sequence++);
          hashes[frame.stream as "stdout" | "stderr"].update(Buffer.from(frame.dataBase64, "base64"));
        }
      } while (frame.type === "event");
      assert.equal(frame.type, "result", JSON.stringify({ code: frame.code, details: frame.details }));
      assert.ok(encodeNativeFrame(frame).length - 4 <= NATIVE_MAX_FRAME_BYTES);
      assert.deepEqual(frame.result.command, { kind: "exited", exitCode: 23 });
      assert.deepEqual(frame.result.state, { kind: "not-applicable" });
      assert.equal(frame.result.truncated, true);
      assert.equal(frame.result.stdoutBytes, stdout.length); assert.equal(frame.result.stderrBytes, stderr.length);
      for (const [name, original] of [["stdout", stdout], ["stderr", stderr]] as const) {
        const retained: Buffer = Buffer.from(frame.result[name + "Base64"], "base64");
        assert.ok(retained.length < original.length && retained.length > 5 * 1024 * 1024);
        assert.deepEqual(retained.subarray(0, 16), original.subarray(0, 16));
        assert.deepEqual(retained.subarray(-16), original.subarray(-16));
        assert.ok(retained.includes(Buffer.from("[PosixLoom OUTPUT TRUNCATED]")));
        if (stream) assert.equal(hashes[name].digest("hex"), createHash("sha256").update(original).digest("hex"));
      }
    }
    includeStderr = false;
    peer.send({ type: "execute", id: "one-large-stream", sessionId, input: { kind: "argv", argv: ["node"] } });
    const frame = await peer.next();
    assert.equal(frame.type, "result");
    assert.equal(frame.result.truncated, false, "unused stderr capacity should preserve the complete stdout");
    assert.deepEqual(Buffer.from(frame.result.stdoutBase64, "base64"), stdout);
    assert.equal(frame.result.stderrBase64, "");
  } finally {
    peer.input.end(); await server;
  }
});
