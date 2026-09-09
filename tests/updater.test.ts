import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { RuntimeManager } from "../src/core/runtime.js";
import { canonicalJson, compareRuntimeRelease, compareSemver, resolveUpdateResource, RuntimeUpdater, verifyUpdateFeed, type RuntimeUpdateFeed } from "../src/core/updater.js";
import type { RuntimeComponentManifest, RuntimeManifest } from "../src/core/types.js";
import { deferred, runtimeFixture } from "./helpers/runtime-fixture.js";
import { acquireUpdateLock } from "../src/core/update/lock.js";

function sha256(contents: Buffer | string): string {
  return createHash("sha256").update(contents).digest("hex");
}

function treeSha256(entries: Array<[string, Buffer]>): string {
  return sha256(entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([name, contents]) => `${name}\0${sha256(contents)}\n`).join(""));
}

function writeReleaseFixture(root: string, runtimeId: string, runtimeSemver = "1.0.0"): void {
  const definitions = [
    ["node", "node", "node/node.exe"], ["msys2", "msys", "msys/usr/bin/bash.exe"],
    ["mingit", "native/mingit", "native/mingit/cmd/git.exe"], ["ripgrep", "native/rg", "native/rg/rg.exe"],
    ["posixloom", "native/posixloom-host", "native/posixloom-host/posixloom.exe"], ["shims", "shims", "shims/node"],
  ];
  const components: RuntimeComponentManifest[] = [];
  for (const [id, componentRoot, entrypoint] of definitions) {
    const target = join(root, entrypoint);
    mkdirSync(join(target, ".."), { recursive: true });
    const contents = Buffer.from(`${id}-fixture`);
    writeFileSync(target, contents);
    const entries: Array<[string, Buffer]> = [[entrypoint.slice(componentRoot.length + 1), contents]];
    if (id === "shims") {
      for (const name of ["git", "rg"]) {
        const bytes = Buffer.from(`${name}-fixture`);
        writeFileSync(join(root, "shims", name), bytes); entries.push([name, bytes]);
      }
    }
    components.push({ id, version: "fixture", root: componentRoot, entrypoint, sha256: sha256(contents), treeSha256: treeSha256(entries), fileCount: entries.length });
  }
  mkdirSync(join(root, "licenses"));
  writeFileSync(join(root, "licenses", "NOTICE.txt"), "fixture licenses");
  writeFileSync(join(root, "SBOM.spdx.json"), JSON.stringify({ spdxVersion: "SPDX-2.3", packages: [] }));
  writeFileSync(join(root, "manifest.json"), JSON.stringify({ manifestVersion: 1, runtimeId, runtimeSemver, mode: "release", required: definitions.map(([id]) => id), components, licenses: ["licenses/NOTICE.txt"], sourceLockSha256: "ab".repeat(32), sbom: "SBOM.spdx.json" }));
}

/** Exercise the same alias shape returned by %TEMP% on Windows CI runners. */
function shortPath(path: string): string {
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public static class ShortPath { [DllImport(\"kernel32.dll\", CharSet=CharSet.Unicode, SetLastError=true)] public static extern uint GetShortPathName(string path, StringBuilder output, uint length); }'",
    "$buffer = [System.Text.StringBuilder]::new(32768)",
    "$size = [ShortPath]::GetShortPathName($env:POSIXLOOM_TEST_LONG_PATH, $buffer, $buffer.Capacity)",
    "if ($size -eq 0 -or $size -ge $buffer.Capacity) { throw 'GetShortPathName failed' }",
    "$buffer.ToString()",
  ].join("; ")], { encoding: "utf8", windowsHide: true, env: { ...process.env, POSIXLOOM_TEST_LONG_PATH: path } }).trim();
}

test("update feed signatures cover canonical signed metadata", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const feed: RuntimeUpdateFeed = {
    feedVersion: 1,
    signed: { channel: "stable", generatedAt: new Date(0).toISOString(), runtimes: [] },
    signatures: [],
  };
  feed.signatures.push({
    keyId: "test",
    algorithm: "ed25519",
    value: sign(null, Buffer.from(canonicalJson(feed.signed)), privateKey).toString("base64"),
  });
  const keys = { test: publicKey.export({ format: "pem", type: "spki" }).toString() };
  assert.doesNotThrow(() => verifyUpdateFeed(feed, "stable", true, keys));
  feed.signed.channel = "modified";
  assert.throws(() => verifyUpdateFeed(feed, "modified", true, keys), /valid signature/);
});

test("update feed rejects malformed Runtime release records", () => {
  const feed = {
    feedVersion: 1,
    signed: { channel: "stable", generatedAt: new Date(0).toISOString(), runtimes: [{ runtimeId: "../../escape" }] },
    signatures: [],
  } as unknown as RuntimeUpdateFeed;
  assert.throws(() => verifyUpdateFeed(feed, "stable", false, {}), /invalid Runtime release/);
});

test("update feed rejects malformed signatures with structured errors", () => {
  const feed = {
    feedVersion: 1,
    signed: { channel: "stable", generatedAt: new Date(0).toISOString(), runtimes: [] },
    signatures: [null],
  } as unknown as RuntimeUpdateFeed;
  assert.throws(() => verifyUpdateFeed(feed, "stable", true, {}), /no valid signature/);
  assert.throws(() => verifyUpdateFeed(null as unknown as RuntimeUpdateFeed, "stable", false, {}), /schema is invalid/);
});

test("semantic version comparison keeps stable releases above prereleases", () => {
  assert.equal(compareSemver("1.2.0", "1.1.9") > 0, true);
  assert.equal(compareSemver("1.2.0", "1.2.0-rc.1") > 0, true);
  assert.equal(compareSemver("1.2.0-rc.2", "1.2.0-rc.1") > 0, true);
  assert.equal(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.beta") < 0, true);
  assert.equal(compareSemver("1.0.0-beta.11", "1.0.0-rc.1") < 0, true);
  assert.equal(compareSemver("9007199254740993.0.0", "9007199254740992.0.0") > 0, true);
  assert.equal(compareSemver("1.2.3-trailing", "1.2.3-trailing-junk") < 0, true);
  assert.equal(compareSemver("1.2.3garbage", "1.2.3") < 0, true);
});

test("Runtime update sequence orders environment rebuilds within one core version", () => {
  assert.equal(compareRuntimeRelease({ runtimeSemver: "1.2.3", updateSequence: 11 }, { runtimeSemver: "1.2.3", updateSequence: 10 }) > 0, true);
  assert.equal(compareRuntimeRelease({ runtimeSemver: "1.2.4", updateSequence: 1 }, { runtimeSemver: "1.2.3", updateSequence: 999 }) > 0, true);
  assert.equal(compareRuntimeRelease({ runtimeSemver: "1.2.3" }, { runtimeSemver: "1.2.3", updateSequence: 1 }) < 0, true);
});

test("relative update archives resolve beside a Windows local feed", { skip: process.platform !== "win32" }, () => {
  assert.equal(resolveUpdateResource("D:\\updates\\stable\\feed.json", "runtime.zip"), "D:\\updates\\stable\\runtime.zip");
  assert.equal(resolveUpdateResource("https://updates.example.test/stable/feed.json", "runtime.zip"), "https://updates.example.test/stable/runtime.zip");
});

test("release Runtime update checks cannot disable signature verification", async (context) => {
  const runtime = await RuntimeManager.create(process.cwd());
  context.after(() => runtime.close());
  runtime.snapshot.manifest.mode = "release";
  runtime.config.runtime.updates.feedUrl = "unused.json";
  runtime.config.runtime.updates.requireSignature = false;
  await assert.rejects(
    () => new RuntimeUpdater(runtime).check({ force: true }),
    (error: any) => error?.code === "UPDATE_SIGNATURE_REQUIRED",
  );
  runtime.snapshot.manifest.mode = "development";
  (runtime.snapshot as any).source = "data";
  await assert.rejects(
    () => new RuntimeUpdater(runtime).check({ force: true }),
    (error: any) => error?.code === "UPDATE_SIGNATURE_REQUIRED",
  );
});

test("Runtime selection restores the prior pointer when update state commit fails", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "posixloom-update-transaction-"));
  const dataRoot = join(fixture, "data");
  const previousDataRoot = process.env.POSIXLOOM_DATA_ROOT;
  const runtimes: RuntimeManager[] = [];
  try {
    process.env.POSIXLOOM_DATA_ROOT = dataRoot;
    const runtime = await RuntimeManager.create(process.cwd());
    runtimes.push(runtime);
    const pointer = join(dataRoot, "runtime", "current");
    mkdirSync(join(dataRoot, "runtime"), { recursive: true });
    writeFileSync(pointer, "runtime-old");
    mkdirSync(join(dataRoot, "updates", "state.json"), { recursive: true });
    const updater = new RuntimeUpdater(runtime) as any;

    await assert.rejects(
      () => updater.commitSelection("runtime-new", { history: [] }),
      (error: any) => error?.code === "UPDATE_STATE_COMMIT_FAILED",
    );
    assert.equal(readFileSync(pointer, "utf8"), "runtime-old");
  } finally {
    await Promise.all(runtimes.map((runtime) => runtime.close()));
    if (previousDataRoot === undefined) delete process.env.POSIXLOOM_DATA_ROOT;
    else process.env.POSIXLOOM_DATA_ROOT = previousDataRoot;
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("concurrent update checks coordinate live state file readers with atomic writers", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const statePath = join(runtime.config.dataRoot, "updates", "state.json");
  const feedPath = join(root, "feed.json");
  writeFileSync(feedPath, JSON.stringify({ feedVersion: 1, signed: { channel: "stable", generatedAt: new Date().toISOString(), runtimes: [] }, signatures: [] }));
  Object.assign(runtime.config.runtime.updates, { enabled: true, feedUrl: feedPath, requireSignature: false });
  const updater = new RuntimeUpdater(runtime);
  await updater.check({ force: true });
  const entered = deferred(), release = deferred();
  const readFile = fs.readFile;
  let armed = true;
  const reader = context.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
    if (armed && args[0] === statePath) {
      armed = false;
      const handle = await fs.open(statePath, "r");
      try {
        const contents = await handle.readFile(args[1]);
        entered.resolve();
        await release.promise;
        return contents;
      } finally { await handle.close(); }
    }
    return readFile(...args);
  });
  syncBuiltinESMExports();
  const first = updater.check({ force: true });
  let second: Promise<unknown> | undefined;
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail("Reader did not reach its barrier"))]);
    let settled = false;
    second = new RuntimeUpdater(runtime).check({ force: true }).finally(() => { settled = true; });
    void second.catch(() => undefined);
    await delay(100);
    assert.equal(settled, false, "The second check must wait for the live read handle to close");
    release.resolve();
    assert.deepEqual(await Promise.all([first, second]), [{ status: "up-to-date" }, { status: "up-to-date" }]);
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")).history, []);
    assert.equal(existsSync(join(runtime.config.dataRoot, "updates", "update.lock")), false);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
    reader.mock.restore();
    syncBuiltinESMExports();
  }
});

test("update metadata waits expire without stealing an active transaction lock", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  Object.assign(runtime.config.runtime.updates, { enabled: true, feedUrl: join(root, "feed.json"), requireSignature: false });
  const lockPath = join(runtime.config.dataRoot, "updates", "update.lock");
  const held = await acquireUpdateLock(lockPath);
  const owner = readdirSync(lockPath);
  let clock = 0;
  const now = context.mock.method(performance, "now", () => clock += 30_000);
  try {
    await assert.rejects(new RuntimeUpdater(runtime).check({ force: true }), { code: "UPDATE_ALREADY_RUNNING" });
    assert.deepEqual(readdirSync(lockPath), owner);
  } finally { now.mock.restore(); await held.release(); }
  writeFileSync(join(root, "feed.json"), "{");
  await assert.rejects(new RuntimeUpdater(runtime).check({ force: true }), { code: "UPDATE_FEED_INVALID" });
  assert.equal(existsSync(lockPath), false, "Failed checks must release their metadata transaction");
});

for (const outcome of ["success", "failure"] as const) {
  test(`delayed update-check ${outcome} preserves a concurrent rollback selection`, async (context) => {
    const { runtime: initial, root } = await runtimeFixture(context);
    await initial.close();
    const dataRoot = join(root, "data");
    writeReleaseFixture(join(dataRoot, "runtime", "versions", "runtime-new"), "runtime-new");
    mkdirSync(join(root, "runtime", "versions", "runtime-dev"), { recursive: true });
    writeFileSync(join(root, "runtime", "current"), "runtime-dev");
    writeFileSync(join(root, "runtime", "versions", "runtime-dev", "manifest.json"), JSON.stringify({ manifestVersion: 1, runtimeId: "runtime-dev", runtimeSemver: "0.1.0-dev", mode: "development", required: [] }));
    const pointer = join(dataRoot, "runtime", "current");
    const statePath = join(dataRoot, "updates", "state.json");
    writeFileSync(pointer, "runtime-new");
    writeFileSync(statePath, JSON.stringify({ active: { runtimeId: "runtime-new", source: "data" }, history: [{ runtimeId: "runtime-dev", source: "development" }] }));
    const previousDataRoot = process.env.POSIXLOOM_DATA_ROOT;
    let runtime: RuntimeManager;
    process.env.POSIXLOOM_DATA_ROOT = dataRoot;
    try { runtime = await RuntimeManager.create(root); }
    finally {
      if (previousDataRoot === undefined) delete process.env.POSIXLOOM_DATA_ROOT;
      else process.env.POSIXLOOM_DATA_ROOT = previousDataRoot;
    }
    const requested = deferred<ServerResponse>();
    const server = createServer((_request, response) => requested.resolve(response));
    let response: ServerResponse | undefined;
    let checking: Promise<any> | undefined;
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const feed: RuntimeUpdateFeed = { feedVersion: 1, signed: { channel: "stable", generatedAt: new Date().toISOString(), runtimes: [] }, signatures: [] };
      feed.signatures.push({ keyId: "test", algorithm: "ed25519", value: sign(null, Buffer.from(canonicalJson(feed.signed)), privateKey).toString("base64") });
      Object.assign(runtime.config.runtime.updates, { enabled: true, feedUrl: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/feed.json`, trustedKeys: { test: publicKey.export({ format: "pem", type: "spki" }).toString() } });
      const updater = new RuntimeUpdater(runtime);
      checking = updater.check({ force: true }).then((result) => ({ result }), (error: unknown) => ({ error }));
      response = await requested.promise;
      assert.equal((await updater.rollback()).runtimeId, "runtime-dev");
      const committed = JSON.parse(readFileSync(statePath, "utf8"));
      assert.deepEqual(committed.history, [{ runtimeId: "runtime-new", source: "data" }]);
      response.end(outcome === "success" ? JSON.stringify(feed) : "{");
      const checked = await checking;
      if (outcome === "success") assert.equal(checked.result.status, "up-to-date");
      else assert.equal(checked.error.code, "UPDATE_FEED_INVALID");
      const recorded = JSON.parse(readFileSync(statePath, "utf8"));
      assert.deepEqual(recorded.active, committed.active);
      assert.deepEqual(recorded.history, committed.history);
      assert.equal(existsSync(pointer), false);
      if (outcome === "success") assert.ok(Number.isFinite(Date.parse(recorded.lastCheckedAt)));
      else assert.match(recorded.lastError, /not valid JSON/);
    } finally {
      response?.end("{}");
      await checking;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await runtime.close();
    }
  });
}

test("rollback uses committed selections across repeated calls without restarting", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const original = { runtimeId: runtime.snapshot.runtimeId, source: "development" as const };
  const installed = { runtimeId: "runtime-new", source: "data" as const };
  mkdirSync(join(root, "runtime", "versions", original.runtimeId), { recursive: true });
  writeFileSync(join(root, "runtime", "current"), original.runtimeId);
  writeFileSync(join(root, "runtime", "versions", original.runtimeId, "manifest.json"), JSON.stringify(runtime.snapshot.manifest));
  writeReleaseFixture(join(runtime.config.dataRoot, "runtime", "versions", installed.runtimeId), installed.runtimeId);
  const pointer = join(runtime.config.dataRoot, "runtime", "current");
  const statePath = join(runtime.config.dataRoot, "updates", "state.json");
  // Another updater has selected a release while this process still runs the development snapshot.
  writeFileSync(pointer, installed.runtimeId);
  writeFileSync(statePath, JSON.stringify({ active: installed, history: [original] }));
  const updater = new RuntimeUpdater(runtime);
  for (const expected of [original, installed, original]) {
    const previous = JSON.parse(readFileSync(statePath, "utf8")).active;
    assert.equal((await updater.rollback()).runtimeId, expected.runtimeId);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.deepEqual(state.active, expected);
    assert.deepEqual(state.history, [previous]);
    if (expected.source === "data") assert.equal(readFileSync(pointer, "utf8"), expected.runtimeId);
    else assert.equal(existsSync(pointer), false);
    assert.equal(runtime.snapshot.runtimeId, original.runtimeId);
  }
});

for (const source of ["data", "bundled"] as const) {
  test(`rollback follows a changed ${source} pointer when saved active metadata is stale`, async (context) => {
    const { runtime, root } = await runtimeFixture(context);
    const prior = { runtimeId: "runtime-prior", source: "data" as const };
    const selected = { runtimeId: "runtime-current", source };
    writeReleaseFixture(join(runtime.config.dataRoot, "runtime", "versions", prior.runtimeId), prior.runtimeId);
    const selectedRoot = source === "data" ? runtime.config.dataRoot : root;
    writeReleaseFixture(join(selectedRoot, "runtime", "versions", selected.runtimeId), selected.runtimeId);
    writeFileSync(join(selectedRoot, "runtime", "current"), selected.runtimeId);
    const statePath = join(runtime.config.dataRoot, "updates", "state.json");
    writeFileSync(statePath, JSON.stringify({ active: { runtimeId: runtime.snapshot.runtimeId, source: runtime.snapshot.source }, history: [prior] }));
    const updater = new RuntimeUpdater(runtime);
    assert.equal((await updater.rollback()).runtimeId, prior.runtimeId);
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")).history, [selected]);
    assert.equal((await updater.rollback()).runtimeId, selected.runtimeId);
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")).active, selected);
    const dataPointer = join(runtime.config.dataRoot, "runtime", "current");
    if (source === "data") assert.equal(readFileSync(dataPointer, "utf8"), selected.runtimeId);
    else assert.equal(existsSync(dataPointer), false);
  });
}

test("successive signed updates preserve history and never downgrade a pending selection", { skip: process.platform !== "win32" }, async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const original = { runtimeId: runtime.snapshot.runtimeId, source: "development" as const };
  const pointer = join(runtime.config.dataRoot, "runtime", "current");
  const statePath = join(runtime.config.dataRoot, "updates", "state.json");
  const feedPath = join(root, "feed.json");
  const archive = join(root, "runtime.zip");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publish = (feed: RuntimeUpdateFeed) => {
    feed.signatures = [{ keyId: "test", algorithm: "ed25519", value: sign(null, Buffer.from(canonicalJson(feed.signed)), privateKey).toString("base64") }];
    writeFileSync(feedPath, JSON.stringify(feed));
  };
  const feeds: RuntimeUpdateFeed[] = [];
  Object.assign(runtime.config.runtime.updates, { enabled: true, feedUrl: feedPath, requireSignature: true, trustedKeys: { test: publicKey.export({ format: "pem", type: "spki" }).toString() } });
  const updater = new RuntimeUpdater(runtime);
  let previous = original.runtimeId;
  for (const version of ["1.0.0", "2.0.0"]) {
    const runtimeId = `runtime-${version}`;
    const candidate = join(root, runtimeId);
    writeReleaseFixture(candidate, runtimeId, version);
    const updateSequence = version === "2.0.0" ? 2 : 0;
    const manifestPath = join(candidate, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), updateSequence }));
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", "Compress-Archive -Path (Join-Path $env:POSIXLOOM_TEST_CANDIDATE '*') -DestinationPath $env:POSIXLOOM_TEST_ARCHIVE -Force"], {
      windowsHide: true, env: { ...process.env, POSIXLOOM_TEST_CANDIDATE: candidate, POSIXLOOM_TEST_ARCHIVE: archive },
    });
    const bytes = readFileSync(archive);
    const feed: RuntimeUpdateFeed = { feedVersion: 1, signed: { channel: "stable", generatedAt: new Date().toISOString(), runtimes: [{ runtimeId, runtimeSemver: version, updateSequence, platform: `${process.platform}-${process.arch}`, archiveUrl: archive, archiveSha256: sha256(bytes), archiveBytes: bytes.length }] }, signatures: [] };
    feeds.push(feed);
    publish(feed);
    const result = await updater.update({ force: true });
    assert.equal(result.status, "installed");
    if (result.status !== "installed") assert.fail("Expected an installed release");
    assert.equal(result.previousRuntimeId, previous);
    assert.equal(readFileSync(pointer, "utf8"), runtimeId);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.deepEqual(state.history, version === "1.0.0" ? [original] : [{ runtimeId: previous, source: "data" }, original]);
    previous = runtimeId;
  }
  const history = JSON.parse(readFileSync(statePath, "utf8")).history;
  assert.deepEqual(await updater.update({ force: true }), { status: "up-to-date", runtimeId: "runtime-2.0.0" });
  const earlierSequence = structuredClone(feeds[1]);
  earlierSequence.signed.runtimes[0].updateSequence = 1;
  for (const stale of [feeds[0], earlierSequence]) {
    publish(stale);
    assert.equal((await updater.check({ force: true })).status, "up-to-date");
    assert.deepEqual(await updater.update({ force: true }), { status: "up-to-date", runtimeId: "runtime-2.0.0" });
    assert.equal(readFileSync(pointer, "utf8"), "runtime-2.0.0");
  }
  assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")).history, history);
  for (const expected of ["runtime-1.0.0", "runtime-2.0.0", "runtime-1.0.0"]) {
    assert.equal((await updater.rollback()).runtimeId, expected);
    assert.equal(readFileSync(pointer, "utf8"), expected);
  }
  assert.equal(runtime.snapshot.runtimeId, original.runtimeId);
});

test("update rechecks the selection under its lock and permits downgrade only to repair corruption", { skip: process.platform !== "win32" }, async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const feedPath = join(root, "feed.json");
  const pointer = join(runtime.config.dataRoot, "runtime", "current");
  const statePath = join(runtime.config.dataRoot, "updates", "state.json");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const feeds: RuntimeUpdateFeed[] = [];
  for (const version of ["1.0.0", "2.0.0"]) {
    const runtimeId = `runtime-race-${version}`;
    const candidate = join(root, runtimeId);
    const archive = join(root, `${runtimeId}.zip`);
    writeReleaseFixture(candidate, runtimeId, version);
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", "Compress-Archive -Path (Join-Path $env:POSIXLOOM_TEST_CANDIDATE '*') -DestinationPath $env:POSIXLOOM_TEST_ARCHIVE -Force"], {
      windowsHide: true, env: { ...process.env, POSIXLOOM_TEST_CANDIDATE: candidate, POSIXLOOM_TEST_ARCHIVE: archive },
    });
    const bytes = readFileSync(archive);
    const feed: RuntimeUpdateFeed = { feedVersion: 1, signed: { channel: "stable", generatedAt: new Date().toISOString(), runtimes: [{ runtimeId, runtimeSemver: version, platform: `${process.platform}-${process.arch}`, archiveUrl: archive, archiveSha256: sha256(bytes), archiveBytes: bytes.length }] }, signatures: [] };
    feed.signatures = [{ keyId: "test", algorithm: "ed25519", value: sign(null, Buffer.from(canonicalJson(feed.signed)), privateKey).toString("base64") }];
    feeds.push(feed);
  }
  Object.assign(runtime.config.runtime.updates, { enabled: true, feedUrl: feedPath, requireSignature: true, trustedKeys: { test: publicKey.export({ format: "pem", type: "spki" }).toString() } });
  writeFileSync(feedPath, JSON.stringify(feeds[0]));
  const older = new RuntimeUpdater(runtime);
  const check = older.check.bind(older);
  const checked = deferred<void>();
  const resume = deferred<void>();
  older.check = async (options) => {
    const result = await check(options);
    assert.equal(result.status, "available");
    checked.resolve();
    await resume.promise;
    return result;
  };
  const pending = older.update({ force: true });
  try {
    await Promise.race([checked.promise, pending.then(() => assert.fail("Older update finished before the barrier"))]);
    writeFileSync(feedPath, JSON.stringify(feeds[1]));
    const updater = new RuntimeUpdater(runtime);
    assert.equal((await updater.update({ force: true })).status, "installed");
    const history = JSON.parse(readFileSync(statePath, "utf8")).history;
    resume.resolve();
    assert.deepEqual(await pending, { status: "up-to-date", runtimeId: "runtime-race-2.0.0" });
    assert.equal(readFileSync(pointer, "utf8"), "runtime-race-2.0.0");
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")).history, history);

    // A recovery process can outlive its broken startup selection. A healthy
    // replacement must enforce version ordering despite that startup flag.
    (runtime as any).recoveryRequired = true;
    writeFileSync(feedPath, JSON.stringify(feeds[0]));
    assert.equal((await updater.check({ force: true })).status, "up-to-date");
    writeFileSync(join(runtime.config.dataRoot, "runtime", "versions", "runtime-race-2.0.0", "native", "rg", "rg.exe"), "corrupted");
    assert.equal((await updater.check({ force: true })).status, "available");
    writeFileSync(join(runtime.config.dataRoot, "runtime", "versions", "runtime-race-2.0.0", "manifest.json"), "{");
    (runtime as any).recoveryRequired = false;
    await assert.rejects(updater.check({ force: true }), { code: "MANIFEST_INVALID" });
    (runtime as any).recoveryRequired = true;
    assert.equal((await updater.check({ force: true })).status, "available");
    assert.equal((await updater.update({ force: true })).status, "installed");
    assert.equal(readFileSync(pointer, "utf8"), "runtime-race-1.0.0");
    assert.equal((await updater.check({ force: true })).status, "up-to-date");
  } finally {
    resume.resolve();
    await Promise.allSettled([pending]);
  }
});

test("stale update lock recovery cannot delete a replacement lock", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "posixloom-update-lock-"));
  const previousDataRoot = process.env.POSIXLOOM_DATA_ROOT;
  const runtimes: RuntimeManager[] = [];
  try {
    process.env.POSIXLOOM_DATA_ROOT = fixture;
    const runtime = await RuntimeManager.create(process.cwd());
    runtimes.push(runtime);
    const updater = new RuntimeUpdater(runtime) as any;
    const lockPath = join(fixture, "updates", "update.lock");
    const first = await updater.acquireLock(lockPath);
    const stale = new Date(Date.now() - 31 * 60 * 1000);
    const ownerPath = join(lockPath, readdirSync(lockPath)[0]);
    utimesSync(ownerPath, stale, stale);
    await assert.rejects(() => updater.acquireLock(lockPath), (error: any) => error?.code === "UPDATE_ALREADY_RUNNING");
    const exited = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
    assert.equal(exited.status, 0);
    writeFileSync(ownerPath, JSON.stringify({ ...JSON.parse(readFileSync(ownerPath, "utf8")), pid: exited.pid }));
    const replacement = await updater.acquireLock(lockPath);
    await first.release();
    assert.equal(existsSync(lockPath), true);
    await replacement.release();
    assert.equal(existsSync(lockPath), false);
  } finally {
    await Promise.all(runtimes.map((runtime) => runtime.close()));
    if (previousDataRoot === undefined) delete process.env.POSIXLOOM_DATA_ROOT;
    else process.env.POSIXLOOM_DATA_ROOT = previousDataRoot;
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("legacy update locks recover dead owners immediately and preserve old live owners", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "posixloom-update-legacy-lock-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "update.lock");
  writeFileSync(path, `${process.pid}\n${new Date(0).toISOString()}\nlegacy-token\n`);
  const old = new Date(Date.now() - 31 * 60 * 1000);
  utimesSync(path, old, old);
  await assert.rejects(() => acquireUpdateLock(path), (error: any) => error?.code === "UPDATE_ALREADY_RUNNING");
  const exited = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(exited.status, 0);
  writeFileSync(path, `${exited.pid}\n${new Date().toISOString()}\nlegacy-token\n`);
  const recovered = await acquireUpdateLock(path);
  await assert.rejects(() => acquireUpdateLock(path), (error: any) => error?.code === "UPDATE_ALREADY_RUNNING");
  await recovered.release();
  assert.equal(existsSync(path), false);
});

test("runtime updater validates, installs and watches a complete Runtime through a Windows short path", { skip: process.platform !== "win32" }, async () => {
  const fixture = shortPath(mkdtempSync(join(tmpdir(), "posixloom-update-")));
  const runRoot = join(fixture, "run");
  const dataRoot = join(fixture, "data");
  const workspace = join(fixture, "工作 空间");
  const candidate = join(fixture, "candidate");
  const archive = join(fixture, "runtime.zip");
  const maliciousArchive = join(fixture, "runtime-malicious.zip");
  const previousDataRoot = process.env.POSIXLOOM_DATA_ROOT;
  const previousHost = process.env.POSIXLOOM_NATIVE_HOST;
  const runtimes: RuntimeManager[] = [];
  try {
    mkdirSync(join(runRoot, "config"), { recursive: true });
    mkdirSync(join(runRoot, "runtime", "versions", "runtime-dev"), { recursive: true });
    mkdirSync(join(dataRoot, "config"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    cpSync(join(process.cwd(), "config", "defaults.json"), join(runRoot, "config", "defaults.json"));
    writeFileSync(join(runRoot, "runtime", "current"), "runtime-dev");
    writeFileSync(join(runRoot, "runtime", "versions", "runtime-dev", "manifest.json"), JSON.stringify({ manifestVersion: 1, runtimeId: "runtime-dev", runtimeSemver: "0.1.0-dev", mode: "development", required: [] }));

    const components: RuntimeComponentManifest[] = [];
    const definitions = [
      ["node", "node", "node/node.exe"],
      ["msys2", "msys", "msys/usr/bin/bash.exe"],
      ["mingit", "native/mingit", "native/mingit/cmd/git.exe"],
      ["ripgrep", "native/rg", "native/rg/rg.exe"],
      ["posixloom", "native/posixloom-host", "native/posixloom-host/posixloom.exe"],
      ["shims", "shims", "shims/node"],
    ];
    for (const [id, root, entrypoint] of definitions) {
      const target = join(candidate, ...entrypoint.split("/"));
      mkdirSync(join(target, ".."), { recursive: true });
      const contents = Buffer.from(`${id}-fixture`);
      writeFileSync(target, contents);
      const entryHash = createHash("sha256").update(contents).digest("hex");
      components.push({
        id,
        version: "fixture",
        root,
        entrypoint,
        sha256: entryHash,
        treeSha256: createHash("sha256").update(`${entrypoint.slice(root.length + 1)}\0${entryHash}\n`).digest("hex"),
        fileCount: 1,
      });
    }
    const shimEntries: Array<[string, Buffer]> = [
      ["git", Buffer.from("shims-git-fixture")],
      ["node", Buffer.from("shims-fixture")],
      ["rg", Buffer.from("shims-rg-fixture")],
    ];
    for (const [name, contents] of shimEntries.filter(([name]) => name !== "node")) writeFileSync(join(candidate, "shims", name), contents);
    const shimComponent = components.find((component) => component.id === "shims")!;
    shimComponent.treeSha256 = treeSha256(shimEntries);
    shimComponent.fileCount = shimEntries.length;
    const manifest: RuntimeManifest = {
      manifestVersion: 1,
      runtimeId: "runtime-1.0.0-test",
      runtimeSemver: "1.0.0",
      mode: "release",
      required: definitions.map(([id]) => id),
      components,
      licenses: ["licenses/NOTICE.txt"],
      sourceLockSha256: "ab".repeat(32),
    };
    mkdirSync(join(candidate, "licenses"), { recursive: true });
    writeFileSync(join(candidate, "licenses", "NOTICE.txt"), "fixture licenses");
    writeFileSync(join(candidate, "SBOM.spdx.json"), JSON.stringify({ spdxVersion: "SPDX-2.3", packages: [] }));
    manifest.sbom = "SBOM.spdx.json";
    writeFileSync(join(candidate, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", "Compress-Archive -Path (Join-Path $env:POSIXLOOM_TEST_CANDIDATE '*') -DestinationPath $env:POSIXLOOM_TEST_ARCHIVE -Force"], {
      env: { ...process.env, POSIXLOOM_TEST_CANDIDATE: candidate, POSIXLOOM_TEST_ARCHIVE: archive },
    });
    execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", [
      "Add-Type -AssemblyName System.IO.Compression",
      "$stream = [IO.File]::Open($env:POSIXLOOM_TEST_MALICIOUS_ARCHIVE, [IO.FileMode]::Create)",
      "try {",
      "  $zip = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create, $false)",
      "  try {",
      "    $entry = $zip.CreateEntry('../escaped.txt')",
      "    $writer = [IO.StreamWriter]::new($entry.Open())",
      "    try { $writer.Write('escape') } finally { $writer.Dispose() }",
      "  } finally { $zip.Dispose() }",
      "} finally { $stream.Dispose() }",
    ].join("; ")], { env: { ...process.env, POSIXLOOM_TEST_MALICIOUS_ARCHIVE: maliciousArchive } });
    const archiveBytes = readFileSync(archive);
    const feedPath = join(fixture, "feed.json");
    const feed: RuntimeUpdateFeed = {
      feedVersion: 1,
      signed: {
        channel: "stable",
        generatedAt: new Date().toISOString(),
        runtimes: [{
          runtimeId: manifest.runtimeId,
          runtimeSemver: manifest.runtimeSemver,
          platform: `${process.platform}-${process.arch}`,
          archiveUrl: archive,
          archiveSha256: createHash("sha256").update(archiveBytes).digest("hex"),
          archiveBytes: archiveBytes.length,
        }],
      },
      signatures: [],
    };
    writeFileSync(feedPath, JSON.stringify(feed));
    writeFileSync(join(dataRoot, "config", "config.json"), JSON.stringify({
      runtime: { workspace },
      updates: { feedUrl: feedPath, requireSignature: false, autoApply: false, checkIntervalMs: 0 },
    }));
    process.env.POSIXLOOM_DATA_ROOT = dataRoot;
    process.env.POSIXLOOM_NATIVE_HOST = join(process.cwd(), "native", "posixloom-host", "target", "debug", "posixloom.exe");
    const runtime = await RuntimeManager.create(runRoot);
    runtimes.push(runtime);
    runtime.snapshot.manifest.runtimeSemver = "999.0.0";
    (runtime as any).recoveryRequired = true;
    const maliciousBytes = readFileSync(maliciousArchive);
    const validRelease = feed.signed.runtimes[0];
    feed.signed.runtimes = [{
      ...validRelease,
      archiveUrl: maliciousArchive,
      archiveSha256: createHash("sha256").update(maliciousBytes).digest("hex"),
      archiveBytes: maliciousBytes.length,
    }];
    writeFileSync(feedPath, JSON.stringify(feed));
    runtime.config.runtime.updates.checkIntervalMs = 86_400_000;
    await assert.rejects(
      () => new RuntimeUpdater(runtime).update({ force: true }),
      (error: any) => error?.code === "UPDATE_EXTRACTION_FAILED" && /Unsafe Runtime archive entry/.test(String(error?.details?.stderr)),
    );
    await assert.rejects(
      () => new RuntimeUpdater(runtime).update(),
      (error: any) => error?.code === "UPDATE_EXTRACTION_FAILED",
    );
    assert.equal(existsSync(join(dataRoot, "runtime", "staging", "escaped.txt")), false);
    feed.signed.runtimes = [validRelease];
    writeFileSync(feedPath, JSON.stringify(feed));
    const conflictingRuntime = join(dataRoot, "runtime", "versions", manifest.runtimeId);
    cpSync(candidate, conflictingRuntime, { recursive: true });
    writeFileSync(join(conflictingRuntime, "manifest.json"), `${JSON.stringify({ ...manifest, notes: "different immutable content" }, null, 2)}\n`);
    await assert.rejects(
      () => new RuntimeUpdater(runtime).update({ force: true }),
      (error: any) => error?.code === "UPDATE_DESTINATION_CONFLICT",
    );
    assert.equal(existsSync(join(dataRoot, "runtime", "current")), false);
    rmSync(conflictingRuntime, { recursive: true, force: true });
    const result = await new RuntimeUpdater(runtime).update({ force: true });
    assert.equal(result.status, "installed");
    assert.equal(readFileSync(join(dataRoot, "runtime", "current"), "utf8"), manifest.runtimeId);
    const selected = await RuntimeManager.create(runRoot);
    runtimes.push(selected);
    assert.equal(selected.snapshot.runtimeId, manifest.runtimeId);
    assert.equal(selected.snapshot.source, "data");
    const integrityTarget = join(dataRoot, "runtime", "versions", manifest.runtimeId, "native", "rg", "rg.exe");
    const integrityBytes = readFileSync(integrityTarget);
    writeFileSync(integrityTarget, "mutated after startup");
    await assert.rejects(() => selected.assertRuntimeIntegrity("post-command"), (error: any) => error?.code === "RUNTIME_INTEGRITY_CHANGED");
    writeFileSync(integrityTarget, integrityBytes);
    await assert.doesNotReject(() => selected.assertRuntimeIntegrity("pre-command"));
    const rollback = await new RuntimeUpdater(selected).rollback();
    assert.equal(rollback.runtimeId, "runtime-dev");
    assert.equal(existsSync(join(dataRoot, "runtime", "current")), false);
    const restored = await RuntimeManager.create(runRoot);
    runtimes.push(restored);
    assert.equal(restored.snapshot.runtimeId, "runtime-dev");
    assert.equal(restored.snapshot.source, "development");
    const watcher = (selected as unknown as { integrityWatcher?: FSWatcher }).integrityWatcher;
    assert.ok(watcher, "release integrity monitoring remains enabled for a short-path Runtime");
    let watcherClosed = false;
    watcher.once("close", () => { watcherClosed = true; });
    await selected.close();
    assert.equal(watcherClosed, true, "Runtime close drains its filesystem watcher before directory cleanup");
    writeFileSync(join(dataRoot, "updates", "state.json"), JSON.stringify({ history: [{ runtimeId: "runtime-missing", source: "bundled" }] }));
    await assert.rejects(
      () => new RuntimeUpdater(restored).rollback(),
      (error: any) => error?.code === "UPDATE_ROLLBACK_INVALID",
    );
    writeFileSync(join(dataRoot, "updates", "state.json"), JSON.stringify({ history: [{ runtimeId: "../../outside", source: "data" }] }));
    await assert.rejects(() => new RuntimeUpdater(restored).rollback(), /Unable to read update state/);
  } finally {
    await Promise.all(runtimes.map((runtime) => runtime.close()));
    if (previousDataRoot === undefined) delete process.env.POSIXLOOM_DATA_ROOT;
    else process.env.POSIXLOOM_DATA_ROOT = previousDataRoot;
    if (previousHost === undefined) delete process.env.POSIXLOOM_NATIVE_HOST;
    else process.env.POSIXLOOM_NATIVE_HOST = previousHost;
    rmSync(fixture, { recursive: true, force: true });
  }
});
