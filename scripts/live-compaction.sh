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
# shellcheck source=scripts/live-reply.py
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

run_deadline() {
  local seconds="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout --foreground "$seconds" "$@"
    return $?
  fi
  python3 - "$seconds" "$@" <<'PY'
import subprocess, sys
seconds = int(sys.argv[1])
command = sys.argv[2:]
try:
    raise SystemExit(subprocess.run(command, timeout=seconds).returncode)
except subprocess.TimeoutExpired:
    raise SystemExit(124)
PY
}

stop_descendants() {
  local pid="$1" child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    stop_descendants "$child"
  done
  if [[ "$pid" != "$$" ]]; then
    kill -TERM "$pid" 2>/dev/null || true
  fi
}

# Stop children, then remove only a home this process created.
release_owned_home() {
  local status=$?
  trap - EXIT INT TERM
  stop_descendants "$$"
  sleep 0.2
  local child
  for child in $(pgrep -P "$$" 2>/dev/null || true); do
    kill -KILL "$child" 2>/dev/null || true
  done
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

context_window() {
  python3 - "$1" <<'PY'
import re, sys
window = None
with open(sys.argv[1], errors="replace") as handle:
    for line in handle:
        match = re.search(r"context=\d+/(\d+)", line)
        if match:
            window = int(match.group(1))
print(window or 200000)
PY
}

# OpenCode's overflow count, not Cursor's usageEstimateIn. 2.x adds the last
# assistant's input, cache, output and reasoning. 1.x uses tokens.total.
host_prompt_tokens() {
  python3 - "$1" "$2" <<'PY'
import json, os, sqlite3, sys
path, major = sys.argv[1], sys.argv[2]
if not os.path.isfile(path):
    raise SystemExit(1)
con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
measured = None
if major == "2":
    session = con.execute(
        "select session_id from session_message order by seq desc limit 1"
    ).fetchone()
    if session is None:
        raise SystemExit(1)
    rows = con.execute(
        "select data from session_message where session_id=? and type='assistant' order by seq",
        (session[0],),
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
    session = con.execute(
        "select session_id from message order by time_created desc limit 1"
    ).fetchone()
    if session is None:
        raise SystemExit(1)
    rows = con.execute(
        "select data from message where session_id=? order by time_created",
        (session[0],),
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
# A long 2.x prompt (tools and rules) is ~45k and a compacted step is ~20-32k.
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

# The text Cursor returned for the latest compaction, not the model's later reply.
host_compaction_summary() {
  python3 - "$1" "$2" <<'PY'
import json, os, sqlite3, sys
path, major = sys.argv[1], sys.argv[2]
if not os.path.isfile(path):
    raise SystemExit(1)
con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
summary = None
if major == "2":
    session = con.execute(
        "select session_id from session_message order by seq desc limit 1"
    ).fetchone()
    if session is None:
        raise SystemExit(1)
    rows = con.execute(
        "select data from session_message where session_id=? and type='compaction' order by seq",
        (session[0],),
    )
    for (data,) in rows:
        text = json.loads(data).get("summary")
        if isinstance(text, str) and text.strip():
            summary = text
else:
    compact_ids = []
    for message_id, data in con.execute("select id, data from message order by time_created"):
        obj = json.loads(data)
        if obj.get("role") == "assistant" and (
            obj.get("mode") == "compaction" or obj.get("agent") == "compaction"
        ):
            compact_ids.append(message_id)
    if compact_ids:
        texts = []
        for (data,) in con.execute(
            "select data from part where message_id=? order by time_created",
            (compact_ids[-1],),
        ):
            obj = json.loads(data)
            if obj.get("type") == "text" and isinstance(obj.get("text"), str) and obj["text"].strip():
                texts.append(obj["text"])
        if texts:
            summary = "\n".join(texts)
if not summary:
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
with open(path, errors="replace") as handle:
    handle.seek(offset)
    text = handle.read()
print("\n".join(re.findall(r"summarize: done conversationId=(\S+)", text)))
PY
}

live_compaction_main() {
  if [[ -z "${CURSOR_API_KEY:-}" ]]; then
    echo "LIVE_COMPACTION=skipped"
    echo "CURSOR_API_KEY is unset, so the live compaction test did not run."
    return 0
  fi
  local model="${OPENCODE_LIVE_MODEL:-cursor/default}"
  unset COMPACTION_OWNED_HOME
  local home
  if [[ -n "${OPENCODE_REVIEW_HOME:-}" ]]; then
    home="$OPENCODE_REVIEW_HOME"
  else
    home="$(mktemp -d "${TMPDIR:-/tmp}/live-compaction.XXXXXX")"
    COMPACTION_OWNED_HOME="$home"
  fi
  trap release_owned_home EXIT
  trap 'exit 143' INT
  trap 'exit 143' TERM
  mkdir -p "$home"
  local plugin_root="${OPENCODE_CONFIG_ROOT:-$ROOT}"
  export OPENCODE_CONFIG_ROOT="$plugin_root"
  export OPENCODE_REVIEW_HOME="$home"
  local version
  version="$(node -p "require('$plugin_root/package.json').version")"
  local failed=0
  local major bin version_args
  for spec in "2|opencode|2" "1|opencode1|1"; do
    IFS='|' read -r major bin version_args <<<"$spec"
    if ! command -v "$bin" >/dev/null 2>&1; then
      echo "LIVE_COMPACTION major=$major missing=$bin"
      failed=1
      continue
    fi
    local major_dir="$home/major-$major"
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
    if [[ "$major" == "2" ]]; then source "$home/env"; else source "$home/env-opencode1"; fi
    if [[ "$major" == "1" && -z "${OPENCODE_AUTH_CONTENT:-}" ]]; then
      export OPENCODE_AUTH_CONTENT
      OPENCODE_AUTH_CONTENT="$(python3 -c 'import json,os; print(json.dumps({"cursor":{"type":"api","key":os.environ["CURSOR_API_KEY"]}}))')"
    fi
    local host_version
    host_version="$("$bin" --version 2>/dev/null || true)"
    echo "LIVE_COMPACTION major=$major version=$(redact "$host_version")"
    if [[ "$major" == "2" ]]; then
      local listed
      listed="$(run_deadline 60 "$bin" plugin list --standalone 2>&1 || true)"
      echo "PLUGIN_LOADED major=2 $(redact "$listed" | tr '\n' ' ')"
    fi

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
        args+=(--continue)
      fi
      args+=("$prompt")
      set +e
      run_deadline 300 "$bin" "${args[@]}" >"$stdout" 2>"$stderr"
      local code=$?
      set -e
      model_stats_record \
        --jsonl "$home/model-stats.jsonl" \
        --stdout "$stdout" \
        --script live-compaction \
        --scenario compaction \
        --run 1 \
        --role "$role" \
        --model "$model" \
        --call "$call" \
        --label "major=$major"
      cat "$stderr" >>"$debug_file"
      local inits
      inits="$(grep -c 'CURSOR_REVIEW_PLUGIN_INIT count=1' "$stderr" || true)"
      echo "PLUGIN_INIT_COUNT major=$major count=${inits:-0}"
      if [[ "${inits:-0}" -ne 1 ]]; then
        echo "LIVE_COMPACTION major=$major init-count=${inits:-0}"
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
      run_turn plant "plant-$turn" "$flag" "$1" "$stdout" "$stderr"
    }
    plant "Release REL-2041 owns the parser." || failed=1
    plant "The parser lives in src/parser.ts." || failed=1
    plant "BUG-17 is still open." || failed=1
    if [[ -n "$(summarize_since "$debug_file" "$plant_mark")" ]]; then
      echo "LIVE_COMPACTION major=$major compacted during planting"
      failed=1
    fi
    local measured max_tokens reserve model_id="${model#cursor/}"
    local db="${XDG_DATA_HOME}/opencode/opencode.db"
    if ! measured="$(host_prompt_tokens "$db" "$major")"; then
      echo "LIVE_COMPACTION major=$major occupancy=missing"
      failed=1
      measured=0
    fi
    max_tokens="$(context_window "$debug_file")"
    if ! reserve="$(compaction_reserve "$measured" "$max_tokens" "$major")"; then
      echo "LIVE_COMPACTION major=$major reserve=unusable measured=$measured window=$max_tokens"
      failed=1
      reserve=1
    fi
    echo "LIVE_COMPACTION major=$major occupancy=$measured/$max_tokens reserve=$reserve"
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO OPENCODE_COMPACTION_INPUT OPENCODE_COMPACTION_MODEL
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER="$reserve" OPENCODE_COMPACTION_BACKGROUND=0 \
        "$ROOT/scripts/configure-opencode.sh"
      # shellcheck disable=SC1091
      source "$home/env"
    else
      OPENCODE_COMPACTION_RESERVED="$reserve" OPENCODE_COMPACTION_AUTO=1 \
        OPENCODE_COMPACTION_INPUT="$max_tokens" OPENCODE_COMPACTION_MODEL="$model_id" \
        "$ROOT/scripts/configure-opencode.sh"
      # shellcheck disable=SC1091
      source "$home/env-opencode1"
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
    if [[ "$count" -ne 1 || -z "$conversation" ]]; then
      failed=1
    fi
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO OPENCODE_COMPACTION_INPUT OPENCODE_COMPACTION_MODEL
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 \
        "$ROOT/scripts/configure-opencode.sh"
      source "$home/env"
    else
      OPENCODE_COMPACTION_RESERVED=0 OPENCODE_COMPACTION_AUTO=0 \
        "$ROOT/scripts/configure-opencode.sh"
      source "$home/env-opencode1"
    fi
    local recall_out="$major_dir/recall.out" recall_err="$major_dir/recall.err" recall_mark
    recall_mark="$(debug_offset "$debug_file")"
    run_turn recall recall 1 "What are the release id, the parser path, and the bug id? Reply with those three only. Do not use tools." "$recall_out" "$recall_err" || failed=1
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
    if ! measured="$(host_prompt_tokens "$db" "$major")"; then
      echo "LIVE_COMPACTION major=$major occupancy=missing-after-recall"
      failed=1
      measured=0
    fi
    max_tokens="$(context_window "$debug_file")"
    if ! reserve="$(compaction_reserve "$measured" "$max_tokens" "$major")"; then
      echo "LIVE_COMPACTION major=$major reserve=unusable measured=$measured window=$max_tokens"
      failed=1
      reserve=1
    fi
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO OPENCODE_COMPACTION_INPUT OPENCODE_COMPACTION_MODEL
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER="$reserve" OPENCODE_COMPACTION_BACKGROUND=0 \
        "$ROOT/scripts/configure-opencode.sh"
      source "$home/env"
    else
      OPENCODE_COMPACTION_RESERVED="$reserve" OPENCODE_COMPACTION_AUTO=1 \
        OPENCODE_COMPACTION_INPUT="$max_tokens" OPENCODE_COMPACTION_MODEL="$model_id" \
        "$ROOT/scripts/configure-opencode.sh"
      source "$home/env-opencode1"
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
    local marker="" prefix
    prefix="$(plugin_marker_prefix "$plugin_root" "$major")"
    marker="$(grep -F -h "$prefix" "$major_dir"/plant-1.err | head -n 1 || true)"
    if [[ -n "$marker" ]]; then
      echo "PLUGIN_LOADED major=$major $(redact "$marker")"
    else
      echo "PLUGIN_LOADED major=$major missing"
      failed=1
    fi
  done
  model_stats_report --jsonl "$home/model-stats.jsonl"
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
  live_compaction_main "$@"
fi
