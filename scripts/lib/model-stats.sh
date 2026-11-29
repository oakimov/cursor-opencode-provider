#!/usr/bin/env bash
# Shared recorder for harness scripts that run OpenCode against a model.
# Source this file. It does not start a model.
# model_stats_record forwards to scripts/lib/model-stats.py record.
# model_stats_report prints per-call JSONL, subtotals, and the final total.
# model_stats_wait_finish waits until stdout gains a step_finish line.

if [[ -z "${MODEL_STATS_PY:-}" ]]; then
  MODEL_STATS_PY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/model-stats.py"
fi

model_stats_record() {
  PYTHONDONTWRITEBYTECODE=1 python3 "$MODEL_STATS_PY" record "$@"
}

model_stats_report() {
  PYTHONDONTWRITEBYTECODE=1 python3 "$MODEL_STATS_PY" report "$@"
}

model_stats_finish_count() {
  PYTHONDONTWRITEBYTECODE=1 python3 "$MODEL_STATS_PY" finish-count --stdout "$1"
}

# Exit 0 when stdout gains a step_finish event, or 1 at exit or timeout.
model_stats_wait_finish() {
  PYTHONDONTWRITEBYTECODE=1 python3 "$MODEL_STATS_PY" wait-finish \
    --stdout "$1" --before "$2" --seconds "$3" --pid "${4:-0}"
}
