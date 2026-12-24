#!/usr/bin/env node
/**
 * Aponia CLI 入口：解析命令行参数并分发到对应子命令。
 *
 * 命令集：
 * - exec：argv 精确模式，`--` 之后的参数原样透传给命令，不做 Shell 解析；
 * - shell：`-c <script>` 执行脚本文本，或 `--stdin` 从标准输入读取脚本；
 * - repl：逐行读取 stdin，在单一会话中连续执行（保留跨行状态）；
 * - serve --stdio：启动 Harness 控制平面（见 src/core/control.ts）；
 * - runtime doctor / update / rollback：运行时体检、更新与回滚；
 * - version / help：版本与用法。
 *
 * 自愈流程：RuntimeManager.create 失败时--若当前本身就是 runtime 恢复类
 * 命令，则以 allowInvalidRuntime 重试（用户显式要求修复，允许带病管理）；
 * 否则检查更新配置（enabled + autoApply + feedUrl 齐备），满足时以恢复
 * 管理器强制 RuntimeUpdater.update() 重建运行时，成功后重新 create 并继续
 * 执行原命令（输出 “[Aponia UPDATE] Recovered Runtime ...”）。此后常规命令在
 * autoApply 开启时还会尝试一次静默更新，失败仅告警不中断。
 *
 * 退出码约定：命令正常退出透传其 exitCode；timed-out -> 124（对齐 GNU
 * timeout）；cancelled -> 130（128 + SIGINT 惯例）；其余异常形态 -> 1；
 * usage 类错误与 doctor 不健康 -> 2。
 */
import { readFile } from "node:fs/promises";
import { packPlugin, verifyPluginBundle, pluginLock, verifyPluginLock, readPluginData, writePluginData, previewPlugin, testPlugin } from "../plugins/release.js";
import { existsSync } from "node:fs";
import { parseExec, parseShell, terminalSize } from "./command-options.js";
import { workbenchCommand } from "./workbench-commands.js";
import { parseServeOptions, parseGuiOptions, urlHost, openBrowser, waitForNetworkServices, requiredOptionValue } from "./network-options.js";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { asAponiaError } from "../core/errors.js";
import { loadConfig, resolveConfigPaths } from "../core/config.js";
import { AponiaService } from "../core/service.js";
import { RuntimeManager } from "../core/runtime.js";
import { RuntimeUpdater } from "../core/updater.js";
import { serveControlPlane } from "../core/control.js";
import { readTraceEvents, traceFilePath } from "../core/trace.js";
import { summarizeTraces } from "../core/trace-summary.js";
import { InteractiveProcessController } from "../core/process.js";
import { PluginMarketplace } from "../plugins/marketplace.js";
import { scaffoldPlugin, validatePluginFile } from "../plugins/developer.js";
import { startRemoteHttpServer, type RemoteHttpServer } from "../http/server.js";
import { startGuiServer, type GuiServer } from "../gui/server.js";
import { createPluginMarketplaceHttpExtension } from "../composition/plugin-http.js";
import type { CommandCompletion, TerminalSize } from "../core/types.js";
import { readStandardInput } from "./stdin.js";
import { quotePosix } from "../core/shell.js";

// dist/src/cli/main.js → project root is three levels up.
// 应用根目录：从编译产物（dist/src/cli/main.js）向上三级回到项目根，
// RuntimeManager 依赖它定位 runtime 目录与配置。
const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** 打印用法帮助到 stdout；不设置退出码，供 help 与未知命令两个分支共用。 */
function printUsage(): void {
  console.log("Task workbench:\n  aponia task list|show|run <id> [--param name=value] [--json]\n  aponia job list|show|events|stream|resume|cancel|delete [id] [--api-url url]\n  aponia job preview|diff <jobId> --artifact id [--against job-id] [--api-url url]\n  aponia job submit --request job.json [--session id] [--api-url url]\n  aponia checkpoint list|save|restore|fork|delete [id] [--env-key name] [--api-url url]\n  aponia diagnostics [--job id] [--api-url url] [--output file]\n");
  console.log(`Aponia Runtime\n\nUsage:\n  aponia exec [--dry-run] [--json] -- <program> [args...]\n  aponia exec [--pty] [--cols n] [--rows n] [--cwd /path] [--isolated] [--timeout ms] -- <program> [args...]\n  aponia shell [--dry-run] [--json] [--cwd /path] [--isolated] [--timeout ms] -c <script>\n  aponia shell [--pty] [--cols n] [--rows n] [--cwd /path] [--isolated] [--timeout ms] -c <script>\n  aponia shell [--cwd /path] [--isolated] [--timeout ms] --stdin\n  aponia explain [--json] exec [options] -- <program> [args...]\n  aponia explain [--json] shell [options] -c <script>\n  aponia repl\n  aponia serve --stdio\n  aponia serve --http [--host host] [--port n] [--token token] [--cors-origin origin] [--marketplace url]\n  aponia gui [--host host] [--port n] [--api-url url] [--api-host host] [--api-port n] [--token token] [--marketplace url] [--no-open]\n  aponia plugin search [query] [--marketplace url] [--json]\n  aponia plugin init <id> [--directory path] [--json]\n  aponia plugin validate <plugin.json> [--json]\n  aponia plugin preview <plugin.json> <command>\n  aponia plugin test <plugin.json> --fixtures tests.json\n  aponia plugin pack <plugin.json> [--signing-key key.pem] --output bundle.json\n  aponia plugin verify <bundle.json> [--public-key key.pem]\n  aponia plugin lock --output plugins.lock.json\n  aponia plugin verify-lock <plugins.lock.json>\n  aponia job list|search|recovery|resume|reports [id] [--q text] [--accept-changes]\n  aponia secret keygen|list|set|delete [reference] [--request secret-value-file]\n  aponia trigger list|preview|save|pause|resume|run|delete [id] [--request trigger.json]\n  aponia report [--taskId id]\n  aponia cache clear\n  aponia plugin list|install <id>|uninstall <id>|run <id> <command> [--json]\n  aponia config path|show|validate [--json]\n  aponia runtime doctor|info [--json]\n  aponia runtime update [--check] [--force] [--json]\n  aponia runtime rollback [--json]\n  aponia trace list|summary [--limit n] [--json]\n  aponia version`);
}

/** 把 explain 预览打印为紧凑的人类可读摘要。 */
function printPreview(preview: Awaited<ReturnType<AponiaService["explain"]>>): void {
  console.log(`plan: ${preview.planId}`);
  console.log(`route: ${preview.commandKind} -> ${preview.backend} (${preview.reason})`);
  console.log(`program: ${preview.executable}`);
  console.log(`argv: ${JSON.stringify(preview.argv)}`);
  console.log(`cwd: ${preview.cwdVirtual} -> ${preview.cwdHost}`);
  console.log(`policy: ${preview.policyProfile}; state: ${preview.statePolicy}; timeout: ${preview.timeoutMs}ms`);
  if (preview.terminal) console.log(`terminal: ${preview.terminal.columns}x${preview.terminal.rows}`);
  for (const decision of preview.pathDecisions) {
    console.log(`path[${decision.argumentIndex}]: ${decision.virtualInput ?? "-"} -> ${decision.hostOutput ?? "-"} (${decision.intent}/${decision.physicalCheck})`);
  }
  for (const limitation of preview.limitations) console.log(`limitation: ${limitation}`);
}

/** 将一段子进程输出写到当前终端，并把 drain 背压传回进程层。 */
async function writeTerminalOutput(data: Buffer): Promise<void> {
  if (process.stdout.write(data)) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = (): void => { cleanup(); resolve(); };
    const onError = (error: Error): void => { cleanup(); reject(error); };
    const cleanup = (): void => {
      process.stdout.off("drain", onDrain);
      process.stdout.off("error", onError);
    };
    process.stdout.once("drain", onDrain);
    process.stdout.once("error", onError);
  });
}

function marketplaceFor(dataRoot: string, marketplaceUrl?: string): PluginMarketplace {
  return new PluginMarketplace(dataRoot, { marketplaceUrl });
}

function completionExitCode(completion: CommandCompletion): number {
  if (completion.command.kind === "exited") return completion.command.exitCode;
  if (completion.command.kind === "timed-out") return 124;
  if (completion.command.kind === "cancelled") return 130;
  return 1;
}

function cliJsonCompletion(completion: CommandCompletion): Record<string, unknown> {
  return {
    command: completion.command,
    state: completion.state.kind === "committed" ? { ...completion.state, newVersion: completion.state.newVersion.toString() } : completion.state,
    stdoutBase64: completion.stdout.toString("base64"),
    stderrBase64: completion.stderr.toString("base64"),
    stdoutBytes: completion.stdoutBytes,
    stderrBytes: completion.stderrBytes,
    truncated: completion.truncated,
    backend: completion.backend,
    planId: completion.planId,
    trace: completion.trace,
  };
}

/**
 * CLI 主入口：短路 help / version（无需运行时）-> 创建 RuntimeManager（失败时
 * 进入自愈流程）-> 处理 runtime 子命令 -> 可选的 autoApply 静默更新 ->
 * 分发 serve / repl / exec / shell。任何异常由文件末尾的 main().catch 统一
 * 以 `[CODE] message` 输出并置退出码 1。
 */
async function main(): Promise<void> {
  let args = process.argv.slice(2);
  if (args[0] === "apsh") {
    const [script, ...rest] = args.slice(1);
    if (!script || ["--help", "-h"].includes(script)) {
      console.log("Usage: apsh -c <command> | apsh --stdin | apsh <script.sh> [args...]");
      return;
    }
    if (script === "--version") args = ["--version"];
    else if (script.startsWith("-")) args = ["shell", "--isolated", script, ...rest];
    else args = ["shell", "--isolated", "-c", `bash -- ${[script, ...rest].map(quotePosix).join(" ")}`];
  }
  // help 短路：只打印用法，不触碰运行时。
  if (!args.length || args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    printUsage();
    return;
  }
  // version 短路：版本串硬编码，避免为拿版本号而加载运行时。
  if (args[0] === "version" || args[0] === "--version") {
    console.log("aponia 0.2.0-dev (Aponia Runtime; architecture v2.0 plugin kernel)");
    return;
  }

  // 配置诊断必须早于 RuntimeManager 创建：即使用户配置或
  // Runtime manifest 损坏，config path/validate 仍然要能定位并报告问题。
  if (args[0] === "config") {
    const command = args[1];
    const json = args.includes("--json");
    if (!command || !["path", "show", "validate"].includes(command)) {
      throw new Error("Use: aponia config path|show|validate [--json]");
    }
    const paths = await resolveConfigPaths(appRoot);
    if (command === "path") {
      if (json) console.log(JSON.stringify({ ...paths, userConfigExists: existsSync(paths.userConfigPath) }, null, 2));
      else console.log(paths.userConfigPath);
      return;
    }
    try {
      const loaded = await loadConfig(appRoot, { allowInvalidRuntimePointer: true });
      if (command === "show") {
        console.log(JSON.stringify(loaded.runtime, null, 2));
      } else if (json) {
        console.log(JSON.stringify({ valid: true, path: paths.userConfigPath, runtimePointerIssues: loaded.runtimePointerIssues }, null, 2));
      } else {
        console.log(`config: OK (${paths.userConfigPath})`);
        for (const issue of loaded.runtimePointerIssues) console.log(`[WARN] runtime pointer: ${issue.message}`);
      }
    } catch (error) {
      const configError = asAponiaError(error, "CONFIG_INVALID");
      if (command !== "validate") throw error;
      if (json) console.log(JSON.stringify({ valid: false, path: paths.userConfigPath, error: { code: configError.code, message: configError.message, details: configError.details } }, null, 2));
      else console.error(`[${configError.code}] ${configError.message}`);
      process.exitCode = 2;
    }
    return;
  }

  // 当前命令是否为 runtime 恢复类命令：这类命令的目的就是修复运行时，
  // 因此允许在运行时无效的情况下继续执行。
  const runtimeRecoveryCommand = args[0] === "runtime" && (args[1] === "doctor" || args[1] === "info" || args[1] === "update" || args[1] === "rollback");
  let runtime: RuntimeManager;
  // 标记自愈流程是否已更新过运行时，避免随后再跑一次 autoApply 静默更新。
  let runtimeUpdatedDuringRecovery = false;
  try {
    // 严格模式创建：运行时缺失 / 损坏 / 校验失败都会在这里抛错。
    runtime = await RuntimeManager.create(appRoot);
  } catch (error) {
    if (runtimeRecoveryCommand) {
      // 恢复类命令：放宽校验创建管理器，交给 doctor / update / rollback 自行处理。
      runtime = await RuntimeManager.create(appRoot, { allowInvalidRuntime: true });
    } else {
      // 自愈分支：非恢复命令时尝试强制更新以修复运行时。
      const recovery = await RuntimeManager.create(appRoot, { allowInvalidRuntime: true });
      try {
        const updates = recovery.config.runtime.updates;
        // 只有显式开启 autoApply 且配置了 feedUrl 才自愈；否则原样抛出原始错误。
        if (!updates.enabled || !updates.autoApply || !updates.feedUrl) throw error;
        // force 跳过版本比较，无条件重装当前 feed 上的运行时。
        const result = await new RuntimeUpdater(recovery).update({ force: true });
        // 更新仍未成功（如网络失败）则放弃自愈，抛回原始错误。
        if (result.status !== "installed") throw error;
        runtimeUpdatedDuringRecovery = true;
        console.error(`[Aponia UPDATE] Recovered Runtime ${result.runtimeId}; continuing with the new Runtime.`);
      } finally { await recovery.close(); }
      // 自愈成功后按严格模式重建管理器，并继续执行用户的原命令。
      runtime = await RuntimeManager.create(appRoot);
    }
  }
  try {
    if (["task", "job", "checkpoint", "diagnostics", "secret", "trigger", "report", "cache"].includes(args[0])) {
      await workbenchCommand(runtime, args);
      return;
    }
    // runtime doctor：输出体检报告。--json 输出机器可读格式，否则逐项打印；
    // 存在异常项时以退出码 2 标记失败。
    if (args[0] === "runtime" && args[1] === "doctor") {
      const report = runtime.doctor();
      if (args.includes("--json")) console.log(JSON.stringify(report, null, 2));
      else {
        for (const check of report.checks) console.log(`[${check.level}] ${check.id}: ${check.message}`);
        console.log(report.ok ? "doctor: OK" : "doctor: FAIL");
      }
      if (!report.ok) process.exitCode = 2;
      return;
    }
    // runtime update：--check 只检查不安装，--force 忽略版本 / 频率限制强制执行。
    if (args[0] === "runtime" && args[1] === "update") {
      const updater = new RuntimeUpdater(runtime);
      const result = args.includes("--check")
        ? await updater.check({ force: args.includes("--force") })
        : await updater.update({ force: args.includes("--force") });
      if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
      else if (result.status === "available") console.log(`Runtime update available: ${result.release.runtimeId} (${result.release.runtimeSemver})`);
      else if (result.status === "installed") console.log(`Runtime ${result.runtimeId} installed; restart Aponia to use it.`);
      else console.log(`Runtime update: ${result.status}`);
      return;
    }
    // runtime rollback：回滚到上一个可用运行时；选择结果需重启进程后生效。
    if (args[0] === "runtime" && args[1] === "rollback") {
      const result = await new RuntimeUpdater(runtime).rollback();
      if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
      else console.log(`Runtime rollback selected ${result.runtimeId}; restart Aponia to use it.`);
      return;
    }
    // runtime info：输出不执行外部命令的运行时、挂载、策略与后端摘要。
    if (args[0] === "runtime" && args[1] === "info") {
      const info = runtime.info();
      if (args.includes("--json")) console.log(JSON.stringify(info, null, 2));
      else {
        console.log(`Runtime: ${info.runtimeId} ${info.runtimeSemver} (${info.mode}/${info.source})`);
        console.log(`Snapshot: ${info.snapshotId}`);
        console.log(`Plugin graph: ${info.pluginsHash}`);
        console.log(`Runtime root: ${info.runtimeRoot}`);
        console.log(`Data root: ${info.dataRoot}`);
        console.log(`Workspace: ${info.workspace}`);
        console.log(`Policy: ${info.policyProfile}`);
        console.log(`Bash: ${info.bash ?? "not found"}`);
        console.log(`Native Host: ${info.nativeHost ?? "not found"}`);
        console.log(`Native commands: ${info.nativeCommands.join(", ") || "none"}`);
        console.log(`Plugins: ${info.plugins.length} (${info.plugins.filter((plugin) => plugin.state === "active").length} active) - ${info.plugins.map((plugin) => plugin.id).join(", ") || "none"}`);
      }
      return;
    }
    // trace list 从持久化 JSONL 尾部读取；未开启落盘或文件不存在时返回空列表。
    if (args[0] === "trace") {
      if (args[1] !== "list" && args[1] !== "summary") throw new Error("Use: aponia trace list|summary [--limit n] [--json]");
      const limitIndex = args.indexOf("--limit");
      const limit = limitIndex >= 0 ? Number(args[limitIndex + 1]) : args[1] === "summary" ? 1000 : 50;
      const events = await readTraceEvents(runtime.config.dataRoot, limit);
      if (args[1] === "summary") console.log(JSON.stringify(summarizeTraces(events), null, 2));
      else if (args.includes("--json")) console.log(JSON.stringify({ path: traceFilePath(runtime.config.dataRoot), events }, null, 2));
      else if (!events.length) console.log(`No persisted traces at ${traceFilePath(runtime.config.dataRoot)}.`);
      else for (const event of events) console.log(JSON.stringify(event));
      return;
    }

    const updates = runtime.config.runtime.updates;
    // 常规命令前的静默更新：自愈流程刚更新过则跳过；失败仅告警，不影响本次命令。
    if (!runtimeUpdatedDuringRecovery && updates.enabled && updates.autoApply && updates.feedUrl) {
      try {
        const result = await new RuntimeUpdater(runtime).update();
        if (result.status === "installed") {
          console.error(`[Aponia UPDATE] Installed ${result.runtimeId}; this command will use the new Runtime.`);
          // 新运行时已落盘，重建管理器让本次命令直接使用它。
          const previousRuntime = runtime;
          runtime = await RuntimeManager.create(appRoot);
          await previousRuntime.close();
        }
      } catch (error) {
        const updateError = asAponiaError(error, "UPDATE_FAILED");
        console.error(`[Aponia UPDATE WARN] ${updateError.code}: ${updateError.message}`);
      }
    }

    // 插件市场是独立的声明式安装面；只有 plugin run 会显式把已安装命令交给
    // AponiaService，安装/浏览本身不执行插件内容。
    if (args[0] === "plugin") {
      let marketplaceUrl = process.env.APONIA_MARKETPLACE_URL;
      let json = false;
      let cwd: string | undefined;
      let directory: string | undefined;
      const extra: Record<string, string> = {};
      const positional: string[] = [];
      for (let index = 1; index < args.length; index += 1) {
        const argument = args[index];
        if (["--output", "--signing-key", "--public-key", "--fixtures", "--lock"].includes(argument)) { extra[argument] = requiredOptionValue(args, index, argument); index++; continue; }
        if (argument === "--json") { json = true; continue; }
        if (argument === "--marketplace") { marketplaceUrl = requiredOptionValue(args, index, argument); index += 1; continue; }
        if (argument === "--cwd") { cwd = requiredOptionValue(args, index, argument); index += 1; continue; }
        if (argument === "--directory") { directory = requiredOptionValue(args, index, argument); index += 1; continue; }
        if (argument.startsWith("--")) throw new Error(`Unknown plugin option: ${argument}`);
        positional.push(argument);
      }
      const command = positional[0];
      const marketplace = marketplaceFor(runtime.config.dataRoot, marketplaceUrl);
      if (command === "init") {
        if (positional.length !== 2) throw new Error("Use: aponia plugin init <id> [--directory path] [--json]");
        const result = await scaffoldPlugin(resolve(directory ?? positional[1]), positional[1]);
        if (json) console.log(JSON.stringify(result, null, 2));
        else console.log(`Created ${result.manifestPath}. Validate it before adding it to a marketplace.`);
        return;
      }
      if (command === "validate") {
        if (positional.length !== 2) throw new Error("Use: aponia plugin validate <plugin.json> [--json]");
        const manifest = await validatePluginFile(resolve(positional[1]));
        if (json) console.log(JSON.stringify({ valid: true, manifest }, null, 2));
        else console.log(`Valid plugin ${manifest.id} ${manifest.version} (${manifest.commands.length} commands).`);
        return;
      }
      if (["pack", "verify", "preview", "test", "lock", "verify-lock"].includes(command)) {
        let result: unknown;
        if (command === "lock") result = pluginLock(await marketplace.installed());
        else {
          if (!positional[1]) throw new Error("A manifest, bundle or lock file is required");
          const value = await readPluginData(resolve(positional[1]));
          if (command === "verify-lock") { verifyPluginLock(value, await marketplace.installed()); result = { valid: true }; }
          else if (command === "verify") result = verifyPluginBundle(value, extra["--public-key"] ? await readFile(extra["--public-key"], "utf8") : undefined);
          else if (command === "pack") result = packPlugin(value, extra["--signing-key"] ? await readFile(extra["--signing-key"], "utf8") : undefined);
          else {
            const manifest = await validatePluginFile(resolve(positional[1]));
            const service = new AponiaService(runtime);
            if (command === "preview") {
              if (!positional[2]) throw new Error("Specify a command id to preview");
              result = await previewPlugin(service, manifest, positional[2]);
            } else {
              if (!extra["--fixtures"]) throw new Error("Specify --fixtures tests.json");
              const tested = await testPlugin(service, manifest, await readPluginData(extra["--fixtures"]));
              result = tested; if (tested.failed) process.exitCode = 1;
            }
          }
        }
        if (extra["--output"]) await writePluginData(extra["--output"], result);
        else console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (command === "search") {
        const plugins = await marketplace.catalog(positional.slice(1).join(" "));
        if (json) console.log(JSON.stringify({ plugins }, null, 2));
        else if (!plugins.length) console.log("No marketplace plugins matched the query.");
        else for (const plugin of plugins) console.log(`${plugin.installedVersion ? "[installed]" : "[available]"} ${plugin.manifest.id} ${plugin.manifest.version} - ${plugin.manifest.name}`);
        return;
      }
      if (command === "list") {
        if (positional.length !== 1) throw new Error("Use: aponia plugin list [--json]");
        const plugins = await marketplace.installed();
        if (json) console.log(JSON.stringify({ plugins }, null, 2));
        else if (!plugins.length) console.log("No plugins are installed.");
        else for (const plugin of plugins) console.log(`${plugin.manifest.id} ${plugin.manifest.version} - ${plugin.manifest.name}`);
        return;
      }
      if (command === "install") {
        if (positional.length !== 2) throw new Error("Use: aponia plugin install <id> [--marketplace url] [--json]");
        const installed = await marketplace.install(positional[1]);
        if (json) console.log(JSON.stringify({ plugin: installed }, null, 2));
        else console.log(`Installed ${installed.manifest.name} ${installed.manifest.version}. Commands are inert until explicitly run.`);
        return;
      }
      if (command === "uninstall" || command === "remove") {
        if (positional.length !== 2) throw new Error("Use: aponia plugin uninstall <id> [--json]");
        await marketplace.uninstall(positional[1]);
        if (json) console.log(JSON.stringify({ removed: true, pluginId: positional[1] }, null, 2));
        else console.log(`Uninstalled ${positional[1]}.`);
        return;
      }
      if (command === "run") {
        if (positional.length !== 3) throw new Error("Use: aponia plugin run <id> <command> [--cwd /path] [--json]");
        if (extra["--lock"]) verifyPluginLock(await readPluginData(extra["--lock"]), await marketplace.installed());
        const recipe = await marketplace.command(positional[1], positional[2]);
        const service = new AponiaService(runtime);
        const sessionId = service.createSession(cwd ?? recipe.cwd ?? "/workspace");
        const common = { sessionId, cwd: cwd ?? recipe.cwd, timeoutMs: recipe.timeoutMs };
        const completion = recipe.input.kind === "argv"
          ? await service.execute({ ...common, kind: "argv", argv: recipe.input.argv })
          : await service.execute({ ...common, kind: "text", raw: recipe.input.raw });
        if (json) console.log(JSON.stringify(cliJsonCompletion(completion), null, 2));
        else {
          if (completion.stdout.length) process.stdout.write(completion.stdout);
          if (completion.stderr.length) process.stderr.write(completion.stderr);
        }
        process.exitCode = completionExitCode(completion);
        return;
      }
      throw new Error("Use: aponia plugin search|list|install|uninstall|run ...");
    }

    // GUI 与远程 API 是两个独立服务器。gui 默认在 CLI 组合根同时启动两者；
    // --api-url 则只启动静态 GUI，并连接一个已有的远程服务。
    if (args[0] === "gui") {
      const guiOptions = parseGuiOptions(args.slice(1));
      const services: Array<RemoteHttpServer | GuiServer> = [];
      try {
        if (guiOptions.apiUrl) {
          const gui = await startGuiServer({ host: guiOptions.host, port: guiOptions.port, apiBaseUrl: guiOptions.apiUrl });
          services.push(gui);
          console.log(`Aponia GUI: ${gui.origin}`);
          console.log(`Remote API: ${new URL(guiOptions.apiUrl).origin} (external)`);
        } else {
          const clientApiHost = guiOptions.apiHost === "0.0.0.0" ? "127.0.0.1" : guiOptions.apiHost === "::" ? "::1" : guiOptions.apiHost;
          const apiBaseUrl = `http://${urlHost(clientApiHost)}:${guiOptions.apiPort}`;
          const gui = await startGuiServer({ host: guiOptions.host, port: guiOptions.port, apiBaseUrl });
          services.push(gui);
          const plugins = guiOptions.plugins ? marketplaceFor(runtime.config.dataRoot, guiOptions.marketplaceUrl) : undefined;
          const api = await startRemoteHttpServer(runtime, {
            host: guiOptions.apiHost,
            port: guiOptions.apiPort,
            token: guiOptions.token,
            corsOrigins: [gui.origin],
            extensions: plugins ? [createPluginMarketplaceHttpExtension(plugins)] : undefined,
          });
          services.push(api);
          console.log(`Aponia GUI: ${gui.origin}`);
          console.log(`Remote API: ${api.origin}${guiOptions.token ? " (Bearer auth)" : " (loopback only)"}`);
        }
        if (guiOptions.open) openBrowser(services[0].origin);
        await waitForNetworkServices(services);
      } catch (error) {
        await Promise.allSettled(services.map((service) => service.close()));
        throw error;
      }
      return;
    }

    // serve 传输彼此独立：stdio 继续使用帧协议；HTTP 只提供 JSON API，不托管 GUI。
    if (args[0] === "serve") {
      const serveOptions = parseServeOptions(args.slice(1));
      if (serveOptions.mode === "stdio") {
        await serveControlPlane(runtime, process.stdin, process.stdout);
        return;
      }
      const plugins = serveOptions.plugins ? marketplaceFor(runtime.config.dataRoot, serveOptions.marketplaceUrl) : undefined;
      const server = await startRemoteHttpServer(runtime, {
        host: serveOptions.host,
        port: serveOptions.port,
        token: serveOptions.token,
        corsOrigins: serveOptions.corsOrigins,
        extensions: plugins ? [createPluginMarketplaceHttpExtension(plugins)] : undefined,
      });
      console.log(`Aponia HTTP API listening at ${server.origin}`);
      console.log(`Authentication: ${serveOptions.token ? "Bearer token required" : "disabled (loopback binding)"}`);
      await waitForNetworkServices([server]);
      return;
    }

    // repl：逐行读取 stdin，所有行共用一个会话，保留 cd / export 等跨行状态。
    if (args[0] === "repl") {
      const service = new AponiaService(runtime);
      const sessionId = service.createSession("/workspace");
      const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
      for await (const line of input) {
        // 空行直接跳过，不产生空命令。
        if (!line.trim()) continue;
        try {
          const completion = await service.execute({ raw: line, sessionId });
          if (completion.stdout.length) process.stdout.write(completion.stdout);
          if (completion.stderr.length) process.stderr.write(completion.stderr);
          // Every outcome updates the status; the last nonempty line wins.
          process.exitCode = completionExitCode(completion);
        } catch (error) {
          // 单行失败不退出 REPL：打印错误并置退出码 1，继续读下一行。
          const aponiaError = asAponiaError(error);
          console.error(`[${aponiaError.code}] ${aponiaError.message}`);
          process.exitCode = 1;
        }
      }
      return;
    }
    // explain：复用 exec/shell 参数解析与服务层计划构建，但不创建子进程。
    if (args[0] === "explain") {
      let offset = 1;
      const json = args[offset] === "--json";
      if (json) offset += 1;
      const mode = args[offset];
      if (mode !== "exec" && mode !== "shell") throw new Error("Use: aponia explain [--json] exec|shell ...");
      const parsed = mode === "shell" ? parseShell(args.slice(offset + 1)) : parseExec(args.slice(offset + 1));
      const shellRaw = mode === "shell"
        ? ((parsed as ReturnType<typeof parseShell>).stdin ? await readStandardInput() : (parsed as ReturnType<typeof parseShell>).raw ?? "")
        : undefined;
      const service = new AponiaService(runtime);
      const sessionId = service.createSession(parsed.cwd ?? "/workspace");
      const preview = await service.explain({
        ...(mode === "shell" ? { kind: "text" as const, raw: shellRaw! } : { kind: "argv" as const, argv: (parsed as ReturnType<typeof parseExec>).argv }),
        sessionId,
        cwd: parsed.cwd,
        statePolicy: parsed.isolated ? "isolated" : undefined,
        timeoutMs: parsed.timeoutMs,
        terminal: terminalSize(parsed),
      });
      if (json) console.log(JSON.stringify(preview, null, 2));
      else printPreview(preview);
      return;
    }
    // 其余未知命令：打印用法并以 2 退出（usage 类错误）。
    if (args[0] !== "exec" && args[0] !== "run" && args[0] !== "shell") {
      printUsage();
      process.exitCode = 2;
      return;
    }
    const parsed = args[0] === "shell" ? parseShell(args.slice(1)) : parseExec(args.slice(1));
    // shell 的脚本文本二选一：--stdin 读全部标准输入，否则用 -c 提供的文本。
    const shellRaw = args[0] === "shell"
      ? ((parsed as ReturnType<typeof parseShell>).stdin ? await readStandardInput() : (parsed as ReturnType<typeof parseShell>).raw ?? "")
      : undefined;
    const service = new AponiaService(runtime);
    const sessionId = service.createSession(parsed.cwd ?? "/workspace");
    if (parsed.dryRun) {
      const preview = await service.explain({
        ...(args[0] === "shell" ? { kind: "text" as const, raw: shellRaw! } : { kind: "argv" as const, argv: (parsed as ReturnType<typeof parseExec>).argv }),
        sessionId,
        cwd: parsed.cwd,
        statePolicy: parsed.isolated ? "isolated" : undefined,
        timeoutMs: parsed.timeoutMs,
        terminal: terminalSize(parsed),
      });
      if (parsed.json) console.log(JSON.stringify(preview, null, 2));
      else printPreview(preview);
      return;
    }
    // exec 走 argv 精确模式，shell 走 text 脚本模式；--isolated 映射为
    // statePolicy:isolated（不提交会话状态），其余选项原样透传。
    const terminal = terminalSize(parsed);
    let completion;
    if (terminal) {
      const interactive = new InteractiveProcessController();
      const abort = new AbortController();
      const input = process.stdin;
      const wasRaw = Boolean(input.isRaw);
      const onData = (chunk: Buffer | string): void => {
        input.pause();
        void interactive.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)).then(
          () => input.resume(),
          () => abort.abort(),
        );
      };
      const onEnd = (): void => { void interactive.end().catch(() => undefined); };
      const onResize = (): void => {
        void interactive.resize(process.stdout.columns ?? terminal.columns, process.stdout.rows ?? terminal.rows).catch(() => undefined);
      };
      input.on("data", onData);
      input.once("end", onEnd);
      process.stdout.on("resize", onResize);
      if (input.isTTY && typeof input.setRawMode === "function") input.setRawMode(true);
      input.resume();
      try {
        completion = await service.execute({
          ...(args[0] === "shell" ? { kind: "text" as const, raw: shellRaw! } : { kind: "argv" as const, argv: (parsed as ReturnType<typeof parseExec>).argv }),
          sessionId,
          cwd: parsed.cwd,
          statePolicy: parsed.isolated ? "isolated" : undefined,
          timeoutMs: parsed.timeoutMs,
          terminal,
          interactive,
          signal: abort.signal,
        }, { onOutput: (event) => writeTerminalOutput(event.data) });
      } finally {
        input.off("data", onData);
        input.off("end", onEnd);
        process.stdout.off("resize", onResize);
        if (input.isTTY && typeof input.setRawMode === "function") input.setRawMode(wasRaw);
        input.pause();
      }
    } else {
      completion = await service.execute({
        ...(args[0] === "shell" ? { kind: "text" as const, raw: shellRaw! } : { kind: "argv" as const, argv: (parsed as ReturnType<typeof parseExec>).argv }),
        sessionId,
        cwd: parsed.cwd,
        statePolicy: parsed.isolated ? "isolated" : undefined,
        timeoutMs: parsed.timeoutMs,
      });
    }
    // 命令输出原样写到对应流；trace 仅在 APONIA_RUNTIME_TRACE=1 时输出到 stderr，
    // 供排障使用。
    if (!terminal && completion.stdout.length) process.stdout.write(completion.stdout);
    if (!terminal && completion.stderr.length) process.stderr.write(completion.stderr);
    if (process.env.APONIA_RUNTIME_TRACE === "1") console.error(`\n[Aponia TRACE] ${JSON.stringify(completion.trace)}`);
    // 退出码映射：正常退出透传；超时 124（对齐 GNU timeout）；取消 130
    //（128 + SIGINT 惯例）；其余异常形态（spawn 失败 / 崩溃等）统一 1。
    process.exitCode = completionExitCode(completion);
  } finally { await runtime.close(); }
}

// 顶层兜底：任何未被捕获的异常统一转换为 `[CODE] message` 输出（有 details
// 时附加 JSON），并以退出码 1 结束进程。
main().catch((error) => {
  const aponiaError = asAponiaError(error);
  console.error(`[${aponiaError.code}] ${aponiaError.message}`);
  if (Object.keys(aponiaError.details).length) console.error(JSON.stringify(aponiaError.details));
  process.exitCode = 1;
});
