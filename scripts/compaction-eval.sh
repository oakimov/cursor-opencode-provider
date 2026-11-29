#!/usr/bin/env bash
# Compaction meaning eval. Plants a fixed parser session, forces Cursor's
# summarize_action, and scores the summary plus the answers. Not part of
# isolated-check. Exit non-zero when S4 has no foreign model.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/live-compaction.sh
source "$ROOT/scripts/live-compaction.sh"
SEED="$ROOT/eval/compaction/parser-session.json"
GRADER_DOC="$ROOT/eval/compaction/grader.md"
SCORER="$ROOT/scripts/compaction-eval-score.py"
RUNS="${EVAL_COMPACTION_RUNS:-3}"
MODEL="${OPENCODE_LIVE_MODEL:-cursor/composer-2.5}"

seed_text() {
  python3 - "$SEED" "$1" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
kind, name = sys.argv[2].split(":", 1)
if kind == "turn":
    print(data["turns"][int(name)])
elif kind == "question":
    print(data["questions"][name])
else:
    print(data[name])
PY
}

json_object() {
  python3 - "$1" <<'PY'
import json, re, sys
text = open(sys.argv[1], encoding="utf-8", errors="replace").read()
match = re.search(r"\{.*\}", text, re.S)
if not match:
    raise SystemExit(1)
parsed = json.loads(match.group(0))
json.dump(parsed, sys.stdout)
PY
}

export_summary() {
  local bin="$1"
  local out="$2"
  if [[ "$bin" != "opencode" ]]; then
    return 0
  fi
  local exported
  exported="$(mktemp)"
  if run_deadline 60 "$bin" session export --sanitize --standalone >"$exported" 2>/dev/null; then
    python3 - "$exported" >>"$out" <<'PY'
import json, sys
parts = []
def walk(node, role=None):
    if isinstance(node, dict):
        role = node.get("role") or role
        for key in ("text", "summary"):
            value = node.get(key)
            if isinstance(value, str) and role in ("assistant", "summary"):
                parts.append(value)
        for value in node.values():
            walk(value, role)
    elif isinstance(node, list):
        for item in node:
            walk(item, role)
try:
    walk(json.load(open(sys.argv[1], encoding="utf-8")))
except json.JSONDecodeError:
    pass
print("\n".join(parts))
PY
  fi
  rm -f "$exported"
}

eval_main() {
  if [[ -z "${CURSOR_API_KEY:-}" ]]; then
    echo "EVAL_COMPACTION=skipped"
    echo "CURSOR_API_KEY is unset, so the compaction eval did not run."
    return 0
  fi
  local home="${OPENCODE_EVAL_HOME:-$(mktemp -d "${TMPDIR:-/tmp}/compaction-eval.XXXXXX")}"
  mkdir -p "$home"
  local plugin_root="${OPENCODE_CONFIG_ROOT:-$ROOT}"
  export OPENCODE_CONFIG_ROOT="$plugin_root"
  local grader_model="${OPENCODE_COMPACTION_GRADER_MODEL:-}"
  if [[ -z "$grader_model" ]]; then
    if [[ "$MODEL" == "cursor/composer-2.5" ]]; then
      grader_model="cursor/composer-2.5-fast"
    else
      grader_model="cursor/composer-2.5"
    fi
  fi
  local out="$home/results"
  mkdir -p "$out"
  local failed=0
  local import_unconfigured=0
  if [[ -z "${OPENCODE_EVAL_OTHER_MODEL:-}" || "${OPENCODE_EVAL_OTHER_MODEL}" == cursor/* ]]; then
    import_unconfigured=1
    echo "IMPORT_SCENARIO=unconfigured"
  fi
  local spec major bin
  for spec in "2|opencode" "1|opencode1"; do
    IFS='|' read -r major bin <<<"$spec"
    if ! command -v "$bin" >/dev/null 2>&1; then
      echo "EVAL_COMPACTION major=$major missing=$bin"
      failed=1
      continue
    fi
    local session_home="$home/session-$major"
    local grader_home="$home/grader-$major"
    local major_dir="$home/logs-$major"
    mkdir -p "$session_home" "$grader_home" "$major_dir"
    local debug_file="$major_dir/provider-debug.log"
    : >"$debug_file"
    export CURSOR_PROVIDER_DEBUG=1 CURSOR_PROVIDER_DEBUG_FILE="$debug_file"
    configure_home() {
      local target="$1"
      export OPENCODE_REVIEW_HOME="$target"
      "$ROOT/scripts/configure-opencode.sh"
    }
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$session_home"
      OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$grader_home"
    else
      OPENCODE_COMPACTION_RESERVED=0 OPENCODE_COMPACTION_AUTO=0 configure_home "$session_home"
      OPENCODE_COMPACTION_RESERVED=0 OPENCODE_COMPACTION_AUTO=0 configure_home "$grader_home"
    fi
    local host_version
    host_version="$("$bin" --version 2>/dev/null || true)"
    echo "EVAL_COMPACTION major=$major version=$(redact "$host_version") grader=$grader_model"

    use_session() {
      export OPENCODE_REVIEW_HOME="$session_home"
      # shellcheck disable=SC1091
      if [[ "$major" == "2" ]]; then source "$session_home/env"; else source "$session_home/env-opencode1"; fi
      if [[ "$major" == "1" && -z "${OPENCODE_AUTH_CONTENT:-}" ]]; then
        export OPENCODE_AUTH_CONTENT
        OPENCODE_AUTH_CONTENT="$(python3 -c 'import json,os; print(json.dumps({"cursor":{"type":"api","key":os.environ["CURSOR_API_KEY"]}}))')"
      fi
    }
    use_session

    run_model() {
      local model_id="$1" continue_flag="$2" prompt="$3" stdout="$4" stderr="$5"
      local -a args
      if [[ "$major" == "2" ]]; then
        args=(run --standalone --print-logs --auto --format json --log-level info --model "$model_id")
      else
        args=(run --print-logs --auto --format json --log-level INFO --model "$model_id")
      fi
      [[ "$continue_flag" == "1" ]] && args+=(--continue)
      args+=("$prompt")
      set +e
      run_deadline 300 "$bin" "${args[@]}" >"$stdout" 2>"$stderr"
      local code=$?
      set -e
      cat "$stderr" >>"$debug_file"
      return "$code"
    }

    fresh_session() {
      rm -rf "$session_home/share" "$session_home/state" "$session_home/cache" "$session_home/tmp" \
        "$session_home/opencode1/share" "$session_home/opencode1/state" "$session_home/opencode1/cache"
      unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO
      if [[ "$major" == "2" ]]; then
        OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$session_home"
      else
        OPENCODE_COMPACTION_RESERVED=0 OPENCODE_COMPACTION_AUTO=0 configure_home "$session_home"
      fi
      : >"$debug_file"
      use_session
    }

    set_reserve() {
      local reserve="$1" auto_background="$2"
      unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO
      if [[ "$major" == "2" ]]; then
        OPENCODE_COMPACTION_BUFFER="$reserve" OPENCODE_COMPACTION_BACKGROUND="$auto_background" configure_home "$session_home"
      else
        local auto=0
        [[ "$auto_background" == "1" ]] && auto=1
        OPENCODE_COMPACTION_RESERVED="$reserve" OPENCODE_COMPACTION_AUTO="$auto" configure_home "$session_home"
      fi
      use_session
    }

    compact_once() {
      local summary_path="$1" wire_path="$2"
      local used max_tokens reserve
      if ! read -r used max_tokens < <(last_context "$debug_file"); then
        echo "EVAL_COMPACTION major=$major occupancy=missing" >&2
        return 1
      fi
      reserve=$((max_tokens - used + 1000))
      if [[ "$reserve" -lt 1 ]]; then reserve=1; fi
      if [[ "$reserve" -ge "$max_tokens" ]]; then reserve=$((max_tokens - 1)); fi
      set_reserve "$reserve" 1
      local stdout="$major_dir/compact.out" stderr="$major_dir/compact.err"
      run_model "$MODEL" 1 "Summarize the parser session and keep every identifier." "$stdout" "$stderr" || true
      assistant_text "$stdout" >"$summary_path"
      export_summary "$bin" "$summary_path"
      python3 - "$stderr" "$wire_path" <<'PY'
import json, re, sys
ids = []
template = False
with open(sys.argv[1], errors="replace") as handle:
    for line in handle:
        if "template does not match" in line:
            template = True
        match = re.search(r"summarize: done conversationId=(\S+)", line)
        if match:
            ids.append(match.group(1))
json.dump({"summarize_counts": [1] if len(ids) == 1 else [len(ids)], "conversation_ids": ids or [""], "template_error": template}, open(sys.argv[2], "w"))
PY
      set_reserve 0 0
    }

    ask() {
      local prompt="$1" stdout="$2" stderr="$3"
      run_model "$MODEL" 1 "$prompt" "$stdout" "$stderr"
    }

    grade() {
      local summary="$1" dest="$2"
      local prompt
      prompt="$(cat "$GRADER_DOC")

Summary:
$(cat "$summary")

Reply with the JSON object only."
      export OPENCODE_REVIEW_HOME="$grader_home"
      # shellcheck disable=SC1091
      if [[ "$major" == "2" ]]; then source "$grader_home/env"; else source "$grader_home/env-opencode1"; fi
      local stdout="$major_dir/grade.out" stderr="$major_dir/grade.err"
      local -a args
      if [[ "$major" == "2" ]]; then
        args=(run --standalone --print-logs --auto --format json --log-level error --model "$grader_model")
      else
        args=(run --print-logs --auto --format json --log-level ERROR --model "$grader_model")
      fi
      args+=("$prompt")
      set +e
      run_deadline 300 "$bin" "${args[@]}" >"$stdout" 2>"$stderr"
      set -e
      use_session
      local text
      text="$(mktemp)"
      assistant_text "$stdout" >"$text"
      if ! json_object "$text" >"$dest"; then
        rm -f "$dest"
      fi
      rm -f "$text"
    }

    plant() {
      local model_id="$1" index=0 text
      for index in 0 1 2; do
        text="$(seed_text "turn:$index")"
        local flag=0
        [[ "$index" -gt 0 ]] && flag=1
        run_model "$model_id" "$flag" "$text" "$major_dir/plant-$index.out" "$major_dir/plant-$index.err"
      done
    }

    one_run() {
      local scenario="$1" run_dir="$2" plant_model="$3"
      mkdir -p "$run_dir"
      fresh_session
      plant "$plant_model"
      if [[ "$scenario" == "s4" ]]; then
        compact_once "$run_dir/summary.txt" "$run_dir/wire.json"
        ask "$(seed_text question:q1)" "$major_dir/q1.out" "$major_dir/q1.err"
        assistant_text "$major_dir/q1.out" >"$run_dir/q1.txt"
      elif [[ "$scenario" == "s2" ]]; then
        compact_once "$run_dir/summary.txt" "$run_dir/wire.json"
        ask "$(seed_text contradiction)" "$major_dir/reply.out" "$major_dir/reply.err"
        assistant_text "$major_dir/reply.out" >"$run_dir/reply.txt"
      elif [[ "$scenario" == "s3" ]]; then
        compact_once "$run_dir/summary-a.txt" "$run_dir/wire-a.json"
        ask "$(seed_text question:q1)" "$major_dir/q1a.out" "$major_dir/q1a.err"
        assistant_text "$major_dir/q1a.out" >"$run_dir/q1-before.txt"
        compact_once "$run_dir/summary-b.txt" "$run_dir/wire-b.json"
        ask "$(seed_text question:q1)" "$major_dir/q1b.out" "$major_dir/q1b.err"
        assistant_text "$major_dir/q1b.out" >"$run_dir/q1-after.txt"
        cat "$run_dir/summary-a.txt" "$run_dir/summary-b.txt" >"$run_dir/summary.txt"
        python3 - "$run_dir/wire-a.json" "$run_dir/wire-b.json" "$run_dir/wire.json" <<'PY'
import json, sys
first, second = json.load(open(sys.argv[1])), json.load(open(sys.argv[2]))
json.dump({
    "summarize_counts": first["summarize_counts"] + second["summarize_counts"],
    "conversation_ids": first["conversation_ids"] + second["conversation_ids"],
    "template_error": bool(first["template_error"] or second["template_error"]),
}, open(sys.argv[3], "w"))
PY
      else
        compact_once "$run_dir/summary.txt" "$run_dir/wire.json"
        ask "$(seed_text question:q1)" "$major_dir/q1.out" "$major_dir/q1.err"
        ask "$(seed_text question:q2)" "$major_dir/q2.out" "$major_dir/q2.err"
        ask "$(seed_text question:q3)" "$major_dir/q3.out" "$major_dir/q3.err"
        assistant_text "$major_dir/q1.out" >"$run_dir/q1.txt"
        assistant_text "$major_dir/q2.out" >"$run_dir/q2.txt"
        assistant_text "$major_dir/q3.out" >"$run_dir/q3.txt"
      fi
      grade "$run_dir/summary.txt" "$run_dir/grader.json" || true
    }

    local scenario run_index
    for scenario in s1 s2 s3; do
      local scenario_dir="$out/major-$major/$scenario"
      mkdir -p "$scenario_dir"
      for run_index in $(seq 1 "$RUNS"); do
        echo "EVAL_COMPACTION major=$major scenario=$scenario run=$run_index"
        one_run "$scenario" "$scenario_dir/run-$run_index" "$MODEL" || failed=1
      done
      python3 "$SCORER" score "$scenario" "$major" "$scenario_dir" || failed=1
    done
    if [[ "$import_unconfigured" -eq 0 ]]; then
      local scenario_dir="$out/major-$major/s4"
      mkdir -p "$scenario_dir"
      for run_index in $(seq 1 "$RUNS"); do
        echo "EVAL_COMPACTION major=$major scenario=s4 run=$run_index"
        one_run s4 "$scenario_dir/run-$run_index" "$OPENCODE_EVAL_OTHER_MODEL" || failed=1
      done
      python3 "$SCORER" score s4 "$major" "$scenario_dir" || failed=1
    fi
  done
  if [[ "$import_unconfigured" -eq 1 || "$failed" -ne 0 ]]; then
    echo "EVAL_COMPACTION=failed"
    return 1
  fi
  echo "EVAL_COMPACTION=passed"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  eval_main "$@"
fi
