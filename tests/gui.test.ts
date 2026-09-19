import assert from "node:assert/strict";
import { connect } from "node:net";
import test from "node:test";
import { startGuiServer } from "../src/gui/server.js";

test("standalone GUI serves immutable assets and points at an external API", async (context) => {
  const apiBaseUrl = "http://127.0.0.1:19091";
  const gui = await startGuiServer({ host: "127.0.0.1", port: 0, apiBaseUrl });
  context.after(() => gui.close());

  const pageResponse = await fetch(`${gui.origin}/`);
  const page = await pageResponse.text();
  assert.equal(pageResponse.status, 200);
  assert.match(page, /PosixLoom Console/);
  assert.equal(page.includes(apiBaseUrl), false);
  assert.match(pageResponse.headers.get("content-security-policy") ?? "", /connect-src 'self' http:\/\/127\.0\.0\.1:19091/);

  const configuration = await fetch(`${gui.origin}/config.json`).then((response) => response.json());
  assert.deepEqual(configuration, { apiVersion: 1, apiBaseUrl, product: "PosixLoom" });
  const script = await fetch(`${gui.origin}/app.js`);
  assert.equal(script.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.match(await script.text(), /\/api\/v1\/jobs/);
  const outputModule = await fetch(`${gui.origin}/console-output.js`);
  assert.equal(outputModule.status, 200);
  assert.equal(outputModule.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.match(await outputModule.text(), /export class TerminalBuffer/);
  assert.match(page, /id="latestOutputButton"/);
  assert.match(page, /id="sessionSelect"/);
  assert.match(page, /id="taskRunForm"/);
  assert.match(page, /id="interactiveTerminal"/);
  for (const route of ["/appearance.js", "/workbench.js", "/vendor/xterm/xterm.js", "/vendor/xterm/xterm.css", "/vendor/xterm/addon-fit.js"]) assert.equal((await fetch(`${gui.origin}${route}`)).status, 200, route);
  assert.equal((await fetch(`${gui.origin}/missing`)).status, 404);
  assert.equal((await fetch(`${gui.origin}/`, { method: "POST" })).status, 405);
});

test("GUI client parse errors destroy half-open sockets", async (context) => {
  const gui = await startGuiServer({ host: "127.0.0.1", port: 0, apiBaseUrl: "http://127.0.0.1:19091" });
  const socket = connect({ host: "127.0.0.1", port: gui.port, allowHalfOpen: true });
  context.after(() => { socket.destroy(); return gui.close(); });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const response = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("GUI parse-error socket remained open")), 1000);
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString("ascii")); });
  });
  socket.write("INVALID / HTTP/1.1\r\nHost: example\r\n\r\n");
  assert.match(await response, /^HTTP\/1\.1 400 Bad Request\r\n/);
  await Promise.race([
    gui.close(),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("GUI server did not close after a parse error")), 1000)),
  ]);
});
