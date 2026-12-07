# TODO

Order of the shell items: background notices first, then cancel-on-timeout (each
command the host moves to the background later sends a notice), then #150 and the
native redesign. On 1.x, #150 needs only the notice decision.

- [ ] Recognize OpenCode 2.x's background notices. The host sends
  [`<background-result kind="shell" id=… state=… command=…>`](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/core/src/shell/result.ts#L79-L100);
  `OPENCODE_SHELL_NOTIFICATION` (`src/language-model.ts`) matches a `<shell …>`
  form the host no longer sends. A notice beside tool results is then read as a
  new user message: the held Run is not continued with those results, and a
  settled step replayed with a late notice opens another Run. Compaction and
  recovery read it the same way:
  - a notice-only turn that fails is saved as a lost request, so the next
    compaction imports the history instead of summarizing in place;
  - a notice between the messages of a lost request hides their match, so the
    import holds that request twice;
  - right after a compaction the notice is sent as the user's request, without
    the text that continues the task;
  - a rebuild that keeps only the latest tool results drops them when a notice
    follows (`extractPromptHistory`).

  - [ ] Replace the old form, and match the new one strictly: complete wrapper,
    final states only, nothing before or after it. A user-run command's "The
    following shell command was executed by the user:" text stays a user message.
  - [ ] Decide what a compaction does with a delivered completion notice. As a
    host note it is sent again after each summary that replaces the checkpoint
    (#238), so a finished job is announced twice, and it shares the 64K-character
    limit with instruction notes (`rememberCheckpointHostNotes`), which a few
    long notices can push out. Prefer keeping instructions and dropping
    completion notices a checkpoint already held; an undelivered one still waits.
  - [ ] Decide the other kinds from their own sources: `subagent`, `codemode`,
    `image` and `video`.
  - [ ] Move the shell-notice cases in `test/host-notes.test.ts`,
    `test/host-notes-run.test.ts` and `test/run-error-host.test.ts` to the new
    form, add the four compaction and recovery cases above, then check a notice
    beside a pending result on a live host.

- [ ] Stop Cursor's cancel-on-timeout shells at their deadline on OpenCode 2.x.
  The host [moves a foreground command that reaches its `timeout` to the
  background](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/core/src/tool/plugin/shell.ts#L655-L687)
  instead of killing it. `prepareCursorShellArgs` leaves the deadline to the
  host for every `timeout_behavior` except background, and
  `captureCursorShellResult` does not know the host's "Command moved to the
  background" result. The command keeps running while Cursor gets that text as
  stdout with exit code 0 instead of a timeout.
  - [ ] Stop the command at Cursor's deadline and report `timeout`. If the host
    moves a command to the background for another reason, such as the user's own
    action, report it as backgrounded, never as a successful exit. OpenCode 1.x
    kills the command itself and needs no change.
  - [ ] Cover streamed and unary results, then verify on a live host that the
    process is gone after the deadline.

- [ ] Redesign shell handling around native OpenCode execution and eradicate
  unnecessary provider duplication. Preserve the current fixes while designing
  the replacement; passing supervisor tests alone does not justify keeping it.
  - [ ] Trace the latest OpenCode 1.x and 2.x execution, permission, background,
    timeout, cancellation, output, and completion contracts from their actual
    sources. Start with the [classic shell tool](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/tool/shell.ts),
    [2.x shell tool](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/core/src/tool/plugin/shell.ts),
    [2.x shell service](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/core/src/shell.ts),
    [public shell endpoints](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/protocol/src/groups/shell.ts),
    and [plugin context](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/plugin/src/promise/plugin.ts).
    Verify supported access from the plugin rather than inferring missing
    capabilities from the shell hook alone.
  - [ ] Let native tools own foreground execution, shell selection, permissions,
    process groups, deadlines, cancellation, and OpenCode 2.x background jobs and
    completion notices. The 2.x host keeps local commands across a planned server
    restart through its process daemon; remote workspaces and an unavailable
    daemon run them from the server. Keep launch authorization on the native
    tool path; direct shell creation must not bypass its permission checks.
  - [ ] Keep only the Cursor protocol adapter: map Cursor numeric shell IDs to
    native handles, translate output/status/exit results and soft-background
    handoffs, and serve the required terminal view from native output. On 2.x
    the tool result carries the shell ID, PID and output file, while the plugin's
    `ctx.shell` has only the `create.before` hook. Verify hard deadlines, bounded
    reads, handle retention, and restart behavior. A native handoff clears the
    command's deadline, so a soft window followed by Cursor's hard deadline
    needs its own answer.
  - [ ] Keep AwaitShell and recovery working without `terminals/<id>.txt`. Polls
    need the record's header and footer, and a rebuild after a dropped Run counts
    such a read as answered by the provider (`isTerminalRecordRead`). Native
    output files have neither, so the terminal view must supply both.
  - [ ] Decide how the host's own completion notice meets #150's rules: one report
    per shell when AwaitShell already returned the result, and none after Stop.
    The host sends it, so the provider can only filter it.
  - [ ] Retain a classic fallback only for a demonstrated native capability
    gap. Document the gap and the smallest required emulation; do not impose it
    on OpenCode 2.x or add compatibility-layer or alternate-host dependencies.
    The 1.x shell tool has no background jobs: a timeout kills the command.
  - [ ] Remove redundant supervisor, collector, lifeline, polling, wrapper,
    startup-injection, and job-file code and their implementation-specific
    tests once native behavior replaces them. Keep independent catalog-spill
    storage and necessary protocol translation; update README and changelog.
  - [ ] Validate rebuilt, loaded providers in both native hosts with scripted
    Cursor traffic: foreground results, fast and long background commands,
    soft/hard timeouts, denial, interruption, daemon survival, output polling,
    host completion notices, and concurrent sessions. On 2.x a Cursor background
    shell must also appear in the host's job list, and a client's Stop must end
    it ([discussion #132](https://github.com/oakimov/cursor-opencode-provider/discussions/132)).
    Run regression, strict compiler, architecture, and package checks before
    declaring the redesign complete.

- [ ] Tell the model when a Cursor-managed background shell finishes
  ([#150](https://github.com/oakimov/cursor-opencode-provider/issues/150) holds
  the requirements and acceptance criteria). Decide first whether 2.x gets its
  own watcher or waits for the native jobs above, which bring the host's notice;
  1.x needs the watcher either way. Finish the notice item above first: its
  decision on notices after a compaction applies to these notes too.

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
