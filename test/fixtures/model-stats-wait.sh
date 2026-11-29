#!/usr/bin/env bash
set -euo pipefail

# Use a fixed source path from the repository root. Inputs are data files.
source scripts/lib/model-stats.sh
if [[ $# -eq 2 ]]; then
  model_stats_wait_finish "$1" 0 "$2"
else
  model_stats_wait_finish "$1" 0 "$2" &
  waiter=$!
  sleep 0.3
  cat -- "$3" >> "$1"
  wait "$waiter"
fi
