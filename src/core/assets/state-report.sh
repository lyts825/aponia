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
# Serialize the same filtered snapshot for both byte counting and report output.
__posixloom_emit_environment() {
  if (( ${#__posixloom_environment[@]} )); then
    builtin printf '%s\0' "${__posixloom_environment[@]}"
  fi
}
# User functions may shadow ordinary command names. Explicit builtins/tool paths
# also keep collection independent of user-defined read, mapfile, and printf.
__posixloom_emit_report() (
  # Capture before changing any options or assigning exported scalar temporaries.
  # mapfile uses NUL framing without IFS splitting or tracing each environment
  # value. Process substitution retains errexit in an exported SHELLOPTS value.
  builtin local -a __posixloom_entries
  __posixloom_entries=()
  builtin mapfile -d '' -t __posixloom_entries < <(/usr/bin/env -0) || builtin return 1
  builtin wait "$!" || builtin return 1
  # These changes are private to this subshell; the snapshot still contains the
  # user's original SHELLOPTS, including xtrace/allexport, when it was exported.
  builtin set +x +a
  builtin local -a __posixloom_environment
  __posixloom_environment=()
  builtin local __posixloom_entry
  for __posixloom_entry in "${__posixloom_entries[@]}"; do
    case "${__posixloom_entry%%=*}" in
      # Functions are Bash metadata; the wrapper's code variable is not user state.
      BASH_FUNC_*%%|__posixloom_command_code) ;;
      *) __posixloom_environment+=("$__posixloom_entry") ;;
    esac
  done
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
