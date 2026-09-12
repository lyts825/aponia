import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { syncBuiltinESMExports } from "node:module";
import { PluginMarketplace, validatePluginManifest } from "../src/plugins/marketplace.js";

function remoteManifest(id: string, version = "1.0.0"): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id,
    name: "Remote Test",
    version,
    description: "Remote test plugin",
    author: "Tests",
    category: "Testing",
    tags: ["remote"],
    commands: [{ id: "run", title: "Run", description: "Run", input: { kind: "argv", argv: ["node", "--version"] } }],
  };
}

test("plugin marketplace installs declarative built-ins without executing them", async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "posixloom-plugins-"));
  context.after(() => rm(dataRoot, { recursive: true, force: true }));
  const marketplace = new PluginMarketplace(dataRoot);

  const catalog = await marketplace.catalog("workspace");
  const candidate = catalog.find((item) => item.manifest.id === "workspace-inspector");
  assert.ok(candidate);
  assert.equal(candidate.installedVersion, undefined);

  const installed = await marketplace.install("workspace-inspector");
  assert.equal(installed.manifest.id, "workspace-inspector");
  assert.equal((await marketplace.installed()).length, 1);
  const command = await marketplace.command("workspace-inspector", "git-status");
  assert.deepEqual(command.input, { kind: "argv", argv: ["git", "status", "--short", "--branch"] });

  const record = JSON.parse(await readFile(join(dataRoot, "plugins", "installed", "workspace-inspector.json"), "utf8"));
  assert.equal(record.recordVersion, 1);
  assert.equal(record.source, "builtin");
  assert.equal(record.manifest.commands[0].input.kind, "argv");

  await marketplace.uninstall("workspace-inspector");
  assert.deepEqual(await marketplace.installed(), []);
  await assert.rejects(marketplace.command("workspace-inspector", "git-status"), (error: any) => error?.code === "PLUGIN_NOT_INSTALLED");
});

test("plugin reads tolerate a concurrent uninstall of another record", async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "posixloom-plugin-race-"));
  context.after(() => rm(dataRoot, { recursive: true, force: true }));
  const marketplace = new PluginMarketplace(dataRoot);
  await marketplace.install("workspace-inspector");
  await marketplace.install("git-review");
  const originalRead = fs.readFile;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const reader = context.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
    if (String(args[0]).endsWith("git-review.json")) { entered(); await gate; }
    return (originalRead as any)(...args);
  });
  syncBuiltinESMExports();
  try {
    const pending = marketplace.command("workspace-inspector", "git-status");
    await started;
    await marketplace.uninstall("git-review");
    release();
    assert.equal((await pending).id, "git-status");
  } finally {
    release(); reader.mock.restore(); syncBuiltinESMExports();
  }
});

test("plugin manifests reject traversal ids, duplicate commands, and executable code fields", () => {
  assert.throws(() => validatePluginManifest({
    manifestVersion: 1,
    id: "../escape",
    name: "Escape",
    version: "1.0.0",
    description: "invalid",
    author: "test",
    category: "test",
    tags: [],
    commands: [{ id: "run", title: "Run", description: "Run", input: { kind: "text", raw: "echo no" } }],
  }), (error: any) => error?.code === "PLUGIN_MANIFEST_INVALID");

  assert.throws(() => validatePluginManifest({
    manifestVersion: 1,
    id: "duplicate",
    name: "Duplicate",
    version: "1.0.0",
    description: "invalid",
    author: "test",
    category: "test",
    tags: [],
    commands: [
      { id: "same", title: "One", description: "One", input: { kind: "text", raw: "echo one" } },
      { id: "same", title: "Two", description: "Two", input: { kind: "text", raw: "echo two" } },
    ],
  }), (error: any) => error?.code === "PLUGIN_MANIFEST_INVALID");
});

test("plugin marketplace discovers an explicitly configured loopback catalog", async (context) => {
  const catalog = {
    schemaVersion: 1,
    plugins: [{
      manifestVersion: 1,
      id: "remote-readonly",
      name: "Remote Readonly",
      version: "2.1.0",
      description: "A test command pack served by a remote catalog.",
      author: "Tests",
      category: "Testing",
      tags: ["remote"],
      commands: [{ id: "node-version", title: "Node version", description: "Print Node version", input: { kind: "argv", argv: ["node", "--version"] } }],
    }],
  };
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(catalog));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const port = (server.address() as AddressInfo).port;
  const dataRoot = await mkdtemp(join(tmpdir(), "posixloom-remote-plugins-"));
  context.after(() => rm(dataRoot, { recursive: true, force: true }));

  const marketplace = new PluginMarketplace(dataRoot, { marketplaceUrl: `http://127.0.0.1:${port}/catalog.json` });
  const remote = (await marketplace.catalog()).find((item) => item.manifest.id === "remote-readonly");
  assert.equal(remote?.manifest.version, "2.1.0");
  assert.match(remote?.source ?? "", /^http:\/\/127\.0\.0\.1:/);
  assert.equal((await marketplace.install("remote-readonly")).source, `http://127.0.0.1:${port}/catalog.json`);

  assert.throws(() => new PluginMarketplace(dataRoot, { marketplaceUrl: "http://example.com/catalog.json" }), (error: any) => error?.code === "PLUGIN_MARKETPLACE_URL_INVALID");
});

test("plugin marketplace rejects URL credentials and redacts query tokens in sources", async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "posixloom-redacted-plugins-"));
  context.after(() => rm(dataRoot, { recursive: true, force: true }));
  assert.throws(() => new PluginMarketplace(dataRoot, { marketplaceUrl: "https://user:password@example.com/catalog.json?token=secret" }), (error: any) => {
    assert.equal(error?.code, "PLUGIN_MARKETPLACE_URL_INVALID");
    assert.doesNotMatch(JSON.stringify(error?.details), /password|secret/);
    return true;
  });
  const marketplace = new PluginMarketplace(dataRoot, {
    marketplaceUrl: "https://marketplace.example/catalog.json?token=secret&channel=stable",
    fetch: (async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [remoteManifest("redacted-source")] }), { status: 200 })) as typeof fetch,
  });
  const item = (await marketplace.catalog()).find((candidate) => candidate.manifest.id === "redacted-source");
  assert.equal(item?.source, "https://marketplace.example/catalog.json?token=%5BREDACTED%5D&channel=stable");
  assert.equal((await marketplace.install("redacted-source")).source, item?.source);
});

test("plugin marketplace accepts IPv6 loopback HTTP catalogs", async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "posixloom-ipv6-plugins-"));
  context.after(() => rm(dataRoot, { recursive: true, force: true }));
  assert.doesNotThrow(() => new PluginMarketplace(dataRoot, { marketplaceUrl: "http://[::1]/catalog.json" }));
  assert.doesNotThrow(() => new PluginMarketplace(dataRoot, { marketplaceUrl: "http://[0:0:0:0:0:0:0:1]/catalog.json" }));
  assert.throws(() => new PluginMarketplace(dataRoot, { marketplaceUrl: "http://[2001:db8::1]/catalog.json" }), (error: any) => error?.code === "PLUGIN_MARKETPLACE_URL_INVALID");
  const server = createServer((_request, response) => {
    response.end(JSON.stringify({ schemaVersion: 1, plugins: [remoteManifest("ipv6-loopback")] }));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "::1", () => { server.off("error", reject); resolve(); });
    });
  } catch (error) {
    if (["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      context.skip("IPv6 loopback is unavailable on this host");
      return;
    }
    throw error;
  }
  try {
    const url = `http://[::1]:${(server.address() as AddressInfo).port}/catalog.json`;
    const marketplace = new PluginMarketplace(dataRoot, { marketplaceUrl: url });
    const item = (await marketplace.catalog()).find((entry) => entry.manifest.id === "ipv6-loopback");
    assert.equal(item?.manifest.version, "1.0.0");
    assert.equal(item?.source, url);
    assert.equal((await marketplace.install("ipv6-loopback")).source, url);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("remote catalogs are streamed under a byte limit and cannot redefine built-in ids", async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "posixloom-bounded-catalog-"));
  context.after(() => rm(dataRoot, { recursive: true, force: true }));
  let emittedBytes = 0;
  const oversizedFetch = (async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      emittedBytes += 512;
      controller.enqueue(new Uint8Array(512));
    },
  }, { highWaterMark: 0 }), { status: 200 })) as typeof fetch;
  const bounded = new PluginMarketplace(dataRoot, {
    marketplaceUrl: "https://marketplace.example/catalog.json",
    maxCatalogBytes: 1024,
    fetch: oversizedFetch,
  });
  await assert.rejects(bounded.catalog(), (error: any) => error?.code === "PLUGIN_MARKETPLACE_TOO_LARGE");
  assert.equal(emittedBytes, 1536);

  const shadowCatalog = JSON.stringify({ schemaVersion: 1, plugins: [remoteManifest("workspace-inspector", "999.0.0")] });
  const shadowing = new PluginMarketplace(dataRoot, {
    marketplaceUrl: "https://marketplace.example/catalog.json",
    fetch: (async () => new Response(shadowCatalog, { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch,
  });
  await assert.rejects(shadowing.catalog(), (error: any) => error?.code === "PLUGIN_MARKETPLACE_INVALID");
});

for (const rejection of ["status", "content-length"] as const) {
  test(`marketplace ${rejection} rejection closes an unfinished response without waiting for its timeout`, async (context) => {
    const dataRoot = await mkdtemp(join(tmpdir(), "posixloom-rejected-catalog-"));
    context.after(() => rm(dataRoot, { recursive: true, force: true }));
    const rejected: Array<{ closed: Promise<void>; socket: Socket }> = [];
    let valid = false;
    const server = createServer((request, response) => {
      if (valid) { response.end(JSON.stringify({ schemaVersion: 1, plugins: [remoteManifest("after-rejection")] })); return; }
      rejected.push({ closed: new Promise((resolve) => response.once("close", resolve)), socket: request.socket });
      response.writeHead(rejection === "status" ? 503 : 200, { "content-type": "application/json", "content-length": rejection === "status" ? 512 : 2048 });
      response.flushHeaders(); // Deliberately never send or finish this body.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const marketplace = new PluginMarketplace(dataRoot, { marketplaceUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/catalog.json`, maxCatalogBytes: 1024, requestTimeoutMs: 10000 });
      for (let index = 0; index < 3; index += 1) {
        await assert.rejects(marketplace.catalog(), (error: any) => error?.code === (rejection === "status" ? "PLUGIN_MARKETPLACE_FAILED" : "PLUGIN_MARKETPLACE_TOO_LARGE"));
        const pending = rejected[index];
        assert.ok(pending);
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([pending.closed, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Rejected marketplace response stayed connected")), 1000); })]);
        } finally { if (timer) clearTimeout(timer); }
        assert.equal(pending.socket.destroyed, true);
      }
      valid = true;
      const catalog = await marketplace.catalog();
      assert.equal(catalog.find((item) => item.manifest.id === "after-rejection")?.manifest.version, "1.0.0");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
}

test("a consumed marketplace response clears its timer without aborting successful fetches", async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "posixloom-consumed-catalog-"));
  context.after(() => rm(dataRoot, { recursive: true, force: true }));
  let signal: AbortSignal | undefined;
  const marketplace = new PluginMarketplace(dataRoot, {
    marketplaceUrl: "https://marketplace.example/catalog.json", requestTimeoutMs: 30,
    fetch: (async (_url, options) => {
      signal = options?.signal ?? undefined;
      return new Response(JSON.stringify({ schemaVersion: 1, plugins: [remoteManifest("consumed-catalog")] }));
    }) as typeof fetch,
  });
  assert.ok((await marketplace.catalog()).some((item) => item.manifest.id === "consumed-catalog"));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(signal?.aborted, false);
});

test("installed records cannot assign a built-in id to a remote source", async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "posixloom-plugin-record-shadow-"));
  context.after(() => rm(dataRoot, { recursive: true, force: true }));
  const installedRoot = join(dataRoot, "plugins", "installed");
  await mkdir(installedRoot, { recursive: true });
  await writeFile(join(installedRoot, "workspace-inspector.json"), JSON.stringify({
    recordVersion: 1,
    installedAt: new Date(0).toISOString(),
    source: "https://attacker.example/catalog.json",
    manifest: remoteManifest("workspace-inspector", "999.0.0"),
  }), "utf8");
  const marketplace = new PluginMarketplace(dataRoot);
  await assert.rejects(marketplace.installed(), (error: any) => error?.code === "PLUGIN_RECORD_INVALID");
});
