#!/usr/bin/env bash
# Non-interactive OpenCode run against one checkout's built Cursor plugin.
# OpenCode 2.x (opencode) loads dist/plugin-opencode2.js. OpenCode 1.x
# (opencode1) loads dist/plugin.js. A missing binary for either major fails
# the run. OPENCODE_CONFIG_ROOT selects the checkout (default: this repo).
# OPENCODE_REVIEW_HOME is the private OpenCode config/cache/data root.
# Required secret: CURSOR_API_KEY. No other secrets are read.
# Optional: OPENCODE_LIVE_MODEL (default cursor/default, Cursor Auto).
# LIVE_TEST_TIMEOUT, when set, is the deadline command (SECONDS COMMAND...).
# Otherwise GNU timeout or gtimeout is required. The script exits 1 if neither
# exists. LIVE_TEST_PYTHON, when set, is the interpreter used to read logs.
# TERM, INT, HUP, or QUIT sent to this script stops the OpenCode process it
# started before its temporary files are removed. SIGKILL cannot be handled.
set -euo pipefail
export PYTHONDONTWRITEBYTECODE=1
# Cleanup can run while a command's stderr is redirected at a temp log.
# Keep the operator's stderr on fd 3 so that failure is not deleted with the log.
exec 3>&2
SCRIPT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TREE="${OPENCODE_CONFIG_ROOT:-$SCRIPT_ROOT}"
scenario=pong
if [[ "${1:-}" == "--narration" ]]; then scenario=narration; fi

if [[ -z "${CURSOR_API_KEY:-}" ]]; then
  if [[ "$scenario" == narration ]]; then echo "NARRATION_EVAL=skipped (no credential)"; fi
  cat <<'EOF'
LIVE_TEST=skipped
Live OpenCode test skipped.
Required secret: CURSOR_API_KEY
Set CURSOR_API_KEY to a Cursor user API key.
See https://docs.grok.com/build/agents-window/security/api-keys#create-a-key.
The live test reads no other secrets and does not call Cursor when this variable is unset.
EOF
  exit 0
fi

owned_files=()
owned_pids=()
owned_tmp=""
live_process_table=""

# ${#name[@]} is safe for an empty array under set -u on bash 3.2.
# shellcheck disable=SC2317
live_count() {
  eval "printf '%s' \${#$1[@]}"
}

# shellcheck disable=SC2317
live_at() {
  eval "printf '%s' \"\${$1[$2]}\""
}

# Invoked by the EXIT trap below.
# shellcheck disable=SC2317
live_signal_tree() {
  local signal="$1" pid="$2" child ppid
  [[ -n "$live_process_table" ]] || return 0
  while read -r child ppid; do
    [[ "$ppid" == "$pid" ]] || continue
    live_signal_tree "$signal" "$child"
  done <<<"$live_process_table"
  kill "-$signal" "$pid" 2>/dev/null || true
}

# Invoked from the EXIT trap through cleanup_owned.
# A failed process listing is a cleanup failure. The process group is still
# signalled, including descendants that ignore TERM.
# shellcheck disable=SC2317
kill_owned() {
  local pid i n failed=0
  n="$(live_count owned_pids)"
  [[ "$n" -gt 0 ]] || return 0
  if ! live_process_table="$(ps -ax -o pid=,ppid= 2>/dev/null)"; then
    echo "LIVE_TEST=failed" >&3
    echo "Process listing failed. Cleanup cannot see descendants." >&3
    failed=1
    live_process_table=""
  fi
  i=0
  while [[ "$i" -lt "$n" ]]; do
    pid="$(live_at owned_pids "$i")"
    i=$((i + 1))
    [[ -n "$pid" ]] || continue
    kill -TERM -- "-$pid" 2>/dev/null || true
    live_signal_tree TERM "$pid"
  done
  sleep 0.2
  if ! live_process_table="$(ps -ax -o pid=,ppid= 2>/dev/null)"; then
    echo "LIVE_TEST=failed" >&3
    echo "Process listing failed. Cleanup cannot see descendants." >&3
    failed=1
    live_process_table=""
  fi
  i=0
  while [[ "$i" -lt "$n" ]]; do
    pid="$(live_at owned_pids "$i")"
    i=$((i + 1))
    [[ -n "$pid" ]] || continue
    kill -KILL -- "-$pid" 2>/dev/null || true
    live_signal_tree KILL "$pid"
  done
  i=0
  while [[ "$i" -lt "$n" ]]; do
    pid="$(live_at owned_pids "$i")"
    i=$((i + 1))
    [[ -n "$pid" ]] || continue
    wait "$pid" 2>/dev/null || true
    if kill -0 "$pid" 2>/dev/null; then
      failed=1
    fi
  done
  owned_pids=()
  live_process_table=""
  return "$failed"
}

# Invoked by the EXIT trap below.
# shellcheck disable=SC2317
cleanup_owned() {
  local status=$?
  trap - EXIT INT TERM QUIT
  if ! kill_owned; then
    if [[ "$status" -eq 0 ]]; then
      status=1
    fi
  fi
  if [[ "$(live_count owned_files)" -gt 0 ]]; then
    rm -f "${owned_files[@]}"
  fi
  if [[ -n "$owned_tmp" ]] && ! rm -rf -- "$owned_tmp"; then
    echo "LIVE_TEST=failed" >&3
    echo "Could not remove the live test's temporary directory." >&3
    status=1
  fi
  exit "$status"
}

# A signal sent only to this script's pid must reach cleanup_owned, which
# stops the OpenCode process holding CURSOR_API_KEY before removing its files.
# Bash runs the EXIT trap for HUP by itself. It does not for QUIT: 3.2 dies
# without cleanup and 5.x keeps waiting, so QUIT is trapped like INT and TERM.
trap cleanup_owned EXIT
trap 'exit 143' INT TERM
trap 'exit 131' QUIT

live_python() {
  if [[ -n "${LIVE_TEST_PYTHON:-}" && -x "${LIVE_TEST_PYTHON}" ]]; then
    printf '%s' "$LIVE_TEST_PYTHON"
    return 0
  fi
  command -v python3
}

live_deadline_bin() {
  local bin=""
  if [[ -n "${LIVE_TEST_TIMEOUT:-}" ]]; then
    if [[ -x "${LIVE_TEST_TIMEOUT}" ]]; then
      printf '%s' "$LIVE_TEST_TIMEOUT"
      return 0
    fi
    echo "LIVE_TEST=failed" >&2
    echo "LIVE_TEST_TIMEOUT is set but not executable: ${LIVE_TEST_TIMEOUT}" >&2
    return 1
  fi
  bin="$(command -v timeout || true)"
  if [[ -z "$bin" ]]; then
    bin="$(command -v gtimeout || true)"
  fi
  if [[ -z "$bin" ]]; then
    echo "LIVE_TEST=failed" >&2
    echo "A deadline command is required. Install GNU timeout or gtimeout, or set LIVE_TEST_TIMEOUT to an executable that accepts SECONDS COMMAND..." >&2
    return 1
  fi
  printf '%s' "$bin"
}

run_deadline() {
  local seconds="$1" bin pid code=0
  shift
  bin="$DEADLINE_BIN"
  # Own the session so cancellation can signal the group on Linux and macOS.
  # Do not enable errexit here: a nonzero wait would skip the caller's diagnostics.
  "$(live_python)" -c 'import os, sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' \
    "$bin" "$seconds" "$@" &
  pid=$!
  owned_pids+=("$pid")
  wait "$pid" || code=$?
  owned_pids=()
  return "$code"
}

missing=()
if ! command -v opencode >/dev/null 2>&1; then
  missing+=("opencode (OpenCode 2.x)")
fi
if ! command -v opencode1 >/dev/null 2>&1; then
  missing+=("opencode1 (OpenCode 1.x)")
fi
if [[ "$(live_count missing)" -gt 0 ]]; then
  echo "LIVE_TEST=failed" >&2
  echo "Missing OpenCode binary: ${missing[*]}. Run scripts/cloud-agent-install.sh." >&2
  exit 1
fi

if [[ "$scenario" == narration ]]; then
  owned_tmp="$(mktemp -d "${TMPDIR:-/tmp}/cursor-narration.XXXXXX")"
  owned_tmp="$(cd "$owned_tmp" && pwd -P)"
  mkdir "$owned_tmp/home"
  export OPENCODE_REVIEW_HOME="$owned_tmp/review" HOME="$owned_tmp/home"
  unset OPENCODE_CONFIG OPENCODE_CONFIG_CONTENT
fi
OPENCODE_CONFIG_ROOT="$TREE" bash "$SCRIPT_ROOT/scripts/configure-opencode.sh"
if [[ -n "${OPENCODE_REVIEW_HOME:-}" ]]; then
  env_opencode2="$OPENCODE_REVIEW_HOME/env"
  env_opencode1="$OPENCODE_REVIEW_HOME/env-opencode1"
else
  env_opencode2="$TREE/.opencode-local/env"
  env_opencode1="$TREE/.opencode-local-1/env"
fi
# shellcheck disable=SC1090
source "$env_opencode2"
# The native runtime also extracts libraries and creates scratch directories.
# Own their whole directory, without deleting anything from another run.
if [[ -z "$owned_tmp" ]]; then
  owned_tmp="$(mktemp -d "${TMPDIR:-/tmp}/cursor-live.XXXXXX")"
fi
export TMPDIR="$owned_tmp"

if ! DEADLINE_BIN="$(live_deadline_bin)"; then
  exit 1
fi

# A failing major sets major_failed and returns success so the other major
# still runs. set -e would stop the script at the first expected failure.
major_failed=0

run_major() {
  local major="$1" bin="$2" env_file="$3"
  local version version_out marker init_line marker_count init_count init_any proof
  local model prompt stdout_file stderr_file code status
  unset OPENCODE_CONFIG_DIR CURSOR_OPENCODE2_DEV_ENTRY OPENCODE_AUTH_CONTENT
  unset OPENCODE_DISABLE_PROJECT_CONFIG OPENCODE_DISABLE_LSP_DOWNLOAD OPENCODE_TEST_HOME
  unset XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_STATE_HOME
  unset CURSOR_REVIEW_PLUGIN_PATH CURSOR_REVIEW_PLUGIN_VERSION
  # shellcheck disable=SC1090
  source "$env_file"
  export OPENCODE_CONFIG_DIR CURSOR_REVIEW_PLUGIN_PATH CURSOR_REVIEW_PLUGIN_VERSION
  export XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_STATE_HOME
  if [[ "$major" == "2" ]]; then
    export CURSOR_OPENCODE2_DEV_ENTRY
  fi
  if [[ "$major" == "1" ]]; then
    export OPENCODE_DISABLE_PROJECT_CONFIG OPENCODE_DISABLE_LSP_DOWNLOAD
    # The classic plugin reads OpenCode's auth store, not CURSOR_API_KEY.
    OPENCODE_AUTH_CONTENT="$("$(live_python)" -c 'import json,os; key=os.environ["CURSOR_API_KEY"]; print(json.dumps({"cursor":{"type":"api","key":key,"metadata":{"apiKey":key}}}))')"
    export OPENCODE_AUTH_CONTENT
  fi
  export TMPDIR="$owned_tmp"

  # Own the version process. A fake that ignores the signal is still in this
  # deadline's session, so cancellation can reap it with the other children.
  version_out="$(mktemp "${TMPDIR:-/tmp}/cursor-live-version.XXXXXX")"
  owned_files+=("$version_out")
  set +e
  run_deadline 30 "$bin" --version >"$version_out" 2>/dev/null
  set -e
  version="$(tail -n 1 "$version_out" 2>/dev/null || true)"
  echo "OPENCODE_MAJOR=$major"
  echo "OPENCODE_BIN=$bin"
  echo "OPENCODE_VERSION=${version:-unknown}"
  echo "WORKTREE=$TREE"
  echo "PLUGIN_PATH=$CURSOR_REVIEW_PLUGIN_PATH"
  echo "PLUGIN_VERSION=$CURSOR_REVIEW_PLUGIN_VERSION"
  echo "OPENCODE_CONFIG_DIR=$OPENCODE_CONFIG_DIR"

  marker="CURSOR_REVIEW_PLUGIN=${CURSOR_REVIEW_PLUGIN_PATH} version=${CURSOR_REVIEW_PLUGIN_VERSION}"
  init_line="CURSOR_REVIEW_PLUGIN_INIT count=1 path=${CURSOR_REVIEW_PLUGIN_PATH}"

  cd "$TREE"
  model="${OPENCODE_LIVE_MODEL:-cursor/default}"
  prompt='Reply with exactly the word pong and nothing else.'
  local evidence="$owned_tmp/wire-$major"
  if [[ "$scenario" == narration ]]; then
    mkdir "$owned_tmp/sample-$major"
    cd "$owned_tmp/sample-$major"
    : > "$evidence"
    prompt="$(node "$SCRIPT_ROOT/scripts/narration-eval.mjs" prepare "$OPENCODE_CONFIG_DIR" "$PWD" "$major" "$TREE" "$evidence")"
  fi
  echo "OPENCODE_CONFIG_BEGIN"
  cat "$OPENCODE_CONFIG_DIR/opencode.json"
  echo "OPENCODE_CONFIG_END"
  stdout_file="$(mktemp "${TMPDIR:-/tmp}/cursor-live-stdout.XXXXXX")"
  stderr_file="$(mktemp "${TMPDIR:-/tmp}/cursor-live-stderr.XXXXXX")"
  owned_files+=("$stdout_file" "$stderr_file")
  # Private, removed with owned_tmp. Verbose mode records whether text had #3.
  local frames_log="$owned_tmp/provider-$major.log"
  export CURSOR_PROVIDER_DEBUG=2 CURSOR_PROVIDER_DEBUG_FILE="$frames_log" CURSOR_PROVIDER_DEBUG_LOG_MODE=trim

  set +e
  if [[ "$major" == "2" ]]; then
    # info plus --print-logs, so the wrapper's setup log reaches stderr. The reply stays on stdout.
    run_deadline 180 opencode run --standalone --print-logs --auto --format json --log-level info \
      --model "$model" "$prompt" >"$stdout_file" 2>"$stderr_file"
  else
    # 1.x has no --standalone. INFO is the log level its CLI accepts.
    # The classic wrapper logs the import and the one CursorPlugin call here.
    run_deadline 180 opencode1 run --print-logs --auto --format json --log-level INFO \
      --model "$model" "$prompt" >"$stdout_file" 2>"$stderr_file"
  fi
  code=$?
  set -e
  record_live_stats reply "reply-$major" "$stdout_file"
  report_live_frames "$major" "$frames_log"

  # The proof is this run's own import and setup lines. plugin list on
  # OpenCode 2.x loads the plugin without emitting them.
  proof="$(plugin_proof_counts "$marker" "$stdout_file" "$stderr_file")"
  read -r marker_count init_count init_any <<<"$proof"
  if [[ "$marker_count" -ne 1 || "$init_count" -ne 1 || "$init_any" -ne 1 ]]; then
    echo "LIVE_TEST=failed"
    if [[ "$init_any" -ne 1 ]]; then
      echo "OpenCode initialized the provider ${init_any} times."
      echo "expected=$init_line"
    fi
    if [[ "$marker_count" -ne 1 || "$init_count" -ne 1 ]]; then
      echo "OpenCode did not load the worktree plugin once."
      echo "expected=$marker"
      echo "marker_count=$marker_count init_count=$init_count"
    fi
    "$(live_python)" - "$stderr_file" "$code" <<'PY'
import os, sys
path, code = sys.argv[1], sys.argv[2]
key = os.environ.get("CURSOR_API_KEY", "")
auth = os.environ.get("OPENCODE_AUTH_CONTENT", "")
text = open(path, encoding="utf-8", errors="replace").read()
if key:
    text = text.replace(key, "[REDACTED]")
if auth:
    text = text.replace(auth, "[REDACTED]")
print(f"opencode_exit={code}")
print(text[-2000:])
PY
    major_failed=1
    return 0
  fi
  echo "PLUGIN_LOADED=$marker"
  echo "PLUGIN_INIT_COUNT=1"

  set +e
  if [[ "$scenario" == narration ]]; then
    node "$SCRIPT_ROOT/scripts/narration-eval.mjs" score "$stdout_file" "$evidence" "$PWD/sample.txt" "$code"
  else
    "$(live_python)" "$SCRIPT_ROOT/scripts/live-reply.py" "$stdout_file" "$stderr_file" "$code" "$model"
  fi
  status=$?
  set -e
  if [[ "$status" -ne 0 ]]; then
    major_failed=1
  fi
  return 0
}

# Keep evidence even from an interrupted Run. Only a terminal pump can
# establish "none". Print field layouts and presence flags, never values.
report_live_frames() {
  "$(live_python)" - "$1" "$2" <<'PY'
import re, sys

major, log = sys.argv[1:]
unknown, ids = set(), set()
complete = False
try:
    with open(log, encoding="utf-8", errors="replace") as trace:
        for line in trace:
            event = re.match(r"^\[[0-9T:Z.-]+\] (?:#\d+ )?(.*)", line)
            if not event:
                continue
            message = event[1]
            if message.startswith("replay frame unknown:"):
                layout = re.fullmatch(r"replay frame unknown: layout=([0-9:{},?]+) bytes=[0-9]+", message)
                unknown.add(layout[1] if layout else "?")
            elif message.startswith(("decode FAILED (skipping", "gunzip FAILED (skipping")):
                unknown.add("?")
            elif message.startswith("recovery: pump-complete ") and "closed=true" in message.split():
                complete = True
            elif flag := re.fullmatch(r"replay text delta: messageId=(present|absent)", message):
                ids.add(flag[1])
except OSError:
    complete = False
layouts = " ".join(sorted(unknown)) or ("none" if complete else "unrecorded")
print(f"LIVE_FRAMES major={major} unknown={layouts}")
print(f"LIVE_TEXT_DELTA major={major} messageId={','.join(sorted(ids)) or 'unrecorded'}")
PY
}

record_live_stats() {
  local role="$1" call="$2" stdout="$3"
  local lib="$SCRIPT_ROOT/scripts/lib/model-stats.sh"
  if [[ ! -f "$lib" ]]; then
    return 0
  fi
  # shellcheck source=scripts/lib/model-stats.sh
  source "$lib"
  model_stats_record \
    --jsonl "$owned_tmp/model-stats.jsonl" \
    --stdout "$stdout" \
    --script live-test \
    --scenario "$scenario" \
    --run 1 \
    --role "$role" \
    --model "$model" \
    --call "$call" \
    --label "major=$major"
}

print_live_stats() {
  local lib="$SCRIPT_ROOT/scripts/lib/model-stats.sh"
  if [[ ! -f "$lib" ]]; then
    return 0
  fi
  # shellcheck source=scripts/lib/model-stats.sh
  source "$lib"
  model_stats_report --jsonl "$owned_tmp/model-stats.jsonl"
}

# shellcheck source=scripts/lib/plugin-proof.sh
source "$SCRIPT_ROOT/scripts/lib/plugin-proof.sh"
run_major 2 opencode "$env_opencode2"
run_major 1 opencode1 "$env_opencode1"
print_live_stats
if [[ "$major_failed" -ne 0 ]]; then
  exit 1
fi
exit 0
