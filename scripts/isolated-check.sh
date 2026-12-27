#!/usr/bin/env bash
# Run a contributor tree's install, build, typecheck, and unit tests where
# the command cannot see reviewer files. This is not the review.
#
#   scripts/isolated-check.sh <pr-number|https://github.com/owner/repo/pull/N> [--commit SHA] [--live] [--live-narration] [--live-compaction] [--live-shell] [--live-switch] [--live-image] [--live-read] [--live-error] [--live-mcp]
#
# The pull request is fetched and copied with git archive of that commit id,
# not a moving name. Checks can run side by side in one checkout. There is no
# linked worktree and no parent git directory. scripts/isolate-run.sh runs the
# commands. A URL whose owner or repository is not this checkout's origin is
# refused before fetch.
#
# --commit checks that commit of the pull request instead of its newest one, so
# a push during a review does not change what is checked. The commit must still
# be part of the pull request: after a force-push that dropped it, the check
# stops with exit 2.
# Pricing changes run the archived generator in check mode in the same
# credential-free boundary. The check reads public documentation.
#
# --live is a separate trust decision. Passing checks does not pass
# CURSOR_API_KEY. Set CURSOR_REVIEW_TRUST=1 and CURSOR_REVIEW_TRUST_SHA to
# the reviewed commit. The fetched head must be that commit before the
# archive is extracted, and again immediately before the key is passed.
# The key is then given to this checkout's scripts/live-test.sh and the
# built plugin, still inside the boundary. The revision's shell is not run.
#
# --live-narration uses that same trust decision. It runs this checkout's
# scripts/live-test.sh --narration as the read-only control, then
# scripts/live-question.py, which answers a native question. Only
# eval/narration is mounted beside the scripts for its fixtures.
#
# --live-compaction uses that same trust decision and this checkout's
# scripts/live-compaction.sh. It runs only when the diff touches compaction
# (src/compaction-run.ts, src/opencode2/compaction-hook.ts,
# src/language-model.ts, src/plugin.ts, src/plugin-opencode2.ts,
# src/host-steer.ts, src/host-history-rewrite.ts, src/lost-request.ts, or
# src/protocol/turn-provenance.ts). A diff that does not is skipped and does
# not receive the key. The context helper
# imports this checkout's catalog through scripts/lib → ../../src. That
# graph includes installed packages. The archived subject is mounted at
# /src, so the boundary also mounts this checkout's src and node_modules
# beside the scripts. It does not execute the subject's TypeScript.
# Unless a completed install is recorded for this checkout's bun.lock,
# the check runs bun install --frozen-lockfile here once, before any
# mount of those dependencies and before CURSOR_API_KEY is passed.
# That install runs in its own session: TERM, INT, HUP, or QUIT sent only
# to this script is forwarded, and the check waits until the install and
# its children have stopped. A cancelled install writes no completion marker.
#
# This checkout's scripts/live-shell.py, scripts/live-switch.py and
# scripts/live-image.py need no flag. Each runs with that same trust decision
# whenever the diff touches a CHECK_SHELL_PATHS, CHECK_SWITCH_PATHS or
# CHECK_IMAGE_PATHS file, so the trust variables alone pass the key to it.
# Without them the run reports that the scenario is still needed.
# --live-shell, --live-switch and --live-image run them for any other diff.
#
# scripts/live-read.py reads media through each host's read tool against
# scripts/cursor-standin.mjs, a local stand-in for Cursor's backend. It runs
# on the same trust decision whenever the diff touches a CHECK_READ_PATHS
# file, or with --live-read, and never receives CURSOR_API_KEY.
#
# scripts/live-error.py has the same stand-in fail turns, before the stream
# opens and inside it, and checks each host's message, error class and Run
# count. It runs under the same rules for a CHECK_ERROR_PATHS file or with
# --live-error.
#
# scripts/live-mcp.py starts local MCP servers on each host and checks where
# their tools are placed for Cursor and for another provider, then calls them
# from the same stand-in. It runs under the same rules for a CHECK_MCP_PATHS
# file or with --live-mcp.
#
# scripts/live-host-versions.txt records the OpenCode releases the live runs
# last passed on. When an installed opencode or opencode1 reports another
# version, every live run above is needed, whatever the diff touches.
# CHECK_SUMMARY's live_needed names each scenario asked for that did not run.
#
# The complete output of every step, with credentials stripped, is kept in
# test-results/check-<pr>-<commit>-<time>/ (or under $CURSOR_TEST_RESULTS)
# when anything fails, with the test runner's own report in its test-results/.
# CHECK_LOGS names the directory.
#
# Exit 0 when install, build, typecheck, unit tests, and any contract failure
# the pull request introduces all pass. A contract diagnostic that already
# fails on the merge base is pre-existing: it is logged and does not withhold
# the live credential. Exit 1 when a check the pull request introduces fails
# or a live run fails, 2 when the invocation or the isolation mechanism is
# unusable, 3 when the checks pass but live_needed names a live run that did
# not run (no trust or no key), and 128 plus
# the signal number when TERM, INT, HUP, or QUIT cancels a check or the live
# test. A cancelled run waits for the boundary to stop before it removes the
# archive. SIGKILL cannot be forwarded: killing this script that way can leave
# the boundary running, on the --live path with CURSOR_API_KEY.
set -euo pipefail
export PYTHONDONTWRITEBYTECODE=1
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/isolate-run.sh
source "$ROOT/scripts/isolate-run.sh"

worktree=""
base_tree=""
base_ready=0
base_attempted=0
check_base_commit=""
compare_dir=""
check_fetched=""
check_new=0
check_preexisting=0
check_blocking=""
check_live_needed=""
# Where check_kept saves each step's output. Empty keeps none.
check_log_dir=""
# Resolve overrides before changing into the disposable archive.
check_results="${CURSOR_TEST_RESULTS:-$ROOT/test-results}"
if [[ "$check_results" != /* ]]; then check_results="$PWD/$check_results"; fi
# The caller's output, while a step's own goes into its log.
check_stdout=1
check_stderr=2
isolate_home=""
isolate_tmp=""
isolate_contracts=""
CHECK_CONTRACT_LABEL=""
pr=""
pr_slug=""
origin_slug=""

# Registered subject contract probes: "LABEL:RUNTIME:SCRIPT".
# Each entry is copied into the isolated boundary, dispatched as a head/base
# contract pair with CHECK_CONTRACT_LABEL set, and required to finish with
# REVIEW_CONTRACT_COMPLETE=<LABEL>:(passed|failed).
CHECK_CONTRACTS=(
  "MODEL_CONTRACTS:bun:review-model-contracts.mjs"
  "MODEL_CACHE_CONTRACTS:node:review-model-cache-contract.mjs"
  "RETENTION_CONTRACTS:bun:review-retention-contracts.mjs"
  "SUPERVISOR_CONTRACTS:bun:review-supervisor-contracts.mjs"
  "COMPACTION_CONTRACTS:bun:review-compaction-contracts.mjs"
  "COMPACTION_RETRY_CONTRACTS:node:review-compaction-retry.mjs"
  "CREATE_PLAN_CONTRACTS:bun:review-plan-contracts.mjs"
  "MCP_NAME_CONTRACTS:bun:review-mcp-name-contracts.mjs"
  "HELPER_ISOLATION_CONTRACTS:node:review-helper-isolation-contracts.mjs"
)

# The shell modules, every source file that imports one, and the parser of the
# host's completion notices. A change here can break background shells.
CHECK_SHELL_PATHS=(
  src/shell-completion.ts
  src/shell-native.ts
  src/shell-timeout.ts
  src/terminal-runner.ts
  src/classic-tool-results.ts
  src/language-model.ts
  src/plugin-opencode2.ts
  src/plugin.ts
  src/protocol/conversation-state.ts
  src/protocol/host-notes.ts
  src/protocol/tools.ts
  src/runtime-files.ts
  src/session.ts
)

# What each model receives after the other one answered or compacted: edit rows
# as text, the identity of the latest answer, summaries and host rewrites, and
# every source file that imports one of those modules.
CHECK_SWITCH_PATHS=(
  src/classic-tool-results.ts
  src/compaction-run.ts
  src/early-tool-rows.ts
  src/host-history-rewrite.ts
  src/language-model.ts
  src/native-media.ts
  src/opencode2/compaction-hook.ts
  src/opencode2/native-video.ts
  src/opencode2/tool-results.ts
  src/plugin-opencode2.ts
  src/plugin.ts
  src/protocol/conversation-state.ts
  src/protocol/host-tail-note.ts
  src/protocol/turn-provenance.ts
)

# Native compaction and the history it rebuilds: a change here needs the live
# compaction run, which plants facts, forces two summaries and checks recall.
# Includes every source file that imports one of those modules.
CHECK_COMPACTION_PATHS=(
  src/compaction-marker.ts
  src/compaction-run.ts
  src/opencode2/compaction-hook.ts
  src/language-model.ts
  src/plugin.ts
  src/plugin-opencode2.ts
  src/host-steer.ts
  src/host-history-rewrite.ts
  src/lost-request.ts
  src/protocol/conversation-state.ts
  src/protocol/turn-provenance.ts
)

# Generated and copied image saves: staging, the save itself, the tools that
# commit it, and every source file that reports a save to Cursor.
CHECK_IMAGE_PATHS=(
  src/classic-tools.ts
  src/image-save.ts
  src/image-save-tool.ts
  src/image-staging.ts
  src/language-model.ts
  src/opencode2/image-save-tool.ts
  src/plugin-opencode2.ts
  src/protocol/generate-image.ts
  src/protocol/interactions.ts
)

# Media a host read returns: the trailing message OpenCode moves it to, the
# decode that turns it into Cursor's read data, and every file that imports one.
CHECK_READ_PATHS=(
  src/attachment-limits.ts
  src/image-input.ts
  src/image-save.ts
  src/language-model.ts
  src/native-media.ts
  src/opencode2/native-video.ts
  src/plugin.ts
  src/protocol/host-tail-note.ts
  src/protocol/request.ts
  src/protocol/tools.ts
  src/protocol/turn-provenance.ts
  src/protocol/video-receipt.ts
)

# Errors a host shows, classifies and retries: the module that shapes them and
# every file that imports it, plus the framing, decoder and raw wire checks
# that determine whether interrupted output is safe to retry, the provider's own
# file replies a rebuild may leave out, and the calls a lost Run leaves behind.
CHECK_ERROR_PATHS=(
  src/agent-url.ts
  src/auth-renewal.ts
  src/child-task.ts
  src/compaction-run.ts
  src/errors.ts
  src/language-model.ts
  src/lost-run-calls.ts
  src/models.ts
  src/native-media.ts
  src/offline.ts
  src/opencode2/integration.ts
  src/opencode2/usage.ts
  src/plugin-opencode2.ts
  src/plugin.ts
  src/protocol/framing.ts
  src/protocol/messages.ts
  src/protocol/struct.ts
  src/replay-safety.ts
  src/retry-budget.ts
  src/runtime-files.ts
  src/session.ts
  src/stream-write.ts
  src/transport/connect.ts
  src/transport/https-proxy.ts
)

# MCP tools: the host's placement of them, the config files the server names
# come from, the guidance that routes Cursor to them, and every file that imports
# one of those modules, plus the names and calls Cursor exchanges.
CHECK_MCP_PATHS=(
  src/context/build.ts
  src/context/dynamic-catalog.ts
  src/context/index.ts
  src/context/paths.ts
  src/context/plugins.ts
  src/context/rules.ts
  src/language-model.ts
  src/plugin-opencode2.ts
  src/protocol/tool-call-bridge.ts
  src/protocol/tools.ts
)

# Live scenarios whose Cursor is a local stand-in: they run on trust alone and
# never receive CURSOR_API_KEY.
CHECK_KEYLESS_SCENARIOS=(read error mcp)

# The OpenCode releases the live runs last passed on, one `<binary> <first
# line of --version>` per line. A host that now reports another version needs
# every live run, whatever the diff touches.
CHECK_HOST_VERSIONS_FILE=scripts/live-host-versions.txt
# Set when the script runs as a command, so a test that sources it and calls
# check_main does not run the installed hosts.
check_ask_hosts=0
# What every run needs on PATH, inside the boundary too.
CHECK_TOOLS=(bun git python3 node)
# Set, like check_ask_hosts, only when the script is run and not sourced.
check_ask_tools=0

check_is_contract() {
  local needle="$1" spec
  for spec in "${CHECK_CONTRACTS[@]}"; do
    if [[ "${spec%%:*}" == "$needle" ]]; then
      return 0
    fi
  done
  return 1
}

check_cleanup() {
  local code=$?
  cd "$ROOT" 2>/dev/null || true
  check_close_logs "$code"
  if [[ -n "$worktree" ]]; then
    rm -rf "$worktree"
    worktree=""
  fi
  if [[ -n "$base_tree" ]]; then
    rm -rf "$base_tree"
    base_tree=""
  fi
  if [[ -n "$compare_dir" ]]; then
    rm -rf "$compare_dir"
    compare_dir=""
  fi
  if [[ -n "$isolate_home" ]]; then
    rm -rf "$isolate_home"
    isolate_home=""
  fi
  if [[ -n "$isolate_tmp" ]]; then
    rm -rf "$isolate_tmp"
    isolate_tmp=""
  fi
  if [[ -n "$isolate_contracts" ]]; then
    rm -rf "$isolate_contracts"
    isolate_contracts=""
  fi
}

usage() {
  echo "Usage: scripts/isolated-check.sh <pr-number|pr-url> [--commit SHA] [--live] [--live-narration] [--live-compaction] [--live-shell] [--live-switch] [--live-image] [--live-read] [--live-error] [--live-mcp]" >&2
  exit 2
}

check_origin_slug() {
  local url slug
  url="$(git -C "$ROOT" remote get-url origin)"
  slug="$(isolate_github_slug "$url")" || return 1
  origin_slug="$slug"
}

# Sets pr from a pull number or a canonical GitHub pull URL.
# A URL must name this checkout's origin. Returns 1 for anything else.
check_parse_target() {
  local input="$1" owner repo
  pr=""
  pr_slug=""
  if [[ "$input" =~ ^[0-9]+$ ]]; then
    pr="$input"
    return 0
  fi
  if [[ "$input" =~ ^https://github\.com/([^/]+)/([^/]+)/pull/([0-9]+)([/?#].*)?$ ]]; then
    owner="${BASH_REMATCH[1]}"
    repo="${BASH_REMATCH[2]}"
    pr="${BASH_REMATCH[3]}"
    pr_slug="${owner}/${repo}"
    check_origin_slug || return 1
    if [[ "$pr_slug" != "$origin_slug" ]]; then
      echo "Refusing ${pr_slug}; this checkout's origin is ${origin_slug}." >&2
      return 1
    fi
    return 0
  fi
  return 1
}

check_begin_sandbox() {
  if [[ -z "$isolate_home" ]]; then
    isolate_home="$(mktemp -d "${TMPDIR:-/tmp}/cursor-pr-home.XXXXXX")"
  fi
  if [[ -z "$isolate_tmp" ]]; then
    isolate_tmp="$(mktemp -d "${TMPDIR:-/tmp}/cursor-pr-tmp.XXXXXX")"
  fi
}

# Name every missing tool before anything is fetched. Otherwise the steps that
# start one fail minutes later, as if the pull request had broken them.
check_require_tools() {
  local tool missing="" broken=""
  for tool in "${CHECK_TOOLS[@]}"; do
    [[ -n "$(type -P "$tool")" ]] || missing="${missing:+${missing}, }${tool}"
  done
  if [[ -n "$missing" ]]; then
    echo "Not on PATH: ${missing}. Nothing was checked; add what is missing and run again." >&2
    return 1
  fi
  # macOS has a git and a python3 that only start Xcode's, installed or not.
  for tool in "${CHECK_TOOLS[@]}"; do
    "$tool" --version </dev/null >/dev/null 2>&1 || broken="${broken:+${broken}, }${tool}"
  done
  [[ -z "$broken" ]] && return 0
  echo "On PATH, but failed to run: ${broken}. Nothing was checked; \`${broken%%,*} --version\` shows why." >&2
  return 1
}

check_tool_path() {
  local tool dir path="/usr/bin:/bin"
  local -a names=("${CHECK_TOOLS[@]}")
  if isolate_nix_layout; then
    names+=("${isolate_system_tools[@]}")
  fi
  for tool in "${names[@]}"; do
    if [[ -n "$(type -P "$tool")" ]]; then
      dir="$(dirname "$(type -P "$tool")")"
      case ":${path}:" in
        *":${dir}:"*) ;;
        *) path="${path}:${dir}" ;;
      esac
    fi
  done
  printf '%s' "$path"
}

# Unit-test PATH plus a private directory of opencode and opencode1 symlinks.
# A binary that is not installed is left out; the live test then fails on it.
check_live_path() {
  [[ -n "$isolate_tmp" ]] || return 1
  local path name bin linked=""
  path="$(check_tool_path)"
  for name in opencode opencode1; do
    bin="$(command -v "$name" 2>/dev/null || true)"
    if [[ -n "$bin" ]]; then
      mkdir -p "$isolate_tmp/opencode-bin"
      ln -sfn "$bin" "$isolate_tmp/opencode-bin/$name"
      linked=1
    fi
  done
  if [[ -n "$linked" ]]; then
    path="${path}:${isolate_tmp}/opencode-bin"
  fi
  printf '%s' "$path"
}

# Prints skip, skip-failed, skip-untrusted, skip-no-key, or run.
# Arguments: 0|1 --live, then the check exit code.
# CURSOR_REVIEW_TRUST=1 and CURSOR_REVIEW_TRUST_SHA are both required before
# run. Passing checks is not trust, and trust is one commit, not a boolean.
check_live_action() {
  local live="$1" checks="$2"
  if [[ "$checks" -ne 0 ]]; then
    printf 'skip-failed'
    return 0
  fi
  if [[ "$live" -ne 1 ]]; then
    printf 'skip'
    return 0
  fi
  if [[ "${CURSOR_REVIEW_TRUST:-}" != "1" ]]; then
    printf 'skip-untrusted'
    return 0
  fi
  if [[ ! "${CURSOR_REVIEW_TRUST_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
    printf 'skip-untrusted'
    return 0
  fi
  # Every live script skips itself without a key and exits 0, which would
  # read as a pass.
  if [[ -z "${CURSOR_API_KEY:-}" ]]; then
    printf 'skip-no-key'
    return 0
  fi
  printf 'run'
}

# The commit asked for with --commit, or empty for the newest one.
check_pin=""

# Fetch the pull request and print the commit to check. FETCH_HEAD is not used:
# a checkout has only one, and another check or a git command of the reviewer
# can write it at any time. A pinned commit is named by its content, so later
# pushes cannot change it. It must be in the pull request's history: another
# commit's result is not this pull request's.
check_fetch_commit() {
  local head ref="refs/cursor-check/$$"
  git -C "$ROOT" fetch --no-tags --no-write-fetch-head origin "+pull/${pr}/head:${ref}" >&2 || return 1
  head="$(git -C "$ROOT" rev-parse --verify "$ref")" || return 1
  git -C "$ROOT" update-ref -d "$ref" >/dev/null 2>&1 || true
  if [[ -z "$check_pin" || "$check_pin" == "$head" ]]; then
    printf '%s\n' "$head"
    return 0
  fi
  if ! git -C "$ROOT" merge-base --is-ancestor "$check_pin" "$head" 2>/dev/null; then
    echo "Commit ${check_pin} is not in pull request ${pr}, whose head is ${head}. Refusing to check it." >&2
    return 1
  fi
  echo "The pull request is now at ${head}. Checking the requested ${check_pin}." >&2
  printf '%s\n' "$check_pin"
}

# Fetch again and refuse to pass the key unless the commit to check is still
# the one that was archived and the trusted one. Prints the commit on success.
check_refuse_moved_commit() {
  local archived="$1" again
  again="$(check_fetch_commit)" || return 2
  if [[ "$again" != "$archived" ]] || [[ "$again" != "${CURSOR_REVIEW_TRUST_SHA:-}" ]]; then
    echo "Refusing to forward the key. Fetched ${again}; trusted ${CURSOR_REVIEW_TRUST_SHA:-}; archived ${archived}." >&2
    return 2
  fi
  echo "Check commit: $again"
}

check_child=""
check_signal=""
# Whether a boundary of this run received CURSOR_API_KEY.
check_key_given=0

# Record the first cancellation signal and ask isolate-run.sh to stop. A
# background job cannot trap INT or QUIT, so the request is always TERM.
check_note_signal() {
  [[ -n "$check_signal" ]] || check_signal="$1"
  [[ -z "$check_child" ]] || kill -s TERM "$check_child" 2>/dev/null || true
}

# Run isolate-run.sh with these arguments and wait for it.
#
#   check_supervise ISOLATE_RUN_ARGUMENT...
#
# isolate-run.sh runs in the background so that TERM, INT, HUP, or QUIT sent
# only to this shell is passed on, and this shell waits until the boundary
# has stopped. Only then does the cancelled run exit with 128 plus the signal
# number, and its EXIT trap remove the archive. isolate-run.sh, not this
# shell, kills a boundary that ignores the request. Every boundary this
# script starts goes through here, the live test's included.
check_supervise() {
  local status
  if [[ " $* " == *" --env CURSOR_API_KEY "* ]]; then check_key_given=1; fi
  check_signal=""
  check_child=""
  trap 'check_note_signal TERM' TERM
  trap 'check_note_signal INT' INT
  trap 'check_note_signal HUP' HUP
  trap 'check_note_signal QUIT' QUIT
  "$ROOT/scripts/isolate-run.sh" "$@" <&0 8>&- 9>&- &
  check_child=$!
  [[ -z "$check_signal" ]] || kill -s TERM "$check_child" 2>/dev/null || true
  while :; do
    wait "$check_child"
    status=$?
    kill -0 "$check_child" 2>/dev/null || break
  done
  check_child=""
  trap - TERM INT HUP QUIT
  if [[ -n "$check_signal" ]]; then
    echo "Check cancelled by SIG${check_signal}." >&"$check_stderr"
    exit $((128 + $(kill -l "$check_signal")))
  fi
  return "$status"
}

# Create the directory for this run's logs. Without a python3 that can save
# them none are kept: a step whose reader does not start dies of the closed
# pipe, and the check with it.
check_open_logs() {
  local commit="$1" problem
  [[ -f "$ROOT/scripts/lib/keep_output.py" ]] && command -v python3 >/dev/null 2>&1 || return 0
  check_log_dir="$check_results/check-${pr}-${commit:0:12}-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  if ! mkdir -p "$check_log_dir"; then
    check_log_dir=""
    return 0
  fi
  if ! problem="$(python3 -B "$ROOT/scripts/lib/keep_output.py" "$check_log_dir/.running" </dev/null 2>&1)"; then
    echo "No logs are kept, because python3 cannot save them: ${problem##*$'\n'}" >&2
    check_close_logs 0
    return 0
  fi
}

# Name the logs of a run in which something failed, and remove a clean run's.
check_close_logs() {
  local code="$1"
  [[ -n "$check_log_dir" ]] || return 0
  # 3 is a clean run that still owes a live one.
  if [[ "$code" -eq 0 || "$code" -eq 3 ]]; then
    rm -rf "$check_log_dir"
    rmdir "${check_log_dir%/*}" 2>/dev/null || true
  else
    # The test runner writes its report into the tree, which goes away next. It
    # is there when the unit tests did not pass, and then no live run starts.
    # After one, any file in the tree can hold the key in some form.
    if [[ "$check_key_given" -eq 0 && -n "$worktree" && -d "$worktree/test-results" ]]; then
      python3 -B "$ROOT/scripts/lib/keep_files.py" "$worktree/test-results" "$check_log_dir/test-results" || true
    fi
    mv "$check_log_dir/.running" "$check_log_dir/.completed" || true
    python3 -B "$ROOT/scripts/lib/keep_output.py" --rotate "$check_results" || true
    echo "CHECK_LOGS=$check_log_dir" >&"$check_stdout"
  fi
  check_log_dir=""
}

# Run a step and keep its complete output: the archive, and any report in it,
# is removed when this script ends.
#
#   check_kept LABEL COMMAND...
#
# The command runs in this shell, not in a pipeline's subshell, because it sets
# variables that later steps and the exit trap use.
check_kept() {
  local label="$1" code=0 pipe reader waited=0
  shift
  if [[ -z "$check_log_dir" || -z "$compare_dir" ]]; then
    "$@"
    return
  fi
  pipe="$compare_dir/${label}.pipe"
  if ! mkfifo "$pipe"; then
    "$@"
    return
  fi
  python3 -B "$ROOT/scripts/lib/keep_output.py" "$check_log_dir/${label}.log" <"$pipe" &
  reader=$!
  exec 8>&1 9>&2
  check_stdout=8
  check_stderr=9
  "$@" >"$pipe" 2>&1 || code=$?
  check_stdout=1
  check_stderr=2
  exec 8>&- 9>&-
  # The reader ends with the last writer. A process that escaped the boundary
  # (macOS has no pid namespace) must not hold up the check.
  while kill -0 "$reader" 2>/dev/null; do
    if [[ "$((waited++))" -ge 100 ]]; then
      kill -s KILL "$reader" 2>/dev/null || true
      break
    fi
    sleep 0.05
  done
  wait "$reader" 2>/dev/null || true
  rm -f "$pipe"
  return "$code"
}

# Run a command inside the filesystem and process boundary.
check_run_isolated() {
  if [[ -z "$isolate_contracts" ]]; then
    isolate_contracts="$(mktemp -d "${TMPDIR:-/tmp}/cursor-review-contracts.XXXXXX")"
    mkdir -p "$isolate_contracts/scripts/lib" "$isolate_contracts/test" || return 2
    local spec script
    for spec in "${CHECK_CONTRACTS[@]}"; do
      script="${spec##*:}"
      cp "$ROOT/scripts/$script" "$isolate_contracts/scripts/$script" || return 2
    done
    cp "$ROOT/test/node-tmpdir.mjs" "$isolate_contracts/test/node-tmpdir.mjs" || return 2
    cp "$ROOT/scripts/sandbox-tmpdir-preload.ts" "$ROOT/scripts/run-tests.ts" "$isolate_contracts/scripts/" || return 2
    cp "$ROOT/scripts/lib/processes.ts" "$ROOT/scripts/lib/redact.ts" "$ROOT/scripts/lib/secret-patterns.json" "$isolate_contracts/scripts/lib/" || return 2
  fi
  check_supervise --src "${ISOLATE_SRC:-$PWD}" \
    --tool bun --tool node --tool git --tool python3 \
    --ro-bind "$isolate_contracts:/opt/harness" -- "$@"
}

# Load the archived tree with this checkout's harness. Tests replace this.
# This boundary holds CURSOR_API_KEY, so a cancelled live test is waited for
# like any check.
check_run_live() {
  local worktree="$1"
  shift
  check_supervise --src "$worktree" \
    --tool bun --tool node --tool git --tool python3 --tool opencode --tool opencode1 --tool timeout --tool gtimeout \
    --ro-bind "$ROOT/scripts:/opt/harness/scripts" \
    --env CURSOR_API_KEY \
    --set OPENCODE_CONFIG_ROOT=/src \
    --set OPENCODE_REVIEW_HOME=/tmp/review-opencode \
    --set "OPENCODE_LIVE_MODEL=${OPENCODE_LIVE_MODEL:-}" \
    -- bash /opt/harness/scripts/live-test.sh "$@"
}

# The read-only control, then the explanation before a native question.
check_run_live_narration() {
  local code=0 question=0
  check_run_live "$1" --narration || code=$?
  check_run_live_question "$1" || question=$?
  if [[ "$question" -gt "$code" ]]; then code="$question"; fi
  return "$code"
}

# Only the eval's own fixtures are mounted beside the scripts. The 2.x
# process daemon needs a short socket path, as in the shell scenario.
check_run_live_question() {
  local worktree="$1"
  # The control may take minutes. Verify the head again before forwarding
  # the key to a second boundary, even when the control failed.
  check_refuse_moved_commit "$check_fetched" || return 2
  TMPDIR=/tmp check_supervise --src "$worktree" \
    --tool bun --tool node --tool git --tool python3 --tool ps --tool opencode --tool opencode1 \
    --ro-bind "$ROOT/scripts:/opt/harness/scripts" \
    --ro-bind "$ROOT/eval/narration:/opt/harness/eval/narration" \
    --env CURSOR_API_KEY \
    --set OPENCODE_CONFIG_ROOT=/src \
    --set OPENCODE_REVIEW_SHELL_TMP=/tmp \
    --set "OPENCODE_LIVE_MODEL=${OPENCODE_LIVE_MODEL:-}" \
    --set "OPENCODE_LIVE_VARIANT=${OPENCODE_LIVE_VARIANT:-}" \
    --set "NARRATION_QUESTION_RUNS=${NARRATION_QUESTION_RUNS:-}" \
    -- python3 -B /opt/harness/scripts/live-question.py
}

# Same trust boundary as check_run_live. The script is this checkout's.
# src and node_modules are mounted beside it so the context helper resolves
# this checkout's catalog, not the archived subject at /src.
# check_install_harness_deps runs first unless a completed install is
# recorded for this checkout's bun.lock.
check_run_live_compaction() {
  local worktree="$1"
  local -a mounts=(
    --ro-bind "$ROOT/scripts:/opt/harness/scripts"
    --ro-bind "$ROOT/src:/opt/harness/src"
    --ro-bind "$ROOT/node_modules:/opt/harness/node_modules"
  )
  if [[ "$(uname -s)" == Darwin ]]; then
    # Seatbelt translates paths in place. Bun then tries to read the parent
    # checkout's inaccessible package.json during catalog resolution. Give it
    # the same three directories under a private parent owned by check_cleanup.
    local harness="${compare_dir:?}/compaction-harness"
    mkdir "$harness" || return 2
    cp -R "$ROOT/scripts" "$ROOT/src" "$ROOT/node_modules" "$harness/" || return 2
    mounts=(--ro-bind "$harness:/opt/harness")
  fi
  check_supervise --src "$worktree" \
    --tool bun --tool node --tool git --tool python3 --tool opencode --tool opencode1 --tool timeout --tool gtimeout \
    "${mounts[@]}" \
    --env CURSOR_API_KEY \
    --set OPENCODE_CONFIG_ROOT=/src \
    --set OPENCODE_REVIEW_HOME=/tmp/review-opencode \
    --set "OPENCODE_LIVE_MODEL=${OPENCODE_LIVE_MODEL:-}" \
    -- bash /opt/harness/scripts/live-compaction.sh
}

check_run_live_shell() {
  local worktree="$1"
  # On macOS the daemon's Unix socket needs a short path inside the sandbox.
  TMPDIR=/tmp check_supervise --src "$worktree" \
    --tool bun --tool node --tool git --tool python3 --tool ps --tool opencode --tool opencode1 \
    --ro-bind "$ROOT/scripts:/opt/harness/scripts" \
    --env CURSOR_API_KEY \
    --set OPENCODE_CONFIG_ROOT=/src \
    --set OPENCODE_REVIEW_SHELL_TMP=/tmp \
    --set "OPENCODE_LIVE_MODEL=${OPENCODE_LIVE_MODEL:-}" \
    -- python3 -B /opt/harness/scripts/live-shell.py
}

# Two images under one name, on both majors. Each save asks for the project
# assets folder outside the workspace.
check_run_live_image() {
  local worktree="$1"
  TMPDIR=/tmp check_supervise --src "$worktree" \
    --tool bun --tool node --tool git --tool python3 --tool ps --tool opencode --tool opencode1 \
    --ro-bind "$ROOT/scripts:/opt/harness/scripts" \
    --env CURSOR_API_KEY \
    --set OPENCODE_CONFIG_ROOT=/src \
    --set OPENCODE_REVIEW_SHELL_TMP=/tmp \
    --set "OPENCODE_LIVE_MODEL=${OPENCODE_LIVE_MODEL:-}" \
    --set "OPENCODE_LIVE_IMAGE_MODEL=${OPENCODE_LIVE_IMAGE_MODEL:-}" \
    -- python3 -B /opt/harness/scripts/live-image.py
}

# Media reads through each host's read tool, against a local stand-in for
# Cursor's backend inside the boundary. No key is passed.
check_run_live_read() {
  local worktree="$1"
  TMPDIR=/tmp check_supervise --src "$worktree" \
    --tool bun --tool node --tool git --tool python3 --tool ps --tool openssl --tool opencode --tool opencode1 \
    --ro-bind "$ROOT/scripts:/opt/harness/scripts" \
    --set OPENCODE_CONFIG_ROOT=/src \
    --set OPENCODE_REVIEW_SHELL_TMP=/tmp \
    -- python3 -B /opt/harness/scripts/live-read.py
}

# Final and transient Cursor errors through each host, against the same
# stand-in inside the boundary. No key is passed.
check_run_live_error() {
  local worktree="$1"
  TMPDIR=/tmp check_supervise --src "$worktree" \
    --tool bun --tool node --tool git --tool python3 --tool ps --tool openssl --tool opencode --tool opencode1 \
    --ro-bind "$ROOT/scripts:/opt/harness/scripts" \
    --set OPENCODE_CONFIG_ROOT=/src \
    --set OPENCODE_REVIEW_SHELL_TMP=/tmp \
    -- python3 -B /opt/harness/scripts/live-error.py
}

# MCP tool placement and calls on each host, against the same stand-in and
# local MCP servers inside the boundary. No key is passed.
check_run_live_mcp() {
  local worktree="$1"
  TMPDIR=/tmp check_supervise --src "$worktree" \
    --tool bun --tool node --tool git --tool python3 --tool ps --tool openssl --tool opencode --tool opencode1 \
    --ro-bind "$ROOT/scripts:/opt/harness/scripts" \
    --set OPENCODE_CONFIG_ROOT=/src \
    --set OPENCODE_REVIEW_SHELL_TMP=/tmp \
    -- python3 -B /opt/harness/scripts/live-mcp.py
}

# 0 when every recorded host still reports its recorded version, 1 when one
# reports another, 2 when there is no record or a host cannot be asked.
# Prints one LIVE_HOSTS line per host, or one for the whole record. Each host
# runs with only PATH and HOME, so it never sees CURSOR_API_KEY.
check_host_versions() {
  local file="$ROOT/$CHECK_HOST_VERSIONS_FILE" line binary recorded installed result=0
  if [[ ! -f "$file" ]]; then
    echo "LIVE_HOSTS=unrecorded"
    return 2
  fi
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -n "$line" && "$line" != \#* ]] || continue
    binary="${line%% *}"
    recorded="${line#* }"
    if ! installed="$(env -i PATH="$PATH" HOME="${HOME:-/}" "$binary" --version 2>/dev/null)" ||
      [[ -z "$installed" ]]; then
      echo "LIVE_HOSTS=unavailable binary=$binary"
      [[ "$result" -eq 1 ]] || result=2
      continue
    fi
    # The version is the first line's last word: 2.x prints "opencode v2.6.4",
    # 1.x only "1.19.6".
    installed="${installed%%$'\n'*}"
    installed="${installed##* }"
    if [[ "$installed" == "$recorded" ]]; then
      echo "LIVE_HOSTS=unchanged binary=$binary version=\"$installed\""
    else
      echo "LIVE_HOSTS=changed binary=$binary recorded=\"$recorded\" installed=\"$installed\""
      result=1
    fi
  done <"$file"
  return "$result"
}

# The other model is a scripted server inside the boundary. It needs no key.
check_run_live_switch() {
  local worktree="$1"
  TMPDIR=/tmp check_supervise --src "$worktree" \
    --tool bun --tool node --tool git --tool python3 --tool ps --tool opencode --tool opencode1 \
    --ro-bind "$ROOT/scripts:/opt/harness/scripts" \
    --env CURSOR_API_KEY \
    --set OPENCODE_CONFIG_ROOT=/src \
    --set OPENCODE_REVIEW_SHELL_TMP=/tmp \
    --set "OPENCODE_LIVE_MODEL=${OPENCODE_LIVE_MODEL:-}" \
    --set "OPENCODE_LIVE_FREE_MODELS=${OPENCODE_LIVE_FREE_MODELS:-}" \
    --set "LIVE_SWITCH_SCENARIOS=${LIVE_SWITCH_SCENARIOS:-}" \
    -- python3 -B /opt/harness/scripts/live-switch.py
}

# 0 when the diff touches compaction, 1 when it does not, 2 when the base
# cannot be read. Prints one LIVE_COMPACTION_DIFF line per touched path.
check_compaction_touching() {
  local head="$1" base_sha merge path
  if ! base_sha="$(check_pr_base_sha)"; then
    echo "LIVE_COMPACTION_DIFF=base-unavailable"
    return 2
  fi
  if ! git -C "$ROOT" fetch --no-tags --no-write-fetch-head origin "$base_sha"; then
    echo "LIVE_COMPACTION_DIFF=base-unavailable"
    return 2
  fi
  merge="$(git -C "$ROOT" merge-base "$head" "$base_sha" 2>/dev/null || true)"
  if [[ ! "$merge" =~ ^[0-9a-f]{40}$ ]]; then
    echo "LIVE_COMPACTION_DIFF=base-unavailable"
    return 2
  fi
  # A here-doc, not a process substitution: the review sandbox has no /dev/fd.
  local found=0 diff_names path
  if ! diff_names="$(git -C "$ROOT" diff --name-only "$merge" "$head")"; then
    echo "LIVE_COMPACTION_DIFF=unavailable"
    return 2
  fi
  local trigger
  while IFS= read -r path; do
    [[ -n "$path" ]] || continue
    for trigger in "${CHECK_COMPACTION_PATHS[@]}"; do
      if [[ "$path" == "$trigger" ]]; then
        echo "LIVE_COMPACTION_DIFF=$path"
        found=1
      fi
    done
  done <<EOF
$diff_names
EOF
  if [[ "$found" -eq 0 ]]; then
    echo "LIVE_COMPACTION_DIFF=none"
    return 1
  fi
  return 0
}

# 0 when the diff touches one of these paths, 1 when it does not, 2 when it
# cannot be read. Prints one LABEL_DIFF line per touched path. The contract
# comparison already recorded the merge base.
#
#   check_live_touching LABEL HEAD PATH...
check_live_touching() {
  local label="$1" head="$2" paths path
  shift 2
  if [[ ! "$check_base_commit" =~ ^[0-9a-f]{40}$ ]] ||
    ! paths="$(git -C "$ROOT" diff --no-ext-diff --no-renames --name-only "$check_base_commit" "$head" -- "$@")"; then
    echo "${label}_DIFF=unavailable"
    return 2
  fi
  if [[ -z "$paths" ]]; then
    echo "${label}_DIFF=none"
    return 1
  fi
  while IFS= read -r path; do
    echo "${label}_DIFF=$path"
  done <<EOF
$paths
EOF
}

# Run one live scenario when its flag was given or the diff touches its paths,
# after passing checks and the trust decision. Returns the scenario's exit code.
# The diff is read even when checks failed (git diff, no key), so live_needed
# still names every scenario the next run owes.
#
#   check_live_scenario LABEL NAME SUBJECT REQUESTED CHECKS PATH...
#
# NAME is the suffix of the flag and of the runner: --live-NAME, check_run_live_NAME.
check_live_scenario() {
  local label="$1" name="$2" subject="$3" requested="$4" checks="$5" touched=0 action
  shift 5
  if [[ "$requested" -eq 0 ]]; then
    check_live_touching "$label" "$check_fetched" "$@" || touched=$?
    if [[ "$touched" -eq 0 ]]; then requested=1; fi
  fi
  if [[ "$requested" -eq 0 ]]; then
    echo "${label}=skipped"
    if [[ "$touched" -eq 2 ]]; then
      check_note_live_needed "$label"
      echo "The diff could not be verified, so the live ${name} test did not run and did not receive CURSOR_API_KEY."
      return 2
    fi
    echo "The diff does not touch ${subject}. Pass --live-${name} to run the live ${name} test anyway."
    return 0
  fi
  action="$(check_live_action "$requested" "$checks")"
  if [[ "$action" == skip-no-key && " ${CHECK_KEYLESS_SCENARIOS[*]} " == *" ${name} "* ]]; then
    action=run
  fi
  if [[ "$action" != run ]]; then
    check_note_live_needed "$label"
  fi
  case "$action" in
    skip-failed)
      echo "${label}=skipped"
      echo "Checks failed, so the live ${name} test did not run and did not receive CURSOR_API_KEY."
      ;;
    skip-untrusted)
      echo "${label}=skipped"
      echo "This revision needs the live ${name} test. Passing checks is not a decision to trust it. Set CURSOR_REVIEW_TRUST=1 and CURSOR_REVIEW_TRUST_SHA to the reviewed commit. CURSOR_API_KEY was not passed."
      ;;
    skip-no-key)
      echo "${label}=skipped"
      echo "CURSOR_API_KEY is unset, so the live ${name} test did not run."
      ;;
    run)
      echo "CURSOR_REVIEW_TRUST=1 was set separately from the check result."
      # The caller reads the exit code, so set -e does not apply here.
      check_refuse_moved_commit "$check_fetched" || exit 2
      check_kept "$label" "check_run_live_${name}" "$worktree"
      ;;
    *)
      echo "${label}=failed unknown action" >&2
      exit 2
      ;;
  esac
}

# A live scenario the diff or a flag asked for that did not run. The review
# that relies on this check is incomplete until it passes.
check_note_live_needed() {
  case ",${check_live_needed}," in
    *",$1,"*) ;;
    *) check_live_needed="${check_live_needed:+$check_live_needed,}$1" ;;
  esac
}

check_note_blocking() {
  local label="$1"
  case ",${check_blocking}," in
    *",${label},"*) ;;
    *) check_blocking="${check_blocking:+$check_blocking,}${label}" ;;
  esac
}

# The merge-base object has to exist locally before GitHub is asked for the
# pull request's base. A stubbed git that cannot answer this probe makes the
# base unavailable without a network call.
check_pr_base_sha() {
  local slug sha
  if [[ -z "$origin_slug" ]]; then
    check_origin_slug || return 1
  fi
  slug="$origin_slug"
  sha="$(gh pr view "$pr" --repo "$slug" --json baseRefOid --jq .baseRefOid 2>/dev/null || true)"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  printf '%s\n' "$sha"
}

# Archive the merge base and install plus build it in the same secret-free
# boundary as the head. A failure here cannot prove a head failure is old.
check_prepare_base() {
  local head="$1" base_sha merge code=0
  if [[ "$base_attempted" -eq 1 ]]; then
    [[ "$base_ready" -eq 1 ]]
    return
  fi
  base_attempted=1
  base_ready=0
  if [[ ! "$head" =~ ^[0-9a-f]{40}$ ]]; then
    echo "BASE_TREE=unavailable"
    return 1
  fi
  if ! git -C "$ROOT" merge-base --is-ancestor "$head" "$head" >/dev/null 2>&1; then
    echo "BASE_TREE=unavailable"
    return 1
  fi
  if ! base_sha="$(check_pr_base_sha)"; then
    echo "BASE_TREE=unavailable"
    return 1
  fi
  if ! git -C "$ROOT" fetch --no-tags --no-write-fetch-head origin "$base_sha"; then
    echo "BASE_TREE=unavailable"
    return 1
  fi
  merge="$(git -C "$ROOT" merge-base "$head" "$base_sha" 2>/dev/null || true)"
  if [[ ! "$merge" =~ ^[0-9a-f]{40}$ ]]; then
    echo "BASE_TREE=unavailable"
    return 1
  fi
  check_base_commit="$merge"
  echo "Base commit: $merge"
  base_tree="$(mktemp -d "${TMPDIR:-/tmp}/cursor-pr-base-${pr}.XXXXXX")"
  if ! git -C "$ROOT" archive "$merge" | tar -x -C "$base_tree"; then
    echo "BASE_TREE=unavailable"
    return 1
  fi
  if [[ -e "$base_tree/.git" ]]; then
    echo "The merge base contains git metadata. It cannot classify contract failures." >&2
    echo "BASE_TREE=unavailable"
    return 1
  fi
  set +e
  CHECK_TREE=base CHECK_CONTRACT_LABEL="" ISOLATE_SRC="$base_tree" check_run_isolated bun install --frozen-lockfile --ignore-scripts
  code=$?
  set -e
  if [[ "$code" -ne 0 ]]; then
    echo "BASE_BUILD=failed exit=${code}"
    echo "BASE_TREE=unavailable"
    return 1
  fi
  set +e
  CHECK_TREE=base CHECK_CONTRACT_LABEL="" ISOLATE_SRC="$base_tree" check_run_isolated bun run build
  code=$?
  set -e
  if [[ "$code" -ne 0 ]]; then
    echo "BASE_BUILD=failed exit=${code}"
    echo "BASE_TREE=unavailable"
    return 1
  fi
  echo "BASE_TREE=prepared commit=${merge}"
  base_ready=1
  return 0
}

# Retain the scenario as well as the failure. Identical aggregate messages on
# different fixtures do not establish that the head and base failed the same way.
check_write_signatures() {
  local source="$1" dest="$2"
  : >"$dest"
  [[ -f "$source" ]] || return 0
  awk '
    /^MODEL_CONTRACT=[^[:space:]]+:(failed|passed)/ {
      header = $1
      sub(/:.*/, "", header)
      next
    }
    /^MODEL_CONTRACT_CASE=/ { print $0; next }
    /^(MODEL_CACHE_CONTRACT|MODEL_ALIAS_CONTRACT|RETENTION_CONTRACT|RETENTION_TEMP|RETENTION_ENV|RETENTION_QUARANTINE|SUPERVISOR_CONTRACT|COMPACTION_CONTRACT|COMPACTION_RETRY_CONTRACT|CREATE_PLAN_CONTRACT|MCP_NAME_CONTRACT|HELPER_ISOLATION_CONTRACT)=[^[:space:]]+:failed([[:space:]]|$)/ { print $0; next }
    /^RETENTION_CLEANUP=failed([[:space:]]|$)/ { print $0; next }
    /; count=/ {
      line = $0
      sub(/; count=.*/, "", line)
      if (header != "") print header "|" line
      else print line
      next
    }
    /^error:/ || /^Error:/ {
      print $0
      next
    }
  ' "$source" | LC_ALL=C sort -u >"$dest"
}

# An early exit can leave a known failure in the log without running the rest
# of the contract. Require its final result and the corresponding process code.
check_contract_completed() {
  local label="$1" log="$2" code="$3" status
  case "$code" in
    0) status=passed ;;
    1) status=failed ;;
    *) return 1 ;;
  esac
  awk -v expected="REVIEW_CONTRACT_COMPLETE=${label}:${status}" '
    NF { last = $0 }
    /^REVIEW_CONTRACT_COMPLETE=/ { records++ }
    END { exit !(records == 1 && last == expected) }
  ' "$log"
}

check_lost_contract_feature() {
  local label="$1" base="$2" head="$3"
  case "$label" in
    MODEL_CONTRACTS)
      grep -q '^MODEL_ALIAS_CONTRACT=ordinary-label:passed$' "$base" &&
        grep -q '^MODEL_ALIAS_CONTRACT=feature:skipped ' "$head" || return 1
      echo "MODEL_ALIAS_CONTRACT=feature:failed aliases disappeared"
      ;;
    RETENTION_CONTRACTS)
      grep -q '^RETENTION_FEATURE=configurable$' "$base" &&
        grep -q '^RETENTION_FEATURE=fixed$' "$head" || return 1
      echo "RETENTION_FEATURE=failed configurable retention disappeared"
      ;;
    *) return 1 ;;
  esac
}

check_print_signatures() {
  local prefix="$1" file="$2" line
  if [[ ! -s "$file" ]]; then
    echo "${prefix}=none"
    return 0
  fi
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    echo "${prefix}=${line}"
  done <"$file"
}

check_log_status() {
  local label="$1" code="$2"
  if [[ "$code" -eq 0 ]]; then
    echo "${label}=passed"
  elif [[ "$code" -eq 2 ]]; then
    echo "${label}=unavailable"
  else
    echo "${label}=failed exit=${code}"
  fi
}

# Run one harness contract on the archived head and, when the merge base
# prepared, on that base. Both runs are secret-free. Only a head failure that
# is not already on the base blocks the live credential.
check_contract_pair() {
  local label="$1"
  shift
  local head_log base_log head_code=0 base_code=0 head_sigs base_sigs new_sigs old_sigs lost_feature
  check_prepare_base "$check_fetched" || true
  mkdir -p "$compare_dir"
  head_log="$compare_dir/${label}.head"
  base_log="$compare_dir/${label}.base"
  head_sigs="$compare_dir/${label}.head.sig"
  base_sigs="$compare_dir/${label}.base.sig"
  new_sigs="$compare_dir/${label}.new"
  old_sigs="$compare_dir/${label}.old"
  set +e
  CHECK_TREE=head CHECK_CONTRACT_LABEL="$label" ISOLATE_SRC="${worktree:-$PWD}" check_run_isolated "$@" >"$head_log" 2>&1
  head_code=$?
  set -e
  echo "${label}_HEAD_BEGIN"
  cat "$head_log"
  echo "${label}_HEAD_END"
  if [[ "$head_code" -eq 2 ]]; then
    echo "${label}=unavailable"
    check_note_blocking "$label"
    return 2
  fi
  base_code=2
  if [[ "$base_ready" -eq 1 ]]; then
    set +e
    CHECK_TREE=base CHECK_CONTRACT_LABEL="$label" ISOLATE_SRC="$base_tree" check_run_isolated "$@" >"$base_log" 2>&1
    base_code=$?
    set -e
    echo "${label}_BASE_BEGIN"
    cat "$base_log"
    echo "${label}_BASE_END"
  fi
  if ! check_contract_completed "$label" "$head_log" "$head_code"; then
    echo "${label}_HEAD=incomplete exit=${head_code}"
    echo "${label}=failed exit=${head_code}"
    echo "${label}_NEW=unclassified"
    check_new=$((check_new + 1))
    check_note_blocking "$label"
    return 1
  fi
  # Do not lose an existing capability by treating a skipped probe as success.
  if [[ "$base_ready" -eq 1 ]] && check_contract_completed "$label" "$base_log" "$base_code" &&
     lost_feature="$(check_lost_contract_feature "$label" "$base_log" "$head_log")"; then
    echo "${label}=failed exit=${head_code}"
    echo "${label}_NEW=${lost_feature}"
    check_new=$((check_new + 1))
    check_note_blocking "$label"
    return 1
  fi
  if [[ "$head_code" -eq 0 ]]; then
    echo "${label}=passed"
    if [[ "$base_ready" -eq 1 ]]; then
      check_log_status "${label}_BASE" "$base_code"
    else
      echo "${label}_BASE=unavailable"
    fi
    return 0
  fi
  check_write_signatures "$head_log" "$head_sigs"
  if [[ "$base_ready" -eq 1 && "$base_code" -eq 1 ]] &&
     check_contract_completed "$label" "$base_log" "$base_code"; then
    check_write_signatures "$base_log" "$base_sigs"
    LC_ALL=C comm -13 "$base_sigs" "$head_sigs" >"$new_sigs"
    LC_ALL=C comm -12 "$base_sigs" "$head_sigs" >"$old_sigs"
  else
    : >"$base_sigs"
    cp "$head_sigs" "$new_sigs"
    : >"$old_sigs"
  fi
  echo "${label}_HEAD=failed exit=${head_code}"
  if [[ "$base_ready" -ne 1 || "$base_code" -eq 2 ]]; then
    echo "${label}_BASE=unavailable"
  else
    check_log_status "${label}_BASE" "$base_code"
  fi
  # A nonzero result with no diagnostic is not proof that the base failed the
  # same way. An empty new-signature file is pre-existing only when the head
  # actually named its failures and each of those names is on the base.
  if [[ -s "$head_sigs" && ! -s "$new_sigs" ]]; then
    echo "${label}=pre-existing exit=${head_code}"
    check_print_signatures "${label}_NEW" "$new_sigs"
    check_print_signatures "${label}_PREEXISTING" "$old_sigs"
    check_preexisting=$((check_preexisting + 1))
    return 0
  fi
  echo "${label}=failed exit=${head_code}"
  if [[ -s "$head_sigs" ]]; then
    check_print_signatures "${label}_NEW" "$new_sigs"
    check_print_signatures "${label}_PREEXISTING" "$old_sigs"
  else
    echo "${label}_NEW=unclassified"
    echo "${label}_PREEXISTING=none"
  fi
  check_new=$((check_new + 1))
  check_note_blocking "$label"
  return 1
}

check_step() {
  local label="$1" code=0
  shift
  if check_is_contract "$label"; then
    set +e
    check_kept "$label" check_contract_pair "$label" "$@"
    code=$?
    set -e
    return "$code"
  fi
  set +e
  CHECK_TREE=head CHECK_CONTRACT_LABEL="" ISOLATE_SRC="${worktree:-$PWD}" check_kept "$label" check_run_isolated "$@"
  code=$?
  set -e
  if [[ "$code" -eq 0 ]]; then
    echo "${label}=passed"
    return 0
  fi
  if [[ "$code" -eq 2 ]]; then
    echo "${label}=unavailable"
    check_note_blocking "$label"
    return 2
  fi
  echo "${label}=failed exit=${code}"
  check_note_blocking "$label"
  return 1
}

# The harness's own runner tests the subject in parallel and prints a report of
# each failure: a pull request may predate the runner, or change it.
# macOS cannot mount a private /tmp; the preload redirects those paths. It is
# read from the harness: the subject's tree can hold symlinks to host files.
# Arguments select test files; without any the whole suite runs.
check_unit_tests() {
  local runner=(bun --no-env-file /opt/harness/scripts/run-tests.ts)
  if [[ "$(uname -s)" == Darwin ]]; then
    runner+=(--preload /opt/harness/scripts/sandbox-tmpdir-preload.ts)
  fi
  check_step UNIT_TESTS "${runner[@]}" "$@"
}

check_live_pricing() {
  local head="$1" paths
  if [[ ! "$check_base_commit" =~ ^[0-9a-f]{40}$ ]] ||
    ! paths="$(git -C "$ROOT" diff --no-ext-diff --no-renames --name-only "$check_base_commit" "$head" -- \
      scripts/generate-cursor-pricing.ts scripts/retained-cursor-pricing.ts scripts/check-cursor-pricing-coverage.ts \
      src/pricing.ts src/pricing-data.ts src/models.ts src/model-config.ts \
      test/pricing.test.ts test/selectable-pricing.test.ts test/fixtures/cursor-pricing-models.txt \
      test/fixtures/selectable-catalog.json test/fixtures/pricing-offline)"; then
    echo "LIVE_PRICING=unavailable (cannot classify the pricing diff)"
    check_note_blocking LIVE_PRICING
    return 1
  fi
  if [[ -z "$paths" ]]; then
    echo "LIVE_PRICING=skipped (no pricing changes)"
    return 0
  fi
  check_step LIVE_PRICING bun --no-env-file scripts/generate-cursor-pricing.ts --check
}

# Install this trusted checkout's own dependencies unless a completed
# install is recorded for the current bun.lock. The archived pull-request
# tree is never the install root: its bun install stays inside the sandbox.
# CURSOR_API_KEY is unset for this command. The install runs as its own
# session so a signal sent only to this script stops it and its children.
# A failed or cancelled install returns that status and does not record
# completion.
check_harness_deps_ready=0
check_harness_lock_hash() {
  [[ -f "$ROOT/bun.lock" ]] || return 1
  python3 -c 'import hashlib, pathlib, sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$ROOT/bun.lock"
}
check_harness_deps_complete() {
  local hash recorded
  [[ -d "$ROOT/node_modules" && -f "$ROOT/node_modules/.harness-install" ]] || return 1
  hash="$(check_harness_lock_hash)" || return 1
  recorded="$(cat "$ROOT/node_modules/.harness-install")" || return 1
  [[ "$recorded" == "$hash" ]]
}
check_install_harness_deps() {
  [[ "$check_harness_deps_ready" -eq 1 ]] && return 0
  if check_harness_deps_complete; then
    check_harness_deps_ready=1
    return 0
  fi
  local code=0 hash
  isolate_supervise "$ROOT" env -u CURSOR_API_KEY bun install --frozen-lockfile || code=$?
  if [[ "$code" -ne 0 ]]; then
    if [[ "$code" -lt 128 ]]; then
      echo "bun install --frozen-lockfile failed in the harness checkout (exit ${code})." >&2
    fi
    return "$code"
  fi
  if [[ ! -d "$ROOT/node_modules" ]]; then
    echo "bun install --frozen-lockfile finished in the harness checkout but node_modules is still missing." >&2
    return 1
  fi
  hash="$(check_harness_lock_hash)" || {
    echo "bun install --frozen-lockfile finished in the harness checkout but bun.lock could not be hashed." >&2
    return 1
  }
  printf '%s\n' "$hash" > "$ROOT/node_modules/.harness-install" || {
    echo "bun install --frozen-lockfile finished in the harness checkout but the completion marker could not be written." >&2
    return 1
  }
  echo "Harness dependencies installed."
  check_harness_deps_ready=1
}

check_main() {
  cd "$ROOT"
  local live=0 live_narration=0 live_compaction=0 live_shell=0 live_switch=0 live_image=0 live_read=0 live_error=0 live_mcp=0 target="" arg
  while [[ "$#" -gt 0 ]]; do
    arg="$1"
    shift
    case "$arg" in
      --commit)
        if [[ ! "${1:-}" =~ ^[0-9a-f]{40}$ ]]; then
          echo "--commit needs a commit of 40 lowercase hex characters." >&2
          exit 2
        fi
        check_pin="$1"
        shift
        ;;
      --live) live=1 ;;
      --live-narration) live_narration=1 ;;
      --live-compaction) live_compaction=1 ;;
      --live-shell) live_shell=1 ;;
      --live-switch) live_switch=1 ;;
      --live-image) live_image=1 ;;
      --live-read) live_read=1 ;;
      --live-error) live_error=1 ;;
      --live-mcp) live_mcp=1 ;;
      --help|-h) usage ;;
      -*) usage ;;
      *)
        [[ -z "$target" ]] || usage
        target="$arg"
        ;;
    esac
  done
  [[ -n "$target" ]] || usage
  check_parse_target "$target" || usage
  if [[ "$check_ask_tools" -eq 1 ]]; then
    check_require_tools || exit 2
  fi
  trap check_cleanup EXIT
  local fetched
  fetched="$(check_fetch_commit)" || exit 2
  check_fetched="$fetched"
  echo "Check commit: $fetched"
  if [[ -n "${CURSOR_REVIEW_TRUST_SHA:-}" ]]; then
    if [[ ! "${CURSOR_REVIEW_TRUST_SHA}" =~ ^[0-9a-f]{40}$ ]]; then
      echo "CURSOR_REVIEW_TRUST_SHA must be 40 lowercase hex characters." >&2
      exit 2
    fi
    if [[ "${CURSOR_REVIEW_TRUST_SHA}" != "$fetched" ]]; then
      echo "Fetched ${fetched}, not the trusted ${CURSOR_REVIEW_TRUST_SHA}. Refusing to archive or run it. If the pull request has moved on, --commit ${CURSOR_REVIEW_TRUST_SHA} checks the trusted one." >&2
      exit 2
    fi
  fi
  compare_dir="$(mktemp -d "${TMPDIR:-/tmp}/cursor-pr-compare-${pr}.XXXXXX")"
  check_open_logs "$fetched"
  # Trusted checkout only, before archive, sandbox mounts, or the key.
  local install_code=0
  check_kept HARNESS_INSTALL check_install_harness_deps || install_code=$?
  if [[ "$install_code" -ne 0 ]]; then
    exit "$install_code"
  fi
  worktree="$(mktemp -d "${TMPDIR:-/tmp}/cursor-pr-check-${pr}.XXXXXX")"
  # Archive the recorded commit: the pull request can move while git archive runs.
  git -C "$ROOT" archive "$fetched" | tar -x -C "$worktree"
  if [[ -e "$worktree/.git" ]]; then
    echo "The fetched tree contains git metadata. Refusing to run it." >&2
    exit 2
  fi
  cd "$worktree"

  echo "Check root: $worktree"
  echo "Pull request: $pr"
  local checks=0
  check_step INSTALL bun install --frozen-lockfile --ignore-scripts || checks=$?
  if [[ "$checks" -eq 2 ]]; then
    echo "ISOLATION=unavailable"
    exit 2
  fi
  if [[ "$checks" -eq 0 ]]; then
    check_step BUILD bun run build || checks=$?
    if [[ "$checks" -eq 0 ]]; then
      check_step TYPECHECK bun run typecheck || checks=$?
    fi
    if [[ "$checks" -eq 0 ]]; then
      # These checks are independent once the subject builds. Preserve every
      # new failure while still collecting the other contracts and unit results.
      # An unavailable boundary still stops immediately. A contract failure
      # whose diagnostics already fail on the merge base does not close the
      # live credential gate. Install, build, typecheck, unit tests, live
      # pricing, and new contract failures do.
      local phase=0 spec label runtime script rest
      for spec in "${CHECK_CONTRACTS[@]}"; do
        label="${spec%%:*}"
        rest="${spec#*:}"
        runtime="${rest%%:*}"
        script="${rest#*:}"
        phase=0
        check_step "$label" "$runtime" "/opt/harness/scripts/$script" /src || phase=$?
        if [[ "$phase" -gt "$checks" ]]; then checks="$phase"; fi
        if [[ "$checks" -eq 2 ]]; then break; fi
      done
      if [[ "$checks" -ne 2 ]]; then
        phase=0
        check_live_pricing "$fetched" || phase=$?
        if [[ "$phase" -gt "$checks" ]]; then checks="$phase"; fi
      fi
      if [[ "$checks" -ne 2 ]]; then
        phase=0
        check_unit_tests || phase=$?
        if [[ "$phase" -gt "$checks" ]]; then checks="$phase"; fi
      fi
    fi
    if [[ "$checks" -eq 2 ]]; then
      echo "ISOLATION=unavailable"
      exit 2
    fi
  fi

  local live_code=0 action hosts=0 host_changed=0
  # A host release can break what the provider reads from it without any diff:
  # until the record names the installed releases, every live run is owed.
  if [[ "$check_ask_hosts" -eq 1 ]]; then
    check_host_versions || hosts=$?
  fi
  if [[ "$hosts" -eq 1 ]]; then
    host_changed=1
    live=1 live_narration=1 live_compaction=1 live_shell=1 live_switch=1 live_image=1 live_read=1 live_error=1 live_mcp=1
    echo "An installed OpenCode release is not the one the live runs last passed on, so every live run is needed. Once they pass, record the installed releases in ${CHECK_HOST_VERSIONS_FILE}."
  fi
  action="$(check_live_action "$live" "$checks")"
  case "$action" in
    skip)
      echo "LIVE_TEST=skipped"
      echo "Pass --live only when this change needs a live OpenCode run. Passing checks does not grant CURSOR_API_KEY."
      ;;
    skip-failed)
      echo "LIVE_TEST=skipped"
      echo "Checks failed, so the live test did not run and did not receive CURSOR_API_KEY."
      ;;
    skip-untrusted)
      echo "LIVE_TEST=skipped"
      echo "Passing checks is not a decision to trust this revision. Set CURSOR_REVIEW_TRUST=1 and CURSOR_REVIEW_TRUST_SHA to the reviewed commit. CURSOR_API_KEY was not passed."
      ;;
    skip-no-key)
      echo "LIVE_TEST=skipped"
      echo "CURSOR_API_KEY is unset, so the live test did not run."
      ;;
    run)
      echo "Loading /src/dist/plugin.js with opencode1 and /src/dist/plugin-opencode2.js with opencode."
      echo "The PLUGIN_LOADED lines of these runs are the review's plugin proof. A config generated for a worktree is not."
      echo "CURSOR_REVIEW_TRUST=1 was set separately from the check result."
      # Fetch the reviewed head again so a concurrent push is still refused.
      check_refuse_moved_commit "$fetched"
      set +e
      check_kept LIVE_TEST check_run_live "$worktree"
      live_code=$?
      set -e
      ;;
    *)
      echo "LIVE_TEST=failed unknown action" >&2
      exit 2
      ;;
  esac
  if [[ "$live" -eq 1 && "$action" != run ]]; then check_note_live_needed LIVE_TEST; fi

  if [[ "$live_narration" -eq 1 ]]; then
    action="$(check_live_action "$live_narration" "$checks")"
    if [[ "$action" == run ]]; then
      check_refuse_moved_commit "$fetched"
      local narration_code=0
      check_kept NARRATION_EVAL check_run_live_narration "$worktree" || narration_code=$?
      if [[ "$narration_code" -gt "$live_code" ]]; then live_code="$narration_code"; fi
    else
      echo "NARRATION_EVAL=skipped ($action)"
      echo "NARRATION_QUESTION=skipped ($action)"
      check_note_live_needed NARRATION_EVAL
    fi
  fi

  local compaction_code=0 compaction_action touched=0
  # Without the flag the diff decides, as for the other scenarios: a change to
  # compaction needs the live run whether or not the reviewer asked for it.
  if [[ "$live_compaction" -eq 0 ]]; then
    check_live_touching LIVE_COMPACTION "$fetched" "${CHECK_COMPACTION_PATHS[@]}" || touched=$?
    if [[ "$touched" -eq 0 ]]; then live_compaction=1; fi
  fi
  if [[ "$live_compaction" -eq 0 ]]; then
    # Not needed, or not decidable; failed checks do not change either answer.
    compaction_action=none
    echo "LIVE_COMPACTION=skipped"
    if [[ "$touched" -eq 2 ]]; then
      check_note_live_needed LIVE_COMPACTION
      echo "The diff could not be verified, so the live compaction test did not run and did not receive CURSOR_API_KEY."
      compaction_code=2
    else
      echo "The diff does not touch compaction, so the live compaction test did not run and did not receive CURSOR_API_KEY."
    fi
  else
    compaction_action="$(check_live_action "$live_compaction" "$checks")"
    if [[ "$compaction_action" != run ]]; then
      check_note_live_needed LIVE_COMPACTION
    fi
  fi
  case "$compaction_action" in
    none) ;;
    skip-failed)
      echo "LIVE_COMPACTION=skipped"
      echo "Checks failed, so the live compaction test did not run and did not receive CURSOR_API_KEY."
      ;;
    skip-untrusted)
      echo "LIVE_COMPACTION=skipped"
      echo "Passing checks is not a decision to trust this revision. Set CURSOR_REVIEW_TRUST=1 and CURSOR_REVIEW_TRUST_SHA to the reviewed commit. CURSOR_API_KEY was not passed."
      ;;
    skip-no-key)
      echo "LIVE_COMPACTION=skipped"
      echo "CURSOR_API_KEY is unset, so the live compaction test did not run."
      ;;
    run)
      if [[ "$host_changed" -eq 1 ]]; then
        # A new host release needs it whatever the diff touches.
        touched=0
      else
        set +e
        check_compaction_touching "$fetched"
        touched=$?
        set -e
      fi
      if [[ "$touched" -eq 0 ]]; then
        echo "CURSOR_REVIEW_TRUST=1 was set separately from the check result."
        check_refuse_moved_commit "$fetched"
        set +e
        check_kept LIVE_COMPACTION check_run_live_compaction "$worktree"
        compaction_code=$?
        set -e
      elif [[ "$touched" -eq 1 ]]; then
        echo "LIVE_COMPACTION=skipped"
        echo "The diff does not touch compaction, so the live compaction test did not run and did not receive CURSOR_API_KEY."
      else
        echo "LIVE_COMPACTION=skipped"
        echo "The diff could not be verified, so the live compaction test did not run and did not receive CURSOR_API_KEY."
        check_note_live_needed LIVE_COMPACTION
        compaction_code=2
      fi
      ;;
    *)
      echo "LIVE_COMPACTION=failed unknown action" >&2
      exit 2
      ;;
  esac
  if [[ "$compaction_code" -gt "$live_code" ]]; then
    live_code="$compaction_code"
  fi

  local scenario_code=0
  check_live_scenario LIVE_SHELL shell "background shells" "$live_shell" "$checks" "${CHECK_SHELL_PATHS[@]}" || scenario_code=$?
  if [[ "$scenario_code" -gt "$live_code" ]]; then live_code="$scenario_code"; fi
  scenario_code=0
  check_live_scenario LIVE_SWITCH switch "model switching" "$live_switch" "$checks" "${CHECK_SWITCH_PATHS[@]}" || scenario_code=$?
  if [[ "$scenario_code" -gt "$live_code" ]]; then live_code="$scenario_code"; fi
  scenario_code=0
  check_live_scenario LIVE_IMAGE image "image saves" "$live_image" "$checks" "${CHECK_IMAGE_PATHS[@]}" || scenario_code=$?
  if [[ "$scenario_code" -gt "$live_code" ]]; then live_code="$scenario_code"; fi
  scenario_code=0
  check_live_scenario LIVE_READ read "host media reads" "$live_read" "$checks" "${CHECK_READ_PATHS[@]}" || scenario_code=$?
  if [[ "$scenario_code" -gt "$live_code" ]]; then live_code="$scenario_code"; fi
  scenario_code=0
  check_live_scenario LIVE_ERROR error "the errors a host receives" "$live_error" "$checks" "${CHECK_ERROR_PATHS[@]}" || scenario_code=$?
  if [[ "$scenario_code" -gt "$live_code" ]]; then live_code="$scenario_code"; fi
  scenario_code=0
  check_live_scenario LIVE_MCP mcp "MCP tool placement" "$live_mcp" "$checks" "${CHECK_MCP_PATHS[@]}" || scenario_code=$?
  if [[ "$scenario_code" -gt "$live_code" ]]; then live_code="$scenario_code"; fi

  echo "CHECK_SUMMARY pr=${pr} checks=${checks} new_contracts=${check_new} preexisting_contracts=${check_preexisting} blocking=${check_blocking:-none} live_exit=${live_code} live_needed=${check_live_needed:-none}"
  if [[ "$checks" -ne 0 || "$live_code" -ne 0 ]]; then
    exit 1
  fi
  # Checks passed, but a live scenario the diff or a flag asked for did not
  # run: not a success for a caller that reads only the exit code.
  if [[ -n "$check_live_needed" ]]; then
    exit 3
  fi
  exit 0
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  check_ask_hosts=1
  check_ask_tools=1
  check_main "$@"
fi
