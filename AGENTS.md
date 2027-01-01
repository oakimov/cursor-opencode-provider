# cursor-opencode-provider

OpenCode plugin and AI SDK `LanguageModelV3` provider for Cursor's Connect-RPC
agent protocol. TypeScript ESM; Bun installs/tests; `tsc` builds `dist/`.

## Working conventions

- Read the target and its callers before editing. Use independent wire evidence
  for protocol changes; distinguish fixture results from live host validation.
- Keep fixes targeted and preserve prompt-cache continuity. Consider both OpenCode
  majors unless the behavior belongs to one entrypoint. Do not commit unless asked.
- Support only the latest OpenCode 1.x and 2.x releases. Add no code, tests or
  backlog scope for earlier ones; when a host contract changes, replace the old
  form instead of accepting both.
- Re-run the full test suite only when material code changes were made since its
  last full run. Otherwise run only the test files the change affects.
- Run the suite with `bun run test`, never a bare `bun test`: files run in
  parallel, slowest first, and a failure leaves a report in `test-results/`.
  Read that report before running anything again. CI, publish and the harnesses
  use the same runner. Wait for what a test expects with `waitUntil` or
  `settles` (`test/wait-until.ts`), never for the time it should need, and
  overlap or fake the waits the code sets (`test/short-timers.ts`) instead of
  adding fixed ones. Wrap a helper that starts processes in
  `noteProcess` (`test/diagnostics.ts`).
- Before changing behavior, read the [lessons index](tasks/lessons.md), the general
  lessons, and the relevant host lessons. Merge incident lessons by cause; keep
  current requirements here and dated validation in private run reports.
- [tasks/todo.md](tasks/todo.md) is the backlog of future tasks, features and
  unresolved work, with their scope and acceptance criteria. Remove completed
  entries. Keep execution logs, completed checklists, review summaries and
  validation results in pull requests or private run reports, outside the backlog.
- Keep operator behavior in [README.md](README.md) and the matching
  [host guide](docs/README.md). Follow [CONTRIBUTING.md](CONTRIBUTING.md) and the
  [review rules](docs/review-rules.md), including every Greptile finding, every
  `caeliq-reviewer` review finding, and each applicable Codecov issue. User-facing changes
  need an Unreleased changelog line.
- Never leave TMPDIR remnants, from tests, scripts or your own scratch work
  (files, directories, worktrees, detached processes and their logs). Remove
  what you create before finishing; first await the writes and stop the
  processes that could recreate it (`settleRunSavesForTests`,
  `reapBackgroundSpawn`, `stopProcessesUsing`), and restore the process-wide
  host cache root that `createCursor({ cacheDir })` sets. `test/preload.ts`
  gives every test file a private TMPDIR and fails the run when anything
  is left in it, including the native host cache (`XDG_CACHE_HOME`) it points
  there; give a test that builds context, opens a Run, sets up a plugin or
  resolves the client version its own cache root (`withTempHostCache` or
  `useTempHostCache`, `test/host-cache.ts`). Node test scripts
  import `test/node-tmpdir.mjs` first for the TMPDIR guard.
- Tests never read the operator's credentials or reach Cursor. `test/preload.ts`
  points the credential store (`XDG_DATA_HOME`) into the run's TMPDIR, clears
  `OPENCODE_AUTH_CONTENT` and `CURSOR_API_KEY`, fixes `CURSOR_CLIENT_VERSION`, and refuses every
  `fetch`, redirect and socket that leaves the machine (`test/network-guard.ts`);
  a test that tries one, or leaves the store pointing elsewhere, fails. Write a
  fake credential, stub `fetch` or serve from localhost, and set a fake `HOME`
  in a test that removes `XDG_DATA_HOME`.
- Pending review artifacts are durable work, not disposable scratch. Use
  `review-publish.py start` and the gitignored `.review-artifacts/` store,
  outside TMPDIR. Keep the result, ledger, payload, frozen preview, approval,
  and publication journal until confirmed posting or an explicit maintainer
  discard instruction. No cleanup, denial, interrupted turn, failed send, or
  changed PR head authorizes deletion. Preserve legacy pending files even if
  they were mistakenly put under TMPDIR; the cleanup rule above is no exception.

## Non-negotiable provider / compatibility-layer boundary

This provider knows only OpenCode 1.x and 2.x. Compatibility layers adapt it;
this package never imports, detects, or depends on them.

- `src/`, provider tests, package metadata, lockfile and published `dist/` must not
  import/declare `@opencode-compat/*`, detect other hosts, or parse their tools,
  schemas, results, plan lifecycle, approvals, events, paths or environment.
  This includes MiMo/Kilo, Pi/OMP, DSH/DeepSeek Harness and Devin identities.
  No optional detector imports or other-provider factory/plugin aliases.
- Unknown advertised names may pass through as opaque data. Host-specific
  translation belongs in [OCP](https://github.com/oakimov/opencode-plugin-compat),
  including alternate tool vocabulary such as `exit_plan_mode` or
  `ask_user_question`. Documentation may explain that boundary.
- Consume canonical OpenCode schemas, explicit host APIs, `createCursor({ cacheDir })`
  and neutral structural contracts installed before load:
  `opencode.host.path-bridge`, `opencode.host.event-bridge`, `opencode.host.skills`
  (all through `Symbol.for`). Their shapes must not identify the installer.
- Advertise canonical schemas → normalize Cursor arguments → validate →
  execute/replay. Required fields must be complete before validation. Gate on
  the current advertised/permitted capabilities, never a host or model id.
- Without a bridge, use native OpenCode cache/data/config paths and remain fully
  functional. Load native OpenCode directly; do not wrap it with `ocp-dev`.
- Build and run `test/architecture.test.ts` after boundary changes. Its scans
  cover source, tests, metadata and built output; retain guards for every host
  family and other-provider identities. Before changing a shared contract,
  consult OCP's [tool vocabulary](https://github.com/oakimov/opencode-plugin-compat/blob/main/docs/tool-vocabulary.md)
  and verify affected host families and the loaded runtime in OCP.

## Commands

```bash
bun install
bun run typecheck          # source and test projects
bun run build              # tsc → dist/
bun run test               # whole suite in parallel; arguments go to `bun test`
bun test ./test/x.test.ts  # one file, no report
bun run test:timings       # suite + refresh of test/timings.json
bun run test:coverage      # CI's lcov run, with copied-module records stripped
bun run test:node-http2     # build + Node transport regressions
bun run check:pricing      # fixture coverage, not live regeneration
bun run generate:pricing   # live Cursor pricing/context metadata
bun run generate:images    # live-test image input of untested Cursor models
```

The executable publish surface is `dist/`; rebuild before testing a local
`file://` install. The [review-upkeep skill](.cursor/skills/review-upkeep/SKILL.md)
audits and improves the tests, harness, evals and reviewer instructions, and
`scripts/review-upkeep.py sync` checks that the Greptile, Bugbot, Cursor-rule
and review-skill copies agree. Use `sessionFixture` in tests instead of casting to
`CursorSession`. Protocol tests need independent bytes or vendor definitions.

## Architecture and entrypoints

| Owner | Source |
|-------|--------|
| Public factory + classic plugin | `src/index.ts`, `src/plugin.ts` |
| Separate host plugin APIs | `src/plugin-v2.ts`, `src/plugin-opencode2.ts`, `src/opencode2/` |
| Run lifecycle, continuations, recovery | `src/language-model.ts`, `src/session.ts`, `src/activity.ts`, `src/replay-safety.ts`, `src/lost-run-calls.ts` |
| Context, native paths, frozen epochs | `src/context/`, `src/context/epoch.ts` |
| Wire schemas, tools, persistence | `src/protocol/` |
| Auth, renewal, discovery, catalog | `src/auth.ts`, `src/auth-renewal.ts`, `src/agent-url.ts`, `src/models.ts`, `src/model-config.ts` |
| Child processes (`git`, device id, `ps`): hidden, shell-free, own stdio | `src/subprocess.ts` |
| Pricing, billing, shared plain data | `src/pricing.ts`, `src/pricing-data.ts`, `src/billing.ts`, `src/process-shared.ts` |
| HTTP/2, proxy, ordered writes | `src/transport/`, `src/stream-write.ts` |
| Background subagent launch receipt and wait | `src/child-task.ts`, `src/opencode2/child-task.ts` |
| Planning, image staging/save | `src/host-agent-mode.ts`, `src/host-plan-file.ts`, `src/image-staging.ts`, `src/image-save.ts` |
| Plan usage limits (2.x): fetch, shared cache, text, RPC, TUI and desktop display | `src/usage-limits.ts`, `src/usage-fetch.ts`, `src/usage-cache.ts`, `src/usage-format.ts`, `src/usage-ui.ts`, `src/usage-feed.ts`, `src/opencode2/usage.ts`, `src/opencode2/usage-rpc.ts`, `src/tui/`, `src/gui/` |

Package exports are defined in `package.json`. Root exports `createCursor` and
classic `CursorPlugin`; `CursorPluginV2` stays off the root. Auxiliary APIs stay
on their subpaths. `/server` resolves the 2.x module and also exports classic
`server: CursorPlugin` for the 1.18 loader.

The **1.18 v2** API and **OpenCode 2.x** are source-incompatible:

- **1.x:** classic `/plugin` owns auth/tools. `/plugin/v2` uses
  `@opencode-ai/plugin/v2/promise`, `ctx.aisdk.sdk` and `ctx.aisdk.language`;
  load it alongside classic because it has no tool domain.
- **2.x:** load only `src/plugin-opencode2.ts`. Config names the npm package without
  a subpath and the host resolves `./server`; `/plugin/opencode2` is for direct
  imports, and the host cannot install it as a spec. Export plain `{ id, setup }`, use
  local structural types, and import neither host plugin SDK. Inventory is
  in-memory through `ctx.provider.transform`, not written to config. Compile
  usages against `test/opencode2-host-contract.ts` and
  `test/opencode2-conformance.types.ts`.
- 2.x direct plugin tools need `codemode: false` and an output schema. Todo
  fallbacks are off unless `CURSOR_OPENCODE2_TODOS=1`/`true` and the catalog lacks
  them. Leave MCP registration and placement to OpenCode: the tool editor is
  shared across providers. Web search uses the native
  permission-gated backend; the public 2.x `ToolContext` cannot request approval.
- Keep host hook/permission order intact: 1.x `shell.env` follows permission;
  2.x `shell.create.before` preserves the command and shell basename through an
  executable adapter. The adapter wraps only `[-o|+o NAME]... -c <command>` and
  passes the payload shell and those options as wrapper arguments, never
  through the environment. The supervisor runs outside the launcher's process
  group (`cursor_own_group`); launcher cancellation reaches it through the
  handoff pipe, so a job survives the host's signal to that group only after
  the launcher wrote `detached`. Compaction/agent state comes from explicit host hooks.

## Auth and transport invariants

- Keep browser-session renewal (`POST /oauth/token`) separate from raw API-key
  exchange (`/auth/exchange_user_api_key`). Renew on demand, never by timer or
  after assuming an expired session can be recovered. Inspect `shouldLogout`
  even on HTTP 200; latch final rejection, back off transient errors while the
  credential is valid, and persist only if the stored credential is unchanged.
  Every Run resolves its own token; one host call, a compaction included,
  force-renews a rejected one once (`callCredential`).
- Plugins pass `getAccessToken`, not serializable tokens/keys. A raw `crsr_` or `grok_`
  key is never a Bearer token. Preserve stable OS-derived device identity.
- `apiBaseURL` owns auth/models/GetServerConfig; `agentBaseURL` owns Run.
  Legacy `baseURL` aliases only the latter. Resolve `agentUrlConfig.agentnUrl`
  once per process in memory, validate HTTPS `*.cursor.sh`, and fail closed;
  no disk memo or legacy-host fallback. GetServerConfig telemetry defaults off.
- Serialize every response-required write and await drain. A buffered failure
  is ambiguous delivery and cannot be replayed, except a compaction import,
  whose attempts each seed their own conversation. An answer Cursor sent before
  reading the whole request is the failure to report. There is no upload deadline;
  errors, Run termination and the 120 s inbound read-idle watchdog settle waits.
- Run messages of 1 KiB or more are gzipped like Cursor CLI's, with async
  `zlib.gzip` and in write order: a Run stream's `write` returns a promise
  while a message waits for compression. The opening request is compressed
  before its stream opens, so it is written before Cursor can answer. A gzip
  refusal is resent uncompressed once, only from the pass that opened the Run
  while it is replay-safe, and latches that origin uncompressed for the
  process. Fake Run servers decode frames with `decodeFramePayload`.
- Initial and replacement uploads own temporary abort/host-Stop listeners;
  continuation delivery and the active pump use their current call's signal.
  Detach temporary listeners after upload so an ordinary tool-step abort keeps
  the held Run alive. Replacement callbacks must not capture the first signal.
  An abort of the pumping step with nothing owed (OpenCode 1.x Stop aborts
  before the stream is cancelled) sends `cancel_action` like any Stop; only a
  write still waiting for drain resets the Run at once.
- Local cancellation resets buffered streams with `NGHTTP2_CANCEL`; `destroy()`
  must work after `end()`. Retiring a cached connection must let siblings drain,
  never destroy them. Direct and proxy connections use `maxSessionMemory: 256`.
  Idle sessions are unref'd; live streams and health-check pings hold a ref.
- Like Cursor CLI, ping a cached direct connection before a Run only after 10 s
  (wall clock) without a connect, ping reply, response or data; never ping a
  proxy one. A Run on an unpinged connection resends its frames once, on a new
  connection, only if Cursor sent no response headers and refused the stream,
  sent a GOAWAY that excludes it, or the transport was lost (decided at the
  stream's first terminal event). Compaction Runs always ping, through a proxy
  too, and never resend. Do not background-ping idle connections
  (`pingIdleConnection`): connect-node's verify-on-reuse path is what we already
  do, its default for idle ping is off, and a periodic ping would keep warm
  sockets the unref-idle model deliberately drops.
- Decode Cursor's error title/detail and retry verdict like Cursor CLI: required
  actions, final error codes, `isRetryable: false` and bare `permission_denied`
  end the turn. A failure after the stream opened is an `error` stream part,
  never a rejected stream: 2.x classifies and stops retrying only from the part.
  Final and auth failures reach both hosts as `APICallError` with a JSON
  `responseBody` holding the same sanitized message,
  `x-should-retry: false`, a status below 500 and a message without OpenCode 1.x
  retry triggers (`src/errors.ts`); the Connect code stays on `cause`. A content
  refusal sent as `unauthenticated` is a 400 and never renews the token. A
  `hostRetryable` failure is the exception: an `APICallError` with
  `isRetryable: true`, `x-should-retry: true` and no status, so both hosts retry.

## Context, identity and persistence

- Forward the host system prompt plus provider guidance as one `global`
  system-instructions rule. Never read instruction/skill bodies yourself,
  seed `root_prompt_messages_json`, or use `system_prompt_override` as a carrier.
  History for an uncheckpointed Run goes in `seedHistoryUserText`.
- A Run the host stopped stays open until Cursor ends it. A turn with tools
  waits for that before it judges the session (`stoppedRunsEnded`: helper
  isolation, answered steers, quiet wakes), not for the save that follows, which
  must not prune blobs: it can run beside the next Run.
- Freeze the workspace base and baseline rule per conversation. Later agent,
  skill, MCP or prompt changes ride chronological user-context updates; they
  must not remint the conversation or rewrite its baseline. Recover the saved
  baseline after restart, and reassert live instructions chronologically on
  recovery (keep that reminder: live A/B showed a post-restart instruction
  change absent from the checkpoint is dropped without it). An in-place
  `summarize_action` reopens the admitted source snapshot to that freeze
  (`reopenContextAdmissionAfterSummary`) so the next turn re-sends live diffs
  the replaced checkpoint no longer holds.
  Deduplicate concurrent builds and reuse equal bytes. One exception: a
  compaction's history-import Run carries the compaction call's prompt, so its
  baseline is provisional (snapshot field 23) and the conversation's first
  ordinary Run replaces it once, with no update.
- Rediscover tools, subagents and plugin metadata, then retain epoch order and
  append new ids. Advertisement is separate from current execution permission:
  a shrinking nonempty catalog keeps frozen advertisement but restricts exec;
  a host-empty lifecycle call advertises `[]` and never waits for a sibling.
  Explicit compaction can retain advertisement while refusing execution.
- RequestContext tools are names-only; full definitions come from the current
  session catalog on exec #36. Omit `RequestContext.tools`, fs MCP descriptors
  and `AgentRunRequest.mcp_tools`. Skill paths/descriptions require advertised
  `skill` and a usable location; never send their content or freeze the list.
- Prefer `x-opencode-session-id` over affinity fallbacks. A daemon's session
  workspace comes from host request context, not its process cwd. Persisted
  host-agent/prompt markers must not remint a conversation. OpenCode 2's
  `session.generate` (`/btw`, warming) reads the sticky conversation and never
  writes its checkpoint, blobs, provenance, epoch or receipts; its answer keeps
  all text, unlike a title's. Title/summary helpers
  cannot supersede a held tool Run.
- Compaction/rebase discards old checkpoints/blobs, transfers stable workspace
  context/comparison state and admits a new baseline. Direct Cursor model
  switches keep the conversation. Foreign-provider history rebuilds with every
  tool result; oversized foreign or completed-result seeds fail before opening
  with a host-shaped 413 so the host compacts.
- Persist atomic per-session gzip protobuf snapshots under the native/bridged
  host cache: checkpoint, reachable blobs, baseline, catalogs, provenance, notes,
  lost requests and steer receipts. Keep all blobs if reachability is uncertain.
  A >100 MiB or incomplete transfer graph warns and warm-reuses; it never remints.
  Track the host notes the checkpoint holds (field 22), across turns, deduplicated
  and bounded, and send them again when it is replaced. A note counts as held once
  Cursor took it and a changed checkpoint followed; until then its Run owns it. A reset saves steer receipts, waiting notes
  and shell watches with the new conversation before its Run opens.
- Skip a history image only when the checkpoint being sent is known to hold it
  (`sent-history-images.ts`; hashes per conversation id + checkpoint SHA-256,
  snapshot fields 16/17). A Run's own images count once its turn ends with
  `turn_ended` on a checkpoint that arrived after them; a failed or stopped
  turn, or a snapshot without the set, sends them again. Arrival is when the
  transport received the frame (`frameArrival`), not when a pump read it: the
  checkpoint after a tool step holds none of that tool result's images.
- Retention uses persisted application metadata, not filesystem timestamps.
  Hydrate on demand, expire after `CURSOR_PROVIDER_CACHE_TTL_MS` (24 h by default),
  avoid blocking startup/full-cache decode,
  preserve concurrent replacement files, and keep soft-evicted state reusable.

## Run lifecycle and recovery

- One reader owns frame dispatch. Every inbound frame renews semantic liveness.
  Pending real host execs receive CLI-shaped heartbeats every 3 s until result
  delivery or abort. Open prompts and descendant activity renew held leases;
  running tools extend them up to four hours from their own start, never shorten
  a lease. Shared cross-copy state must be versioned plain data.
- While tools run, `readHeldRun` answers KV/exec control and queues other frames
  in order for the pump. Recheck queued aborts after registering their exec.
  Preserve iterator ownership across timeouts and handoffs.
- Respect `tool_requests_listed` when emitting parallel calls. Early edit rows
  predict the remapped host tool, open none when the edit's private read goes
  to the host, complete with a hand-off note when the call runs as another
  host tool, take Cursor's own `EditResult` when Cursor finishes the edit
  without a write, complete unfailed when another call's exec ends the step
  first, close as unfinished only when the Run ends and as failed with the
  refusal reason when the exec is refused, and retain routing after Run
  closure/restart so a late result can rebuild
  from history. An edit Cursor fails after its host read, with no row open,
  gets a failed row with Cursor's error.
- In a step with a file change, keep `tool_call_started` order
  (`src/step-order.ts`): later calls wait for it, and it waits for earlier
  calls already running or held. Hold the exec frame, owed (heartbeats,
  fresh-turn cancel), and dispatch it again in a later host step; release only
  on its result, Cursor's completion or abort, never a timer. A host refusal or
  interruption of the change cancels its followers. A released step books nothing.
- Drain a held Run before a fresh user turn. A result's delivery records
  `unsavedResults` in turn provenance until a checkpoint holds it; once its Run
  is gone, the next turn rebuilds from host history and a compaction imports it.
  A turn that ended keeps its conversation (`checkpointIncomplete`), and only a
  compaction imports. Rebuild late tool results from host history, with the
  results of every step; checkpoint resume would request the tool again. That
  includes a result that finished after its Run was lost and reaches the
  provider before a new user message (`src/lost-run-calls.ts`; process-local,
  only for close reasons that lose a Run). An interrupted call keeps the
  checkpoint: 2.x marks its result, or ends a stopped shell's error with a fixed
  line; the 1.x plugin lists the calls. Never replay side effects after the
  replay barrier or treat EOF as successful `stop`.
- Retry like Cursor CLI's Run loop: an attempt without its own checkpoint
  resumes the turn's latest eligible one. Delivered tool results and follow-up
  user messages revoke earlier checkpoints; queued frames use receipt order.
  Stateful barriers survive host tool steps. Two resumed attempts that stream
  without a new checkpoint end the turn. With
  no checkpoint in the turn, a transient failure after only text or reasoning
  is `hostRetryable` (the CLI resends the action). A silent drop immediately
  after delivered host results may rebase from history only when every observed
  exec has a completed result and no opaque activity occurred. A read the
  provider answered itself (`recordProviderAnswer`) needs none: a host shell's
  terminal record (AwaitShell polls), a missing target's typed result, the
  bare-status refusal of a force-background request or a write of Cursor's own
  spilled output (`agent-tools/`). A spill write never claims its call, and a
  read of the spilled file still refuses: history lacks those bytes. A
  Cursor-run AwaitShell is accounted for only when its started and completed
  frames strictly match a timed-out wait or a full-length sleep (`cursorWait`). A new
  file's empty edit read or a Task attachment read needs its call's host result
  instead (`historyCoverage`). Refusals and other answers still need a result,
  and any answer in the cut attempt stays a barrier, except a spill write and a
  poll of an open AwaitShell: one that names the wait's call id and its shell and
  did not show the shell's end (`recordTerminalRead`, recorded before the reply).
  A polled wait that ends in anything but a timeout is a barrier again. A failed
  reply carries its attempt's barriers like any other failure (`finalizeFailure`).
  Include all completed tool steps; never resume their earlier checkpoint. Other barriers
  stay final. Cursor's `user_message_appended` echo of the Run's own delivered
  steer or host note (its `message_id` and text, nothing else) stays a stateful
  barrier but is not opaque: decide at rebuild time that the seeded prompt
  holds each one (a promoted steer's copy at its boundary; a note's text, or a
  note the Run still tracks and carries over).
  Missing-blob recovery is limited to the initial control-only checkpoint path
  (`isSoleControlFrame`); unknown/mixed frames keep the normal replay barrier.
- A delivered result admits later checkpoints only after Cursor completes its
  call id. Results without one can never be acknowledged: Cursor's copies of a
  Run's input images (matched by content hash) need no completion; a generated
  image's write takes its one open GenerateImage call id. Keep every other
  uncorrelated result waiting. Any open generation protects an unnamed image
  write from overwrite and early input-copy acknowledgement. Create exclusively,
  compare file contents only after permission and reauthorize a changed target.
  Report the path confirmed by the saver through that exec's own destination.
  Input copies keep their existing staging and early-answer rules otherwise.
- Cursor CLI fires an input image's copy and ignores its result. Answer it when
  staged; the save step stays `answered` (not owed, no heartbeat, writes
  nothing). A clean close while only answered steps remain, or after their
  result was delivered and before the pump plays the queue, keeps the Run and
  its queued frames; anything owed still closes it. `classify` never closes an
  answered step on an ended stream, announced or not.
  A Run Cursor ended (`isClosed()`, which includes a finished response before
  the stream closes) takes no further replies or injected notes; notes wait
  for the next user turn. A declined or failed copy, or one saved under another
  name, gets a note naming the path the model knows.
- A Run resuming a checkpoint carries the images that checkpoint holds
  (`resumeCheckpointImages`) as checkpointed, confirmed by its own turn end.
- Only local evidence of no network (`isOfflineFailure`: name-resolution and
  routing codes, anywhere in the cause chain) waits instead of spending the
  budget, behind the same replay guards, never under an explicit `maxAttempts`.
  The reopen is the reachability check; never probe a fixed host. One outage
  shares its 3 h window and growing backoff; a Run that opens ends it.
- Carry an uncheckpointed request only on its unchanged checkpoint; persist it
  on failure. A message the host compacts before sending waits the same way, on
  the summary's checkpoint (`unsentRequest`), and the next Run sends it. Retry equality uses the previous attempt's own live text. New
  checkpoints, host Stop and history rebuild drop it; unseeded history must not
  duplicate it. Session caps close only idle Runs, never pumping or held-pending
  Runs.
- Host notes and detached media beside tool results continue that Run. Inject
  instructions as `user_context`, keep acknowledgements and ordered fallback,
  and reserve hook context for notices about a result. Never use `system_context`.
  Attribute images only to proven pending owners under one 20 MiB continuation
  budget; remember hashes after delivery and preserve cancellation.
- A host turn that holds only shell notices already reported ends without a Run
  (`endQuietShellWake`). The notice of a shell the session's own command killed
  opens no turn and rides with the next user message. Any other note, media, an
  open Run or a retry of a failed delivery still opens one.
- OpenCode 2.x early-steer receipts persist with checkpoints. Deduplicate exact
  promoted copies at their host boundary, preserve later identical requests and
  attachments, rebuild an unanswered promoted/checkpointed steer after failed
  recovery; a compaction imports host history over such a receipt and clears it
  once the import is adopted. Compaction fails if that import would discard a
  promoted steer. When adopting an import, retain answered receipts only for
  host copies already observed at their boundary and included in the imported
  seed. After compaction, omit only the summary itself from the first matching
  host `<conversation-checkpoint>` message, and only when Cursor updated its
  checkpoint for the summary; otherwise send the host summary. Send what the host
  kept beside it (2.x `<recent-context>`, `<subagents>`, `<background-work>`; 1.x's
  kept messages) as history before the request, never as part of the remembered
  request (`historyKeptBesideSummary`). `session.generate` leaves it out. Deliver
  all pending user messages in order.

## Tools, planning and images

- Remap from the current permitted catalog, preserving native tools when
  available: 1.x `apply_patch`, 2.x `patch`, `task`/`subagent`, and `shell`/`bash`.
  2.x `execute` is JavaScript. Refuse lossy patches before mutation, including
  2.x CRLF. Keep the correlated Task display title over a prompt fragment.
  Answer a Task's correlated attachment reads with placeholder bytes, never the
  file or a host read; list the attachment paths in the subagent prompt.
- Strip read envelopes while retaining `[Partial read: …]` meaning. Explicit
  pagination alone is not truncation. Reject whole-file writes/overwriting Add
  File patches that echo incomplete content; allow targeted source edits.
  Resolve relative grep/glob/directory paths against the workspace. Shell stdout
  reaches Cursor verbatim, as Cursor CLI sends it; a `cd` changes its paths.
  A failed host shell call's text reaches Cursor once, as stderr, not as stdout.
- `WriteArgs.file_bytes` and `encoding_hint` are content. Private legacy-edit
  reads need complete correlated content after the exact host-authorized read,
  including workspace files and external/symlink-escaped files. Final mutation remains a host edit/patch.
- A background subagent's launch reaches Cursor with its id and
  `background_reason`, never with the host's launch text as `final_message`.
  That text tells the model not to poll or duplicate the child's work: send it as
  hook context on the same result (`backgroundLaunchNote`).
  Cursor CLI's wait is exec #28 with `resume_agent_id`, `readonly` and no prompt
  (`childWaitRequest`): answer it beside the pump, with 3 s exec heartbeats, when
  the child settles or Cursor aborts the exec (`awaitChildTask`). Check ownership
  by the host's `parentID`, not per Run. `SubagentAwait` #37 is Cursor IDE's
  alone: copy the IDE's results and its exact `timeout_ms`, and always answer it
  in its own result field. A reply about a child that could not be checked must
  not invite a second launch.
- The launch and #37 replies name a child transcript in Cursor's JSONL format
  under the project folder's `agent-transcripts/` (`src/child-transcript.ts`),
  never in `CURSOR_AGENT_TRANSCRIPTS_FOLDER`. Rewrite it before any exec that
  mentions the folder. Only the parent session reads it; such a read stays a
  replay barrier.
- AskQuestion is an interaction query, not an exec. Preserve CLI option/freeform,
  rejection and synchronous/async behavior; async completion echoes the original
  argument bytes. Bridge only through an advertised permitted `question`.
- Write plans as plain markdown in host-native locations, never Cursor's plan
  store. Display records do not execute tools. Writing a plan does not ask;
  leaving approved plan mode to execute does. Show the plan in the transcript
  before asking; Yes starts build, No/dismissal ends the owning turn and keeps
  the plan agent until a new user message, and typed freeform feedback continues
  the same turn in plan mode with that text as the CreatePlan reply. Treat
  failure as unapproved. A failed plan-file write keeps its own save error in
  the Cursor reply, the quiet notice, and a replay of the same tool result,
  including when a sibling result in the same step already refused execution.
  A remote close while the plan receipt is being persisted still settles the
  queued terminal frames. A persist that throws closes the session. Use the
  advertised host review channel; without one the user switches agents.
- SwitchMode never spawns a subagent. Apply native primary-agent switches only
  after the owning Run is terminal; lifecycle turns soft-ack without mutating
  mode. A compaction that ends the owning Run applies that turn's permission
  rules and hands its switch over: 2.x selects at once, 1.x after the turn it
  continues. Same-mode switches auto-approve. Entering plan needs no execution gate.
- Advertise image input only where `src/image-input-data.ts` records that the
  model's Run read the probe image; anything else is text-only. Never use
  Cursor's `supports_images` or a hardcoded model id. Send Cursor every image
  the host passes, like Cursor CLI.
- Generated images arrive through binary write execs; display image data is
  preview only. Gate GenerateImage approval on advertised `cursor_image_save`.
  Stage bytes behind a single-use opaque `cursor_image_save` id,
  never a model-supplied path/content writer. Recheck symlink-aware containment.
  Classic asks `external_directory` then `edit`; 2.x asserts those actions and
  actual resources through public `ctx.permission.assert`, failing closed when
  no permission API exists. Catalog membership is not execution authorization. Refusal is `permission_denied`.
  Do not return save-tool attachments or change the default project-assets
  location outside the worktree. Explicit workspace targets remain supported.

## Usage and billing

Use checkpoint `token_details` for occupancy, with source/staleness metadata;
never reinterpret aggregate TurnEnded counters as context. Emit occupancy per
step (not deltas), reserving one output token for host display. Preserve raw
counters separately. Keep displayed occupancy separate from retry checkpoints.

`src/billing.ts` estimates tool steps and reconciles aggregate catalog-priced
cost at turn end. Book only delivered finishes; bound cache counters and retain
unsettled balances. 1.x supports `copilot.totalNanoAiu`; 2.x prices tokens, so
both projections must agree without host detection. Do not invent per-call tier
attribution or bill unpriced Auto. Use the [log runbook](docs/cache-log-runbook.md)
for cache, token and billing claims.

Plan usage limits (2.x) come from Cursor IDE's `DashboardService`
(`GetCurrentPeriodUsage`, `GetPlanInfo`) on `apiBaseURL`; recent spend from its
`GetFilteredUsageEvents`, paged over a fixed window and kept only when the
pages add up to Cursor's count. A usage answer without `planUsage` (Cursor
CLI's Enterprise branch) is completed by the dashboard's `GET
/api/usage-summary` on the website URL, as CodexBar reads it: the same token as
Cursor's web session cookie, no redirects, `teamId` from `GetMe` (Cursor CLI's
`/usage` team) when it names one; lanes from `individualUsage.plan`,
else `overall`, else `teamUsage.pooled`; any failure keeps the RPC snapshot.
An empty RPC billing cycle is no cycle. One account-keyed snapshot (hash of the token's
`sub`, no token on disk) is shared by every session, Location and process: atomic newer-only writes, one leased fetcher,
shared failure backoff, watched files re-read periodically. Refresh only while a
client watches. The `./tui` entry imports only host-provided `@opentui/solid`
and `solid-js`, the RPC definition and transport-free modules. The desktop
`./gui-experimental` entry is a Psychoscript manifest (`dist/gui-experimental/plugin.toml`,
contract `1.22`, capability `server-rpc`) and one CommonJS bundle (`init.js`)
built from those transport-free modules, requiring only Desktop's virtual
`@opencode/plugin` and `@opencode/ui` modules (with no npm dependency on them).
Its state belongs to one server (`Servers.Current()`), and its RPC names that
server, the Cursor composer's directory and a timeout.
`src/usage-ui.ts` holds the one display switch for both clients: only the server
reads `CURSOR_USAGE_UI`, `/cursor-usage` flips it through the RPC, and a saved
choice counts only while the variable's value is unchanged. While off, read no
login and fetch nothing.

## HARD STOP — release / version bump / tag gate (non-optional)

**Do not edit the package version, create/push a `v*` tag, or publish until all
steps 1–5 below succeed in this turn.** CI or a previous run cannot replace them.

1. Run `bun run generate:pricing` against live Cursor docs.
2. Resolve every unmapped display name in `DISPLAY_NAME_TO_MODEL_ID` or
   `SKIP_DISPLAY_NAMES` (`scripts/generate-cursor-pricing.ts`); add wire ids to
   `test/fixtures/cursor-pricing-models.txt` and regenerate until exit 0.
3. Run `bun run check:pricing` successfully. Commit mapping/fixture/generated
   `src/pricing-data.ts` changes **before** the version bump commit.
4. Run `bun run generate:images` with a Cursor credential. It live-tests each
   model Cursor lists once, when it has no recorded result; it does not retest
   recorded models (`--model <id>` or `--all` do, on request) or remove ids the
   account does not list (`--prune` does). A failed or unclear probe changes
   nothing: an untested model is tried again by the next run, and a retested
   one keeps its previous result. Rerun until exit 0; commit
   `src/image-input-data.ts` before the version bump.
5. Finalize `CHANGELOG.md`: cover every user-facing change since the release,
   rename Unreleased to `[X.Y.Z] - YYYY-MM-DD` using the UTC release date, and
   insert a fresh empty Unreleased section.
6. Only then bump the version, commit with the finalized changelog, tag and push.

A request only to bump/tag/publish still requires steps 1–5 first; report their
results before touching the version. The failed-release rationale belongs in
[general lessons](tasks/lessons/opencode.md#auth-models-and-delivery-process).

## Changelog

Use `CHANGELOG.md` → `## [Unreleased]`, with applicable `### Breaking Changes`
(first), `Added`, `Changed`, `Fixed`, `Removed` sections. Entries are brief,
user-facing, and link issues/PRs with public contributor attribution. Leave
released sections immutable. Pure docs/test/CI changes need no entry unless
operator or integrator behavior changes. Normalize formatting at release time.

Documentation ownership and environment/setup references:
[docs index](docs/README.md), [README](README.md), [1.x guide](docs/opencode-1.md),
[2.x guide](docs/opencode-2.md), [lessons index](tasks/lessons.md).
