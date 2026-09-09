import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { downloadAndHash, readResource } from "../src/core/update/io.js";
import { deferred } from "./helpers/runtime-fixture.js";

async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Response body was not released promptly")), 3000); })]);
  } finally { clearTimeout(timer); }
}

for (const kind of ["feed", "archive"] as const) {
  for (const rejection of ["status", "headers", "stream"] as const) {
    test(`update ${kind} releases an unfinished HTTP body after ${rejection} rejection`, async (context) => {
      const root = await mkdtemp(join(tmpdir(), "posixloom-update-http-"));
      const closed = deferred();
      const server = createHttpServer((_request, response) => {
        response.once("close", () => closed.resolve());
        response.writeHead(rejection === "status" ? 503 : 200, rejection === "headers" ? { "content-length": "100000" } : {});
        response.write(rejection === "stream" ? Buffer.alloc(129) : "pending");
        // Deliberately do not end: the client must cancel without its 30s timeout.
      });
      context.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        await rm(root, { recursive: true, force: true });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const operation: Promise<unknown> = kind === "feed" ? readResource(url, 30_000, 128) : downloadAndHash(url, join(root, "runtime.zip"), 30_000, 128);
      const code = rejection === "status" ? "UPDATE_HTTP_FAILED" : kind === "feed" ? "UPDATE_RESOURCE_TOO_LARGE" : "UPDATE_ARCHIVE_TOO_LARGE";
      await assert.rejects(within(operation), { code });
      await within(closed.promise);
    });
  }
}

test("update HTTP cleanup preserves successful resource bytes and archive hashes", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "posixloom-update-http-success-"));
  const contents = Buffer.from("complete update bytes 中文");
  const server = createHttpServer((_request, response) => response.end(contents));
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.deepEqual(await readResource(url, 30_000, 128), contents);
  const archive = join(root, "runtime.zip");
  assert.deepEqual(await downloadAndHash(url, archive, 30_000, 128), { bytes: contents.length, sha256: createHash("sha256").update(contents).digest("hex") });
  assert.deepEqual(await readFile(archive), contents);
});
