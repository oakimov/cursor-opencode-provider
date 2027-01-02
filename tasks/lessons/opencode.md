# OpenCode general lessons

[Index](../lessons.md) · [1.x](opencode-1.md) · [2.x](opencode-2.md) · [Pricing](pricing.md)

These are failure lessons shared by both hosts, not a replacement for
[AGENTS.md](../../AGENTS.md). Host-specific details live in the linked files.

## Investigation and evidence

- **Trace the whole path.** PR #34's image review missed another delivery route;
  filtered plan searches missed the defining files. Read callers, intent and
  history before declaring a gap.
- **Verify the active branch and loaded build.** Partial-read work targeted MCP
  while live traffic used native reads; a stale SDK survived plugin reload.
  Record the exact binary, entrypoint, rebuilt files and host log.
  The #160 fix initially used an old main with dirty copies of already-merged
  PR drafts. Fetch main and compare those copies with merged history before
  classifying them; validate the carried-forward fix on the synchronized base.
- **Measure behavior, not presence.** A truncation flag reached the wire but was
  ignored. Use an A/B fixture that cannot reveal the answer independently;
  model claims about its prompt are not evidence.
  The live error check accepted a provider retry as a host retry because
  both sent two Runs. Match the interrupted and completed pump attempts to
  the session (`live error scenario` in `test/review-scripts.test.ts`).
  A history rebuild also passed with a corrupt read reply and missing partial
  answer. Match the checked Run to the reopen and verify the delivered result
  separately from the ordered history the next Run receives.
  An interrupted certificate setup also left the stand-in's helper running
  before the caller could own it. Startup owns cleanup until it returns.
- **Inspect the encoded payload.** A pre-encoder counter included a dropped
  history entry. Matching limits on two layers also misattributed truncation;
  follow the data before blaming a boundary.
- **Separate advertisement from execution and live tests from fixtures.** A
  hidden tool can remain executable. Unit success, a host badge or absence of
  error text does not prove the payload or permissions worked.
- **Observe races while active.** Completed-file checks missed transient growth;
  a shell trace disproved a lost-TERM diagnosis. Stress the producer and inspect
  its actual wait/state transitions (`test/terminal-runner.test.ts`).
  The classic parallel shell probe expected two synthetic parts even when
  the second completion could reach an active Run directly. Finish each
  follow-up before releasing the next job when testing idle delivery
  (`test/review-scripts.test.ts`).
- **Keep the live failure before deleting its session.** `scripts/live-shell.py`
  printed only a generic compaction or probe failure and then removed the
  temporary session, so the host error and transcript were gone. Print the
  compaction error, probe state, summarize trace, redacted transcript and
  process tree before cleanup (`test/review-scripts.test.ts`). Capture that
  tree with `ps` keywords Linux and macOS both accept: `command`, not `cmd`,
  and no column width. macOS rejected `wchan:24` and `cmd`, so the failed-run
  evidence test lost the process tree.
- **A provider completion trace can precede durable host state.** The compaction
  eval could stop OpenCode before it stored the summary, or read the previous
  summary after a failed second compaction. Pin the host session, require a new
  compaction row, and check the summary's identifiers apart from later replies
  (`test/compaction-eval-score.test.ts`).

## Boundaries and tool contracts

- **Moving compatibility code requires proving its replacement.** A neutral
  bridge import still coupled the provider to OCP. Keep fork detection and
  schemas in OCP, with catalog/call/result/path parity there
  (`test/architecture.test.ts`).
- **Use native defaults beneath structural overrides.** A bridge-only plan
  path broke standalone OpenCode. Installation directories do not identify the
  running host (`src/context/paths.ts`, `src/host-plan-file.ts`).
- **Preserve semantics, not names.** Similar tools can differ in merge behavior,
  required fields or execution language. Normalize before validation; a file
  tool once accepted a shell command and silently returned a listing
  (`test/tools.test.ts`). Rebuilt file-tool arguments must still carry
  `command`, or the misplaced-shell refusal never sees it and the model is told
  only that `pattern` is missing (`mapCursorArgsToOpencode`).
- **Translate from permitted capabilities.** Patch substitution and Task routing
  failed when fixed tool names outlived a model/catalog change. Read the current
  turn, preserving native operations when permitted (`remapEditToolsForCatalog`,
  `remapNativeSubagentForCatalog`, `test/apply-patch.test.ts`).
- **Display completion is not execution authority.** Replaying a completed UI
  record duplicates effects without returning its result to Cursor. Mirror only
  final todo/plan state; Task executes through #28, using its correlated display
  title (`test/tool-call-bridge.test.ts`). Match attachment paths as well as the
  Task id before answering prerequisite reads, ahead of runtime-file interception:
  either reader otherwise consumes the Task title. Keep exact filenames and
  quote paths in the child prompt; trimming broke live attachment reads on both
  majors. A failed stat must not become a successful placeholder
  ([#82](https://github.com/oakimov/cursor-opencode-provider/issues/82),
  `test/task-attachments.test.ts`).
- **Aliases need execution mappings and capability flags.** Wording alone did
  not prevent native web/resource collisions. Unknown underscore names are not
  MCP server ids (`resolveToolServerIdentity`, `test/tools.test.ts`).
  An MCP tool can repeat its server prefix, contain a dash or end in a web
  alias. Splitting a combined name or matching a suffix routed calls to a
  different tool. Protect exact host ids from suffix guesses after resolving
  explicit aliases (`test/opencode2-mcp-direct.test.ts`,
  `test/display-bridge-pump.test.ts`). A review that only round-trips
  `provider_identifier` plus `tool_name`, or a live MCP run whose servers
  only offer ordinary `echo` tools, missed those names. Independent
  `MCP_NAME_CONTRACTS` and a live call with the advertised identity and with
  the combined name alone cover them (`scripts/review-mcp-name-contracts.mjs`,
  `scripts/live-mcp.py`).
  Producer-local uniqueness also misses host control ids. PR #183's short
  effort aliases admitted the schema-valid value `default`, which both hosts
  interpret as no explicit variant. Its equal-settings assertions never
  selected that id through the host. Keep the sentinel unavailable while
  retaining the original selectable label (`host's default sentinel` in
  `test/model-selection-review.test.ts`); distinguish synthetic metadata from
  an observed Cursor catalog entry.
  A review that passes a tuple directly to the provider resolver still has not
  tested the host's id selector. Harness-only tests are absent from an older
  subject archive, so run trusted contract checks against that subject before
  its own suite (`scripts/review-model-contracts.mjs`,
  `test/review-model-contracts.test.ts`). Keep that synthetic invariant check
  distinct from a native host observation and from new defect discovery.
  The resumed #183 review found a separate pre-existing loss: accepted model
  ids and labels equal to `__proto__` disappeared from object-backed catalogs.
  Agreement between the two catalogs was not an independent oracle. Derive
  expected choices from discovery input and exercise accepted names, values,
  partitions and ordering. Prototype-free dictionaries kept the bytes but a
  native 1.x run still dropped the raw variant key and failed with prototype
  model ids. Escape emitted keys, retain the wire id, and preserve ordinary
  `constructor`/`toString` variant labels that both hosts already consume
  (`preserves accepted metadata` in `test/model-selection-review.test.ts`).
  The next bot review left those losses as baseline diagnostics and a full-suite
  selection failure undiagnosed after isolated reruns passed. Baseline origin
  does not decide scope; keep failures attached to a causal assessment
  (`review evidence gate` in `test/review-publish-threads.test.ts`). A deterministic
  follow-up exposed timestamp-only model caching across distinct roots and
  atomic replacements. Key metadata by file identity/generation, return the
  request's own snapshot, and verify the consumed Run independently of suite
  order (`test/model-selection-run.test.ts`,
  `scripts/review-model-cache-contract.mjs`). That counterexample does not
  establish the cause of the earlier bot run without its execution trace.
- **Dynamic discovery must include invocation identity.** The inner schema hid
  required outer `namespace`/`toolName`; server-side wrapper failures may appear
  only in display completion (`test/dynamic-catalog.test.ts`).
- **Read argument keys from the advertised schema.** Passing 1.x skill `name`
  to 2.x's `id` (or vice versa) was stripped to an empty object (`skillArgKey`,
  `test/tools.test.ts`).
- **Virtual MCP servers need a control plane.** Answer state probes from the
  same descriptors, validate nested inputs, and echo the requested path when
  discovery spills to a file (`test/runtime-files-pump.test.ts`).
- **Replace-all input is destructive.** A permissive normalizer turned malformed
  todos into deletion. Expand merge updates against the observed list or refuse;
  that small in-memory list intentionally resets on restart
  (`test/todo-tools.test.ts`, `test/tool-call-bridge.test.ts`).

## Protocol and recovery

- **Use independent wire evidence.** The extracted proto lagged live frame
  members, request/result field numbers differ, and local round trips hid schema
  errors. Consult the shipped descriptors and canonical fixtures
  (`src/protocol/exec-variants.ts`, `test/exec-variants.test.ts`). Recognizing a
  member does not make it control traffic: `user_message_appended` after context
  injection changes conversation state and must retain its replay barrier, even
  where history can represent it (#159)
  (`test/replay-safety.test.ts`, `test/run-interruption.test.ts`).
  The reverse also holds: Cursor's in-turn summary frames (#9-#11) were unknown
  members, so every drop while Cursor condensed an oversized seed was final. They
  reach the conversation only through a later checkpoint (#226).
  A new field inside a known member does the same: a message id on text deltas
  made every Run that wrote text final when cut, while no Cursor CLI or IDE
  descriptor named it (#330). Every fixture and the review stand-in wrote text
  with the provider's own encoder, which cannot send an unnamed field, so all of
  them passed. Write such frames as raw bytes (`scripts/lib/cursor-frames.mjs`)
  and read `LIVE_FRAMES` from the live test for layouts not recognized yet.
  A clean report alone could also mean Cursor omitted the field. Check
  `LIVE_TEXT_DELTA` for direct evidence that a valid text delta carried it.
- **Apply protobuf defaults deliberately.** Omitted scalars may mean zero, while
  protobufjs encodes explicitly owned zero values; omission assertions need raw
  field inspection or sparse decoding. Fragmented varints also need a streaming
  prefix parser (`test/request.test.ts`, `test/conversation-maintenance.test.ts`).
- **Find which Cursor client answers a request before implementing it.** The
  shared proto lists Cursor IDE's execs too. A first version of background waits
  answered `SubagentAwait` (#37), which Cursor CLI never registers; the CLI waits
  through a prompt-less, read-only resume on exec #28. This provider identifies
  as the CLI, so the CLI's request comes first; answer each request with the
  results and texts of the client that owns it, including optional fields such
  as the IDE's `transcript_path` ([#354](https://github.com/oakimov/cursor-opencode-provider/pull/354)). Its
  wait loop needed an explicit abort check: a lookup that settles at once wins
  every `Promise.race` against an abort already resolved, and the loop never
  yields to the event loop (`test/child-task.test.ts`). Include in-flight host
  lookups in the deadline and restart the pending frame's idle timer after the
  last wait drains. The held-frame limit does not cover waits running beside
  the pump. Bound their admission and drain refusals before reading more.
  Access and file ownership can change while a lookup or a
  queued reply waits. Recheck before writing so a stale refresh cannot undo
  a session deletion or overwrite a newer transcript.
  Take the host's error shape from what its plugin API throws, not from its core:
  OpenCode 2's plugin adapter turns `Session.NotFoundError` into the client's
  `SessionNotFoundError`. The fixture repeated the wrong tag, so only a real host
  showed that an unknown id was never reported as not found.
- **Every inbound request needs a typed answer.** Ignoring an interaction
  deadlocked both peers. Known unsupported variants need a correlated refusal;
  unknown fields remain protocol drift (`test/interactions.test.ts`).
- **AskQuestion is not an exec request.** Refusing its interaction made the model
  narrate unavailability while host `question` remained unused. Preserve CLI
  catch-all/freeform mapping; async completion must echo the original argument
  bytes, while synchronous questions wait for the host (`test/ask-question.test.ts`).
  A label is free text: splitting every answer at ", " sent labels such as
  "Yes, lower it" as typed answers, OpenCode 2's separate choices included
  ([#244](https://github.com/oakimov/cursor-opencode-provider/issues/244)). Keep
  structured choices apart, read a single-select answer whole, and split 1.x
  multi-select prose only where a label ends (`option labels that contain a comma`).
  Match labels case-insensitively without lowercasing the answer for offsets:
  "İ" lowercases to two code units, so "İstanbul, Redis" lost both choices.
  Labels come from the model and the answer from the user, both unbounded:
  trying every label at every position froze the host on a pasted log. Match
  whole segments in one Aho-Corasick pass (`longestLabelAt`).
- **HTTP 200 and EOF are not completion.** Require Cursor's terminal event and
  retain trailer/GOAWAY evidence (`test/run-interruption.test.ts`).
- **Keep one iterator and dispatch serially.** Concurrent reads crossed handoff
  boundaries; a timed-out read still owned its promise. Drains must read past
  display completion until a genuine wait or terminal boundary
  (`test/parallel-pump.test.ts`).
- **A held Run is still a live stream.** Nothing read it while host tools ran,
  so a KV write waited for the tool and an abort arrived after the late result.
  Stopping at the first other frame was not enough: Cursor sends
  `tool_requests_listed` or a checkpoint right after a step, ahead of its KV
  writes. Handle KV and aborts at once and queue the rest in order
  (`readHeldRun`, `test/held-run-reader.test.ts`). A queued frame is not
  necessarily reached by the next pump: one that ends its step on a queued
  exec leaves that exec's abort behind it, so re-check the queue whenever the
  Run is held again (`test/held-run-run.test.ts`).
- **Backpressure belongs to every response-required write.** KV replies filled
  the stream before a heartbeat exposed it; serialize and label every write,
  with no replay after ambiguous delivery. A five-second drain timer capped a
  healthy upload because drain waits for the whole message. Terminal settlement
  must also handle response-end without close, after the idle watchdog stops
  (`test/stream-write.test.ts`, `test/write-drain.test.ts`).
- **Cancellation needs an owner before registration.** Transport-only tests
  missed initial/replacement uploads, continuation delivery and a blocked pump
  reply. Cover each through `doStream`, including an already-aborted signal;
  pass the current step's signal and detach temporary listeners before the
  ordinary tool-step abort (`test/write-drain.test.ts`). A pump listener that
  reset the Run on every abort also pre-empted the OpenCode 1.x Stop, which
  aborts before the AI SDK cancels the stream, so Cursor never got
  `cancel_action`; reset only a write blocked on drain, and test Stop in the
  host's own order (`test/interrupt-restart.test.ts`).
- **Rejecting a drain does not release its resources.** Plain stream close left
  buffered bytes live; `end()` then made `destroy()` skip its reset. CANCEL must
  close the actual stream so its session ref is released. Test child-process
  exit with idle and blocked requests, including end then destroy
  (`test/session-exit.test.ts`, `test/node-http2-drain.mjs`).
  That CANCEL also fires `aborted` on Node and Bun while the request side is
  open, so every ordinary turn-end close logged "aborted by remote" and sent a
  self-verify run chasing a nonexistent server reset. Bun 1.3 (OpenCode 2.x's
  runtime) also emits `error` for it while the response is open; a test run on
  a newer Bun missed that. Stream events do not say who closed; check the
  local-close flag, and run transport checks on the host's runtime too
  (`test/run-close-trace.test.ts`). Bun can emit `end` before a reset becomes
  visible. Reset the loopback stream after the first frame and check what
  the terminal observer received. A half-closed response can also end
  without a reset while an upload is blocked (`test/connect-origin.test.ts`).
- **The shared session can reject an otherwise valid Run.** Unsent sibling DATA
  exceeded the runtime's default 10 MB memory accounting and refused new Runs
  with `ENHANCE_YOUR_CALM`; Node could also reject one large upload. Verify the
  higher limit on both connection paths and runtimes, beside sibling backlogs
  and through a slow relay (`test/run-session-memory.test.ts`,
  `test/node-http2-session-memory.mjs`).
- **A checkpoint is not permission to replay side effects.** Resume the newest
  eligible checkpoint only behind the replay barrier; a late tool result needs
  history recovery because `resume_action` re-requests that tool
  (`pumpWithRecovery`, `test/parallel-pump.test.ts`). A model usage update
  can accompany completed work without adding a tool result. Cover both
  complete history and a missing result when replaying the same update
  (`test/run-error-host.test.ts`).
  A checkpoint resume also repeated an entire streamed answer across
  different delta boundaries. Flushing a matching prefix on disconnect
  corrupted the next resume's comparison. Test a second drop, a normal
  turn end with a shorter reply, divergence and the no-progress guard (`test/session-generate.test.ts`, `test/run-interruption.test.ts`).
- **A replay the provider must refuse can still be the host's to retry.**
  Making every suppressed replay final ended a turn whose Run dropped after
  only reasoning; its request reached Cursor only with the next message
  ([#100](https://github.com/oakimov/cursor-opencode-provider/issues/100)).
  Cursor CLI resends the action, resumes the turn's latest checkpoint, and stops
  after two resumes without a new one. Match its 30 s inbound-silence default;
  outbound client heartbeats cannot extend it. The transport's 120 s read-idle
  watchdog is a separate backstop (`test/run-liveness.test.ts`).
  Classify the constructed error, not only the signature table: CLI marks a
  stream ending without `turnEnded` as transport, so it receives ten retries,
  even though a different early-close signature uses the server category
  (`test/run-error-host.test.ts`, `test/retry-budget.test.ts`).
  Its separate 10-transport / 3-server retry budgets belong to the user turn,
  not one provider call: an output-only
  failure handed to an older host with unbounded retries otherwise restarts the
  allowance forever. Share counts across module copies and host tool steps;
  distinguish partial assistant output and host reminders from a new user turn.
  Test the canonical host projection: OpenCode 2.x's interruption notice is plain
  user text, not a `<system-reminder>`, and otherwise reset the budget on every
  continuation (`test/run-error-host.test.ts`). Admit it only after a requested
  host retry, retaining its full prompt key across tool steps; a later literal
  user request with that text still needs a new budget. Normalize recognized
  trailing host-note parts in every user message for identity only: plugins
  append them to the initial request too, without persisting them in history.
  Keep actual request content and attachment/new-request boundaries intact.
  An unfinished partial-tool row has no execution authority; close it as
  unfinished and classify it as output only. Started tool lifecycles, execs and
  unknown frames still forbid that host retry (`test/run-interruption.test.ts`).
  Immediately after completed host results, history recovery needs every observed
  exec's result, no new output, and no opaque interaction or unknown frame.
  Its first tests sent execs without the `tool_call_started` Cursor sends before
  each one, so the lifecycle barrier blocked every live rebuild
  ([#112](https://github.com/oakimov/cursor-opencode-provider/issues/112)).
  Correlate lifecycle frames with execs by call id: only a call no host exec
  claimed, or an unknown completion, blocks the rebuild (`announcedCallsClaimed`).
  Include unary `shell_args` and validate the lifecycle envelope from wire bytes:
  decoded duplicate or unknown fields otherwise authorize a malformed completion
  ([#114](https://github.com/oakimov/cursor-opencode-provider/pull/114),
  `test/replay-safety.test.ts`, `test/run-error-host.test.ts`).
  The same barrier refused rebuilds in Runs that had delivered a steer or a
  background-shell notice minutes earlier: Cursor echoes every delivered
  injection as `user_message_appended`, and that marked the whole Run opaque
  ([#159](https://github.com/oakimov/cursor-opencode-provider/issues/159)).
  The live cause was host notes, not the steers a fork's log label suggested;
  read the frame's `message_id` before attributing it. Match the echo to the
  Run's own injection and check at rebuild time that the seeded prompt holds
  it; also exempt a failed attempt whose only barriers were such echoes
  (`replayBarrierRebuildable`, `test/early-steer.test.ts`,
  `test/run-error-host.test.ts`).
  That fix's tests had no Cursor-side wait, so the live AwaitShell case still
  failed (`missing-host-results`): the history check required a host result for
  every exec, including the terminal-record polls the provider answers itself.
  Reproduce a live refusal's full Run shape, not only the barrier it names; the
  check's `execs` count exposed the polls (`recordTerminalRead`, now
  `recordProviderAnswer`). Exempting only the polls left 30% of a reporter's
  post-result cuts refused, mostly by the empty read before a new file's edit
  ([#172](https://github.com/oakimov/cursor-opencode-provider/issues/172)).
  Exempt answers by kind, and tie a read to its call's host result where one
  holds the outcome (`historyCoverage`). A fixture must advertise the tool
  whose answer it tests: without `read`, the provider refused the read as
  unavailable, and that refusal posed as a missing-target answer.
  Exempting reads still refused Runs over Cursor's own traffic: a soft-denied
  `force_background_shell_args` (sent to deliver a queued host note) counted as
  a host exec without a result, and an AwaitShell no poll named marked the Run
  opaque ([#182](https://github.com/oakimov/cursor-opencode-provider/issues/182),
  [#189](https://github.com/oakimov/cursor-opencode-provider/issues/189)). A
  bare-status refusal of a request about a call already sent is an answer; a
  refusal the model reads is not. Account for a server-side call only from a
  strict wire match of what its result told the model, never from its variant
  name. An AwaitShell completion must also match the start's arguments and
  the result must belong to the requested task (`cursorWaitArgs`;
  `test/replay-safety.test.ts`, `soft-denied-*` and `await-*` in
  `test/run-error-host.test.ts`).
  Cursor's writes of large output to `agent-tools/` were the next such exec
  ([#336](https://github.com/oakimov/cursor-opencode-provider/issues/336)). They
  carry the call id of the call whose output they store, so an exempted write
  must not count as that call's owner: it would pass off a call Cursor ran itself
  as held by history. Check the claim in both places that read it
  (`claimsCall`), and keep reads of the file refused.
  All this covered polls answered before the last host result only. A wait beside
  another call goes on polling after that result, inside the attempt that is cut
  ([#355](https://github.com/oakimov/cursor-opencode-provider/issues/355)). Such a
  poll tells the model nothing while its wait is open, so exempt it there too, and
  make the wait's end the barrier instead: the poll had claimed the wait's call, so
  its completion used to add none. Record an answer before writing it, and apply
  the attempt's barriers to a failed reply (`held-wait*` in
  `test/run-error-host.test.ts`).
  A failed replacement open moves a Run's injected notes into the deferred
  store before retrying. The rebuild guard must recognize that retained copy
  too: recomputing recovery from the emptied injection registry otherwise
  downgrades the next seed and drops earlier completed tool results
  (`carried-missing-retry` in `test/run-error-host.test.ts`).
  Seed all completed tool steps; retaining only the last result loses earlier work,
  and that full seed needs the same context-fit check as a foreign-history rebase.
  An `APICallError` 413 is already host-shaped: wrapping it as a setup failure made
  OpenCode retry instead of compacting
  ([#113](https://github.com/oakimov/cursor-opencode-provider/issues/113)). Never use the stale
  checkpoint for that recovery. A later tool result must not erase an earlier
  uncheckpointed follow-up's barrier: that follow-up may be absent from the
  host prompt. Only a newer eligible checkpoint clears the revocation.
  A result acknowledgement must use the owning channel's call id: interaction
  replies have no host exec record. Display-only todo mirrors already completed
  on the server and send no reply, so waiting for another completion blocks every
  later checkpoint. A result with no call id can never be acknowledged either:
  Cursor's uncorrelated input-image writes left every later checkpoint refused,
  which also stopped those images counting as held, so each turn re-sent and
  re-saved them ([#138](https://github.com/oakimov/cursor-opencode-provider/issues/138),
  `test/input-image-write.test.ts`). Before adding a wait, name the completion
  that ends it. Cursor does not wait for those copies either: holding its reply
  for an approval prompt let Cursor finish and close the Run first, and the
  late result rebuilt the turn, which copied the images again in a loop. A
  resumed Run must also inherit the images its checkpoint holds, or the next
  turn sends them again. Normal pumps and terminal drains must both consume validated
  completions; otherwise the drain cannot confirm the checkpoint's history images
  (`test/parallel-pump.test.ts`, acknowledged interaction answers and terminal drains).
  Capture result cutoffs at each actual serialized write, before its drain;
  after-drain timestamps rejected valid checkpoints, while a cutoff before the
  queue admitted checkpoints predating the completed result. Retain every
  exec's owning session across resumes: bare stream-local ids both collide and
  lose earlier completed results (`test/run-error-host.test.ts`, `test/session.test.ts`).
  Reject an unsafe replacement upload before consulting the preceding Run's
  checkpoint: that checkpoint says nothing about work the replacement may have
  started. Failed drains must also project as terminal to both hosts, including
  during credential renewal and endless mode (`test/run-interruption.test.ts`).
  Endless mode bypasses counts only, preserving replay guards and CLI's 180 s
  consecutive-stall retry window (`src/retry-budget.ts`,
  `test/retry-budget.test.ts`, `test/run-error-host.test.ts`). The budget lives
  for the whole turn, across host steps, so a stall minutes of steps after the
  first one ended the turn on its own
  ([#245](https://github.com/oakimov/cursor-opencode-provider/issues/245)). A
  step the host receives ends the window, like the per-step no-progress cutoff
  (`starts the stall window again after the host received a step`).
  Record every barrier, not the first:
  text before a stateful frame must not read as output-only. Keep stateful
  barriers on the Run across tool-step pumps, and retain checkpoints before
  credential renewal as well as transient recovery; otherwise a completed
  command becomes host-retryable or a renewed attempt forgets its saved state.
  Result delivery and follow-up user actions invalidate older checkpoints;
  compare frame arrival order so a queued pre-result checkpoint cannot become
  eligible just because the pump reads it after delivery. Capture a follow-up's
  arrival cutoff before opening its replacement Run: its checkpoint can arrive
  before the old stream finishes draining. An inherited tool barrier still
  permits one credential renewal on an untouched resume with an eligible
  checkpoint; new output or stateful activity must prevent it
  (`AttemptReplaySafety`, `test/parallel-pump.test.ts`,
  `test/run-interruption.test.ts`, `test/run-error-host.test.ts`).
- **Wait for the network only on local evidence, and let the reopen test it.**
  The first offline wait ([#143](https://github.com/oakimov/cursor-opencode-provider/pull/143))
  counted a refused connection and a proxy failure as offline and ended the wait
  when a DNS lookup of a fixed API host succeeded. A refused Run then reopened
  every half second for three hours, a proxy-only network that cannot resolve
  that host stalled for three hours, and the existing suite started doing live
  DNS. Classify by name-resolution and routing codes only, keep one outage's
  backoff growing, respect an explicit `maxAttempts`, and clear the stall run
  the skipped `reserveRetry` would have cleared (`test/offline.test.ts`,
  `test/offline-run.test.ts`, `test/run-interruption.test.ts`). Keep the same
  offline-code set in generic error classification, and preserve allowlisted
  nested DNS/routing codes when sharing discovery failures across module graphs:
  Node fetch puts them on `cause`. An outage has no live Run for the normal
  interrupt listener to cancel; subscribe the wait itself to native Stop,
  retain the original request time across setup retries, and connect consumer
  cancellation to recovery waits. Cover pre-wait Stop and unrelated-session
  events too. Count failed attempts rather than a final wait with no reopen.
- **A helper must not take over its parent.** A smaller catalog was mistaken for
  a helper despite carrying the parent's pending result. Reconcile that result
  first; isolate genuine helpers (`test/fresh-turn-drain.test.ts`). An empty
  catalog is a helper too: OpenCode 2.x's tool-less call during a running shell
  cancelled the parent Run. Reopening a helper as a normal turn replaced the
  parent's checkpoint, and a title with the same user text spent its retry
  allowance. Preserve the helper decision across offline setup retries even
  if the parent finishes. A summary retry must keep exactly the tool results
  its initial seed needed, including those from an unfinished drain. Check the
  seed and the parent's next Run after restart
  (`test/lifecycle-isolation-run.test.ts`). A review that only isolated the
  first helper attempt missed the retry, the smaller catalog, the lookup
  race, the late result and the shared budget. Independent
  `HELPER_ISOLATION_CONTRACTS` cover those retries
  (`scripts/review-helper-isolation-contracts.mjs`).
- **Drain before replacing a held Run.** Cancellation preserves warmth only with
  a valid terminal acknowledgement and fresh checkpoint. An incomplete drain
  must rebuild without losing the new request (`test/host-interrupt.test.ts`).
- **Ownership can change during an await.** Recheck the pending exec after each
  write; serialize continuations and release cleanup only for its pump owner
  (`test/session.test.ts`, `test/run-interruption.test.ts`).
- **Notes and media are not fresh user turns.** Misclassification superseded a
  held Run or fabricated a plan refusal. Preserve tool results, attribute only
  uniquely owned media, and keep ambiguous attachments in history
  (`test/host-notes-run.test.ts`, `test/image-input.test.ts`).
- **Injection needs acknowledgement and ordered fallback.** A written note is
  not necessarily consumed. Retry/defer it with its owning turn; an action may
  remove only the batches it captured (`test/host-notes.test.ts`). `delivered`
  is not persisted either: Cursor stores the checkpoint holding the note after
  the ack, and while the Run waits on a host tool that checkpoint sits unread
  in `heldFrames`, so dropping the note on the ack lost it across a restart
  (#153). Keep it deferred until the Run stores a later checkpoint
  (`forgetCheckpointedHostNotes`, `test/host-notes-run.test.ts`).
- **Every provider-minted tool-call id must stay recognizable.** Early-row ids
  routed only through a live-Run table were dropped once the Run closed, so the
  completed edit never reached Cursor. Keep routes like tombstones and parse the
  id after a restart (`parseEarlyRowToolCallId`, `test/early-tool-rows.test.ts`).
- **Carry a lost request only where history cannot.** A Run without a checkpoint
  seeds host history, which already holds it; prepending as well sent it twice.
  A failed Run reached no save, so a restart lost the record. Storing the
  combined text re-prepended it on every failed host retry, stacking OpenCode
  2's identical interruption note ten times. Deduplicating any carried part
  then swallowed a deliberate repeat (red, blue, red); only a repeat of the
  previous attempt's own text is a retry (`carryLostRequest`,
  `test/lost-request-run.test.ts`). A compaction that sees that same record
  imports the host transcript, and appends the text when the transcript omitted
  it. An older quote cannot stand in for the latest request where 1.x omits it;
  the 2.x hook passes every message, so look for the request anywhere among the
  user's messages: requiring it last sent it twice once its turn had gone on
  with a media caption, a host note or a steer (#230). Check the
  trimmed import for those same messages, not for their text: tool results are
  user text there, so they split a carried request and can quote a dropped one. A Run can reach `turn_ended` on its starting checkpoint,
  which still lacks the request. Adopt the imported conversation only when
  its turn produces a checkpoint, so a failed import keeps the prior
  checkpoint and recovery record. Record the imported answer with its tool
  calls: knowing only its text, the next turn took a step of tool calls for
  another model's and discarded the conversation it had just imported (#229).
  A pending, restored, or explicitly marked
  history rewrite closes a Run still waiting on tools, then imports the
  rewritten history. OpenCode 1.x counts completed summaries and skips earlier
  tool results after a Cursor failure without tools (`summarizeForHostCompaction`,
  `compactionFacts`, `test/native-compaction.test.ts`, `test/plugin.test.ts`).
  A dropped import's fresh retry must seed the same transcript and send the
  import acknowledgment as its action (#223). Its discarded reply does not
  block replay, and its discarded finish cannot settle usage. The hook cannot
  retry a failed setup itself, so setup and streamed failures share one import
  retry budget. Native Stop cancels the backoff between Runs. A failed reply
  must reject the import even without a host stream, so a partial checkpoint
  cannot replace the prior conversation. Keep the checkpoint progress cutoff
  and stateful replay barriers (`test/native-compaction.test.ts`).
- **A compaction opens Runs of its own; give them what an ordinary turn has.**
  It resolved one token up front, so a summary after a long import used an
  expired one and a rejected one was never renewed (#237): each Run asks the
  host call's credential, which renews once (`callCredential`). It named no
  session agent, so the imported conversation forgot plan mode (#240). Ending
  the held turn queued the approved agent switch behind a Run that never
  finished (#241): 2.x can select the agent at once, 1.x only after the turn it
  continues (`handOverHostAgentModeSwitch`). A cut import upload was final like
  a turn's, though each attempt seeds a conversation of its own and can be sent
  again (#239). When Cursor answers before reading the whole request, its answer
  is the failure, not the write (`uploadFailure`, `test/native-compaction.test.ts`,
  `test/run-interruption.test.ts`).
- **Bind a "Cursor already has this" record to the checkpoint that has it.** The
  returned summary was keyed by conversation and consumed on first use, so a
  turn that failed before a newer checkpoint made the next one resend the host's
  copy. The provider's "continue" text was then carried over as a user request
  (#236): substitute it after lost-request tracking (`checkpointedSummary`).
- **A held Run is not proof the compaction ended its turn.** Compaction skipped
  the import whenever a held Run existed when it started. A 2.x Stop still
  cancelling that Run ended it without the host's results, so the summary came
  from a checkpoint taken before the tool ran (#216). Only a turn the compaction
  drained itself skips the checks; one that waited on a cancel decides as if it
  had started after that cancel. Even `turn_ended` is insufficient when a
  delivered result revoked the checkpoint and no checkpoint followed its
  completion. Use the same result-acknowledgement gate as Run recovery. Save an
  incomplete terminal checkpoint in provenance: partial assistant text can
  replace the tool-call step before Stop, and a later compaction or restart
  still needs to import the tool result
  (`summarizeForHostCompaction`, `test/native-compaction.test.ts`).
  Recording it per exit path missed the others: a final error, a shutdown and a
  failed import each lost the result (#227). Record it when the result is
  delivered and clear it when a checkpoint holds it (`unsavedResults`). Keep a
  turn that ended apart: it resumes warm, and only a compaction imports. Do not
  stand in the host-rewrite mark for it; that drops the lost request and steers.
  `unsavedResults` covers only results Cursor received. One that finished after
  its Run was lost reaches no Run, and the continuation rebuild misses it once a
  user message follows
  ([#337](https://github.com/oakimov/cursor-opencode-provider/issues/337)).
  Remember the calls when the Run closes, by close reason. The rebuild itself can
  fail before its first checkpoint, and an ordinary turn without a checkpoint
  seeds no tool results, so mark the new conversation until one arrives
  (`src/lost-run-calls.ts`, `test/run-error-host.test.ts`).
  A rebuild that seeded only the last step's results lost the earlier ones, since
  a rebuilt conversation holds nothing else: seed every step's. And check a rule
  about interrupted calls on both real hosts, with a shell: 2.x marks other tools'
  results `aborted` but reports a stopped shell as an ordinary failure
  (`isStoppedShellFailure`), and 1.x marks none, so its plugin names the calls
  before the prompt hides them (`CURSOR_INTERRUPTED_CALLS_OPTION`).
- **Predict the tool the remap will produce.** An announced edit on a new file
  becomes `write`; predicting `edit` showed a failed row beside every created
  file. An empty file has no text to replace, so it stays `write` too. A
  prediction also needs the exec's first step: an edit of a file outside the
  workspace sends its private read to OpenCode's `read`, which closed the row
  as a failed edit on 193 of 530 edits in a day (#106). Decide both from one
  predicate. Content-dependent remaps stay unpredictable: a rewrite with
  unchanged content stays a `write`. OpenCode 2.x rejects a renamed call and
  both hosts reject an identical `edit`, so such a row completes as a hand-off
  naming the real call, never as a failure (`hostToolForCursorEdit`,
  `cursorEditReadReachesHost`, `earlyRowHandoff`, `test/early-tool-rows.test.ts`). Cursor can
  complete an edit with its own result and no write (#117). A tool-step finish
  alone does not establish that an open edit will run later: `turn_ended` can
  arrive while other host results remain owed, and every correlated refusal
  must settle its own row before another tool ends the step, as failed with
  that refusal reason. A later Cursor completion must not replace the reason
  or add a second row. Every path that
  emits the edit's write, including a binary write staged for the image save
  tool, hands off its row and releases the edit. Cover those boundaries and
  decode outcome fixtures independently of the local encoder.
  Predicting a completed failure label through the mutation remapper read CRLF
  content before host authorization. Display-only failures choose a permitted tool
  without filesystem inspection; execution prediction remains on the authorized path.
  A synthetic image-save refusal left its staged bytes in the process registry;
  execute the save tool's denial path and release the owned handle in fixture cleanup
  (`test/early-tool-rows.test.ts`).
- **Silence of model text is not inactivity.** A large tool input arrived as
  heartbeats/token counts for minutes; renew semantic liveness on every inbound
  frame. Pending real execs also need the CLI's three-second client heartbeats,
  stopping on abort/result delivery. Running host tools and open prompts renew
  held leases through descendant activity; a four-hour running-tool ceiling
  must never shorten an existing lease (`test/run-liveness.test.ts`,
  `test/activity.test.ts`, `test/session.test.ts`).

## Planning and file mutations

- **An open generation and a unique owner answer different questions.** Two
  outstanding calls lost collision protection because neither could own the
  write. A capped map also evicted the first actual path before delivery.
  A retry can change the permission target after staging. Keep the latest
  attempt separate from the confirmed destination on that exec, and assert
  the decoded failure path as well as the reason.
  Test both hosts with overlapping calls and delay one receipt past later
  saves (`test/input-image-write.test.ts`). Report those paths in the staged
  form Cursor's write named, never the resolved realpath used for containment:
  under a symlinked root (macOS `/var`) the receipt otherwise names another
  path, and Linux-only CI cannot see it. Run such tests on macOS too.

- **Concurrent host execution reorders a step.** An edit and a `git commit`
  in one step committed before the edit landed: both hosts run a step's calls
  at once, and Cursor sends an edit's write only after its read, so the command
  even reached the host first ([discussion #145](https://github.com/oakimov/cursor-opencode-provider/discussions/145),
  [#151](https://github.com/oakimov/cursor-opencode-provider/issues/151)).
  Hold the calls after a file change behind its result, by model order, never
  on a timer: a permission prompt would reopen the race. A held exec frame is
  dispatched again, so it must skip the replay accounting it already passed
  and keep its pending entry owed while it waits. Provider mapping refusals
  finish their own calls; host refusals cancel the calls that follow them
  (`test/step-order-pump.test.ts`, `test/step-order.test.ts`). Locally answered
  execs without a display id must settle the same fallback id used for
  ordering. Apply queued aborts before redispatch, and retain the generation's
  listed count across an idle host-step split: the first denied edit can
  finish before a later listed call even arrives. Otherwise the call stays
  blocked forever, runs after its withdrawal, or escapes the denial. An unknown
  count is not zero: before count-capability discovery, the first host call
  can finish before its same-generation follower or count arrives (#154).
  Retain its refusal until the count proves completion or `step_started`
  explicitly begins a new generation (`retains refusal when the count arrives
  late`, `cancels an uncounted follower` in those tests).
  A new exec or emitted host phase counts in its current step even when the
  call id already ran the edit's prerequisite read. Treating that write as a
  late display completion left the listed count unmet and added the idle
  guard's delay before releasing followers. Held and locally refused phases
  need the same accounting; genuinely late display completions still do not
  count (`test/step-order-pump.test.ts`, earlier permission-read cases).
- **Only a possible new call extends a held step.** Every exec frame reset the
  idle guard, so while a held shell ran, Cursor's `force_background_shell_args`
  retries (about every 0.6 s, to deliver a queued host note) kept the step open
  for about 5 minutes until Cursor gave up on the note
  ([#155](https://github.com/oakimov/cursor-opencode-provider/issues/155)).
  Cursor CLI handles that request only by looking up the running call by
  `tool_call_id`. Setup probes and requests about a call already sent are control
  traffic, like heartbeat and KV (`isExecRequestWithoutNewCall`,
  `test/parallel-pump.test.ts`).

- **Gate the unavoidable transition and stop on refusal.** The model wrote a
  plan and stopped without volunteering SwitchMode. Attach approval to
  CreatePlan. A No answer is ordinary question data in native OpenCode, so a
  failed CreatePlan reply alone let the model continue its self-test. Cancel
  and drain the owning Run after No or dismissal; suppress late output,
  refuse every new exec before runtime metadata handling, and require a fresh
  user message. Typed freeform feedback is not refusal: continue the same turn
  in plan mode and return that text on the CreatePlan error reply so the model
  can revise (`createPlanApprovalOutcome`). Only remaining questions delimit
  prose answers: matching the current question inside feedback truncated it
  to Yes and approved execution. Single-choice review JSON must have exactly
  one string in its one answer row; filtering invalid cells or joining
  conflicting answers can turn malformed data into approval or refinement.
  A No/dismissal also wins over later approvals in the same result batch;
  clamping only the next pump left a queued build handoff alive. Keep the
  existing `emulated approval=` log marker and append the richer outcome so
  self-test extraction remains usable (`test/create-plan.test.ts`,
  `test/ask-question.test.ts`). Keep the plan agent and already
  authorized background jobs; carry host notes delivered beside a declined
  answer to the next user turn instead of injecting them into the cancelled
  Run. Self-verification must score post-refusal tool calls as failure, even
  when implementation itself did not start (`test/create-plan.test.ts`).
- **Show the plan before asking.** Putting the full plan in the question dock
  hid the conversation. Render it in the assistant transcript and match the
  exact prompt echoed by the answer (`test/create-plan.test.ts`).
- **Approval must reach the host's next turn.** Flipping only Cursor mode did
  not start implementation. Queue the native switch after successful delivery
  and a terminal Run; serialize callbacks so an older one cannot erase a newer
  request. An emulated CreatePlan approval kept pumping under the plan agent
  and asked again before reaching that boundary. Cancel the old Run just as
  for plan entry, drain its terminal acknowledgment, and refuse late host
  calls before starting build (`test/switch-mode.test.ts`,
  `test/create-plan.test.ts`). A failed apply keeps the request but drops its
  owner; an owner check that matched any Run then cancelled every later Run
  before it streamed. Only the Run that queued a handoff owns it.
- **A read-only mode is not "leaving plan".** Five copies of "plan/spec, else
  build" sent Cursor's Ask targets to the build agent and refused them under a
  session edit deny. Cursor CLI maps `chat`/`ask`/`search` to Ask. Mode ids,
  their role, wire mode and reminder, and the host plan-agent name live only in
  `src/protocol/cursor-mode.ts`; `followHostPlanAgent` is the one follower on
  both generations. Keep the current agent for read-only modes, including on
  the next plan-agent step (`test/switch-mode.test.ts`).
- **Native execution does not imply a top-level function.** After a successful
  SwitchMode lookup, PR #111 still insisted on a direct call and prohibited
  CallDynamicTool. The captured Run advertised dynamic invocation, never raised
  a switch interaction, and reported planning and images unavailable. Follow
  the supplied route; discovery does not install a function. String assertions
  had enforced the wrong contract; require an actual invocation, interaction,
  handoff and displayed plan (`buildOpenCodeInteractionGuidance`,
  `test/prompt-history.test.ts`, `docs/host-compat-acceptance.md`).
- **A session edit deny outlasts plan approval.** The last session `edit` rule
  on `*` is read from the session payload on both entrypoints. CreatePlan still
  writes and shows the plan, then returns the not-approved error and does not
  ask or switch agents. That immediate hold must arm the same cancellation and
  terminal drain as a declined bridged review: a failed wire reply alone let
  a subsequent shell exec write a file. Set the turn-ending state only after
  reply delivery; refuse later calls in the step immediately, finish any
  already-emitted parallel host tool call before sending `cancel_action`, and
  gate direct `plan_exit` / `cursor_plan_stage` execs the same way
  (`test/create-plan.test.ts`). A plan-path allow does not clear `*`. A plan-agent
  catalog that merely omits edit still asks (`sessionRulesDenyEdits`,
  `resolveCreatePlanBridge`, `test/session-edits.test.ts`,
  `test/create-plan.test.ts`, `test/plugin.test.ts`,
  `test/plugin-opencode2.test.ts`). Read native 1.x `permission` rules as well
  as 2.x `permissions`; retry before evaluating and reuse that payload for the
  plan path. A failed lookup is not an empty ruleset: carry unknown evidence
  to CreatePlan and implementing SwitchMode instead of aborting ordinary
  requests. Recheck pending approvals too, and clear the unavailable marker
  when a later lookup succeeds. Lifted rules must clear a previous request's
  deny marker. A saved denied plan is still a
  stateful replay barrier and must revoke any earlier checkpoint in the turn
  (`test/create-plan.test.ts`). Carry explicit deny
  and no-deny guidance chronologically, including on held continuations:
  merely clearing a boolean leaves an old checkpoint reminder authoritative
  (`test/host-notes-run.test.ts`). Send no-deny guidance only when it replaces
  a deny Cursor may hold: stating it on every request injected it after each
  tool step of a session that never had a deny (`sessionEditsGuidance`).
  Persist whether a deny was ever sent: treating every restart as unknown
  history repeated the no-deny note on each conversation. A compaction's 2.x session
  read stays best effort and must not abort it (`test/plugin-opencode2.test.ts`),
  but ending a held turn can deliver a plan approval: apply the rules that turn
  already had, not the compaction call's missing ones (#241). Place current permission guidance after all
  carried notes too, even when this process already recorded no deny: queued
  or unacknowledged injections can restore an older deny. Record suppression
  state only after writing a real delivery, never on a skipped duplicate or
  failed upload; bound the remembered states. Retain unrelated notes and the
  frozen baseline (`test/host-notes-run.test.ts`, `test/session-edits.test.ts`).
- **Lifecycle interactions must not mutate state.** Hard SwitchMode rejection
  polluted the real turn; soft-ack it without changing mode. Do not let a title
  turn write a plan (`test/switch-mode.test.ts`).
- **Completion can change the display channel.** Guessing from block order
  exposed ordinary reasoning and missed marked first blocks. An ordinary text
  delta ends the guess: even two complete default blocks before it can both be
  reasoning (#287). Preserve optional field presence and check the final host
  order in both streaming and generated
  results (`test/narration.test.ts`, `test/generate-early-row.test.ts`).
  A final transcript could pass even when the explanation was missing while
  the question waited. An early setup check also missed a second plugin
  initialization after the answer. Check visibility and plugin setup at both
  points and reject ambiguous wire markers (`test/live_question_test.py`, `test/review-scripts.test.ts`).
  A live `NARRATION_EVAL` of `inconclusive` means that host order matched and
  the wire source was missing or ambiguous. Promotion stays unverified and the
  isolated check continues; a wrong host order or a negative marker still fails
  it (`scripts/narration-eval.mjs`).
- **Tool-less narration can pollute the answer.** Give explicit context-only
  guidance and suppress narration before a refused call; otherwise it becomes
  the session title (`test/prompt-history.test.ts`).
- **A private edit read needs complete content.** Cursor's streamed edit is a
  read/whole-file-write handshake; a capped preview corrupted its replacement.
  Preserve correlation and edit intent, including edit-only turns and missing
  targets; all existing-file reads need exact host authorization first
  (`test/parallel-pump.test.ts`, `test/apply-patch.test.ts`).
  Check uniqueness in the text the host matches. A BOM disappears before
  native matching, and overlapping lines can become identical after newline
  conversion. Classic fuzzy matching even added a blank line on a miss.
  Exercise both matchers and a refusal after the read (`test/early-tool-rows.test.ts`).
- **Test bytes after the actual patch parser.** Stripping an empty payload line
  lost blank lines; endings differed by major and by direct/native route.
  Explicit replacement writes must stay distinct from targeted edits
  (`test/apply-patch.test.ts`; host-specific lessons below).
- **Envelope stripping must retain incompleteness.** `[Partial read: …]` changed
  behavior where a boolean did not. Parse markers by position; block destructive
  marker echoes, allow source quoting them in targeted edits, and do not label
  ordinary pagination truncated (`test/read-cap-repro.test.ts`).
- **Content fields are not transport metadata.** Filtering `file_bytes` or
  `encoding_hint` removed legitimate content. GenerateImage's display data is a
  preview; only its binary write exec commits bytes. Some remote generations
  omit the approval query entirely, so the save tool's edit gate and containment
  remain essential. Re-resolve the exact target after the permission wait, and
  reject dangling symlinks and write with `O_NOFOLLOW`:
  a directory or target swapped to a symlink during approval otherwise redirects the
  authorized write, even to another path within an allowed root. Default
  project assets intentionally stay outside the git worktree (`test/generate-image.test.ts`, `src/image-save.ts`).
- **Issued image handles own bytes; they are not cache entries.** In #165, the
  ninth pending image evicted the first even when their total bytes were small.
  Replacing count eviction with byte eviction only moves that failure to a
  larger burst. Cursor CLI retains bytes in each write execution; OpenCode's
  save-tool handoff needs the same ownership. Bound admission without evicting
  unexpired handles, and charge claimed saves until they finish, including
  approval waits and failures. Regress the binary-write-to-save path with 35
  images, saturation, refusal/retry and separate module graphs
  (`test/input-image-write.test.ts`, `test/generate-image.test.ts`).
  The first refusal regression checked only WriteResult. Cursor ignores that
  result for input-image copies, so a refusal before staging also needs a host
  note; no save-tool result will arrive to create it. Retain it across a closed
  Run or a failed write, and avoid claiming an existing target is absent.
  Cursor can end the response while either refusal message is being written.
  Keep reading the queued finish and checkpoint when a closed response prevents
  either send (`inputImageCopyNote`, `test/input-image-write.test.ts`).

## Context, caching and accounting

- **Keep the restart recovery reminder.** A/B on `composer-2.5` (2026-12-07):
  after a restart, a live system-instruction change that was not already in the
  checkpoint is recalled only when `admitContextEpoch` reasserts it; omitting
  the reminder saved ~2k uncached tokens and failed the vault-PIN check. A
  change already checkpointed before restart was recalled on both arms. Do not
  drop the reminder for cache alone; a “send only what changed vs checkpoint”
  path would need a persisted source snapshot first.
- **Freeze bytes, not just a map entry.** Concurrent builds mutated the prefix;
  recursively freeze, deduplicate first builds and compare encoded bytes
  (`test/frozen-request-context.test.ts`).
- **Hold an epoch without freezing capability truth.** Equal name sets retain
  descriptors/order; new names append. Permission is independently current.
  A reminted conversation (history import, rebase) transfers workspace context
  (`test/context-epoch.test.ts`, `test/prompt-history.test.ts`).
- **Freeze a baseline only from the conversation's own sources.** A compaction's
  import Run froze the compaction agent's prompt (1.x: none), and the next turn
  resent the agent's ~44k-char prompt as an update in Cursor's `conversation`
  category, where a later summary could drop it. That baseline is provisional
  and the first ordinary Run replaces it; Cursor follows a replaced rule on a
  resumed checkpoint (`test/native-compaction.test.ts`, import baseline).
- **Never put history inside the request.** When a seed overflows the window,
  Cursor's harness summarizes the live user message, request included, and the
  model answers something else (#203: OpenCode's "did not match the required
  template"). Earlier turns (`prepend_user_messages`, at most 5: Cursor keeps the
  last 5 silently) are summarized while the request is kept. Compaction is
  Cursor's `summarize_action`, not a remint plus seed. `conversation_history`
  is ignored by Cursor's cloud. Verify protocol claims live: the CLI's own
  import path looked right in source and did nothing on the wire
  (`test/native-compaction.test.ts`, `test/compaction-run.test.ts`).
- **Read the host's next request before designing what continues.** A fork
  summary assumed the held Run would go on after a mid-turn compaction; both
  hosts open the next request as a new user turn (1.x a synthetic "Continue",
  2.4 a `<conversation-checkpoint>` user message), so every compaction ran two
  summaries and resent OpenCode's copy to Cursor. Trace the host's
  post-compaction prompt in its source, and where Cursor CLI refuses a primitive
  while busy (`/fork`), do not use it mid-turn. A direct hook call into the
  model also skips what the host's route adds (variant settings)
  (`test/native-compaction.test.ts`, `test/plugin-opencode2.test.ts`).
- **Do not seed Cursor's rendered root prompt.** Client entries suppressed rules
  and subagents. Rebuilt history belongs in the user transcript; host instructions
  need the typed `global` rule, not a seeded system message, untyped rule or
  `system_prompt_override`. Checkpoint category drops expose lost context
  (`test/prompt-history.test.ts`, `src/context/build.ts`).
- **Host instructions are host-owned.** Skill changes arrive through host
  updates, not per-turn relevance guesses. Restart tests must check the latest
  effective instruction, not merely the first frozen rule
  (`test/context-epoch.test.ts`).
- **Instructions need an instruction carrier.** Models refused host rules buried
  in tool output; `system_context` injection was rejected as unallowlisted.
  Use `user_context`, unwrap host updates and retain delivery acknowledgements.
  Queued/rejected/unacknowledged notes follow recovery or the next user turn;
  do not reinject results already delivered or notes already in seeded history.
  Reserve hook context for notices about one result
  (`test/host-notes-run.test.ts`, `test/host-notes.test.ts`).
- **Do not rebase an acknowledged terminal tool result.** A host can retry an
  empty assistant step with the same tool result after Cursor accepted it and
  ended the Run. Give quiet plan completions their terminal outcome, and
  distinguish a settled result from a transport write that never reached
  terminal completion (`SessionManager.settleTurn`, `test/create-plan.test.ts`).
  A parallel SwitchMode refusal hid a later plan write error behind the
  execution decision. Take the save outcome from the writer itself, even
  when the turn is already ending (`parallel SwitchMode` in the same suite).
  Cursor also closed after the reply while receipt cleanup was still writing
  to disk. Keep the final frames for the pump and skip cancellation on an
  ended stream. Only a terminal frame can settle the result (`plan receipt
  cleanup`).
- **Empty tools are not compaction evidence.** Waiting for a sibling catalog
  stalled standalone titles. Tool-less Runs advertise empty tools; explicit
  compaction metadata controls reset (`resolveTurnToolState`).
- **Ground paths and tool observations explicitly.** Structured workspace facts
  alone did not prevent invented prefixes; flattening tool output into assistant
  prose taught fake execution (`test/prompt-history.test.ts`). Ground only
  structured path results: rewriting shell stdout prefixed branch names,
  shebangs and assignments and misplaced paths printed after a `cd`
  ([#96](https://github.com/oakimov/cursor-opencode-provider/issues/96)).
  Check the host projections before the encoder too: secondary display cleanup
  must respect the captured native exit, and failed shell streams must retain
  partial stdout (`test/plugin.test.ts`, `test/plugin-opencode2.test.ts`,
  `test/continuation-session.test.ts`). A failed host tool's single text is
  both `output` and `error`; sending both put it in stdout and stderr
  ([#101](https://github.com/oakimov/cursor-opencode-provider/issues/101)).
  Deduplicate against the effective error, including a shell-hook failure when
  the SDK retains only text; keep distinct partial output on stdout
  (`test/continuation-session.test.ts`).
  Like Cursor CLI, stdout is only what the command printed. Private wrapper
  cleanup removes exactly the launcher's separator, preserving spaces, CRLF,
  blank lines and literal placeholders (`test/shell-timeout.test.ts`).
- **Keep occupancy, work and money separate.** Hosts replace message tokens but
  add step costs; Run-wide generation inflated tok/s. Use checkpoint occupancy,
  retain stale markers, and keep raw counters distinct from synthetic billing
  partitions (`test/usage-from-turn-ended.test.ts`).
  Checkpoint pairs can carry identical token readings while other state changes;
  a second pair member does not confirm an occupancy jump. Confirmation needs
  an independent observation, and a pending reading must survive a zero-token
  terminal state and restart. Keep the accepted count separate from resume
  bytes, and match recovery readings by their full token evidence. A media
  reset is one-shot: a sticky Run flag let every later spike in an image Run
  through. Capture a prompt image's arrival cutoff before opening its upload:
  a response can arrive before drain completes, and an after-drain cutoff both
  misses the baseline and resends checkpointed images. Consume it only on a
  checkpoint that arrived after the media and its
  acknowledged result (`test/checkpoint-occupancy.test.ts`,
  `test/checkpoint-occupancy-run.test.ts`, `test/host-notes-run.test.ts`).
- **Book charges only after accepted delivery.** Cancelled estimates must not
  credit another Run. Aggregate counters cannot prove per-call tiers; compare
  both hosts' pricing formulas (`test/billing.test.ts`).
  Output estimates need the same Run ownership: subtracting cumulative reported
  output from measured session totals lets one overestimate erase later Runs'
  tokens. Track the pending remainder per completed Run, estimate reasoning
  separately, and retain delivered totals without marking dropped reasoning as
  reported (`test/billing.test.ts`, `test/display-bridge-pump.test.ts`).
- **Diagnostics need the same bounds as usage.** Unclamped prefixes and a
  double-counted footer token created false validations. An aggregate cache
  ratio cannot locate a miss; compare identities, hashes and categories, and
  preserve zero counters ([runbook](../../docs/cache-log-runbook.md)).
  A plan-handoff cancel ends its Run without TurnEnded, so it logged no
  diagnosis, and a self-verify run blamed its warm Run on the previous Run's
  `coldReason`. Its final checkpoint reports `used_tokens=0`; the next Run
  decoded that as prior occupancy and showed no cached prefix. Emit the
  diagnosis with counters unavailable, and treat a zero-token checkpoint as
  missing occupancy. Persist the last measured token field separately from
  the zero-token resume checkpoint: an in-memory fallback alone loses the
  cached prefix after restart. Preserve the original Run state bytes and
  discard the fallback with its conversation (`test/switch-mode.test.ts`,
  `test/checkpoint-occupancy-run.test.ts`, `test/conversation-persistence.test.ts`).

## Persistence and process lifetime

- **A child process needs a console on Windows.** Under OpenCode 2.x's
  background service, which has no console, every `git` of a turn's context and
  the device-id `reg query` (through `cmd.exe`) opened a visible console window
  (#271). Node and Bun create the child without one only when `windowsHide` is
  set and no stdio handle is inherited; the `*Sync` calls also copy a child's
  stderr into the host's unless stdio is given. `src/subprocess.ts` is the only
  module that spawns, and `test/architecture.test.ts` (`only the subprocess
  module starts child processes`) keeps it so; `test/subprocess.test.ts` pins
  the options and the released Windows device-id derivation (`REG_SZ<guid>`).
  CI's `Windows full test suite` job runs it natively: a detached, console-less parent checks that its hidden children
  get no console window while a plain control child does.
- **POSIX file and process rules are not Windows'.** Three reports had one
  cause (#293, #296, #299): code that only ever ran on POSIX. Windows refuses to
  rename onto a file any handle has open, so snapshot, model and usage saves
  failed while another copy read them. `src/fs-replace.ts` waits for such a
  reader for a bounded time and is the only module that renames onto a file that
  may be open (`test/architecture.test.ts`). Waiting is useless when the reader
  itself waits for the writer, so an inspection closes its snapshot handle right
  after reading on Windows (`endInspection`); POSIX keeps it, because an open
  inode's number cannot be reused before the identity check. A path through a
  file is `ENOENT` there, not `ENOTDIR`: ask for the nearest existing ancestor
  instead of trusting the code. A deadline nothing enforces must not be
  reported as one: without the POSIX adapter the host's timeout moves the
  command to the background, so the result says it still runs. Codecov measures
  Linux only, so decide the platform when called and test it with `onPlatform`
  and `test/windows-files.ts`. After the invalid snapshot was already gone,
  a Windows `rmdir` failure still aborted hydration. Leave a busy empty directory
  to the next pass (`removeEmptyQuarantine`, `test/conversation-maintenance.test.ts`).
  Windows CI could create symlinks while a contributor's account could not.
  Directory fixtures use junctions. Only file-link cases depend on the probe
  in `test/platform.ts`. Register cleanup before creating links.
- **A diagnostic cap must retain the incident.** Erasing the whole debug log
  at its cap, including on restart, lost the preceding failure (#160).
  Regression tests exercise retained line-aligned tails, startup/reload and
  an already-open append handle (`test/debug.test.ts`). Numbered rotation also
  needs append-only initialization: creating the new active file with a whole-file
  write can erase a sibling writer's first messages after the rename. The
  concurrent-provider regression covers that transition. Permission and existing-byte
  checks must use the open descriptor too: the initialization-rename regression
  reproduced a lost first message when those checks used the renamed path.
  Shifting old logs before detaching the active file discarded the archive
  chain on repeated rename refusal (#163). Detach
  first and preserve staged data on later failure. A stale lock's pathname is
  not its identity; publish ownership before acquisition becomes visible and
  remove only the observed owner's marker before attempting an empty removal.
  The three-process regression forces replacement while a stale inspector waits.
  See the [log recycling design](../../docs/cache-log-runbook.md#log-recycling-design)
  for the upstream policy and concurrency tradeoffs.
- **Redaction fails where the text was divided.** Kept test logs passed their
  redaction test and still held credentials (#353): a long line was cut inside
  one, stdout and stderr shared one unfinished line, a pattern looked behind
  itself for `://` that the previous part already had, a value was written as
  JSON or XML, and Bun wrote its raw report into the uploaded directory. Redact
  whole lines per stream, cut only where a match starts, and compare the divided
  result with redacting the text at once, at every position around the cut
  (`are stripped wherever a long line is divided` in `test/run-tests.test.ts`).
- **Equal words do not prove who answered.** Both models ended a turn with
  "done", so the latest answer passed for Cursor's and the old checkpoint
  resumed without the other model's edit. A text match also needs the turn's
  tool calls to be ours and the request it answered to be the recorded one.
  A host note is stored as a user message but is no request, nor is the 2.x
  summary message. Requests can repeat too ("ok" twice), so count how often the
  text occurs; a compaction takes requests away, so counts from before it say
  nothing (`answeredElsewhere`, `test/turn-provenance.test.ts`). Unit fixtures
  agreed with each wrong rule: only live switches with repeated words and a
  compaction between them showed it (`scripts/live-switch.py`).
- **A restart snapshot is more than a checkpoint.** Bindings, reachable blobs,
  context, provenance, deferred notes and steer receipts must agree. Preserve
  all blobs if reachability is uncertain (`test/conversation-persistence.test.ts`).
  A local acknowledgment of settled tool results can become the latest
  assistant message. Keep it as provenance alongside the last real step and
  save any new host notes from the replay with the existing checkpoint.
  Keep the acknowledgment in the prior step's provenance until the following
  step finishes. The host can stop that step before reading any of its output
  (`test/turn-provenance.test.ts`).
  If another package copy advanced the snapshot, restore it before merging
  the replay so the acknowledgment cannot leave the new note behind
  (`test/host-notes-run.test.ts`).
- **Atomic replacement does not prevent lost writers.** Partition by host
  session; gzip protobuf bytes rather than base64 JSON. Revalidate cleanup
  candidates, expire loaded sessions too, and avoid decoded snapshot duplicates
  (`test/conversation-maintenance.test.ts`). In #184 a longer retention window
  made multiple quarantined generations fresh. Recover by newest persisted
  timestamp, as on-demand readers do. The first directory entry can be older
  than a replacement it would otherwise cause maintenance to discard.
- **A failed save leaves a stale snapshot, not an old-but-valid one.** The
  atomic rename keeps the previous file, whose checkpoint lacks the turns since;
  an in-memory "unsaved" mark is lost on restart or record eviction (#135).
  Invalidate that snapshot and recoverable quarantine copies in the same write
  lane, whatever conversation they hold. Allocating quarantine directories can
  fail for the same full-disk condition as the save: truncate through an
  identity-checked descriptor and leave empty files for maintenance, preserving
  atomic replacements. Inspect the live name after quarantine so a collector
  restoring a candidate cannot escape invalidation. A receipt rewrite of the
  old snapshot is not a full save (`persistConversationState`,
  `test/host-history-rewrite.test.ts`, `test/conversation-maintenance.test.ts`).
- **Bound payloads separately from indexes.** Soft binding eviction kept warm
  state safe for held Runs but left every saved blob in memory (#368). A KV
  write can replace bytes while a snapshot is being saved without changing the
  checkpoint or blob count. Check both revisions before releasing the pair,
  and test the next KV reply after reload (`test/conversation-memory.test.ts`,
  `test/session-generate.test.ts`, `test/session.test.ts`).
- **Exercise Node and Bun filesystem edges.** Descriptor ownership, disappearing
  directory entries and either-side rename failures differ
  (`test/conversation-maintenance.test.ts`).
- **Shared state needs a real second module graph.** Query-string imports did
  not duplicate dependencies under Bun. Assert distinct exports; global records
  must be plain data (`test/process-shared.test.ts`).

## Shell supervision

- **Completion markers do not freeze a growing record.** A launcher sampled
  file size before `done` while the supervisor appended its footer. Read the
  final output-byte bound after sampling live size, so timeout and background
  results contain command bytes only. That bound may only trim the sample: a
  command finishing between sample and read published a larger one, and a
  soft handoff then carried output from after its window (#130). A fixed
  delay before `done` did not guarantee the launcher sampled a footer:
  coordinate readiness and sampling explicitly, and assert the sampled size
  differs from the bound in the direction under test. Opening `output-bytes`
  exposes an empty file before its number is written; wait for the later
  `done` marker before reading that bound in the soft-handoff regression
  (`test/terminal-runner.test.ts`, finalized record footer; soft handoff).
- **Read native execution before emulating it.** Both hosts own shell choice,
  permission and process-group cancellation. Preserve native background support.
  The 2.x timeout wrapper (`nativeDeadlineMs`, `src/shell-timeout.ts`) stays only
  because a plugin cannot stop a foreground command, or have the host stop it, at
  its timeout (checked in 2.6.7). Drop it when a release allows either.
- **Use clocks and retain real outcomes.** Poll counts exceeded promised
  deadlines; stdout markers impersonated timeout/exit records. Pick the owning
  outcome across marker types (`test/shell-timeout.test.ts`).
- **Sleep deadlines overrun under CPU starvation.** A soft window shorter than
  the command (200 ms vs `sleep 1`) finished as EXIT instead of BACKGROUND when
  `cursor_deadline`'s sleep lagged; keep test margins like the other soft-handoff
  cases (500 ms / 3–5 s). Hard-timeout settle must exceed the three-second TERM
  grace by enough slack for drain (8 s, not 4). Retry `ps` when status is null so
  cleanup does not strand TMPDIR entries (`test/terminal-runner.test.ts`,
  `test/process-cleanup.ts`).
- **Do not drain before stopping a collector when the pipe can stay open.** A
  detached descendant holds stdout after supervisor SIGKILL; a five-second EOF
  wait before TERM pushed cleanup past a 12 s assertion under load. TERM/KILL
  immediately (`test/terminal-runner.test.ts`).
- **Test every supported shell.** dash rejected bash-shaped `kill` syntax;
  macOS sh hid the problem. Disown lost exit status, and trapped bash `wait`
  could block after reaping a child (`test/terminal-runner.test.ts`).
- **Force signal gaps.** A child inherited traps before exec; a cancel arrived
  before `$!`. Latch cancellation, use marker-before-signal coordination and
  one-way stop state; instrumentation must not hide the race. For the launcher
  handoff, force EOF before the payload starts as well as after it starts but
  before `ready`. Both paths must publish an aborted record and reap their
  helpers (`test/terminal-runner.test.ts`).
- **Missing completion does not mean unstarted.** Startup and cleanup need one
  atomic claim; repeated release may remove only truly unstarted jobs
  (`releaseUnstartedTerminal`).
- **Detached helpers need bounded owner-death cleanup.** A FIFO detects even
  SIGKILL; descendants can hold output open forever. Make long idle waits exit
  on EOF, but never rely on one wake-up: macOS sometimes missed it, and a 30 s
  timed read outlived its supervisor. Repeat one-second reads and check the
  supervisor after each. Give Bash's timed reads their own FIFO. Sharing the lifeline left the
  group's blocking reader waiting on macOS after the supervisor died.
  Open the group's lifeline and the collector's input in launch redirections
  before closing the inherited bootstrap ends. A peer that dies before it
  enters its script must produce EOF rather than strand the other side in
  `open` (`releases all startup pipes` in `test/terminal-runner.test.ts`).
  If a group leader dies before reporting, close the lifeline
  so the in-group watcher stops the surviving payload. Normal completion still
  disarms it so an explicitly detached daemon survives. Assert cleanup using
  captured job-owned PIDs (`test/terminal-runner.test.ts`). The review harness
  now tests both owner deaths against archived code independently of its tests.
  Record the probe's detached session before waiting for launcher readiness.
  On cancellation, stop that session before removing its scratch files.
  Compare finalization and payload shutdown separately: #192 added a delay to
  record finalization while exposing an existing surviving-payload bug
  (`scripts/review-supervisor-contracts.mjs`).
  Report the start only once the helper that outlives the supervisor runs. It
  was forked after `ready`, and a kill in that gap left the collector running on
  a loaded Mac (#353).
- **A PID is not ownership.** Keep the group leader alive through drain and
  verify identity before signalling either a child group or its supervisor.
- **Prove streaming and bounds while running.** BSD head/dd buffered output;
  command text in the record header faked early delivery. Drain excess bytes
  after the storage cap (`test/terminal-runner.test.ts`).
- **Read the real tail and provenance.** Long headers hid terminal footers;
  payload text resembled storage-failure records. Teardown collector exit must
  not replace native cancellation (`test/runtime-files.test.ts`).
- **Spawn success differs from payload success.** An already-finished fast
  command still needs a valid handle and its actual final exit. Wrapper markers alone did not
  preserve the host's status (#115); validate terminal codes in the shell's
  0-255 range before exiting. Separate the host's final exit, signal or timeout
  notice block without inserting bytes between unrelated text blocks, including
  split CRLF. OpenCode 2.x sends a lone block as a text result, so a silent failed
  command's notice is the whole value
  (`test/terminal-runner.test.ts`, `test/opencode2-tool-results.test.ts`).

## Auth, models and delivery process

- **Use the client with the actual credential flow.** CLI inspection missed IDE
  browser renewal; HTTP 200 with `shouldLogout` was rejection. `/oauth/token`
  returns no refresh token, so store its access token in both session slots.
  The IDE's 1272-hour renewal threshold applies to browser sessions; raw keys
  use their own exchange and never stand in for that refresh. An idle expired
  session requires login again (`src/auth.ts`, `test/auth-renewal.test.ts`).
  Cursor's final error details precede the Connect login code; reading
  `unauthenticated` first reopened final usage refusals with a renewed token
  (`test/run-interruption.test.ts`).
  A model provider's content refusal has the same code, detail enum and login
  action as a rejected login; only its text differs. Treated as auth, it told
  the user to sign in again (#231, `CursorContentRefusalError`).
  A new `grok_` key format was silently passed through as a Bearer token and
  left model discovery empty; keep every raw-key path on `isExchangeableApiKey`
  and cover both prefixes through each host's credential flow. Cover the
  rejected-key error in `resolveApiKeyToken` as well; a changed error line was
  missing from the patch coverage
  ([#212](https://github.com/oakimov/cursor-opencode-provider/issues/212)).
- **Keep secrets out of serializable SDK options.** OpenCode exposes provider
  options. Resolve credentials on demand, persist only unchanged credentials,
  and hash secrets only for private lookup keys (`test/plugin.test.ts`).
- **Discovery failures need explicit outcomes.** Silent legacy-host fallback
  misrouted regional accounts; deadlines must include body reads, and telemetry
  remains opt-in (`test/agent-url.test.ts`).
- **Harden only owned paths.** A file override does not authorize chmod of its
  parent. Validate temporary directories; parse hostile delimiters in linear
  passes (`test/debug.test.ts`, `test/read-cap-repro.test.ts`).
- **Model metadata has separate owners.** Keep wire parameters isolated; make
  metadata-changing variants separate catalog entries. Invalidate cache schema
  before config consumes it; live negative capabilities outrank docs
  (`test/model-metadata.test.ts`). Capability claims need our own evidence:
  `supports_images` marked Grok 4.7, Composer 2.5 and Kimi K2.7 Code text-only
  though their Runs read images, Cursor CLI ignores it, and Cursor drops images
  for a text-only model without an error. Advertise images only from the live
  probe record (`generate:images`), never Cursor's flag or a hardcoded guess
  (`test/image-input-probe.test.ts`, `test/model-selection-review.test.ts`).
  Kimi K3 later transcribed the probe after previously dropping images. Retest
  a specific wire id when backend behavior changes. A client forwarding images
  unconditionally does not establish that an untested model can read them.
  When a first probe fails only on transient capacity (`capacity_limit`) and
  blocks the release gate, models.dev may seed the record for that wire id if
  its matching entry has `attachment: true` and `modalities.input` includes
  `image` (0.8.7: `claude-sonnet-4` via models.dev `opencode`/`helicone`
  Sonnet 4 rows). That is not Cursor Run evidence—Kimi K3-class mismatches
  still exist—so retest with `generate:images -- --model <id>` once capacity
  recovers, and never treat models.dev as stronger than a completed probe.
  PRs #84/#86/#95 showed that tier selection
  must precede speed preference, defaults must survive catalog partitioning,
  and unmatched hints must not rewrite an advertised tuple. Exercise marked
  non-1M tiers and duplicate ids (`test/model-selection-review.test.ts`,
  `test/model-effort-review.test.ts`, `test/model-selection-run.test.ts`).
  Collapsing an absent max marker to false also disabled the 1M fallback;
  preserve absence through discovery and cache, test explicit false separately,
  and invalidate caches that already erased the distinction (`test/models.test.ts`).
  A max marker is not a context size: Opus 300k Fast is marked, so budgets come
  from the resolved `context` parameter (`test/turn-provenance.test.ts`). Effort
  ties break toward the tier default, as Cursor CLI does, or a hint silently
  dropped Claude thinking (`test/model-effort-review.test.ts`).
  Context-tier splits must retain persisted base/Fast variant ids and collision
  labels, including a Fast entry whose variants all move to another tier. Keep
  legacy selections usable with their old static budget; dedicated entries
  provide the larger budget (`test/model-selection-review.test.ts`,
  `test/model-selection-run.test.ts`).
  A pick outlives the list it came from: a Location publishes its catalog for
  24 h while each Run reads the shared model file again, so a parameter Cursor
  added (Gemini 4 Neon's `context`) made every older pick stale (#247). Match
  changed or removed values exactly. Fill only parameters the pick never had,
  and only with values that cannot raise spend: `fast: false`, a non-max
  context, or the tier the pick named (a 1m pick keeps 1m). A max-only model
  runs every tier in max mode, so there only a sole tier is filled; inferring
  max mode from `1m` there filled 1m over an unmarked 300k. Cursor's default
  for effort or thinking still changes spend, so those stay the user's pick
  (`test/models.test.ts`, `test/model-selection-run.test.ts`).
  The same holds for every choice that can change spend: no fallback runs
  another variant. OpenCode 1.x applies a saved variant key only when the
  model still lists it and otherwise silently runs the entry default, so
  `chat.params` marks the missing key; an effort hint the model lacks would
  run the default effort. Both, and a stale pick, are final 400s that ask for
  a pick (a retryable protocol error let OpenCode 2 retry a stale pick)
  (`test/plugin.test.ts`, `test/model-selection-run.test.ts`).
  Compare accepted discovery tuples against each catalog independently.
  Object-key collisions can drop a choice before either host sees it.
  Preserve the wire id and tuple when escaping a key, and use own properties
  for pricing lookups (`test/model-selection-review.test.ts`, `test/pricing.test.ts`).
  Cache timestamps alone cannot distinguish roots or atomic replacements.
  Bind the model snapshot to the Run's cache root and file generation and
  verify the selected max-mode bit on the request (`test/model-selection-run.test.ts`).
- **Inspect generator inputs before changing mappings.** Pricing and model
  metadata come from distinct endpoints. Pricing source order, the provider
  list price, Fast mode, long context, Auto, and the version-bump gate are
  in [Pricing](pricing.md).
- **Make tests capable of failing.** Type guards once sat outside tsc's include;
  root ignored permission fixtures. Use real usages, deterministic faults and
  independent host/frame evidence (`test/workspace-facts.test.ts`). Put each
  guarded defect back, one at a time: three new guards of #353 passed with theirs.
- **A test's text does not show what it depends on.** A proof that a scenario
  catches its error first covered the test's file, then the files it named; a
  helper behind a computed path escaped both (#353). A proof is for one working
  tree (`counts only for the working tree it ran on` in
  `test/review-upkeep.test.ts`). Give the two attempts separate snapshots and
  temp directories. A file the passing attempt left behind made an unrelated
  mutation look effective. Compare the test after Git applies the patch, since
  patch headers can spell one path several ways.
- **A short deadline races the start of a shell.** With test files in parallel, a
  300 ms deadline stopped a command before its first `printf`. Give a real
  deadline `SHELL_DEADLINE_MS` (`test/short-timers.ts`) when the test needs what
  the command does before it.
- **Wait for the event, not for the time it should need.** Test files run in
  parallel, so any pause can stretch. A test released a file after 30 ms, before
  a slow Windows runner had tried to save it, and ten processes on one core broke
  eight more tests (#353). Use `waitUntil` (`test/wait-until.ts`); move the clock
  past a deadline the code reads from it (`setSystemTime`); hold a timer of the
  code that would do what the test expects of an event, such as the 3 s model
  retry in `test/plugin-opencode2.test.ts`. Several successful eval runs or
  fixture preparations together exhausted a single deadline. Test each pair
  separately and bound the wait for each driver's next run marker
  (`test/review-eval.test.ts`, `test/compaction-eval-score.test.ts`).
  To find such tests, starve them:
  `taskset -c 0 bun run test --parallel=10 <files>`.
- **A new model writes before its first call.** `languageModel()` starts creating
  its cache directory without waiting, so a test that removed the directory early
  got it back and failed the run now and then (#353). `settleRunSavesForTests`
  waits for it too: call it before removing a `cacheDir`, or use
  `withTempHostCache`.
- **A wait that only catches a stuck command needs a wide margin.** Setting up
  one macOS boundary took 11 to 15 s beside other test files, 8 to 11 s alone,
  and a test gave it 15 s (#353). Take the limit from loaded runs, several times
  over: a passing test never waits it out (`START_LIMIT_MS`,
  `test/check-cancellation.test.ts`).
- **Be ready to stop work before starting it.** The test runner installed its
  signal handlers after it started the tests. A busy machine ran them first, and
  a cancel then left them running without a report. Hold the program in that gap
  to test it (`held.ts` in `test/run-tests.test.ts`).
- **A Stop in the request's millisecond is not after it.** Stop handling cancels
  only a call with `requestedAt < at`, both `Date.now()`. Over a local stub a
  summary Run can open within the compaction's millisecond, so a test's Stop
  was ignored now and then and its stream failure surfaced as a summary error.
  Move the clock past what the test saw before stopping (`stopAfterEarlierCalls`,
  `test/native-compaction.test.ts`); a forced equal `at` reproduces the failure.
- **Publication checks must stop publication.** A failed history scan did not
  stop later pushes in the same shell sequence. Require successful exit before
  publishing, and scan commit bodies and coauthor trailers as well as author /
  committer identities. Also check Markdown links and source comments for
  references to private plans or reports, including repository-relative paths.
- **Keep task lists actionable.** Completed fix checklists and review summaries
  accumulated in `tasks/todo.md`, obscuring future work. The storage rule belongs
  in [working conventions](../../AGENTS.md#working-conventions).
- **Coverage must be measured on the commit it is reported for.** On a pull
  request, checkout tests the merge with main while codecov-action files the
  report under the PR head. Once main changed `src/language-model.ts`, PR #107's
  patch showed 4 missing lines that were main's uncovered branch at the same
  line numbers; the PR's own lines were all hit. The required job keeps testing
  the merge; a separate PR job measures coverage on the head
  (`.github/workflows/ci.yml`). Subprocess assertions alone do not contribute
  to the parent's Bun LCOV: #163's enabled logging paths passed those tests
  but remained uncovered. Exercise environment-latched policies through fresh
  instrumented module imports too, restoring environment and clock overrides
  (`test/debug.test.ts`).
- **Isolate fixture state.** Capture teardown paths before awaiting; restore
  host-agent callbacks and cache overrides. One leaked cache root broke later
  plugin tests (`test/host-interrupt.test.ts`).
- **A private home is not a credential boundary.** `env -i` and a private `HOME` clear variables and leave the reviewer's files, agent sockets, and the parent git directory readable. Untrusted install and test commands run through `scripts/isolate-run.sh`, which fails closed unless Linux user, mount, and pid namespaces or macOS `sandbox-exec` are usable. Namespace setup capabilities can remount a read-only bind of a user-owned file until they are dropped in the process that execs the command. The macOS profile allows the dynamic linker, a read of the root directory inode (`literal "/"`), the timezone data (without it `bun test` traps), and the selected tool file plus the resolved libraries it links; a rule for a symlink does not cover its target. Call tools by name: the tools directory is first on `PATH`, and macOS's own `python3` only launches another interpreter, so link that one. The Linux sandbox has no `/dev/fd`: use no process substitution. A test that replaces `PATH` must keep `python3`. macOS `mktemp` ignores `TMPDIR` without a template. The Linux boundary PATH is `/opt/tools:/usr/bin:/bin:/usr/sbin`, so a tool linked from `/usr/local` is not already visible. Mount that tool's real file at `/opt/tools/<name>` and leave its directory, including a home install beside the file, unmounted (`test/isolated-check.test.ts`). A parent directory of a tool is not safe to allow: it includes sibling credentials. The profile translates `/src`, `/tmp`, `/home/reviewer`, and `--ro-bind` destinations; a blanket `file-read*` is not a profile. Seatbelt matches resolved paths: with macOS's default `TMPDIR` (`/var/folders`, a link into `/private`), a profile naming logical paths denied every write to the source, home and temp directory, and the working directory, while the run still exited 0. Tests that resolved `os.tmpdir()` first went green and hid it; feed the symlinked path and expect the resolved one (`lets the command write its source, home, temp directory and /dev/null`). `/dev/null` needs its own write rule. Empty `"${array[@]}"` under `set -u` aborts bash 3.2 before that probe, so the scripts iterate by length. The sentinel coverage is `test/isolated-check.test.ts`. Passing those checks is not a decision to pass `CURSOR_API_KEY`. Trust is `CURSOR_REVIEW_TRUST_SHA` for one fetched commit. The archive uses that commit id, not the moving `FETCH_HEAD` name, and the script checks the commit again before the key is forwarded.
  Mapping the sandbox command to root and then dropping every capability
  stopped a same-head archive suite at its nested `uid_map` writes: Linux
  requires `CAP_SETFCAP` when a child maps parent UID 0. Map the caller
  to a non-root namespace UID, retain capabilities only for setup, then
  drop all sets before exec. Include system administration tools in the
  restricted PATH; the next nested attempt otherwise could not locate
  `pivot_root`. The nested-entry regression also creates a raw child
  namespace to prove it cannot remount or modify an ancestor read-only
  bind (`runs nested isolation with no capabilities and keeps ancestor binds read-only`).
  On macOS the `git` and `python3` of `/usr/bin` only launch Xcode's, which the
  sandbox blocks. Fixing the one test that hit it left the trap open: five more
  tests failed later, and only on a reviewer's Mac, because CI never ran a test in
  that sandbox (#353). `systemPath` now links working ones, `git-upload-pack` for
  a local fetch included, and the macOS CI job runs the review script tests in the
  sandbox (`isolate_darwin_launched_file`). Its first run found that Homebrew's
  node could not start there: it finds libnode through `@rpath`, which the
  profile left out (`isolate_darwin_rpaths`), and its OpenSSL ends the program
  when it may not read `openssl.cnf`.
- **A helper on the side must not end the work.** `isolated-check.sh` piped each
  step through a Python process that saves its output. When that could not start,
  or the disk was full, the closed pipe killed the whole check. A tool on PATH is
  not a tool that runs: try it before relying on it, and let a copy fail without
  its source (`check_open_logs`, `Keeper` in `scripts/lib/keep_output.py`).
  Before a tree is removed, copy out the report written into it, and upload a
  job's diagnostics after its last test step. Check archived names as well as
  contents for credentials. Rotate only marked, completed runs in a shared
  results directory. A name pattern alone also matched unrelated directories.
- **Compare times from one clock.** The run report named the wrong test for a
  leftover file on a cloud machine, where the clock that dates files ran 5-6 ms
  behind the one that dates events. A tolerance only fits the machine it was
  measured on. Take both times from the file system (`fileClock` in
  `test/diagnostics.ts`).
- **A phrase list cannot recognize prompt injection.** Matching fixed English
  phrases let other languages and simple rewordings pass, and each exception
  for prohibitions opened a new gap. Let the reviewer judge meaning, and rely
  on isolation, key handling, approval and the publisher's check.
- **A gate must not block the report of what it caught.** A defect that fails the
  isolated check also withholds the live run, and the publisher refused a review
  without live evidence, so such a finding could never be posted (`withheldBy`).
  Limit the exception to the live steps the failing gate actually controls.
- **`FETCH_HEAD` belongs to every command in a checkout.** Two checks started at
  once in one checkout read each other's commit from it: four of four checks of
  one pull request ran another's. Fetch into a ref of your own, or name the
  commit (`check_fetch_commit`).
- **`/usr/bin` is not where every Linux keeps its tools.** NixOS has only `env`
  there and `sh` in `/bin`, so the boundary and every test with a fixed
  `/usr/bin:/bin` failed. Detect it by the missing tools, not by `/nix/store`,
  which other systems can have too, and recognize a nested boundary by its links
  into the store (`isolate_nix_layout`). Tests take the PATH from `systemPath`
  (`test/system-path.ts`). There `python3` is often only in a user profile, so
  where the PATH reaches it varies: `isolate-run.sh` stopped at its first
  staging step with `python3: command not found` when its shell missed it,
  because the required-tool check came later. Find it once, before any use, as
  bash does (a leading `~` in an entry included), and run that absolute path
  (`isolate_find_python`).
- **OpenCode keeps the last matching permission rule.** A generated `*` allow after the env denies lets `.env` through, and `/tmp/*` allows every other temp directory. `scripts/configure-opencode.sh` puts the broad allow first and the `.env.example` exception last, and allows only the owned canonical roots. `scripts/opencode-permission.mjs` runs the upstream matcher from commit `958f965`.
- **A deadline helper and its temp files need one owner.** `scripts/live-test.sh` resolves GNU `timeout` or `gtimeout`, or `LIVE_TEST_TIMEOUT`, and the same EXIT trap that owns the transcript files also owns the plugin-list files. Native Bun also extracts libraries and creates scratch directories; place the whole invocation in an owned TMPDIR subdirectory so cleanup removes runtime-created entries without touching an older run. The deadline command is a session leader. Cancellation signals that group and walks `ps -ax -o pid=,ppid=`, then `KILL`s what ignored `TERM`. A failed listing is a cleanup failure. A helper that turns `errexit` back on before returning skips the caller's diagnostics. Ordinary cancellation is covered by `test/check-cancellation.test.ts`. SIGKILL of the script itself is not.
- **A group signal does not test pid-targeted cancellation.** TERM sent only to the pid of `scripts/isolated-check.sh` or `scripts/isolate-run.sh`, as a tool runner's kill does, ran the EXIT trap and removed the archive or stage while the sandboxed command kept running, on `--live` with the key. Neither script signalled its child, and `forwards termination to the command session` signals the whole process group, which reaches the boundary directly. Run the boundary as a background session, forward TERM, INT, HUP and QUIT, kill it after `ISOLATE_TERM_GRACE`, and clean up only after it has stopped (`isolate_supervise`, `check_supervise`). A background job of a non-interactive bash starts with INT and QUIT ignored and cannot trap them, so the outer script forwards TERM and the helper restores both for the command. `SECONDS` has whole-second resolution; count 0.1 s sleeps. Bash runs the EXIT trap for HUP but not for QUIT, which left `scripts/live-test.sh`'s OpenCode running. macOS has no pid namespace, so a process that starts its own session is outside the kill. Signal only the script's pid in the test (`pid-targeted cancellation` in `test/check-cancellation.test.ts`). A trap bash takes between two commands does not end the `wait` that follows: TERM trapped before `$!` was stored, or just before `wait` started, left `isolate-run.sh` waiting forever on a command that ignores TERM. The trap now runs the whole stop sequence (`isolate_sup_stop`). Force such a boundary in a test with a `BASH_ENV` hook whose DEBUG trap signals `$$` before the named command.
- **A stubbed `git` answers from any directory.** `check_main` enters the
  extracted archive, which has no `.git`, so its bare `git fetch` before each
  live run exited 128 while every trust-gate test, with `git` stubbed, passed
  ([#249](https://github.com/oakimov/cursor-opencode-provider/issues/249)).
  Name the repository in every call (`git -C "$ROOT"`), and test steps that
  depend on the directory against real repositories
  (`live re-fetch from the extracted archive` in `test/isolated-check.test.ts`).
- **A leftover directory is not a completed install.** `bun install --frozen-lockfile`
  can fail after creating `node_modules`. Treating that directory as ready made
  the next `scripts/isolated-check.sh` run skip the install and continue with
  incomplete harness dependencies. Record completion only after the install
  exits 0, keyed to the `bun.lock` hash, and reinstall when that record is
  missing or stale (`reinstalls after a failed harness install left node_modules`).
  The same install starts in its own session, before the archive, and a
  signal sent only to `scripts/isolated-check.sh` stops it and its children
  without writing the completion marker (`stops a cancelled harness install
  and writes no completion marker`). Open the check logs before that install,
  or a failed install exits with its error only on the console
  (`keeps a failed harness install log under test-results`).
- **A removed temp dir can come back.** Tests left about 200 TMPDIR entries per
  run ([#102](https://github.com/oakimov/cursor-opencode-provider/issues/102)):
  cutting the whole project-folder path put it outside a long cache root;
  background spawns kept their logs and children; a stop's save and terminal
  supervisors wrote after the `finally`/`afterEach` removal; a held Run's save
  landed after its test removed the dir. On Linux only, three tests left
  `createCursor({ cacheDir })`'s process-wide cache root set, so later files
  wrote into their removed dirs and failed tests that expected the default
  root. Wait for the writers, restore the root, then remove; `test/preload.ts`
  fails any run that leaves an entry and lists its files. The managed-spawn
  adapter test added with #197 removed its root once `done` existed, while the
  job's processes were still finishing their writes there, and often failed
  that check on macOS; stop the processes naming the root first
  (`stopProcessesUsing`, `runs a managed spawn` in
  `test/shell-timeout.test.ts`). Killing only a
  background shell's marker PID leaves compound-command descendants alive;
  stop its tree and await exit (`test/background-spawn.test.ts`). A failed
  process listing or a writer surviving termination must fail cleanup, not
  silently permit removal (`test/process-cleanup.test.ts`). `spawnSync`'s
  timeout has the same gap: it stopped a copied build's bun parent while `tsc`
  went on writing `dist/`. Build copies with `buildSubject`
  (`test/build-subject.test.ts`), and use the root's `dist/` only through
  `provideBuild`, which checks that it is current. A killed test process has the
  gap too: Bun asks its process group to end, so a detached child, or one that
  ignores TERM, went on writing into the TMPDIR the runner removed. Stop both
  first (`ownProcesses` in `scripts/run-tests.ts`). Test log content
  separately from its path-bearing diagnostic header (`test/debug.test.ts`).
  A fixture writer that opens its file with create can bring it back between
  a remover's unlink and rmdir: the review fixture's defective runner then
  failed with ENOTEMPTY and exit 1 instead of the expected status, about once
  in six full runs. Create the file once and append without creating
  (`test/review-eval.test.ts`).
- **A test's default paths and hosts are the operator's.** Three `CursorPlugin
  shell result hooks` tests called `plugin.config` with an empty temp cache and
  the native data root, so each read the developer's `auth.json` and ran live
  model discovery: about 1 s where an empty store takes 65 ms. A 2.x setup test
  sent its placeholder token to Cursor, and the `pollForTokens` abort test
  polled it. One slow answer reached Bun's 5 s timeout. Bun fails that test and
  keeps running its body, so `withTempHostCache` restored the process-wide
  cache root late: the scope entered meanwhile then restored the removed dir
  as the root, and 14 later tests and the leftover check failed with it.
  `test/preload.ts` owns the data root and refuses the network, and
  `test/host-cache.ts` puts the roots back when the test ends
  (`test/test-isolation.test.ts`). Redirect the variable the code reads first:
  a fake `HOME` does not move the store while `XDG_DATA_HOME` is set.
  The developer's machine hid a third caller: with a Cursor CLI installed the
  client version comes from disk, and without one, as in CI, six Run tests
  fetched Cursor's installer page. The preload fixes `CURSOR_CLIENT_VERSION`.
  Look for such callers with a home that has none of the operator's installs.
  PR #184 made snapshot age configurable, but an inherited seven-day setting
  bypassed expiry branches and left a quarantine barrier unreachable. Clean CI
  and tests that scoped their own override missed the caller's environment.
  The preload clears inherited retention and fails/restores leaked overrides;
  subprocess fixtures
  cover long, short and invalid settings while preserving explicit test-owned
  overrides and child-writer inheritance (`test/test-isolation.test.ts`).
- **Match CI environments.** Narrow PATH fixtures omitted mkdir. The model
  switch test hid OpenCode by narrowing PATH and also lost the sandbox's
  Python. The macOS launcher then failed before the script ran. Resolve the
  interpreter first (`selectedPython` in `test/review-scripts-fixture.ts`). Queued
  publication tests once read Linux's `/proc/locks`, which macOS lacks;
  observe the test contender at the real `flock` call after its approval peek,
  while a separate holder owns the lock (`test/review-publish.test.ts`). Files of
  multi-command publication and isolation scenarios set one default deadline:
  Bun's five seconds expired under ordinary load, on a different set of cases
  each run, so per-case overrides chased symptoms. Do not canonicalize the
  temp root in isolation fixtures: that hid the macOS profile denying every
  write (see the credential-boundary lesson). Local source snapshots must hydrate
  sparse exclusions without restoring them in the operator's checkout, and
  parser fixtures need their own Git origin. Archived evaluation tools report
  unavailable Git provenance explicitly rather than using an enclosing repo.
  Review fixtures that stub contract execution must provide its pinned merge
  base and honor the pricing diff's path filter
  (`test/review-compaction-contracts.test.ts`).
  Select native tools or a local Linux-container engine from OS capabilities;
  Cursor agent availability does not select the test backend. Windows enters
  through native Python and runs the POSIX suite in Linux containers
  (`test/test_harness_test.py`). Docker's init and resolver files create locked
  submounts under system directories. Retain them with recursive binds and
  remount every descendant read-only with its existing VFS flags before
  dropping capabilities (`retains locked nested bind mounts` in
  `test/isolated-check.test.ts`). Linux shell
  tests need an init reaper. The review namespace's PID 1 has to be that
  reaper. When `bun test` was PID 1, a killed grandchild stayed a zombie,
  `kill -0` still succeeded, and the shell-supervision tests failed inside
  `scripts/isolate-run.sh` while the same files passed outside
  (`test/isolated-check.test.ts`). Ubuntu 24.04 CI denies unprivileged user
  namespaces until `kernel.apparmor_restrict_unprivileged_userns` is 0, and
  the isolation tests require that namespace rather than skipping. The
  coverage job checks out the pull request head, so that probe lives in the
  workflow rather than in a script the head might not contain. Strip
  temporary module copies from coverage and include Bun editor types
  (`scripts/strip-copied-coverage.ts`).
  PR #187's jobs stopped before tests because every default Ubuntu archive
  endpoint failed DNS resolution, also on fresh runners. Diagnose provisioning
  separately from subject failures. An Ubuntu-registered mirror on an
  independent domain preserves APT's signed metadata/package validation;
  reject partial index updates rather than installing against stale indexes.
  A later #188 run could not reach the pinned mirror over IPv4 while IPv6 was
  unreachable. A single independent mirror still has one failure point;
  supply several registered mirrors for APT's native file failover, with
  bounded transport timeouts/retries and the same fail-closed index check.
  Share that bootstrap between merge and head coverage jobs, including when
  the checked-out head predates a helper script (`shares independent signed
  Ubuntu mirrors` in `test/isolated-check.test.ts`).
- **A green suite is not a branch audit.** A review missed a generator whose
  failed refresh retained the state that made the next invocation skip its
  promised retry, and it also promoted observations and policy preferences
  into actionable defects. The review procedure has to establish a contract,
  a reachable trigger, a causal path, and a violation before publishing, then
  make a separate pass over behaviors and later uses that were not examined.
  An `adversarial` label and a well-formed private ledger only attest to that
  work. Measure detection with the manual pairs in `eval/review/`, including
  held-out cases and false-positive controls, and say so when no fresh
  reviewer ran. PR #187's deterministic retention and publication regressions
  establish those mechanics only; keep instruction changes experimental until
  matched reviewer runs establish detection and false-positive results.
  A head defect can also disappear at adjudication when a separate revision's
  repair is used to dismiss it. Bind each candidate's assessment to the reviewed
  head and retain separate fixes in the public result; otherwise an
  `operational` label can erase a reproduced violation (`review evidence gate`
  regressions).
  Stopping after those two known cases left the requested review incomplete.
  The expanded model probes and retention boundary/inheritance probes use
  independently defined postconditions and broken/fixed controls. Keep their
  diagnostic failures while collecting the other independent checks and unit
  suite; fail-fast contract insertion had suppressed that evidence
  (`test/review-model-contracts.test.ts`, `test/review-retention-contracts.test.ts`).
  The #188 post-mortem found that tuple preservation missed wrong alias
  selections and one-snapshot expiry tests missed loss of a newer quarantine
  generation. Exercise the selector and restart with multiple eligible records.
  Compare completed runs by failing fixture as well as diagnostic. An earlier
  known failure in a truncated log cannot explain later work that never ran.
  Keep validating both host projections after a known failure. Early exit on
  1.x can conceal a different violation in 2.x for the same fixture.
  The #313 review checked that `session.generate` changed no session state and
  missed what the reused text-only mode did to its answer: unchanged branches
  dropped text, pending user messages stayed behind, and a flag computed for the
  first attempt was false on a resume. Give a mode's new caller its own contract
  and check every read of the flag against it (`mode-reuse`, the `quiet-preview`
  case in `test/review-eval.test.ts`). Score each defect alone and against
  the fixed control. A finding about lost lines that mentioned an intact
  queue earned credit for missing warnings too.
  Repair the review harness when that is the requested target,
  using the reviewed defect as evaluation evidence rather than turning the
  repair into a patch to the subject (`docs/pr-review.md`).
  The #166 audit then rendered a synthetic clean verdict with only `diff` and
  `adversarial` assertions: the required ledger comparison was a manual step
  no later consumer enforced. Run it inside rendering, retain digest-bound
  evidence with the payload, and revalidate after publication lookups. Regress
  missing and changed evidence, working-copy loss and retained legacy recovery
  (`review evidence gate` in `test/review-publish-threads.test.ts`). Those regressions
  measure the evidence gate, not a fresh reviewer's defect-detection rate.
  A later review correctly traced two host representations but called the
  unchanged, already-working consumer an incomplete fix. Its own evidence
  refuted the claimed runtime violation. Compare base and head at each
  consumer before applying a cross-host rule; different representations need
  not change together. `consumer-parity` in `eval/review/` pairs that precision
  control with a real regression in the other adapter
  (`test/review-eval.test.ts`); fixture and scorer checks still do not measure
  a fresh reviewer's detection.
- **A returned call is not settled ownership.** A clean review of #161 passed
  a process runner that waited for the check's leader only, sent KILL only
  when that leader overran, and had no SIGTERM handler, while its contract
  said processes are awaited before snapshot cleanup. Synthetic POSIX runs
  showed a TERM-ignoring descendant alive after SIGINT and after a successful
  leader, with the snapshot already deleted, and SIGTERM left everything
  behind. Its mocked `run` tests could not show any of that. The review
  procedure now states ownership postconditions for anything a change starts
  or cleans up and challenges completion, nonzero exit, catchable termination,
  and an early-exiting leader with acknowledged ordering, reading liveness,
  existence, and a write attempt after the owner returns. The ledger's
  `ownership` record keeps those paths, and `check-runner` with its settling
  and explicit-transfer controls measures it (`test/review-eval.test.ts`).
  The local runner itself must settle the group after every check, not just
  on an exception. Record signals for safe checkpoints so a second cancellation
  cannot bypass escalation; confirm no live group member remains before
  releasing the snapshot (`Lifecycles` in `test/test_harness_test.py`).
  The question eval also lost its server on a malformed shutdown reply.
  Keep group cleanup independent of the API response and protect it from
  cancellation (`test/live_question_test.py`).
- **Exercise review tooling from the reviewer's actual inputs.** A calibration
  test passed with unrelated PR objects in the developer's Git database but
  failed in shallow CI. Test archive preparation with local commits and missing
  history; keep fetching real calibration revisions an explicit integration
  step. An offline reviewer mount needs its validator, policy context, and an
  explicit adapter for production-only gates. Bind the ledger revision to the
  result head so analysis from an older revision cannot validate a newer result
  (`test/review-eval.test.ts`).
- **Review text is not a publication receipt.** Publish through the approved
  review publisher, including clean verdicts. A discussion comment can carry
  the exact review marker without being a submitted review or creating inline
  threads. Require a review-specific URL for the returned id and read back its
  comments; do not fall back to a comment tool when publication is unavailable
  (`test/review-publish-threads.test.ts`). A proposed resolution in a summary does not
  close its thread. Re-review the complete discussion against the current
  head, bind each approved resolution to that discussion, and require actual
  resolved readback. Preserve the review receipt across partial thread-action
  failures; neither an outdated anchor nor an author's reply proves a repair.
  Completing those actions through the recovery helper must also finalize the
  artifact receipt; otherwise guarded cleanup still treats the finished review
  as pending (`completes rejected resolutions idempotently` regression).
  A bundled `gh` without `--slurp` stopped the review lookup before the send.
  Parse the `--paginate` JSON stream locally, including later-page receipts,
  and reject partial or malformed output before inferring no prior review
  (`publishes and recovers later-page receipts with gh that has no slurp flag`).
  A re-review can change the verdict without changing the PR head, and a new
  head is still the same pull request. Keep the reviewer's one summary current
  by updating it in place, including when its commit is an earlier head.
  Posting a second summary and marking the earlier one superseded left two
  review comments. Bind the replacement to the existing
  review id, author and body digest, then verify its body at that same id
  (`updates a summary of another commit in place`).
  Summary-only edits then flattened anchored findings into prose: the updated
  #183/#184 payloads had empty inline arrays. Keep current-diff findings as
  native code comments, bind existing comment snapshots, and track/read back
  their anchors separately from the summary receipt. A submitted review's
  body edit cannot create a thread. Recover partial native actions without
  duplicating the summary or treating a missing response as an unsent comment
  (`review summary updates` regressions). Retain older preview semantics so
  their exact approval cannot silently authorize new native writes.
- **A code verdict is not a command exit status.** A review labelled an isolated
  check passed while reporting its nonzero exit and failing self-tests. The
  result model also rejected clean code verdicts with established baseline or
  environment failures. Record command exits,
  preserve the failed status, and establish attribution separately before
  allowing a clean code verdict. Keep required analysis and the live credential
  gate intact (`rejects command statuses that contradict their exit codes`,
  `keeps attributed baseline and environment failures visible in a clean code review`).
  A later report attributed archived subject self-test failures to the current
  launcher even though the harness already fixed the Git fixtures and replaced
  an installation-dependent tool test. Trace each subprocess to its owning
  revision before assigning the failure. A read-only API lookup is still a
  GitHub call: `bind` must report that it read the revision without making
  GitHub changes (`records the pull request revision` regression).
  Scope direct Bun runs to `./test` when ignored scratch checkouts exist;
  unqualified or filename-pattern runs can mix revisions in one aggregate.
- **An approval wait outlives temporary cleanup.** A successful `show` froze a
  preview that the agent then removed with its temporary review directory.
  Review results, ledgers, previews, and publication state belong in a persistent
  private store. Keep recoverable exact bytes before reporting a preview, and
  distinguish refusing publication from instructing discard. Exercise loss of
  the old temporary working tree and reject cleanup of a pending or changed
  review (`test/review-publish.test.ts`, review artifact retention).
- **App permissions are not a VM token's effective permissions.** A repository
  read succeeded while the COMMENT review endpoint rejected the sandbox
  credential with HTTP 403. A declared App grant does not prove that token's
  review-write access. The publisher supports a separately controlled App,
  checks its installation grant, mints a repository-scoped token after local
  approval, and reports credential sources without printing values
  (`test/review-publish.test.ts`, `auth-info`). Treat installation tokens as
  opaque: an alphanumeric-only check rejected the stateless token format.
  Exercise the actual HTTP authorization scheme as well as JWT signatures;
  GitHub App JWT requests require Bearer authentication.
- **Keep one current policy across docs and prompts.** A rebase can add review
  rules; reviewer patches still need whole-path validation. A manual `caeliq-reviewer` review posts only after the maintainer approves the preview digest `show` printed for that payload and head (`scripts/review-publish.py`). Without `--token-env`, `post`, `threads`, and `complete-resolutions.py` mint one GitHub App installation token from `REVIEW_APP_ID` and the app private key and send it as `GH_TOKEN` on every `gh` call in that run, including thread listing and the reads before publication. The approval is read again before the send. The Cloud Agent login, an ambient user token, and the app client secret are not that credential. `--token-env NAME` instead uses the personal access token (`ghp_` or `github_pat_`) in that environment variable for every `gh` call, and that token wins over ambient `GH_TOKEN` and `GITHUB_TOKEN`; the token is not a command-line argument (`test/review-publish.test.ts`). `post` reads that approval after the publication lock, after each read-only lookup, and again immediately before the send. The pull request, head, identity, preview digest, and approval generation are the ones current when the lock was acquired, so a denial, a replaced payload, or another valid approval is not sent on that operation. A send that does not confirm delivery stays unsettled and is not repeated. A confirmed review id and its comment ids remain delivery evidence when the summary marker is edited or the review is no longer listed, and are not posted again. The review records the repository, pull request, base, head, and linux runtime; `render` turns that structured result into the COMMENT payload, refuses an incomplete or malformed result, and anchors a comment only at a listed diff location. Earlier findings stay classified. `approve` and `post` name the rendered payload, the same file `show` froze. After the reviews lookup, and immediately before the send, `post` fetches the pull request again and then re-reads the pinned local operation. A moved base or head stops the send for a refreshed review and a new approval (`test/review-publish.test.ts`). A push after that fetch is outside the check. A returned review URL has to name the approved pull request. A response that shows GitHub rejected the request can be retried. The public-text scan flags secret values and local paths, including `~/...`, Markdown labels, `file://` autolinks, and a path written directly after a colon, and still allows public URLs and public identifiers such as `CURSOR_API_KEY`. The procedure stays in `docs/pr-review.md`. Changelog fixes
  compare with the release, not an intermediate PR state. A versioned heading
  or package version bump does not establish publication. Verify release status
  and keep entries in the maintainer-designated upcoming release. Concurrent changelog
  insertions can conflict despite independent code; compare the union of entries
  after each dependency merge. Keep AGENTS.md to
  current invariants and source pointers; merge incident rationale here or in
  the owning host lesson instead of growing implementation transcripts.
  Acceptance checklists stay reusable; dated counts and logs stay in run reports.
