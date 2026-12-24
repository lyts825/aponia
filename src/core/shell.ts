/** Shell bootstrap. State collection is an auditable, checksummed Bash asset. */
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ShellExecutionPlan } from "./types.js";
export { parseStateReport, type ParsedStateReport } from "./state-report.js";

/** Quote one value as an injection-safe POSIX single-quoted literal. */
export function quotePosix(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Convert a Windows path to the forward-slash form understood by MSYS tools. */
export function toMixedPath(path: string): string {
  if (path.startsWith("\\\\")) return `//${path.slice(2).replaceAll("\\", "/")}`;
  return path.replaceAll("\\", "/");
}

/** Use the same physical Windows path for MSYS startup and mount registration. */
export function canonicalShellHostPath(path: string): string {
  return existsSync(path) ? realpathSync.native(path) : path;
}

const reportHelper = toMixedPath(fileURLToPath(new URL("./assets/state-report.sh", import.meta.url)));

export function buildShellScript(plan: ShellExecutionPlan): string {
  const windows = process.platform === "win32";
  const cleanupFunction = `__aponia_cleanup_${plan.commandId.replace(/[^A-Za-z0-9_]/g, "_")}`;
  const mountFunction = [
    "__aponia_mount() {",
    "  mount -f \"$1\" \"$2\" >/dev/null 2>&1 && return 0",
    "  # The immutable usertemp mount must resolve to THIS Runtime's host directory.",
    "  if [[ \"$2\" == /tmp ]]; then",
    "    local actual expected",
    "    actual=\"$(cygpath -am /tmp 2>/dev/null)\" || return 1",
    "    expected=\"$1\"",
    "    [[ \"${actual,,}\" == \"${expected,,}\" && -d /tmp ]] && return 0",
    "    printf '[Aponia] MSYS /tmp belongs to another runtime (expected: %s; actual: %s); close other shells using this installation or use a dedicated Runtime.\\n' \"$expected\" \"$actual\" >&2",
    "    return 1",
    "  fi",
    "  printf '[Aponia] Failed to mount %s\\n' \"$2\" >&2",
    "  return 1",
    "}",
  ].join("\n");
  const mounts = plan.mountBootstrap.map((mount) => {
    // MSYS resolves physical cwd to long Windows paths. A mount registered with
    // an 8.3 path (as used by hosted runners' TEMP) or a junction alias cannot
    // reverse-map that cwd, so pwd -P escapes the declared virtual namespace.
    const hostPath = canonicalShellHostPath(mount.hostPath);
    return `__aponia_mount ${quotePosix(toMixedPath(hostPath))} ${quotePosix(mount.virtualPath)} || exit 242`;
  }).join("\n");
  const exports = Object.entries(plan.envPosix)
    // Bash imports its readonly option variables before reading the script.
    // Assigning them again emits diagnostics and cannot restore the options.
    .filter(([key]) => key !== "PWD" && key !== "SHELLOPTS" && key !== "BASHOPTS")
    .map(([key, value]) => `export ${key}=${quotePosix(value)}`)
    .join("\n");
  const commandScriptPath = toMixedPath(`${plan.stateReportPath}.command`);
  const cleanupPaths = [commandScriptPath, ...(plan.terminal ? [toMixedPath(`${plan.stateReportPath}.bootstrap`)] : [])].map(quotePosix).join(" ");
  return [
    // SHELLOPTS can enable tracing before the first script line. Save flags in
    // an array (never exported by allexport) and hide bootstrap environment
    // assignments without changing the options seen by the user's commands.
    '__aponia_startup_options=("$-")',
    "builtin set +e +x +v",
    ...(windows ? [mountFunction, mounts] : []),
    // TEMP is injected for MSYS startup but, unlike TMP/TMPDIR, is user-owned.
    // Restore its absence as well as any explicit value in the planned exports.
    ...(!Object.hasOwn(plan.envPosix, "TEMP") ? ["builtin unset TEMP"] : []),
    exports,
    ...(windows ? [`cd -- ${quotePosix(plan.cwdVirtual)} || exit 243`] : []),
    // The command body is temporarily materialized so Bash can source it in the
    // current shell. Register cleanup before writing it: this covers early exits,
    // startup failures, and signal-driven termination in addition to the backend's
    // normal finally cleanup. Remove it as soon as sourcing completes below.
    `${cleanupFunction}() { builtin local __aponia_status=$?; command rm -f -- ${cleanupPaths}; return "$__aponia_status"; }`,
    `trap ${cleanupFunction} EXIT HUP INT TERM`,
    // Write the body while both trace modes are disabled. Otherwise Bash logs
    // the entire script, including secrets whose commands turn tracing off.
    `builtin printf '%s' ${quotePosix(plan.commandBody)} > ${quotePosix(commandScriptPath)} || exit 244`,
    // verbose prints source as Bash parses it, so restore it before the user
    // command is sourced. The command file is parsed incrementally after this
    // bootstrap, preserving options such as extglob and expand_aliases that the
    // command itself enables.
    'if [[ ${__aponia_startup_options[0]} == *v* ]]; then builtin set -v; fi',
    'if [[ ${__aponia_startup_options[0]} == *e* ]]; then builtin set -e; fi',
    'if [[ ${__aponia_startup_options[0]} == *x* ]]; then builtin set -x; fi',
    // Keep the command in the current shell so cwd, exports and declarations
    // remain available to StateReport. A regular sourced file makes Bash parse
    // one command at a time, while redirecting source keeps batch stdin private.
    `builtin source ${quotePosix(commandScriptPath)}${plan.terminal ? "" : " </dev/null"}`,
    cleanupFunction,
    "__aponia_command_code=$?",
    `builtin source ${quotePosix(reportHelper)} "$__aponia_command_code" ${quotePosix(plan.statePolicy)}`,
    "",
  ].join("\n");
}
