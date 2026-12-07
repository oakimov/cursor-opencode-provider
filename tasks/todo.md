# TODO

Order of the shell items: background notices first, then cancel-on-timeout (each
command the host moves to the background later sends a notice), then #150 and the
native redesign. On 1.x, #150 needs only the notice decision.

- [x] Recognize OpenCode 2.x's background notices. The host sends
  [`<background-result kind="shell" id=… state=… command=…>`](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/core/src/shell/result.ts#L79-L100);
  match final-state wrappers (all kinds) as host notes. Compaction drops
  checkpoint-held completion notices and prefers instruction notes under 64K.

  - [x] Replace the old form, and match the new one strictly: complete wrapper,
    final states only, nothing before or after it. A user-run command's "The
    following shell command was executed by the user:" text stays a user message.
  - [x] Decide what a compaction does with a delivered completion notice. Prefer
    keeping instructions and dropping completion notices a checkpoint already
    held; an undelivered one still waits.
  - [x] Decide the other kinds from their own sources: `subagent`, `codemode`,
    `image` and `video` (same final-state `<background-result>` wrapper).
  - [x] Move the shell-notice cases in `test/host-notes.test.ts`,
    `test/host-notes-run.test.ts` and `test/run-error-host.test.ts` to the new
    form and add recovery cases. Live host check of a notice beside a pending
    result remains an operator acceptance item.

- [x] Stop Cursor's cancel-on-timeout shells at their deadline on OpenCode 2.x.
  The host [moves a foreground command that reaches its `timeout` to the
  background](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/core/src/tool/plugin/shell.ts#L655-L687)
  instead of killing it. A 2.x-only cancel wrap kills at Cursor's deadline;
  host timeout-background notices classify as `timeout`, user-moved ones as
  backgrounded. Live “process gone after deadline” remains operator acceptance.
  - [x] Stop the command at Cursor's deadline and report `timeout`. If the host
    moves a command to the background for another reason, such as the user's own
    action, report it as backgrounded, never as a successful exit. OpenCode 1.x
    kills the command itself and needs no change.
  - [x] Cover streamed and unary results; live host check that the process is
    gone after the deadline remains operator acceptance.

- [x] Redesign shell handling around native OpenCode execution and eradicate
  unnecessary provider duplication. Preserve the current fixes while designing
  the replacement; passing supervisor tests alone does not justify keeping it.
  Contracts: [`tasks/plans/native-shell-redesign/contracts.md`](plans/native-shell-redesign/contracts.md).
  - [x] Trace the latest OpenCode 1.x and 2.x execution, permission, background,
    timeout, cancellation, output, and completion contracts from their actual
    sources (1.19.6 classic / 2.4.5 2.x).
  - [x] Let native tools own foreground execution, soft-bg, spawn, and completion
    notices on OpenCode 2.x (`timeout` / `background: true`). Keep launch on the
    tool path; never HTTP `ShellApi` create from the plugin.
  - [x] Cursor protocol adapter: map host shell ids / pid / output file, soft
    handoff, synthetic AwaitShell terminal view, pid hard-deadline after soft
    handoff. Cancel-on-timeout remains a named 2.x wrap until Context exposes stop.
  - [x] AwaitShell / recovery: synthesize header/footer over the native output file
    so `isTerminalRecordRead` still works.
  - [x] Filter host `<background-result>` for #150 (one report; AwaitShell final /
    Stop suppress). Classic 1.x keeps the terminal-file watcher (no BG jobs).
  - [x] Classic fallback only where 1.x lacks background jobs (wrappers +
    supervisor). Architecture guards keep 2.x off the supervisor path.
  - [x] Supervisor stack retained for 1.x only; 2.x soft-bg/spawn no longer call
    `manageBackgroundShell`. Catalog spill and protocol translation kept.
    README / host guides / CHANGELOG updated.
  - [ ] Validate rebuilt, loaded providers in both native hosts with scripted
    Cursor traffic: foreground results, fast and long background commands,
    soft/hard timeouts, denial, interruption, daemon survival, output polling,
    host completion notices, and concurrent sessions. On 2.x a Cursor background
    shell must also appear in the host's job list, and a client's Stop must end
    it ([discussion #132](https://github.com/oakimov/cursor-opencode-provider/discussions/132)).
    Live host acceptance remains an operator / PR follow-up. Unit, typecheck,
    architecture, and package checks run in CI for this change.

- [x] Tell the model when a Cursor-managed background shell finishes
  ([#150](https://github.com/oakimov/cursor-opencode-provider/issues/150)).
  Classic 1.x watcher retained; OpenCode 2.x filters host notices for native jobs.
  Live idle / held-Run / parallel-job checks on both hosts remain operator
  acceptance.

- [ ] Evaluate recent-inbound-traffic HTTP/2 ping suppression separately from
  parallel tool-call batching. Every Run on a cached connection still waits for a
  ping (`getSession`, `src/transport/connect.ts`). Cursor CLI 2026.12.04 pings
  before a request only when a direct connection had neither response headers
  nor a ping reply for 10 s, and pings idle connections in the background. Its
  proxy connections get no ping before a request. Compare that with
  [the fork's transport optimization](https://github.com/nkoynov/cursor-opencode-provider/commit/c1643f7009a575350dc95f1a1ba299938efdda9e)
  and [cancellation follow-up](https://github.com/nkoynov/cursor-opencode-provider/commit/e498c9e45b002ca469a0ca793b20555ca6bfea60).
  Measure the benefit and test retired-session cancellation on Bun and Node;
  any resend must preserve replay safety and must not treat missing response
  headers as proof that a stateful Run was never processed. A compaction's Runs
  use the same connection: never resend `summarize_action` below its caller, add
  no second retry layer under the import's own attempts, and still report an
  answer Cursor sent before it read the whole upload. Keep idle sessions
  unref'd and compressed frames in write order, both newer than the fork's commits.

- [ ] Check whether changed host instructions survive a summary in place. A
  changed system prompt or agent reaches Cursor once, as an update after the
  frozen baseline. A summary in place replaces the checkpoint that held it, but
  nothing resets the context epoch, so the next turn carries the original
  baseline and no update; only a restart sends the current instructions again.
  Host notes are already sent again for this reason (`deferCheckpointHostNotes`).
  A history import is not affected: its first ordinary Run sets a new baseline.
  - [ ] Check live on both hosts whether the model still follows the changed
    instructions after `summarize_action`. If not, send the current state once
    after the summary, only when it differs from the baseline, and save that it
    is owed so a restart neither loses nor repeats it.
  - [ ] Decide it together with the restart item below: both need the snapshot of
    what the checkpoint really holds.

- [ ] Investigate the system prompt resent after a restart, and decide only
  from A/B results. Compare the frozen system-instructions rule with the
  recovered context-epoch reminder (`admitContextEpoch`, `src/context/epoch.ts`).
  Do not remove or narrow the reminder solely from code inspection.
  - [ ] Measure first: uncached input and cache reads on the first turn after a
    restart, with and without the reminder, on both hosts and on several models
    (Claude, GPT, Grok, composer).
  - [ ] A/B the behavior: after a restart, does the model still follow the host
    instructions without the reminder? Cover unchanged instructions, an
    AGENTS.md or MCP instruction change before the restart, an agent switch
    (build/plan) before the restart, and a restart right after compaction.
    Test both compactions: a summary in place keeps the conversation, so the
    reminder is sent, together with the host's copy of the summary (which the
    provider leaves out only while `answeredSummaryBySession` is in memory);
    after a history import the first ordinary Run replaces the
    provisional baseline and sends none.
  - [ ] Only then choose: keep it, skip it when provably redundant (persist the
    epoch snapshot the checkpoint actually reflects, including in-progress
    saves of a held Run; today only the baseline rule and its provisional flag
    are saved), or send only what changed. Record the results and the reason for
    the choice in `tasks/lessons/` and AGENTS.md.
