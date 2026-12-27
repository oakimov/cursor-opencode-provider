# Review harness setup

First-time guide for maintainers: supply credentials, run a review, and
understand what GitHub receives.

Agents follow the detailed procedure in [pr-review.md](pr-review.md). Review
criteria are in [review-rules.md](review-rules.md).

Nothing in this repository starts a review automatically. The default way is one
Cursor Cloud Agent for each pull request, on its Linux machine: you launch it,
read the preview, then approve a send. Running the same scripts on your own Linux
or macOS machine is the alternative. Each check has its own copy of the commit,
temporary folders and logs, and each review its own artifact directory, so runs
do not disturb each other, also in one checkout. Approval to post is not approval to merge.

## Harness architecture

### What it does

The harness is the maintainer tooling around a manual `caeliq-reviewer` review.
It does **not** decide that a diff is correct; a human (or Cloud Agent following
[pr-review.md](pr-review.md)) still reads the code. The harness:

1. **Isolates untrusted PR code** — `scripts/isolated-check.sh` archives the PR
   head and runs install/build/typecheck/tests inside a Linux namespace or macOS
   sandbox. Review-posting secrets stay outside that boundary. NixOS is detected
   by its missing `/usr/bin` tools: the boundary then mounts `/nix/store`
   read-only and links a fixed list of system tools into `/usr/bin`.
2. **Structures the review** — the agent writes a private ledger
   (`scripts/review-ledger.py`) and a structured `review.json`, then
   `scripts/review-publish.py` renders a COMMENT payload.
3. **Gates publication** — `show` freezes bytes and prints `PREVIEW_SHA256=`;
   only an exact local `approve` lets `post` talk to GitHub. Artifacts live in
   gitignored `.review-artifacts/` (or `REVIEW_ARTIFACT_DIR`).
4. **Optionally live-tests the plugin** — after a separate trust decision,
   `--live` runs the reply smoke test. A trusted diff that touches compaction
   (`CHECK_COMPACTION_PATHS`) checks native compaction on both majors with
   `CURSOR_API_KEY`, also without `--live-compaction`. A trusted diff that touches
   background shells runs the [shell scenario](#native-shell-lifecycle) without
   a flag, and one that changes what the next model receives runs the
   [model switch scenarios](#model-switch-scenarios).

Trusted local edits use `scripts/test-harness.py` (full suite / Docker backend).
That path is not the untrusted-PR boundary.

| Piece | Role |
|-------|------|
| `.cursor/skills/review/SKILL.md` | Agent review procedure |
| `docs/pr-review.md` | Agent publication / isolation rules |
| `scripts/review-publish.py` | start → bind → render → stamp → show → approve/deny → post |
| `scripts/review-ledger.py` | private completion evidence |
| `scripts/isolated-check.sh` / `isolate-run.sh` | untrusted PR checks |
| `scripts/live-shell.py` | live completion across a restart, for parallel jobs and during compaction on OpenCode 1.x and 2.x; native job visibility, Stop, daemon handoff, and hard deadline on 2.x |
| `scripts/live-switch.py` | live sessions switched between Cursor and a scripted strict model, and compacted by either, on both majors |
| `scripts/live-image.py` | two generated images saved under one name on both majors: the first file is kept, the second is saved beside it, and Cursor is told where |
| `scripts/live-read.py` | a PNG, a PDF and (2.x) a WAV read in one step through each major's native read tool, against a local Cursor stand-in: the image reaches Cursor with its read, the others as text |
| `scripts/live-error.py` | Cursor errors before the stream opens and inside it, on both majors, against the same stand-in: a final one ends the turn after its one Run with Cursor's message and class, a transient one is sent again, a Run cut after a tool result, or lost while the host runs a command, is rebuilt from history |
| `scripts/cursor-standin.mjs` | loopback stand-in for Cursor's API and agent host, used by `live-read.py`, `live-error.py` and `live-mcp.py`; it needs no account |
| `scripts/live-mcp.py`, `scripts/mcp-standin.mjs` | MCP tools of four local servers on both majors: Cursor and another provider get the placement the host chose, and Cursor calls them directly and through Code Mode, including a tool whose own name repeats its server and a call that sends only the combined name |
| `scripts/live-host-versions.txt` | the OpenCode releases every live run last passed on |
| `scripts/review-model-contracts.mjs` | catalog invariants and OpenCode 2.x alias selection against archived source |
| `scripts/review-model-cache-contract.mjs` | Node localhost Run capture across equal-timestamp cache generations and recovery after corrupt metadata |
| `scripts/review-retention-contracts.mjs` | expiry, quarantine recovery, provenance, writer temps and inherited test settings against archived source |
| `scripts/review-supervisor-contracts.mjs` | idle wait cleanup, record finalization and payload shutdown after supervisor or group-leader death on Linux |
| `scripts/review-compaction-contracts.mjs` | summarize wire shape, history cap, persistence, host hook registration, and Cursor's edit rows in another model's request |
| `scripts/review-compaction-retry.mjs` | history-import replay, shared retry budget, native Stop during backoff, usage settlement, checkpoint preservation, and model switches in repeated words or after a summary, in Node against the archived build |
| `scripts/review-plan-contracts.mjs` | a later CreatePlan write keeps its own failure after a parallel refusal, and a remote close during receipt cleanup still settles the queued terminal frames |
| `scripts/review-mcp-name-contracts.mjs` | advertised MCP identities, combined names, hyphenated servers, dash collisions, display versus exec reconstruction, and web-alias suffix matches against archived source |
| `scripts/review-helper-isolation-contracts.mjs` | helper retries, reduced catalogs, lookup races, late helper results, retry budgets and summary seeds against the archived build |
| `scripts/run-tests.ts` | runs the test files in parallel and reports failures, for CI, both harnesses and local runs |
| `scripts/review-upkeep.py` | state, proofs and instruction sync for the [review-upkeep skill](../.cursor/skills/review-upkeep/SKILL.md) |
| `scripts/complete-resolutions.py` | finish approved thread resolves after a confirmed review |
| `scripts/cloud-agent-install.sh` | Cloud Agent bootstrap |
| `eval/review/` | offline detection fixtures and scorer |

### What the automated tests cover

The unit suite exercises harness correctness with fakes — no live GitHub, no Cloud
Agent, no model call, and (unless a test opts in under the network guard) no
Cursor. Passing tests do **not** mean the review skill finds real defects.

| Suite | File | Focus |
|-------|------|-------|
| Publication | `test/review-publish.test.ts`, `test/review-publish-updates.test.ts`, `test/review-publish-threads.test.ts` | App/PAT auth, preview approval, privacy refusals, artifact retention; summary updates in place; native inline re-review anchors and recovery, thread resolve, evidence/ledger gate |
| Isolated check | `test/isolated-check.test.ts` | targets, missing tools, sandbox PATH and secrets, step and live-run selection, kept logs |
| Cancellation | `test/check-cancellation.test.ts` | live-test deadlines and cleanup, a signal to only the script's pid, effective OpenCode permissions |
| Live scripts | `test/review-scripts.test.ts` | cloud install, live-test and its graders, review rule scopes, OpenCode configuration |
| Subject contracts | `test/review-model-contracts.test.ts`, `test/review-model-cache-contract.test.ts`, `test/review-retention-contracts.test.ts`, `test/review-supervisor-contracts.test.ts`, `test/review-compaction-contracts.test.ts`, `test/review-plan-contracts.test.ts`, `test/review-mcp-name-contracts.test.ts`, `test/review-helper-isolation-contracts.test.ts` | catalog and cache behavior, persistence, shell process ownership, compaction retry, later CreatePlan outcomes, MCP name routing, helper isolation, independent phase results and broken controls |
| Eval fixtures / scorer | `test/review-eval.test.ts` | Case orchestration fixtures, mount excludes answer keys, ledger compare, score detection vs false positives |
| Test runner | `test/run-tests.test.ts` | parallel arguments, the failure report and what survives a crash, a timeout or a cancelled run, redaction |
| Upkeep | `test/review-upkeep.test.ts` | audit state, proofs that a scenario catches its error, and drift between Greptile, Bugbot, Cursor rules and the review skill |
| Documentation links | `test/doc-links.test.ts` | Every in-repository Markdown link opens an existing file and GitHub heading anchor; whether the section supports the link is the review's documentation check |

The test preload clears inherited `CURSOR_PROVIDER_CACHE_TTL_MS` so expiry
fixtures use the default policy. A test may set its own override and pass it
to child writers, but must restore it before returning. A leaked override
fails that test and is cleared before the next one. Subprocess regressions in
`test/test-isolation.test.ts` exercise inherited settings and that recovery.

After build and typecheck, isolated PR checks run the harness's catalog,
model-cache, retention, supervisor, compaction, compaction-retry, CreatePlan,
MCP-name and helper-isolation probes and the subject unit suite independently. A contract failure
stays visible while the other checks run; an unavailable boundary stops them.
Each contract also runs on the merge base. A failure with the same scenario
and diagnostic on a completed base run is reported as pre-existing and leaves
the live credential gate open. If the changed behavior reaches that failure,
report it on the reviewed head and name the base provenance.
Incomplete output, a newly failing scenario, and disappearance of a feature
the base exercised block the live credential. A new contract failure, or an
install, build, typecheck, or unit-test failure, does. Contract probes use synthetic input,
and their expected values come from upstream metadata or the retention contract,
not another output of the same implementation. They do not measure an agent's
ability to discover unrelated defects.

Pricing changes also run `LIVE_PRICING` against the archived PR head. It
compares the generated snapshot with public Grok Build docs inside the same
credential-free boundary. The network must reach `docs.grok.com` and any
official provider pricing pages the generator needs. Record the result
separately from `check:pricing` and the authenticated OpenCode smoke test.

New review evidence also records each candidate's status on the exact PR
head. A defect declared present must remain a finding even when another
commit fixes it; that fix appears separately in the summary. Rendering rejects
missing head assessments and contradictory dispositions. See
[the revision rules](pr-review.md#reviewed-head-and-fixes-elsewhere) for the
version 3 ledger/result fields and retained-preview compatibility. Failed checks
also require a diagnosis beyond baseline provenance: an in-scope defect remains
a finding; an unknown cause keeps the review incomplete. See
[failed-check diagnosis](pr-review.md#failed-check-diagnosis). These tests
verify the gate, not whether an agent's assessment is correct. Maintainers
still test reviewer behavior before accepting an instruction change.

Re-review keeps one summary post, updated in place on the same head and on a
new head, and publishes current-diff findings as native
code threads. Existing inline findings bind their comment snapshots so their
bodies can be updated without duplication. A summary receipt alone does not
complete publication: every approved inline anchor needs readback, and partial
or uncertain writes remain pending. See
[re-review publication](pr-review.md#re-review-and-thread-resolution).

### Running the tests

`bun run test` runs the test files side by side, three workers for two CPU cores
because many files mostly wait. A test that sets no limit of its own gets 20 s.
Each file gets a fresh process state and its own TMPDIR, so files cannot depend on
each other. `test/timings.json` holds recorded file times, and the slowest files
start first; a file without a time starts before them. Refresh the times with
`bun run test:timings` when files are added, split or become much slower. Any
other argument goes to `bun test`, such as `./test/session.test.ts`,
`-t "name"` or `--parallel=2` on a busy machine.

CI, publishing, `scripts/test-harness.py` and `scripts/isolated-check.sh` all
use this runner. The isolated check runs the harness checkout's own copy
against the pull request, so it also works for a head that predates the runner.
The macOS CI job also runs the tests of the review scripts inside the sandbox that
the isolated check uses, where the system's `git` and `python3` do not work. Take
a PATH for such a test from `SYSTEM_PATH`, which has working ones.

#### Diagnosing a failed run

A failure prints a report between `TEST_REPORT_BEGIN` and `TEST_REPORT_END`.
For each failed test it has the error, that test's output, how the child
processes it started ended, the command that runs it again, the tests that ran
before and beside it, the machine's load, and the file's time against its
recorded one. A test of 4.5 s or longer adds the processes, handles and files it
still had. Files left in TMPDIR are listed with the test that last changed them.
When a test process was killed, the runner stops what it left running before it
lists and removes its TMPDIR; if something cannot be stopped, the files stay. On
macOS a detached process is found only when its command names that directory.

| Where it ran | What is kept |
|---|---|
| Your checkout | `test-results/run-<time>/`: `report.txt`, `output.log`, `junit.xml`, `run.json` (commit, versions, load, file times) and `files/` (what each test file did, and copies of its leftovers); the last ten runs |
| CI and publish | the same directory as the `test-diagnostics-<job>-<attempt>` artifact for 14 days, and the report in the job summary |
| `scripts/test-harness.py` | `HARNESS_LOGS=` names it: every check's output, and on the native backend the run directory |
| `scripts/isolated-check.sh` | `CHECK_LOGS=` names it: the output of every step, the contract probes and live runs included, and the unit test reports under `test-results/` when the key was withheld |

The logs are written while the tests run, so they also explain a worker that
crashed, a cancelled job and a run stopped at its limit of 20 minutes
(`CURSOR_TEST_LIMIT_MINUTES`); the report then has the failures up to that point
and the tests that were still running. A relative `CURSOR_TEST_RESULTS` starts
in the caller's directory. `CURSOR_TEST_KEEP=1` keeps a passing Bun run.
Each runner rotates its own ten most recent completed reports. Directories
without its `.completed` marker stay in place, including interrupted runs.

The runner limits saved output to 64 Mi characters and drops an unfinished
line at the limit. The Python harness logs keep roughly 8 Mi characters at
each end. The isolated check copies up to 5,000 regular files and 64 MiB
from the unit reports, skipping links and sensitive paths. Saved text uses
`scripts/lib/secret-patterns.json` and credential variable values for redaction.
The terminal still receives the original test output.
When the output cannot be saved, because the disk is full or python3 does not
run, the check says so and goes on without the copy.
A test adds its own evidence with `note` or `noteProcess` from
`test/diagnostics.ts`.

### Keeping the tests and instructions current

The [review-upkeep skill](../.cursor/skills/review-upkeep/SKILL.md) audits the
tests, probes, evals and reviewer instructions against the changelog and merged
pull requests, and changes them where an error got past. It is not tied to a
pull request. `scripts/review-upkeep.py` lists the work since the last audit,
compares separate disposable copies with and without the error
(a proof counts only for the working tree it ran on), and keeps the previous and the open audit in the skill's `state.json`. Its
`sync` command, which the unit suite also runs, compares `.greptile/`,
`.cursor/rules/`, `.cursor/BUGBOT.md` and the review skill.
Every recorded error also needs a decision on an eval case and a reviewer rule,
and `finish` asks what reading the audit's own diff found.

### Live OpenCode tests

Unit tests never load a real OpenCode process against Cursor. The live path
does: it builds this package, writes a private OpenCode config that loads the
checkout's plugin, and runs a non-interactive `opencode run --standalone` that
must reply exactly `pong`.

`scripts/live-test.sh` (via `bun run live-test`):

- Loads **OpenCode 2.x** (`opencode` → `dist/plugin-opencode2.js`) and
  **OpenCode 1.x** (`opencode1` → `dist/plugin.js`). A missing binary for either
  major fails the run.
- Requires `CURSOR_API_KEY` (see the [API key setup guide](https://docs.grok.com/build/agents-window/security/api-keys#create-a-key)). If unset, prints
  `LIVE_TEST=skipped` and exits 0 — it does not call Cursor.
- Uses `scripts/configure-opencode.sh` as the only config writer (default
  `.opencode-local/`; `OPENCODE_REVIEW_HOME` relocates the private roots).
- Proves the worktree plugin from the run itself. The run must log
  `CURSOR_REVIEW_PLUGIN=<path> version=` once and
  `CURSOR_REVIEW_PLUGIN_INIT count=1 path=<path>` once. A missing, wrong, or
  duplicate plugin fails that major. Default model is `cursor/default`
  (`OPENCODE_LIVE_MODEL` overrides it).
- `LIVE_FRAMES major=<n> unknown=<layouts>` lists unknown frame layouts by
  field number and wire type, even on an interrupted Run. A skipped decode
  or unreadable layout appears as `?`. With no unknowns, a terminal pump
  gives `none` and missing completion evidence gives `unrecorded`. Investigate
  drift against the base. The report alone does not fail the run.
- `LIVE_TEXT_DELTA` reports whether accepted text deltas carried field #3
  (`present`, `absent`, or both). `unrecorded` means there was no such trace.
  A successful reply without that field leaves its live coverage unverified.
  Neither report prints the id or message contents.
- Needs a deadline command: GNU `timeout` / `gtimeout`, or `LIVE_TEST_TIMEOUT`
  naming an executable that accepts `SECONDS COMMAND...`.

**Trusted local checkout** (your own tree, not an untrusted PR archive):

```bash
bun run build
bash scripts/configure-opencode.sh
export CURSOR_API_KEY=...   # required to actually run; otherwise skipped
bun run live-test
```

**Untrusted pull request** — only after isolated checks pass **and** an
explicit trust decision for that exact commit:

```bash
scripts/isolated-check.sh <pr-number-or-url> --commit <40-char-sha>   # no key yet
# After you decide to trust the printed/archived commit SHA:
CURSOR_REVIEW_TRUST=1 CURSOR_REVIEW_TRUST_SHA=<40-char-sha> \
  scripts/isolated-check.sh <pr-number-or-url> --commit <40-char-sha> --live
```

`--commit` keeps both runs on the reviewed commit when the pull request moves on.
`--live` re-fetches the PR head, refuses a SHA other than the trusted one, and
only then forwards `CURSOR_API_KEY` into a fresh boundary that runs **this
checkout's** `scripts/live-test.sh` (read-only harness mount + private config
under the boundary temp). Passing unit tests never sets the trust variables. A
failed check never receives the key. The PR's own `scripts/live-test.sh` is not
executed.

#### Which run proves the plugin

For a review, the required proof is the `--live` run of `isolated-check.sh`. It
loads the archived copy of the trusted commit, `/src/dist/plugin.js` on OpenCode
1.x and `/src/dist/plugin-opencode2.js` on 2.x (on macOS the same files under
the private directory that stands in for `/src`), and every live script must log
that path once with its version and init count 1, per major. The key reaches
that run only, after the trust decision for that exact commit.

A live script run from a linked worktree is optional and proves only that
worktree's `dist/`. It passes the key to that tree's code without the boundary,
so run it only on code you trust as your own. `configure-opencode.sh` alone
proves nothing: a config that no OpenCode process loaded is not evidence, and a
`PLUGIN_LOADED` line has to come from the run it is recorded for.

#### Where a review checkout goes

`isolated-check.sh` needs no worktree. It archives the commit into a new
directory under `TMPDIR` (else `/tmp`) and removes it on exit. It needs `bun`,
`git`, `python3` and `node` on `PATH`; without one it names what is missing and
exits 2 before it fetches anything. For a checkout to
read or build, use a new directory in the same place, not a fixed path such as
one under `/agent`, which can belong to root on a cloud agent:

```bash
review_tree="$(mktemp -d "${TMPDIR:-/tmp}/pr-review.XXXXXX")/tree"
git fetch origin <head-sha>
git worktree add --detach "$review_tree" <head-sha>
# when the review ends, also after a failure:
git worktree remove --force "$review_tree" && rmdir "$(dirname "$review_tree")"
git worktree list   # the review tree must be gone
```

For narration changes, add `--live-narration` with the same trust variables.
On a trusted local build, run
`OPENCODE_LIVE_MODEL=cursor/default bash scripts/live-test.sh --narration`.
Repeat with the affected model and a different model family. Each host gets a
fresh sample file and permission to read only that file. The model must select
it, give a specific progress update, read it once and return the random value.
The review wrapper observes the original completion field and the grader
checks the order of the host's JSON events. It reports categories without
printing the note or answer.

| `NARRATION_EVAL` | Evidence |
|---|---|
| `marked` | A thinking block with a positive marker became the visible note. |
| `fallback` | An unmarked thinking block became the visible note. |
| `text-control` | Cursor sent ordinary text. The display worked but promotion was untested. |
| `inconclusive` | The host output matched but the source was missing or ambiguous. The live run continues, and promotion stays unverified. |
| `failed` | Check model compliance, read status, event order and wire evidence before attributing a defect. The live run fails. |

Use the independent bytes in `test/narration.test.ts` to challenge the negative
and missing flags even when a live model produces only text controls.

After the read-only control, `--live-narration` fetches the PR head again.
If it still matches the trusted commit, the harness runs
`scripts/live-question.py` in a fresh sandbox. Locally, run
`python3 scripts/live-question.py` on a trusted build. Each run copies
`eval/narration/loader.py` and `settings.json` into a fresh workspace, starts
its own `opencode serve` with its own config, and sends the same prompt:
look at the loader, then ask before changing anything. The host allows only
read, glob, grep, list, question and edit. The script answers the first
option of every question through the host's own API (`/question` on 1.x,
session forms on 2.x) and waits for the turn to end.

The grader reads the transcript while the question is pending and again
after the turn ends. At both points it checks that the expected plugin
initialized exactly once. Both views must show the same explanation in one
visible text part before the question, without repeats. A note added after the
reply fails as `not-visible-before-answer`. The host must record the chosen
answers, and the explanation must never appear in reasoning.
The model must not edit before the answer, nor in the same step as the
question, and must edit `loader.py` after it. Whether the edit matches the
chosen option is not checked. Reasoning parts count as hidden. The wire
observer records the marker, a short hash and the length of each thinking
block and text run, plus the question, which comes from Cursor's AskQuestion
(`ask`) or a direct call to the host's question tool (`tool`). The observer
reads the marker from the original bytes, so it also works on a build whose
schema predates the field. The grader matches the normalized text by hash
and length. Duplicate or malformed markers make the result inconclusive.
A marked block found anywhere in a reasoning part, or a block marked
`narration: false` found in visible text, fails the run, also when the host
joined it to the blocks around it. Blocks shorter than 24 characters are
left out of that search, since they can occur in other text by chance.

Defaults: `cursor/claude-opus-5-5` with variant `High`, one run per major.
Set `OPENCODE_LIVE_MODEL` (with `OPENCODE_LIVE_VARIANT`, if needed),
`NARRATION_QUESTION_RUNS` and, for a local run, `NARRATION_QUESTION_OUT`: a
new or empty directory that keeps each run's transcript, wire record and
edited file, failed runs included. The isolated check does not keep them.
Each run prints `NARRATION_QUESTION_RUN` with its result and the host and
wire order, and each major prints a count per result. The eval ends with
[`MODEL_STATS`](#model-usage) lines for both majors, failed runs included.

| Result | Evidence |
|---|---|
| `marked` | The visible explanation came from a thinking block with `narration: true`. Only this counts as live marker coverage. |
| `fallback` | It came from an unmarked thinking block. |
| `text-control` | Cursor sent it as ordinary text. Promotion was untested. |
| `inconclusive` | The visible text matched no single wire block, or the wire record was unreadable. |
| `failed` | The reason says what failed. `hidden-marked` means a marked block was kept as reasoning. `no-explanation` can also be the model asking without explaining, and `question-failed` the host rejecting its question call. |

A trusted diff that touches `CHECK_COMPACTION_PATHS` runs the live compaction
check with the same trust variables, with or without `--live-compaction`; the
flag never runs it for a diff that does not. The harness checks the PR diff
before forwarding the key. The
boundary mounts this checkout's `src` and `node_modules` beside `scripts`
so the context helper loads this checkout's catalog. `scripts/isolated-check.sh`
installs the harness checkout's dependencies itself, and counts them ready only
after a completed install that matches `bun.lock`. A failed install fails the
run. On macOS, the harness
stages these three directories under a private parent so Bun can resolve
dependencies without access to the rest of the checkout. The
local equivalent, `scripts/live-compaction.sh`, plants facts, forces two
summaries and checks that the original conversation answers the recall prompt.
`scripts/compaction-eval.sh` additionally scores the stored summary and the
follow-up answers. Its import scenario preserves the host transcript and
starts Cursor with an empty checkpoint cache. Use `EVAL_COMPACTION_SCENARIOS`
to select a space-separated subset of `s1 s2 s3 s4`. The grader has its own
configuration, denies all tools, and reads the summary as data. Set
`OPENCODE_REVIEW_HOME` for the live check or `OPENCODE_EVAL_HOME` for the eval
to retain private logs and results in a fresh subdirectory.

#### Native shell lifecycle

Use the live shell scenario when reviewing background shell routing or
completion delivery. It covers [issue #150](https://github.com/oakimov/cursor-opencode-provider/issues/150)
and [discussion #132](https://github.com/oakimov/cursor-opencode-provider/discussions/132).

| Check | Evidence |
|---|---|
| OpenCode 1.x restart | A detached shell finishes while the server is down. Its original session receives one synthetic notice containing real shell output and finishes a follow-up turn after restart. |
| OpenCode 2.x visibility and Stop | The owning session lists the Cursor-spawned shell as a native job. Cancelling it through the native job API prevents the payload from writing its completion marker. |
| OpenCode 2.x restart | A managed daemon handoff restores the same job and shell handles. The original session receives one completion and finishes a follow-up turn. |
| Parallel jobs, both majors | One turn starts two background shells that finish in reverse order. Each produces exactly one notice, matched on 2.x to its own shell handle. On 1.x the probe waits for each follow-up to finish before releasing the next job, so both completions use the idle session's synthetic notice path. |
| Completion during compaction, both majors | A shell finishes after Cursor's summary request starts and before it ends. Compaction completes, and the session then receives one notice after the summary and finishes a follow-up turn. |
| OpenCode 2.x hard deadline | The deadline wrapper from the checkout's build runs through the native shell API, without a model. It exits 124 without signalling its payload. The payload ignores the group SIGTERM the host sends and is gone after the host's SIGKILL. |

Run on a trusted Linux or macOS checkout with both native binaries and Python 3.9+
available. The script uses private profiles, loopback APIs, and fixed shell
fixtures. It skips if `CURSOR_API_KEY` is unset. The default live model is
`cursor/composer-2.5`, which `OPENCODE_LIVE_MODEL` can override.

```bash
bun run build
python3 -B scripts/live-shell.py
```

For a pull request, `scripts/isolated-check.sh` selects this scenario itself. It
prints `LIVE_SHELL_DIFF` for each changed shell module, file that imports one,
or completion-notice parser (`CHECK_SHELL_PATHS`). The scenario then runs after
passing checks under the same head and credential gate as `--live`. Setting the
trust variables is therefore enough to pass it the key:

```bash
CURSOR_REVIEW_TRUST=1 CURSOR_REVIEW_TRUST_SHA=<40-char-sha> \
  scripts/isolated-check.sh <pr-number-or-url>
```

Without them, the check says that the revision needs the scenario and withholds
the key. Pass `--live-shell` to run it for a diff that touches none of those
files. A diff that cannot be read fails the check.

The run ends with [`MODEL_STATS`](#model-usage) lines, one record for each model
call in the session transcripts plus subtotals, also after a failed scenario.
A failed scenario prints the compaction error, probe state, summarize trace,
redacted transcript, server log tail and process tree before the session
directory is removed.

Record the `LIVE_SHELL` results separately from the reply smoke test and
supervisor contract probes. These checks use the native APIs that back job
controls. Interactive rendering in a client needs separate evidence.

#### Model switch scenarios

Use these when a diff changes what a model receives after another one answered
or compacted: edit rows, the identity of the latest answer, summaries, or the
host's history rewrites.

| Scenario | Evidence |
|---|---|
| `rows` | Cursor fails one edit and creates files in parallel. A Chat and a Responses model then accept the history and receive each stored edit row once. Back on Cursor, the conversation is rebuilt once, knows the failed edit, and stays warm. |
| `same-words`, `same-words-restart` | The other model answers in Cursor's exact words: after an edit, after a new fact, and after the same request. Cursor rebuilds each time and knows what happened. The second name also restarts OpenCode before returning. |
| `other-compactor` | The other model writes the summary and OpenCode stops at once. After the restart Cursor rebuilds from the host's history. |
| `cursor-compactor` | Cursor summarizes in place. Its conversation stays warm through the tail OpenCode 1.x replays, the 2.x summary message and a restart. Another model's later turn is still noticed. |
| `same-request-after-summary` | Cursor summarizes in place. The other model then gives a new fact and repeats the request and words of Cursor's last turn. Cursor rebuilds and knows the fact. |
| `imported-history` | Cursor compacts a history the other model wrote, and the next turns continue from that import. |
| `automatic`, `automatic-other` | A low context limit makes OpenCode compact by itself, once. Cursor's own summary keeps the conversation; the other model's replaces it. Cursor then knows the first fact and stays warm. OpenCode 2.x compacts before it sends the question, so after its own summary Cursor has to answer it at once. |
| `automatic-long-request` | The same with a question too long for the recent turns OpenCode 1.x keeps. There the question goes to a Cursor model with a lower limit, which makes 1.x compact before sending it too. |
| `overflow`, `overflow-other` | The other model's history is over the measured limit of `cursor/gpt-5.4-mini`, so the provider refuses it and OpenCode compacts inside the turn. The turn is answered with the newest fact, and the next one stays warm. |

Cursor is live. The other model is a server inside the script with an OpenAI
Chat and a Responses endpoint. It refuses a request whose tool calls and outputs
do not pair up, as strict backends do, and repeats the words it is told to. It
needs no account, quota or network, so a failure is not another provider's.

```bash
bun run build
python3 -B scripts/live-switch.py
```

`LIVE_SWITCH_SCENARIOS="rows same-words"` selects scenarios,
`OPENCODE_LIVE_MODEL` another Cursor model, and `OPENCODE_CONFIG_ROOT` another
built tree, such as the merge base. A failed scenario does not stop the others.
All scenarios take about 11 minutes. The overflow ones always use
`cursor/gpt-5.4-mini`.

`OPENCODE_LIVE_FREE_MODELS="<model> …"` also sends the `rows` history to real
models of the `opencode` provider. Each prints a `FREE` line. A spent quota or no
answer is `inconclusive` and does not fail the run; a refused history or a lost
edit does.

`scripts/isolated-check.sh` prints `LIVE_SWITCH_DIFF` for each changed file in
`CHECK_SWITCH_PATHS` and runs the scenarios under the same rules as the shell
one. `--live-switch` runs them for any other diff. Every review also runs the
offline versions, which need no key: the `switch-*` conditions of
`COMPACTION_RETRY_CONTRACTS` and the edit row checks of `COMPACTION_CONTRACTS`.
The same Node probe checks what the first Run after compaction receives.
`pending-modern` and `pending-classic` require one copy of a request compacted
before delivery. `stopped-modern` and `stopped-classic` require zero copies of
a checkpointed request after Stop, even when it quotes an opening tag and
the host drops the following reminder part. `pending-quoted-classic` keeps a
different attempted request whose quoted reminder is the only change.

#### Generated image scenario

`scripts/live-image.py` asks Cursor, in one session per major, for a red circle
and then a blue square, both under one file name. The first save must keep that
name. The second must land in the same folder as `<name>-<hash12>[-<n>]<ext>`
with other bytes, leave the first file unchanged, and reach Cursor: the answer
names the second file. The host caches, where the images land, are reached
through a symlink and the workspace is not. Each path the provider reports to
Cursor must name the saved file in that linked form, not its realpath, and the
save tool's title must name the same path, absolute or relative to the
workspace as the host names it. Each save asks for the project assets folder outside the
workspace and for the edit, so the scenario allows only those.

```bash
bun run build
python3 -B scripts/live-image.py
```

`OPENCODE_LIVE_IMAGE_MODEL`, else `OPENCODE_LIVE_MODEL`, picks another Cursor
model; the default is `cursor/composer-2.5`. It prints
`LIVE_IMAGE_<major>_FIRST`, `LIVE_IMAGE_<major>_SAME_NAME`, `MODEL_STATS`, and
`LIVE_IMAGE`. Four image generations take a few minutes.
`scripts/isolated-check.sh` prints `LIVE_IMAGE_DIFF` for each changed file in
`CHECK_IMAGE_PATHS` and runs it under the same rules as the shell scenario;
`--live-image` runs it for any other diff.

#### Host media read scenario

`scripts/live-read.py` starts `scripts/cursor-standin.mjs`, a stand-in for
Cursor's API and agent host on loopback, and points each major at it. The
stand-in asks for a PNG and a PDF read in one step, and on OpenCode 2.x also a
WAV, and records each `read_result` it receives. The PNG's must carry the
file's bytes. The others must carry their text and no data: OpenCode 2.x
detaches only media the model takes and adds an error to the text of any other
read. The stand-in signs its agent host with its own CA, reaches the provider
through `HTTPS_PROXY`, and refuses to tunnel any other host, so no request
leaves the machine and no Cursor account or model is used. It needs `openssl`.

```bash
bun run build
python3 -B scripts/live-read.py
```

It prints `LIVE_READ_<major>_<EXT>` for each file and `LIVE_READ`.
`scripts/isolated-check.sh` prints `LIVE_READ_DIFF` for each changed file in
`CHECK_READ_PATHS` and runs it under the same trust gate as the other
scenarios, without `CURSOR_API_KEY`; `--live-read` runs it for any other diff.

#### Cursor error scenario

`scripts/live-error.py` uses the same stand-in to fail turns, and checks what
each host shows and how many Runs Cursor receives. A provider error reaches a
host by more than one path, and a host can read it on one and lose it on
another, so the cases cover both sides of the stream's opening:

| Case | Failure or control | The host must |
| --- | --- | --- |
| `SETUP` | HTTP 401 on `GetServerConfig`, before any Run | show the sign-in message, with no Run |
| `LIMIT` | a usage limit as the Run's only answer | show it after one Run |
| `POLICY` | a policy block as the Run's only answer | show it after one Run |
| `ESCAPED_STATUS`, `ESCAPED_NETWORK`, `ESCAPED_RATE`, `ESCAPED_REQUESTS` | policy text whose JSON escapes create a retry or rate-limit match | preserve the decoded detail and policy classification after one Run |
| `REFUSAL` | a content refusal sent as `unauthenticated` | show it after one Run |
| `LIMIT_AFTER_TEXT` | a usage limit after some text | keep the text and show it after one Run |
| `REPEATED_ID` | the second text delta has two copies of field #3, then `unavailable` | keep the text and stop after one Run with an unsafe retry error |
| `REPLY_WRITE`, `REPLY_DRAIN` | a missing-file reply throws or fails to drain after some text | keep the text and report the specific failure after one Run |
| `TRANSIENT` | `unavailable` after some text, once | send the turn again and finish it |
| `CUT_AFTER_READ` | the Run closes without a checkpoint after some text, one read and its delivered result | keep the text and finish the turn: the provider rebuilds the Run once from host history, with the read's result |
| `CUT_AFTER_SPILL` | the same, but Cursor first stores the read's output in its own `agent-tools/` file | the same: that write needs no host result |
| `LOST_RUN` | the Run is reset while the host runs a command, and the user writes again before it ends | give the next Run the command's result from host history and the new message; the turn after that resumes its checkpoint |

OpenCode 1.x must record `APIError`. OpenCode 2.x must preserve the specific
class, such as `provider.quota`. For the two reply cases, the temporary
plugin wrapper loads `scripts/live-error-reply.mjs` to fail just the matching
session's missing-file reply. The subject's build stays unchanged.

For `TRANSIENT`, the provider trace must show an output-only interruption
and a fresh host call for that session. An internal reopen alone also sends
two Runs, so counting them cannot establish a host retry. For
`CUT_AFTER_READ` the provider must check the original Run's completed read
before reopening it once. The stand-in verifies the result delivered to the
first Run and checks the next Run's prepended history for the request,
partial answer and result, each once and in order. `CUT_AFTER_SPILL` also
requires the trace to count that one spill write.

`LOST_RUN` sends its second message only once the provider trace shows the Run
closed with one call pending, and releases the command after that. A provider
that resumes the old checkpoint fails it: the next Run then has no history
with the command's result
([#337](https://github.com/oakimov/cursor-opencode-provider/issues/337)).

The stand-in splits a text block across raw deltas with the same id and
includes timing metrics only on the first output
(`scripts/lib/cursor-frames.mjs`). The subject's encoder drops fields its schema
does not name, so it cannot stand in for Cursor here: a provider that takes such
a delta for an unknown frame fails the cases with text before the cut
([#330](https://github.com/oakimov/cursor-opencode-provider/issues/330)). When
`LIVE_FRAMES` reports a new layout, change that file with the provider.

```bash
bun run build
python3 -B scripts/live-error.py
```

It prints `LIVE_ERROR_<major>_<CASE>` for each case and `LIVE_ERROR`.
`scripts/isolated-check.sh` prints `LIVE_ERROR_DIFF` for each changed file in
`CHECK_ERROR_PATHS`, including framing, protobuf decoding, replay checks and
the records a history rebuild relies on,
and runs it like the media read scenario, without
`CURSOR_API_KEY`; `--live-error` runs it for any other diff.

#### MCP placement scenario

`scripts/live-mcp.py` starts four local MCP servers (`scripts/mcp-standin.mjs`)
on each host and runs one turn with Cursor, played by the same stand-in, and
one with a scripted model of another provider in the same location. Both must
get the MCP tools the host's own rules give them; a plugin that edits the
host's shared tool list changes the other provider's too
([#284](https://github.com/oakimov/cursor-opencode-provider/issues/284)).

| Case | Servers | Expected placement |
| --- | --- | --- |
| 1.x `DIRECT` | all, in the 1.x config form | every tool listed directly |
| 2.x `CODE_MODE` | `codemode` unset, `true` and `false`, under `mcp.servers` | only the `false` server listed directly; the others found by `search` and called inside `execute` |
| 2.x `NO_EXECUTE` | the same, with an agent that may not use `execute` | every tool listed directly |

A direct tool must be in its server's namespace, in the request and in the
catalog Cursor asks for. The rules sent to Cursor must name the servers with
direct tools, and explain `execute` only where it is offered. Every call must
return its own server's answer. One direct server also lists a tool whose own
name repeats that server's id. Cursor calls that tool by the advertised
identity and again with only the combined name. Ordinary `echo` tools, or a
call that always sends `provider_identifier` and `tool_name`, do not cover
those names. The fourth server's tool is denied and must
not be listed or found. The servers are configured in `OPENCODE_CONFIG_DIR`,
and two names contain a dot, so the provider can only place their tools by
reading that config.

```bash
bun run build
python3 -B scripts/live-mcp.py
```

It prints `LIVE_MCP_<major>_<CASE>` for each case and `LIVE_MCP`.
`scripts/isolated-check.sh` prints `LIVE_MCP_DIFF` for each changed file in
`CHECK_MCP_PATHS` and runs it like the media read scenario, without
`CURSOR_API_KEY`; `--live-mcp` runs it for any other diff. It does not show
whether a live Cursor model picks the right route.

#### Model usage

Every live script that calls Cursor ends with `MODEL_STATS` lines from
`scripts/lib/model-stats.py`: one record per call, then subtotals and a total by
category. Read the counts even when the script exits 0.

| `usage` | Meaning | Counted in |
|---|---|---|
| `present` | The host reported every step's tokens. A reported zero stays zero. | the sums |
| `partial` | Some of the call's usage is missing. | the sums and `partial_calls` |
| `unreported` | OpenCode 2.x completed the compaction and stored no token object. | `unreported_calls` |
| `missing` | Usage was expected and is not there, or the call did not finish. | `missing_calls` |

Cursor sends no token counters for its own summaries. OpenCode 2.x then stores a
completed summary without tokens, and OpenCode 1.x stores zeros, so the same
compaction is `unreported` on 2.x and `present` with a zero total on 1.x. Neither
says that the summary was free.

#### Host releases

`scripts/live-host-versions.txt` records the OpenCode releases every live run
last passed on, one `<binary> <version>` line per major, the version being the
last word of the first line `--version` prints. Each check prints a
`LIVE_HOSTS` line per binary. When an installed release differs from the
record, every live run is needed, whatever the diff touches. Once they pass on
that release, update its line in the same change. A missing record or a host
that does not answer leaves the diff to decide.

A live run the diff or a flag asked for that did not run (no trust, no
`CURSOR_API_KEY`, failed checks, or a diff that could not be read) is named in
`CHECK_SUMMARY`'s `live_needed`; the diff is read even when checks fail. With
passing checks and nothing failed, a nonempty `live_needed` exits 3, not 0.
Until each one passes, the review is incomplete. The same goes for a GitHub job
that ended `cancelled`: it did not pass. One that never got a runner has no log,
so read its annotations (`gh api repos/<owner>/<repo>/check-runs/<job id>/annotations`)
and rerun it. For the private log, each
live run names the host version and the proven plugin per major:
`live-test.sh` prints `OPENCODE_MAJOR=`, `OPENCODE_VERSION=` and
`PLUGIN_LOADED=<marker>`; `live-compaction.sh` prints
`LIVE_COMPACTION major=<n> version=` and `PLUGIN_LOADED major=<n>`; the shell,
switch, image and question scripts print `OPENCODE_VERSION major=<n>` and
`PLUGIN_LOADED major=<n>`.

#### Incorporating a live test into a review

1. Run it when the diff can break real OpenCode ↔ Cursor behavior: provider,
   protocol, transport, session, entrypoints, tools, auth, or anything unit
   tests do not exercise in a live process.
2. Skip it for docs, rules, or refactors the unit suite already covers — say
   why in the private review notes / check detail.
3. Record the live check in `review.json` like any other command check (name,
   status, `exitCode`, detail). Keep OpenCode version and plugin path in the
   **private** log; they do not belong in the public COMMENT body.
4. A live `pong` only proves plugin load and the reply path. It is not a
   substitute for reading the diff, the ledger completion passes, or eval
   detection scores.
5. To extend coverage, tighten assertions inside `scripts/live-test.sh` /
   `scripts/live-reply.py`, or add script-level regressions under
   `test/review-scripts.test.ts` (fake OpenCode, no Cursor). Do not add
   `bun test` cases that require a real `CURSOR_API_KEY` or network to Cursor.

### What evals are

`eval/review/` is a **manual detection check**: prepare a blind mount, have a
fresh reviewer produce `ledger.json` + `review.json`, then score. It never
publishes. Details: [eval/review/README.md](../eval/review/README.md).

```bash
python3 scripts/review-eval.py list
python3 scripts/review-eval.py prepare --case <id> --variant <name> --skill revised --out <dir>
# give the reviewer only <dir>/mount/ …
python3 scripts/review-eval.py score --case <id> --variant <name> \
  --review review.json --ledger ledger.json
```

- **Cases** live under `eval/review/cases/<id>/` (`base/` + `overlays/<variant>/`).
- **Answer keys** live only under `eval/review/private/<id>.json` (never in the mount).
- **Skills:** `--skill baseline` uses the frozen snapshot in
  `eval/review/baseline/`; `--skill revised` uses the current skill and guides.
- A defect counts as detected when a finding names the file and states the
  answer key's causal groups — not by title wording. Held-out cases
  (`heldout=true` in the private key) must not steer skill wording.

### Adding tests or scenarios

**Publisher / isolation regression** — add a case to the matching
`test/review-*.test.ts` file. Prefer the existing fake `gh` / sandbox patterns;
do not call GitHub or Cursor from tests.

**New eval scenario**

1. Add `eval/review/cases/<id>/base/` with a small self-contained subject
   (contract, code, tests as needed).
2. Add `overlays/<variant>/` patches (for example `buggy` / `fixed`).
3. Add `eval/review/private/<id>.json` with `heldout`, per-variant `defects` /
   `nonDefects` / `absentDefects` (paths + causal token groups). Keep the key
   out of the skill, prompt, and scorer hardcoding.
4. If the case has real orchestration worth locking in, add a fixture assertion
   in `test/review-eval.test.ts` (liveness after owner return, consumer parity,
   and so on). Those fixture checks are not detection scores.
5. `python3 scripts/review-eval.py list` should show the new id; `prepare` +
   `verify-mount` before any blind reviewer run.

Do not copy expected findings into `.cursor/skills/review/` or the offline
`PROMPT.txt` adapter. If no fresh blind reviewer ran, treat detection as
unverified.

## Setup

You need **either** GitHub App credentials **or** a personal access token (PAT).
The publisher uses one credential for every `gh` call in `post`, `threads`, and
`complete-resolutions.py`. There is no fallback from App failure to a PAT, or to
a discussion comment. The Cloud Agent `gh` login and an App client secret are
not publishing credentials.

Also needed on the machine that runs the publisher: `python3`, `gh`, and
(for the App path) `openssl`.

### GitHub App credentials

Default path. The review author is the App bot (this repository uses
`caeliq-reviewer`). The App must already be installed on the target repository
with pull-request write access (needed for the review POST and for
`resolveReviewThread` on re-review).

| Variable | Required | Purpose |
|----------|----------|---------|
| `REVIEW_APP_ID` | yes | numeric App ID |
| `REVIEW_APP_PRIVATE_KEY` | yes, unless using the file form | PEM private key body |
| `REVIEW_APP_PRIVATE_KEY_FILE` | alternative to the inline key | path to an owner-only regular PEM file (not group- or world-readable) |
| `REVIEW_APP_INSTALLATION_ID` | no | when unset, `post` looks up the installation for the PR's `owner/repo` |

Set only one of `REVIEW_APP_PRIVATE_KEY` and `REVIEW_APP_PRIVATE_KEY_FILE`.

**Cursor Cloud Agent:** store `REVIEW_APP_ID` and `REVIEW_APP_PRIVATE_KEY` as
Runtime Secrets (and `REVIEW_APP_INSTALLATION_ID` if you use it). Cloud Agents
bootstrap from `.cursor/environment.json` → `scripts/cloud-agent-install.sh`.

**Local machine:** export the same variables in the shell that will run
`review-publish.py`, or point `REVIEW_APP_PRIVATE_KEY_FILE` at a private PEM.

Omit `--token-env` so `post` mints an installation token scoped to the
repository. That token keeps the installation's granted permissions; the
returned grant must include `pull_requests: write`.

### Personal access token

Use a classic or fine-grained PAT (`ghp_…` or `github_pat_…`) when you want the
review authored by a user account, or when App secrets are unavailable.

1. Put the token in an environment variable whose name you choose (for example
   `REVIEW_PAT`). Never pass the token value on the command line.
2. Pass that **variable name** with `--token-env`:

```bash
export REVIEW_PAT=...   # prefer a secret store / paste that avoids shell history
python3 scripts/review-publish.py post --token-env REVIEW_PAT \
  "$review_dir/payload.json" "$review_dir/approval.json"
```

The named token wins over an ambient `GH_TOKEN` or `GITHUB_TOKEN`.

### Optional: Cursor API key for the live plugin test

Reviews do not need a Cursor key to publish. `CURSOR_API_KEY` is only for the
optional live OpenCode smoke test described under
[Live OpenCode tests](#live-opencode-tests). Without the key, `bun run live-test`
prints `LIVE_TEST=skipped` and exits 0. For an untrusted PR, also set
`CURSOR_REVIEW_TRUST=1` and `CURSOR_REVIEW_TRUST_SHA` to the reviewed commit
before `isolated-check.sh … --live`; passing unit tests is not that decision.

### Verify configuration

Without contacting GitHub or printing secrets:

```bash
python3 scripts/review-publish.py auth-info
```

Confirm the environment flags you expect. This does not prove write access; the
first approved `post` does.

## How to use

### Start a Cloud Agent review

1. Finish [Setup](#setup) so App Runtime Secrets (or a PAT you will pass with
   `--token-env`) are available.
2. Launch **one** Cursor Cloud Agent on this repository.
3. Paste an instruction that names the pull request. Substitute the URL:

```text
Review https://github.com/oakimov/cursor-opencode-provider/pull/N.
Follow .cursor/skills/review/SKILL.md and docs/pr-review.md.
Read the diff, the files it changes, their callers, docs/review-rules.md, and the existing review threads.
Run scripts/isolated-check.sh on that pull request with --commit and the head that bind recorded.
Perform the review procedure in `.cursor/skills/review/SKILL.md`: inventory behaviors, trace consumers, falsify candidates, then run the omission pass as a separate check, and run the failed-work retry check (the two-invocation sequence) for each relevant stateful operation. Keep the private ledger out of the payload.
Record that revision, render one structured COMMENT review with scripts/review-publish.py, and show the payload.
Use review-publish.py start for a persistent workspace. Keep the review files until confirmed publication or an explicit instruction to discard; never remove them during temporary cleanup.
Stop. Do not post, approve, or merge. An incomplete result is not a finished review.
```

4. Wait until the agent stops after `show` and reports `PREVIEW_SHA256=` (stderr).
5. Read the preview yourself. Check findings, paths, and that no secrets or
   private local paths appear.

### Approve or refuse the preview

Artifacts live under gitignored `.review-artifacts/` by default (`REVIEW_ARTIFACT_DIR`
can point at another persistent volume — not TMPDIR).

```bash
# Approve the exact digest show printed, then publish with the App:
python3 scripts/review-publish.py approve \
  "$review_dir/payload.json" "$review_dir/approval.json" "$PREVIEW_SHA256"
python3 scripts/review-publish.py post \
  "$review_dir/payload.json" "$review_dir/approval.json"

# Same publish with a PAT:
python3 scripts/review-publish.py post --token-env REVIEW_PAT \
  "$review_dir/payload.json" "$review_dir/approval.json"

# Refuse — post then makes no GitHub call:
python3 scripts/review-publish.py deny "$review_dir/approval.json"
```

If the payload changes after `show`, run `show` again and approve the new
digest. If the PR head moved, refresh the review and approve again. Keep the
workspace until confirmed publication or an explicit discard:

```bash
python3 scripts/review-publish.py cleanup "$review_dir"
python3 scripts/review-publish.py cleanup "$review_dir" \
  --discard-instruction "Discard this review."
```

If a confirmed review left approved thread resolutions unfinished:

```bash
python3 scripts/complete-resolutions.py \
  "$review_dir/payload.json" "$review_dir/approval.json"
# or: ... --token-env REVIEW_PAT ...
```

### Run the same flow locally

On a trusted machine with `python3`, `gh`, and (for the App path) `openssl`:

```bash
# Untrusted PR checks (harness checkout stays outside the archive):
scripts/isolated-check.sh <pr-number-or-url>

review_dir="$(python3 scripts/review-publish.py start owner repo N)"
python3 scripts/review-publish.py bind owner repo N "$review_dir/review.json"
# Produce review.json + ledger.json in that workspace (same schema as the agent),
# then:
python3 scripts/review-ledger.py check "$review_dir/ledger.json"
python3 scripts/review-ledger.py compare "$review_dir/ledger.json" "$review_dir/review.json"
python3 scripts/review-publish.py render "$review_dir/review.json" "$review_dir/payload.json"
python3 scripts/review-publish.py stamp "$review_dir/payload.json"
python3 scripts/review-publish.py show "$review_dir/payload.json"
# Then approve + post as above.
```

For trusted local edits (not an untrusted PR), `python3 -B scripts/test-harness.py`
(`python -B` on Windows) runs the full suite; `--diagnose` reports the selected
backend. Details of that runner stay in [pr-review.md](pr-review.md#local-checks-on-different-operating-systems).

## What gets posted

Only after `approve` of the exact preview digest does `post` call GitHub. It
creates a **pull-request review**, or updates that review's summary on every
re-review, including a new head:

| Piece | Content |
|-------|---------|
| Author | App bot (default), or the user account for a `--token-env` PAT |
| Event | `COMMENT` only — never Approve or Request changes |
| Commit | a new review: the approved `head` SHA; an update keeps the review's original commit, and the summary names the head that was reviewed |
| Summary body | review summary text, plus a stamp `<!-- cursor-review:<digest> -->` used to find the same review on retry |
| Inline comments | optional; each has repository-relative `path`, diff `line`, `side` (`LEFT`/`RIGHT`), and `body` |

Inline comments are only for findings on the current diff. Notes that are not
anchored there stay in the summary. A clean review still goes through this
publisher: non-empty summary, empty `comments` array.

Do **not** post with a PR discussion comment, `gh pr comment`, or the agent's
chat reply. Those are not a submitted review receipt.

On a re-review, the approved payload may list `resolve` actions for earlier
threads. First use `review-publish.py reviews` to inventory this reviewer's
existing post and set the result's `update` target as described in
[re-reviewing](pr-review.md#re-review-and-thread-resolution). That requires a
new approved preview. A failed update must not create a replacement post.
Thread actions run only after the review or summary update is confirmed and the thread
still matches the inventoried snapshot. Reply proposals in the payload are not
sent. Publication never merges the pull request.

Public text must use repository-relative paths or public URLs. It must not
include secret values, local paths (including `~/…`), session ids, hostnames, or
account/billing details. You still read the preview; automated redaction is not
enough.

## Optional automation

Keep the human preview gate. Reasonable additions later:

1. A launcher that opens a Cloud Agent with the instruction template and PR URL
   filled in, then stops.
2. A notifier that sends you `PREVIEW_SHA256` and the summary when `show`
   succeeds.
3. An idempotent job that runs `post` only after an `approval.json` you already
   wrote (safe to retry: a confirmed review id is not posted again).

Do not wire `post` to pull_request webhooks, Greptile credits, or green CI alone.

## Related docs

| Doc | Audience |
|-----|----------|
| [pr-review.md](pr-review.md) | Agent procedure, isolation, ledger, live test |
| [review-rules.md](review-rules.md) | What counts as a finding |
| [eval/review/README.md](../eval/review/README.md) | Offline detection scoring (not publication) |
