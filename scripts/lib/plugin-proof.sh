#!/usr/bin/env bash
# Count the worktree plugin's own lines in an OpenCode run's output.
# Source this file. It does not start OpenCode.
# plugin_proof_counts <marker-prefix> <file>...
# Prints: marker_count exact_init_count any_init_count
# The prefix is CURSOR_REVIEW_PLUGIN=<path> version=
# A second import, a second setup, or a different path counts as a failure.

# The same line on stdout and stderr is one load. Two prints in one stream
# are two loads. Take the busiest stream, not the sum of the copies.
plugin_proof_sum() {
  local raw
  raw="$(grep -c "$@" || true)"
  printf '%s\n' "$raw" | awk -F: '{ if ($NF > m) m = $NF } END { print m + 0 }'
}

plugin_proof_counts() {
  local prefix="$1"
  shift
  local plugin_path="${prefix#CURSOR_REVIEW_PLUGIN=}"
  plugin_path="${plugin_path%% version=*}"
  local init_line="CURSOR_REVIEW_PLUGIN_INIT count=1 path=${plugin_path}"
  local marker_count=0 init_count=0 init_any=0
  if [[ "$#" -gt 0 ]]; then
    marker_count="$(plugin_proof_sum -F -- "$prefix" "$@")"
    init_count="$(plugin_proof_sum -F -- "$init_line" "$@")"
    init_any="$(plugin_proof_sum -F -- "CURSOR_REVIEW_PLUGIN_INIT " "$@")"
  fi
  printf '%s %s %s\n' "$marker_count" "$init_count" "$init_any"
}
