import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InteractiveProcessController, runProcess } from "../src/core/process.js";
import { PosixLoomService } from "../src/core/service.js";
import { runtimeFixture } from "./helpers/runtime-fixture.js";

const windows = process.platform === "win32";
const hostPath = join(process.cwd(), "native", "posixloom-host", "target", "debug", windows ? "posixloom.exe" : "posixloom");
const nativeOptions = () => ({ program: process.execPath, cwd: process.cwd(), env: { ...process.env } as Record<string, string>, hostPath, timeoutMs: 5000, maxOutputBytes: 1024 });

for (const grace of [0, 1]) test(`Node cancellation with ${grace} ms grace waits for detached descendants`, { skip: !windows }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "posixloom-zero-grace-"));
  const pidPath = join(root, "descendant.pid"), marker = join(root, "writes.txt");
  context.after(async () => {
    if (existsSync(pidPath)) {
      const pid = Number(readFileSync(pidPath, "utf8"));
      assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
      try { process.kill(pid); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const descendant = "const fs=require('fs');fs.writeFileSync(process.argv[1],'ready');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),25)";
  const parent = `const fs=require('fs');const child=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)},process.argv[2]],{detached:true,stdio:'ignore',windowsHide:true});fs.writeFileSync(process.argv[1],String(child.pid));const ready=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(ready);console.log('ready')}},10);setInterval(()=>{},1000)`;
  const controller = new AbortController();
  const result = await runProcess({ ...nativeOptions(), hostPath: undefined, args: ["-e", parent, pidPath, marker], cwd: root, cancelGraceMs: grace,
    signal: controller.signal, onOutput() { controller.abort(); },
  });
  assert.deepEqual(result.outcome, { kind: "cancelled" });
  const pid = Number(readFileSync(pidPath, "utf8"));
  assert.throws(() => process.kill(pid, 0), (error: any) => error.code === "ESRCH");
  const writes = readFileSync(marker, "utf8");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(readFileSync(marker, "utf8"), writes);
});

for (const reader of ["cat", "read"] as const) for (const input of ["", "partial"]) test(`Shell terminal EOF completes ${reader} with ${input ? "partial" : "empty"} input and commits state`, { skip: !windows }, async (context) => {
  const { runtime } = await runtimeFixture(context);
  if (!runtime.findBash()) { context.skip("Bash is unavailable"); return; }
  const service = new PosixLoomService(runtime), sessionId = service.createSession();
  const interactive = new InteractiveProcessController();
  let sent = false;
  let startupOutput = "";
  // The shared MSYS namespace can be queued behind other integration files.
  // This verifies EOF behavior; use the normal execution deadline so queueing
  // cannot consume a special five-second limit before READY is emitted.
  const result = await service.execute({ sessionId, terminal: { columns: 80, rows: 24 }, interactive,
    raw: `printf 'READY'; ${reader === "cat" ? "cat" : "read -r VALUE; printf 'READ:%s:%s' \"$?\" \"$VALUE\""}; printf 'DONE'; export POSIXLOOM_EOF_DONE=yes`,
  }, { async onOutput(event) {
    if (!sent) startupOutput += event.data.toString();
    if (!sent && startupOutput.includes("READY")) {
      sent = true;
      if (input) await interactive.write(input);
      await interactive.end();
    }
  } });
  assert.deepEqual(result.command, { kind: "exited", exitCode: 0 }, result.stderr.toString());
  assert.equal(sent, true);
  assert.match(result.stdout.toString(), /DONE/);
  if (reader === "read") assert.ok(result.stdout.includes(Buffer.from(`READ:1:${input}DONE`)));
  else if (input) assert.match(result.stdout.toString(), /partial/);
  assert.equal(result.state.kind, "committed");
  assert.equal(service.sessionSnapshot(sessionId).exportedEnv.POSIXLOOM_EOF_DONE, "yes");
});

test("native Windows terminals retain Ctrl+Z as the default EOF indication", { skip: !windows }, async () => {
  const interactive = new InteractiveProcessController();
  let sent = false;
  let startupOutput = "";
  const result = await runProcess({ ...nativeOptions(), terminal: { columns: 80, rows: 24 }, interactive,
    args: ["-e", "process.stdin.setRawMode(true);process.stdin.once('data',data=>{console.log('BYTE='+data[0]);process.exit(0)});console.log('READY')"],
    async onOutput(event) {
      if (!sent) startupOutput += event.data.toString();
      if (!sent && startupOutput.includes("READY")) { sent = true; await interactive.end(); }
    },
  });
  assert.equal(sent, true);
  assert.deepEqual(result.outcome, { kind: "exited", exitCode: 0 });
  assert.match(result.stdout.toString(), /BYTE=26/);
});

test("native pipe input failure cannot report success after an early child exit", { skip: !existsSync(hostPath) }, async () => {
  const result = await runProcess({ ...nativeOptions(), args: ["-e", "process.exit(0)"], input: Buffer.alloc(8 * 1024 * 1024) });
  assert.deepEqual(result.outcome, { kind: "crashed", errorCode: "NATIVE_HOST_PROCESS_FAILED" });
});

test("native pipe input retains complete binary payloads and EOF", { skip: !existsSync(hostPath) }, async () => {
  const input = Buffer.alloc(2 * 1024 * 1024);
  for (let index = 0; index < input.length; index++) input[index] = index % 256;
  const result = await runProcess({ ...nativeOptions(), input,
    args: ["-e", "const hash=require('crypto').createHash('sha256');process.stdin.on('data',data=>hash.update(data));process.stdin.on('end',()=>console.log(hash.digest('hex')))"],
  });
  assert.deepEqual(result.outcome, { kind: "exited", exitCode: 0 });
  assert.equal(result.stdout.toString().trim(), createHash("sha256").update(input).digest("hex"));
});

test("native Unix pipe input failure stops a child that closes stdin but keeps running", { skip: windows || !existsSync(hostPath) }, async () => {
  const result = await runProcess({ ...nativeOptions(), timeoutMs: 2000, input: Buffer.alloc(8 * 1024 * 1024),
    args: ["-e", "require('fs').closeSync(0);setInterval(()=>{},1000)"],
  });
  assert.deepEqual(result.outcome, { kind: "crashed", errorCode: "NATIVE_HOST_PROCESS_FAILED" });
});

for (const outcome of ["cancelled", "timed-out"] as const) test(`native stdin teardown preserves ${outcome}`, { skip: !existsSync(hostPath) }, async () => {
  const controller = new AbortController();
  const result = await runProcess({ ...nativeOptions(), args: ["-e", "console.log('READY');setInterval(()=>{},1000)"], input: Buffer.alloc(8 * 1024 * 1024),
    timeoutMs: outcome === "timed-out" ? 1000 : 5000, signal: controller.signal,
    onOutput() { if (outcome === "cancelled") controller.abort(); },
  });
  assert.deepEqual(result.outcome, { kind: outcome });
});
