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

# Lines, so a step_finish event that also carries part type step-finish counts once.
model_stats_finish_count() {
  local stdout="$1" count=0
  if [[ -f "$stdout" ]]; then
    count="$(grep -c -E '"step_finish"|"step-finish"' "$stdout" 2>/dev/null || true)"
  fi
  if [[ -z "${count}" ]]; then
    count=0
  fi
  printf '%s\n' "$count"
}

# Exit 0 once stdout has more step_finish lines than `before`, or the process
# has exited with that line already written. Exit 1 when `seconds` elapses.
model_stats_wait_finish() {
  local stdout="$1" before="$2" seconds="$3" pid="${4:-}"
  PYTHONDONTWRITEBYTECODE=1 python3 - "$stdout" "$before" "$seconds" "$pid" <<'PY'
import os, sys, time
path, before_text, seconds_text, pid = sys.argv[1:]
try:
    before = int(before_text or "0")
except ValueError:
    before = 0
try:
    seconds = float(seconds_text or "0")
except ValueError:
    seconds = 0
deadline = time.time() + max(0.0, seconds)

def finish_count():
    try:
        handle = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return 0
    count = 0
    for line in handle:
        if "step_finish" in line or "step-finish" in line:
            count += 1
    return count

def running():
    if not pid:
        return True
    try:
        os.kill(int(pid), 0)
    except (OSError, ValueError):
        return False
    return True

while True:
    if finish_count() > before:
        raise SystemExit(0)
    if not running() or time.time() >= deadline:
        raise SystemExit(0 if finish_count() > before else 1)
    time.sleep(0.2)
PY
}
