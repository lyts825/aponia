#!/usr/bin/env bash
# StateReport v1 writer. Shipped as readable Bash, covered by package checksums.
# Only writes the caller-selected local report; stdout/stderr remain user output.
# Isolated commands need only a completion receipt. Bash builtins avoid spawning
# env/base64/wc/tr or serializing state that will never be committed.
if [[ "${2:-cwd-env}" == isolated ]]; then
  if builtin printf '__APONIA_COMPLETION_V1\nexit-code=%s\n__APONIA_REPORT_END\n' "$1" > "$APONIA_STATE_REPORT_PATH"; then
    builtin exit "$1"
  else
    builtin exit 240
  fi
fi
# Serialize the same filtered snapshot for both byte counting and report output.
__aponia_emit_environment() {
  if (( ${#__aponia_environment[@]} )); then
    builtin printf '%s\0' "${__aponia_environment[@]}"
  fi
}
# User functions may shadow ordinary command names. Explicit builtins/tool paths
# also keep collection independent of user-defined read, mapfile, and printf.
__aponia_emit_report() (
  # Capture before changing any options or assigning exported scalar temporaries.
  # mapfile uses NUL framing without IFS splitting or tracing each environment
  # value. Process substitution retains errexit in an exported SHELLOPTS value.
  builtin local -a __aponia_entries
  __aponia_entries=()
  builtin mapfile -d '' -t __aponia_entries < <(/usr/bin/env -0) || builtin return 1
  builtin wait "$!" || builtin return 1
  # These changes are private to this subshell; the snapshot still contains the
  # user's original SHELLOPTS, including xtrace/allexport, when it was exported.
  builtin set +x +a
  builtin local -a __aponia_environment
  __aponia_environment=()
  builtin local __aponia_entry
  for __aponia_entry in "${__aponia_entries[@]}"; do
    case "${__aponia_entry%%=*}" in
      # Functions are Bash metadata; the wrapper's code variable is not user state.
      BASH_FUNC_*%%|__aponia_command_code) ;;
      *) __aponia_environment+=("$__aponia_entry") ;;
    esac
  done
  builtin local __aponia_code="$1"
  builtin local __aponia_cwd64 __aponia_env_bytes
  __aponia_cwd64="$(
    builtin pwd -P | /usr/bin/tr -d '\n' | /usr/bin/base64 -w 0 2>/dev/null
    [[ ${PIPESTATUS[0]} == 0 && ${PIPESTATUS[1]} == 0 && ${PIPESTATUS[2]} == 0 ]]
  )" || builtin return 1
  __aponia_env_bytes="$(
    __aponia_emit_environment | /usr/bin/wc -c | /usr/bin/tr -d '[:space:]'
    [[ ${PIPESTATUS[0]} == 0 && ${PIPESTATUS[1]} == 0 && ${PIPESTATUS[2]} == 0 ]]
  )" || builtin return 1
  builtin printf '__APONIA_REPORT_V1\nexit-code=%s\ncwd-b64=%s\nenv-bytes=%s\n' "$__aponia_code" "$__aponia_cwd64" "$__aponia_env_bytes" > "$APONIA_STATE_REPORT_PATH" || builtin return 1
  __aponia_emit_environment >> "$APONIA_STATE_REPORT_PATH" || builtin return 1
  builtin printf '__APONIA_REPORT_END\n' >> "$APONIA_STATE_REPORT_PATH"
)
if __aponia_emit_report "$1"; then builtin exit "$1"; else builtin exit 240; fi
