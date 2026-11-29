#!/usr/bin/env bash
# Force one Cursor compaction on OpenCode 2.x and 1.x, recall three planted
# tokens, then force a second compaction on the same conversation.
# OPENCODE_LIVE_MODEL overrides the model under test (default cursor/default).
# Exit 0 with LIVE_COMPACTION=skipped when CURSOR_API_KEY is unset.
# Never print the key or OPENCODE_AUTH_CONTENT.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib/model-stats.sh
source "$ROOT/scripts/lib/model-stats.sh"
# shellcheck source=scripts/lib/plugin-proof.sh
source "$ROOT/scripts/lib/plugin-proof.sh"
export CURSOR_PROVIDER_DEBUG="${CURSOR_PROVIDER_DEBUG:-1}"

redact() {
  local text="$1"
  if [[ -n "${CURSOR_API_KEY:-}" ]]; then
    text="${text//"$CURSOR_API_KEY"/REDACTED}"
  fi
  if [[ -n "${OPENCODE_AUTH_CONTENT:-}" ]]; then
    text="${text//"$OPENCODE_AUTH_CONTENT"/REDACTED}"
  fi
  printf '%s' "$text"
}

start_compaction_command() {
  local directory="$1"
  shift
  COMPACTION_STARTING=1
  (cd "$directory" && exec python3 -B "$ROOT/scripts/lib/compaction-command.py" "$@") &
  COMPACTION_CHILD=$!
  COMPACTION_STARTING=
  if [[ -n "${COMPACTION_SIGNAL:-}" ]]; then exit "$COMPACTION_SIGNAL"; fi
}

trap_compaction_exit() {
  COMPACTION_OWNED_HOME=
  COMPACTION_CHILD=
  COMPACTION_STARTING=
  COMPACTION_SIGNAL=
  trap release_owned_home EXIT
  trap 'cancel_compaction 130' INT
  trap 'cancel_compaction 143' TERM
  trap 'cancel_compaction 129' HUP
  trap 'cancel_compaction 131' QUIT
}

cancel_compaction() {
  COMPACTION_SIGNAL="${COMPACTION_SIGNAL:-$1}"
  # A trap can run before Bash has saved the background job's pid.
  if [[ -z "$COMPACTION_STARTING" ]]; then exit "$COMPACTION_SIGNAL"; fi
}

wait_compaction_command() {
  local status=0
  wait "$COMPACTION_CHILD" || status=$?
  COMPACTION_CHILD=
  # Do not release the home or start another command over an unsettled group.
  if [[ "$status" -eq 125 ]]; then
    COMPACTION_OWNED_HOME=
    exit 125
  fi
  return "$status"
}

run_compaction_command() {
  start_compaction_command "$@"
  wait_compaction_command
}

# The provider trace comes before OpenCode commits its summary. Wait for
# both before stopping the automatic continuation.
run_until_compaction() {
  local directory="$1" stdout="$2" stderr="$3" db="$4" major="$5"
  local debug="$6" mark="$7" previous="$8" summary_path="$9" usage_wait="${10}"
  shift 10
  start_compaction_command "$directory" 300 "$@" >"$stdout" 2>"$stderr"
  local stopped=0 status=0 before
  while kill -0 "$COMPACTION_CHILD" 2>/dev/null; do
    if [[ -n "$(summarize_since "$debug" "$mark")" ]] &&
      host_compaction_state "$db" "$major" read "$previous" >"$summary_path"; then
      if [[ "$usage_wait" -gt 0 ]]; then
        before="$(model_stats_finish_count "$stdout")"
        model_stats_wait_finish "$stdout" "$before" "$usage_wait" "$COMPACTION_CHILD" || true
      fi
      if kill -TERM "$COMPACTION_CHILD" 2>/dev/null; then stopped=1; fi
      break
    fi
    sleep 0.2
  done
  wait_compaction_command || status=$?
  if [[ "$status" -ne 0 && ( "$stopped" -ne 1 || "$status" -ne 143 ) ]]; then
    return "$status"
  fi
  host_compaction_state "$db" "$major" read "$previous" >"$summary_path"
}

# Stop children, then remove only a home this process created.
release_owned_home() {
  local status=$?
  trap - EXIT
  trap '' INT TERM HUP QUIT
  if [[ -n "${COMPACTION_CHILD:-}" ]]; then
    kill -TERM "$COMPACTION_CHILD" 2>/dev/null || true
    wait_compaction_command || true
  fi
  if [[ -n "${COMPACTION_OWNED_HOME:-}" ]]; then
    rm -rf -- "$COMPACTION_OWNED_HOME"
  fi
  exit "$status"
}

# Same string configure-opencode.sh writes: CURSOR_REVIEW_PLUGIN=<path> version=
plugin_marker_prefix() {
  local root="$1" major="$2" file
  file="$root/dist/plugin-opencode2.js"
  if [[ "$major" == "1" ]]; then
    file="$root/dist/plugin.js"
  fi
  python3 -c 'import pathlib,sys; print("CURSOR_REVIEW_PLUGIN=" + str(pathlib.Path(sys.argv[1]).resolve()) + " version=")' "$file"
}

assistant_text() {
  python3 - "$1" <<'PY'
import json, sys
parts = []
with open(sys.argv[1], errors="replace") as handle:
    for line in handle:
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event.get("type") != "text":
            continue
        part = event.get("part") or {}
        if part.get("type") == "text" and isinstance(part.get("text"), str):
            parts.append(part["text"])
print("".join(parts))
PY
}

host_session_id() {
  python3 - "$1" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8", errors="replace") as handle:
    for line in handle:
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict) or event.get("type") != "step_start":
            continue
        session = event.get("sessionID")
        if isinstance(session, str) and session:
            print(session)
            raise SystemExit(0)
raise SystemExit(1)
PY
}

# OpenCode subtracts the reserve from the limit of the model that runs the
# turn. A debug log's last context= line can belong to a different model.
context_window() {
  local model_id="$1"
  local cache="${XDG_CACHE_HOME:-${HOME:-}/.cache}/opencode/cursor-models.json"
  python3 "$ROOT/scripts/lib/context-window.py" "$model_id" "$cache"
}

# Prove this run loaded the worktree plugin once. Fail on a missing, wrong,
# or second plugin. The lines come from the run, not from plugin list.
require_worktree_plugin() {
  local major="$1"
  shift
  local root="${OPENCODE_CONFIG_ROOT:-$ROOT}"
  local prefix counts marker_count init_count init_any line
  PLUGIN_PROOF_FAILED=
  prefix="$(plugin_marker_prefix "$root" "$major")"
  counts="$(plugin_proof_counts "$prefix" "$@")"
  read -r marker_count init_count init_any <<<"$counts"
  if [[ "$marker_count" -ne 1 || "$init_count" -ne 1 || "$init_any" -ne 1 ]]; then
    PLUGIN_PROOF_FAILED=1
    echo "PLUGIN_LOADED major=$major missing marker_count=${marker_count} init_count=${init_count} init_any=${init_any}"
    return 1
  fi
  if [[ "${WORKTREE_PLUGIN_MAJOR:-}" != "$major" ]]; then
    line="$(grep -F -h -- "$prefix" "$@" | head -n 1 || true)"
    echo "PLUGIN_LOADED major=$major $(redact "$line")"
    echo "PLUGIN_INIT_COUNT major=$major count=1"
    WORKTREE_PLUGIN_MAJOR="$major"
  fi
}

# OpenCode's overflow count, not Cursor's usageEstimateIn. 2.x adds the last
# assistant's input, cache, output and reasoning. 1.x uses tokens.total.
host_prompt_tokens() {
  python3 - "$1" "$2" "$3" <<'PY'
import json, os, sqlite3, sys
from pathlib import Path
path, major, session = sys.argv[1:]
if not os.path.isfile(path):
    raise SystemExit(1)
con = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
measured = None
if major == "2":
    rows = con.execute(
        "select data from session_message where session_id=? and type='assistant' order by seq",
        (session,),
    )
    for (data,) in rows:
        tokens = json.loads(data).get("tokens") or {}
        cache = tokens.get("cache") or {}
        total = (
            (tokens.get("input") or 0)
            + (cache.get("read") or 0)
            + (cache.get("write") or 0)
            + (tokens.get("output") or 0)
            + (tokens.get("reasoning") or 0)
        )
        if total > 0:
            measured = total
else:
    rows = con.execute(
        "select data from message where session_id=? order by time_created",
        (session,),
    )
    for (data,) in rows:
        obj = json.loads(data)
        if obj.get("role") != "assistant":
            continue
        tokens = obj.get("tokens") or {}
        cache = tokens.get("cache") or {}
        total = tokens.get("total") or (
            (tokens.get("input") or 0)
            + (tokens.get("output") or 0)
            + (cache.get("read") or 0)
            + (cache.get("write") or 0)
        )
        if total > 0:
            measured = total
if not measured:
    raise SystemExit(1)
print(measured)
PY
}

# Reserve that puts the trigger between the planted prompt and a compacted
# one. 2.x buffer and 1.x reserved are both subtracted from the window.
compaction_reserve() {
  python3 - "$1" "$2" "$3" <<'PY'
import sys
measured, window, major = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
# A long 2.x prompt is ~45k and a compacted step is ~20-32k.
# A short one is ~23k and the first compact drops it to ~14k.
if major == "2" and measured > 42000:
    headroom, floor = 8000, 34000
elif major == "2":
    headroom, floor = 1500, 0
elif major == "1":
    headroom, floor = 1500, 0
else:
    headroom, floor = 1200, 0
ceiling = measured - headroom
if floor and ceiling < floor and floor < measured:
    ceiling = floor
if ceiling <= 0 or ceiling >= measured or ceiling >= window:
    raise SystemExit(1)
print(window - ceiling)
PY
}

# Snapshot the current session's compaction row, then read only a newer row.
host_compaction_state() {
  python3 - "$@" <<'PY'
import json, os, sqlite3, sys
from pathlib import Path
path, major, operation, value = sys.argv[1:]
if not os.path.isfile(path):
    raise SystemExit(1)
con = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
con.execute("begin")
if operation == "marker":
    session_id = value
else:
    session_id, previous = json.loads(value)
summary = None
marker = None
if major == "2":
    row = con.execute(
        "select seq, data from session_message where session_id=? and type='compaction' order by seq desc limit 1",
        (session_id,),
    ).fetchone()
    if row:
        marker, data = row
        message = json.loads(data)
        if message.get("status") == "completed":
            summary = message.get("summary")
else:
    row = con.execute(
        """select id, data from message where session_id=?
           and json_extract(data, '$.role')='assistant'
           and (json_extract(data, '$.mode')='compaction' or json_extract(data, '$.agent')='compaction')
           order by time_created desc, id desc limit 1""",
        (session_id,),
    ).fetchone()
    if row:
        marker, data = row
        message = json.loads(data)
        if (operation == "read" and marker != previous and message.get("summary") is True
                and message.get("finish") and not message.get("error")):
            texts = []
            for (data,) in con.execute(
                "select data from part where message_id=? order by time_created, id",
                (marker,),
            ):
                obj = json.loads(data)
                if obj.get("type") == "text" and isinstance(obj.get("text"), str):
                    texts.append(obj["text"])
            summary = "\n".join(texts)
if operation == "marker":
    print(json.dumps([session_id, marker]))
    raise SystemExit(0)
if marker == previous or not isinstance(summary, str) or not summary.strip():
    raise SystemExit(1)
sys.stdout.write(summary)
if not summary.endswith("\n"):
    sys.stdout.write("\n")
PY
}

debug_offset() {
  wc -c <"$1" | tr -d ' '
}

# summarize: done is a provider trace line, written to the debug file.
summarize_since() {
  python3 - "$1" "$2" <<'PY'
import re, sys
path, offset = sys.argv[1], int(sys.argv[2])
with open(path, "rb") as handle:
    handle.seek(offset)
    text = handle.read().decode("utf-8", errors="replace")
print("\n".join(re.findall(r"summarize: done conversationId=(\S+)", text)))
PY
}

# Ignore helper Runs when checking continuity for a specific host session.
run_conversations_since() {
  python3 - "$1" "$2" "$3" <<'PY'
import re, sys
with open(sys.argv[1], "rb") as handle:
    handle.seek(int(sys.argv[2]))
    text = handle.read().decode("utf-8", errors="replace")
ids = re.findall(r"cache diagnosis: sessionKey=" + re.escape(sys.argv[3]) +
                 r" conversationId=(\S+)[^\n]*? coldReason=(?!ephemeral\b)\S+", text)
print("\n".join(dict.fromkeys(ids)))
PY
}

live_compaction_main() {
  if [[ -z "${CURSOR_API_KEY:-}" ]]; then
    echo "LIVE_COMPACTION=skipped"
    echo "CURSOR_API_KEY is unset, so the live compaction test did not run."
    return 0
  fi
  local model="${OPENCODE_LIVE_MODEL:-cursor/default}"
  trap_compaction_exit
  local home
  if [[ -n "${OPENCODE_REVIEW_HOME:-}" ]]; then
    home="$OPENCODE_REVIEW_HOME"
  else
    home="$(mktemp -d "${TMPDIR:-/tmp}/live-compaction.XXXXXX")"
    COMPACTION_OWNED_HOME="$home"
  fi
  mkdir -p "$home"
  home="$(cd "$home" && pwd)"
  local plugin_root="${OPENCODE_CONFIG_ROOT:-$ROOT}"
  export OPENCODE_CONFIG_ROOT="$plugin_root"
  local run_home
  run_home="$(mktemp -d "$home/run.XXXXXX")"
  export OPENCODE_REVIEW_HOME="$run_home"
  local work_dir="$run_home/work"
  mkdir -p "$work_dir"
  local failed=0
  local major bin version_args
  for spec in "2|opencode|2" "1|opencode1|1"; do
    IFS='|' read -r major bin version_args <<<"$spec"
    if ! command -v "$bin" >/dev/null 2>&1; then
      echo "LIVE_COMPACTION major=$major missing=$bin"
      failed=1
      continue
    fi
    local major_dir="$run_home/major-$major" major_failed=0 host_session=""
    mkdir -p "$major_dir"
    local debug_file="$major_dir/provider-debug.log"
    : >"$debug_file"
    export CURSOR_PROVIDER_DEBUG_FILE="$debug_file"
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO OPENCODE_COMPACTION_INPUT OPENCODE_COMPACTION_MODEL
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 \
        "$ROOT/scripts/configure-opencode.sh"
    else
      OPENCODE_COMPACTION_RESERVED=0 OPENCODE_COMPACTION_AUTO=0 \
        "$ROOT/scripts/configure-opencode.sh"
    fi
    # shellcheck disable=SC1091
    if [[ "$major" == "2" ]]; then source "$run_home/env"; else source "$run_home/env-opencode1"; fi
    if [[ "$major" == "1" && -z "${OPENCODE_AUTH_CONTENT:-}" ]]; then
      export OPENCODE_AUTH_CONTENT
      OPENCODE_AUTH_CONTENT="$(python3 -c 'import json,os; print(json.dumps({"cursor":{"type":"api","key":os.environ["CURSOR_API_KEY"]}}))')"
    fi
    local host_version
    run_compaction_command "$work_dir" 30 "$bin" --version >"$major_dir/version.out" 2>/dev/null || failed=1
    host_version="$(cat "$major_dir/version.out")"
    echo "LIVE_COMPACTION major=$major version=$(redact "$host_version")"

    run_turn() {
      local role="$1"
      local call="$2"
      local continue_flag="$3"
      local prompt="$4"
      local stdout="$5"
      local stderr="$6"
      local -a args=(run --print-logs --auto --format json --log-level INFO --model "$model")
      if [[ "$major" == "2" ]]; then
        args=(run --standalone --print-logs --auto --format json --log-level info --model "$model")
      fi
      if [[ "$continue_flag" == "1" ]]; then
        args+=(--session "$host_session")
      fi
      args+=("$prompt")
      local code=0
      local db="${XDG_DATA_HOME}/opencode/opencode.db" previous=""
      if [[ "$role" == "compact" ]]; then
        previous="$(host_compaction_state "$db" "$major" marker "$host_session")" || return
        run_until_compaction "$work_dir" "$stdout" "$stderr" "$db" "$major" \
          "$debug_file" "$(debug_offset "$debug_file")" "$previous" "$major_dir/$call.summary" 0 \
          "$bin" "${args[@]}" || code=$?
      else
        run_compaction_command "$work_dir" 300 "$bin" "${args[@]}" >"$stdout" 2>"$stderr" || code=$?
      fi
      local -a usage_args=()
      if [[ "$role" == "compact" && "$code" -eq 0 ]]; then
        usage_args=(--session-db "$db" --host-major "$major" "--session-marker=$previous")
      fi
      model_stats_record \
        --jsonl "$run_home/model-stats.jsonl" \
        --stdout "$stdout" \
        --script live-compaction \
        --scenario compaction \
        --run 1 \
        --role "$role" \
        --model "$model" \
        --call "$call" \
        --label "major=$major" ${usage_args[@]+"${usage_args[@]}"} || return
      cat "$stderr" >>"$debug_file"
      if ! require_worktree_plugin "$major" "$stdout" "$stderr"; then
        echo "LIVE_COMPACTION major=$major plugin=failed"
        return 1
      fi
      if grep -q 'did not match the required template' "$stderr"; then
        echo "LIVE_COMPACTION major=$major template-mismatch"
        return 1
      fi
      return "$code"
    }

    local turn=0 plant_mark
    plant_mark="$(debug_offset "$debug_file")"
    plant() {
      turn=$((turn + 1))
      local stdout="$major_dir/plant-$turn.out"
      local stderr="$major_dir/plant-$turn.err"
      local flag=0
      [[ "$turn" -gt 1 ]] && flag=1
      run_turn plant "plant-$turn" "$flag" "$1" "$stdout" "$stderr" || return
      if [[ "$flag" -eq 0 ]]; then
        host_session="$(host_session_id "$stdout")" || return
      fi
    }
    plant "Release REL-2041 owns the parser. Reply with ACK only. Do not use tools." &&
    plant "The parser lives in src/parser.ts. Reply with ACK only. Do not use tools." &&
    plant "BUG-17 is still open. Reply with ACK only. Do not use tools." || major_failed=1
    if [[ -n "$(summarize_since "$debug_file" "$plant_mark")" ]]; then
      echo "LIVE_COMPACTION major=$major compacted during planting"
      major_failed=1
    fi
    local planted
    planted="$(run_conversations_since "$debug_file" "$plant_mark" "$host_session")"
    if [[ -z "$planted" || "$planted" == *$'\n'* || "$major_failed" -ne 0 ]]; then
      echo "LIVE_COMPACTION major=$major planting=failed"
      failed=1
      continue
    fi
    local measured max_tokens reserve model_id="${model#cursor/}"
    local db="${XDG_DATA_HOME}/opencode/opencode.db"
    if ! measured="$(host_prompt_tokens "$db" "$major" "$host_session")"; then
      echo "LIVE_COMPACTION major=$major occupancy=missing"
      failed=1
      continue
    fi
    if ! max_tokens="$(context_window "$model")"; then
      echo "LIVE_COMPACTION major=$major window=unavailable model=$model"
      failed=1
      continue
    fi
    if ! reserve="$(compaction_reserve "$measured" "$max_tokens" "$major")"; then
      echo "LIVE_COMPACTION major=$major reserve=unusable measured=$measured window=$max_tokens"
      failed=1
      continue
    fi
    echo "LIVE_COMPACTION major=$major occupancy=$measured/$max_tokens reserve=$reserve"
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO OPENCODE_COMPACTION_INPUT OPENCODE_COMPACTION_MODEL
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER="$reserve" OPENCODE_COMPACTION_BACKGROUND=0 \
        "$ROOT/scripts/configure-opencode.sh"
      # shellcheck disable=SC1091
      source "$run_home/env"
    else
      OPENCODE_COMPACTION_RESERVED="$reserve" OPENCODE_COMPACTION_AUTO=1 \
        OPENCODE_COMPACTION_INPUT="$max_tokens" OPENCODE_COMPACTION_MODEL="$model_id" \
        "$ROOT/scripts/configure-opencode.sh"
      # shellcheck disable=SC1091
      source "$run_home/env-opencode1"
    fi
    local filler_out="$major_dir/filler.out" filler_err="$major_dir/filler.err" filler_mark
    filler_mark="$(debug_offset "$debug_file")"
    run_turn compact filler 1 "Reply with ACK only. Do not use tools." "$filler_out" "$filler_err" || failed=1
    local ids
    ids="$(summarize_since "$debug_file" "$filler_mark" || true)"
    local count
    count="$(printf '%s\n' "$ids" | grep -c . || true)"
    local conversation
    conversation="$(printf '%s\n' "$ids" | head -n 1)"
    echo "LIVE_COMPACTION major=$major summarize_count=$count conversation=$conversation"
    if [[ "$count" -ne 1 || "$conversation" != "$planted" ]]; then
      failed=1
    fi
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO OPENCODE_COMPACTION_INPUT OPENCODE_COMPACTION_MODEL
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 \
        "$ROOT/scripts/configure-opencode.sh"
      source "$run_home/env"
    else
      OPENCODE_COMPACTION_RESERVED=0 OPENCODE_COMPACTION_AUTO=0 \
        "$ROOT/scripts/configure-opencode.sh"
      source "$run_home/env-opencode1"
    fi
    local recall_out="$major_dir/recall.out" recall_err="$major_dir/recall.err" recall_mark
    recall_mark="$(debug_offset "$debug_file")"
    run_turn recall recall 1 "What are the release id, the parser path, and the bug id? Reply with those three only. Do not use tools." "$recall_out" "$recall_err" || failed=1
    if [[ "$(run_conversations_since "$debug_file" "$recall_mark" "$host_session")" != "$planted" ]]; then
      echo "LIVE_COMPACTION major=$major recall-conversation-changed"
      failed=1
    fi
    if [[ -n "$(summarize_since "$debug_file" "$recall_mark")" ]]; then
      echo "LIVE_COMPACTION major=$major compacted during recall"
      failed=1
    fi
    local answer
    answer="$(assistant_text "$recall_out")"
    local token missing=""
    for token in REL-2041 src/parser.ts BUG-17; do
      if [[ "$answer" != *"$token"* ]]; then
        missing="$missing $token"
      fi
    done
    echo "LIVE_COMPACTION major=$major recalled=$(redact "$answer" | tr '\n' ' ')"
    if [[ -n "$missing" ]]; then
      echo "LIVE_COMPACTION major=$major missing=$missing"
      failed=1
    fi
    if ! measured="$(host_prompt_tokens "$db" "$major" "$host_session")"; then
      echo "LIVE_COMPACTION major=$major occupancy=missing-after-recall"
      failed=1
      continue
    fi
    if ! max_tokens="$(context_window "$model")"; then
      echo "LIVE_COMPACTION major=$major window=unavailable model=$model"
      failed=1
      continue
    fi
    if ! reserve="$(compaction_reserve "$measured" "$max_tokens" "$major")"; then
      echo "LIVE_COMPACTION major=$major reserve=unusable measured=$measured window=$max_tokens"
      failed=1
      continue
    fi
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO OPENCODE_COMPACTION_INPUT OPENCODE_COMPACTION_MODEL
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER="$reserve" OPENCODE_COMPACTION_BACKGROUND=0 \
        "$ROOT/scripts/configure-opencode.sh"
      source "$run_home/env"
    else
      OPENCODE_COMPACTION_RESERVED="$reserve" OPENCODE_COMPACTION_AUTO=1 \
        OPENCODE_COMPACTION_INPUT="$max_tokens" OPENCODE_COMPACTION_MODEL="$model_id" \
        "$ROOT/scripts/configure-opencode.sh"
      source "$run_home/env-opencode1"
    fi
    local second_out="$major_dir/second.out" second_err="$major_dir/second.err" second_mark
    second_mark="$(debug_offset "$debug_file")"
    run_turn compact second 1 "Reply with ACK only. Do not use tools." "$second_out" "$second_err" || failed=1
    local second_ids
    second_ids="$(summarize_since "$debug_file" "$second_mark" || true)"
    local second_count second_conversation
    second_count="$(printf '%s\n' "$second_ids" | grep -c . || true)"
    second_conversation="$(printf '%s\n' "$second_ids" | head -n 1)"
    echo "LIVE_COMPACTION major=$major second_summarize_count=$second_count conversation=$second_conversation"
    if [[ "$second_count" -ne 1 || "$second_conversation" != "$conversation" ]]; then
      echo "LIVE_COMPACTION major=$major conversation-changed"
      failed=1
    fi
  done
  model_stats_report --jsonl "$run_home/model-stats.jsonl"
  if [[ "$failed" -ne 0 ]]; then
    echo "LIVE_COMPACTION=failed"
    return 1
  fi
  echo "LIVE_COMPACTION=passed"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  # Prints the marker prefix and exits. No host, network, or credential.
  if [[ "${1:-}" == "marker-prefix" ]]; then
    plugin_marker_prefix "${2:-}" "${3:-}"
    exit 0
  fi
  if [[ "${1:-}" == "summary-state" ]]; then
    shift
    host_compaction_state "$@"
    exit $?
  fi
  live_compaction_main "$@"
fi
