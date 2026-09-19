/**
 * 命令分类器：把原始命令文本划分为四类之一，决定后续执行路径。
 *
 * 职责：在不执行任何代码的前提下，对输入做一次纯函数式的词法预判，
 * 判断命令能否安全地以 Native Fast Path（直接按 argv spawn）执行。
 *
 * 设计意图：
 * - fail-safe 到 shell：任何无法确认安全的输入（shell 运算符、变量/通配
 *   展开、复合语法、内建命令等）一律归类为 shell-required / explicit-shell
 *   / builtin，交给真正的 Bash 执行。宁可慢一点，也不能让 native 路径
 *   悄悄改变语义（例如把 "$x" 当字面量、把 * 当普通字符）。
 * - 只有确信是"简单命令"（纯 argv、无任何 shell 语法）才归类为 simple，
 *   这是 Native Fast Path 的唯一准入条件，也是正确性红线。
 */
import type { ClassifiedCommand, CommandKind } from "./types.js";

/** shell 内建命令：会改变会话状态（cwd / exportedEnv），必须由 shell harness 执行并产出 StateReport，native spawn 无法复现其副作用。 */
const BUILTINS = new Set(["cd", "export", "unset", "source", ".", "alias", "set", "shopt", "trap", "umask", "ulimit"]);
/** shell 复合语法关键字：首 token 命中即说明输入不是单条简单命令，只能由 shell 解析。 */
const SHELL_KEYWORDS = new Set(["for", "while", "until", "if", "then", "else", "elif", "fi", "case", "esac", "function", "select", "time", "coproc"]);

/**
 * 按近似 POSIX shell 的引号/转义规则把原始文本切分为 argv。
 * 采用保守策略：凡是本函数无法忠实表达的输入一律返回 null——引号外出现
 * 运算符字符（|&;<>）、结尾仍有未闭合的引号或悬空转义符、以及切分结果
 * 为空，都视为"不可安全切分"，交由上层改走 shell 路径。
 * 注意：$、*、?、`、[ 等字符不会在这里被拒绝（它们可能合法地出现在
 * token 中），扫描器同时记录它们是否构成 shell 语法，供 classify 使用。
 * @param raw 原始命令文本
 * @returns argv 数组；无法安全切分时返回 null
 */
export function tokenizeSimple(raw: string): string[] | null {
  const { argv } = scanSimple(raw);
  return argv?.length ? argv : null;
}

/** Tokenization and syntax detection share one quote/escape state machine. */
function scanSimple(raw: string): { argv: string[] | null; shellSyntax: boolean } {
  // Plain argv text needs neither quote state nor per-character concatenation.
  // Reject every character handled specially below before splitting on Bash
  // blanks; Unicode whitespace remains literal data, and newlines use the scanner.
  if (!/[\\'"\r\n|&;<>(){}$`*?\[\]~#]/.test(raw)) {
    return { argv: raw.match(/[^ \t]+/g) ?? [], shellSyntax: false };
  }
  const tokens: string[] = [];
  let token = "";
  // Keep ordinary runs as slices. Only quotes, escapes and argument boundaries
  // require concatenation, even when the command cannot use the plain fast path.
  let segmentStart = 0;
  let quote: "single" | "double" | undefined;
  let started = false;
  let shellSyntax = false;
  let commandSeparator = false;
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i];
    if (quote === "single") {
      if (char === "\r") shellSyntax = true;
      if (char === "'") {
        token += raw.slice(segmentStart, i);
        segmentStart = i + 1;
        quote = undefined;
      }
      started = true;
      continue;
    }
    if (quote === "double") {
      if (char === '"') {
        token += raw.slice(segmentStart, i);
        segmentStart = i + 1;
        quote = undefined;
        started = true;
        continue;
      }
      if (char === "\\") {
        const next = raw[i + 1];
        if (next === undefined) return { argv: null, shellSyntax };
        if ("$`\"\\".includes(next)) {
          token += raw.slice(segmentStart, i) + next;
          i += 1;
          segmentStart = i + 1;
        } else if (next === "\n") {
          token += raw.slice(segmentStart, i);
          i += 1;
          segmentStart = i + 1;
        }
        started = true;
        continue;
      }
      if (char === "$" || char === "`" || char === "\r") shellSyntax = true;
      started = true;
      continue;
    }
    if (char === "\\") {
      const next = raw[i + 1];
      if (next === undefined) return { argv: null, shellSyntax };
      token += raw.slice(segmentStart, i);
      segmentStart = i + 2;
      if (next === "\n") { i += 1; continue; }
      // MSYS Bash's treatment of literal CR differs from POSIX text parsing.
      // Keep the tokenizer lossless, but delegate execution of CR to the shell.
      if (next === "\r") shellSyntax = true;
      if (commandSeparator) shellSyntax = true;
      token += next;
      i += 1;
      started = true;
      continue;
    }
    if (commandSeparator && char !== " " && char !== "\t" && char !== "\n") shellSyntax = true;
    // 引号开合切换词法状态；引号字符本身不进入 token，但标记 token 已开始
    if (char === "'" || char === '"') {
      token += raw.slice(segmentStart, i);
      segmentStart = i + 1;
      quote = char === "'" ? "single" : "double";
      started = true;
      continue;
    }
    // Bash blanks are space/tab, not JavaScript's Unicode whitespace class.
    // Leading/trailing blank lines are harmless; a token after an unquoted
    // newline starts another command and must go through the shell.
    if (char === " " || char === "\t" || char === "\n") {
      if (started) { tokens.push(token + raw.slice(segmentStart, i)); token = ""; started = false; }
      segmentStart = i + 1;
      if (char === "\n" && tokens.length) commandSeparator = true;
      continue;
    }
    // 引号外的运算符字符：存在管道/重定向等语法，本函数无法表达，放弃切分
    if ("|&;<>(){}".includes(char)) return { argv: null, shellSyntax: true };
    if ("\r$`*?[]~#".includes(char)) shellSyntax = true;
    started = true;
  }
  // 结尾残留未闭合的引号或转义：输入不完整，拒绝切分
  if (quote) return { argv: null, shellSyntax };
  if (started) tokens.push(token + raw.slice(segmentStart));
  return { argv: tokens, shellSyntax };
}

/**
 * 命令分类入口：对原始文本执行一棵自上而下的决策树，首个命中的分支即定类。
 * 各分支（自上而下，越靠前优先级越高，命中即返回）：
 *  1. 空命令 -> simple + 空 argv，上游按无操作处理；
 *  2. bash/sh 显式携带 -c/-lc -> explicit-shell：用户明确要求用 shell 执行，
 *     命令体整体交给 shell，不做二次拆解；
 *  3. 首 token 是 .sh 脚本或 ./xxx 形式的脚本路径 -> explicit-shell：
 *     脚本需要解释器语义（shebang、相对路径解析），不能直接 spawn；
 *  4. 含未加引号的 shell 语法（运算符/展开/通配） -> shell-required：
 *     fail-safe 兜底，native 路径无法还原这些语义；
 *  5. 首 token 是 shell 关键字（for/while/if/case...） -> shell-required：
 *     复合命令结构只能由 shell 解析；
 *  6. 首 token 是 shell 内建（cd/export/unset...） -> builtin：副作用要落在
 *     会话状态上，由 shell harness 执行并产出 StateReport；
 *  7. 其余 -> simple + argv：唯一允许进入 Native Fast Path 的类别。
 * @param raw 原始命令文本
 * @returns 分类结果；reason 描述判定依据（同时进入 trace，便于审计）
 */
export function classify(raw: string): ClassifiedCommand {
  // Trimming would discard literal Unicode whitespace and escaped trailing blanks.
  const { argv, shellSyntax } = scanSimple(raw);
  // 空命令：直接按简单命令处理（空 argv）
  if (argv?.length === 0) return { kind: "simple", argv: [], reason: "empty command" };
  // 显式 shell 调用（bash -c / sh -lc）：命令体整体交给 shell，不再拆解
  if (argv && (argv[0] === "bash" || argv[0] === "sh") && (argv[1] === "-c" || argv[1] === "-lc")) {
    return { kind: "explicit-shell", argv, reason: "explicit shell invocation" };
  }
  // 脚本路径调用：.sh 后缀或 ./相对路径形式，需要 shell 解释器执行
  if (argv && (argv[0].endsWith(".sh") || argv[0].includes("/") && argv[0].startsWith("./"))) {
    return { kind: "explicit-shell", argv, reason: "script path invocation" };
  }
  // shell 运算符/展开/通配：必须由真实 shell 解释（fail-safe 分支）
  if (shellSyntax) return { kind: "shell-required", argv: null, reason: "shell operator, expansion or glob detected" };
  // 无法忠实切分的引号/转义形态也必须 fail-safe 到真实 shell。
  if (!argv) return { kind: "shell-required", argv: null, reason: "command text cannot be tokenized safely" };
  // shell 关键字开头：复合命令，结构只能由 shell 解析
  if (argv && SHELL_KEYWORDS.has(argv[0])) return { kind: "shell-required", argv, reason: "shell keyword" };
  // shell 内建命令：会修改会话状态（cwd/env），须由 shell harness 执行
  if (argv && BUILTINS.has(argv[0])) return { kind: "builtin", argv, reason: `shell builtin: ${argv[0]}` };
  // 纯 argv 简单命令：Native Fast Path 的唯一候选
  return { kind: "simple", argv, reason: "simple argv command" };
}

/**
 * 判断某个命令类别是否必须经由 shell（Bash/MSYS2 后端）执行。
 * 只有 simple 类别可以走 native 直接 spawn；builtin、shell-required、
 * explicit-shell 三类都需要 shell 语义兜底。本函数是 Native Fast Path
 * 的准入判据，判断口径刻意从宽（kind !== "simple"）以保持 fail-safe。
 * @param kind 命令类别
 * @returns true 表示该类别需要 shell 后端执行
 */
export function isCommandKindShell(kind: CommandKind): boolean {
  return kind !== "simple";
}
