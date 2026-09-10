import assert from "node:assert/strict";
import { connect } from "node:net";
import test from "node:test";
import { RuntimeManager } from "../src/core/runtime.js";
import { startRemoteHttpServer } from "../src/http/server.js";

test("HTTP client parse errors destroy half-open sockets", async (context) => {
  const runtime = await RuntimeManager.create(process.cwd());
  const server = await startRemoteHttpServer(runtime, { host: "127.0.0.1", port: 0, token: "0123456789abcdef-test-token" });
  const socket = connect({ port: server.port, host: "127.0.0.1", allowHalfOpen: true });
  context.after(() => { socket.destroy(); return server.close(); });
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  const response = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("HTTP parse-error response remained open")), 1000);
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString("ascii")); });
  });
  socket.write("INVALID / HTTP/1.1\r\nHost: example\r\n\r\n");
  assert.match(await response, /^HTTP\/1\.1 400 Bad Request\r\n/);
  const health = await fetch(`${server.origin}/api/v1/health`);
  assert.equal(health.status, 200);
  await Promise.race([
    server.close(),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("HTTP server did not close after a parse error")), 1000)),
  ]);
});
