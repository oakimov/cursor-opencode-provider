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

- [x] Measure the HTTP/2 ping skip live, kept separate from parallel tool-call
  batching. `acquireSession` (`src/transport/connect.ts`) now skips the pre-Run
  ping on a direct connection that received data within 10 s and on every proxy
  connection, as Cursor CLI 2026.12.04 does, and resends an unanswered Run once
  ([the fork's commit](https://github.com/nkoynov/cursor-opencode-provider/commit/c1643f7009a575350dc95f1a1ba299938efdda9e)
  and [follow-up](https://github.com/nkoynov/cursor-opencode-provider/commit/e498c9e45b002ca469a0ca793b20555ca6bfea60),
  merged over the gzip queue, unref holds and `maxSessionMemory`). Compaction
  Runs keep the ping and never resend. Fixtures cover Bun and Node. Private
  direct live run 2026-12-07 (`tasks/plans/http2-ping-live/report.md`): hot
  reuse skipped ping (`idleMs=64`); after 12 s idle, ping ok; no resend.
  - [x] Direct path: skip and verify-on-reuse both completed held conversations.
    Wall times are model-dominated (T2 skip 2270 ms, T3 ping 1037 ms); ping RTT
    not isolated. Cached session was available for both follow-ups.
  - [ ] Proxy arm still open (`HTTPS_PROXY`).
  - [ ] Lost-connection resend frequency / double-process still open (needs a
    fault-injection or flaky-path run). A lost connection before response
    headers is not proof that Cursor never read the request.
  - [x] Decide whether to add Cursor CLI's background ping of idle connections
    (`pingIdleConnection: true`, `pingIntervalMs: 10000` in connect-node): **no**.
    connect-node documents that verify-on-reuse (our 10 s direct ping before a
    Run) already covers correctness and defaults `pingIdleConnection` to false;
    Cursor CLI opts in for warm keep-alive in a long-lived process. Periodic
    idle pings are not required for our unref-idle + one-shot resend model.
    Live reuse/resend counts above can still revisit this later as an optional
    latency trade, not a correctness gap.

- [x] Check whether changed host instructions survive a summary in place. A
  changed system prompt or agent reaches Cursor once, as an update after the
  frozen baseline. A summary in place replaces the checkpoint that held it;
  `reopenContextAdmissionAfterSummary` (`src/context/epoch.ts`) restores the
  admitted source snapshot to the freeze so the next turn re-sends only live
  diffs vs that baseline. Host notes already use `deferCheckpointHostNotes`.
  A history import is not affected: its first ordinary Run sets a new baseline.
  - [ ] Check live on both hosts whether the model follows the reasserted
    instructions after `summarize_action` (unit + native-compaction fixtures
    cover reopen; behavior A/B still open). Same-process reopen is enough for
    the next turn; a restart after the summary takes the recovery path below
    (kept after A/B), so an owed-persistence flag is not required while that
    reminder remains.
  - [x] Owed persistence for post-summary updates: not needed while the restart
    recovery reminder is kept (A/B decision below).

- [x] Investigate the system prompt resent after a restart, and decide only
  from A/B results. **Keep the recovery reminder.** Private live A/B
  2026-12-07 on `composer-2.5` (`tasks/plans/context-epoch-ab/report.md`): a
  post-restart system-instruction change absent from the checkpoint is
  recalled with the reminder and refused without it; omit saves ~2k uncached
  tokens but fails behavior. A change already checkpointed before restart is
  recalled on both arms.
  - [x] Measure with/without omit: arm A rawUncached 3354 / 84.4% read; arm B
    1414 / 91.4% read; both `continuity=warm`.
  - [x] Behavior: change-only-in-live-system after restart → reminder required.
  - [ ] Optional later: multi-model / both-host matrix, or send-only-what-changed
    vs checkpoint (persist epoch source snapshot). Not required for correctness.
  - [ ] Still check live: restart right after in-place summarize keeps a
    pre-summary instruction/agent change (reopen = same-process; reminder =
    restart when the checkpoint lacks it).
