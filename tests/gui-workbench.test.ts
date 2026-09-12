import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import xterm from "@xterm/xterm";
import { InteractiveProcessController } from "../src/core/process/interactive.js";

const { JobEventCursor, activeJob, jobStatus, readSessionState, rememberSession, storageKey, taskParameters, textToBase64 } = await import(new URL("../src/gui/public/workbench.js", import.meta.url).href);

test("GUI resumes per-origin session selection and preserves previous sessions without secrets", () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null };
  const origin = "http://127.0.0.1:7331";
  let sessions = readSessionState(storage, origin);
  sessions = rememberSession(sessions, { sessionId: "development", state: { cwd: "/workspace", env: { SECRET: "never-store" } } });
  sessions = rememberSession(sessions, { sessionId: "testing", state: { cwd: "/workspace/tests" } });
  values.set(storageKey(origin), JSON.stringify(sessions));
  const restored = readSessionState(storage, origin);
  assert.deepEqual(restored.sessions.map((session: { sessionId: string }) => session.sessionId), ["development", "testing"]);
  assert.equal(restored.selected, "testing");
  assert.equal(JSON.stringify(restored).includes("never-store"), false);
  assert.equal(readSessionState(storage, "http://127.0.0.1:9999").sessions.length, 0);
  assert.notEqual(storageKey(origin), storageKey(origin, "token"));
  const switched = rememberSession(restored, { sessionId: "development", state: { cwd: "/workspace/src" } });
  assert.equal(switched.sessions.length, 2);
  assert.equal(switched.selected, "development");
});

test("GUI tolerates unavailable or corrupt session storage and bounds remembered sessions", () => {
  assert.deepEqual(readSessionState({ getItem: () => { throw new Error("disabled"); } }, "http://localhost:1"), { sessions: [], selected: null });
  assert.deepEqual(readSessionState({ getItem: () => "{" }, "http://localhost:1"), { sessions: [], selected: null });
  const invalid = readSessionState({ getItem: () => JSON.stringify({ sessions: [{ sessionId: 1 }, { sessionId: "valid", cwd: "/workspace" }], selected: "missing" }) }, "http://localhost:1");
  assert.equal(invalid.sessions.length, 1);
  assert.equal(invalid.selected, null);
  let value = { sessions: [], selected: null };
  for (let index = 0; index < 120; index += 1) value = rememberSession(value, { sessionId: String(index), cwd: "/workspace" });
  assert.equal(value.sessions.length, 100);
});

test("GUI event replay survives duplicate pages and split UTF-8 across steps and streams", () => {
  const cursor = new JobEventCursor();
  const output: Array<[string, string]> = [];
  const bytes: Uint8Array[] = [];
  const append = (text: string, stream: string): void => { if (text) output.push([text, stream]); };
  const emit = (sequence: number, stepId: string, stream: string, chunk: Buffer) => ({ type: "output", sequence, stepId, stream, dataBase64: chunk.toString("base64") });
  const chinese = Buffer.from("汉😀");
  const first = [
    { type: "started", sequence: 0 },
    emit(1, "a", "stdout", chinese.subarray(0, 2)),
    emit(2, "a", "stderr", Buffer.from("warning")),
  ];
  cursor.consume(first, append, (chunk: Uint8Array) => bytes.push(chunk));
  assert.equal(cursor.sequence, 2);
  cursor.consume(first, append, (chunk: Uint8Array) => bytes.push(chunk));
  cursor.consume([
    emit(3, "b", "stdout", Buffer.from("step b")),
    emit(4, "a", "stdout", chinese.subarray(2)),
    { type: "completed", sequence: 5 },
  ], append, (chunk: Uint8Array) => bytes.push(chunk));
  cursor.finish(append);
  assert.deepEqual(output, [["warning", "stderr"], ["step b", ""], ["汉😀", ""]]);
  assert.equal(cursor.sequence, 5);
  assert.equal(bytes.length, 4);
  assert.equal(cursor.decoders.size, 0);
});

test("GUI output cursor rejects malformed events without skipping their sequence", () => {
  const cursor = new JobEventCursor();
  const append = (): void => {};
  assert.throws(() => cursor.consume([{ sequence: 0, type: "output", stream: "unknown", dataBase64: "" }], append));
  assert.equal(cursor.sequence, -1);
  assert.throws(() => cursor.consume([{ sequence: 0, type: "output", stream: "stdout", dataBase64: "bad" }], append));
  assert.equal(cursor.sequence, -1);
  assert.throws(() => cursor.consume([{ sequence: "0" }], append));
  cursor.consume([{ sequence: 0, type: "output", stream: "stdout", dataBase64: textToBase64("recovered") }], append);
  assert.equal(cursor.sequence, 0);
});

test("GUI task parameters enforce required fields and enum values while preserving literal shell characters", () => {
  const task = { parameters: { target: { type: "string", required: true }, mode: { type: "enum", values: ["quick", "full"], default: "quick" }, optional: { type: "string" } } };
  assert.throws(() => taskParameters(task, { target: " " }), /target/);
  assert.throws(() => taskParameters(task, { target: "src", mode: "unknown" }), /mode/);
  const values = taskParameters(task, { target: "src; echo $(secret)", extra: "ignored" });
  assert.deepEqual({ ...values }, { target: "src; echo $(secret)", mode: "quick" });
  assert.equal(Object.getPrototypeOf(values), null);
  const unicode = "终端输入 😀\r\u0003";
  assert.equal(Buffer.from(textToBase64(unicode), "base64").toString("utf8"), unicode);
});

test("GUI renders lifecycle states consistently across active and archived jobs", () => {
  for (const status of ["queued", "running"]) assert.equal(activeJob({ status }), true);
  for (const status of ["completed", "failed", "cancelled", "interrupted"]) { assert.equal(activeJob({ status }), false); assert.notEqual(jobStatus(status), status); }
  assert.equal(activeJob(null), false);
});

test("GUI input queues isolate API origins, pin queued destinations and release settled entries", async () => {
  const source = await readFile(new URL("../src/gui/public/app.js", import.meta.url), "utf8");
  const initialization = source.indexOf("void main().catch(");
  assert.ok(initialization > 0);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const requests: Array<{ origin: string; text: string; token: string | null }> = [];
  // Evaluate the actual module with only its startup and imports removed. This
  // allows one app instance to move between endpoints without duplicating UI bindings.
  const app = runInNewContext(`${source.slice(0, initialization).replace(/^import[^\n]*\n/gm, "")}\n({ state, terminalInputSender, terminalInputQueues });`, {
    document: { getElementById: () => ({}) },
    createTerminalView: () => ({ clear() {}, append() {} }),
    Headers,
    atob,
    btoa,
    fetch: async (input: string, options: RequestInit) => {
      const text = Buffer.from(JSON.parse(String(options.body)).dataBase64, "base64").toString();
      requests.push({ origin: new URL(input).origin, text, token: new Headers(options.headers).get("authorization") });
      if (text === "a") { entered(); await gate; }
      return text === "failure"
        ? Response.json({ error: { code: "INPUT_FAILED", message: "Failed input" } }, { status: 400 })
        : Response.json({ delivered: true });
    },
  }) as {
    state: { apiBaseUrl: string; token: string };
    terminalInputSender: (jobId: string) => (action: string, body: { dataBase64: string }) => Promise<unknown>;
    terminalInputQueues: Map<string, Promise<unknown>>;
  };
  const body = (text: string) => ({ dataBase64: textToBase64(text) });
  Object.assign(app.state, { apiBaseUrl: "http://first.test", token: "first-token" });
  const first = app.terminalInputSender("same-job");
  const a = first("input", body("a"));
  const b = first("input", body("b"));
  try {
    await started;
    Object.assign(app.state, { apiBaseUrl: "http://second.test", token: "second-token" });
    const second = app.terminalInputSender("same-job");
    await second("input", body("c"));
    assert.deepEqual(requests.map(({ origin, text }) => [origin, text]), [["http://first.test", "a"], ["http://second.test", "c"]], "A different API can send while the first API remains blocked");
    Object.assign(app.state, { apiBaseUrl: "http://first.test", token: "updated-first-token" });
    const reopened = app.terminalInputSender("same-job");
    const d = reopened("input", body("d"));
    Object.assign(app.state, { apiBaseUrl: "http://second.test", token: "second-token" });
    release();
    await Promise.all([a, b, d]);
    assert.deepEqual(requests, [
      { origin: "http://first.test", text: "a", token: "Bearer first-token" },
      { origin: "http://second.test", text: "c", token: "Bearer second-token" },
      { origin: "http://first.test", text: "b", token: "Bearer first-token" },
      { origin: "http://first.test", text: "d", token: "Bearer updated-first-token" },
    ], "Old and reopened senders share ordering while each queued request retains its destination and credentials");
    await assert.rejects(second("input", body("failure")), /Failed input/);
    await second("input", body("after failure"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(requests.at(-1)!.text, "after failure");
    assert.equal(app.terminalInputQueues.size, 0, "Settled queues do not retain every job visited by the page");
  } finally { release(); await Promise.allSettled([a, b]); }
});

for (const storageUnavailable of [false, true]) test(storageUnavailable
  ? "GUI initializes and keeps sessions and authentication in memory when the storage getter throws"
  : "GUI bindings submit once, reconcile sessions after restart, save checkpoints and retain history", async (context) => {
  // Exercise the actual app module with deterministic DOM/network boundaries.
  // Real terminal layout and browser rendering are validated separately in the GUI.
  let activeElement: Element | undefined;
  class Element {
    children: Element[] = [];
    parent?: Element;
    private text = "";
    value = "";
    className = "";
    hidden = false;
    disabled = false;
    checked = false;
    open = false;
    title = "";
    type = "";
    validationMessage = "";
    selectionStart = 0;
    selectionEnd = 0;
    selectionDirection = "none";
    scrollTop = 0;
    clientHeight = 100;
    clientWidth = 800;
    dataset: Record<string, string> = {};
    listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
    classes = new Set<string>();
    classList = {
      add: (name: string) => this.classes.add(name),
      remove: (name: string) => this.classes.delete(name),
      toggle: (name: string, force?: boolean): boolean => { const add = force ?? !this.classes.has(name); if (add) this.classes.add(name); else this.classes.delete(name); return add; },
    };
    ownerDocument = { createElement: () => new Element(), createDocumentFragment: () => new Element(true) };
    constructor(readonly fragment = false) {}
    get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(""); }
    set textContent(value: string) { this.text = value; this.children = []; }
    get scrollHeight(): number { return this.textContent.length; }
    append(...nodes: Element[]): void { for (const node of nodes) { if (node.fragment) this.append(...node.children); else { node.parent = this; this.children.push(node); } } }
    replaceChildren(...nodes: Element[]): void { this.text = ""; this.children = []; this.append(...nodes); }
    remove(): void { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
    focus(): void { activeElement = this; }
    setSelectionRange(start: number, end: number, direction = "none"): void { this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction; }
    setAttribute(): void {}
    setCustomValidity(message: string): void { this.validationMessage = message; }
    showModal(): void { this.open = true; }
    close(): void { this.open = false; }
    getBoundingClientRect(): { top: number; bottom: number } { return { top: 0, bottom: 100 }; }
    querySelectorAll(selector: string): Element[] { return this.children.flatMap((child) => [...(selector === "[data-parameter]" && child.dataset.parameter ? [child] : []), ...child.querySelectorAll(selector)]); }
    addEventListener(type: string, action: (event: Record<string, unknown>) => void): void { this.listeners.set(type, [...this.listeners.get(type) || [], action]); }
    removeEventListener(type: string): void { this.listeners.delete(type); }
    fire(type: string, values: Record<string, unknown> = {}): void { for (const action of this.listeners.get(type) || []) action({ preventDefault() {}, ...values }); }
  }
  const html = await readFile(new URL("../src/gui/public/index.html", import.meta.url), "utf8");
  const nodes = new Map([...html.matchAll(/id="([^"]+)"/g)].map((match) => [match[1], new Element()]));
  const node = (id: string): Element => { const value = nodes.get(id); assert.ok(value, id); return value; };
  node("cwdInput").value = "/workspace";
  const original = new Map<string, PropertyDescriptor | undefined>();
  const define = (name: string, value: unknown): void => { original.set(name, Object.getOwnPropertyDescriptor(globalThis, name)); Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); };
  const frames = new Map<number, () => void>();
  let frameId = 0;
  const saved = new Map<string, string>();
  saved.set(storageKey("http://api.test"), JSON.stringify({ selected: "expired-2", sessions: [{ sessionId: "expired-1", cwd: "/workspace/old" }, { sessionId: "expired-2", cwd: "/workspace/other" }] }));
  define("document", { get activeElement() { return activeElement; }, getElementById: (id: string) => nodes.get(id), querySelectorAll: () => [], createElement: () => new Element(), body: new Element() });
  define("window", { addEventListener() {} });
  define("location", { hash: "" });
  define("sessionStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key) });
  if (storageUnavailable) Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new DOMException("Browser storage is disabled", "SecurityError"); } });
  define("requestAnimationFrame", (callback: () => void) => { frames.set(++frameId, callback); return frameId; });
  define("cancelAnimationFrame", (id: number) => frames.delete(id));
  const screens: MockTerminal[] = [];
  class MockTerminal {
    input: (text: string) => void = () => {};
    constructor() { screens.push(this); }
    loadAddon(): void {}
    open(): void {}
    onData(action: (text: string) => void): void { this.input = action; }
    onResize(): void {}
    parser = { registerCsiHandler() {}, registerDcsHandler() {}, registerOscHandler() {} };
    write(_data: Uint8Array, done: () => void): void { done(); }
    clear(): void {}
    dispose(): void {}
    focus(): void {}
  }
  define("Terminal", MockTerminal);
  define("FitAddon", { FitAddon: class { activate(): void {} fit(): void {} dispose(): void {} } });
  define("ResizeObserver", class { observe(): void {} disconnect(): void {} });
  context.after(() => { for (const [name, descriptor] of original) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); } });
  const requests: Array<{ path: string; method: string; body: Record<string, unknown>; headers: Headers }> = [];
  let sessionCount = 0;
  const liveSessions = new Map<string, string>();
  let releaseSubmit!: () => void;
  const submitGate = new Promise<void>((resolve) => { releaseSubmit = resolve; });
  let storedJob: Record<string, unknown> | undefined;
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  };
  type RequestDelay = { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> };
  let taskDelay: (RequestDelay & { method: string }) | undefined;
  let inputDelay: RequestDelay | undefined;
  let jobsDelay: (RequestDelay & { status?: number; networkError?: boolean }) | undefined;
  let requestDelay: (RequestDelay & { path: string; method: string; status?: number; networkError?: boolean; response?: unknown }) | undefined;
  let previewDelay: (RequestDelay & { status?: number; networkError?: boolean }) | undefined;
  let jobEvents: Array<Record<string, unknown>> | undefined;
  let checkpoints: Array<Record<string, unknown>> = [];
  let otherJobs: Array<Record<string, unknown>> = [];
  const availableJobs = () => [...(storedJob ? [storedJob] : []), ...otherJobs];
  let controller: InteractiveProcessController | undefined;
  let storedTasks: Record<string, unknown> = { schemaVersion: 1, tasks: [] };
  define("fetch", async (input: string, options: RequestInit = {}) => {
    const url = new URL(input, "http://gui.test");
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(String(options.body)) as Record<string, unknown> : {};
    requests.push({ path: url.pathname, method, body, headers: new Headers(options.headers) });
    if (requestDelay?.path === url.pathname && requestDelay.method === method) {
      const delay = requestDelay;
      requestDelay = undefined;
      delay.entered.resolve();
      await delay.release.promise;
      if (delay.networkError) throw new Error("Delayed connection network failure");
      if (delay.status) return Response.json({ error: { code: "CONNECTION_FAILED", message: "Delayed connection error" } }, { status: delay.status });
      if (delay.response !== undefined) return Response.json(delay.response);
    }
    let payload: unknown;
    if (url.pathname === "/config.json") payload = { apiBaseUrl: "http://api.test" };
    else if (url.pathname === "/api/v1/capabilities") payload = { capabilities: [] };
    else if (url.pathname === "/api/v1/runtime") payload = { runtime: { runtimeSemver: "1.0", runtimeId: "rt", mode: "native", snapshotId: "snapshot", source: "local", policyProfile: "standard", nativeCommands: [], mounts: [] } };
    else if (url.pathname === "/api/v1/runtime/doctor") payload = { report: { ok: true, checks: [] } };
    else if (url.pathname === "/api/v1/sessions" && method === "GET") payload = { sessions: [...liveSessions].map(([sessionId, cwd]) => ({ sessionId, state: { cwd } })) };
    else if (url.pathname === "/api/v1/sessions" && method === "POST") {
      const sessionId = `session-${++sessionCount}`;
      liveSessions.set(sessionId, "/workspace");
      payload = { sessionId, state: { cwd: "/workspace" } };
    }
    else if (/^\/api\/v1\/sessions\/[^/]+$/.test(url.pathname)) {
      const sessionId = url.pathname.split("/").at(-1)!;
      if (!liveSessions.has(sessionId)) return Response.json({ error: { code: "SESSION_NOT_FOUND", message: "Session expired" } }, { status: 404 });
      payload = { sessionId, state: { cwd: liveSessions.get(sessionId) } };
    }
    else if (url.pathname.endsWith("/fork") || url.pathname.endsWith("/restore")) {
      const sessionId = `session-${++sessionCount}`;
      liveSessions.set(sessionId, `/workspace/${sessionId}`);
      payload = { sessionId, state: { cwd: liveSessions.get(sessionId) } };
    }
    else if (url.pathname.endsWith("/explain")) {
      const preview = { planId: (body.input as { raw: string }).raw, commandKind: "native", backend: "host", reason: "preview", executable: "echo", argv: [], cwdVirtual: "/workspace", cwdHost: "/workspace", policyProfile: "standard", statePolicy: "isolated", timeoutMs: 1000, limitations: [] };
      const delay = previewDelay;
      if (delay) {
        previewDelay = undefined;
        delay.entered.resolve();
        await delay.release.promise;
        if (delay.networkError) throw new Error("Delayed preview network failure");
        if (delay.status) return Response.json({ error: { code: "PREVIEW_FAILED", message: "Delayed preview error" } }, { status: delay.status });
      }
      payload = { preview };
    }
    else if (url.pathname.endsWith("/checkpoint")) payload = { checkpoint: { checkpointId: "checkpoint-1" } };
    else if (url.pathname === "/api/v1/checkpoints") payload = { checkpoints };
    else if (url.pathname === "/api/v1/tasks") {
      const snapshot = structuredClone(storedTasks);
      const delay = taskDelay?.method === method ? taskDelay : undefined;
      if (delay) { taskDelay = undefined; delay.entered.resolve(); await delay.release.promise; }
      if (method === "POST") { storedTasks = body; payload = storedTasks; }
      else payload = { tasks: snapshot.tasks };
    }
    else if (url.pathname === "/api/v1/jobs" && method === "POST") {
      await submitGate;
      storedJob = { jobId: "job-1", sessionId: body.sessionId, label: "test job", status: controller ? "running" : "failed", createdAt: "2026-09-09T00:00:00Z", updatedAt: "2026-09-09T00:00:01Z", terminal: body.terminal, steps: [{ id: "command", input: body.input, status: "failed", outcome: { kind: "exited", exitCode: 7 } }], artifacts: [{ artifactId: "output", name: "output.ndjson", size: 24 }], artifactErrors: [{ virtualPath: "/workspace/<missing>.json", error: { code: "ARTIFACT_NOT_FOUND", message: "Missing report " + "x".repeat(2000) } }] };
      payload = { job: storedJob };
    } else if (url.pathname === "/api/v1/jobs") {
      payload = { jobs: availableJobs().filter((job) => !url.searchParams.has("sessionId") || url.searchParams.get("sessionId") === job.sessionId) };
      const delay = jobsDelay;
      if (delay) {
        jobsDelay = undefined;
        delay.entered.resolve();
        await delay.release.promise;
        if (delay.networkError) throw new Error("Delayed history network failure");
        if (delay.status) return Response.json({ error: { code: "HISTORY_FAILED", message: "Delayed history error" } }, { status: delay.status });
      }
    }
    else if (/^\/api\/v1\/jobs\/[^/]+$/.test(url.pathname)) payload = { job: availableJobs().find((job) => job.jobId === url.pathname.split("/").at(-1)) };
    else if (/^\/api\/v1\/jobs\/[^/]+\/events$/.test(url.pathname)) payload = { events: (jobEvents || [{ type: "output", sequence: 0, stream: "stdout", dataBase64: textToBase64("persisted output") }]).filter((event) => Number(event.sequence) > Number(url.searchParams.get("after"))), nextSequence: 0, hasMore: false };
    else if (controller && /^\/api\/v1\/jobs\/[^/]+\/(input|eof)$/.test(url.pathname)) {
      try {
        if (url.pathname.endsWith("/input")) {
          await controller.write(Buffer.from(body.dataBase64 as string, "base64"));
          const delay = inputDelay;
          if (delay) { inputDelay = undefined; delay.entered.resolve(); await delay.release.promise; }
        } else await controller.end();
        payload = { delivered: true };
      } catch (error) {
        const failure = error as Error & { code?: string };
        return Response.json({ error: { code: failure.code, message: failure.message } }, { status: 400 });
      }
    }
    else throw new Error(`Unexpected mock request ${method} ${url.pathname}`);
    return Response.json(payload);
  });
  const until = async (predicate: () => boolean): Promise<void> => {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(predicate(), node("toast").textContent || "Timed out waiting for UI action");
  };
  await import(new URL(`../src/gui/public/app.js${storageUnavailable ? "?storage-disabled" : ""}`, import.meta.url).href);
  await until(() => requests.some((request) => request.path === "/api/v1/tasks"));
  if (storageUnavailable) {
    await until(() => !node("runButton").disabled);
    assert.equal(node("connectionLabel").textContent, "已连接");
    assert.equal(node("apiAddress").textContent, "http://api.test");
    assert.equal(node("sessionSelect").value, "session-1");
    node("newSessionButton").fire("click");
    await until(() => node("sessionSelect").value === "session-2" && !node("runButton").disabled);
    node("tokenInput").value = "memory-only-token";
    node("authForm").fire("submit");
    await until(() => requests.some((request) => request.path === "/api/v1/tasks" && request.headers.get("authorization") === "Bearer memory-only-token") && !node("runButton").disabled);
    assert.equal(node("sessionSelect").value, "session-2", "Reconnecting preserves the session selected in memory");
    assert.equal(node("connectionLabel").textContent, "已连接");
    assert.equal(node("authDialog").open, false);
    assert.equal(saved.size, 1, "No token is persisted while storage is unavailable");
    assert.match(saved.get(storageKey("http://api.test"))!, /expired-2/, "Session persistence failures leave the stored data untouched");
    return;
  }
  assert.deepEqual(node("sessionSelect").children.map((option) => option.value), ["session-1"]);
  assert.equal(saved.get(storageKey("http://api.test"))!.includes("expired-"), false);
  await context.test("stale connection failures leave the latest connection and authorization state intact", async () => {
    for (const path of ["/api/v1/capabilities", "/api/v1/sessions"]) {
      for (const changeToken of [false, true]) {
        for (const failure of ["network", 500, 401] as const) {
          const delay = { path, method: "GET", entered: deferred(), release: deferred(),
            networkError: failure === "network", status: failure === "network" ? undefined : failure };
          requestDelay = delay;
          try {
            node("tokenInput").value = "older-connection-token";
            node("authForm").fire("submit");
            await delay.entered.promise;
            if (changeToken) node("tokenInput").value = "newer-connection-token";
            node("authForm").fire("submit");
            await until(() => !node("runButton").disabled);
            assert.equal(node("connectionLabel").textContent, "已连接");
            node("toast").textContent = "";
            delay.release.resolve();
            await new Promise<void>((resolve) => setImmediate(resolve));
            const scenario = `${path}: ${failure}, ${changeToken ? "changed" : "same"} token`;
            assert.equal(node("connectionLabel").textContent, "已连接", scenario);
            assert.equal(node("authDialog").open, false, scenario);
            assert.equal(node("toast").textContent, "", scenario);
            assert.equal(node("runButton").disabled, false, scenario);
          } finally { delay.release.resolve(); requestDelay = undefined; }
        }
      }
    }
  });
  await context.test("stale connection data cannot replace the latest runtime or checkpoint view", async () => {
    const cases = [
      {
        path: "/api/v1/runtime",
        response: { runtime: { runtimeSemver: "old-runtime", runtimeId: "old-runtime-id", mode: "native", snapshotId: "old-snapshot", source: "old-source", policyProfile: "old-policy", nativeCommands: [], mounts: [] } },
        current: () => !node("runtimeMetrics").textContent.includes("old-runtime"),
      },
      {
        path: "/api/v1/checkpoints",
        response: { checkpoints: [{ checkpointId: "old-checkpoint", name: "old-checkpoint", cwd: "/workspace/old", createdAt: "2026-09-09T00:00:00Z", envKeys: [] }] },
        current: () => !node("checkpointList").textContent.includes("old-checkpoint"),
      },
    ];
    for (const scenario of cases) {
      const delay = { path: scenario.path, method: "GET", entered: deferred(), release: deferred(), response: scenario.response };
      requestDelay = delay;
      try {
        node("tokenInput").value = "older-connection-token";
        node("authForm").fire("submit");
        await delay.entered.promise;
        node("tokenInput").value = "newer-connection-token";
        node("authForm").fire("submit");
        await until(() => node("connectionLabel").textContent === "已连接" && !node("runButton").disabled && scenario.current());
        delay.release.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(scenario.current(), true, `${scenario.path} response from an older connection must be ignored`);
      } finally { delay.release.resolve(); requestDelay = undefined; }
    }
  });
  await context.test("stale task responses cannot replace the latest authorization view", async () => {
    await until(() => !node("runButton").disabled);
    const oldTasks = {
      tasks: [{ id: "stale-task", title: "stale task", steps: [{ id: "step", input: { kind: "argv", argv: ["echo", "stale"] } }] }],
    };
    const taskDelay = { path: "/api/v1/tasks", method: "GET", entered: deferred(), release: deferred(), response: oldTasks };
    requestDelay = taskDelay;
    try {
      node("tokenInput").value = "older-connection-token";
      node("authForm").fire("submit");
      await taskDelay.entered.promise;
      const failure = { path: "/api/v1/capabilities", method: "GET", entered: deferred(), release: deferred(), status: 401 };
      requestDelay = failure;
      node("tokenInput").value = "newer-connection-token";
      node("authForm").fire("submit");
      await failure.entered.promise;
      failure.release.resolve();
      await until(() => node("authDialog").open);
      taskDelay.release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(node("taskSelect").children.some((option) => option.value === "stale-task"), false);
    } finally { taskDelay.release.resolve(); requestDelay = undefined; }
  });
  await context.test("stale session responses cannot change the latest connection state", async () => {
    await until(() => !node("runButton").disabled);
    liveSessions.set("session-other", "/workspace/other");
    liveSessions.set("session-fresh", "/workspace/fresh");
    const older = { path: "/api/v1/sessions/session-other", method: "GET", entered: deferred(), release: deferred(), networkError: true };
    requestDelay = older;
    try {
      node("sessionSelect").value = "session-other";
      node("sessionSelect").fire("change");
      await older.entered.promise;
      const newer = { path: "/api/v1/sessions/session-fresh", method: "GET", entered: deferred(), release: deferred() };
      requestDelay = newer;
      node("sessionSelect").value = "session-fresh";
      node("sessionSelect").fire("change");
      await newer.entered.promise;
      newer.release.resolve();
      await until(() => node("sessionSelect").value === "session-fresh" && !node("runButton").disabled);
      assert.equal(node("connectionLabel").textContent, "已连接");
      older.release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(node("connectionLabel").textContent, "已连接");
    } finally {
      older.release.resolve();
      liveSessions.delete("session-other");
      liveSessions.delete("session-fresh");
      requestDelay = undefined;
    }
  });
  await context.test("current connection failures still report network and HTTP errors", async () => {
    for (const failure of ["network", 500] as const) {
      const delay = { path: "/api/v1/capabilities", method: "GET", entered: deferred(), release: deferred(),
        networkError: failure === "network", status: failure === "network" ? undefined : failure };
      requestDelay = delay;
      delay.release.resolve();
      node("toast").textContent = "";
      node("authForm").fire("submit");
      await until(() => !node("runButton").disabled);
      assert.equal(node("connectionLabel").textContent, "连接失败");
      assert.match(node("toast").textContent, failure === "network" ? /NETWORK_ERROR/ : /CONNECTION_FAILED/);
    }
    node("authForm").fire("submit");
    await until(() => !node("runButton").disabled);
    assert.equal(node("connectionLabel").textContent, "已连接");
  });
  node("newSessionButton").fire("click");
  await until(() => node("sessionSelect").children.length === 2);
  assert.equal(requests.some((request) => request.method === "DELETE"), false);
  node("commandInput").value = "printf hello";
  node("runButton").fire("click");
  node("commandInput").fire("keydown", { key: "Enter", ctrlKey: true });
  await until(() => requests.some((request) => request.path === "/api/v1/jobs" && request.method === "POST"));
  assert.equal(requests.filter((request) => request.path === "/api/v1/jobs" && request.method === "POST").length, 1);
  assert.equal(node("runButton").disabled, true);
  assert.match(requests.find((request) => request.path === "/api/v1/jobs" && request.method === "POST")!.headers.get("idempotency-key")!, /^[0-9a-f-]{36}$/);
  releaseSubmit();
  await until(() => node("terminalOutput").textContent.includes("persisted output") && !node("runButton").disabled);
  assert.equal(node("jobStatus").textContent, "失败");
  assert.match(node("jobSteps").textContent, /失败 · exit 7/);
  assert.match(node("jobArtifacts").textContent, /output\.ndjson.*未归档：\/workspace\/<missing>\.json.*ARTIFACT_NOT_FOUND: Missing report/);
  assert.ok(node("jobArtifacts").textContent.length < 1200, "Archive error messages remain bounded and retain the original failed command outcome");
  node("commandInput").value = "changed";
  node("interactiveMode").checked = true;
  node("jobSteps").children[0].children[2].fire("click");
  assert.equal(node("commandInput").value, "printf hello");
  assert.equal(node("interactiveMode").checked, false, "Loading a plain command clears the prior terminal selection");
  await context.test("terminal jobs remain interactive when loaded from details or history and submitted again", async () => {
    const submissions = () => requests.filter((request) => request.path === "/api/v1/jobs" && request.method === "POST");
    node("interactiveMode").checked = true;
    node("runButton").fire("click");
    await until(() => submissions().length === 2 && !node("runButton").disabled);
    assert.deepEqual(storedJob!.terminal, { columns: 100, rows: 24 });
    assert.equal(Object.hasOwn((storedJob!.steps as Array<Record<string, unknown>>)[0], "terminal"), false, "The HTTP contract stores terminal settings on the job, outside its steps");
    node("interactiveMode").checked = false;
    node("jobSteps").children[0].children[2].fire("click");
    assert.equal(node("interactiveMode").checked, true, "The detail action restores the job terminal mode");
    node("interactiveMode").checked = false;
    node("jobList").children[0].children[2].fire("click");
    assert.equal(node("interactiveMode").checked, true, "The history action restores the job terminal mode");
    node("runButton").fire("click");
    await until(() => submissions().length === 3 && !node("runButton").disabled);
    assert.deepEqual(submissions()[2].body.terminal, { columns: 100, rows: 24 }, "Rerunning the loaded command requests an interactive terminal");
  });
  await context.test("terminal keys, form input, interrupt and EOF keep order across delayed HTTP responses", async () => {
    controller = new InteractiveProcessController();
    const delivered: string[] = [];
    const ended = deferred();
    controller.attach((event) => {
      delivered.push(event.type === "input" ? event.data.toString() : event.type);
      if (event.type === "eof") ended.resolve();
    });
    const delay = { entered: deferred(), release: deferred() };
    inputDelay = delay;
    try {
      node("runButton").fire("click");
      await until(() => node("jobStatus").textContent === "运行中" && !node("terminalInputForm").hidden);
      const screen = screens.at(-1)!;
      screen.input("a");
      await delay.entered.promise;
      screen.input("b");
      node("terminalInput").value = "from form";
      node("terminalInputForm").fire("submit");
      node("terminalInterruptButton").fire("click");
      node("terminalEofButton").fire("click");
      const controls = () => requests.filter((request) => /\/jobs\/job-1\/(input|eof)$/.test(request.path));
      assert.equal(controls().length, 1, "Every control waits for the earlier input response");
      delay.release.resolve();
      await ended.promise;
      assert.deepEqual(delivered, ["a", "b", "from form\r", "\u0003", "eof"]);
      assert.deepEqual(controls().map((request) => request.path.split("/").at(-1)), ["input", "input", "input", "input", "eof"]);
      assert.equal(node("terminalInput").value, "");
      assert.equal(node("toast").textContent.includes("TERMINAL_INPUT_CLOSED"), false);
    } finally {
      delay.release.resolve();
      inputDelay = undefined;
      storedJob!.status = "failed";
      storedJob!.updatedAt = "2026-09-09T00:00:02Z";
      node("jobList").children[0].children[0].fire("click");
      await until(() => node("jobStatus").textContent === "失败");
      controller.terminate();
      controller = undefined;
    }
  });
  await context.test("terminal input responses preserve newer drafts and failed submissions", async () => {
    controller = new InteractiveProcessController();
    const markers = new Map<string, ReturnType<typeof deferred>>();
    controller.attach((event) => { if (event.type === "input") markers.get(event.data.toString())?.resolve(); });
    try {
      node("runButton").fire("click");
      await until(() => node("jobStatus").textContent === "运行中" && !node("terminalInputForm").hidden);
      for (const draft of ["next unsent command", "submitted command"]) {
        const delay = { entered: deferred(), release: deferred() };
        inputDelay = delay;
        node("terminalInput").value = "submitted command";
        node("terminalInput").fire("input");
        node("terminalInputForm").fire("submit");
        try {
          await delay.entered.promise;
          node("terminalInput").value = draft;
          node("terminalInput").fire("input");
          // A following queued write proves the prior response handler has finished.
          const marker = `after response: ${draft}`;
          const observed = deferred();
          markers.set(marker, observed);
          screens.at(-1)!.input(marker);
          delay.release.resolve();
          await observed.promise;
          assert.equal(node("terminalInput").value, draft, "A new edit survives even when its text matches the submitted line");
        } finally { delay.release.resolve(); }
      }
      controller.terminate();
      for (const draft of ["failed command", "new draft after failure"]) {
        node("toast").textContent = "";
        node("terminalInput").value = "failed command";
        node("terminalInput").fire("input");
        node("terminalInputForm").fire("submit");
        if (draft !== "failed command") { node("terminalInput").value = draft; node("terminalInput").fire("input"); }
        await until(() => node("toast").textContent.includes("TERMINAL_CLOSED"));
        assert.equal(node("terminalInput").value, draft, "A failed send keeps the draft available");
      }
    } finally {
      inputDelay?.release.resolve();
      inputDelay = undefined;
      storedJob!.status = "failed";
      storedJob!.updatedAt = "2026-09-09T00:00:02Z";
      node("jobList").children[0].children[0].fire("click");
      await until(() => node("jobStatus").textContent === "失败");
      controller.terminate();
      controller = undefined;
    }
  });
  await context.test("reopening or reconnecting a terminal shares pending input and EOF order", async () => {
    for (const reconnect of [false, true]) {
      controller = new InteractiveProcessController();
      const delivered: string[] = [];
      const ended = deferred();
      controller.attach((event) => {
        delivered.push(event.type === "input" ? event.data.toString() : event.type);
        if (event.type === "eof") ended.resolve();
      });
      const delay = { entered: deferred(), release: deferred() };
      inputDelay = delay;
      const controls = () => requests.filter((request) => /\/jobs\/job-1\/(input|eof)$/.test(request.path));
      const before = controls().length;
      try {
        node("runButton").fire("click");
        await until(() => node("jobStatus").textContent === "运行中" && !node("terminalInputForm").hidden);
        screens.at(-1)!.input("a");
        await delay.entered.promise;
        screens.at(-1)!.input("b");
        const previousScreens = screens.length;
        if (reconnect) node("authForm").fire("submit");
        else node("jobList").children[0].children[0].fire("click");
        await until(() => screens.length > previousScreens && !node("terminalInputForm").hidden);
        screens.at(-1)!.input("c");
        node("terminalEofButton").fire("click");
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(delivered, ["a"], "The new terminal cannot bypass the previous terminal's pending request");
        assert.equal(controls().length, before + 1);
        delay.release.resolve();
        await ended.promise;
        assert.deepEqual(delivered, ["a", "b", "c", "eof"]);
        assert.deepEqual(controls().slice(before).map((request) => request.path.split("/").at(-1)), ["input", "input", "input", "eof"]);
      } finally {
        delay.release.resolve();
        inputDelay = undefined;
        storedJob!.status = "failed";
        storedJob!.updatedAt = "2026-09-09T00:00:02Z";
        node("jobList").children[0].children[0].fire("click");
        await until(() => node("jobStatus").textContent === "失败");
        controller.terminate();
        controller = undefined;
      }
    }
  });
  await context.test("large terminal pastes preserve UTF-8 bytes and stay ahead of later input, replies and EOF", async () => {
    const terminals: PasteTerminal[] = [];
    class PasteTerminal extends xterm.Terminal {
      constructor(options: ConstructorParameters<typeof xterm.Terminal>[0]) { super(options); terminals.push(this); }
      override open(): void {
        // Only the DOM textarea is stubbed; xterm's parser, paste framing and
        // onData delivery are real, including its newline and bracketed-paste handling.
        const core = Reflect.get(this, "_core") as { textarea: unknown };
        core.textarea = { value: "", focus() {}, blur() {}, remove() {} };
      }
    }
    Object.assign(globalThis, { Terminal: PasteTerminal });
    const reopen = () => node("jobList").children[0].children[0].fire("click");
    const cases = [
      { text: "x".repeat(65535) },
      { text: "x".repeat(65536) },
      { text: "x".repeat(65537) },
      { text: "x".repeat(3 * 65536 + 17) },
      { text: "x".repeat(65536), bracketed: true },
      { text: "x".repeat(65535) + "汉" },
      { text: "汉😀\n".repeat(20000), bracketed: true },
      { text: "x".repeat(65536), form: true },
    ];
    try {
      for (const scenario of cases) {
        controller = new InteractiveProcessController();
        const delivered: Buffer[] = [];
        const ended = deferred();
        controller.attach((event) => { if (event.type === "input") delivered.push(event.data); else if (event.type === "eof") ended.resolve(); });
        const delay = { entered: deferred(), release: deferred() };
        inputDelay = delay;
        const controls = () => requests.filter((request) => /\/jobs\/job-1\/(input|eof)$/.test(request.path));
        const before = controls().length;
        const normalized = scenario.text.replace(/\r?\n/g, "\r");
        const pasted = Buffer.from(scenario.form ? `${scenario.text}\r` : scenario.bracketed ? `\u001b[200~${normalized}\u001b[201~` : normalized);
        const chunks = Math.ceil(pasted.length / 65536);
        try {
          node("interactiveMode").checked = true;
          node("runButton").fire("click");
          await until(() => node("jobStatus").textContent === "运行中" && node("terminalOutput").textContent.includes("persisted output"));
          const screen = terminals.at(-1)!;
          if (scenario.bracketed) await new Promise<void>((resolve) => screen.write("\u001b[?2004h", resolve));
          if (scenario.form) {
            node("terminalInput").value = scenario.text;
            node("terminalInput").fire("input");
            node("terminalInputForm").fire("submit");
          } else screen.paste(scenario.text);
          await delay.entered.promise;
          screen.input("old keyboard", true);
          const previous = terminals.length;
          reopen();
          await until(() => terminals.length > previous && node("terminalOutput").textContent.includes("persisted output"));
          const current = terminals.at(-1)!;
          current.input("new keyboard", true);
          let reply = "";
          const response = current.onData((data) => { reply += data; });
          await new Promise<void>((resolve) => current.write("\u001b[6n", resolve));
          response.dispose();
          assert.match(reply, /^\u001b\[\d+;\d+R$/);
          node("terminalEofButton").fire("click");
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(controls().length, before + 1, "The entire paste owns the shared lane until its first response is released");
          assert.deepEqual(Buffer.concat(delivered), pasted.subarray(0, 65536));
          delay.release.resolve();
          await ended.promise;
          assert.deepEqual(Buffer.concat(delivered.slice(0, chunks)), pasted, "Concatenated chunks retain every byte, including split UTF-8 characters and paste framing");
          assert.deepEqual(Buffer.concat(delivered), Buffer.concat([pasted, Buffer.from(`old keyboardnew keyboard${reply}`)]));
          assert.ok(delivered.every((data) => data.length <= 65536));
          const sent = controls().slice(before);
          assert.deepEqual(sent.map((request) => request.path.split("/").at(-1)), [...Array(chunks + 3).fill("input"), "eof"]);
          assert.ok(sent.filter((request) => request.path.endsWith("/input")).every((request) => String(request.body.dataBase64).length <= 87384), "Every request fits the actual HTTP Base64 limit");
        } finally {
          delay.release.resolve();
          inputDelay = undefined;
          storedJob!.status = "failed";
          storedJob!.updatedAt = "2026-09-09T00:00:02Z";
          reopen();
          await until(() => node("jobStatus").textContent === "失败");
          controller.terminate();
          controller = undefined;
        }
      }
    } finally {
      Object.assign(globalThis, { Terminal: MockTerminal });
      for (const screen of terminals) screen.dispose();
    }
  });
  node("saveCheckpointButton").fire("click");
  await until(() => requests.some((request) => request.path.endsWith("/checkpoint")));
  assert.deepEqual(requests.find((request) => request.path.endsWith("/checkpoint"))!.body, { envKeys: [] });
  node("taskExampleButton").fire("click");
  node("saveTasksButton").fire("click");
  await until(() => requests.some((request) => request.path === "/api/v1/tasks" && request.method === "POST"));
  const manifest = requests.find((request) => request.path === "/api/v1/tasks" && request.method === "POST")!.body;
  assert.equal(manifest.schemaVersion, 1);
  assert.match(JSON.stringify(manifest), /\$\{target\}/);
  await until(() => !node("saveTasksButton").disabled && !node("saveCheckpointButton").disabled);
  await context.test("task edits made during either save or refresh remain unsaved in the editor", async () => {
    for (const method of ["POST", "GET"]) {
      const submitted = { ...manifest, tasks: [{ id: `submitted-${method.toLowerCase()}`, steps: [{ id: "print", input: { kind: "argv", argv: ["echo", "original"] } }] }] };
      const edited = JSON.stringify({ ...submitted, tasks: [{ ...submitted.tasks[0], title: "Changed during save" }] });
      node("taskManifest").value = JSON.stringify(submitted);
      node("taskManifest").fire("input");
      const delay = { method, entered: deferred(), release: deferred() };
      taskDelay = delay;
      try {
        node("saveTasksButton").fire("click");
        await delay.entered.promise;
        node("taskManifest").value = edited;
        node("taskManifest").fire("input");
      } finally { delay.release.resolve(); }
      await until(() => !node("saveTasksButton").disabled);
      assert.equal(node("taskManifest").value, edited, `Edits survive the pending ${method} response`);
      assert.deepEqual(storedTasks, submitted, "Only the submitted revision was saved");
      assert.match(node("toast").textContent, /后续修改尚未保存/);
      node("tasksLocation").textContent = "Waiting for refresh";
      node("refreshTasksButton").fire("click");
      await until(() => node("tasksLocation").textContent === "");
      assert.equal(node("taskManifest").value, edited, "A later refresh still treats the retained changes as unsaved");
      node("saveTasksButton").fire("click");
      await until(() => !node("saveTasksButton").disabled);
      assert.deepEqual(storedTasks, JSON.parse(edited), "The retained revision can be saved with the next click");
      assert.match(node("toast").textContent, /^项目任务清单已保存。$/);
    }
  });
  await context.test("an older task refresh cannot replace a manifest after its save and latest refresh complete", async () => {
    const previous = { schemaVersion: 1, tasks: [{ id: "old-task", steps: [{ id: "print", input: { kind: "argv", argv: ["echo", "old"] } }] }] };
    const next = { schemaVersion: 1, tasks: [{ id: "new-task", steps: [{ id: "print", input: { kind: "argv", argv: ["echo", "new"] } }] }] };
    node("taskManifest").value = JSON.stringify(previous);
    node("taskManifest").fire("input");
    node("saveTasksButton").fire("click");
    await until(() => !node("saveTasksButton").disabled);
    node("taskManifest").value = JSON.stringify(next);
    node("taskManifest").fire("input");
    const delay = { method: "GET", entered: deferred(), release: deferred() };
    taskDelay = delay;
    try {
      node("refreshTasksButton").fire("click");
      await delay.entered.promise;
      node("saveTasksButton").fire("click");
      await until(() => !node("saveTasksButton").disabled);
      assert.deepEqual(JSON.parse(node("taskManifest").value), next);
      assert.equal(node("taskSelect").value, "new-task");
      delay.release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(JSON.parse(node("taskManifest").value), next, "The editor retains the saved revision after the old GET arrives");
      assert.equal(node("taskSelect").value, "new-task", "The runnable task list also retains the latest response");
      assert.match(node("taskStepsPreview").textContent, /echo new/);
      node("saveTasksButton").fire("click");
      await until(() => !node("saveTasksButton").disabled);
      assert.deepEqual(storedTasks, next, "A subsequent save cannot roll back the new manifest");
    } finally { delay.release.resolve(); taskDelay = undefined; }
  });
  await context.test("task refresh retains edited parameters and marks removed enum choices invalid", async () => {
    const task = { id: "parameter-drafts", parameters: { target: { type: "string", default: "production", required: true }, mode: { type: "enum", values: ["quick", "full"], default: "quick" }, removed: { type: "string", default: "old" } }, steps: [{ id: "print", input: { kind: "argv", argv: ["echo", "${target}"] } }] };
    storedTasks = { schemaVersion: 1, tasks: [task] };
    const fields = () => node("taskParameters").querySelectorAll("[data-parameter]");
    const field = (name: string) => fields().find((candidate) => candidate.dataset.parameter === name)!;
    node("refreshTasksButton").fire("click");
    await until(() => node("taskSelect").value === task.id);
    const delay = { method: "GET", entered: deferred(), release: deferred() };
    taskDelay = delay;
    try {
      node("refreshTasksButton").fire("click");
      await delay.entered.promise;
      field("target").value = "staging";
      field("target").fire("input");
      field("mode").value = "full";
      field("mode").fire("change");
      field("target").focus();
      field("target").setSelectionRange(2, 5, "backward");
      delay.release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(field("target").value, "staging", "An edit made while the GET waits survives its response");
      assert.equal(field("mode").value, "full");
      assert.equal(activeElement, field("target"), "Refreshing keeps focus on the field being edited");
      assert.deepEqual([field("target").selectionStart, field("target").selectionEnd, field("target").selectionDirection], [2, 5, "backward"]);
      const before = field("target");
      node("refreshTasksButton").fire("click");
      await until(() => field("target") !== before);
      assert.equal(field("target").value, "staging", "A later ordinary refresh retains the same task's draft");
      assert.equal(field("mode").value, "full");
      storedTasks = { schemaVersion: 1, tasks: [{ ...task, parameters: { target: { type: "string", default: "new default", required: true }, mode: { type: "enum", values: ["quick", "safe"], default: "safe" }, added: { type: "string", default: "fresh" } } }] };
      node("refreshTasksButton").fire("click");
      await until(() => Boolean(field("added")));
      assert.equal(field("target").value, "staging", "A changed default cannot silently replace an existing draft");
      assert.equal(field("removed"), undefined);
      assert.equal(field("added").value, "fresh");
      assert.equal(field("mode").value, "full", "A removed choice stays visible instead of changing to another value");
      assert.match(field("mode").validationMessage, /已失效/);
      assert.equal(field("mode").children.find((option) => option.value === "full")!.disabled, true);
      const submissions = () => requests.filter((request) => request.path === "/api/v1/jobs" && request.method === "POST");
      const count = submissions().length;
      node("taskRunForm").fire("submit");
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(submissions().length, count, "Even a direct submit cannot run with an obsolete enum value");
      field("mode").value = "safe";
      field("mode").fire("change");
      assert.equal(field("mode").validationMessage, "");
      node("taskRunForm").fire("submit");
      await until(() => submissions().length === count + 1 && !node("runTaskButton").disabled);
      assert.deepEqual(submissions().at(-1)!.body.parameters, { target: "staging", mode: "safe", added: "fresh" });
      storedTasks = { schemaVersion: 1, tasks: [task, { ...task, id: "other-parameters", parameters: { target: { type: "string", default: "other task" } } }] };
      node("refreshTasksButton").fire("click");
      await until(() => node("taskSelect").children.some((option) => option.value === "other-parameters"));
      node("taskSelect").value = "other-parameters";
      node("taskSelect").fire("change");
      assert.equal(field("target").value, "other task", "Switching task identities does not copy the previous task's parameters");
    } finally { delay.release.resolve(); taskDelay = undefined; }
  });
  // The server restarts with both remembered sessions gone and a new live session.
  liveSessions.clear();
  liveSessions.set("session-fresh", "/workspace/restored");
  node("allHistory").checked = true;
  node("authForm").fire("submit");
  await until(() => node("sessionSelect").value === "session-fresh" && node("jobList").textContent.includes("test job"));
  assert.deepEqual(node("sessionSelect").children.map((option) => option.value), ["session-fresh"]);
  assert.equal(node("cwdInput").value, "/workspace/restored");
  assert.equal(sessionCount, 2, "An existing live session is selected without creating another");
  assert.equal(saved.get(storageKey("http://api.test"))!.includes("session-2"), false);
  liveSessions.set("session-other", "/workspace/other");
  node("authForm").fire("submit");
  await until(() => node("sessionSelect").children.length === 2);
  assert.equal(node("sessionSelect").value, "session-fresh", "A live current session remains selected on reconnect");
  await context.test("a delayed history response cannot replace a newer session selection", async () => {
    node("allHistory").checked = true;
    otherJobs = [
      { jobId: "job-other", sessionId: "session-other", label: "Other session job", status: "completed", createdAt: "2026-09-09T00:00:00Z", steps: [], artifacts: [] },
      { jobId: "job-fresh", sessionId: "session-fresh", label: "Fresh session job", status: "completed", createdAt: "2026-09-09T00:00:00Z", steps: [], artifacts: [] },
    ];
    const delay = { entered: deferred(), release: deferred() };
    jobsDelay = delay;
    try {
      node("sessionSelect").value = "session-other";
      node("sessionSelect").fire("change");
      await delay.entered.promise;
      node("sessionSelect").value = "session-fresh";
      node("sessionSelect").fire("change");
      await until(() => node("jobTitle").textContent === "Fresh session job");
      delay.release.resolve();
      // Drain the old response's promise chain without a wall-clock delay.
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(node("sessionSelect").value, "session-fresh");
      assert.equal(node("jobTitle").textContent, "Fresh session job");
      assert.equal(requests.some((request) => request.path === "/api/v1/jobs/job-other"), false, "The superseded selection must not open its job");
    } finally { delay.release.resolve(); jobsDelay = undefined; }
  });
  await context.test("every pending session transition prevents commands and tasks from using the previous session", async () => {
    storedTasks = { schemaVersion: 1, tasks: [{ id: "pending-task", steps: [{ id: "print", input: { kind: "argv", argv: ["echo", "ready"] } }] }] };
    node("refreshTasksButton").fire("click");
    await until(() => node("taskSelect").value === "pending-task" && !node("runTaskButton").disabled);
    checkpoints = [{ checkpointId: "checkpoint-1", name: "Saved session", cwd: "/workspace/restored", createdAt: "2026-09-09T00:00:00Z" }];
    node("saveCheckpointButton").fire("click");
    await until(() => node("checkpointList").children[0]?.children.length === 3);
    node("interactiveMode").checked = false;
    node("commandInput").value = "echo current session";
    const submissions = () => requests.filter((request) => request.path === "/api/v1/jobs" && request.method === "POST");
    const cases = [
      { path: () => "/api/v1/sessions/session-other", method: "GET", start: () => { node("sessionSelect").value = "session-other"; node("sessionSelect").fire("change"); } },
      { path: () => "/api/v1/sessions", method: "POST", start: () => node("newSessionButton").fire("click") },
      { path: () => `/api/v1/sessions/${node("sessionSelect").value}/fork`, method: "POST", start: () => node("forkSessionButton").fire("click") },
      { path: () => "/api/v1/checkpoints/checkpoint-1/restore", method: "POST", start: () => node("checkpointList").children[0].children[1].fire("click") },
      { path: () => "/api/v1/capabilities", method: "GET", start: () => node("authForm").fire("submit") },
      { path: () => "/api/v1/sessions/expired", method: "GET", start: () => { node("sessionSelect").value = "expired"; node("sessionSelect").fire("change"); } },
    ];
    for (const scenario of cases) {
      const delay = { path: scenario.path(), method: scenario.method, entered: deferred(), release: deferred() };
      requestDelay = delay;
      const before = submissions().length;
      try {
        scenario.start();
        await delay.entered.promise;
        assert.equal(node("runButton").disabled, true, delay.path);
        assert.equal(node("runTaskButton").disabled, true, delay.path);
        // Shortcuts and form submissions must be guarded even without a native disabled-button check.
        node("commandInput").fire("keydown", { key: "Enter", ctrlKey: true });
        await new Promise<void>((resolve) => setImmediate(resolve));
        node("taskRunForm").fire("submit");
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(submissions().length, before, `No work is submitted while ${delay.path} is unresolved`);
        assert.equal(node("runTaskButton").disabled, true, "A rejected submission cannot re-enable controls during selection");
      } finally { delay.release.resolve(); }
      await until(() => !node("runButton").disabled && !node("runTaskButton").disabled);
      const selected = node("sessionSelect").value;
      assert.ok(liveSessions.has(selected), "Failure restores the previous valid selection");
      node("runButton").fire("click");
      await until(() => submissions().length === before + 1 && !node("runButton").disabled);
      assert.equal(submissions().at(-1)!.body.sessionId, selected);
      assert.equal(submissions().at(-1)!.body.cwd, liveSessions.get(selected));
      node("taskRunForm").fire("submit");
      await until(() => submissions().length === before + 2 && !node("runTaskButton").disabled);
      assert.equal(submissions().at(-1)!.body.sessionId, selected);
      assert.equal(submissions().at(-1)!.body.taskId, "pending-task");
    }
    const older = { path: "/api/v1/sessions/session-other", method: "GET", entered: deferred(), release: deferred() };
    const newer = { path: "/api/v1/sessions/session-fresh", method: "GET", entered: deferred(), release: deferred() };
    try {
      requestDelay = older;
      node("sessionSelect").value = "session-other";
      node("sessionSelect").fire("change");
      await older.entered.promise;
      requestDelay = newer;
      node("sessionSelect").value = "session-fresh";
      node("sessionSelect").fire("change");
      await newer.entered.promise;
      older.release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(node("runButton").disabled, true, "Finishing a superseded selection leaves the latest selection guarded");
      assert.equal(node("runTaskButton").disabled, true);
    } finally { older.release.resolve(); newer.release.resolve(); requestDelay = undefined; }
    await until(() => node("sessionSelect").value === "session-fresh" && !node("runTaskButton").disabled);
  });
  await context.test("real xterm answers new queries once across replay and reconnect while keeping user input", async () => {
    let writeDelay: RequestDelay | undefined;
    let painted = deferred();
    let paintMarker = "page painted";
    const terminals: HeadlessTerminal[] = [];
    class HeadlessTerminal extends xterm.Terminal {
      private writes = Promise.resolve();
      constructor(options: ConstructorParameters<typeof xterm.Terminal>[0]) { super(options); terminals.push(this); }
      override open(): void {}
      override write(data: string | Uint8Array, callback?: () => void): void {
        const delay = writeDelay;
        writeDelay = undefined;
        this.writes = this.writes.then(async () => {
          if (delay) { delay.entered.resolve(); await delay.release.promise; }
          await new Promise<void>((resolve) => super.write(data, () => {
            callback?.();
            if (Buffer.from(data).toString() === paintMarker) painted.resolve();
            resolve();
          }));
        });
      }
    }
    Object.assign(globalThis, { Terminal: HeadlessTerminal });
    controller = new InteractiveProcessController();
    const delivered: string[] = [];
    controller.attach((event) => { if (event.type === "input") delivered.push(event.data.toString()); });
    const output = (sequence: number, data: string) => ({ type: "output", sequence, stream: "stdout", dataBase64: textToBase64(data) });
    jobEvents = [output(0, "\u001b[6"), output(1, "n\u001b[6n\u001b[c\u001bP$qm\u001b\\\u001b[?1004h"), output(2, "page painted")];
    const reopen = () => node("jobList").children.find((row) => row.children[0]?.textContent.includes("test job"))!.children[0].fire("click");
    try {
      const delay = { entered: deferred(), release: deferred() };
      writeDelay = delay;
      node("interactiveMode").checked = true;
      node("runButton").fire("click");
      try {
        await delay.entered.promise;
        terminals.at(-1)!.input("typed while first write waits", true);
        await until(() => delivered.length === 1);
        assert.deepEqual(delivered, ["typed while first write waits"]);
      } finally { delay.release.resolve(); }
      await painted.promise;
      await until(() => delivered.length === 6);
      assert.deepEqual(delivered.slice(1), ["\u001b[1;1R", "\u001b[1;1R", "\u001b[?1;2c", "\u001bP1$r0m\u001b\\", "\u001b[O"], "Split queries, multiple responses and enabling focus reporting are answered on the first view");

      const replayDelay = { entered: deferred(), release: deferred() };
      writeDelay = replayDelay;
      painted = deferred();
      reopen();
      try {
        await replayDelay.entered.promise;
        terminals.at(-1)!.input("\u001b[1;1R", true);
        await until(() => delivered.length === 7);
      } finally { replayDelay.release.resolve(); }
      await painted.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(delivered.length, 7, "Historical replies are suppressed, while identical bytes from the user still pass through");
      terminals.at(-1)!.input("\u001b[I");
      await until(() => delivered.length === 8);
      assert.equal(delivered[7], "\u001b[I", "A subsequent browser focus notification is forwarded outside the query parser");

      // Hold an actual follow poll, then deliver a byte-identical query at a new event sequence.
      const pollDelay = { path: "/api/v1/jobs/job-1/events", method: "GET", entered: deferred(), release: deferred() };
      requestDelay = pollDelay;
      try {
        await pollDelay.entered.promise;
        painted = deferred();
        paintMarker = "live page painted";
        jobEvents.push(output(3, "\u001b[6n"), output(4, paintMarker));
      } finally { pollDelay.release.resolve(); }
      await painted.promise;
      await until(() => delivered.length === 9);
      assert.equal(delivered[8], "\u001b[1;13R", "A fresh query is answered using the current screen state");
      assert.deepEqual(JSON.parse(saved.get(storageKey("http://api.test", "terminal-replies:job-1"))!), { sequence: 3, count: 1 });
      painted = deferred();
      node("authForm").fire("submit");
      await painted.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(delivered.length, 9, "Reconnecting and opening the job again does not resend its replies");

      // A newly opened job loads its cursor from storage, as after reloading the page.
      saved.set(storageKey("http://api.test", "terminal-replies:job-persisted"), JSON.stringify({ sequence: 3, count: 1 }));
      otherJobs.push({ ...storedJob, jobId: "job-persisted", label: "Persisted terminal" });
      node("refreshHistoryButton").fire("click");
      await until(() => node("jobList").textContent.includes("Persisted terminal"));
      painted = deferred();
      node("jobList").children.find((row) => row.children[0]?.textContent.includes("Persisted terminal"))!.children[0].fire("click");
      await painted.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(delivered.length, 9, "The stored cursor also suppresses history in a new terminal response tracker");
    } finally {
      writeDelay?.release.resolve();
      requestDelay?.release.resolve();
      requestDelay = undefined;
      jobEvents = undefined;
      Object.assign(globalThis, { Terminal: MockTerminal });
      storedJob!.status = "failed";
      storedJob!.updatedAt = "2026-09-09T00:00:02Z";
      reopen();
      await until(() => node("jobStatus").textContent === "失败");
      controller.terminate();
      controller = undefined;
      for (const screen of terminals) screen.dispose();
    }
  });
  await context.test("obsolete previews and their failures cannot replace newer console actions", async () => {
    const originalSession = node("sessionSelect").value;
    liveSessions.set("preview-session", "/workspace/preview");
    otherJobs = [
      { jobId: "preview-history", sessionId: originalSession, label: "Selected history", status: "completed", createdAt: "2026-09-09T00:00:00Z", steps: [], artifacts: [] },
      { jobId: "preview-session-job", sessionId: "preview-session", label: "Selected session", status: "completed", createdAt: "2026-09-09T00:00:00Z", steps: [], artifacts: [] },
    ];
    node("allHistory").checked = true;
    node("authForm").fire("submit");
    await until(() => node("sessionSelect").children.some((option) => option.value === "preview-session") && node("jobList").textContent.includes("Selected history") && !node("runButton").disabled);
    const paint = () => { for (const callback of [...frames.values()]) callback(); };
    const snapshot = () => ({ output: node("terminalOutput").textContent, title: node("jobTitle").textContent, status: node("jobStatus").textContent, time: node("executionTime").textContent, session: node("sessionSelect").value, terminalHidden: node("interactiveTerminal").hidden, connection: node("connectionLabel").textContent, authorization: node("authDialog").open, authError: node("authError").textContent, toast: node("toast").textContent });
    const reopen = () => node("jobList").children.find((row) => row.children[0]?.textContent.includes("test job"))!.children[0].fire("click");
    for (const action of ["run", "task", "history", "session", "preview", "clear"]) {
      for (const outcome of ["success", "unauthorized", "network"]) {
        const delay = { entered: deferred(), release: deferred(), ...(outcome === "unauthorized" ? { status: 401 } : {}), ...(outcome === "network" ? { networkError: true } : {}) };
        previewDelay = delay;
        node("commandInput").value = `old-preview-${action}-${outcome}`;
        node("explainButton").fire("click");
        try {
          await delay.entered.promise;
          if (action === "run" || action === "task") {
            controller = new InteractiveProcessController();
            controller.attach(() => {});
            if (action === "run") {
              node("interactiveMode").checked = true;
              node("commandInput").value = "new command";
              node("runButton").fire("click");
            } else node("taskRunForm").fire("submit");
            await until(() => node("jobStatus").textContent === "运行中" && node("terminalOutput").textContent.includes("persisted output"));
          } else if (action === "history") {
            node("jobList").children.find((row) => row.children[0]?.textContent.includes("Selected history"))!.children[0].fire("click");
            await until(() => node("jobTitle").textContent === "Selected history" && node("terminalOutput").textContent.includes("persisted output"));
          } else if (action === "session") {
            const selected = node("sessionSelect").value === "preview-session" ? originalSession : "preview-session";
            node("sessionSelect").value = selected;
            node("sessionSelect").fire("change");
            await until(() => node("sessionLabel").textContent === selected && !node("runButton").disabled && node("terminalOutput").textContent.includes("persisted output"));
          } else if (action === "preview") {
            node("commandInput").value = "new-preview";
            node("explainButton").fire("click");
            await until(() => node("executionTime").textContent === "仅预览");
          } else node("clearButton").fire("click");
          paint();
          if (action === "preview") assert.match(node("terminalOutput").textContent, /new-preview/);
          const expected = snapshot();
          delay.release.resolve();
          await new Promise<void>((resolve) => setImmediate(resolve));
          paint();
          assert.deepEqual(snapshot(), expected, `${outcome} from the old preview must not change the ${action} result, connection or authorization state`);
        } finally {
          delay.release.resolve();
          previewDelay = undefined;
          if (controller) {
            storedJob!.status = "failed";
            storedJob!.updatedAt = "2026-09-09T00:00:02Z";
            reopen();
            await until(() => node("jobStatus").textContent === "失败");
            controller.terminate();
            controller = undefined;
          }
        }
      }
    }
    // An obsolete preview is already invalid while a new submission still awaits its response.
    const preview = { entered: deferred(), release: deferred() };
    const submission = { path: "/api/v1/jobs", method: "POST", entered: deferred(), release: deferred() };
    previewDelay = preview;
    node("commandInput").value = "preview before submission";
    node("explainButton").fire("click");
    try {
      await preview.entered.promise;
      requestDelay = submission;
      node("runButton").fire("click");
      await submission.entered.promise;
      const expected = snapshot();
      preview.release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      paint();
      assert.deepEqual(snapshot(), expected);
    } finally { preview.release.resolve(); submission.release.resolve(); previewDelay = undefined; requestDelay = undefined; }
    await until(() => !node("runButton").disabled);
    const currentFailure = { entered: deferred(), release: deferred(), status: 400 };
    previewDelay = currentFailure;
    node("explainButton").fire("click");
    await currentFailure.entered.promise;
    currentFailure.release.resolve();
    await until(() => node("toast").textContent.includes("PREVIEW_FAILED"));
    assert.equal(node("authDialog").open, false, "An ordinary current preview error still surfaces without requesting authorization");
  });
  await context.test("old history responses and errors cannot replace a newly submitted job or its connection state", async () => {
    const snapshot = () => ({ history: node("jobList").textContent, title: node("jobTitle").textContent, status: node("jobStatus").textContent, connection: node("connectionLabel").textContent, authorization: node("authDialog").open, authError: node("authError").textContent, toast: node("toast").textContent });
    for (const outcome of ["success", "http", "unauthorized", "network"]) {
      storedJob = { ...storedJob, label: `Old history snapshot: ${outcome}` };
      const delay = { entered: deferred(), release: deferred(), ...(outcome === "http" ? { status: 400 } : outcome === "unauthorized" ? { status: 401 } : outcome === "network" ? { networkError: true } : {}) };
      jobsDelay = delay;
      node("refreshHistoryButton").fire("click");
      try {
        await delay.entered.promise;
        node("commandInput").value = `printf new-${outcome}`;
        node("interactiveMode").checked = false;
        node("runButton").fire("click");
        await until(() => !node("runButton").disabled && node("jobList").textContent.includes("test job") && node("jobStatus").textContent === "失败");
        const expected = snapshot();
        assert.equal(node("connectionLabel").textContent, "已连接");
        assert.equal(node("authDialog").open, false);
        delay.release.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(snapshot(), expected, `An obsolete ${outcome} response cannot undo the current history, connection or authorization state`);
        assert.equal(node("jobList").textContent.includes("Old history snapshot"), false);
      } finally { delay.release.resolve(); jobsDelay = undefined; }
    }
    const currentFailure = { entered: deferred(), release: deferred(), status: 400 };
    jobsDelay = currentFailure;
    node("refreshHistoryButton").fire("click");
    try {
      await currentFailure.entered.promise;
      currentFailure.release.resolve();
      await until(() => node("toast").textContent.includes("HISTORY_FAILED"));
      assert.match(node("jobList").textContent, /test job/, "A current failed refresh reports its error without discarding the last successful list");
    } finally { currentFailure.release.resolve(); jobsDelay = undefined; }
  });
  await context.test("terminal replies confirm delivery, retry failures and bound pending positions across replay", async () => {
    let painted = deferred();
    const terminals: ReplyTerminal[] = [];
    class ReplyTerminal extends xterm.Terminal {
      constructor(options: ConstructorParameters<typeof xterm.Terminal>[0]) { super(options); terminals.push(this); }
      override open(): void {}
      override write(data: string | Uint8Array, callback?: () => void): void {
        super.write(data, () => { callback?.(); if (Buffer.from(data).toString() === "reply page painted") painted.resolve(); });
      }
    }
    const originalFetch = globalThis.fetch;
    const firstResponse = { entered: deferred(), release: deferred() };
    const inputAttempts: string[] = [];
    globalThis.fetch = async (input, options) => {
      if (String(input).endsWith("/input")) {
        inputAttempts.push(Buffer.from(JSON.parse(String(options?.body)).dataBase64, "base64").toString());
        if (inputAttempts.length === 1) {
          firstResponse.entered.resolve();
          await firstResponse.release.promise;
          return Response.json({ error: { code: "AUTH_REQUIRED", message: "Token expired before input delivery" } }, { status: 401 });
        }
      }
      return originalFetch(input, options);
    };
    Object.assign(globalThis, { Terminal: ReplyTerminal });
    controller = new InteractiveProcessController();
    const delivered: string[] = [];
    const markers = new Map<string, ReturnType<typeof deferred>>();
    controller.attach((event) => {
      if (event.type === "input") {
        const text = event.data.toString();
        delivered.push(text);
        markers.get(text)?.resolve();
      }
    });
    const marker = (text: string) => {
      const seen = deferred();
      markers.set(text, seen);
      terminals.at(-1)!.input(text, true);
      return seen.promise;
    };
    const output = (sequence: number, data: string) => ({ type: "output", sequence, stream: "stdout", dataBase64: textToBase64(data) });
    const key = storageKey("http://api.test", "terminal-replies:job-1");
    const previousProgress = saved.get(key);
    jobEvents = [output(100, "\u001b[6n".repeat(300)), output(101, "reply page painted")];
    const reopen = () => node("jobList").children.find((row) => row.children[0]?.textContent.includes("test job"))!.children[0].fire("click");
    try {
      node("interactiveMode").checked = true;
      node("runButton").fire("click");
      await firstResponse.entered.promise;
      await painted.promise;
      assert.equal(saved.get(key), previousProgress, "Pending replies do not advance the confirmed cursor");
      assert.match(node("toast").textContent, /自动回复等待过多/, "Reply metadata has a bounded backlog");
      painted = deferred();
      reopen();
      await painted.promise;
      assert.equal(inputAttempts.length, 1, "A new terminal does not queue duplicates of pending replies");
      const afterPending = marker("keyboard behind pending replies");
      firstResponse.release.resolve();
      await afterPending;
      assert.equal(node("authDialog").open, true);
      assert.equal(inputAttempts.length, 257, "Only 256 reply positions are queued, while normal keyboard input still proceeds");
      assert.deepEqual(delivered, [...Array<string>(255).fill("\u001b[1;1R"), "keyboard behind pending replies"]);
      assert.deepEqual(JSON.parse(saved.get(key)!), { sequence: 100, count: 256, retry: [{ sequence: 100, count: 1 }] }, "Later confirmed replies retain the earlier failure as a retry exception");

      painted = deferred();
      node("tokenInput").value = "updated-valid-token";
      node("authForm").fire("submit");
      await painted.promise;
      await marker("keyboard behind retried replies");
      assert.equal(node("authDialog").open, false);
      assert.deepEqual(delivered.slice(256), [...Array<string>(45).fill("\u001b[1;1R"), "keyboard behind retried replies"], "Reconnect retries the failed reply and the 44 replies deferred by the capacity limit");
      assert.deepEqual(JSON.parse(saved.get(key)!), { sequence: 100, count: 300 });
      const confirmedCount = inputAttempts.length;
      painted = deferred();
      reopen();
      await painted.promise;
      await marker("keyboard after confirmed replay");
      assert.equal(inputAttempts.length, confirmedCount + 1, "Confirmed replies remain suppressed on later replay");

      // A fresh tracker restores retry exceptions after a page reload, without
      // resending the later reply whose successful delivery was already saved.
      const restoredKey = storageKey("http://api.test", "terminal-replies:job-retry-restored");
      saved.set(restoredKey, JSON.stringify({ sequence: 200, count: 2, retry: [{ sequence: 200, count: 1 }] }));
      otherJobs.push({ ...storedJob, jobId: "job-retry-restored", label: "Restored failed reply" });
      jobEvents = [output(200, "\u001b[6n\u001b[6n"), output(201, "reply page painted")];
      node("refreshHistoryButton").fire("click");
      await until(() => node("jobList").textContent.includes("Restored failed reply"));
      const beforeRestored = delivered.length;
      painted = deferred();
      node("jobList").children.find((row) => row.children[0]?.textContent.includes("Restored failed reply"))!.children[0].fire("click");
      await painted.promise;
      await marker("keyboard after restored reply");
      assert.deepEqual(delivered.slice(beforeRestored), ["\u001b[1;1R", "keyboard after restored reply"]);
      assert.deepEqual(JSON.parse(saved.get(restoredKey)!), { sequence: 200, count: 2 });
    } finally {
      firstResponse.release.resolve();
      globalThis.fetch = originalFetch;
      Object.assign(globalThis, { Terminal: MockTerminal });
      jobEvents = undefined;
      storedJob!.status = "failed";
      storedJob!.updatedAt = "2026-09-10T00:00:00Z";
      reopen();
      await until(() => node("jobStatus").textContent === "失败");
      controller.terminate();
      await new Promise<void>((resolve) => setImmediate(resolve));
      controller = undefined;
      for (const screen of terminals) screen.dispose();
    }
  });
  await context.test("background session refresh preserves cwd drafts while submitted and explicitly selected cwd can update", async () => {
    const createSession = async () => {
      const previous = node("sessionSelect").value;
      node("newSessionButton").fire("click");
      await until(() => node("sessionSelect").value !== previous && !node("runButton").disabled);
      return node("sessionSelect").value;
    };
    const explicitSession = await createSession();
    liveSessions.set(explicitSession, "/workspace/explicit-session");
    const sessionId = await createSession();
    const held: Array<RequestDelay> = [];
    const holdRefresh = () => {
      const delay = { path: `/api/v1/sessions/${sessionId}`, method: "GET", entered: deferred(), release: deferred() };
      held.push(delay);
      requestDelay = delay;
      return delay;
    };
    const releaseRefresh = async (delay: RequestDelay) => {
      delay.release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const edit = (value: string) => { node("cwdInput").value = value; node("cwdInput").fire("input"); };
    const submissions = () => requests.filter((request) => request.path === "/api/v1/jobs" && request.method === "POST");
    const reopen = () => node("jobList").children.find((row) => row.children[0]?.textContent.includes("test job"))!.children[0].fire("click");
    node("interactiveMode").checked = false;
    node("commandInput").value = "echo cwd draft";
    try {
      const completing = holdRefresh();
      node("runButton").fire("click");
      await completing.entered.promise;
      await until(() => !node("runButton").disabled);
      edit("/workspace/next-command");
      await releaseRefresh(completing);
      assert.equal(node("cwdInput").value, "/workspace/next-command", "An edit made during the completion refresh survives");

      const laterRefresh = holdRefresh();
      reopen();
      await laterRefresh.entered.promise;
      await releaseRefresh(laterRefresh);
      assert.equal(node("cwdInput").value, "/workspace/next-command", "A draft also survives refreshes started after the edit");
      liveSessions.set(sessionId, "/workspace/after-command");
      node("runButton").fire("click");
      await until(() => node("cwdInput").value === "/workspace/after-command" && !node("runButton").disabled);
      assert.equal(submissions().at(-1)!.body.cwd, "/workspace/next-command", "The next actual job uses the preserved draft");

      const submission = { path: "/api/v1/jobs", method: "POST", entered: deferred(), release: deferred() };
      held.push(submission);
      requestDelay = submission;
      edit("/workspace/submitted");
      node("runButton").fire("click");
      await submission.entered.promise;
      edit("/workspace/edited-during-submit");
      liveSessions.set(sessionId, "/workspace/server-after-submit");
      submission.release.resolve();
      await until(() => node("sessionSelect").children.some((option) => option.value === sessionId && option.textContent.includes("/workspace/server-after-submit")) && !node("runButton").disabled);
      assert.equal(submissions().at(-1)!.body.cwd, "/workspace/submitted");
      assert.equal(node("cwdInput").value, "/workspace/edited-during-submit", "Accepting an older submission does not consume a later cwd edit");

      // Loading a historical command changes cwd programmatically, without an
      // input event, and must receive the same protection as a typed draft.
      (storedJob!.steps as Array<Record<string, unknown>>)[0].cwd = "/workspace/from-history";
      const historyRefresh = holdRefresh();
      reopen();
      await historyRefresh.entered.promise;
      node("jobSteps").children[0].children[2].fire("click");
      await releaseRefresh(historyRefresh);
      assert.equal(node("cwdInput").value, "/workspace/from-history");
      const count = submissions().length;
      node("runButton").fire("click");
      await until(() => submissions().length === count + 1 && !node("runButton").disabled);
      assert.equal(submissions().at(-1)!.body.cwd, "/workspace/from-history");

      edit("/workspace/unsubmitted");
      node("sessionSelect").value = explicitSession;
      node("sessionSelect").fire("change");
      await until(() => node("sessionLabel").textContent === explicitSession && !node("runButton").disabled);
      assert.equal(node("cwdInput").value, "/workspace/explicit-session", "An explicit session selection replaces the previous session's cwd draft");
    } finally {
      for (const delay of held) delay.release.resolve();
      requestDelay = undefined;
    }
  });
  await context.test("background authorization failures preserve the open token draft and reopening uses the current token", async () => {
    const correctToken = "correct-valid-token";
    const incorrectToken = "incorrect-token-value";
    const originalFetch = globalThis.fetch;
    const oldPoll = { entered: deferred(), release: deferred() };
    let heldPoll = false;
    let holdNextPoll = false;
    const delayedCapabilities = { entered: deferred(), release: deferred() };
    let holdCapabilities = false;
    globalThis.fetch = async (input, options) => {
      const authorization = new Headers(options?.headers).get("authorization");
      if (holdCapabilities && authorization === `Bearer ${correctToken}` && String(input).includes("/api/v1/capabilities")) {
        holdCapabilities = false;
        delayedCapabilities.entered.resolve();
        await delayedCapabilities.release.promise;
      }
      if (holdNextPoll && String(input).includes("/events?") && !heldPoll) {
        holdNextPoll = false;
        heldPoll = true;
        oldPoll.entered.resolve();
        await oldPoll.release.promise;
        return Response.json({ error: { code: "UNAUTHORIZED", message: "Expired token" } }, { status: 401 });
      }
      if (authorization === `Bearer ${incorrectToken}`) {
        return Response.json({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }, { status: 401 });
      }
      return originalFetch(input, options);
    };
    node("tokenInput").value = correctToken;
    node("authForm").fire("submit");
    await until(() => requests.some((request) => request.path === "/api/v1/tasks" && request.headers.get("authorization") === `Bearer ${correctToken}`) && !node("runButton").disabled);
    controller = new InteractiveProcessController();
    controller.attach(() => {});
    node("interactiveMode").checked = true;
    node("commandInput").value = "echo authorization draft";
    node("runButton").fire("click");
    try {
      await until(() => node("jobStatus").textContent === "运行中");
      holdNextPoll = true;
      await oldPoll.entered.promise;
      node("tokenInput").value = incorrectToken;
      node("authForm").fire("submit");
      await until(() => node("authDialog").open);
      assert.equal(node("tokenInput").value, incorrectToken, "A newly opened authorization prompt starts with the current token");

      // An older successful reconnect may finish after a newer authorization
      // attempt has opened the dialog. It must not close that newer prompt.
      node("tokenInput").value = correctToken;
      holdCapabilities = true;
      node("authForm").fire("submit");
      await delayedCapabilities.entered.promise;
      node("connectionButton").fire("click");
      node("tokenInput").value = incorrectToken;
      node("authForm").fire("submit");
      await until(() => node("authDialog").open && /令牌无效/.test(node("authError").textContent));
      node("tokenInput").value = "replacement-token-being-entered";
      node("tokenInput").fire("input");
      const scheduledFrames = frames.size;
      delayedCapabilities.release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(node("authDialog").open, true, "A stale successful reconnect does not close the current authorization prompt");
      assert.equal(node("tokenInput").value, "replacement-token-being-entered", "A stale successful reconnect preserves the token draft");
      node("toast").textContent = "";
      const executionBeforeStalePoll = node("executionTime").textContent;
      oldPoll.release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(node("tokenInput").value, "replacement-token-being-entered", "A later poll's 401 does not replace the token being corrected");
      assert.equal(node("toast").textContent, "", "A stale poll's 401 does not create an error toast");
      assert.equal(node("executionTime").textContent, executionBeforeStalePoll, "A stale poll's 401 does not change the execution status");
      assert.equal(frames.size, scheduledFrames, "Repeated authorization failures do not request focus again");
      assert.equal(node("authDialog").open, true);
      assert.match(node("authError").textContent, /令牌无效/);

      const previousScreens = screens.length;
      node("tokenInput").value = correctToken;
      node("authForm").fire("submit");
      await until(() => screens.length > previousScreens && node("connectionLabel").textContent === "已连接");
      assert.equal(node("authDialog").open, false);
      node("connectionButton").fire("click");
      assert.equal(node("tokenInput").value, correctToken, "Reopening initializes from the token accepted by the latest connection");
      node("tokenInput").value = "discarded-unsent-token";
      node("authDialog").close();
      node("connectionButton").fire("click");
      assert.equal(node("tokenInput").value, correctToken, "Closing an unsent draft and reopening restores the current token");
    } finally {
      oldPoll.release.resolve();
      globalThis.fetch = originalFetch;
      storedJob!.status = "failed";
      storedJob!.updatedAt = "2026-09-10T00:00:01Z";
      node("tokenInput").value = correctToken;
      node("authForm").fire("submit");
      await until(() => node("jobStatus").textContent === "失败" && !node("runButton").disabled);
      controller.terminate();
      controller = undefined;
    }
  });
});
