#!/usr/bin/env bash
# StateReport v1 writer. Shipped as readable Bash, covered by package checksums.
# Only writes the caller-selected local report; stdout/stderr remain user output.
# Isolated commands need only a completion receipt. Bash builtins avoid spawning
# env/base64/wc/tr or serializing state that will never be committed.
if [[ "${2:-cwd-env}" == isolated ]]; then
  if builtin printf '__POSIXLOOM_COMPLETION_V1\nexit-code=%s\n__POSIXLOOM_REPORT_END\n' "$1" > "$POSIXLOOM_STATE_REPORT_PATH"; then
    builtin exit "$1"
  else
    builtin exit 240
  fi
fi
# Exported functions use Bash's BASH_FUNC_name%% environment metadata, not
# session variables. Filter only those entries; the decoder still rejects all
# other invalid environment names. NUL framing preserves multiline values.
__posixloom_emit_environment() (
  /usr/bin/env -0 | while IFS= builtin read -r -d '' __posixloom_entry; do
    case "${__posixloom_entry%%=*}" in
      BASH_FUNC_*%%) ;;
      *) builtin printf '%s\0' "$__posixloom_entry" || builtin return 1 ;;
    esac
  done
  [[ ${PIPESTATUS[0]} == 0 && ${PIPESTATUS[1]} == 0 ]]
)
# User functions may shadow ordinary command names. Collect in a subshell with
# explicit builtins/tool paths. Check pipeline statuses without changing shell
# options, which may themselves be exported through SHELLOPTS.
__posixloom_emit_report() (
  builtin local __posixloom_code="$1"
  builtin local __posixloom_cwd64 __posixloom_env_bytes
  __posixloom_cwd64="$(
    builtin pwd -P | /usr/bin/tr -d '\n' | /usr/bin/base64 -w 0 2>/dev/null
    [[ ${PIPESTATUS[0]} == 0 && ${PIPESTATUS[1]} == 0 && ${PIPESTATUS[2]} == 0 ]]
  )" || builtin return 1
  __posixloom_env_bytes="$(
    __posixloom_emit_environment | /usr/bin/wc -c | /usr/bin/tr -d '[:space:]'
    [[ ${PIPESTATUS[0]} == 0 && ${PIPESTATUS[1]} == 0 && ${PIPESTATUS[2]} == 0 ]]
  )" || builtin return 1
  builtin printf '__POSIXLOOM_REPORT_V1\nexit-code=%s\ncwd-b64=%s\nenv-bytes=%s\n' "$__posixloom_code" "$__posixloom_cwd64" "$__posixloom_env_bytes" > "$POSIXLOOM_STATE_REPORT_PATH" || builtin return 1
  __posixloom_emit_environment >> "$POSIXLOOM_STATE_REPORT_PATH" || builtin return 1
  builtin printf '__POSIXLOOM_REPORT_END\n' >> "$POSIXLOOM_STATE_REPORT_PATH"
)
if __posixloom_emit_report "$1"; then builtin exit "$1"; else builtin exit 240; fi
