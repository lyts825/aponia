import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InteractiveProcessController, NativeEventValidator, NativeFrameDecoder, OutputCollector, encodeNativeFrame, runProcess } from "../src/core/process.js";
import { MAX_STREAM_CHUNK_BYTES, ProcessOutputForwarder } from "../src/core/process/output.js";
import { readAndRemoveReport } from "../src/core/process/report.js";

test("output collector preserves every byte up to the configured limit", () => {
  for (const size of [1, 4, 5, 8]) {
    const collector = new OutputCollector(8);
    const expected = Buffer.from("abcdefgh").subarray(0, size);
    collector.push(expected.subarray(0, Math.min(3, size)));
    collector.push(expected.subarray(Math.min(3, size)));
    const result = collector.finish();
    assert.equal(result.truncated, false);
    assert.deepEqual(result.data, expected);
  }
});

test("output collector keeps a bounded head and tail after truncation", () => {
  const collector = new OutputCollector(8);
  collector.push(Buffer.from("abc"));
  collector.push(Buffer.from("defghijklmno"));
  const result = collector.finish();
  assert.equal(result.truncated, true);
  assert.equal(result.data.subarray(0, 4).toString(), "abcd");
  assert.equal(result.data.subarray(-4).toString(), "lmno");
  assert.equal(collector.totalBytes, 15);
});

for (const mode of ["node-fallback", "native-host"] as const) {
  test(`${mode} rejects invalid execution and teardown deadlines before spawning`, async () => {
    const original = childProcess.spawn;
    let spawns = 0;
    childProcess.spawn = (() => { spawns += 1; throw new Error("Unexpected spawn before validation"); }) as typeof original;
    syncBuiltinESMExports();
    try {
      for (const [field, code, minimum] of [["timeoutMs", "TIMEOUT_INVALID", 1], ["cancelGraceMs", "CANCEL_GRACE_INVALID", 0], ["outputDrainTimeoutMs", "OUTPUT_DRAIN_TIMEOUT_INVALID", 1]] as const) {
        for (const value of [minimum - 1, 0.5, NaN, Infinity, 2147483648]) {
          await assert.rejects(runProcess({
            program: process.execPath, args: [], cwd: process.cwd(), env: {}, timeoutMs: 1000, maxOutputBytes: 1024,
            hostPath: mode === "native-host" ? process.execPath : undefined, [field]: value,
          }), { code }, `${field}=${value}`);
        }
      }
      assert.equal(spawns, 0);
    } finally { childProcess.spawn = original; syncBuiltinESMExports(); }
  });

  test(`${mode} rejects invalid output limits before any spawn error can escape`, () => {
    // Contain an unhandled ChildProcess error so a regression cannot kill the test runner.
    const source = `
      import assert from 'node:assert/strict';
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { runProcess } from ${JSON.stringify(new URL("../src/core/process.js", import.meta.url).href)};
      let spawns = 0;
      const originalSpawn = childProcess.spawn;
      childProcess.spawn = (...args) => { spawns += 1; return originalSpawn(...args); };
      syncBuiltinESMExports();
      await assert.rejects(runProcess({
        program: 'definitely-missing-output-limit-child.exe', args: [], cwd: process.cwd(), env: {},
        hostPath: ${JSON.stringify(mode === "native-host" ? "definitely-missing-output-limit-host.exe" : undefined)},
        timeoutMs: 1000, maxOutputBytes: 0,
      }), { code: 'OUTPUT_LIMIT_INVALID' });
      assert.equal(spawns, 0, 'validation must precede process creation');
      await new Promise(resolve => setImmediate(resolve));
      console.log('validation completed safely');
    `;
    const probe = spawnSync(process.execPath, ["--input-type=module", "-e", source], { encoding: "utf8", timeout: 5000, windowsHide: true });
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), "validation completed safely");
  });

  test(`${mode} cancellation before entry never attempts to spawn`, async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runProcess({
      program: "definitely-missing-cancelled-child.exe", args: [], cwd: process.cwd(), env: {},
      hostPath: mode === "native-host" ? "definitely-missing-cancelled-host.exe" : undefined,
      timeoutMs: 1000, maxOutputBytes: 1024, signal: controller.signal,
    });
    assert.deepEqual(result.outcome, { kind: "cancelled" });
    assert.equal(result.processMode, mode);
    assert.equal(result.stdoutBytes, 0);
    assert.equal(result.stderrBytes, 0);
  });
}

test("process output observer streams binary-safe chunks before completion", async () => {
  const events: Array<{ sequence: number; stream: "stdout" | "stderr"; data: Buffer }> = [];
  const result = await runProcess({
    program: process.execPath,
    args: ["-e", "process.stdout.write(Buffer.from([0,1,2,3]));process.stderr.write(Buffer.from([255,254]))"],
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
    timeoutMs: 5000,
    maxOutputBytes: 1024,
    onOutput: async (event) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      events.push({ ...event, data: Buffer.from(event.data) });
    },
  });
  assert.deepEqual(result.outcome, { kind: "exited", exitCode: 0 });
  assert.deepEqual(events.map((event) => event.sequence), events.map((_, index) => index));
  assert.deepEqual(Buffer.concat(events.filter((event) => event.stream === "stdout").map((event) => event.data)), Buffer.from([0, 1, 2, 3]));
  assert.deepEqual(Buffer.concat(events.filter((event) => event.stream === "stderr").map((event) => event.data)), Buffer.from([255, 254]));
  assert.deepEqual(result.stdout, Buffer.from([0, 1, 2, 3]));
  assert.deepEqual(result.stderr, Buffer.from([255, 254]));
});

test("process validation rejects terminal reportFd fallback and settles queued controls", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "posixloom-terminal-validation-"));
  const marker = join(fixture, "launched.txt");
  try {
    for (const [overrides, code] of [[{ reportFd: true }, "PTY_UNAVAILABLE"], [{ maxOutputBytes: 0 }, "OUTPUT_LIMIT_INVALID"]] as const) {
      const interactive = new InteractiveProcessController();
      const controls = Promise.allSettled([interactive.write("queued"), interactive.resize(100, 30), interactive.end()]);
      let timer: NodeJS.Timeout | undefined;
      try {
        await assert.rejects(runProcess({
          program: process.execPath, args: ["-e", "require('fs').writeFileSync(process.argv[1],'launched')", marker],
          cwd: fixture, env: { ...process.env } as Record<string, string>, hostPath: process.execPath,
          terminal: { columns: 80, rows: 24 }, interactive, timeoutMs: 5000, maxOutputBytes: 1024, ...overrides,
        }), { code });
        assert.equal(existsSync(marker), false, "invalid combinations must not start a nonterminal command");
        const settled = await Promise.race([controls, new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Validation left interactive controls pending")), 1000);
        })]);
        assert.equal(settled.length, 3);
        for (const result of settled) {
          assert.equal(result.status, "rejected");
          if (result.status === "rejected") assert.equal(result.reason.code, "TERMINAL_CLOSED");
        }
      } finally { clearTimeout(timer); interactive.terminate(); await controls; }
    }
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

for (const failure of ["output", "input"] as const) {
  test(`Node fallback ${failure} failure terminates detached descendants`, { skip: process.platform !== "win32", timeout: 20000 }, async () => {
    const fixture = mkdtempSync(join(tmpdir(), "posixloom-failed-process-tree-"));
    const pidPath = join(fixture, "descendant.pid"), marker = join(fixture, "writes.txt");
    const descendant = "require('fs').writeFileSync(process.argv[1],'ready');setInterval(()=>require('fs').appendFileSync(process.argv[1],'x'),25)";
    const parent = `
      const fs = require('fs');
      const child = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}, process.argv[2]], { detached: true, stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(process.argv[1], String(child.pid));
      const ready = setInterval(() => {
        if (!fs.existsSync(process.argv[2])) return;
        clearInterval(ready);
        process.stdout.write('ready');
      }, 10);
      setInterval(() => {}, 1000);
    `;
    const originalSpawn = childProcess.spawn;
    let childInput: import("node:stream").Writable | undefined;
    try {
      if (failure === "input") {
        // Windows keeps additional stdin handles open; inject the pipe error after the real tree is ready.
        childProcess.spawn = ((...args: Parameters<typeof originalSpawn>) => {
          const child = Reflect.apply(originalSpawn, childProcess, args) as childProcess.ChildProcess;
          childInput ??= child.stdin ?? undefined;
          return child;
        }) as typeof originalSpawn;
        syncBuiltinESMExports();
      }
      const result = await runProcess({
        program: process.execPath, args: ["-e", parent, pidPath, marker], cwd: fixture,
        env: { ...process.env } as Record<string, string>, timeoutMs: 10000, cancelGraceMs: 5000, maxOutputBytes: 1024,
        ...(failure === "input" ? { input: Buffer.alloc(8 * 1024 * 1024) } : {}),
        onOutput: () => {
          if (failure === "output") throw new Error("Output consumer failed");
          assert.ok(childInput);
          childInput.destroy(new Error("Injected stdin pipe failure"));
        },
      });
      assert.deepEqual(result.outcome, { kind: "crashed", errorCode: failure === "input" ? "INPUT_WRITE_FAILED" : "OUTPUT_SINK_FAILED" });
      const pid = Number(readFileSync(pidPath, "utf8"));
      assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
      assert.throws(() => process.kill(pid, 0), (error: any) => error.code === "ESRCH", "failure must stop the whole command tree before returning");
      const writes = readFileSync(marker, "utf8");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(readFileSync(marker, "utf8"), writes, "no descendant may keep changing files after completion");
    } finally {
      childProcess.spawn = originalSpawn;
      syncBuiltinESMExports();
      // A failed assertion must only clean up the descendant created by this fixture.
      if (existsSync(pidPath)) {
        const pid = Number(readFileSync(pidPath, "utf8"));
        if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
          try { process.kill(pid); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        }
      }
      rmSync(fixture, { recursive: true, force: true });
    }
  });
}

test("output delivery records every rejection value and stops queued and subsequent events", async () => {
  for (const reason of [undefined, null, false, 0, "", new Error("sink failed")]) {
    for (const asynchronous of [false, true]) {
      const failures: unknown[] = [];
      let deliveries = 0, pauses = 0, resumes = 0;
      const forwarder = new ProcessOutputForwarder(() => {
        deliveries += 1;
        if (asynchronous) return Promise.reject(reason);
        throw reason;
      }, () => { pauses += 1; }, () => { resumes += 1; }, (error) => failures.push(error));
      forwarder.push("stdout", Buffer.alloc(MAX_STREAM_CHUNK_BYTES + 1));
      forwarder.push("stderr", Buffer.from("already queued"));
      await forwarder.drain(1000);
      forwarder.push("stdout", Buffer.from("after failure"));
      await forwarder.drain(1000);
      assert.equal(forwarder.failed, true);
      assert.deepEqual(failures, [reason], "Failure is reported once, even without a rejection reason");
      assert.equal(deliveries, 1, "No queued or later output is delivered after a failed sink");
      assert.equal(pauses, 1);
      assert.equal(resumes, 1);
    }
  }
});

test("a delayed output rejection without a reason cannot report successful process completion", async () => {
  const result = await runProcess({
    program: process.execPath,
    args: ["-e", "process.stdout.write('output before exit')"],
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
    timeoutMs: 5000,
    maxOutputBytes: 1024,
    outputDrainTimeoutMs: 1000,
    onOutput: () => new Promise<void>((_resolve, reject) => setTimeout(() => reject(undefined), 200)),
  });
  assert.deepEqual(result.outcome, { kind: "crashed", errorCode: "OUTPUT_SINK_FAILED" });
  assert.equal(result.stdout.toString(), "output before exit");
});

test("process completion has a hard deadline when an output sink never settles", async () => {
  const startedAt = Date.now();
  const result = await runProcess({
    program: process.execPath,
    args: ["-e", "process.stdout.write('blocked')"],
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
    timeoutMs: 5000,
    maxOutputBytes: 1024,
    outputDrainTimeoutMs: 50,
    onOutput: () => new Promise<void>(() => undefined),
  });
  assert.deepEqual(result.outcome, { kind: "crashed", errorCode: "OUTPUT_SINK_FAILED" });
  assert.equal(Date.now() - startedAt < 2000, true);
});

test("early stdin closure is consumed and reported instead of becoming an uncaught EPIPE", async () => {
  const result = await runProcess({
    program: process.execPath,
    args: ["-e", "process.stdin.destroy();setTimeout(()=>{},1000)"],
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
    timeoutMs: 5000,
    input: Buffer.alloc(8 * 1024 * 1024),
    maxOutputBytes: 1024,
  });
  assert.deepEqual(result.outcome, { kind: "crashed", errorCode: "INPUT_WRITE_FAILED" });
});

test("terminated interactive controllers reject empty input consistently", async () => {
  const interactive = new InteractiveProcessController();
  interactive.terminate();
  for (const data of ["", Buffer.alloc(0), "late input"]) {
    await assert.rejects(interactive.write(data), { code: "TERMINAL_CLOSED" });
  }
});

test("oversized terminal input is rejected before allocating a copy", async (context) => {
  const interactive = new InteractiveProcessController(), large = Buffer.alloc(8 * 1024 * 1024);
  context.after(() => interactive.terminate());
  const original = Buffer.from;
  context.mock.method(Buffer, "from", ((value: unknown, ...args: unknown[]) => {
    if (value === large) throw new Error("Oversized input was copied before validation");
    return Reflect.apply(original, Buffer, [value, ...args]);
  }) as typeof Buffer.from);
  await assert.rejects(interactive.write(large), { code: "TERMINAL_INPUT_TOO_LARGE" });
  await assert.rejects(interactive.write("中".repeat(32 * 1024)), { code: "TERMINAL_INPUT_TOO_LARGE" });
  const input = Buffer.from("owned"), delivered: Buffer[] = [];
  const pending = interactive.write(input);
  input.fill(0);
  interactive.attach((event) => { if (event.type === "input") delivered.push(event.data); });
  await pending;
  assert.equal(delivered[0].toString(), "owned");
});

test("interactive delivery remains bounded after the native sink is attached", async () => {
  const interactive = new InteractiveProcessController();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  interactive.attach(() => blocked);
  const accepted = Array.from({ length: 16 }, () => interactive.write(Buffer.alloc(64 * 1024)));
  await assert.rejects(
    () => interactive.write(Buffer.from("overflow")),
    (error: any) => error?.code === "TERMINAL_INPUT_BUFFER_FULL",
  );
  release();
  await Promise.all(accepted);
  interactive.terminate();
});

for (const late of ["resolve", "reject", "never"] as const) {
  test(`interactive termination settles attached controls before a sink can ${late}`, async () => {
    const interactive = new InteractiveProcessController();
    const delivered: string[] = [];
    let release!: () => void, reject!: (error: unknown) => void;
    const blocked = new Promise<void>((resolve, fail) => { release = resolve; reject = fail; });
    interactive.attach((event) => { delivered.push(event.type); return blocked; });
    const first = interactive.write("first"), second = interactive.write("second"), resize = interactive.resize(100, 30), eof = interactive.end();
    assert.equal(interactive.end(), eof);
    const settled = Promise.allSettled([first, second, resize, eof]);
    await Promise.resolve();
    assert.deepEqual(delivered, ["input"]);
    const ended = new Error("terminal ended");
    interactive.terminate(ended);
    interactive.terminate(new Error("duplicate termination"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const results = await Promise.race([settled, new Promise<never>((_resolve, fail) => { timer = setTimeout(() => fail(new Error("Terminated controls did not settle")), 1000); })]);
      assert.deepEqual(results, Array.from({ length: 4 }, () => ({ status: "rejected", reason: ended })));
      if (late === "resolve") release();
      else if (late === "reject") reject(new Error("late sink rejection"));
      await new Promise<void>((done) => setImmediate(done));
      assert.deepEqual(delivered, ["input"], "Queued input, resize and EOF must never reach a terminated sink");
      await assert.rejects(interactive.resize(80, 24), (error) => error === ended);
    } finally { clearTimeout(timer); }
  });
}

test("interactive delivery preserves FIFO and EOF after synchronous and asynchronous failures", async () => {
  const interactive = new InteractiveProcessController();
  const failure = new Error("first write failed");
  const delivered: string[] = [];
  const first = interactive.write("first"), resize = interactive.resize(100, 30), next = interactive.write("next"), eof = interactive.end();
  const settled = Promise.allSettled([first, resize, next, eof]);
  interactive.attach((event) => {
    delivered.push(event.type === "input" ? event.data.toString() : event.type);
    if (delivered.length === 1) throw failure;
    if (event.type === "resize") return Promise.reject(undefined);
  });
  assert.deepEqual(await settled, [{ status: "rejected", reason: failure }, { status: "rejected", reason: undefined }, { status: "fulfilled", value: undefined }, { status: "fulfilled", value: undefined }]);
  assert.deepEqual(delivered, ["first", "resize", "next", "eof"]);
  assert.equal(interactive.end(), eof);
  await assert.rejects(interactive.write("after EOF"), { code: "TERMINAL_INPUT_CLOSED" });
  interactive.terminate();
});

test("termination before the scheduled dispatch does not invoke the attached sink", async () => {
  const interactive = new InteractiveProcessController();
  const pending = interactive.write("queued before attach");
  let calls = 0;
  interactive.attach(() => { calls += 1; });
  const rejected = assert.rejects(pending, { code: "TERMINAL_CLOSED" });
  interactive.terminate();
  await rejected;
  assert.equal(calls, 0);
});

test("EOF can be retried after the bounded event queue drains", async () => {
  const interactive = new InteractiveProcessController();
  const pending = Array.from({ length: 256 }, () => interactive.resize(80, 24));
  await assert.rejects(interactive.end(), { code: "TERMINAL_INPUT_BUFFER_FULL" });
  const delivered: string[] = [];
  interactive.attach((event) => { delivered.push(event.type); });
  await Promise.all(pending);
  await interactive.write("input remains open after rejected EOF");
  const eof = interactive.end();
  assert.equal(interactive.end(), eof);
  await eof;
  assert.deepEqual(delivered, [...Array<string>(256).fill("resize"), "input", "eof"]);
  interactive.terminate();
});

test("report IO failures settle as a crashed outcome", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "posixloom-report-io-"));
  const reportPath = join(fixture, "report-directory");
  try {
    mkdirSync(reportPath);
    const result = await runProcess({
      program: process.execPath,
      args: ["-e", ""],
      cwd: process.cwd(),
      env: { ...process.env } as Record<string, string>,
      timeoutMs: 5000,
      maxOutputBytes: 1024,
      reportPath,
    });
    assert.deepEqual(result.outcome, { kind: "crashed", errorCode: "REPORT_IO_FAILED" });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("StateReport files and fd streams are rejected before they can exceed their own limit", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "posixloom-report-limit-"));
  const reportPath = join(fixture, "oversized.report");
  try {
    writeFileSync(reportPath, Buffer.alloc(2048));
    writeFileSync(`${reportPath}.command`, "secret command");
    const fileResult = await runProcess({
      program: process.execPath,
      args: ["-e", ""],
      cwd: process.cwd(),
      env: { ...process.env } as Record<string, string>,
      timeoutMs: 5000,
      maxOutputBytes: 1024,
      maxReportBytes: 1024,
      reportPath,
    });
    assert.deepEqual(fileResult.outcome, { kind: "crashed", errorCode: "REPORT_IO_FAILED" });
    assert.equal(existsSync(reportPath), false);
    assert.equal(existsSync(`${reportPath}.command`), false);

    const fdResult = await runProcess({
      program: process.execPath,
      args: ["-e", "require('node:fs').writeSync(3,Buffer.alloc(4096))"],
      cwd: process.cwd(),
      env: { ...process.env } as Record<string, string>,
      timeoutMs: 5000,
      maxOutputBytes: 1024,
      maxReportBytes: 1024,
      reportFd: true,
    });
    assert.deepEqual(fdResult.outcome, { kind: "crashed", errorCode: "REPORT_IO_FAILED" });
    assert.equal(fdResult.report.length <= 1024, true);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("StateReport reader rejects hard-linked files", () => {
  const fixture = mkdtempSync(join(tmpdir(), "posixloom-report-link-"));
  const target = join(fixture, "target.txt");
  const reportPath = join(fixture, "report");
  try {
    writeFileSync(target, "sensitive");
    linkSync(target, reportPath);
    const result = readAndRemoveReport(reportPath, Buffer.from("fallback"), 1024);
    assert.equal((result.error as any)?.code, "REPORT_FILE_INVALID");
    assert.equal(result.data.toString(), "fallback");
    assert.equal(existsSync(target), true);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

test("native protocol decoder accepts split length-prefixed frames", () => {
  const encoded = encodeNativeFrame({ protocolVersion: 1, type: "hello" });
  const decoder = new NativeFrameDecoder();
  assert.deepEqual(decoder.push(encoded.subarray(0, 2)), []);
  assert.deepEqual(decoder.push(encoded.subarray(2)), [{ protocolVersion: 1, type: "hello" }]);
  decoder.finish();
});

test("native host request size is validated before spawning the host", async () => {
  await assert.rejects(
    () => runProcess({
      program: process.execPath,
      args: [],
      cwd: process.cwd(),
      env: {},
      timeoutMs: 1000,
      hostPath: "definitely-missing-native-host.exe",
      input: Buffer.alloc(13 * 1024 * 1024),
      maxOutputBytes: 1024,
    }),
    (error: any) => error?.code === "NATIVE_FRAME_TOO_LARGE",
  );
});

test("native event state machine rejects ambiguous or malformed events", () => {
  const validator = new NativeEventValidator();
  assert.throws(() => validator.accept({ protocolVersion: 2, type: "hello", maxFrameBytes: 16 * 1024 * 1024 }), /protocol mismatch/i);
  assert.equal(validator.accept({ protocolVersion: 1, type: "hello", maxFrameBytes: 16 * 1024 * 1024 }).type, "hello");
  assert.throws(() => validator.accept({ protocolVersion: 1, type: "hello", maxFrameBytes: 16 * 1024 * 1024 }), /duplicated|order/);

  const streams = new NativeEventValidator();
  streams.accept({ protocolVersion: 1, type: "hello", maxFrameBytes: 16 * 1024 * 1024 });
  streams.accept({ protocolVersion: 1, type: "started", pid: 123 });
  assert.throws(() => streams.accept({ protocolVersion: 1, type: "stdout", data: "%%%=" }), /Base64/);
  assert.throws(() => streams.accept({ protocolVersion: 1, type: "exit", code: 0, outcome: "unknown" }), /exit event/);
  assert.throws(() => streams.accept({ protocolVersion: 1, type: "mystery" }), /Unknown Native Host event/);
});

const hostPath = join(process.cwd(), "native", "posixloom-host", "target", "debug", process.platform === "win32" ? "posixloom.exe" : "posixloom");

test("native host passes only the explicitly requested environment to its child", { skip: !existsSync(hostPath) }, async (context) => {
  const key = "POSIXLOOM_PARENT_ONLY", previous = process.env[key];
  context.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = "must-not-inherit";
  const env = { ...process.env, POSIXLOOM_CHILD_ONLY: "present" } as Record<string, string>;
  delete env[key];
  const result = await runProcess({
    program: process.execPath, args: ["-e", "console.log(JSON.stringify([process.env.POSIXLOOM_PARENT_ONLY ?? null, process.env.POSIXLOOM_CHILD_ONLY]))"],
    cwd: process.cwd(), env, hostPath, timeoutMs: 5000, maxOutputBytes: 1024,
  });
  assert.deepEqual(result.outcome, { kind: "exited", exitCode: 0 }, result.stderr.toString());
  assert.deepEqual(JSON.parse(result.stdout.toString()), [null, "present"]);
});

test("already-cancelled native execution cannot run a fast command", { skip: process.platform !== "win32" || !existsSync(hostPath) }, async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await runProcess({
    program: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
    args: ["/d", "/c", "echo must-not-run"], cwd: process.cwd(), env: { ...process.env } as Record<string, string>,
    hostPath, timeoutMs: 5000, maxOutputBytes: 1024, signal: controller.signal,
  });
  assert.deepEqual(result.outcome, { kind: "cancelled" });
  assert.equal(result.stdout.length, 0);
});

test("native watchdog accepts the largest request timeout without timer overflow", { skip: !existsSync(hostPath) }, async () => {
  const result = await runProcess({
    program: process.execPath, args: ["-e", "setTimeout(() => console.log('completed'), 50)"],
    cwd: process.cwd(), env: { ...process.env } as Record<string, string>,
    hostPath, timeoutMs: 2147483647, cancelGraceMs: 100, maxOutputBytes: 1024,
  });
  assert.deepEqual(result.outcome, { kind: "exited", exitCode: 0 });
  assert.equal(result.stdout.toString().trim(), "completed");
});

test("native host preserves exact argv including spaces", { skip: !existsSync(hostPath) }, async () => {
  const result = await runProcess({
    program: process.execPath,
    args: ["-p", "process.argv.at(1)", "a b"],
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
    timeoutMs: 5000,
    cancelGraceMs: 1000,
    hostPath,
    maxOutputBytes: 1024,
  });
  assert.deepEqual(result.outcome, { kind: "exited", exitCode: 0 });
  assert.equal(result.stdout.toString().trim(), "a b");
});

test("native host owns timeout and terminates the whole process tree", { skip: !existsSync(hostPath) }, async () => {
  const script = "const{spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setTimeout(()=>{},10000)']);console.log(c.pid);setTimeout(()=>{},10000)";
  const result = await runProcess({
    program: process.execPath,
    args: ["-e", script],
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
    timeoutMs: 500,
    cancelGraceMs: 1000,
    hostPath,
    maxOutputBytes: 1024,
  });
  assert.deepEqual(result.outcome, { kind: "timed-out" });
  const descendantPid = Number(result.stdout.toString().trim());
  assert.equal(Number.isInteger(descendantPid), true);
  assert.throws(() => process.kill(descendantPid, 0));
});

test("native host handles cooperative cancellation", { skip: !existsSync(hostPath) }, async () => {
  const controller = new AbortController();
  const pending = runProcess({
    program: process.execPath,
    args: ["-e", "setTimeout(()=>{},10000)"],
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
    timeoutMs: 2147483647,
    cancelGraceMs: 1000,
    hostPath,
    signal: controller.signal,
    maxOutputBytes: 1024,
  });
  setTimeout(() => controller.abort(), 100);
  assert.deepEqual((await pending).outcome, { kind: "cancelled" });
});

test("native host ConPTY accepts interactive input and resize events", { skip: process.platform !== "win32" || !existsSync(hostPath) }, async () => {
  const interactive = new InteractiveProcessController();
  const pending = runProcess({
    program: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
    args: ["/d", "/q"],
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
    timeoutMs: 5000,
    cancelGraceMs: 1000,
    hostPath,
    terminal: { columns: 80, rows: 24 },
    interactive,
    maxOutputBytes: 1024 * 1024,
  });
  await interactive.resize(100, 30);
  await interactive.write("echo POSIXLOOM_CONPTY_OK\r\nexit\r\n");
  const result = await pending;
  assert.deepEqual(result.outcome, { kind: "exited", exitCode: 0 });
  assert.equal(result.stdout.includes(Buffer.from("POSIXLOOM_CONPTY_OK")), true);
  assert.equal(result.stderr.length, 0);
  assert.equal(result.stdout.includes(Buffer.from("\u001b[")), true);
});
