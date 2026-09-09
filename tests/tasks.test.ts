import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PosixLoomService } from "../src/core/service.js";
import { RuntimeManager } from "../src/core/runtime.js";
import { acquireFileLock } from "../src/core/file-lock.js";
import { fileLaneKey } from "../src/core/state-files.js";
import { ProjectTaskStore, TASK_LIMITS, parseTaskDefinition, type TaskDefinition } from "../src/core/tasks.js";
import { deferred, runtimeFixture } from "./helpers/runtime-fixture.js";
import { stateStoreWorker } from "./helpers/state-store-worker.js";

const task = { id: "inspect", title: "Inspect project", parameters: { target: { type: "string", required: true }, mode: { type: "enum", values: ["quick", "full"], default: "quick" } }, steps: [{ id: "files", input: { kind: "argv", argv: ["rg", "--files", "${target}"] }, cwd: "/workspace", envDelta: { MODE: "selected:${mode}" } }], artifacts: ["/workspace/result-${mode}.json"] };
const manifestReader = (store: ProjectTaskStore) => store as unknown as { readManifest(): Promise<TaskDefinition[]> };

test("project tasks persist atomically and resolve data without splitting or recursive expansion", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime);
  const store = new ProjectTaskStore(service);
  assert.deepEqual(await store.list(), []);
  await store.save(task);
  const payload = "a b 'quoted' \"double\"; $(touch bad) ${mode}";
  const resolved = await new ProjectTaskStore(service).resolve("inspect", { target: payload });
  assert.deepEqual(resolved.steps[0].input, { kind: "argv", argv: ["rg", "--files", payload] });
  assert.equal(resolved.steps[0].envDelta?.MODE, "selected:quick");
  assert.deepEqual(resolved.artifacts, ["/workspace/result-quick.json"]);
  assert.equal(resolved.label, "Inspect project");
  assert.equal(JSON.parse(await readFile(store.manifestPath, "utf8")).schemaVersion, 1);
});

test("task parameters reject unknown, missing, nonstring, oversized and invalid enum values", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  await store.save(task);
  for (const parameters of [{}, { target: "src", extra: "x" }, { target: 1 }, { target: "a\0b" }, { target: "x".repeat(TASK_LIMITS.maxValueBytes + 1) }, { target: "src", mode: "unsafe" }]) {
    await assert.rejects(store.resolve("inspect", parameters), { code: "TASK_INVALID" });
  }
  await assert.rejects(store.resolve("absent", {}), { code: "TASK_NOT_FOUND" });
});

test("task declarations forbid parameter interpolation into shell text and interpreter code", () => {
  for (const input of [{ kind: "text", raw: "echo ${target}" }, { kind: "argv", argv: ["echo", "prefix=${target}"] }, { kind: "argv", argv: ["${target}", "hello"] }, { kind: "argv", argv: ["bash", "-lc", "${target}"] }, { kind: "argv", argv: ["node", "-e", "${target}"] }]) {
    assert.throws(() => parseTaskDefinition({ ...task, steps: [{ id: "one", input }] }), { code: "TASK_INVALID" });
  }
  const fixed = parseTaskDefinition({ ...task, steps: [{ id: "one", input: { kind: "text", raw: "printf '%s' \"$VALUE\"" }, envDelta: { VALUE: "${target}" } }] });
  assert.equal(fixed.steps[0].input.kind, "text");
});

test("interpreter task parameters cannot select options, source or a script", () => {
  const definition = (argv: string[]) => ({ ...task, steps: [{ id: "one", input: { kind: "argv", argv } }] });
  for (const argv of [
    ["node", "-e", "console.log(process.argv[1])", "${target}"],
    ["node", "${target}", "console.log(123)"],
    ["node", "--", "${target}"],
    ["node", "-e", "${target}", "--", "data"],
    ["node", "--require", "preload.js", "${target}"],
    ["node", "inspect", "${target}"],
    ["bash", "--rcfile", "startup.sh", "${target}"],
    ["bash", "-co", "emacs", "${target}"],
    ["bash", "-oc", "emacs", "${target}"],
    ["python", "-X", "dev", "${target}"],
    ["python3", "-m", "${target}"],
    ["perl", "-e", "print @ARGV", "${target}"],
    ["ruby", "-e", "puts ARGV", "${target}"],
    ["cmd", "/c", "echo", "${target}"],
    ["pwsh", "-Command", "Write-Output", "${target}"],
    ["powershell", "script.ps1", "${target}"],
    ["pwsh", "-File", "${target}"],
  ]) assert.throws(() => parseTaskDefinition(definition(argv)), { code: "TASK_INVALID" }, JSON.stringify(argv));
  for (const argv of [
    ["node", "script.js", "${target}"],
    ["node", "--", "script.js", "${target}"],
    ["node", "-e", "console.log(process.argv[1])", "--", "${target}"],
    ["bash", "-lc", "printf '%s' \"$1\"", "task", "${target}"],
    ["python", "-c", "import sys; print(sys.argv[1])", "${target}"],
    ["python3", "-m", "module", "${target}"],
    ["perl", "-e", "print @ARGV", "--", "${target}"],
    ["ruby", "-e", "puts ARGV", "--", "${target}"],
    ["pwsh", "-File", "script.ps1", "${target}"],
    ["node", "--require", "preload.js", "--eval=console.log(123)"],
  ]) assert.deepEqual(parseTaskDefinition(definition(argv)).steps[0].input, { kind: "argv", argv });
});

test("resolved Node task data remains literal even when it resembles interpreter options", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime), store = new ProjectTaskStore(service);
  const sessionId = service.createSession();
  await writeFile(join(root, "echo.cjs"), "process.stdout.write(process.argv[2])");
  await store.save({ ...task, id: "inline", artifacts: [], steps: [{ id: "print", input: { kind: "argv", argv: ["node", "-e", "process.stdout.write(process.argv[1])", "--", "${target}"] } }] });
  await store.save({ ...task, id: "script", artifacts: [], steps: [{ id: "print", input: { kind: "argv", argv: ["node", "echo.cjs", "${target}"] } }] });
  for (const id of ["inline", "script"]) {
    for (const value of ["--eval=console.log(123)", "--", "a b; 'quoted' 中文"]) {
      const resolved = await store.resolve(id, { target: value });
      const result = await service.execute({ sessionId, ...resolved.steps[0].input });
      assert.deepEqual(result.command, { kind: "exited", exitCode: 0 });
      assert.equal(result.stdout.toString(), value);
      assert.equal(result.stderr.toString(), "");
    }
  }
});

test("task manifests enforce strict shapes, bounds, step identity and declared templates", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  for (const malformed of [{ schemaVersion: 2, tasks: [] }, { schemaVersion: 1, tasks: [task, task] }, { schemaVersion: 1, tasks: [], extra: true }]) await assert.rejects(store.saveManifest(malformed), { code: "TASK_INVALID" });
  for (const malformed of [{ ...task, unknown: true }, { ...task, steps: [] }, { ...task, steps: [task.steps[0], task.steps[0]] }, { ...task, steps: [{ id: "x", input: { kind: "argv", argv: ["echo", "${missing}"] } }] }, { ...task, parameters: { name: { type: "enum", values: ["a"], default: "b" } } }]) await assert.rejects(store.save(malformed), { code: "TASK_INVALID" });
  assert.deepEqual(await store.list(), []);
});

test("resolved paths and environments revalidate parameter substitutions", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  await store.save({ id: "path", parameters: { dir: { type: "string", required: true } }, steps: [{ id: "one", input: { kind: "argv", argv: ["echo", "ok"] }, cwd: "/workspace/${dir}" }], artifacts: ["/workspace/${dir}/result.txt"] });
  await assert.rejects(store.resolve("path", { dir: "../outside" }), { code: "TASK_INVALID" });
  await store.save({ id: "env", parameters: { path: { type: "string" } }, steps: [{ id: "one", input: { kind: "argv", argv: ["echo"] }, envDelta: { PATH: "${path}" } }] });
  await assert.rejects(store.resolve("env", { path: "/unsafe" }), { code: "STATE_PATCH_REJECTED" });
  await assert.rejects(store.save({ id: "owned", steps: [{ id: "one", input: { kind: "argv", argv: ["echo"] }, envDelta: { HOME: "/tmp" } }] }), { code: "STATE_PATCH_REJECTED" });
});

test("concurrent task saves preserve both declarations and manifest replacements are validated", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const service = new PosixLoomService(runtime);
  const first = new ProjectTaskStore(service);
  const second = new ProjectTaskStore(service);
  await Promise.all([first.save({ ...task, id: "first" }), second.save({ ...task, id: "second" })]);
  assert.deepEqual((await first.list()).map((entry) => entry.id).sort(), ["first", "second"]);
  await first.delete("first");
  assert.equal((await first.list()).length, 1);
  await first.saveManifest({ schemaVersion: 1, tasks: [] });
  assert.deepEqual(await first.list(), []);
});

test("task transactions wait for another process before reading and preserve saves and deletes", { timeout: 15_000 }, async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  const options = { root, dataRoot: runtime.config.dataRoot, kind: "tasks" as const };
  for (const action of ["save", "delete"] as const) {
    const first = stateStoreWorker(context, { ...options, action, taskId: "first", pauseAfterRead: true });
    const read = await first.waitFor("read");
    assert.deepEqual(read.ids, action === "save" ? [] : ["first", "second"]);
    const second = stateStoreWorker(context, { ...options, taskId: action === "save" ? "second" : "third" });
    try {
      await second.waitFor("started");
      await delay(100);
      assert.equal(second.messages.some((message) => message.type === "read"), false, "The competing process must wait before reading shared state");
    } finally { first.release(); }
    assert.equal((await first.waitFor("result")).ok, true);
    assert.equal((await second.waitFor("result")).ok, true);
    await Promise.all([first.exited, second.exited]);
  }
  assert.deepEqual((await store.list()).map((entry) => entry.id), ["second", "third"]);
  assert.deepEqual(await readdir(dirname(store.manifestPath)), ["tasks.json"]);
});

for (const action of ["list", "resolve"] as const) {
  test(`task saves wait while another process ${action === "list" ? "lists" : "resolves"} a task with its file open`, { timeout: 15_000 }, async (context) => {
    const { runtime, root } = await runtimeFixture(context);
    const store = new ProjectTaskStore(new PosixLoomService(runtime));
    const definition = { id: "existing", title: "Original", steps: [{ id: "step", input: { kind: "argv", argv: ["node", "-e", "0"] } }] };
    await store.save(definition);
    const reader = stateStoreWorker(context, { root, dataRoot: runtime.config.dataRoot, kind: "tasks", action, taskId: "existing", pauseDuringRead: true });
    await reader.waitFor("reading");
    let settled = false;
    const saved = store.save({ ...definition, title: "Replacement" }).finally(() => { settled = true; });
    void saved.catch(() => undefined);
    try {
      await delay(100);
      assert.equal(settled, false, "Saving must wait until the reader closes the old manifest handle");
    } finally { reader.release(); }
    const result = await reader.waitFor("result");
    assert.equal(result.ok, true);
    if (action === "resolve") assert.equal(result.label, "Original");
    else assert.deepEqual(result.ids, ["existing"]);
    await saved;
    await reader.exited;
    assert.equal((await store.list())[0].title, "Replacement");
  });
}

test("public task reads wait for a writing process and observe its committed manifest", { timeout: 15_000 }, async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  await store.save(task);
  const writer = stateStoreWorker(context, { root, dataRoot: runtime.config.dataRoot, kind: "tasks", taskId: "added", pauseAfterRead: true });
  await writer.waitFor("read");
  let settled = 0;
  const listed = store.list().finally(() => { settled += 1; });
  const resolved = store.resolve("added").finally(() => { settled += 1; });
  void listed.catch(() => undefined); void resolved.catch(() => undefined);
  try {
    await delay(100);
    assert.equal(settled, 0, "Public reads must not enter a write transaction");
  } finally { writer.release(); }
  assert.equal((await writer.waitFor("result")).ok, true);
  assert.deepEqual((await listed).map((item) => item.id), ["inspect", "added"]);
  assert.equal((await resolved).label, "added");
  await writer.exited;
});

test("task reads coordinate with same-process updates without transient filesystem failures", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  await store.save(task);
  await Promise.all([
    (async () => { for (let index = 0; index < 20; index += 1) await store.save({ ...task, title: `Revision ${index}` }); })(),
    (async () => { for (let index = 0; index < 60; index += 1) assert.equal((await store.list()).length, 1); })(),
  ]);
  assert.equal((await store.list())[0].title, "Revision 19");
});

test("reading missing task state never creates directories or lock files", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.resolve("absent"), { code: "TASK_NOT_FOUND" });
  assert.equal((await readdir(root)).includes(".posixloom"), false);
  await mkdir(dirname(store.manifestPath));
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await readdir(dirname(store.manifestPath)), []);
});

test("task declarations remain readable in a directory without write permission", async (context) => {
  if (process.platform !== "win32" && process.getuid?.() === 0) { context.skip("Root bypasses directory write permissions"); return; }
  const { runtime, root } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  await store.save(task);
  const directory = dirname(store.manifestPath);
  assert.equal(dirname(directory), root);
  let restore: () => Promise<void>;
  if (process.platform === "win32") {
    const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const sid = execFileSync(join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }).match(/S-1-(?:\d+-)+\d+/)?.[0];
    assert.ok(sid, "The current user's SID is required for the isolated ACL fixture");
    const icacls = join(system32, "icacls.exe");
    execFileSync(icacls, [directory, "/deny", `*${sid}:(WD,AD,DC)`], { windowsHide: true, stdio: "pipe" });
    restore = async () => { execFileSync(icacls, [directory, "/remove:d", `*${sid}`], { windowsHide: true, stdio: "pipe" }); };
  } else {
    await chmod(directory, 0o555);
    restore = () => chmod(directory, 0o700);
  }
  try {
    assert.equal((await store.list())[0].id, "inspect");
    assert.equal((await store.resolve("inspect", { target: "src" })).label, "Inspect project");
    await assert.rejects(store.save({ ...task, title: "Denied" }), (error: NodeJS.ErrnoException) => error.code === "EACCES" || error.code === "EPERM");
    assert.deepEqual(await readdir(directory), ["tasks.json"]);
  } finally { await restore(); }
  assert.equal((await store.list())[0].title, "Inspect project");
});

test("task transactions recover an exited owner and release the lock after a failed operation", { timeout: 15_000 }, async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const abandoned = stateStoreWorker(context, { root, dataRoot: runtime.config.dataRoot, kind: "tasks", taskId: "abandoned", pauseAfterRead: true });
  await abandoned.waitFor("read");
  await abandoned.stop();
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  const reader = manifestReader(store), list = reader.readManifest.bind(store);
  reader.readManifest = async () => { throw new Error("Injected transaction failure"); };
  await assert.rejects(store.save({ ...task, id: "failed" }), /Injected transaction failure/);
  reader.readManifest = list;
  await store.save({ ...task, id: "retained" });
  assert.deepEqual((await store.list()).map((entry) => entry.id), ["retained"]);
  assert.deepEqual(await readdir(dirname(store.manifestPath)), ["tasks.json"]);
});

test("task transaction wait expires without stealing a live owner's lock", async (context) => {
  const { runtime } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  await store.save(task);
  const lockPath = fileLaneKey(join(dirname(store.manifestPath), ".tasks.json.lock"));
  const held = acquireFileLock(lockPath, { isStale: () => false, readLegacy: JSON.parse, busyError: () => new Error("Busy") });
  const owner = await readdir(lockPath);
  let clock = 0;
  const now = context.mock.method(performance, "now", () => clock += 30_000);
  try {
    await assert.rejects(store.save(task), { code: "STATE_STORAGE_BUSY" });
    assert.deepEqual(await readdir(lockPath), owner);
    await assert.rejects(store.list(), { code: "STATE_STORAGE_BUSY" });
  } finally { now.mock.restore(); held.release(); }
  await store.save(task);
  assert.equal((await store.list())[0].id, task.id);
});

for (const aliasKind of ["junction", "short-path"] as const) {
  test(`task writes through a ${aliasKind} share one lane before and after the manifest exists`, { skip: aliasKind === "short-path" && process.platform !== "win32" }, async (context) => {
    const { runtime, root } = await runtimeFixture(context);
    let alias: string;
    if (aliasKind === "junction") {
      const workspace = join(root, "project");
      await mkdir(workspace);
      alias = join(root, "project-alias");
      await symlink(workspace, alias, process.platform === "win32" ? "junction" : "dir");
      runtime.config.runtime.runtime.workspace = workspace;
    } else {
      const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      alias = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", [
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public static class TaskShortPath { [DllImport(\"kernel32.dll\", CharSet=CharSet.Unicode, SetLastError=true)] public static extern uint GetShortPathName(string path, StringBuilder output, uint length); }'",
        "$buffer = [System.Text.StringBuilder]::new(32768)",
        "$size = [TaskShortPath]::GetShortPathName($env:POSIXLOOM_TEST_LONG_PATH, $buffer, $buffer.Capacity)",
        "if ($size -eq 0 -or $size -ge $buffer.Capacity) { throw 'GetShortPathName failed' }",
        "$buffer.ToString()",
      ].join("; ")], { encoding: "utf8", windowsHide: true, env: { ...process.env, POSIXLOOM_TEST_LONG_PATH: root } }).trim();
      if (alias.toLowerCase() === root.toLowerCase()) {
        context.skip("The filesystem does not provide an 8.3 alias for the workspace");
        return;
      }
    }
    const previousDataRoot = process.env.POSIXLOOM_DATA_ROOT, previousWorkspace = process.env.POSIXLOOM_WORKSPACE;
    let aliasRuntime: RuntimeManager;
    process.env.POSIXLOOM_DATA_ROOT = runtime.config.dataRoot;
    process.env.POSIXLOOM_WORKSPACE = alias;
    try { aliasRuntime = await RuntimeManager.create(root); }
    finally {
      if (previousDataRoot === undefined) delete process.env.POSIXLOOM_DATA_ROOT; else process.env.POSIXLOOM_DATA_ROOT = previousDataRoot;
      if (previousWorkspace === undefined) delete process.env.POSIXLOOM_WORKSPACE; else process.env.POSIXLOOM_WORKSPACE = previousWorkspace;
    }
    try {
      const first = new ProjectTaskStore(new PosixLoomService(runtime));
      const second = new ProjectTaskStore(new PosixLoomService(aliasRuntime));
      assert.notEqual(first.manifestPath.toLowerCase(), second.manifestPath.toLowerCase());
      const firstReader = manifestReader(first), secondReader = manifestReader(second);
      const firstList = firstReader.readManifest.bind(first), secondList = secondReader.readManifest.bind(second);
      for (const phase of ["create", "update"]) {
        const entered = deferred(), release = deferred();
        let overlappingRead = false;
        firstReader.readManifest = async () => {
          const tasks = await firstList();
          if (phase === "create") {
            // The first caller acquired its lane before these paths existed;
            // the alias must retain that lane after they become real paths.
            await mkdir(dirname(first.manifestPath), { recursive: true });
            await writeFile(first.manifestPath, JSON.stringify({ schemaVersion: 1, tasks }));
          }
          entered.resolve();
          await release.promise;
          return tasks;
        };
        secondReader.readManifest = async () => { overlappingRead = true; return secondList(); };
        const writes = [first.save({ ...task, id: `${phase}-first` })];
        try {
          await Promise.race([entered.promise, writes[0]]);
          writes.push(second.save({ ...task, id: `${phase}-second` }));
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(overlappingRead, false, "The alias must wait for the preceding write before reading the manifest");
          release.resolve();
          await Promise.all(writes);
        } finally { release.resolve(); await Promise.allSettled(writes); }
      }
      assert.deepEqual((await firstList()).map((entry) => entry.id).sort(), ["create-first", "create-second", "update-first", "update-second"]);
      await Promise.all([first.delete("create-first"), second.save({ ...task, id: "retained" })]);
      assert.deepEqual((await firstList()).map((entry) => entry.id).sort(), ["create-second", "retained", "update-first", "update-second"]);
    } finally { await aliasRuntime.close(); }
  });
}

test("task reads reject oversized files and symlinked manifest directories", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  await mkdir(join(root, ".posixloom"));
  await writeFile(store.manifestPath, " ".repeat(TASK_LIMITS.maxFileBytes + 1));
  await assert.rejects(store.list(), { code: "STATE_FILE_TOO_LARGE" });
  const outside = join(root, "outside");
  await mkdir(outside);
  runtime.config.runtime.runtime.workspace = join(root, "linked");
  await mkdir(runtime.config.runtime.runtime.workspace);
  await symlink(outside, join(runtime.config.runtime.runtime.workspace, ".posixloom"), process.platform === "win32" ? "junction" : "dir");
  const linked = new ProjectTaskStore(new PosixLoomService(runtime));
  await assert.rejects(linked.list(), { code: "STATE_STORAGE_UNSAFE" });
  await assert.rejects(linked.save(task), { code: "STATE_STORAGE_UNSAFE" });
  assert.deepEqual(await readdir(outside), []);
});

test("task writes reject a linked transaction lock without touching its target", async (context) => {
  const { runtime, root } = await runtimeFixture(context);
  const store = new ProjectTaskStore(new PosixLoomService(runtime));
  const outside = join(root, "outside");
  await mkdir(outside);
  await store.save(task);
  await symlink(outside, join(dirname(store.manifestPath), ".tasks.json.lock"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(store.list(), { code: "STATE_STORAGE_UNSAFE" });
  await assert.rejects(store.save(task), { code: "STATE_STORAGE_UNSAFE" });
  assert.deepEqual(await readdir(outside), []);
});
