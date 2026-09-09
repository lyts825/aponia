import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readTraceEvents, traceFilePath } from "../src/core/trace.js";

test("persisted trace reader returns only the requested JSONL tail", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "posixloom-trace-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "logs"), { recursive: true });
  const events = Array.from({ length: 100 }, (_, index) => ({ timestamp: new Date(index * 1000).toISOString(), index }));
  await writeFile(traceFilePath(root), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");

  const tail = await readTraceEvents(root, 3);
  assert.deepEqual(tail.map((event) => event.index), [97, 98, 99]);
});

test("persisted trace reader reports malformed tail entries", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "posixloom-trace-invalid-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "logs"), { recursive: true });
  await writeFile(traceFilePath(root), "{not-json}\n", "utf8");
  await assert.rejects(readTraceEvents(root, 1), (error: any) => error?.code === "TRACE_FILE_INVALID");
});

for (const change of ["rotation", "append", "continuous-rotation"] as const) {
  test(`persisted trace snapshots handle ${change} without duplicate events or false corruption`, () => {
    // Control the read/rotation boundary without sharing filesystem mocks with other tests.
    const source = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      import { RotatingTraceWriter } from ${JSON.stringify(new URL("../src/core/trace-writer.js", import.meta.url).href)};
      import { readTraceEvents, traceFilePath } from ${JSON.stringify(new URL("../src/core/trace.js", import.meta.url).href)};
      const root = await fs.mkdtemp(join(tmpdir(), 'posixloom-trace-snapshot-'));
      await fs.mkdir(join(root, 'logs'));
      const path = traceFilePath(root), originalOpen = fs.open;
      const change = ${JSON.stringify(change)};
      const writer = new RotatingTraceWriter(path, {traceMaxFileBytes:128,traceRetainedFiles:1,traceFlushIntervalMs:60000});
      const line = index => JSON.stringify({timestamp:new Date(index * 1000).toISOString(),index,padding:'x'.repeat(40)}) + '\\n';
      let reads = 0, nextIndex = 2;
      try {
        writer.enqueue(line(0)); await writer.flush();
        if (change === 'append') await fs.appendFile(path, line(1).slice(0, 30));
        else { writer.enqueue(line(1)); await writer.flush(); }
        const names = (await fs.readdir(join(root, 'logs'))).sort();
        fs.open = async (target, ...args) => {
          const handle = await originalOpen(target, ...args);
          if (String(target) === path) {
            const read = handle.read.bind(handle);
            handle.read = async (...values) => {
              const result = await read(...values);
              reads++;
              if (change === 'continuous-rotation' || reads === 1) {
                if (change === 'append') await fs.appendFile(path, line(1).slice(30));
                else { writer.enqueue(line(nextIndex++)); await writer.flush(); }
              }
              return result;
            };
          }
          return handle;
        };
        syncBuiltinESMExports();
        if (change === 'continuous-rotation') {
          await assert.rejects(readTraceEvents(root, 2), {code:'TRACE_READ_BUSY'});
          assert.equal(reads, 3, 'A constantly changing file must stop after bounded retries');
        } else {
          const events = await readTraceEvents(root, 2);
          assert.deepEqual(events.map(event => event.index), change === 'append' ? [0,1] : [1,2]);
          assert.equal(reads, 2, 'The changed snapshot is discarded before returning any events');
        }
        assert.deepEqual((await fs.readdir(join(root, 'logs'))).sort(), names, 'Rotation keeps the same names, so file identity must be checked');
      } finally {
        fs.open = originalOpen; syncBuiltinESMExports();
        await writer.close(); await fs.rm(root, {recursive:true,force:true});
      }
    `;
    const probe = spawnSync(process.execPath, ["--input-type=module", "-e", source], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    assert.equal(probe.status, 0, probe.stderr || String(probe.error));
  });
}

test("persisted trace reads leave missing directories and existing files unchanged", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "posixloom-trace-readonly-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await readTraceEvents(root), []);
  assert.deepEqual(await readdir(root), []);
  await mkdir(join(root, "logs"));
  const event = { timestamp: "2026-01-01T00:00:00.000Z", index: 1 };
  await writeFile(traceFilePath(root), `${JSON.stringify(event)}\n`);
  assert.deepEqual(await readTraceEvents(root), [event]);
  assert.deepEqual(await readdir(root), ["logs"]);
  assert.deepEqual(await readdir(join(root, "logs")), ["posixloom-trace.jsonl"]);
});
