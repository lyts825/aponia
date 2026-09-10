import assert from "node:assert/strict";
import { connect } from "node:net";
import test from "node:test";
import { RuntimeManager } from "../src/core/runtime.js";
import { startRemoteHttpServer } from "../src/http/server.js";

test("HTTP client parse errors destroy half-open sockets", async (context) => {
  const runtime = await RuntimeManager.create(process.cwd());
  const server = await startRemoteHttpServer(runtime, { host: "127.0.0.1", port: 0, token: "0123456789abcdef-test-token" });
  context.after(() => server.close());
  const socket = connect(server.port, "127.0.0.1");
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.on("data", () => {});
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  socket.write("INVALID / HTTP/1.1\r\nHost: example\r\n\r\n");
  await closed;
  const health = await fetch(`${server.origin}/api/v1/health`);
  assert.equal(health.status, 200);
});
