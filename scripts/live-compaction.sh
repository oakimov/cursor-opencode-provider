#!/usr/bin/env bash
# Force one Cursor compaction on OpenCode 2.x and 1.x, recall three planted
# tokens, then force a second compaction on the same conversation.
# Exit 0 with LIVE_COMPACTION=skipped when CURSOR_API_KEY is unset.
# Never print the key or OPENCODE_AUTH_CONTENT.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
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

last_context() {
  python3 - "$1" <<'PY'
import re, sys
used = max_tokens = None
with open(sys.argv[1], errors="replace") as handle:
    for line in handle:
        match = re.search(r"context=(\d+)/(\d+)", line)
        if match:
            used, max_tokens = int(match.group(1)), int(match.group(2))
if used is None:
    raise SystemExit(1)
print(f"{used} {max_tokens}")
PY
}

summarize_ids() {
  python3 - "$1" <<'PY'
import re, sys
ids = []
with open(sys.argv[1], errors="replace") as handle:
    for line in handle:
        match = re.search(r"summarize: done conversationId=(\S+)", line)
        if match:
            ids.append(match.group(1))
print("\n".join(ids))
PY
}

live_compaction_main() {
  if [[ -z "${CURSOR_API_KEY:-}" ]]; then
    echo "LIVE_COMPACTION=skipped"
    echo "CURSOR_API_KEY is unset, so the live compaction test did not run."
    return 0
  fi
  local model="${OPENCODE_LIVE_MODEL:-cursor/composer-2.5}"
  local home="${OPENCODE_REVIEW_HOME:-$(mktemp -d "${TMPDIR:-/tmp}/live-compaction.XXXXXX")}"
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
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO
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
      local continue_flag="$1"
      local prompt="$2"
      local stdout="$3"
      local stderr="$4"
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
      cat "$stderr" >>"$debug_file"
      local inits
      inits="$(grep -c 'CURSOR_REVIEW_PLUGIN_INIT count=1' "$stderr" || true)"
      echo "PLUGIN_INIT_COUNT major=$major count=${inits:-0}"
      if [[ "${inits:-0}" -ne 1 ]]; then
        echo "LIVE_COMPACTION major=$major init-count=${inits:-0}"
        return 1
      fi
      if grep -q 'template does not match' "$stderr" "$stdout"; then
        echo "LIVE_COMPACTION major=$major template-mismatch"
        return 1
      fi
      return "$code"
    }

    local turn=0
    plant() {
      turn=$((turn + 1))
      local stdout="$major_dir/plant-$turn.out"
      local stderr="$major_dir/plant-$turn.err"
      local flag=0
      [[ "$turn" -gt 1 ]] && flag=1
      run_turn "$flag" "$1" "$stdout" "$stderr"
    }
    plant "Release REL-2041 owns the parser." || failed=1
    plant "The parser lives in src/parser.ts." || failed=1
    plant "BUG-17 is still open." || failed=1
    if grep -q 'summarize: done' "$major_dir"/plant-*.err; then
      echo "LIVE_COMPACTION major=$major compacted during planting"
      failed=1
    fi
    local used max_tokens reserve
    if ! read -r used max_tokens < <(last_context "$debug_file"); then
      used=0
      max_tokens=200000
      echo "LIVE_COMPACTION major=$major occupancy=missing fallback=$used/$max_tokens"
    fi
    reserve=$((max_tokens - used + 1000))
    if [[ "$reserve" -lt 1 ]]; then reserve=1; fi
    if [[ "$reserve" -ge "$max_tokens" ]]; then reserve=$((max_tokens - 1)); fi
    echo "LIVE_COMPACTION major=$major occupancy=$used/$max_tokens reserve=$reserve"
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER="$reserve" OPENCODE_COMPACTION_BACKGROUND=0 \
        "$ROOT/scripts/configure-opencode.sh"
      # shellcheck disable=SC1091
      source "$home/env"
    else
      OPENCODE_COMPACTION_RESERVED="$reserve" OPENCODE_COMPACTION_AUTO=1 \
        "$ROOT/scripts/configure-opencode.sh"
      # shellcheck disable=SC1091
      source "$home/env-opencode1"
    fi
    local filler_out="$major_dir/filler.out" filler_err="$major_dir/filler.err"
    run_turn 1 "Note that the parser facts above still stand." "$filler_out" "$filler_err" || failed=1
    local ids
    ids="$(summarize_ids "$filler_err" || true)"
    local count
    count="$(printf '%s\n' "$ids" | grep -c . || true)"
    local conversation
    conversation="$(printf '%s\n' "$ids" | head -n 1)"
    echo "LIVE_COMPACTION major=$major summarize_count=$count conversation=$conversation"
    if [[ "$count" -ne 1 || -z "$conversation" ]]; then
      failed=1
    fi
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 \
        "$ROOT/scripts/configure-opencode.sh"
      source "$home/env"
    else
      OPENCODE_COMPACTION_RESERVED=0 OPENCODE_COMPACTION_AUTO=0 \
        "$ROOT/scripts/configure-opencode.sh"
      source "$home/env-opencode1"
    fi
    local recall_out="$major_dir/recall.out" recall_err="$major_dir/recall.err"
    run_turn 1 "What are the release id, the parser path, and the bug id? Reply with those three only." "$recall_out" "$recall_err" || failed=1
    if grep -q 'summarize: done' "$recall_err"; then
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
    if ! read -r used max_tokens < <(last_context "$debug_file"); then
      echo "LIVE_COMPACTION major=$major occupancy=missing-after-recall"
      failed=1
      used=0
      max_tokens=200000
    fi
    reserve=$((max_tokens - used + 1000))
    if [[ "$reserve" -lt 1 ]]; then reserve=1; fi
    if [[ "$reserve" -ge "$max_tokens" ]]; then reserve=$((max_tokens - 1)); fi
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER="$reserve" OPENCODE_COMPACTION_BACKGROUND=0 \
        "$ROOT/scripts/configure-opencode.sh"
      source "$home/env"
    else
      OPENCODE_COMPACTION_RESERVED="$reserve" OPENCODE_COMPACTION_AUTO=1 \
        "$ROOT/scripts/configure-opencode.sh"
      source "$home/env-opencode1"
    fi
    local second_out="$major_dir/second.out" second_err="$major_dir/second.err"
    run_turn 1 "Keep the same parser facts." "$second_out" "$second_err" || failed=1
    local second_ids
    second_ids="$(summarize_ids "$second_err" || true)"
    local second_count second_conversation
    second_count="$(printf '%s\n' "$second_ids" | grep -c . || true)"
    second_conversation="$(printf '%s\n' "$second_ids" | head -n 1)"
    echo "LIVE_COMPACTION major=$major second_summarize_count=$second_count conversation=$second_conversation"
    if [[ "$second_count" -ne 1 || "$second_conversation" != "$conversation" ]]; then
      echo "LIVE_COMPACTION major=$major conversation-changed"
      failed=1
    fi
    if [[ "$major" == "1" ]]; then
      if grep -q "CURSOR_REVIEW_PLUGIN path=${plugin_root}/dist/plugin.js" "$major_dir"/*.err; then
        echo "PLUGIN_LOADED major=1 path=${plugin_root}/dist/plugin.js"
      else
        echo "PLUGIN_LOADED major=1 missing"
        failed=1
      fi
    fi
  done
  if [[ "$failed" -ne 0 ]]; then
    echo "LIVE_COMPACTION=failed"
    return 1
  fi
  echo "LIVE_COMPACTION=passed"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  live_compaction_main "$@"
fi
