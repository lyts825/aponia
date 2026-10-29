import { bytesFromBase64, createTerminalView, consumeNdjson } from "./console-output.js";
import { activeJob, jobStatus, storageKey, readSessionState, rememberSession, taskParameters, textToBase64, JobEventCursor } from "./workbench.js";

const byId = (id) => document.getElementById(id);

const elements = {
  apiAddress: byId("apiAddress"),
  authDialog: byId("authDialog"),
  authError: byId("authError"),
  authForm: byId("authForm"),
  cancelButton: byId("cancelButton"),
  clearButton: byId("clearButton"),
  commandInput: byId("commandInput"),
  connectionButton: byId("connectionButton"),
  connectionLabel: byId("connectionLabel"),
  cwdInput: byId("cwdInput"),
  doctorChecks: byId("doctorChecks"),
  executionTime: byId("executionTime"),
  explainButton: byId("explainButton"),
  healthSummary: byId("healthSummary"),
  mobileNavButton: byId("mobileNavButton"),
  mountTable: byId("mountTable"),
  newSessionButton: byId("newSessionButton"),
  pluginBadge: byId("pluginBadge"),
  pluginCount: byId("pluginCount"),
  pluginEmpty: byId("pluginEmpty"),
  pluginGrid: byId("pluginGrid"),
  pluginSearch: byId("pluginSearch"),
  refreshRuntimeButton: byId("refreshRuntimeButton"),
  routeChip: byId("routeChip"),
  runButton: byId("runButton"),
  runtimeMetrics: byId("runtimeMetrics"),
  sessionLabel: byId("sessionLabel"),
  sidebar: byId("sidebar"),
  statusDot: byId("statusDot"),
  terminalOutput: byId("terminalOutput"),
  terminalScroll: byId("terminalScroll"),
  terminalNotice: byId("terminalNotice"),
  latestOutputButton: byId("latestOutputButton"),
  toast: byId("toast"),
  tokenInput: byId("tokenInput"),
};
for (const id of ["sessionSelect", "checkpointName", "checkpointEnvKeys", "checkpointList", "saveCheckpointButton", "forkSessionButton", "interactiveMode", "artifactPaths", "timeoutInput", "interactiveTerminal", "terminalInputForm", "terminalInput", "terminalEofButton", "terminalInterruptButton", "outputModeButton", "jobDetails", "jobTitle", "jobStatus", "jobCaption", "jobSteps", "jobArtifacts", "jobList", "allHistory", "refreshHistoryButton", "taskSelect", "taskDescription", "taskParameters", "taskStepsPreview", "taskRunForm", "runTaskButton", "refreshTasksButton", "taskManifest", "taskManifestError", "taskExampleButton", "saveTasksButton", "tasksLocation", "diagnosticsButton", "jobDiagnosticsButton", "resumeJobButton"]) elements[id] = byId(id);

const terminal = createTerminalView({ output: elements.terminalOutput, scroll: elements.terminalScroll, notice: elements.terminalNotice, latest: elements.latestOutputButton });
terminal.clear();

const state = {
  apiBaseUrl: "",
  capabilities: [],
  connected: false,
  executing: false,
  submitting: false,
  mode: "text",
  pluginFilter: "all",
  plugins: [],
  sessionId: null,
  token: "",
  sessions: [],
  jobs: [],
  tasks: [],
  selectedJob: null,
  followVersion: 0,
  sessionVersion: 0,
  previewVersion: 0,
  sessionChanging: false,
  pollTimer: null,
  interactive: null,
  terminalVisible: false,
};

class ApiError extends Error {
  constructor(code, message, status = 0, details = {}) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function createElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function errorText(error) {
  if (error instanceof Error && typeof error.code === "string") return `${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}

let toastTimer;
function toast(message, kind = "info") {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.toggle("error", kind === "error");
  elements.toast.classList.add("visible");
  toastTimer = setTimeout(() => elements.toast.classList.remove("visible"), 3200);
}

function setConnection(status, label) {
  state.connected = status === "online";
  elements.statusDot.className = `status-dot ${status}`;
  elements.connectionLabel.textContent = label;
}

function requestToken(message = "请输入远程服务的访问令牌。", requireAuth = true) {
  if (requireAuth) setConnection("offline", "需要授权");
  elements.authError.textContent = message;
  if (!elements.authDialog.open) {
    elements.tokenInput.value = state.token;
    elements.authDialog.showModal();
    requestAnimationFrame(() => elements.tokenInput.focus());
  }
}

async function api(path, options = {}, connection = state, isCurrent = () => true) {
  const headers = new Headers(options.headers || {});
  headers.set("accept", "application/json");
  if (connection.token) headers.set("authorization", `Bearer ${connection.token}`);
  if (options.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  const tokenAtStart = connection.token;
  const requestApiBaseUrl = connection.apiBaseUrl;
  const isCurrentRequest = () => isCurrent() && (connection !== state || (state.token === tokenAtStart && state.apiBaseUrl === requestApiBaseUrl));
  let response;
  try {
    response = await fetch(`${connection.apiBaseUrl}${path}`, { ...options, headers });
  } catch (error) {
    if (isCurrentRequest()) setConnection("offline", "连接失败");
    throw new ApiError("NETWORK_ERROR", `无法连接 ${connection.apiBaseUrl}: ${errorText(error)}`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    const remote = payload.error || {};
    const error = new ApiError(remote.code || `HTTP_${response.status}`, remote.message || response.statusText, response.status, remote.details || {});
    if (response.status === 401 && isCurrentRequest()) requestToken("令牌无效或已失效，请重新输入。");
    throw error;
  }
  if (isCurrentRequest()) setConnection("online", "已连接");
  return payload;
}

async function streamJobEvents(id, after, isCurrent, consume) {
  const connection = { apiBaseUrl: state.apiBaseUrl, token: state.token };
  const isCurrentRequest = () => isCurrent() && state.apiBaseUrl === connection.apiBaseUrl && state.token === connection.token;
  const headers = new Headers({ accept: "application/x-ndjson" });
  if (connection.token) headers.set("authorization", `Bearer ${connection.token}`);
  const controller = new AbortController(); state.eventStream?.abort(); state.eventStream = controller;
  try {
    let response;
    try {
      response = await fetch(`${connection.apiBaseUrl}/api/v1/jobs/${encodeURIComponent(id)}/stream?after=${after}`, { headers, signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted && isCurrentRequest()) setConnection("offline", "连接失败");
      throw error;
    }
    if (!response.ok) {
      let payload = {};
      try { payload = await response.json(); } catch { /* preserve status below */ }
      if (response.status === 401 && isCurrentRequest()) requestToken("令牌无效或已失效，请重新输入。");
      throw new ApiError(payload.error?.code || `HTTP_${response.status}`, payload.error?.message || response.statusText, response.status, payload.error?.details || {});
    }
    if (!response.body) throw new ApiError("STREAM_UNAVAILABLE", "任务事件流不可用。");
    if (!isCurrentRequest()) controller.abort();
    await consumeNdjson(response.body, async (event) => {
      if (!isCurrentRequest()) { controller.abort(); return; }
      if (event.type !== "keepalive" && event.status !== "keepalive") await consume(event);
    }, { maxFrameBytes: 1024 * 1024, signal: controller.signal });
  } finally {
    controller.abort();
    if (state.eventStream === controller) state.eventStream = null;
  }
}

function navigate(view) {
  globalThis.scrollTo?.(0, 0);
  document.querySelectorAll(".nav-item").forEach((item) => {
    const selected = item.dataset.view === view;
    item.classList.toggle("active", selected);
    item.setAttribute("aria-current", selected ? "page" : "false");
  });
  document.querySelectorAll(".view").forEach((item) => item.classList.toggle("active", item.id === `view-${view}`));
  byId("currentViewLabel").textContent = ({ console: "控制台", tasks: "项目任务", automation: "触发器与密钥", runtime: "运行时", plugins: "插件市场" })[view];
  setNavigationOpen(false);
  location.hash = view;
  if (view === "plugins" && state.capabilities.includes("plugins")) void loadPlugins();
  if (view === "automation") void loadAutomation().catch((error) => toast(errorText(error), "error"));
  if (view === "tasks") void loadTasks();
  if (view === "console") requestAnimationFrame(() => fitTerminal());
}

function setNavigationOpen(open) {
  elements.sidebar.classList.toggle("open", open);
  elements.mobileNavButton.setAttribute("aria-expanded", String(open));
  elements.mobileNavButton.setAttribute("aria-label", open ? "关闭导航" : "打开导航");
  byId("navBackdrop").hidden = !open;
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll("[data-mode]").forEach((button) => {
    button.classList.toggle("active", button.dataset.mode === mode);
    button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
  });
  elements.commandInput.placeholder = mode === "text"
    ? "输入命令，例如 git status --short"
    : '["git", "status", "--short"]';
}

function commandRequest(stream = false) {
  const raw = elements.commandInput.value;
  if (!raw.trim()) throw new ApiError("COMMAND_EMPTY", "请先输入命令。");
  let input;
  if (state.mode === "text") input = { kind: "text", raw };
  else {
    let argv;
    try {
      argv = JSON.parse(raw);
    } catch {
      throw new ApiError("ARGV_JSON_INVALID", "argv 模式需要 JSON 字符串数组。");
    }
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((argument) => typeof argument !== "string")) {
      throw new ApiError("ARGV_JSON_INVALID", "argv 必须是至少含一个元素的字符串数组。");
    }
    input = { kind: "argv", argv };
  }
  return { input, cwd: elements.cwdInput.value || undefined, stream };
}

async function approvalFor(sessionId, body) {
  if (!state.capabilities.includes("approvals-v1")) return body;
  const approval = await api("/api/v1/approvals", { method: "POST", body: JSON.stringify({ sessionId, ...body }) });
  if (!approval.approval?.required) return body;
  const reasons = (approval.approval.reasons || []).join("、");
  if (!window.confirm(`此操作需要确认（${reasons}）。\n\n继续执行吗？`)) throw new ApiError("APPROVAL_CANCELLED", "已取消需要审批的操作。");
  return { ...body, approvalToken: approval.approval.token };
}

function clearTerminal(preservePreview = false) {
  if (!preservePreview) state.previewVersion += 1;
  terminal.clear();
  state.interactive?.terminal.clear();
  elements.routeChip.hidden = true;
  elements.executionTime.textContent = "就绪";
}

function appendTerminal(text, className = "") {
  terminal.append(text, className);
}

function setExecuting(executing) {
  state.executing = executing;
  elements.runButton.disabled = executing || state.submitting || state.sessionChanging;
  elements.explainButton.disabled = executing || state.submitting || state.sessionChanging;
  elements.runTaskButton.disabled = state.submitting || state.sessionChanging || !state.tasks.some((task) => task.id === elements.taskSelect.value);
  elements.cancelButton.hidden = !executing;
  elements.terminalInput.disabled = !executing;
  elements.terminalEofButton.disabled = !executing;
  elements.terminalInterruptButton.disabled = !executing;
}

function beginSessionChange() {
  const version = ++state.sessionVersion;
  state.sessionChanging = true;
  setExecuting(state.executing);
  return version;
}

function finishSessionChange(version) {
  if (version !== state.sessionVersion) return;
  state.sessionChanging = false;
  setExecuting(state.executing);
}

function requireCurrentSession(id = state.sessionId) {
  if (state.sessionChanging || id !== state.sessionId) throw new ApiError("SESSION_CHANGING", "会话正在切换，请稍后重试。");
}

async function ensureSession(replace = false) {
  if (!replace) requireCurrentSession();
  if (state.sessionId && !replace) return state.sessionId;
  const version = beginSessionChange();
  const isCurrent = () => version === state.sessionVersion;
  try {
    const payload = await api("/api/v1/sessions", {
      method: "POST",
      body: JSON.stringify({ cwd: elements.cwdInput.value || "/workspace" }),
    }, state, isCurrent);
    if (version !== state.sessionVersion) { adoptSession(payload, false); return payload.sessionId; }
    adoptSession(payload);
    if (replace) resetSelectedJob();
    await loadJobs();
    return payload.sessionId;
  } finally { finishSessionChange(version); }
}

let cwdEditVersion = 0;
let cwdDirty = false;
function setCommandCwd(value, dirty = false) {
  elements.cwdInput.value = value;
  cwdDirty = dirty;
  cwdEditVersion += 1;
}

async function refreshSession() {
  if (!state.sessionId) return;
  const id = state.sessionId;
  const version = state.sessionVersion;
  const editVersion = cwdEditVersion;
  const tokenAtStart = state.token;
  const isCurrent = () => version === state.sessionVersion && id === state.sessionId && tokenAtStart === state.token;
  try {
    const payload = await api(`/api/v1/sessions/${encodeURIComponent(id)}`, {}, state, isCurrent);
    if (version === state.sessionVersion && !state.sessionChanging && id === state.sessionId) adoptSession({ ...payload, sessionId: id }, true, !cwdDirty && editVersion === cwdEditVersion);
  } catch (error) {
    if (version === state.sessionVersion && !state.sessionChanging && id === state.sessionId && error instanceof ApiError && error.status === 404) await ensureSession(true);
  }
}

function persistSessions() {
  try { sessionStorage.setItem(storageKey(state.apiBaseUrl), JSON.stringify({ sessions: state.sessions, selected: state.sessionId })); } catch { /* Private storage may be unavailable. */ }
}

function adoptSession(payload, select = true, updateCwd = select) {
  const remembered = rememberSession({ sessions: state.sessions }, payload);
  state.sessions = remembered.sessions;
  if (select || !state.sessionId) state.sessionId = remembered.selected;
  elements.sessionLabel.textContent = state.sessionId;
  elements.sessionLabel.title = state.sessionId;
  if (updateCwd) setCommandCwd(payload.state?.cwd || payload.cwd || "/workspace");
  elements.sessionSelect.replaceChildren();
  for (const item of state.sessions) {
    const option = createElement("option", "", `${item.cwd} · ${item.sessionId.slice(0, 12)}`);
    option.value = item.sessionId;
    option.title = item.sessionId;
    elements.sessionSelect.append(option);
  }
  elements.sessionSelect.value = state.sessionId;
  persistSessions();
}

function resetSelectedJob() {
  state.followVersion += 1;
  state.eventStream?.abort();
  state.eventStream = null;
  clearTimeout(state.pollTimer);
  state.selectedJob = null;
  state.interactive?.terminal.dispose();
  state.interactive?.observer?.disconnect();
  state.interactive?.clearResize();
  state.interactive = null;
  elements.interactiveTerminal.replaceChildren();
  elements.interactiveTerminal.hidden = true;
  elements.terminalScroll.hidden = false;
  elements.terminalInputForm.hidden = true;
  elements.outputModeButton.hidden = true;
  elements.jobDetails.hidden = true;
  setExecuting(false);
  clearTerminal();
}

async function selectSession(id) {
  const version = beginSessionChange();
  try {
    const payload = await api(`/api/v1/sessions/${encodeURIComponent(id)}`, {}, state, () => version === state.sessionVersion);
    if (version !== state.sessionVersion) return;
    resetSelectedJob();
    adoptSession({ ...payload, sessionId: id });
    await loadJobs();
    if (version !== state.sessionVersion) return;
    const latest = state.jobs.find((job) => job.sessionId === id);
    if (latest) await selectJob(latest.jobId);
  } catch (error) {
    if (version !== state.sessionVersion) return;
    elements.sessionSelect.value = state.sessionId || "";
    if (error.status === 404) toast("此会话已失效，可从快照恢复或创建新会话。", "error");
    else toast(errorText(error), "error");
  } finally { finishSessionChange(version); }
}

function terminalRequest(jobId, action, body = {}, connection = state) {
  return api(`/api/v1/jobs/${encodeURIComponent(jobId)}/${action}`, { method: "POST", body: JSON.stringify(body) }, connection);
}

const terminalInputQueues = new Map();
const terminalInputChunkBytes = 64 * 1024;
function terminalInputSender(jobId) {
  const target = { apiBaseUrl: state.apiBaseUrl, token: state.token };
  const key = JSON.stringify([target.apiBaseUrl, jobId]);
  return (action, body = {}) => {
    const connection = { ...target, ...(state.apiBaseUrl === target.apiBaseUrl ? { token: state.token } : {}) };
    const request = (terminalInputQueues.get(key) || Promise.resolve()).then(async () => {
      if (action !== "input") return terminalRequest(jobId, action, body, connection);
      const bytes = atob(body.dataBase64);
      if (bytes.length <= terminalInputChunkBytes) return terminalRequest(jobId, action, body, connection);
      // Keep the complete byte stream in one queue entry so later keystrokes or
      // EOF cannot overtake any part of a paste, even after reopening the terminal.
      let delivered;
      for (let offset = 0; offset < bytes.length; offset += terminalInputChunkBytes) {
        delivered = await terminalRequest(jobId, action, { ...body, dataBase64: btoa(bytes.slice(offset, offset + terminalInputChunkBytes)) }, connection);
      }
      return delivered;
    });
    const pending = request.catch(() => undefined);
    terminalInputQueues.set(key, pending);
    void pending.then(() => { if (terminalInputQueues.get(key) === pending) terminalInputQueues.delete(key); });
    return request;
  };
}

function fitTerminal() {
  const interactive = state.interactive;
  if (!interactive || !state.terminalVisible || !elements.interactiveTerminal.clientWidth) return;
  interactive.fit.fit();
}

function showTerminal(visible) {
  state.terminalVisible = visible;
  elements.interactiveTerminal.hidden = !visible;
  elements.terminalScroll.hidden = visible;
  elements.outputModeButton.textContent = visible ? "查看日志" : "查看终端";
  requestAnimationFrame(() => { fitTerminal(); if (visible) state.interactive?.terminal.focus(); });
}

const terminalReplies = new Map();
const maxTerminalReplyPositions = 256;
const validTerminalReplyPosition = (position) => Number.isSafeInteger(position?.sequence) && position.sequence >= 0 && Number.isSafeInteger(position?.count) && position.count > 0;
const terminalReplyAfter = (position, previous) => position.sequence > previous.sequence || (position.sequence === previous.sequence && position.count > previous.count);
const terminalReplyKey = (position) => `${position.sequence}:${position.count}`;
function terminalReplyState(jobId) {
  const key = storageKey(state.apiBaseUrl, `terminal-replies:${jobId}`);
  if (!terminalReplies.has(key)) {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(key)); } catch { /* Reconnect tracking also works without browser storage. */ }
    const confirmed = validTerminalReplyPosition(saved) ? { sequence: saved.sequence, count: saved.count } : { sequence: -1, count: 0 };
    const attempts = new Map();
    for (const position of Array.isArray(saved?.retry) ? saved.retry.slice(0, maxTerminalReplyPositions) : []) {
      if (validTerminalReplyPosition(position) && !terminalReplyAfter(position, confirmed)) attempts.set(terminalReplyKey(position), { position: { sequence: position.sequence, count: position.count }, pending: false });
    }
    terminalReplies.set(key, { key, confirmed, attempts, deferred: null });
  }
  return terminalReplies.get(key);
}

function beginTerminalReply(replies, position) {
  const key = terminalReplyKey(position);
  const previous = replies.attempts.get(key);
  if (previous?.pending || (!previous && !terminalReplyAfter(position, replies.confirmed))) return false;
  if (replies.deferred && terminalReplyAfter(position, replies.deferred)) return false;
  if (!previous && replies.attempts.size >= maxTerminalReplyPositions) {
    if (!replies.deferred) toast("终端自动回复等待过多，请在连接恢复后重新打开任务。", "error");
    if (!replies.deferred || terminalReplyAfter(replies.deferred, position)) replies.deferred = position;
    return false;
  }
  if (replies.deferred && terminalReplyKey(replies.deferred) === key) replies.deferred = null;
  replies.attempts.set(key, { position, pending: true });
  return true;
}

function finishTerminalReply(replies, position, succeeded) {
  const key = terminalReplyKey(position);
  if (succeeded) {
    replies.attempts.delete(key);
    if (terminalReplyAfter(position, replies.confirmed)) Object.assign(replies.confirmed, position);
  } else replies.attempts.set(key, { position, pending: false });
  // A later successful response must not hide an earlier failed response, even
  // while that earlier response is being retried. Persist only bounded position
  // exceptions below the confirmed cursor, never input bytes.
  const retry = [...replies.attempts.values()].filter((attempt) => !terminalReplyAfter(attempt.position, replies.confirmed)).map((attempt) => attempt.position);
  try { sessionStorage.setItem(replies.key, JSON.stringify({ ...replies.confirmed, ...(retry.length ? { retry } : {}) })); } catch { /* Keep reply delivery state in memory. */ }
}

function openInteractive(job) {
  if (!globalThis.Terminal || !globalThis.FitAddon) {
    toast("终端组件未加载，请刷新页面。日志仍可查看。", "error");
    return;
  }
  const screen = new globalThis.Terminal({ convertEol: false, cursorBlink: true, fontSize: 13, fontFamily: '"Cascadia Code", Consolas, monospace', scrollback: 2000, theme: { background: "#101916", foreground: "#dfeae4", cursor: "#9bd1b4" }, allowProposedApi: false });
  const fit = new globalThis.FitAddon.FitAddon();
  screen.loadAddon(fit);
  elements.interactiveTerminal.hidden = false;
  screen.open(elements.interactiveTerminal);
  const enqueueInput = terminalInputSender(job.jobId);
  const replies = terminalReplyState(job.jobId);
  const writes = [];
  let responseContext = null;
  // xterm emits both keystrokes and protocol replies through onData. Its public
  // parser hooks identify the synchronous query handler, without muting user
  // input while an asynchronous write is waiting to be parsed.
  const markResponse = () => {
    const context = writes[0];
    responseContext = context;
    queueMicrotask(() => { if (responseContext === context) responseContext = null; });
    return false;
  };
  for (const id of [{ final: "c" }, { prefix: ">", final: "c" }, { final: "n" }, { prefix: "?", final: "n" }, { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" }]) screen.parser.registerCsiHandler(id, markResponse);
  screen.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => params.includes(1004) ? markResponse() : false);
  screen.parser.registerCsiHandler({ final: "t" }, (params) => [14, 16, 18, 20, 21].includes(params[0]) ? markResponse() : false);
  screen.parser.registerDcsHandler({ intermediates: "$", final: "q" }, markResponse);
  for (const id of [4, 10, 11, 12]) screen.parser.registerOscHandler(id, (data) => data.split(";").includes("?") ? markResponse() : false);
  screen.onData((text) => {
    if (!activeJob(state.selectedJob) || state.selectedJob.jobId !== job.jobId || state.interactive?.terminal !== screen) return;
    const position = responseContext ? { sequence: responseContext.sequence, count: ++responseContext.count } : null;
    if (position && !beginTerminalReply(replies, position)) return;
    void enqueueInput("input", { dataBase64: textToBase64(text) }).then(() => {
      if (position) finishTerminalReply(replies, position, true);
    }, (error) => {
      if (position) finishTerminalReply(replies, position, false);
      toast(errorText(error), "error");
    });
  });
  const writeEvent = (bytes, sequence) => {
    writes.push({ sequence, count: 0 });
    return new Promise((resolve) => screen.write(bytes, () => {
      writes.shift();
      responseContext = null;
      resolve();
    }));
  };
  let resizeTimer;
  screen.onResize(({ cols, rows }) => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (activeJob(state.selectedJob) && state.selectedJob.jobId === job.jobId) void terminalRequest(job.jobId, "resize", { columns: cols, rows }).catch((error) => toast(errorText(error), "error"));
    }, 150);
  });
  const observer = new ResizeObserver(() => fitTerminal());
  observer.observe(elements.interactiveTerminal);
  state.interactive = { terminal: screen, fit, observer, enqueueInput, writeEvent, clearResize: () => clearTimeout(resizeTimer) };
  elements.terminalInputForm.hidden = false;
  elements.outputModeButton.hidden = false;
  showTerminal(true);
}

async function runCommand() {
  if (state.executing || state.submitting) return;
  state.previewVersion += 1;
  state.submitting = true;
  setExecuting(state.executing);
  try {
    const { stream: _stream, ...body } = commandRequest();
    const editVersion = cwdEditVersion;
    const timeout = elements.timeoutInput.value.trim();
    if (timeout && (!Number.isSafeInteger(Number(timeout)) || Number(timeout) < 1)) throw new Error("超时需要填写正整数毫秒。");
    const artifacts = elements.artifactPaths.value.split(/\r?\n/).map((path) => path.trim()).filter(Boolean);
    const sessionId = await ensureSession();
    requireCurrentSession(sessionId);
    const version = state.sessionVersion;
    elements.runButton.disabled = true;
    const request = { ...body, sessionId, ...(timeout ? { timeoutMs: Number(timeout) } : {}), ...(artifacts.length ? { artifacts } : {}), ...(elements.interactiveMode.checked ? { terminal: { columns: 100, rows: 24 } } : {}) };
    const approved = await approvalFor(sessionId, request);
    const payload = await api("/api/v1/jobs", { method: "POST", headers: { "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(approved) });
    if (version === state.sessionVersion) {
      // An accepted command consumes this draft. Later edits remain independent,
      // while the completed command may update an untouched cwd (for example cd).
      if (editVersion === cwdEditVersion) { cwdDirty = false; cwdEditVersion += 1; }
      await selectJob(payload.job?.jobId || payload.jobId);
    }
    else { setExecuting(activeJob(state.selectedJob)); toast("任务已在原会话启动，可在全部会话历史中查看。"); }
    await loadJobs();
  } catch (error) {
    toast(errorText(error), "error");
  } finally {
    state.submitting = false;
    setExecuting(activeJob(state.selectedJob));
  }
}

function stepRequest(step) { return step.request || step; }
function jobInput(job) { return stepRequest(job.steps?.[0] || {}).input; }
function inputLabel(input) { return input?.kind === "text" ? input.raw : input?.argv?.join(" ") || ""; }

function renderJob(job) {
  const unchanged = state.selectedJob?.jobId === job.jobId && job.updatedAt !== undefined && state.selectedJob.updatedAt === job.updatedAt && state.selectedJob.status === job.status;
  state.selectedJob = job;
  setExecuting(activeJob(job));
  if (unchanged) return;
  elements.jobDetails.hidden = false;
  elements.jobTitle.textContent = job.label || job.taskId || "命令执行";
  elements.jobTitle.title = elements.jobTitle.textContent;
  elements.jobStatus.textContent = jobStatus(job.status);
  elements.jobStatus.dataset.status = job.status;
  elements.resumeJobButton.hidden = !["failed", "cancelled", "interrupted"].includes(job.status);
  elements.resumeJobButton.onclick = () => {
    elements.resumeJobButton.disabled = true;
    void resumeSelectedJob(job)
      .catch((error) => toast(errorText(error), "error"))
      .finally(() => { elements.resumeJobButton.disabled = false; });
  };
  elements.jobCaption.textContent = `${job.jobId} · 会话 ${job.sessionId} · ${new Date(job.createdAt).toLocaleString()}${job.truncated ? " · 日志达到归档容量上限，后续输出未保存" : ""}${job.error ? ` · ${job.error.message || job.error}` : ""}`;
  elements.executionTime.textContent = jobStatus(job.status);
  renderWorkflow(job); renderReports(job);
  if (byId("logSearchPanel")) byId("logSearchPanel").hidden = !state.capabilities.includes("job-search-v1");
  elements.jobSteps.replaceChildren();
  for (const [index, step] of (job.steps || []).entries()) {
    const row = createElement("div", "step-row");
    row.dataset.stepId = step.id;
    const command = inputLabel(stepRequest(step).input);
    const title = createElement("span", "step-copy", `${index + 1}. ${step.label || step.name || step.id || step.stepId || command || "命令"}`);
    title.title = command;
    const outcome = step.outcome?.command || step.outcome;
    row.append(title, createElement("span", "subtle", `${jobStatus(step.status)}${outcome?.exitCode !== undefined ? ` · exit ${outcome.exitCode}` : ""}`));
    if (stepRequest(step).input) {
      const load = createElement("button", "text-button", "载入命令");
      load.type = "button";
      load.addEventListener("click", () => loadHistoryCommand(step, job));
      row.append(load);
    }
    elements.jobSteps.append(row);
  }
  elements.jobArtifacts.replaceChildren();
  for (const artifact of job.artifacts || []) {
    const row = createElement("div", "artifact-row");
    const download = createElement("button", "artifact-button", `${artifact.name} · ${formatBytes(artifact.size)}`);
    download.type = "button";
    download.title = `下载 ${artifact.name}${artifact.sha256 ? `\nSHA256: ${artifact.sha256}` : ""}`;
    download.addEventListener("click", () => {
      download.disabled = true;
      void downloadArtifact(job.jobId, artifact).catch((error) => toast(errorText(error), "error")).finally(() => { download.disabled = false; });
    });
    const preview = createElement("button", "text-button", "预览");
    preview.type = "button";
    preview.addEventListener("click", () => void previewArtifact(job.jobId, artifact).catch((error) => toast(errorText(error), "error")));
    row.append(download, preview);
    const previous = state.jobs.find((candidate) => candidate.jobId !== job.jobId && candidate.artifacts?.some((item) => item.name === artifact.name || (item.virtualPath && item.virtualPath === artifact.virtualPath)));
    if (previous || state.jobs.some((candidate) => candidate.jobId !== job.jobId && !candidate.artifacts)) {
      const diff = createElement("button", "text-button", "差异");
      diff.type = "button";
      diff.addEventListener("click", () => {
        diff.disabled = true;
        void diffPreviousArtifact(job, artifact).catch((error) => toast(errorText(error), "error")).finally(() => { diff.disabled = false; });
      });
      row.append(diff);
    }
    elements.jobArtifacts.append(row);
  }
  const artifactErrors = Array.isArray(job.artifactErrors) ? job.artifactErrors : [];
  for (const failure of artifactErrors.slice(0, 64)) {
    const notice = createElement("div", "artifact-error");
    const path = String(failure.virtualPath || "未知文件").slice(0, 512);
    const code = String(failure.error?.code || "ARTIFACT_FAILED").slice(0, 128);
    const message = String(failure.error?.message || "无法归档文件").slice(0, 1024);
    notice.append(createElement("strong", "", `未归档：${path}`), createElement("span", "", `${code}: ${message}`));
    elements.jobArtifacts.append(notice);
  }
  if (artifactErrors.length > 64) elements.jobArtifacts.append(createElement("p", "subtle", `另有 ${artifactErrors.length - 64} 项归档错误未显示。`));
}

function renderWorkflow(job) {
  if (!state.capabilities.includes("workflow-parallel-v1")) return;
  const root = byId("workflowGraph"); root.replaceChildren();
  const steps = job.steps || [], positions = new Map(), columns = new Map();
  function column(step, visiting = new Set()) {
    if (columns.has(step.id)) return columns.get(step.id);
    if (visiting.has(step.id)) return 0;
    visiting.add(step.id);
    const dependencies = (step.dependsOn || []).map((id) => steps.find((candidate) => candidate.id === id)).filter(Boolean);
    const value = dependencies.length ? Math.max(...dependencies.map((dependency) => column(dependency, new Set(visiting)))) + 1 : 0;
    columns.set(step.id, value); return value;
  }
  const rows = new Map();
  for (const step of steps) { const col = column(step), row = rows.get(col) || 0; positions.set(step.id, { x: 20 + col * 230, y: 20 + row * 102 }); rows.set(col, row + 1); }
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const width = Math.max(1, ...columns.values()) * 230 + 240, height = Math.max(1, ...rows.values()) * 102 + 25;
  svg.setAttribute("width", String(width)); svg.setAttribute("height", String(height));
  svg.setAttribute("role", "img"); svg.setAttribute("aria-label", "步骤依赖图，箭头从前置步骤指向后续步骤");
  const node = (name, attributes, text) => {
    const element = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    if (text !== undefined) element.textContent = text;
    svg.append(element); return element;
  };
  for (const step of steps) for (const dependency of step.dependsOn || []) {
    const a = positions.get(dependency), b = positions.get(step.id);
    if (!a || !b) continue;
    node("path", { d: "M " + (a.x + 190) + " " + (a.y + 34) + " C " + (a.x + 218) + " " + (a.y + 34) + ", " + (b.x - 28) + " " + (b.y + 34) + ", " + b.x + " " + (b.y + 34), class: "workflow-edge" });
    node("text", { x: b.x - 10, y: b.y + 38, class: "workflow-arrow" }, "›");
  }
  for (const step of steps) {
    const { x, y } = positions.get(step.id);
    node("rect", { x, y, width: 190, height: 72, rx: 10, class: "workflow-node " + (step.status || "pending") });
    node("text", { x: x + 12, y: y + 24, class: "workflow-label" }, step.id.slice(0, 22));
    const duration = step.startedAt && step.completedAt ? Math.max(0, Date.parse(step.completedAt) - Date.parse(step.startedAt)) + "ms" : "";
    node("text", { x: x + 12, y: y + 47, class: "workflow-detail" }, [step.cacheHit ? "缓存命中" : jobStatus(step.status), duration, step.attempts ? "尝试 " + step.attempts : ""].filter(Boolean).join(" · "));
    node("text", { x: x + 12, y: y + 63, class: "workflow-detail" }, "条件：" + (step.when || "success"));
  }
  root.append(svg);
}
function renderReports(job) {
  if (!state.capabilities.includes("test-reports-v1")) return;
  const root = byId("jobReports"); root.replaceChildren();
  for (const report of job.reports || []) {
    root.append(createElement("h3", "", "测试报告 · " + report.path));
    root.append(createElement("p", "subtle", report.passed + " 通过 / " + report.failed + " 失败 / " + report.skipped + " 跳过 · 通过率 " + (report.passRate * 100).toFixed(1) + "% · " + report.durationMs.toFixed(0) + "ms"));
    for (const entry of (report.cases || []).filter((test) => test.status === "failed")) root.append(createElement("pre", "test-failure", entry.suite + " / " + entry.name + "\n" + (entry.message || "")));
    if (report.truncated) root.append(createElement("p", "subtle", "仅显示最多 50 条明细，完整数据在原始报告产物中。"));
  }
  for (const error of job.reportErrors || []) root.append(createElement("p", "form-error", error.path + ": " + error.error.message));
  if (job.taskId && job.reports?.length) {
    const history = createElement("button", "text-button", "查看此任务的测试趋势");
    history.type = "button";
    history.onclick = () => void api("/api/v1/reports?taskId=" + encodeURIComponent(job.taskId)).then((payload) => {
      if (state.selectedJob?.jobId !== job.jobId) return;
      const table = createElement("table", "report-trend");
      const head = createElement("tr");
      for (const value of ["运行时间", "通过 / 总计", "耗时"]) head.append(createElement("th", "", value));
      table.append(head);
      for (const point of payload.history || []) { const row = createElement("tr"); for (const value of [new Date(point.createdAt).toLocaleString(), point.passed + " / " + point.total, point.durationMs.toFixed(0) + "ms"]) row.append(createElement("td", "", value)); table.append(row); }
      history.replaceWith(table);
    }).catch((error) => toast(errorText(error), "error"));
    root.append(history);
  }
}
async function resumeSelectedJob(job) {
  const version = state.followVersion, token = state.token, origin = state.apiBaseUrl;
  const isCurrent = () => version === state.followVersion && token === state.token && origin === state.apiBaseUrl;
  let acceptChanges = false;
  if (state.capabilities.includes("job-recovery-v1")) {
    const { recovery } = await api("/api/v1/jobs/" + encodeURIComponent(job.jobId) + "/recovery", {}, state, isCurrent);
    if (!isCurrent()) return;
    if (recovery.changes.length) {
      acceptChanges = confirm("恢复前检测到以下变化：\n" + recovery.changes.join("\n") + "\n将从未完成的步骤开始，新建会话。继续恢复？");
      if (!acceptChanges) return;
    }
  }
  if (!isCurrent()) return;
  const payload = await api("/api/v1/jobs/" + encodeURIComponent(job.jobId) + "/resume", { method: "POST", body: JSON.stringify(acceptChanges ? { acceptChanges } : {}) }, state, isCurrent);
  if (!isCurrent()) return;
  const resumedSession = await api("/api/v1/sessions/" + encodeURIComponent(payload.job.sessionId), {}, state, isCurrent);
  if (!isCurrent()) return;
  adoptSession({ ...resumedSession, sessionId: payload.job.sessionId }, false);
  elements.allHistory.checked = true;
  await selectJob(payload.job.jobId); await loadJobs();
}
let logSearchAfter = -1, failureIndex = 0, logSearchVersion = 0, logSearchKey = "";
async function searchLogs(more = false) {
  const job = state.selectedJob; if (!job) return;
  const root = byId("logMatches"), q = byId("logQuery").value;
  if (!q) { toast("请输入要搜索的日志文本。"); return; }
  const version = ++logSearchVersion;
  const key = [job.jobId, q, byId("logStep").value, byId("logStream").value].join("\0");
  if (!more || key !== logSearchKey) { logSearchAfter = -1; root.replaceChildren(); }
  logSearchKey = key;
  const query = new URLSearchParams({ q, after: String(logSearchAfter), limit: "30" });
  if (byId("logStep").value) query.set("stepId", byId("logStep").value);
  if (byId("logStream").value) query.set("stream", byId("logStream").value);
  const payload = await api("/api/v1/jobs/" + encodeURIComponent(job.jobId) + "/search?" + query);
  if (state.selectedJob?.jobId !== job.jobId || version !== logSearchVersion) return;
  logSearchAfter = payload.nextSequence; byId("moreLogMatches").hidden = !payload.hasMore;
  for (const match of payload.matches || []) {
    const button = createElement("button", "log-match", match.stepId + " · " + match.stream + " · #" + match.sequence + "\n" + match.snippet);
    button.type = "button";
    button.onclick = () => { clearTerminal(); appendTerminal(match.snippet + "\n"); elements.terminalScroll.scrollIntoView({ block: "center" }); };
    root.append(button);
  }
  if (!root.childNodes.length) root.append(createElement("p", "subtle", payload.hasMore ? "此页无匹配，可继续搜索。" : "没有匹配的日志。"));
}
let automationRequestVersion = 0;
async function loadAutomation() {
  const version = ++automationRequestVersion, token = state.token, origin = state.apiBaseUrl;
  const isCurrent = () => version === automationRequestVersion && token === state.token && origin === state.apiBaseUrl;
  if (!state.capabilities.includes("task-triggers-v1")) return;
  const [triggers, vault, tasks] = await Promise.all([api("/api/v1/triggers", {}, state, isCurrent), api("/api/v1/secrets", {}, state, isCurrent), api("/api/v1/tasks", {}, state, isCurrent)]);
  if (!isCurrent()) return;
  updateTriggerFields();
  const list = byId("triggerList"); list.replaceChildren();
  const select = byId("triggerTask"), selected = select.value; select.replaceChildren();
  for (const task of tasks.tasks || []) { const option = createElement("option", "", task.title || task.id); option.value = task.id; select.append(option); }
  if ((tasks.tasks || []).some((task) => task.id === selected)) select.value = selected;
  for (const trigger of triggers.triggers || []) {
    const row = createElement("div", "trigger-row");
    row.append(createElement("strong", "", trigger.id + " → " + trigger.taskId));
    row.append(createElement("p", "subtle", (trigger.enabled ? "已启用" : "已暂停") + " · " + (trigger.lastStatus || "尚未运行") + (trigger.nextRunAt ? " · 下次 " + new Date(trigger.nextRunAt).toLocaleString() : "") + (trigger.error ? " · " + trigger.error : "")));
    for (const [action, label] of [[trigger.enabled ? "pause" : "resume", trigger.enabled ? "暂停" : "启用"], ["run", "立即运行"], ["delete", "删除"]]) {
      const button = createElement("button", "text-button", label); button.type = "button";
      button.onclick = () => void api("/api/v1/triggers/" + encodeURIComponent(trigger.id) + (action === "delete" ? "" : "/" + action), { method: action === "delete" ? "DELETE" : "POST", ...(action === "delete" ? {} : { body: "{}" }) }).then(() => loadAutomation()).catch((error) => toast(errorText(error), "error"));
      row.append(button);
    }
    const edit = createElement("button", "text-button", "编辑"); edit.type = "button";
    edit.onclick = () => {
      byId("triggerEnabled").checked = trigger.enabled; byId("triggerId").value = trigger.id; byId("triggerTask").value = trigger.taskId; byId("triggerKind").value = trigger.kind;
      byId("triggerInterval").value = String((trigger.everyMs || 300000) / 1000); byId("triggerPaths").value = (trigger.paths || []).join("\n");
      byId("triggerDebounce").value = String(trigger.debounceMs); byId("triggerOverlap").value = trigger.overlap; byId("triggerParameters").value = JSON.stringify(trigger.parameters, null, 2);
      updateTriggerFields();
    };
    row.append(edit); list.append(row);
  }
  if (!triggers.triggers?.length) list.append(createElement("p", "subtle", "尚未配置触发器。"));
  byId("vaultStatus").textContent = vault.unlocked ? "密钥值加密保存；列表只显示引用名称。任务使用 secretRefs 引用。" : "密钥库已锁定。请在服务环境中配置 POSIXLOOM_VAULT_KEY（32 字节密钥的 Base64），再重启服务。";
  byId("saveSecretButton").disabled = !vault.unlocked;
  const secrets = byId("secretList"); secrets.replaceChildren();
  for (const entry of vault.secrets || []) {
    const row = createElement("div", "trigger-row"); row.append(createElement("span", "", entry.reference));
    const remove = createElement("button", "text-button", "删除"); remove.type = "button"; remove.disabled = !vault.unlocked;
    remove.onclick = () => void api("/api/v1/secrets/" + encodeURIComponent(entry.reference), { method: "DELETE" }).then(() => loadAutomation()).catch((error) => toast(errorText(error), "error"));
    row.append(remove); secrets.append(row);
  }
}
function updateTriggerFields() {
  const watching = byId("triggerKind").value === "watch";
  byId("triggerInterval").disabled = watching;
  byId("triggerPaths").disabled = !watching;
  byId("triggerDebounce").disabled = !watching;
}
async function saveTrigger(event) {
  event.preventDefault();
  try {
    const kind = byId("triggerKind").value;
    const trigger = { id: byId("triggerId").value, taskId: byId("triggerTask").value, kind, parameters: JSON.parse(byId("triggerParameters").value || "{}"), enabled: byId("triggerEnabled").checked, debounceMs: Number(byId("triggerDebounce").value), overlap: byId("triggerOverlap").value, ...(kind === "interval" ? { everyMs: Number(byId("triggerInterval").value) * 1000 } : { paths: byId("triggerPaths").value.split("\n").map((path) => path.trim()).filter(Boolean) }) };
    const { approval } = await api("/api/v1/approvals", { method: "POST", body: JSON.stringify({ trigger }) });
    if (approval.required && !confirm("该触发器会重复执行以下操作：\n" + approval.reasons.join("\n") + "\n\n" + JSON.stringify(approval.preview?.task?.steps || [], null, 2) + "\n保存并启用？")) return;
    await api("/api/v1/triggers", { method: "POST", body: JSON.stringify({ trigger, approvalToken: approval.token }) });
    await loadAutomation(); toast("触发器已保存。");
  } catch (error) { toast(errorText(error), "error"); }
}
async function saveSecret(event) {
  event.preventDefault();
  const value = byId("secretValue").value; byId("secretValue").value = "";
  try { await api("/api/v1/secrets/" + encodeURIComponent(byId("secretReference").value), { method: "PUT", body: JSON.stringify({ value }) }); await loadAutomation(); toast("密钥已加密保存。"); }
  catch (error) { toast(errorText(error), "error"); }
}
async function selectJob(id) {
  resetSelectedJob();
  const version = state.followVersion;
  const sessionVersion = state.sessionVersion;
  const tokenAtStart = state.token;
  const apiBaseUrl = state.apiBaseUrl;
  const isCurrent = () => version === state.followVersion && sessionVersion === state.sessionVersion && state.token === tokenAtStart && state.apiBaseUrl === apiBaseUrl;
  const payload = await api(`/api/v1/jobs/${encodeURIComponent(id)}`, {}, state, isCurrent);
  if (!isCurrent()) return;
  const job = payload.job;
  renderJob(job);
  const hasTerminal = Boolean(job.terminal || job.steps?.some((step) => stepRequest(step).terminal));
  if (hasTerminal) openInteractive(job);
  const cursor = new JobEventCursor();
  let failures = 0;
  async function consumePage(events) {
    const interactive = state.interactive;
    let pendingBytes = 0;
    let painted = Promise.resolve();
    for (const event of events) {
      if (!isCurrent()) return;
      cursor.consume([event], appendTerminal, (bytes) => {
        if (!interactive) return;
        pendingBytes += bytes.length;
        painted = interactive.writeEvent(bytes, event.sequence);
      });
      // Keep xterm's asynchronous parser queue bounded during long archived replays.
      if (pendingBytes >= 256 * 1024) { await painted; pendingBytes = 0; }
    }
    await painted;
  }
  async function poll() {
    if (!isCurrent()) return;
    try {
      const page = await api(`/api/v1/jobs/${encodeURIComponent(id)}/events?after=${cursor.sequence}&limit=256`, {}, state, isCurrent);
      if (!isCurrent()) return;
      await consumePage(page.events);
      if (!isCurrent()) return;
      terminal.flush();
      if (page.hasMore) { state.pollTimer = setTimeout(() => void poll(), 0); return; }
      const current = (await api(`/api/v1/jobs/${encodeURIComponent(id)}`, {}, state, isCurrent)).job;
      if (!isCurrent()) return;
      renderJob(current);
      failures = 0;
      if (activeJob(current)) state.pollTimer = setTimeout(() => void poll(), state.interactive ? 90 : 750);
      else {
        // Completion and its last output can occur between the event page and job query.
        const tail = await api(`/api/v1/jobs/${encodeURIComponent(id)}/events?after=${cursor.sequence}&limit=256`, {}, state, isCurrent);
        if (!isCurrent()) return;
        await consumePage(tail.events);
        if (!isCurrent()) return;
        if (tail.hasMore) { state.pollTimer = setTimeout(() => void poll(), 0); return; }
        cursor.finish(appendTerminal);
        terminal.flush();
        await loadJobs();
        if (!isCurrent()) return;
        if (current.sessionId === state.sessionId) await refreshSession();
      }
    } catch (error) {
      if (!isCurrent()) return;
      failures += 1;
      elements.executionTime.textContent = error.status === 401 ? "等待授权" : "连接中断 · 正在续接";
      if (failures === 1) toast(errorText(error), "error");
      if (error.status !== 404) state.pollTimer = setTimeout(() => void poll(), Math.min(1000 * 2 ** Math.min(failures, 4), 15000));
      else setExecuting(false);
    }
  }
  async function stream() {
    if (!isCurrent()) return;
    try {
      await streamJobEvents(id, cursor.sequence, isCurrent, async (event) => { await consumePage([event]); });
      if (!isCurrent()) return;
      const current = (await api(`/api/v1/jobs/${encodeURIComponent(id)}`, {}, state, isCurrent)).job;
      if (!isCurrent()) return;
      renderJob(current);
      terminal.flush();
      if (activeJob(current)) state.pollTimer = setTimeout(() => void stream(), 0);
      else {
        cursor.finish(appendTerminal);
        terminal.flush();
        await loadJobs();
        if (!isCurrent()) return;
        if (current.sessionId === state.sessionId) await refreshSession();
      }
    } catch (error) {
      if (!isCurrent()) return;
      elements.executionTime.textContent = error.status === 401 ? "等待授权" : "连接中断 · 正在续接";
      if (error.status === 404) setExecuting(false);
      else state.pollTimer = setTimeout(() => void stream(), 750);
    }
  }
  void (state.capabilities.includes("job-events-stream-v1") ? stream() : poll());
}

function loadHistoryCommand(step, job) {
  const request = stepRequest(step);
  const input = request.input;
  if (!input) return;
  setMode(input.kind);
  elements.commandInput.value = input.kind === "text" ? input.raw : JSON.stringify(input.argv, null, 2);
  if (request.cwd) setCommandCwd(request.cwd, true);
  elements.interactiveMode.checked = Boolean(job.terminal || request.terminal);
  elements.timeoutInput.value = request.timeoutMs || "";
  elements.artifactPaths.value = "";
  navigate("console");
  elements.commandInput.focus();
  toast("已载入历史命令，可编辑后执行。");
}

let historyLoadVersion = 0;
async function loadHistoryJob(job) {
  const version = ++historyLoadVersion;
  if (job.steps) { loadHistoryCommand(job.steps[0], job); return; }
  const connection = { apiBaseUrl: state.apiBaseUrl, token: state.token };
  const session = state.sessionVersion, follow = state.followVersion;
  const draft = () => JSON.stringify([state.mode, elements.commandInput.value, elements.cwdInput.value, elements.timeoutInput.value, elements.interactiveMode.checked, elements.artifactPaths.value]);
  const original = draft();
  const current = () => version === historyLoadVersion && session === state.sessionVersion && follow === state.followVersion && connection.apiBaseUrl === state.apiBaseUrl && connection.token === state.token && draft() === original;
  try {
    const payload = await api(`/api/v1/jobs/${encodeURIComponent(job.jobId)}`, {}, connection, current);
    if (current()) loadHistoryCommand(payload.job.steps[0], payload.job);
  } catch (error) { if (current()) throw error; }
}

let jobsRequestVersion = 0;
async function loadJobs(append = false) {
  const version = ++jobsRequestVersion;
  const sessionVersion = state.sessionVersion;
  const sessionId = state.sessionId;
  const all = elements.allHistory.checked;
  const isCurrent = () => version === jobsRequestVersion && sessionVersion === state.sessionVersion && sessionId === state.sessionId && all === elements.allHistory.checked;
  let payload;
  try {
    const query = new URLSearchParams();
    if (state.capabilities.includes("job-summary-v1")) query.set("view", "summary");
    if (!all && sessionId) query.set("sessionId", sessionId);
    if (state.capabilities.includes("job-search-v1")) {
      byId("historyFilters").hidden = false;
      byId("historySearchForm").hidden = false;
      for (const [key, id] of [["q", "historyQuery"], ["taskId", "historyTask"], ["status", "historyStatus"], ["from", "historyFrom"], ["to", "historyTo"]]) {
        const value = byId(id).value; if (value) query.set(key, ["from", "to"].includes(key) ? new Date(value).toISOString() : value);
      }
      if (append && state.historyCursor) query.set("cursor", state.historyCursor);
    }
    payload = await api("/api/v1/jobs" + (query.size ? "?" + query : ""), {}, state, isCurrent);
  } catch (error) {
    if (isCurrent()) throw error;
    return;
  }
  if (!isCurrent()) return;
  state.historyCursor = payload.nextCursor;
  if (byId("moreJobsButton")) byId("moreJobsButton").hidden = !payload.nextCursor;
  state.jobs = [...(append ? state.jobs : []), ...(payload.jobs || []).filter((job) => !append || !state.jobs.some((old) => old.jobId === job.jobId))].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  elements.jobList.replaceChildren();
  if (!state.jobs.length) elements.jobList.append(createElement("p", "list-empty", "此会话还没有任务。"));
  for (const job of state.jobs) {
    const row = createElement("div", `job-row${state.selectedJob?.jobId === job.jobId ? " selected" : ""}`);
    const copy = createElement("button", "job-open");
    copy.type = "button";
    copy.append(createElement("strong", "", job.label || inputLabel(jobInput(job)) || job.taskId || job.jobId), createElement("small", "", `${new Date(job.createdAt).toLocaleString()} · ${job.sessionId.slice(0, 12)}`));
    copy.title = "打开执行详情并续读输出";
    copy.addEventListener("click", () => void selectJob(job.jobId).catch((error) => toast(errorText(error), "error")));
    const status = createElement("span", "job-status", jobStatus(job.status));
    status.dataset.status = job.status;
    row.append(copy, status);
    if (job.hasCommand || jobInput(job)) {
      const load = createElement("button", "text-button", "载入");
      load.type = "button";
      load.addEventListener("click", () => void loadHistoryJob(job).catch((error) => toast(errorText(error), "error")));
      row.append(load);
    }
    elements.jobList.append(row);
  }
}

function formatBytes(size = 0) { return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`; }
function downloadBlob(blob, name) {
  const link = createElement("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
async function downloadArtifact(jobId, artifact) {
  const chunks = [];
  let offset = 0;
  for (;;) {
    const part = await api(`/api/v1/jobs/${encodeURIComponent(jobId)}/artifacts/${encodeURIComponent(artifact.artifactId)}?offset=${offset}&limit=262144`);
    const bytes = bytesFromBase64(part.dataBase64);
    chunks.push(bytes);
    offset += bytes.length;
    if (part.eof) break;
    if (!bytes.length) throw new Error("产物下载没有前进，请重试。");
  }
  downloadBlob(new Blob(chunks, { type: "application/octet-stream" }), artifact.name);
  toast(`已下载 ${artifact.name}`);
}

async function previewArtifact(jobId, artifact) {
  const payload = await api(`/api/v1/jobs/${encodeURIComponent(jobId)}/preview/${encodeURIComponent(artifact.artifactId)}`);
  clearTerminal();
  appendTerminal(`[产物预览] ${artifact.name}\n`, "system");
  if (payload.preview.kind === "text") appendTerminal(`${payload.preview.content}${payload.preview.truncated ? "\n…（预览已截断）" : ""}\n`);
  else appendTerminal(`二进制产物，Base64 预览：${String(payload.preview.dataBase64 || "").slice(0, 2048)}${payload.preview.truncated ? "…" : ""}\n`, "terminal-muted");
}

async function diffPreviousArtifact(job, artifact) {
  const connection = { apiBaseUrl: state.apiBaseUrl, token: state.token }, version = state.followVersion;
  const current = () => version === state.followVersion && connection.apiBaseUrl === state.apiBaseUrl && connection.token === state.token;
  try {
    for (const candidate of [...state.jobs]) {
      if (candidate.jobId === job.jobId) continue;
      let details = candidate;
      if (!candidate.artifacts) {
        try { details = (await api(`/api/v1/jobs/${encodeURIComponent(candidate.jobId)}`, {}, connection, current)).job; }
        catch (error) { if (error.status === 404) continue; throw error; }
      }
      if (!current()) return;
      if (details.artifacts?.some((item) => item.name === artifact.name || (item.virtualPath && item.virtualPath === artifact.virtualPath))) {
        await diffArtifact(job.jobId, artifact, details.jobId, connection, current); return;
      }
    }
    if (current()) toast("当前历史中没有可比较的同名产物。");
  } catch (error) { if (current()) throw error; }
}

async function diffArtifact(jobId, artifact, againstJobId, connection = state, current = () => true) {
  const payload = await api(`/api/v1/jobs/${encodeURIComponent(jobId)}/diff/${encodeURIComponent(artifact.artifactId)}?against=${encodeURIComponent(againstJobId)}`, {}, connection, current);
  if (!current()) return;
  clearTerminal();
  appendTerminal(`[产物差异] ${artifact.name}\n`, "system");
  appendTerminal(`${payload.diff.diff || (payload.diff.changed ? "二进制或缺失产物已发生变化。" : "无变化。")}\n`);
}

async function explainCommand() {
  const version = ++state.previewVersion;
  let sessionVersion = state.sessionVersion;
  let followVersion = state.followVersion;
  const isCurrent = () => version === state.previewVersion && sessionVersion === state.sessionVersion && followVersion === state.followVersion;
  try {
    const body = commandRequest(false);
    const sessionId = await ensureSession();
    if (version !== state.previewVersion) return;
    requireCurrentSession(sessionId);
    sessionVersion = state.sessionVersion;
    followVersion = state.followVersion;
    const payload = await api(`/api/v1/sessions/${encodeURIComponent(sessionId)}/explain`, { method: "POST", body: JSON.stringify(body) }, state, isCurrent);
    if (!isCurrent()) return;
    const plan = payload.preview;
    if (state.interactive) showTerminal(false);
    clearTerminal(true);
    elements.routeChip.textContent = `${plan.commandKind} → ${plan.backend}`;
    elements.routeChip.hidden = false;
    appendTerminal(`[执行计划]\n`, "system");
    appendTerminal(`plan      ${plan.planId}\n`);
    appendTerminal(`route     ${plan.commandKind} → ${plan.backend}\n`);
    appendTerminal(`reason    ${plan.reason}\n`);
    appendTerminal(`program   ${plan.executable}\n`);
    appendTerminal(`argv      ${JSON.stringify(plan.argv)}\n`);
    appendTerminal(`cwd       ${plan.cwdVirtual} → ${plan.cwdHost}\n`);
    appendTerminal(`policy    ${plan.policyProfile} / ${plan.statePolicy}\n`);
    appendTerminal(`timeout   ${plan.timeoutMs} ms\n`);
    for (const limitation of plan.limitations || []) appendTerminal(`note      ${limitation}\n`, "terminal-muted");
    elements.executionTime.textContent = "仅预览";
  } catch (error) {
    if (isCurrent()) toast(errorText(error), "error");
  }
}

let checkpointsRequestVersion = 0;
async function loadCheckpoints() {
  const version = ++checkpointsRequestVersion;
  const sessionVersion = state.sessionVersion;
  const tokenAtStart = state.token;
  const isCurrent = () => version === checkpointsRequestVersion
    && sessionVersion === state.sessionVersion
    && tokenAtStart === state.token;
  try {
    const payload = await api("/api/v1/checkpoints", {}, state, isCurrent);
    if (!isCurrent()) return;
    elements.checkpointList.replaceChildren();
    if (!payload.checkpoints?.length) elements.checkpointList.append(createElement("p", "list-empty", "尚未保存会话快照。"));
    for (const checkpoint of payload.checkpoints || []) {
      const row = createElement("div", "checkpoint-row");
      const copy = createElement("div", "checkpoint-copy");
      copy.append(createElement("strong", "", checkpoint.name || checkpoint.checkpointId.slice(0, 12)), createElement("small", "subtle", `${checkpoint.cwd} · ${new Date(checkpoint.createdAt).toLocaleString()} · ${(checkpoint.envKeys || []).length} 个环境变量`));
      const restore = createElement("button", "button secondary", "恢复为新会话");
      restore.type = "button";
      restore.addEventListener("click", async () => {
        restore.disabled = true;
        const version = beginSessionChange();
        try {
          const session = await api(`/api/v1/checkpoints/${encodeURIComponent(checkpoint.checkpointId)}/restore`, { method: "POST", body: "{}" }, state, () => version === state.sessionVersion);
          if (version !== state.sessionVersion) { adoptSession(session, false); toast("快照已恢复，可从会话列表切换。"); return; }
          resetSelectedJob();
          adoptSession(session);
          await loadJobs();
          toast("快照已恢复为新会话。");
        } catch (error) { if (version === state.sessionVersion) toast(errorText(error), "error"); }
        finally { finishSessionChange(version); restore.disabled = false; }
      });
      const remove = createElement("button", "text-button", "删除");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        remove.disabled = true;
        try {
          await api(`/api/v1/checkpoints/${encodeURIComponent(checkpoint.checkpointId)}`, { method: "DELETE" });
          await loadCheckpoints();
          toast("快照已删除。");
        } catch (error) { toast(errorText(error), "error"); remove.disabled = false; }
      });
      row.append(copy, restore, remove);
      elements.checkpointList.append(row);
    }
  } catch (error) {
    if (isCurrent()) throw error;
  }
}

async function saveCheckpoint() {
  elements.saveCheckpointButton.disabled = true;
  let isCurrent = () => true;
  try {
    const sessionId = await ensureSession();
    requireCurrentSession(sessionId);
    const version = state.sessionVersion;
    isCurrent = () => version === state.sessionVersion && sessionId === state.sessionId;
    const envKeys = [...new Set(elements.checkpointEnvKeys.value.split(/[,\s]+/).filter(Boolean))];
    const name = elements.checkpointName.value.trim();
    await api(`/api/v1/sessions/${encodeURIComponent(sessionId)}/checkpoint`, { method: "POST", body: JSON.stringify({ ...(name ? { name } : {}), envKeys }) }, state, isCurrent);
    if (!isCurrent()) return;
    await loadCheckpoints();
    if (!isCurrent()) return;
    toast("会话快照已保存，可在服务重启后恢复。");
  } catch (error) { if (isCurrent()) toast(errorText(error), "error"); }
  finally { elements.saveCheckpointButton.disabled = false; }
}

async function forkSession() {
  elements.forkSessionButton.disabled = true;
  let version;
  try {
    const sessionId = await ensureSession();
    requireCurrentSession(sessionId);
    version = beginSessionChange();
    const session = await api(`/api/v1/sessions/${encodeURIComponent(sessionId)}/fork`, { method: "POST", body: "{}" }, state, () => version === state.sessionVersion);
    if (version !== state.sessionVersion) { adoptSession(session, false); toast("已创建分叉，可从会话列表切换。"); return; }
    resetSelectedJob();
    adoptSession(session);
    await loadJobs();
    toast("已从当前目录和环境创建独立会话。");
  } catch (error) { if (version === undefined || version === state.sessionVersion) toast(errorText(error), "error"); }
  finally { finishSessionChange(version); elements.forkSessionButton.disabled = false; }
}

let manifestDirty = false;
let manifestEditVersion = 0;
let tasksRequestVersion = 0;
const exampleManifest = {
  schemaVersion: 1,
  tasks: [{
    id: "inspect",
    title: "检查项目文件",
    parameters: { target: { type: "string", default: "src", required: true } },
    steps: [{ id: "files", input: { kind: "argv", argv: ["rg", "--files", "${target}"] }, cwd: "/workspace", statePolicy: "isolated", timeoutMs: 60000 }],
    artifacts: [],
  }],
};

async function loadTasks(replaceEditor = false, editVersion = manifestEditVersion) {
  const version = ++tasksRequestVersion;
  const sessionVersion = state.sessionVersion;
  const tokenAtStart = state.token;
  const isCurrent = () => version === tasksRequestVersion
    && sessionVersion === state.sessionVersion
    && tokenAtStart === state.token;
  try {
    const payload = await api("/api/v1/tasks", {}, state, isCurrent);
    if (!isCurrent()) return;
    state.tasks = payload.tasks || payload.manifest?.tasks || [];
    const selected = elements.taskSelect.value;
    elements.taskSelect.replaceChildren();
    const placeholder = createElement("option", "", state.tasks.length ? "选择项目任务" : "还没有任务，可载入右侧示例");
    placeholder.value = "";
    elements.taskSelect.append(placeholder);
    for (const task of state.tasks) {
      const option = createElement("option", "", task.title || task.id);
      option.value = task.id;
      elements.taskSelect.append(option);
    }
    if (state.tasks.some((task) => task.id === selected)) elements.taskSelect.value = selected;
    else if (state.tasks.length === 1) elements.taskSelect.value = state.tasks[0].id;
    renderTaskParameters();
    if (editVersion === manifestEditVersion && (replaceEditor || !manifestDirty)) {
      elements.taskManifest.value = JSON.stringify(payload.manifest || { schemaVersion: 1, tasks: state.tasks }, null, 2);
      manifestDirty = false;
    }
    elements.tasksLocation.textContent = payload.path || payload.manifestPath || "";
  } catch (error) { if (isCurrent()) toast(errorText(error), "error"); }
}

let renderedTaskId = null;
function renderTaskParameters() {
  const task = state.tasks.find((candidate) => candidate.id === elements.taskSelect.value);
  const draft = new Map();
  let editing;
  if (task?.id === renderedTaskId) elements.taskParameters.querySelectorAll("[data-parameter]").forEach((field) => {
    draft.set(field.dataset.parameter, field.value);
    if (field === document.activeElement) editing = { name: field.dataset.parameter, start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection };
  });
  renderedTaskId = task?.id ?? null;
  elements.taskParameters.replaceChildren();
  elements.taskStepsPreview.replaceChildren();
  setExecuting(state.executing);
  elements.taskDescription.textContent = !task ? "选择任务后填写参数。" : task.description || (task.workflow?.maxParallel > 1 ? "按依赖运行，最多 " + task.workflow.maxParallel + " 个并行步骤。" : "按依赖顺序运行步骤。") + (task.workflow?.failFast === false ? "独立步骤在其他步骤失败后继续。" : "失败后停止启动普通步骤，保留清理步骤。");
  if (!task) return;
  for (const [name, definition] of Object.entries(task.parameters || {})) {
    const label = createElement("label", "form-field", `${name}${definition.required ? " *" : ""}`);
    const field = createElement(definition.type === "enum" ? "select" : "input");
    field.dataset.parameter = name;
    field.name = name;
    field.required = Boolean(definition.required);
    const value = draft.has(name) ? draft.get(name) : definition.default ?? "";
    if (definition.type === "enum") {
      const allowed = (candidate) => definition.values?.includes(candidate) || (candidate === "" && !definition.required && definition.default === undefined);
      if (!definition.required && definition.default === undefined) field.append(createElement("option", "", ""));
      for (const value of definition.values || []) { const option = createElement("option", "", value); option.value = value; field.append(option); }
      if (!allowed(value)) {
        const obsolete = createElement("option", "", `${value || "空值"}（已失效，请重新选择）`);
        obsolete.value = value;
        obsolete.disabled = true;
        field.append(obsolete);
      }
      const validate = () => field.setCustomValidity(allowed(field.value) ? "" : "参数值已失效，请重新选择。");
      field.addEventListener("input", validate);
      field.addEventListener("change", validate);
      field.value = value;
      validate();
    } else field.value = value;
    label.append(field);
    if (definition.description) label.append(createElement("small", "subtle", definition.description));
    elements.taskParameters.append(label);
  }
  if (editing) {
    const field = [...elements.taskParameters.querySelectorAll("[data-parameter]")].find((candidate) => candidate.dataset.parameter === editing.name);
    field?.focus();
    if (typeof editing.start === "number" && typeof editing.end === "number") field?.setSelectionRange?.(editing.start, editing.end, editing.direction);
  }
  for (const [index, step] of (task.steps || []).entries()) {
    const row = createElement("div", "step-row");
    row.append(createElement("strong", "", `${index + 1}. ${step.title || step.id}`), createElement("code", "subtle", inputLabel(step.input)));
    elements.taskStepsPreview.append(row);
  }
}

async function runTask(event) {
  event.preventDefault();
  if (state.submitting) return;
  const task = state.tasks.find((candidate) => candidate.id === elements.taskSelect.value);
  if (!task) return;
  state.previewVersion += 1;
  state.submitting = true;
  setExecuting(state.executing);
  elements.runTaskButton.disabled = true;
  try {
    const values = Object.create(null);
    elements.taskParameters.querySelectorAll("[data-parameter]").forEach((field) => { values[field.dataset.parameter] = field.value; });
    const parameters = taskParameters(task, values);
    const sessionId = await ensureSession();
    requireCurrentSession(sessionId);
    const version = state.sessionVersion;
    const request = { sessionId, taskId: task.id, parameters };
    const approved = await approvalFor(sessionId, request);
    const payload = await api("/api/v1/jobs", { method: "POST", headers: { "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(approved) });
    if (version === state.sessionVersion) { navigate("console"); await selectJob(payload.job?.jobId || payload.jobId); }
    else toast("任务已在原会话启动，可在全部会话历史中查看。");
    await loadJobs();
  } catch (error) { toast(errorText(error), "error"); }
  finally { state.submitting = false; setExecuting(activeJob(state.selectedJob)); }
}

async function saveTasks() {
  elements.saveTasksButton.disabled = true;
  elements.taskManifestError.textContent = "";
  const editVersion = manifestEditVersion;
  try {
    let manifest;
    try { manifest = JSON.parse(elements.taskManifest.value); }
    catch { throw new Error("任务清单不是有效 JSON，请检查引号、逗号与括号。"); }
    if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.tasks)) throw new Error("任务清单需要 schemaVersion: 1 和 tasks 数组。");
    tasksRequestVersion += 1;
    await api("/api/v1/tasks", { method: "POST", body: JSON.stringify(manifest) });
    await loadTasks(true, editVersion);
    toast(editVersion === manifestEditVersion ? "项目任务清单已保存。" : "提交时的任务清单已保存，后续修改尚未保存。");
  } catch (error) { elements.taskManifestError.textContent = errorText(error); }
  finally { elements.saveTasksButton.disabled = false; }
}

async function exportDiagnostics(jobId) {
  try {
    const report = await api(`/api/v1/diagnostics${jobId ? `?jobId=${encodeURIComponent(jobId)}` : ""}`);
    downloadBlob(new Blob([JSON.stringify(report, null, 2), "\n"], { type: "application/json" }), `posixloom-diagnostics${jobId ? `-${jobId}` : ""}.json`);
    toast("已导出脱敏排障报告。");
  } catch (error) { toast(errorText(error), "error"); }
}

function metricCard(icon, label, value, detail) {
  const card = createElement("article", "metric-card");
  card.append(createElement("div", "metric-icon", icon));
  card.append(createElement("small", "", label));
  const strong = createElement("strong", "", value || "—");
  strong.title = value || "";
  card.append(strong, createElement("span", "", detail || ""));
  return card;
}

let runtimeRequestVersion = 0;
async function loadRuntime() {
  const version = ++runtimeRequestVersion;
  const sessionVersion = state.sessionVersion;
  const tokenAtStart = state.token;
  const isCurrent = () => version === runtimeRequestVersion
    && sessionVersion === state.sessionVersion
    && tokenAtStart === state.token;
  elements.refreshRuntimeButton.disabled = true;
  try {
    const [runtimePayload, doctorPayload] = await Promise.all([
      api("/api/v1/runtime", {}, state, isCurrent),
      api("/api/v1/runtime/doctor", {}, state, isCurrent),
    ]);
    if (!isCurrent()) return;
    const runtime = runtimePayload.runtime;
    const report = doctorPayload.report;
    elements.runtimeMetrics.replaceChildren(
      metricCard("RT", "Runtime", runtime.runtimeSemver, `${runtime.runtimeId} · ${runtime.mode}`),
      metricCard("SN", "Snapshot", runtime.snapshotId.slice(0, 12), runtime.source),
      metricCard("PL", "Policy", runtime.policyProfile, runtime.recoveryRequired ? "需要恢复" : "完整性就绪"),
      metricCard("BE", "Backends", runtime.bash ? "Native + Bash" : "Native", `${runtime.nativeCommands.length} native commands`),
    );
    elements.mountTable.replaceChildren();
    for (const mount of runtime.mounts) {
      const row = document.createElement("tr");
      row.append(createElement("td", "", mount.virtualPath), createElement("td", "", mount.hostPath));
      elements.mountTable.append(row);
    }
    elements.healthSummary.textContent = report.ok ? "全部通过" : "需要处理";
    elements.healthSummary.classList.toggle("fail", !report.ok);
    elements.doctorChecks.replaceChildren();
    for (const check of report.checks) {
      const item = createElement("div", "check-item");
      const level = String(check.level || "OK").toLocaleLowerCase();
      item.append(createElement("span", `check-dot ${level === "ok" ? "" : level}`));
      const copy = createElement("div");
      copy.append(createElement("strong", "", check.id), createElement("span", "", check.message));
      item.append(copy);
      elements.doctorChecks.append(item);
    }
  } catch (error) {
    if (isCurrent()) toast(errorText(error), "error");
  } finally {
    if (version === runtimeRequestVersion) elements.refreshRuntimeButton.disabled = false;
  }
}

function commandLabel(command) {
  if (command.input.kind === "text") return command.input.raw;
  return command.input.argv.join(" ");
}

function usePluginCommand(command) {
  setMode(command.input.kind);
  elements.commandInput.value = command.input.kind === "text" ? command.input.raw : JSON.stringify(command.input.argv, null, 2);
  if (command.cwd) setCommandCwd(command.cwd, true);
  navigate("console");
  elements.commandInput.focus();
  toast(`已载入“${command.title}”，确认后再执行。`);
}

function renderPlugins() {
  const visible = state.plugins.filter((item) => {
    if (state.pluginFilter === "installed") return Boolean(item.installedVersion);
    if (state.pluginFilter === "updates") return item.updateAvailable;
    return true;
  });
  elements.pluginGrid.replaceChildren();
  elements.pluginEmpty.hidden = visible.length > 0;
  elements.pluginCount.textContent = `${visible.length} 个插件`;
  const installedCount = state.plugins.filter((item) => item.installedVersion).length;
  elements.pluginBadge.textContent = String(installedCount);
  elements.pluginBadge.hidden = installedCount === 0;
  for (const item of visible) {
    const manifest = item.manifest;
    const installed = Boolean(item.installedVersion);
    const card = createElement("article", "plugin-card");
    const top = createElement("div", "plugin-top");
    top.append(createElement("div", "plugin-symbol", manifest.name.split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toLocaleUpperCase()));
    if (installed) top.append(createElement("span", `installed-mark ${item.updateAvailable ? "update" : ""}`, item.updateAvailable ? "可更新" : "已安装"));
    card.append(top, createElement("h2", "", manifest.name), createElement("div", "plugin-byline", `${manifest.author} · ${manifest.category}`));
    card.append(createElement("p", "plugin-description", manifest.description));
    const tags = createElement("div", "tag-row");
    for (const tag of manifest.tags.slice(0, 4)) tags.append(createElement("span", "tag", tag));
    card.append(tags);
    const commands = createElement("div", "command-list");
    for (const command of manifest.commands.slice(0, 3)) {
      const row = createElement("div", "command-row");
      const label = createElement("span", "", commandLabel(command));
      label.title = command.description;
      const use = createElement("button", "use-button", "载入");
      use.type = "button";
      use.disabled = !installed;
      use.title = installed ? command.description : "安装后可载入";
      use.addEventListener("click", () => usePluginCommand(command));
      row.append(label, use);
      commands.append(row);
    }
    card.append(commands);
    const footer = createElement("div", "plugin-footer");
    footer.append(createElement("span", "plugin-version", `v${manifest.version} · ${manifest.commands.length} commands`));
    const action = createElement("button", `button ${installed && !item.updateAvailable ? "secondary" : "primary"}`, installed ? (item.updateAvailable ? "更新" : "卸载") : "安装");
    action.type = "button";
    action.addEventListener("click", async () => {
      action.disabled = true;
      try {
        if (installed && !item.updateAvailable) {
          await api(`/api/v1/plugins/${encodeURIComponent(manifest.id)}`, { method: "DELETE" });
          toast(`已卸载 ${manifest.name}`);
        } else {
          await api(`/api/v1/plugins/${encodeURIComponent(manifest.id)}`, { method: "POST" });
          toast(`${item.updateAvailable ? "已更新" : "已安装"} ${manifest.name}`);
        }
        await loadPlugins(true);
      } catch (error) {
        toast(errorText(error), "error");
        action.disabled = false;
      }
    });
    footer.append(action);
    card.append(footer);
    elements.pluginGrid.append(card);
  }
}

let pluginRequest = 0;
async function loadPlugins(force = false) {
  if (!state.capabilities.includes("plugins")) {
    elements.pluginGrid.replaceChildren();
    elements.pluginEmpty.hidden = false;
    elements.pluginEmpty.querySelector("strong").textContent = "插件市场未启用";
    elements.pluginEmpty.querySelector("span").textContent = "以插件端口启动 HTTP 服务后即可使用。";
    elements.pluginCount.textContent = "不可用";
    return;
  }
  if (state.plugins.length && !force && !elements.pluginSearch.value.trim()) { renderPlugins(); return; }
  const current = ++pluginRequest;
  const sessionVersion = state.sessionVersion;
  const tokenAtStart = state.token;
  const isCurrent = () => current === pluginRequest
    && sessionVersion === state.sessionVersion
    && tokenAtStart === state.token;
  try {
    const query = elements.pluginSearch.value.trim();
    const payload = await api(`/api/v1/plugins/catalog${query ? `?q=${encodeURIComponent(query)}` : ""}`, {}, state, isCurrent);
    if (!isCurrent()) return;
    state.plugins = payload.plugins;
    renderPlugins();
  } catch (error) {
    if (!isCurrent()) return;
    elements.pluginCount.textContent = "载入失败";
    toast(errorText(error), "error");
  }
}

async function synchronizeSessions(version) {
  const isCurrent = () => version === state.sessionVersion;
  const payload = await api("/api/v1/sessions", {}, state, isCurrent);
  if (version !== state.sessionVersion) return false;
  const sessions = (payload.sessions || []).filter((session) => typeof session.sessionId === "string" && typeof session.state?.cwd === "string");
  const selected = sessions.find((session) => session.sessionId === state.sessionId) || sessions[0];
  state.sessions = sessions.slice(-100).map((session) => ({ sessionId: session.sessionId, cwd: session.state.cwd }));
  if (selected?.sessionId !== state.sessionId) resetSelectedJob();
  if (selected) adoptSession(selected);
  else {
    state.sessionId = null;
    elements.sessionSelect.replaceChildren();
    elements.sessionLabel.textContent = "正在创建";
    persistSessions();
    const created = await api("/api/v1/sessions", { method: "POST", body: JSON.stringify({ cwd: elements.cwdInput.value || "/workspace" }) }, state, isCurrent);
    if (version !== state.sessionVersion) { adoptSession(created, false); return false; }
    adoptSession(created);
  }
  return true;
}

async function connect() {
  const version = beginSessionChange();
  setConnection("", "正在连接");
  try {
    const capabilities = await api("/api/v1/capabilities", {}, state, () => version === state.sessionVersion);
    if (version !== state.sessionVersion) return;
    state.capabilities = capabilities.capabilities || [];
    if (elements.authDialog.open) elements.authDialog.close();
    elements.authError.textContent = "";
    if (!await synchronizeSessions(version)) return;
    if (byId("automationNav")) byId("automationNav").hidden = !state.capabilities.includes("task-triggers-v1");
    await Promise.all([loadRuntime(), loadJobs(), loadCheckpoints(), loadTasks()]);
    if (version !== state.sessionVersion) return;
    const latest = state.jobs.find((job) => job.sessionId === state.sessionId);
    if (latest) await selectJob(latest.jobId);
    if (state.capabilities.includes("plugins")) await loadPlugins(true);
  } catch (error) {
    if (version !== state.sessionVersion) return;
    if (!(error instanceof ApiError && error.status === 401)) {
      setConnection("offline", "连接失败");
      toast(errorText(error), "error");
    }
  } finally { finishSessionChange(version); }
}

function bindEvents() {
  byId("historySearchForm")?.addEventListener("submit", (event) => { event.preventDefault(); void loadJobs().catch((error) => toast(errorText(error), "error")); });
  byId("moreJobsButton")?.addEventListener("click", () => void loadJobs(true).catch((error) => toast(errorText(error), "error")));
  byId("logSearchButton")?.addEventListener("click", () => void searchLogs().catch((error) => toast(errorText(error), "error")));
  byId("moreLogMatches")?.addEventListener("click", () => void searchLogs(true).catch((error) => toast(errorText(error), "error")));
  byId("nextFailureButton")?.addEventListener("click", () => {
    const failed = state.selectedJob?.steps?.filter((step) => ["failed", "interrupted"].includes(step.status)) || [];
    if (!failed.length) { toast("没有失败步骤。"); return; }
    const step = failed[failureIndex++ % failed.length]; byId("logStep").value = step.id;
    const row = [...elements.jobSteps.children].find((item) => item.dataset.stepId === step.id);
    row?.scrollIntoView({ block: "center" }); toast(step.id + ": " + (step.error?.message || jobStatus(step.status)));
  });
  byId("triggerKind")?.addEventListener("change", updateTriggerFields);
  byId("triggerForm")?.addEventListener("submit", (event) => void saveTrigger(event));
  byId("secretForm")?.addEventListener("submit", (event) => void saveSecret(event));
  byId("refreshAutomationButton")?.addEventListener("click", () => void loadAutomation().catch((error) => toast(errorText(error), "error")));
  byId("clearCacheButton")?.addEventListener("click", () => void api("/api/v1/cache", { method: "DELETE" }).then((payload) => toast("已清除 " + payload.cleared + " 个步骤缓存索引。")).catch((error) => toast(errorText(error), "error")));
  document.querySelectorAll(".nav-item").forEach((button) => button.addEventListener("click", () => navigate(button.dataset.view)));
  document.querySelectorAll("[data-mode]").forEach((button) => button.addEventListener("click", () => setMode(button.dataset.mode)));
  document.querySelectorAll("[data-command]").forEach((button) => button.addEventListener("click", () => {
    setMode("text");
    elements.commandInput.value = button.dataset.command;
    elements.commandInput.focus();
  }));
  document.querySelectorAll("[data-filter]").forEach((button) => button.addEventListener("click", () => {
    state.pluginFilter = button.dataset.filter;
    document.querySelectorAll("[data-filter]").forEach((candidate) => {
      candidate.classList.toggle("active", candidate === button);
      candidate.setAttribute("aria-pressed", String(candidate === button));
    });
    renderPlugins();
  }));
  elements.runButton.addEventListener("click", () => void runCommand());
  elements.cwdInput.addEventListener("input", () => { cwdDirty = true; cwdEditVersion += 1; });
  elements.explainButton.addEventListener("click", () => void explainCommand());
  elements.cancelButton.addEventListener("click", () => {
    if (!state.selectedJob) return;
    elements.cancelButton.disabled = true;
    void terminalRequest(state.selectedJob.jobId, "cancel").then(() => toast("已请求停止任务。")).catch((error) => toast(errorText(error), "error")).finally(() => { elements.cancelButton.disabled = false; });
  });
  elements.clearButton.addEventListener("click", () => clearTerminal());
  elements.newSessionButton.addEventListener("click", () => void ensureSession(true).then(() => toast("已创建新会话")).catch((error) => toast(errorText(error), "error")));
  elements.sessionSelect.addEventListener("change", () => void selectSession(elements.sessionSelect.value));
  elements.saveCheckpointButton.addEventListener("click", () => void saveCheckpoint());
  elements.forkSessionButton.addEventListener("click", () => void forkSession());
  elements.refreshHistoryButton.addEventListener("click", () => void loadJobs().catch((error) => toast(errorText(error), "error")));
  elements.allHistory.addEventListener("change", () => void loadJobs().catch((error) => toast(errorText(error), "error")));
  elements.refreshTasksButton.addEventListener("click", () => void loadTasks());
  elements.taskSelect.addEventListener("change", renderTaskParameters);
  elements.taskRunForm.addEventListener("submit", (event) => void runTask(event));
  elements.taskManifest.addEventListener("input", () => { manifestDirty = true; manifestEditVersion += 1; });
  elements.taskExampleButton.addEventListener("click", () => { elements.taskManifest.value = JSON.stringify(exampleManifest, null, 2); manifestDirty = true; manifestEditVersion += 1; elements.taskManifestError.textContent = ""; });
  elements.saveTasksButton.addEventListener("click", () => void saveTasks());
  elements.diagnosticsButton.addEventListener("click", () => void exportDiagnostics());
  elements.jobDiagnosticsButton.addEventListener("click", () => void exportDiagnostics(state.selectedJob?.jobId));
  elements.outputModeButton.addEventListener("click", () => showTerminal(!state.terminalVisible));
  let terminalInputEditVersion = 0;
  elements.terminalInput.addEventListener("input", () => { terminalInputEditVersion += 1; });
  elements.terminalInputForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!activeJob(state.selectedJob) || !state.interactive) return;
    const text = elements.terminalInput.value;
    const editVersion = terminalInputEditVersion;
    const interactive = state.interactive;
    void interactive.enqueueInput("input", { dataBase64: textToBase64(`${text}\r`) }).then(() => {
      if (editVersion === terminalInputEditVersion && interactive === state.interactive) elements.terminalInput.value = "";
    }).catch((error) => toast(errorText(error), "error"));
  });
  elements.terminalEofButton.addEventListener("click", () => {
    if (activeJob(state.selectedJob) && state.interactive) void state.interactive.enqueueInput("eof").catch((error) => toast(errorText(error), "error"));
  });
  elements.terminalInterruptButton.addEventListener("click", () => {
    if (activeJob(state.selectedJob) && state.interactive) void state.interactive.enqueueInput("input", { dataBase64: "Aw==" }).catch((error) => toast(errorText(error), "error"));
  });
  elements.refreshRuntimeButton.addEventListener("click", () => void loadRuntime());
  elements.commandInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void runCommand(); }
  });
  elements.connectionButton.addEventListener("click", () => requestToken("", false));
  byId("closeAuthButton").addEventListener("click", () => elements.authDialog.close());
  elements.mobileNavButton.addEventListener("click", () => {
    const open = elements.sidebar.classList.toggle("open");
    setNavigationOpen(open);
  });
  byId("navBackdrop").addEventListener("click", () => { setNavigationOpen(false); elements.mobileNavButton.focus(); });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !byId("navBackdrop").hidden) {
      setNavigationOpen(false);
      elements.mobileNavButton.focus();
    }
  });
  elements.authForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const token = elements.tokenInput.value;
    if (token && new TextEncoder().encode(token).length < 16) {
      elements.authError.textContent = "令牌至少需要 16 字节。";
      return;
    }
    state.token = token;
    try {
      if (token) sessionStorage.setItem(storageKey(state.apiBaseUrl, "token"), token);
      else sessionStorage.removeItem(storageKey(state.apiBaseUrl, "token"));
    } catch { /* Keep credentials in memory when browser storage is disabled. */ }
    elements.authDialog.close();
    void connect();
  });
  let searchTimer;
  elements.pluginSearch.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadPlugins(true), 220);
  });
  window.addEventListener("hashchange", () => {
    const view = location.hash.slice(1);
    if (["console", "tasks", "automation", "runtime", "plugins"].includes(view)) navigate(view);
  });
}

async function main() {
  bindEvents();
  const configuration = await fetch("/config.json", { cache: "no-store" }).then((response) => response.json());
  state.apiBaseUrl = configuration.apiBaseUrl.replace(/\/$/, "");
  try {
    const saved = readSessionState(sessionStorage, state.apiBaseUrl);
    state.sessions = saved.sessions;
    state.sessionId = saved.selected;
    state.token = sessionStorage.getItem(storageKey(state.apiBaseUrl, "token")) || "";
  } catch { /* Memory-only sessions and authentication remain available. */ }
  elements.apiAddress.textContent = state.apiBaseUrl;
  elements.apiAddress.title = state.apiBaseUrl;
  const initialView = location.hash.slice(1);
  navigate(["console", "tasks", "automation", "runtime", "plugins"].includes(initialView) ? initialView : "console");
  await connect();
}

void main().catch((error) => {
  setConnection("offline", "初始化失败");
  toast(errorText(error), "error");
});
