#!/usr/bin/env bash
# Compaction meaning eval. Plants a fixed parser session, forces Cursor's
# summarize_action, and scores the summary plus the answers. Not part of
# isolated-check.
# OPENCODE_LIVE_MODEL defaults to cursor/default (Cursor Auto).
# OPENCODE_EVAL_OTHER_MODEL defaults to cursor/composer-2.5, so S4 runs
# without extra config. OPENCODE_COMPACTION_GRADER_MODEL defaults to
# cursor/grok-4.7. The grader and the S4 model must not be the model under
# test. A provider prefix or a # or @ variant is the same model. A catalog
# wire id for cursor/default is reported; the same wire id is a rejection.
# An alias claimed by two models is ambiguous and is not a match.
# An unavailable catalog is reported and is not treated as a match.
# Exit non-zero when that collision happens or a scenario fails.
set -euo pipefail
export PYTHONDONTWRITEBYTECODE=1

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/live-compaction.sh
source "$ROOT/scripts/live-compaction.sh"
SEED="$ROOT/eval/compaction/parser-session.json"
GRADER_DOC="$ROOT/eval/compaction/grader.md"
SCORER="$ROOT/scripts/compaction-eval-score.py"
MODELS="$ROOT/scripts/compaction-eval-models.py"
TOKENS="$ROOT/scripts/eval-tokens.py"
RUNS="${EVAL_COMPACTION_RUNS:-3}"
MODEL="${OPENCODE_LIVE_MODEL:-cursor/default}"

seed_text() {
  python3 - "$SEED" "$1" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
spec = sys.argv[2]
kind, _, name = spec.partition(":")
if kind == "turn":
    print(data["turns"][int(name)])
elif kind == "question":
    print(data["questions"][name])
else:
    print(data[kind])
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

eval_main() {
  if [[ "$RUNS" != "3" ]]; then
    echo "EVAL_COMPACTION_RUNS must be 3." >&2
    return 2
  fi
  if [[ -z "${CURSOR_API_KEY:-}" ]]; then
    echo "EVAL_COMPACTION=skipped"
    echo "CURSOR_API_KEY is unset, so the compaction eval did not run."
    return 0
  fi
  # An empty catalog, or a one-step agent (toolChoice none), is an ephemeral
  # turn and the next compact mints a new conversation. Keep the ordinary
  # tool catalog. The run directory is empty, so the seed file is not on disk.
  unset OPENCODE_COMPACTION_DENY_TOOLS
  # Keep the tool catalog (an empty one is an ephemeral turn). The prompt only
  # stops the post-compact continue turn from walking the workspace.
  export OPENCODE_COMPACTION_AGENT_PROMPT="Do not call tools. Answer from the conversation in one short message."
  # The grader and the S4 model may be cursor/ models. Each must be a
  # different model from the one under test. Check before any home is created.
  # EVAL_COMPACTION_CATALOG is a slim AvailableModels file. A present host
  # binary loads the live catalog instead. cursor/default's serverModelName
  # is reported. The same wire id is rejected. No catalog means the route is
  # unknown, which is not a match.
  local grader_model="${OPENCODE_COMPACTION_GRADER_MODEL:-cursor/grok-4.7}"
  local other_model="${OPENCODE_EVAL_OTHER_MODEL:-cursor/composer-2.5}"
  local majors="${EVAL_COMPACTION_MAJORS:-2|opencode 1|opencode1}"
  local host_ready=0
  local spec major bin
  for spec in $majors; do
    IFS='|' read -r major bin <<<"$spec"
    if command -v "$bin" >/dev/null 2>&1; then
      host_ready=1
    fi
  done
  local catalog="" catalog_owned="" catalog_err="" compare_status=0
  if [[ -n "${EVAL_COMPACTION_CATALOG:-}" ]]; then
    catalog="$EVAL_COMPACTION_CATALOG"
  elif [[ "$host_ready" -eq 1 ]]; then
    catalog_owned="$(mktemp "${TMPDIR:-/tmp}/eval-catalog.XXXXXX")"
    catalog_err="$(mktemp "${TMPDIR:-/tmp}/eval-catalog-err.XXXXXX")"
    set +e
    bun "$ROOT/scripts/fetch-eval-catalog.mjs" >"$catalog_owned" 2>"$catalog_err"
    compare_status=$?
    set -e
    if [[ "$compare_status" -eq 0 ]]; then
      catalog="$catalog_owned"
    else
      if [[ -n "${CURSOR_API_KEY:-}" ]] && grep -F -q -- "$CURSOR_API_KEY" "$catalog_err"; then
        echo "EVAL_COMPACTION default-wire=unknown catalog=unavailable"
      else
        local catalog_reason
        catalog_reason="$(tr '\n' ' ' <"$catalog_err" | cut -c1-160)"
        echo "EVAL_COMPACTION default-wire=unknown catalog=unavailable reason=${catalog_reason}"
      fi
      rm -f "$catalog_owned"
      catalog_owned=""
    fi
    rm -f "$catalog_err"
    catalog_err=""
    compare_status=0
  fi
  set +e
  if [[ -n "$catalog" ]]; then
    python3 "$MODELS" compare --live "$MODEL" --grader "$grader_model" --other "$other_model" --catalog "$catalog"
  else
    python3 "$MODELS" compare --live "$MODEL" --grader "$grader_model" --other "$other_model"
  fi
  compare_status=$?
  set -e
  if [[ -n "$catalog_owned" ]]; then
    rm -f "$catalog_owned"
    catalog_owned=""
  fi
  if [[ "$compare_status" -ne 0 ]]; then
    return "$compare_status"
  fi
  unset COMPACTION_OWNED_HOME
  local home
  if [[ -n "${OPENCODE_EVAL_HOME:-}" ]]; then
    home="$OPENCODE_EVAL_HOME"
  else
    home="$(mktemp -d "${TMPDIR:-/tmp}/compaction-eval.XXXXXX")"
    COMPACTION_OWNED_HOME="$home"
  fi
  trap release_owned_home EXIT
  trap 'exit 143' INT
  trap 'exit 143' TERM
  mkdir -p "$home"
  local plugin_root="${OPENCODE_CONFIG_ROOT:-$ROOT}"
  export OPENCODE_CONFIG_ROOT="$plugin_root"
  local out="$home/results"
  mkdir -p "$out"
  local failed=0
  for spec in $majors; do
    IFS='|' read -r major bin <<<"$spec"
    if ! command -v "$bin" >/dev/null 2>&1; then
      echo "EVAL_COMPACTION major=$major missing=$bin"
      failed=1
      continue
    fi
    local session_home="$home/session-$major"
    local grader_home="$home/grader-$major"
    local grader_work="$grader_home/work"
    local major_dir="$home/logs-$major"
    local work_dir="$session_home/tmp/work"
    mkdir -p "$session_home" "$grader_home" "$grader_work" "$major_dir" "$work_dir"
    local debug_file="$major_dir/provider-debug.log"
    : >"$debug_file"
    export CURSOR_PROVIDER_DEBUG=1 CURSOR_PROVIDER_DEBUG_FILE="$debug_file"
    configure_home() {
      local target="$1"
      export OPENCODE_REVIEW_HOME="$target"
      "$ROOT/scripts/configure-opencode.sh"
    }
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO OPENCODE_COMPACTION_INPUT OPENCODE_COMPACTION_MODEL
    if [[ "$major" == "2" ]]; then
      OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$session_home"
      OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$grader_home"
    else
      OPENCODE_COMPACTION_RESERVED=0 OPENCODE_COMPACTION_AUTO=0 configure_home "$session_home"
      OPENCODE_COMPACTION_RESERVED=0 OPENCODE_COMPACTION_AUTO=0 configure_home "$grader_home"
    fi
    # Grade at temperature 0. The model under test keeps its own sampling.
    python3 - "$grader_home" <<'PY'
import json, pathlib, sys
home = pathlib.Path(sys.argv[1])
for rel, key in (("config/opencode2/opencode.json", "agents"), ("config/opencode1/opencode.json", "agent")):
    path = home / rel
    if not path.is_file():
        continue
    config = json.loads(path.read_text(encoding="utf-8"))
    parent = config.setdefault(key, {})
    build = parent.setdefault("build", {})
    if not isinstance(build, dict):
        build = {}
        parent["build"] = build
    build["temperature"] = 0
    if key == "agent":
        build.setdefault("mode", "primary")
    path.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
PY
    local host_version
    host_version="$("$bin" --version 2>/dev/null || true)"
    echo "EVAL_COMPACTION major=$major version=$(redact "$host_version") live=$MODEL other=$other_model grader=$grader_model"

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
      # Empty directory: the seed card and this repo are not readable as the answer key.
      (cd "$work_dir" && run_deadline 300 "$bin" "${args[@]}" >"$stdout" 2>"$stderr")
      local code=$?
      set -e
      cat "$stderr" >>"$debug_file"
      return "$code"
    }

    stop_tree() {
      local pid="$1" child
      for child in $(pgrep -P "$pid" 2>/dev/null || true); do
        stop_tree "$child"
      done
      kill -TERM "$pid" 2>/dev/null || true
    }

    # Stop the host once Cursor has written one summary. The host's
    # continue-the-task turn otherwise calls tools, crosses the ceiling, and
    # summarizes again on a new conversation.
    run_until_summarize() {
      local model_id="$1" prompt="$2" stdout="$3" stderr="$4" mark="$5"
      local -a args
      if [[ "$major" == "2" ]]; then
        args=(run --standalone --print-logs --auto --format json --log-level info --model "$model_id")
      else
        args=(run --print-logs --auto --format json --log-level INFO --model "$model_id")
      fi
      args+=(--continue "$prompt")
      set +e
      (cd "$work_dir" && run_deadline 300 "$bin" "${args[@]}" >"$stdout" 2>"$stderr") &
      local pid=$!
      local seen=0 i
      for i in $(seq 1 300); do
        if [[ -f "$debug_file" ]] && tail -c +"$((mark + 1))" "$debug_file" 2>/dev/null | grep -q "summarize: done "; then
          seen=1
          break
        fi
        if ! kill -0 "$pid" 2>/dev/null; then
          break
        fi
        sleep 0.5
      done
      if [[ "$seen" -eq 1 ]]; then
        sleep 0.5
        stop_tree "$pid"
      fi
      wait "$pid" || true
      set -e
      cat "$stderr" >>"$debug_file" || true
    }

    fresh_session() {
      rm -rf "$session_home/share" "$session_home/state" "$session_home/cache" "$session_home/tmp" \
        "$session_home/opencode1/share" "$session_home/opencode1/state" "$session_home/opencode1/cache"
      # Plants keep tool execution allowed so the prompt grows. The overflow
      # turn denies it, after this measurement.
      unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO OPENCODE_COMPACTION_INPUT OPENCODE_COMPACTION_MODEL OPENCODE_COMPACTION_DENY_TOOLS
      if [[ "$major" == "2" ]]; then
        OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$session_home"
      else
        OPENCODE_COMPACTION_RESERVED=0 OPENCODE_COMPACTION_AUTO=0 configure_home "$session_home"
      fi
      : >"$debug_file"
      mkdir -p "$work_dir"
      use_session
    }

    set_reserve() {
      local reserve="$1" auto_background="$2" input_limit="${3:-0}"
      unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_RESERVED OPENCODE_COMPACTION_AUTO OPENCODE_COMPACTION_INPUT OPENCODE_COMPACTION_MODEL
      # Tool execution stays denied after the plants. The definitions remain,
      # and a continue-the-task turn cannot read the workspace or grow back
      # over the ceiling.
      export OPENCODE_COMPACTION_DENY_TOOLS=1
      if [[ "$major" == "2" ]]; then
        # background stays off. A precomputed summary would be a second summarize_action.
        OPENCODE_COMPACTION_BUFFER="$reserve" OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$session_home"
      else
        local auto=0
        [[ "$auto_background" == "1" ]] && auto=1
        if [[ "$input_limit" -gt 0 ]]; then
          OPENCODE_COMPACTION_INPUT="$input_limit" OPENCODE_COMPACTION_MODEL="${MODEL#cursor/}" \
            OPENCODE_COMPACTION_RESERVED="$reserve" OPENCODE_COMPACTION_AUTO="$auto" configure_home "$session_home"
        else
          OPENCODE_COMPACTION_RESERVED="$reserve" OPENCODE_COMPACTION_AUTO="$auto" configure_home "$session_home"
        fi
      fi
      use_session
    }

    compact_once() {
      local summary_path="$1" wire_path="$2" call_name="${3:-compact}"
      local measured max_tokens reserve
      local db="${XDG_DATA_HOME}/opencode/opencode.db"
      if ! measured="$(host_prompt_tokens "$db" "$major")"; then
        echo "EVAL_COMPACTION major=$major occupancy=missing" >&2
        return 1
      fi
      max_tokens="$(context_window "$debug_file")"
      if ! reserve="$(compaction_reserve "$measured" "$max_tokens" "$major")"; then
        echo "EVAL_COMPACTION major=$major reserve=unusable measured=$measured window=$max_tokens" >&2
        return 1
      fi
      echo "EVAL_COMPACTION major=$major occupancy=$measured/$max_tokens reserve=$reserve"
      set_reserve "$reserve" 1 "$max_tokens"
      local stdout="$major_dir/compact.out" stderr="$major_dir/compact.err" mark
      mark="$(debug_offset "$debug_file")"
      run_until_summarize "$MODEL" "Summarize the parser session and keep every identifier. Do not use tools." "$stdout" "$stderr" "$mark"
      record_call compact "$MODEL" "$call_name" "$stdout"
      # summary_path is Cursor's compaction summary only. A missing read fails the run.
      if ! host_compaction_summary "$db" "$major" >"$summary_path"; then
        echo "EVAL_COMPACTION major=$major summary=missing" >&2
        return 1
      fi
      if [[ ! -s "$summary_path" ]]; then
        echo "EVAL_COMPACTION major=$major summary=missing" >&2
        return 1
      fi
      python3 - "$debug_file" "$mark" "$stderr" "$wire_path" <<'PY'
import json, re, sys
debug_path, offset, stderr_path, wire_path = sys.argv[1:]
with open(debug_path, errors="replace") as handle:
    handle.seek(int(offset))
    debug = handle.read()
stderr = open(stderr_path, errors="replace").read()
ids = re.findall(r"summarize: done conversationId=(\S+)", debug)
template = "did not match the required template" in debug or "did not match the required template" in stderr
json.dump(
    {"summarize_counts": [len(ids)], "conversation_ids": ids or [""], "template_error": template},
    open(wire_path, "w"),
)
PY
      set_reserve 0 0
    }

    record_call() {
      local role="$1" model_id="$2" call="$3" stdout="$4"
      PYTHONDONTWRITEBYTECODE=1 python3 "$TOKENS" record \
        --jsonl "$TOKEN_JSONL" \
        --stdout "$stdout" \
        --role "$role" \
        --model "$model_id" \
        --call "$call" \
        --major "$TOKEN_MAJOR" \
        --scenario "$TOKEN_SCENARIO" \
        --run "$TOKEN_RUN"
    }

    ask() {
      local prompt="$1" stdout="$2" stderr="$3" call_name="${4:-follow-up}"
      local status=0
      set +e
      run_model "$MODEL" 1 "$prompt" "$stdout" "$stderr"
      status=$?
      set -e
      record_call follow-up "$MODEL" "$call_name" "$stdout"
      return "$status"
    }

    grade() {
      local summary="$1" dest="$2"
      local prompt
      prompt="$(cat "$GRADER_DOC")

Summary:
$(cat "$summary")

Reply with the JSON object only."
      local stdout="$major_dir/grade.out" stderr="$major_dir/grade.err"
      local -a args
      if [[ "$major" == "2" ]]; then
        args=(run --standalone --print-logs --auto --format json --log-level error --model "$grader_model")
      else
        args=(run --print-logs --auto --format json --log-level ERROR --model "$grader_model")
      fi
      args+=("$prompt")
      local attempt text
      # Temperature 0 lives only in the grader home. A free-limit retry must
      # load that home again; use_session points XDG back at the session.
      # The grader's data root and working directory are its own. It does not
      # continue the conversation under test.
      for attempt in 1 2; do
        export OPENCODE_REVIEW_HOME="$grader_home"
        # shellcheck disable=SC1091
        if [[ "$major" == "2" ]]; then source "$grader_home/env"; else source "$grader_home/env-opencode1"; fi
        set +e
        (cd "$grader_work" && run_deadline 300 "$bin" "${args[@]}" >"$stdout" 2>"$stderr")
        set -e
        record_call grader "$grader_model" "grader-$attempt" "$stdout"
        text="$(mktemp)"
        assistant_text "$stdout" >"$text"
        if json_object "$text" >"$dest"; then
          rm -f "$text"
          use_session
          return 0
        fi
        rm -f "$text" "$dest"
        if [[ "$attempt" -eq 1 ]] && grep -q "Free usage limit" "$stderr"; then
          echo "EVAL_COMPACTION grader=retry reason=free-limit"
          sleep 20
          continue
        fi
        break
      done
      use_session
      return 0
    }

    plant() {
      local model_id="$1" index=0 text status=0
      for index in 0 1 2; do
        text="$(seed_text "turn:$index") Reply with ACK only. Do not use tools."
        local flag=0
        [[ "$index" -gt 0 ]] && flag=1
        local stdout="$major_dir/plant-$index.out"
        set +e
        run_model "$model_id" "$flag" "$text" "$stdout" "$major_dir/plant-$index.err"
        status=$?
        set -e
        record_call plant "$model_id" "plant-$index" "$stdout"
        if [[ "$status" -ne 0 ]]; then
          return "$status"
        fi
      done
    }

    token_report() {
      PYTHONDONTWRITEBYTECODE=1 python3 "$TOKENS" report \
        --jsonl "$TOKEN_JSONL" --scopes run \
        --major "$TOKEN_MAJOR" --scenario "$TOKEN_SCENARIO" --run "$TOKEN_RUN"
    }

    one_run() {
      local scenario="$1" run_dir="$2" plant_model="$3" run_index="$4"
      mkdir -p "$run_dir"
      TOKEN_JSONL="$run_dir/tokens.jsonl"
      TOKEN_MAJOR="$major"
      TOKEN_SCENARIO="$scenario"
      TOKEN_RUN="$run_index"
      : >"$TOKEN_JSONL"
      local status=0
      one_run_work "$scenario" "$run_dir" "$plant_model" || status=$?
      token_report || status=$?
      return "$status"
    }

    one_run_work() {
      local scenario="$1" run_dir="$2" plant_model="$3"
      fresh_session
      plant "$plant_model"
      if [[ "$scenario" == "s4" ]]; then
        compact_once "$run_dir/summary.txt" "$run_dir/wire.json" compact
        ask "$(seed_text question:q1) Do not use tools." "$major_dir/q1.out" "$major_dir/q1.err" q1
        assistant_text "$major_dir/q1.out" >"$run_dir/q1.txt"
      elif [[ "$scenario" == "s2" ]]; then
        compact_once "$run_dir/summary.txt" "$run_dir/wire.json" compact
        ask "$(seed_text contradiction) Do not use tools." "$major_dir/reply.out" "$major_dir/reply.err" reply
        assistant_text "$major_dir/reply.out" >"$run_dir/reply.txt"
      elif [[ "$scenario" == "s3" ]]; then
        compact_once "$run_dir/summary-a.txt" "$run_dir/wire-a.json" compact-a
        ask "$(seed_text question:q1) Do not use tools." "$major_dir/q1a.out" "$major_dir/q1a.err" q1-before
        assistant_text "$major_dir/q1a.out" >"$run_dir/q1-before.txt"
        compact_once "$run_dir/summary-b.txt" "$run_dir/wire-b.json" compact-b
        ask "$(seed_text question:q1) Do not use tools." "$major_dir/q1b.out" "$major_dir/q1b.err" q1-after
        assistant_text "$major_dir/q1b.out" >"$run_dir/q1-after.txt"
        if [[ ! -s "$run_dir/summary-b.txt" ]]; then
          echo "EVAL_COMPACTION major=$major summary=missing" >&2
          return 1
        fi
        cp "$run_dir/summary-b.txt" "$run_dir/summary.txt"
        if [[ ! -f "$run_dir/wire-a.json" || ! -f "$run_dir/wire-b.json" ]]; then
          printf '%s\n' '{"summarize_counts":[],"conversation_ids":[""],"template_error":false}' >"$run_dir/wire.json"
        else
        python3 - "$run_dir/wire-a.json" "$run_dir/wire-b.json" "$run_dir/wire.json" <<'PY'
import json, sys
first, second = json.load(open(sys.argv[1])), json.load(open(sys.argv[2]))
json.dump({
    "summarize_counts": first["summarize_counts"] + second["summarize_counts"],
    "conversation_ids": first["conversation_ids"] + second["conversation_ids"],
    "template_error": bool(first["template_error"] or second["template_error"]),
}, open(sys.argv[3], "w"))
PY
        fi
      else
        compact_once "$run_dir/summary.txt" "$run_dir/wire.json" compact
        ask "$(seed_text question:q1) Do not use tools." "$major_dir/q1.out" "$major_dir/q1.err" q1
        ask "$(seed_text question:q2) Do not use tools." "$major_dir/q2.out" "$major_dir/q2.err" q2
        ask "$(seed_text question:q3) Do not use tools." "$major_dir/q3.out" "$major_dir/q3.err" q3
        assistant_text "$major_dir/q1.out" >"$run_dir/q1.txt"
        assistant_text "$major_dir/q2.out" >"$run_dir/q2.txt"
        assistant_text "$major_dir/q3.out" >"$run_dir/q3.txt"
      fi
      local graded="$run_dir/summary.txt"
      if [[ "$scenario" == "s3" ]]; then
        graded="$run_dir/summary-b.txt"
      fi
      if [[ ! -s "$graded" ]]; then
        echo "EVAL_COMPACTION major=$major summary=missing" >&2
        return 1
      fi
      grade "$graded" "$run_dir/grader.json" || true
    }

    local scenario run_index
    local scenarios="${EVAL_COMPACTION_SCENARIOS:-s1 s2 s3}"
    for scenario in $scenarios; do
      local scenario_dir="$out/major-$major/$scenario"
      mkdir -p "$scenario_dir"
      for run_index in $(seq 1 "$RUNS"); do
        echo "EVAL_COMPACTION major=$major scenario=$scenario run=$run_index"
        one_run "$scenario" "$scenario_dir/run-$run_index" "$MODEL" "$run_index" || failed=1
      done
      python3 "$SCORER" score "$scenario" "$major" "$scenario_dir" || failed=1
    done
    local scenario_dir="$out/major-$major/s4"
    mkdir -p "$scenario_dir"
    for run_index in $(seq 1 "$RUNS"); do
      echo "EVAL_COMPACTION major=$major scenario=s4 run=$run_index"
      one_run s4 "$scenario_dir/run-$run_index" "$other_model" "$run_index" || failed=1
    done
    python3 "$SCORER" score s4 "$major" "$scenario_dir" || failed=1
  done
  if [[ -d "$out" ]]; then
    PYTHONDONTWRITEBYTECODE=1 python3 "$TOKENS" report --root "$out" --scopes scenario,major,grader,total || failed=1
  fi
  if [[ "$failed" -ne 0 ]]; then
    echo "EVAL_COMPACTION=failed"
    return 1
  fi
  echo "EVAL_COMPACTION=passed"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  eval_main "$@"
fi
