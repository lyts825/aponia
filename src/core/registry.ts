/**
 * 原生命令注册表（Native Fast Path）。
 *
 * 职责：
 * 1. 声明哪些命令可以绕过 MSYS2 bash，直接以 Windows 原生进程执行（backend = "native"）；
 * 2. 在命令行参数层面完成 POSIX 风格虚拟路径 -> Windows 宿主路径的翻译（参数级路径翻译）；
 * 3. 为每个被翻译的参数生成 PathDecision 决策记录，供策略校验与执行追踪使用。
 *
 * 设计意图：
 * - 为什么只有 git / rg / node 三个原生命令：这三者随运行时以受管组件形式分发
 *   （位于 $RUNTIME_ROOT 之下，受运行时清单与哈希校验保护），且对 POSIX shell
 *   环境（管道、glob 展开、shell 变量等）没有硬依赖，脱离 bash 单独执行的
 *   行为与在 shell 中等价（git/rg 因此标记 shellEquivalent: true）。其余命令
 *   统一回退 MSYS2 后端，以保证完整 POSIX 兼容性。
 * - 为什么做参数级路径翻译：MSYS2 bash 在启动子进程时会自动把 POSIX 风格路径
 *   转换成 Windows 路径，而原生进程不会做这种转换。若把 /workspace/... 这类
 *   虚拟路径直接交给原生进程，路径将无法解析。因此在 argv 层把以 "/" 开头的
 *   token 翻译为宿主路径，翻译过程同时接受策略门（PolicyGate）校验。
 * - 为什么 release 模式找不到可执行文件即判 miss（fail-closed，不回退 PATH 查找）：
 *   release 运行时的组件都是经过供应链校验的（来源锁定 / 哈希），而 PATH 上的
 *   同名可执行文件来源不可控。宁可让命令回退 MSYS2，也不执行未经校验的二进制；
 *   development 模式允许回退 PATH，便于本机开发调试。
 */
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { PosixLoomError } from "./errors.js";
import { findOnPath } from "./executable.js";
import { MountTable, translatePathToken } from "./path.js";
import { PolicyGate } from "./policy.js";
import type { HostPath, NativeCommandDescriptor, PathDecision, PathIntent, RuntimeSnapshot } from "./types.js";

/** 适配器统一返回结构：翻译改写后的 argv，以及逐参数记录的路径翻译决策（PathDecision）。 */
export interface AdapterResult {
  argv: string[];
  decisions: PathDecision[];
}

/** A pluggable argv adapter used by one or more native command descriptors. */
export interface NativeCommandAdapter {
  id: string;
  adapt(argv: string[], table: MountTable, gate: PolicyGate): AdapterResult;
}

/**
 * 把描述符的 executable 引用解析为实际存在的宿主可执行文件路径。
 *
 * 解析规则：
 * - node 优先使用运行时自带的 node 可执行文件（runtimeRoot/node）；release 模式下
 *   缺失即返回 undefined（fail-closed），development 模式回退到当前宿主进程自身
 *   （process.execPath，即运行 PosixLoom 的那个 node）；
 * - 其他命令把 "$RUNTIME_ROOT/" 前缀展开为 snapshot.runtimeRoot 下的实际路径；
 * - release 模式下任何未命中都返回 undefined（绝不回退 PATH 查找，避免执行未经
 *   供应链校验的外部二进制）；development 模式允许回退到 PATH。
 *
 * 返回 undefined 表示该原生命令当前不可用，调用方（NativeRegistry.resolve）据此
 * 判定 miss，让命令回退 MSYS2 后端。
 */
function resolveExecutable(descriptor: NativeCommandDescriptor, snapshot: RuntimeSnapshot): HostPath | undefined {
  if (descriptor.name === "node") {
    const packaged = join(snapshot.runtimeRoot, "node", process.platform === "win32" ? "node.exe" : "node");
    if (existsSync(packaged)) return packaged;
    if (snapshot.manifest.mode === "release") return undefined;
    return process.execPath;
  }
  if (descriptor.executable.startsWith("$RUNTIME_ROOT/")) {
    const candidate = join(snapshot.runtimeRoot, descriptor.executable.slice("$RUNTIME_ROOT/".length));
    if (existsSync(candidate)) return candidate;
  }
  // Trusted embedding plugins may point at an explicit host executable. Release
  // policy still rejects paths outside RuntimeRoot in PolicyGate.assertExecutable.
  if (isAbsolute(descriptor.executable) && existsSync(descriptor.executable)) return descriptor.executable;
  if (snapshot.manifest.mode === "release") return undefined;
  return findOnPath(descriptor.name);
}

/** Reuse the policy gate's physical result instead of checking the same path twice.
 * No filesystem results survive this translation: links and roots are rechecked
 * on every call, including repeated arguments and subsequent commands. */
function translateNativePathToken(
  token: string, table: MountTable, kind: PathDecision["kind"], intent: PathIntent,
  argumentIndex: number, gate: PolicyGate,
): { token: string; decision: PathDecision } {
  let physical: PathDecision["physicalCheck"] = "not-applicable";
  const translated = translatePathToken(token, table, kind, intent, argumentIndex, undefined, (hostPath, pathIntent) => {
    physical = gate.assertPath(hostPath, pathIntent);
  });
  translated.decision.physicalCheck = physical;
  return translated;
}

const RG_VALUE_OPTIONS = new Set([
  "-A", "--after-context", "-B", "--before-context", "-C", "--context", "-E", "--encoding", "-M", "--max-columns", "-m", "--max-count",
  "-d", "--max-depth", "--max-filesize", "--path-separator", "--pre", "--pre-glob", "--regex-size-limit", "--sort", "--sortr", "--type-add", "--type-clear",
  "-g", "--glob", "--iglob", "-j", "--threads", "-r", "--replace", "-t", "--type", "-T", "--type-not",
  "--color", "--colors", "--context-separator", "--dfa-size-limit", "--engine", "--field-context-separator", "--field-match-separator",
  "--generate", "--hostname-bin", "--hyperlink-format",
]);
const RG_PATH_OPTIONS = new Set(["--file", "--ignore-file"]);

/**
 * ripgrep 适配器：区分 pattern 位置参数与路径位置参数，只翻译以 "/" 开头的路径 token。
 *
 * 解析规则：
 * - valueOptions：会"吞掉"下一个 token 作为值的选项集合（上下文行数 -A/-B/-C、
 *   glob -g、线程数 -j、--encoding 等），这些值不可能是路径，原样跳过；
 * - pathValueOptions（-f/--file/--ignore-file）：值是路径，需要翻译；
 *   其中 -f/--file 同时意味着 pattern 已由该文件提供（rg 从文件读取 pattern）；
 * - pattern 判定：--files（pathOnlyMode）模式下只有路径、没有 pattern；
 *   -e/--regexp（含 -epat、--regexp=pat 组合形式）显式给出 pattern；
 *   否则第一个非选项位置参数视为 pattern，其后所有位置参数才按路径翻译；
 * - "--" 只结束选项解析；之后的第一个位置参数仍可能是 pattern。
 * - 收集全部选项后才区分 pattern/path，允许 -e/-f/--files 出现在路径之后。
 *
 * 返回的 decisions 记录每个被翻译参数的位置、类型、意图与校验结果，
 * 会进入执行计划（ResolutionTemplate / NativeExecutionPlan 的 pathDecisions）供审计。
 */
function rgAdapter(argv: string[], table: MountTable, gate: PolicyGate): AdapterResult {
  const output = [...argv];
  const decisions: PathDecision[] = [];
  let explicitPattern = false;
  let pathOnlyMode = false;
  let afterSeparator = false;
  const positionals: number[] = [];
  // 通用翻译闭包：把 output[index] 处的 token 翻译为宿主路径并记录决策。
  const translate = (index: number, offset = 0): void => {
    const token = output[index]?.slice(offset);
    // Every slash-prefixed token in a path position is a virtual path.  Do not
    // pre-filter by the mount table here: translatePathToken must see
    // unmounted drive paths and UNC paths so that the policy gate can reject
    // them instead of passing the original token to ripgrep unchanged.
    if (!token?.startsWith("/")) return;
    const translated = translateNativePathToken(token, table, "path-scalar", "read", index, gate);
    output[index] = output[index].slice(0, offset) + translated.token;
    decisions.push(translated.decision);
  };
  // Consume values in context: a glob or replacement equal to "--files" is data.
  for (let index = 1; index < output.length; index += 1) {
    const token = output[index];
    if (afterSeparator || token === "-" || !token.startsWith("-")) { positionals.push(index); continue; }
    if (token === "--") { afterSeparator = true; continue; }
    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      const option = equals < 0 ? token : token.slice(0, equals);
      if (option === "--files") pathOnlyMode = true;
      else if (option === "--regexp") {
        explicitPattern = true;
        if (equals < 0) index += 1;
      } else if (RG_PATH_OPTIONS.has(option)) {
        explicitPattern ||= option === "--file";
        if (equals < 0) translate(++index);
        else translate(index, equals + 1);
      } else if (equals < 0 && RG_VALUE_OPTIONS.has(option)) {
        index += 1;
      }
      continue;
    }
    // In a cluster (-niePATTERN, -nf FILE), the first value-taking flag owns
    // the remaining suffix, or consumes the next argv entry when it is empty.
    for (let offset = 1; offset < token.length; offset += 1) {
      const flag = token[offset];
      if (flag !== "e" && flag !== "f" && !RG_VALUE_OPTIONS.has(`-${flag}`)) continue;
      explicitPattern ||= flag === "e" || flag === "f";
      if (offset + 1 < token.length) {
        if (flag === "f") translate(index, offset + 1);
      } else {
        index += 1;
        if (flag === "f") translate(index);
      }
      break;
    }
  }
  for (let index = explicitPattern || pathOnlyMode ? 0 : 1; index < positionals.length; index += 1) translate(positionals[index]);
  decisions.sort((a, b) => a.argumentIndex - b.argumentIndex);
  return { argv: output, decisions };
}

/**
 * node 适配器：翻译预加载模块路径与真正的脚本入口。
 * 脚本入口不一定是 argv[1]（例如 `node --inspect /workspace/app.js`），因此需要
 * 跳过 Node 选项及其值，直到找到第一个位置参数；入口之后的 token 都是脚本参数，
 * 即使以 `/` 开头也必须原样保留。`-e` / `-p` 直接提供代码，不再寻找脚本入口。
 */
function nodeAdapter(argv: string[], table: MountTable, gate: PolicyGate): AdapterResult {
  const output = [...argv];
  const decisions: PathDecision[] = [];
  const readPathOptions = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "--env-file-if-exists"]);
  const inlineCodeOptions = new Set(["-e", "--eval", "-p", "--print", "--run"]);
  // Scalar option values are not entrypoints. Path-valued options retain their
  // existing path handling; optional --inspect values require an equals sign.
  const valueOptions = new Set([
    "-C", "--conditions", "--cpu-prof-interval", "--disable-proto", "--disable-warning", "--dns-result-order", "--experimental-default-type",
    "--heap-prof-interval", "--heapsnapshot-near-heap-limit", "--heapsnapshot-signal", "--input-type",
    "--debug-port", "--inspect-port", "--inspect-publish-uid", "--max-http-header-size",
    "--max-old-space-size", "--max-old-space-size-percentage", "--max-semi-space-size", "--network-family-autoselection-attempt-timeout",
    "--policy-integrity", "--report-signal", "--secure-heap", "--secure-heap-min", "--stack-size", "--test-concurrency", "--test-coverage-branches",
    "--test-coverage-functions", "--test-coverage-lines", "--experimental-test-isolation", "--test-isolation",
    "--test-name-pattern", "--test-shard", "--test-skip-pattern", "--test-timeout", "--title", "--tls-cipher-list", "--trace-event-categories",
    "--trace-require-module", "--unhandled-rejections", "--use-largepages", "--v8-pool-size", "--watch-kill-signal",
  ]);
  let afterSeparator = false;
  let inlineSeen = false;
  let entrypointSeen = false;

  const translate = (index: number, intent: PathIntent): void => {
    const token = output[index];
    if (!token?.startsWith("/")) return;
    const translated = translateNativePathToken(token, table, "path-scalar", intent, index, gate);
    output[index] = translated.token;
    decisions.push(translated.decision);
  };

  for (let index = 1; index < output.length; index += 1) {
    const token = output[index];
    if (entrypointSeen) continue;
    if (!afterSeparator && token === "--") { afterSeparator = true; continue; }
    if (!afterSeparator && index === 1 && token === "inspect") continue;

    // 预加载模块和环境文件都是读取路径，消费选项后继续查找脚本入口。
    if (!afterSeparator && readPathOptions.has(token)) {
      translate(index + 1, "read");
      index += 1;
      continue;
    }
    const moduleEquals = !afterSeparator ? token.match(/^(--require|--import|--loader|--experimental-loader|--env-file|--env-file-if-exists)=(.*)$/) : undefined;
    if (moduleEquals?.[2]?.startsWith("/")) {
      const translated = translateNativePathToken(moduleEquals[2], table, "path-scalar", "read", index, gate);
      output[index] = `${moduleEquals[1]}=${translated.token}`;
      decisions.push(translated.decision);
      continue;
    }
    if (!afterSeparator && token.startsWith("-r") && token !== "-r") {
      const modulePath = token.slice(2);
      if (modulePath.startsWith("/")) {
        const translated = translateNativePathToken(modulePath, table, "path-scalar", "read", index, gate);
        output[index] = `-r${translated.token}`;
        decisions.push(translated.decision);
      }
      continue;
    }

    // eval/print/run 的下一个 token 是代码或 npm script 名称；组合形式同样终止入口搜索。
    if (!afterSeparator && inlineCodeOptions.has(token)) {
      inlineSeen = true;
      index += 1;
      continue;
    }
    if (!afterSeparator && (/^-(?:e|p).+/.test(token) || /^--(?:eval|print|run)=/.test(token))) {
      inlineSeen = true;
      continue;
    }
    if (!afterSeparator && valueOptions.has(token)) { index += 1; continue; }
    if (!afterSeparator && token === "-") { entrypointSeen = true; continue; }
    // Options are still valid after -e/-p. Skip an ordinary option before
    // treating a later positional token as the first script argument.
    if (!afterSeparator && token.startsWith("-")) continue;
    if (inlineSeen) { entrypointSeen = true; continue; }

    // 第一个非选项 token 是脚本入口（相对入口无需翻译，但仍会结束入口搜索）。
    translate(index, "execute");
    entrypointSeen = true;
  }
  return { argv: output, decisions };
}

/**
 * 定位 git 子命令在 argv 中的位置（如 "git -C /x status" 中的 "status"）。
 * 需要跳过子命令之前的全局选项：先跳过消耗独立值的全局选项（-C/-c/--git-dir 等，
 * 连同其值一起），再跳过组合 / 等号形式（-Cdir、--git-dir=x），最后跳过其他
 * 短横线开头的 token。找不到子命令时返回 -1。
 */
function gitSubcommandIndex(argv: string[]): number {
  const valueOptions = new Set(["-C", "-c", "--config-env", "--exec-path", "--git-dir", "--namespace", "--super-prefix", "--work-tree"]);
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (valueOptions.has(token)) { index += 1; continue; }
    if (/^(?:-C|-c).+/.test(token) || /^--(?:config-env|exec-path|git-dir|namespace|super-prefix|work-tree)=/.test(token)) continue;
    if (token.startsWith("-")) continue;
    return index;
  }
  return -1;
}

/**
 * 定位 "git init" 的目标目录位置参数。
 * 跳过 init 自身消耗值的选项（--template/--separate-git-dir/-b 等）与 "--" 分隔符，
 * 取最后一个非选项位置参数作为目标目录；未显式给出目录时返回 -1
 * （表示在当前目录初始化，无需翻译）。
 */
function gitInitDestinationIndex(argv: string[], subcommandIndex: number): number {
  const valueOptions = new Set(["--template", "--separate-git-dir", "--object-format", "--ref-format", "-b", "--initial-branch"]);
  let afterSeparator = false;
  let destination = -1;
  for (let index = subcommandIndex + 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (!afterSeparator && token === "--") { afterSeparator = true; continue; }
    if (!afterSeparator && valueOptions.has(token)) { index += 1; continue; }
    if (!afterSeparator && token.startsWith("-")) continue;
    destination = index;
  }
  return destination;
}

/**
 * git 适配器：翻译 git 命令行中的路径参数。
 *
 * 识别的参数形态（同一选项同时支持独立参数、组合形式、等号形式三种写法）：
 * - -C / --git-dir / --work-tree / --separate-git-dir / --template 的值：
 *   一般按 read 意图翻译；--separate-git-dir 在 init 子命令下按 create 意图，
 *   因为该目录将被新建为从属仓库；
 * - "git init <dir>" 的目标目录位置参数：按 create 意图翻译（目录将被创建）；
 * - "--" 之后的 token 视为 pathspec（kind 为 "pathspec"、read 意图），
 *   但跳过 ":(!...)" 等 magic pathspec -- 它们属于 pathspec 语法而非路径字面量。
 *
 * 返回的 decisions 与 rgAdapter 相同，逐参数记录翻译决策供审计。
 */
function gitAdapter(argv: string[], table: MountTable, gate: PolicyGate): AdapterResult {
  const output = [...argv];
  const decisions: PathDecision[] = [];
  const subcommandIndex = gitSubcommandIndex(argv);
  const subcommand = argv[subcommandIndex];
  const initDestination = subcommand === "init" ? gitInitDestinationIndex(argv, subcommandIndex) : -1;
  const pathArgumentCommands = new Set(["add", "archive", "checkout", "clean", "clone", "diff", "grep", "log", "ls-files", "mv", "read-tree", "reset", "restore", "rm", "show", "status"]);
  // These commands mutate the work tree or index.  Their path arguments must
  // use the write policy roots; treating them as reads would allow a guarded
  // command to target the read-only runtime mount.
  const writePathCommands = new Set(["checkout", "clean", "mv", "read-tree", "reset", "restore", "rm"]);
  // Clone's first positional argument is the source repository; subsequent
  // positional arguments name newly-created destinations.  The options below
  // consume a value and therefore must not be counted as clone positionals.
  const cloneValueOptions = new Set([
    "--branch", "-b", "--config", "--depth", "--filter", "--jobs", "-j",
    "--origin", "-o", "--reference", "--reference-if-able", "--separate-git-dir",
    "--shallow-since", "--shallow-exclude", "--revision", "--template", "--upload-pack", "-u",
  ]);
  const clonePathValueOptions = new Set(["--reference", "--reference-if-able"]);
  let clonePositionalCount = 0;
  let grepPatternSeen = false;
  const worktreeAction = subcommand === "worktree" ? argv[subcommandIndex + 1] : undefined;
  const worktreeValueOptions = new Set(["-b", "-B", "--reason"]);
  let worktreePositionalCount = 0;
  let afterDoubleDash = false;
  // 逐 token 解析：先处理五种路径选项（独立参数 / -Cdir 组合 / --opt=val 等号），再处理 init 目标与 pathspec。
  for (let index = 1; index < output.length; index += 1) {
    const token = output[index];
    // Only the first separator changes option parsing; later "--" tokens are data.
    if (!afterDoubleDash && token === "--") { afterDoubleDash = true; continue; }
    // Global scalar values must not be counted as clone/worktree operands or
    // mistaken for path options when the value itself starts with a dash.
    if (index < subcommandIndex && (token === "-c" || token === "--config-env" || token === "--namespace" || token === "--super-prefix")) {
      index += 1;
      continue;
    }
    if (!afterDoubleDash && (token === "-C" || token === "--git-dir" || token === "--work-tree" || token === "--separate-git-dir" || token === "--template")) {
      const next = output[index + 1];
      if (next?.startsWith("/")) {
        const intent: PathIntent = (subcommand === "init" || subcommand === "clone") && token === "--separate-git-dir" ? "create" : "read";
        const translated = translateNativePathToken(next, table, "path-scalar", intent, index + 1, gate);
        output[index + 1] = translated.token;
        decisions.push(translated.decision);
      }
      index += 1;
      continue;
    }
    const combinedC = !afterDoubleDash ? token.match(/^-C(.+)$/) : undefined;
    if (combinedC?.[1]?.startsWith("/")) {
      const translated = translateNativePathToken(combinedC[1], table, "path-scalar", "read", index, gate);
      output[index] = `-C${translated.token}`;
      decisions.push(translated.decision);
      continue;
    }
    const equals = !afterDoubleDash ? token.match(/^(--git-dir|--work-tree|--separate-git-dir|--template)=(.*)$/) : undefined;
    if (equals?.[2]?.startsWith("/")) {
      const intent: PathIntent = (subcommand === "init" || subcommand === "clone") && equals[1] === "--separate-git-dir" ? "create" : "read";
      const translated = translateNativePathToken(equals[2], table, "path-scalar", intent, index, gate);
      output[index] = `${equals[1]}=${translated.token}`;
      decisions.push(translated.decision);
      continue;
    }
    if (index === initDestination && token.startsWith("/")) {
      const translated = translateNativePathToken(token, table, "path-scalar", "create", index, gate);
      output[index] = translated.token;
      decisions.push(translated.decision);
      continue;
    }
    // The subcommand token itself is not a positional argument.  This is
    // particularly important for clone's source/destination count and for
    // grep's first positional pattern.
    if (index <= subcommandIndex) continue;
    if (subcommand === "worktree") {
      if (index === subcommandIndex + 1) continue;
      if (!afterDoubleDash && worktreeValueOptions.has(token)) { index += 1; continue; }
      if (!afterDoubleDash && token.startsWith("-")) continue;
      const pathIntent: PathIntent | undefined = worktreeAction === "add"
        ? (worktreePositionalCount++ === 0 ? "create" : undefined)
        : worktreeAction === "move"
          ? (++worktreePositionalCount <= 2 ? "write" : undefined)
          : ["remove", "lock", "unlock"].includes(worktreeAction ?? "")
            ? (worktreePositionalCount++ === 0 ? "write" : undefined)
            : undefined;
      if (pathIntent && token.startsWith("/")) {
        const translated = translateNativePathToken(token, table, "path-scalar", pathIntent, index, gate);
        output[index] = translated.token;
        decisions.push(translated.decision);
      }
      continue;
    }
    // git grep's first positional argument is a pattern, even when it starts
    // with '/'.  Explicit -e/--regexp forms consume the following pattern.
    // Without this distinction a valid expression such as `git grep /foo`
    // is incorrectly sent through virtual-path translation.
    if (!afterDoubleDash && subcommand === "grep") {
      if (token === "-e" || token === "--regexp") { index += 1; grepPatternSeen = true; continue; }
      if ((token.startsWith("-e") && token !== "-e") || token.startsWith("--regexp=")) { grepPatternSeen = true; continue; }
      if (token.startsWith("-")) continue;
      if (!grepPatternSeen) { grepPatternSeen = true; continue; }
    }
    // Clone has two distinct path intents: the source is read, while the
    // destination (and any explicit separate git dir) is created.  Count
    // relative positionals too so a non-path source does not shift the intent
    // assigned to a slash-prefixed destination.
    if (subcommand === "clone") {
      if (!afterDoubleDash && clonePathValueOptions.has(token)) {
        const next = output[index + 1];
        if (next?.startsWith("/")) {
          const translated = translateNativePathToken(next, table, "path-scalar", "read", index + 1, gate);
          output[index + 1] = translated.token;
          decisions.push(translated.decision);
        }
        index += 1;
        continue;
      }
      const clonePathEquals = !afterDoubleDash ? token.match(/^(--reference|--reference-if-able)=(.*)$/) : undefined;
      if (clonePathEquals?.[2]?.startsWith("/")) {
        const translated = translateNativePathToken(clonePathEquals[2], table, "path-scalar", "read", index, gate);
        output[index] = `${clonePathEquals[1]}=${translated.token}`;
        decisions.push(translated.decision);
        continue;
      }
      if (!afterDoubleDash && cloneValueOptions.has(token)) { index += 1; continue; }
      if (!afterDoubleDash && token.startsWith("-")) continue;
      const intent: PathIntent = clonePositionalCount++ === 0 ? "read" : "create";
      if (token.startsWith("/")) {
        const translated = translateNativePathToken(token, table, "pathspec", intent, index, gate);
        output[index] = translated.token;
        decisions.push(translated.decision);
      }
      continue;
    }
    // Clone/worktree still have source/destination roles after "--". Only the
    // remaining subcommands use the generic pathspec rule here.
    if (afterDoubleDash && token.startsWith(":(")) continue;
    if (afterDoubleDash && token.startsWith("/")) {
      const intent: PathIntent = writePathCommands.has(subcommand) ? "write" : "read";
      const translated = translateNativePathToken(token, table, "pathspec", intent, index, gate);
      output[index] = translated.token;
      decisions.push(translated.decision);
      continue;
    }
    // These subcommands accept ordinary positional filesystem paths before `--`.
    // Translate every slash-prefixed token here, including UNC paths, so native
    // Git receives host paths and the policy gate sees every filesystem access.
    if (!afterDoubleDash && pathArgumentCommands.has(subcommand) && token.startsWith("/")) {
      const intent: PathIntent = writePathCommands.has(subcommand) ? "write" : "read";
      const translated = translateNativePathToken(token, table, "pathspec", intent, index, gate);
      output[index] = translated.token;
      decisions.push(translated.decision);
    }
  }
  return { argv: output, decisions };
}

/**
 * 默认原生命令注册表：git（MinGit）、rg（ripgrep）、node。
 * - executable 以 "$RUNTIME_ROOT/" 为前缀，由 resolveExecutable 展开为运行时根目录下的实际路径；
 * - adapterId 的前缀（git / rg / 其他）决定 NativeRegistry.resolve 选用哪个适配器；
 * - shellEquivalent 表示该命令脱离 bash 直接执行与在 shell 中执行行为是否等价：
 *   git/rg 为 true（可直接走原生快路径）；node 为 false（脚本可能依赖 POSIX 环境，
 *   例如再派生 POSIX 子进程，故不承诺等价）。
 */
export const DEFAULT_REGISTRY: NativeCommandDescriptor[] = [
  { name: "git", executable: "$RUNTIME_ROOT/native/mingit/cmd/git.exe", adapterId: "git-v1", shellEquivalent: true },
  { name: "rg", executable: "$RUNTIME_ROOT/native/rg/rg.exe", adapterId: "rg-v1", shellEquivalent: true },
  { name: "node", executable: "$RUNTIME_ROOT/node/node.exe", adapterId: "node-v1", shellEquivalent: false },
];

/** Built-in adapters are contributions just like third-party native tool adapters. */
export const DEFAULT_NATIVE_ADAPTERS: NativeCommandAdapter[] = [
  { id: "git-v1", adapt: gitAdapter },
  { id: "rg-v1", adapt: rgAdapter },
  { id: "node-v1", adapt: nodeAdapter },
];

const NATIVE_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const NATIVE_ADAPTER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * 原生命令注册表。
 *
 * 职责：
 * - resolve()：判断某个简单命令能否走原生后端（Native Fast Path），命中时给出
 *   宿主可执行文件路径与完成参数级路径翻译后的 argv；未命中（miss）由调用方回退 MSYS2；
 * - hash()：生成注册表指纹，纳入 RuntimeSnapshot（snapshotId 的合成材料之一）；
 * - validate()：运行时加载阶段的注册表自检，拦截不合法配置。
 */
export class NativeRegistry {
  private readonly descriptors: readonly NativeCommandDescriptor[];
  private readonly adapters: readonly NativeCommandAdapter[];

  /** @param descriptors 注册表条目，默认使用 DEFAULT_REGISTRY；允许注入便于测试。 */
  constructor(
    descriptors: readonly NativeCommandDescriptor[] = DEFAULT_REGISTRY,
    adapters: readonly NativeCommandAdapter[] = DEFAULT_NATIVE_ADAPTERS,
  ) {
    this.descriptors = Object.freeze(descriptors.map((descriptor) => Object.freeze({ ...descriptor })));
    this.adapters = Object.freeze(adapters.map((adapter) => Object.freeze({ id: adapter.id, adapt: adapter.adapt })));
  }

  /** 返回注册表条目的防御性副本，供 runtime info 等只读诊断接口使用。 */
  list(): NativeCommandDescriptor[] {
    return this.descriptors.map((descriptor) => ({ ...descriptor }));
  }

  /** Return adapter ids without exposing executable adapter functions. */
  listAdapters(): string[] {
    return this.adapters.map((adapter) => adapter.id);
  }

  /**
   * 计算注册表内容的 base64url 指纹。
   * 该值作为 registryHash 写入 RuntimeSnapshot，并参与 snapshotId 的合成：
   * 注册表内容一旦变化，快照身份随之变化，避免执行计划 / 会话错误复用
   * 基于旧注册表的解析结果。
   */
  hash(): string {
    return Buffer.from(JSON.stringify({ descriptors: this.descriptors, adapters: this.adapters.map((adapter) => adapter.id) })).toString("base64url");
  }

  /**
   * 解析一个简单命令是否可走原生后端（Native Fast Path）。
   *
   * @param command 命令名（argv[0]）
   * @param argv 完整命令行参数（含命令名本身）
   * @param snapshot 当前运行时快照（提供 runtimeRoot 与 manifest.mode 等）
   * @param table 挂载表，适配器用它做虚拟路径 -> 宿主路径的翻译
   * @param gate 策略门，用于可执行文件与路径的策略校验
   * @returns 命中时返回 { descriptor, executable, adapter }：
   *          - descriptor：命中的注册表条目；
   *          - executable：实际可执行文件的宿主路径；
   *          - adapter：适配器翻译结果（改写后的 argv 与 pathDecisions）。
   *          命令不在注册表、或可执行文件不可用（release 模式 fail-closed 不回退
   *          PATH）时返回 undefined，即 miss，调用方回退 MSYS2 后端。
   * @throws 策略校验失败时抛 PosixLoomError（POLICY_PATH_DENIED /
   *         POLICY_EXECUTABLE_DENIED / POLICY_EXECUTABLE_MISSING 等）。
   *         注意：抛错表示"策略拒绝"，与返回 undefined 的"miss"语义不同。
   */
  resolve(command: string, argv: string[], snapshot: RuntimeSnapshot, table: MountTable, gate: PolicyGate): {
    descriptor: NativeCommandDescriptor;
    executable: HostPath;
    adapter: AdapterResult;
  } | undefined {
    // 1) 查表：命令不在注册表 -> miss。
    const descriptor = this.descriptors.find((entry) => entry.name === command);
    if (!descriptor) return undefined;
    // 2) 定位可执行文件：找不到（release 模式 fail-closed，不回退 PATH）同样视为 miss。
    const executable = resolveExecutable(descriptor, snapshot);
    if (!executable) return undefined;
    // 3) 按 adapterId 前缀选择适配器，完成参数级路径翻译（只改写 argv，不执行命令）。
    const adapterPlugin = this.adapters.find((candidate) => candidate.id === descriptor.adapterId);
    if (!adapterPlugin) {
      throw new PosixLoomError("REGISTRY_ADAPTER_MISSING", `Native command ${descriptor.name} references an unavailable adapter: ${descriptor.adapterId}`, {
        command: descriptor.name,
        adapterId: descriptor.adapterId,
      });
    }
    const adapter = adapterPlugin.adapt([...argv], table, gate);
    if (!adapter || !Array.isArray(adapter.argv) || adapter.argv.some((argument) => typeof argument !== "string") || !Array.isArray(adapter.decisions)) {
      throw new PosixLoomError("REGISTRY_ADAPTER_INVALID", `Native adapter returned an invalid result: ${adapterPlugin.id}`, { adapterId: adapterPlugin.id, command });
    }
    // 4) 策略断言：守卫模式下校验可执行文件必须位于 runtimeRoot 内（release）且确实存在；失败抛错而非回退。
    gate.assertExecutable(executable);
    return {
      descriptor,
      executable,
      adapter: {
        argv: [...adapter.argv],
        decisions: adapter.decisions.map((decision) => ({ ...decision })),
      },
    };
  }

  /**
   * 注册表自检（运行时加载阶段调用）。
   * 规则一：每条目必须具备 name / executable / adapterId 三个必填字段；
   * 规则二：executable 不得包含 "runtime/current/" -- 该目录指向运行时切换用的
   * "当前"目标，其内容未经过清单与哈希校验，注册表引用它会绕过供应链验证。
   *
   * @throws PosixLoomError 错误码固定为 REGISTRY_INVALID。
   */
  validate(): void {
    const commandNames = new Set<string>();
    const adapterIds = new Set<string>();
    for (const adapter of this.adapters) {
      if (typeof adapter.id !== "string" || !NATIVE_ADAPTER_ID.test(adapter.id) || typeof adapter.adapt !== "function" || adapterIds.has(adapter.id)) {
        throw new PosixLoomError("REGISTRY_INVALID", `Invalid or duplicate Native adapter: ${adapter.id}`);
      }
      adapterIds.add(adapter.id);
    }
    for (const descriptor of this.descriptors) {
      // 字段完整性检查。
      if (typeof descriptor.name !== "string" || !NATIVE_COMMAND_NAME.test(descriptor.name) || typeof descriptor.executable !== "string" || !descriptor.executable || typeof descriptor.adapterId !== "string" || !NATIVE_ADAPTER_ID.test(descriptor.adapterId) || typeof descriptor.shellEquivalent !== "boolean") {
        throw new PosixLoomError("REGISTRY_INVALID", `Invalid Native registry entry: ${JSON.stringify(descriptor)}`);
      }
      if (commandNames.has(descriptor.name)) {
        throw new PosixLoomError("REGISTRY_INVALID", `Duplicate Native registry command: ${descriptor.name}`);
      }
      commandNames.add(descriptor.name);
      if (!adapterIds.has(descriptor.adapterId)) {
        throw new PosixLoomError("REGISTRY_INVALID", `Native registry entry references an unavailable adapter: ${descriptor.name}/${descriptor.adapterId}`);
      }
      if (descriptor.executable.includes("\0") || (descriptor.executable.includes("$RUNTIME_ROOT") && !descriptor.executable.startsWith("$RUNTIME_ROOT/"))) {
        throw new PosixLoomError("REGISTRY_INVALID", `Native registry entry has an invalid executable reference: ${descriptor.name}`);
      }
      if (descriptor.executable.startsWith("$RUNTIME_ROOT/")) {
        const relative = descriptor.executable.slice("$RUNTIME_ROOT/".length);
        if (!relative || relative.split(/[\\/]+/).some((segment) => segment === "..")) {
          throw new PosixLoomError("REGISTRY_INVALID", `Native registry entry escapes RuntimeRoot: ${descriptor.name}`);
        }
      }
      // 禁止引用未经验证的 runtime/current/ 路径。
      if (descriptor.executable.includes("runtime/current/")) {
        throw new PosixLoomError("REGISTRY_INVALID", `Registry entry uses forbidden runtime/current path: ${descriptor.name}`);
      }
    }
  }
}
