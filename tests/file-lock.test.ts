import assert from "node:assert/strict";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { acquireFileLock, type FileLock, type FileLockOptions } from "../src/core/file-lock.js";

function fixture(context: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "posixloom-file-lock-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const options: FileLockOptions = {
  isStale: () => false,
  readLegacy: JSON.parse,
  busyError: () => Object.assign(new Error("Lock is busy"), { code: "BUSY" }),
  unsafeError: () => Object.assign(new Error("Unsafe lock storage"), { code: "UNSAFE" }),
};
const busy = (error: unknown) => (error as NodeJS.ErrnoException).code === "BUSY";
const unsafe = (error: unknown) => (error as NodeJS.ErrnoException).code === "UNSAFE";

test("file locks reject contenders, refresh their owner and release idempotently", (context) => {
  const path = join(fixture(context), ".lock");
  const lock = acquireFileLock(path, options);
  const owner = join(path, readdirSync(path)[0]);
  const old = new Date(Date.now() - 60_000);
  utimesSync(owner, old, old);
  lock.refresh();
  assert.ok(statSync(owner).mtimeMs > old.getTime() + 30_000);
  assert.throws(() => acquireFileLock(path, options), busy);
  lock.release(); lock.release(); lock.refresh();
  assert.throws(() => lstatSync(path), { code: "ENOENT" });
  acquireFileLock(path, options).release();
});

for (const legacy of [false, true]) {
  test(`a delayed stale ${legacy ? "legacy" : "directory"} lock remover cannot delete a replacement`, (context) => {
    const path = join(fixture(context), ".lock");
    let first: FileLock | undefined;
    if (legacy) writeFileSync(path, JSON.stringify({ pid: process.pid, token: "legacy" }));
    else first = acquireFileLock(path, options);
    let replacement: FileLock | undefined;
    assert.throws(() => acquireFileLock(path, {
      ...options,
      isStale: () => {
        // Pause the old contender at its stale decision while another owner wins.
        if (first) first.release(); else unlinkSync(path);
        replacement = acquireFileLock(path, options);
        return true;
      },
    }), busy);
    assert.ok(replacement);
    assert.throws(() => acquireFileLock(path, options), busy);
    first?.release();
    assert.throws(() => acquireFileLock(path, options), busy);
    replacement.release();
    assert.throws(() => lstatSync(path), { code: "ENOENT" });
  });
}

test("file locks reclaim abandoned empty directories and stale ownership", (context) => {
  const path = join(fixture(context), ".lock");
  mkdirSync(path);
  const first = acquireFileLock(path, options);
  const replacement = acquireFileLock(path, { ...options, isStale: () => true });
  first.release();
  assert.throws(() => acquireFileLock(path, options), busy);
  replacement.release();
  writeFileSync(path, JSON.stringify({ pid: process.pid, token: "legacy" }));
  acquireFileLock(path, { ...options, isStale: () => true }).release();
});

test("file locks reject linked ownership and malformed directories", (context) => {
  const root = fixture(context);
  const path = join(root, ".lock");
  const lock = acquireFileLock(path, options);
  const owner = join(path, readdirSync(path)[0]);
  const hardlink = join(root, "linked-owner");
  linkSync(owner, hardlink);
  assert.throws(() => acquireFileLock(path, options), unsafe);
  unlinkSync(hardlink); lock.release();
  const target = join(root, "target");
  mkdirSync(target); writeFileSync(join(target, "sentinel"), "keep");
  symlinkSync(target, path, "junction");
  assert.throws(() => acquireFileLock(path, options), unsafe);
  unlinkSync(path);
  mkdirSync(path); writeFileSync(join(path, "unrecognized"), "keep");
  assert.throws(() => acquireFileLock(path, options), busy);
  assert.equal(readdirSync(path)[0], "unrecognized");
});
