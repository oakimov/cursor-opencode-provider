# OpenCode 2.x lessons

[Index](../lessons.md) · [General](opencode.md) · [1.x](opencode-1.md) · [Pricing](pricing.md)

Operator setup: [OpenCode 2.x](../../docs/opencode-2.md).

## Plugin and daemon lifecycle

- **Exercise both sides of the worker RPC.** A cold Location answered before
  registration, and the native server rejected an unfinished shell poll with
  an explicit `undefined` exit code. The in-process API accepted both. Keep
  optional JSON fields absent until populated and check permission order on
  a real session (`test/worker-host.test.ts`, worker acceptance checklist).
  Preserve `rpc.unavailable` in the debug trace. The generic code filter
  collapsed it to `internal` and made a successful cold start look like a
  series of host failures (`test/worker-debug.test.ts`). Check the bridge
  error payload separately. Cursor CLI serializes numeric Connect codes in
  `Frame.error` even though the HTTP trailer uses names. Compare request IDs
  across controller cancellations before attributing repeated setup to
  duplicate delivery (`test/worker-messages.test.ts`, `test/worker-bridge.test.ts`).
  Worker processes and status writes missed the shared Windows protections.
  Exercise the built output in `test/architecture.test.ts` and change the
  login during a sharing retry in `test/auth-store.test.ts`.
  Check ancillary controls even when a chat completed. A successful shell
  command can coexist with rejected skill and hook writes and failed
  `ListArtifacts` requests. Exercise the local root and per-path failures
  separately from uploads (`test/worker-host.test.ts`, `test/worker-dispatch.test.ts`).

- **Background discovery is outside activation readiness.** The first
  authenticated standalone request could select its model before the cold
  catalog existed (#91). OpenCode 2.1.4 session entry points await plugin
  activation, so hold setup through cold discovery and publication with a
  deadline; a usable cache needs no network wait. Throwing from setup disables
  the revision and prevents reconnect/retry, so report discovery failures while
  retaining registrations. Subscribe before discovery, discard superseded
  attempts, and keep uncommitted publication candidates out of later transform
  replays. The readiness change also made optional connection metadata fatal:
  preserve catalog publication when that lookup fails, while keeping required
  Run authentication independent (`test/plugin-opencode2.test.ts`, cold model readiness).
- **Follow optional usage reads through the cache.** A malformed website URL
  put a successful usage RPC into failure backoff, and a refused summary
  left its body open after the deadline cleared. Exercise the next refresh
  and check stream cancellation (`test/opencode2-usage.test.ts`,
  `test/usage-limits.test.ts`). Base64url subject names also collided on
  case-insensitive volumes, and raw UTF-8 replaced lone surrogates. Preserve
  the exact subject when deriving the filename, check distinct accounts after
  restart and leave ambiguous old records unread (`test/usage-cache.test.ts`).
- **OpenCode 2.6+ Desktop skips legacy `.cjs` GUI bundles.** Export
  `./gui-experimental` as `dist/gui-experimental/plugin.toml` (Psychoscript
  contract `1.22`, `capabilities = ["server-rpc"]`, `entry = "init.js"`),
  unwrap `module.exports` directly to `plugin.defineWindow(...)` for
  `verify_module_half`, keep `plugin.toml` inside the plugin root's real path,
  and avoid top-level `Intl.NumberFormat` in shared formatters so Psychoscript
  VMs use `I18n.Number` (`test/gui-usage.test.ts`, `test/architecture.test.ts`).
- **A Desktop window outlives its server, and its defaults are not ours.** The
  active server follows the tab, so key plugin state to `Servers.Current()` and
  drop replies from the previous one. `Server.RpcAsync` without `directory`
  reaches the server's own Location, where a project-only plugin has no RPC, and
  waits ten minutes without `timeout`. Its compact notation drops the fraction
  (`2m` for 1.5M). A fake host built on `Intl` hid that: copy the host's
  behaviour from its source (`test/gui-usage.test.ts`). It has no environment
  access either, so a setting both clients share belongs on the server
  (`src/usage-ui.ts`). Moving one there: the old client setting counts until
  the server reports it saved; clearing it when the call is sent loses it when
  the save fails. The client file may be unwritable too, so hand it over only
  while the server has no saved choice (`ifUnset`), or the next start undoes a
  later one (`test/tui-usage.test.ts`).
- **TUI commands need `mode: "global"`.** A keymap layer without a mode belongs
  to `base`, which ends while the prompt completes a slash command or the
  palette is open, so `/cursor-usage` never appeared. A fake keymap that keeps
  every layer reachable hid that; try commands in a real TUI.
- **A client outlives its server's restart.** The event stream is back before
  the server has loaded its plugins, so the first RPC fails with
  `rpc.unavailable`: retry every failed read, not only the first ever. In the
  TUI, `client.rpc(...).events.on` ends with the connection; use `ctx.data.on`,
  also for `server.connected`. Restart a real server under open clients to test
  this (`test/tui-usage.test.ts`, `test/gui-usage.test.ts`).
- **RPC handlers run at the same time, and events overtake answers.** A handler
  that checks a file before replacing it loses the write that lands in between.
  A queue or an exclusive create does not close that: each Location loads its
  own module copy, other processes share the file, and a damaged file has to be
  replaced. Give a write that must yield its own file, which counts only while
  the other holds nothing, and have it look again after writing, or it returns
  after the other save removed it (`test/usage-ui.test.ts`). Three fixes in a
  row each left one order open: walk through every interleaving of the file
  steps in a small model before choosing the next one. A client drops
  the state of a read or switch that a `changed` event overtook, but still
  takes the answer as proof that the server saved it (`test/tui-usage.test.ts`).
  Another read can follow a new account before its credential event arrives.
  A late login lookup then restored the old watch, and even a checked result
  could become stale while reading the display switch. Check both orders,
  including renewal, hide and disposal (`test/opencode2-usage.test.ts`).
- **Published types outrank early API docs.** Hook arity, domains and the
  `aisdk:` discriminator differed. Check actual usages through the compiled
  host contract (`test/opencode2-conformance.types.ts`).
- **A plugin spec is not a module specifier.** Docs told users to configure
  `cursor-opencode-provider/plugin/opencode2`, which npm reads as a local
  directory, so no install loaded (#282). Local wrappers never exercise the
  npm path: test the documented entry against the published package.
  `test/plugin-install-spec.test.ts` guards the entries and `./server`.
- **Test a pre-populated SDK.** The generic loader ran first and bypassed our
  per-request credential resolver; empty-SDK fixtures missed it
  (`test/plugin-opencode2.test.ts`). The host also reuses cached language
  models without replaying the language hook. A compaction cache keyed by model
  ID let the last resolved variant take a later request. Resolve the selected
  variant from the effective catalog for each compaction. Carry fixed failure
  reasons across the hook boundary so a held-Run rejection and a failed summary
  can be distinguished in OpenCode's saved session error
  (`test/native-compaction.test.ts`).
- **Disposers own registrations, not globals.** Setup runs per location and on
  reload. Disposing an older setup erased a live agent switch and plan directory
  (`setHostAgentModeSwitch`, `setNativePlansDir`). Every setup also observes
  pending shell asks: disposing one must not release another's wrapper (#118).
  Share observer ownership and bounded refusal evidence across complete module
  graphs; a rejection during the reload gap must reach the replacement's result
  projection. Register ownership before starting iteration, since a synchronous
  iterator failure can close the stream before subscription returns
  (`test/plugin-opencode2.test.ts`, pending shell asks across Locations).
- **Process cwd is not session cwd.** A daemon's spawn directory and separately
  loaded modules lost workspace state. Carry the session directory and exact
  session id in request headers; affinity ids can identify a parent instead
  (`test/plugin-opencode2.test.ts`, `test/prompt-history.test.ts`).
- **Share whole relations across module copies.** Running tools were
  process-wide but parent links, activity and prompts were per copy, so a
  child's tool never renewed the parent's Run when the plugin and provider were
  different copies (`session-activity.v1`, `test/activity.test.ts`).
  Conversation bindings are shared but checkpoints are per copy, so a session
  moved to another Location, or back, skipped restore and resumed nothing or
  an older checkpoint. A copy behind the latest snapshot generation restores
  it; when it cannot (failed latest save, missing snapshot, writes that never
  settle) it drops its own checkpoint and seeds host history. A per-copy
  checkpoint outlives an evicted shared record, so "never held a generation"
  does not mean "holds no older checkpoint"; whether another copy holds the
  latest generation (wrote, restored or adopted it) decides. It also outlives
  an evicted binding: an unbound session's default conversation id comes back,
  so a copy restoring it from disk, or finding no snapshot, drops its
  checkpoint unless it holds the latest generation. The unbound path once
  skipped the bound path's write wait, failed-save check and full state reset
  (#135); key those on "this copy is behind", not on "bound", and keep a failed
  save's record past the cap so the eviction cannot erase it. An I/O exception
  during restore must drop an unchanged older checkpoint before the caller
  continues from host history, while retaining checkpoints received during the
  read or still owned by this copy. Tests need a copy
  that served the session before, and one whose record or binding was evicted
  since, not only one that never did (`hydrateConversationState`,
  `test/host-history-rewrite.test.ts`). The replacement reset
  (`onCopyStateReplaced`) must cover every per-copy store the new state
  supersedes: a hand-off left a closed Run's host-note injections behind, and
  the session's next turn on that copy sent them again after the compaction
  import had carried them (#269). A failed import can also reload the same
  generation after binding eviction. Release closed injections before restoring
  that save's deferred notes, even after shutdown. When the snapshot cannot
  be written or read, only the latest generation's notes can fill gaps in host
  history. Test the next turn on each copy and distinguish a shell completion
  from an instruction a summary must reassert (`test/native-compaction.test.ts`).
- **`isRetryable: false` does not stop a retry.** 2.x classifies an
  `APICallError` by status and retries 408/409/429/5xx; only `x-should-retry:
  false` overrides it. An unrecognized failure without a status also retries:
  project pre-stream failures from both public generation methods and mark
  spent or side-effecting provider retries terminal, alongside final server
  verdicts. An output-only failure needs `x-should-retry: true` and no status:
  2.x then continues after the shown output (`hostFacingError`,
  `test/errors.test.ts`, `test/run-error-host.test.ts`). Since 2.6.0 the host
  reads status, headers and body only from a rejected `doStream` or an `error`
  stream part; a stream that rejects loses all three and retries as
  `provider.unknown`, so a final usage limit sent Run after Run. It also shows
  the message from `responseBody` alone, never the error's own (#295). Check
  both the failure before the stream and the one inside it, on the host.
  A failed exec reply bypassed the pump's error part, and a buffered reply
  whose drain failed carried no retry verdict. Fail both through the pump
  with a terminal verdict (`ends a failed missing-file reply`).
  Both hosts also read the raw JSON. An escape and the next word can
  form a retry or rate-limit phrase absent from the decoded text
  (`keeps JSON escapes` in `test/errors.test.ts`). Ordinary policy and
  usage errors passed even with these defects. The `ESCAPED_*` and `REPLY_*`
  cases in `scripts/live-error.py` exercise both hosts directly.
- **A final 429 reads as the user's limit.** 2.x classifies it as
  `provider.rate-limit`, and clients title it "Usage limit reached". Cursor
  sends its provider errors and High Load with `resource_exhausted`, like usage
  and rate limits, so a Connect code alone mislabels them (#246). Keep 429 only
  when `ErrorDetails.error` names a limit (Cursor CLI's upgrade and payment
  actions, or a named rate limit) or names no reason; any other named reason is
  a final server error. Every wrapper that copies `code` copies `cursorError`.
- **A new plugin header does not prove a new SDK.** Pin the intended binary,
  isolate config, use the 2.1.4 `plugins` configuration key and a local wrapper
  directory with an index entry, check the `package` that `provider.list`
  publishes, and restart after rebuilding ([local setup](../../docs/opencode-2.md#from-a-local-clone)).
  A local build published the npm package unless an entry was exported before
  daemon start, so any path that skipped our `sdk` hook ran the published
  bundle against the local plugin (#185). Publish a verified local build's own
  `dist/index.js` and keep registry installs on the package name. Find the
  manifest from the loaded catalog. Starting from a symlinked SDK entry can
  verify a different build's manifest. Check conditional exports in their
  declared order so an earlier default cannot be mistaken for a later import
  (`resolveAiSdkPackageSpec`, `test/opencode2-aisdk-package.test.ts`).
- **Scope Cursor request options to Cursor.** Unscoped `session.context`,
  `compaction`, `generate` and `title` hooks run for every provider so
  `preserveNativeToolResults` can replay Cursor edit history for other models.
  Cursor's private request options are accepted by Cursor's language model but
  rejected as unknown parameters by strict protocols such as Google AI plan.
  Keep the activity refresh in `context` and `preserveNativeToolResults` in all
  four hooks, then return before setting Cursor options for non-Cursor
  providers. OpenCode also forwards tool-part `providerMetadata` as AI SDK
  `providerOptions`. Only stamp result status for Cursor. Compare the entire
  tool result on a provider switch, since a partial match missed the extra
  metadata (`test/plugin-opencode2.test.ts`).
- **Keep `session.generate` read-only.** OpenCode 2's `warming` pings and `/btw`
  send the session's full history and tools through `session.generate` without
  appending to history or running a tool loop (#290). Recording their answer as
  the session's latest step caused `foreign-history` resets on the next request
  and left input-image writes pending (`unfinished-prior-run`). Mark `generate`
  requests with `CURSOR_SESSION_GENERATE_OPTION`, warm-resume from a read-only
  snapshot of the sticky checkpoint, blobs, held-image hashes and frozen
  `RequestContext` (`peekOrMaterializeRequestContext`, `readOnlyConversation`),
  refuse tool execution (`allowTools = false`), report Cursor's TurnEnded cache
  counters directly on generate finishes so OpenCode's warming miss check
  (`cache.read < cache.write`) fires across all pricing tiers, and fall back to
  an isolated ephemeral Run (retaining completed tool results in seeded history)
  when no matching checkpoint is usable or a held Run is open
  (`test/session-generate.test.ts`, `test/plugin-opencode2.test.ts`).
- **A new caller of the text-only Run needs its own answer contract.** The
  narration and refusal drops were written for titles, which use one line. A
  `/btw` caller shows the whole answer, so they lost text there. Cursor's
  input-image copy is no tool call of the model's, so it drops nothing on any
  text-only Run. A warm `generate` must also send every user message the
  checkpoint lacks, like an ordinary turn, but omit answered steer copies without
  changing their receipts. A resumed Run stays on the frozen instructions: base
  that on having a checkpoint, not on the first attempt being warm. A resume
  replaces the pump and loses any text buffered for title filtering. Send side
  text as it arrives. Video answers lost that text too. Their tool restriction
  and receipt belong to the user action, even when a resume sends no clip.
  A note or steer can follow the clip in the returned checkpoint. Cross only
  that action's own follow-ups once each, including after reconnect. Check the
  turn kind and any turn-level user ID against the referenced message first.
  An injection ID alone cannot establish that the message is ours. Match its
  exact text and allow only the same metadata as an appended echo.
  Switching away from a video checkpoint also lost completed tool results
  when the history builder omitted them. Exercise both transitions in
  `test/session-generate.test.ts`. Preview live instructions without admitting them, keep
  the last request literal, and split it from history before text extraction.
  Otherwise a file-only request can cost the preceding tool result
  (`test/session-generate.test.ts`, `test/native-compaction.test.ts`, `test/input-image-write.test.ts`).

## Catalog and permissions

- **A composer label also uses `mention`.** Rejecting every labeled file
  skipped explicit file and data attachments. Checking for a leading
  `@` alone still skipped Desktop pastes. Exercise the same label on
  inline bytes and a path reference and check which paths receive permission requests
  (`test/native-media.test.ts`).
- **A loaded catalog is not a fresh one.** The `modelsLoaded` latch let
  long-lived Locations serve the same models past the cache's 24-hour TTL
  (#194). A disk cache still inside that TTL is only a seed: activation must
  recheck AvailableModels or reload keeps yesterday's models and effort
  levels (#301). Recheck the published snapshot's original `fetchedAt` on
  activity and publish through `provider.reload()`. Don't reread the shared
  cache to timestamp the result: another credential may have written to it
  since. A failed activation recheck keeps the seed and retries after
  backoff; do not treat that seed as a successful load.
  The turn context hook also checks expiry when the event stream is unavailable.
  Reject empty discovery before replacing the disk cache. Retain the last good
  catalog and back off failures, including readiness timeouts outside the
  discovery loop. A discarded transform also left a model eligible to take
  ownership of attachments. Publish its wire IDs with the accepted inventory
  and recheck queued sources before delivery (`test/plugin-opencode2.test.ts`,
  `test/native-media.test.ts`). Credential switches clear the backoff
  (`discoverModelCache`, `test/models.test.ts`, and the stale catalog recheck tests).
- **Name aliases from the catalog's own tier.** The smallest explicit context
  can differ from the declared base. Count omitted context with that base
  when checking ambiguity. Conflicting effort fields have no alias, regardless
  of parameter order. Check the exact id and original tuple together
  (`test/model-selection-review.test.ts`).
  Resolve native session aliases before the host looks up the variant. Consult
  the effective catalog so configured exact IDs still win. ACP's effort
  selector validates earlier and uses the display IDs
  (`test/plugin-opencode2.test.ts`).
- **Direct tools require both placement and shape.** Missing `codemode: false`
  hid plugin tools; missing output schemas crashed the host. Todos are an
  opt-in in-memory fallback, not native builtins (`test/todo-tools.test.ts`).
- **Let the host place MCP tools.** Changing server `codemode` changed remote
  discovery (#28). Moving the override to tool options still changed the
  catalog for every provider sharing that location (#284). A later session
  hook cannot put a removed direct tool back in the Code Mode snapshot. Guide
  Cursor through the advertised `execute` instead. Cover discovery replays in
  `test/plugin-opencode2.test.ts` and both routes in `test/opencode2-mcp-direct.test.ts`.
- **Test guidance with names the config loader returns.** 2.x keeps servers
  under `mcp.servers`, but the loader took the keys of `mcp`, so the only known
  server was `servers`. Direct tools lost their namespace and routing text while
  tests passed because they supplied the names themselves. Start from a config
  file in the host's form (`test/context.test.ts`). The next run on a real host
  found the same loss for servers in `OPENCODE_CONFIG_DIR`, where the 2.x guide
  tells users to put them; `scripts/live-mcp.py` configures its servers there.
- **Catalog filtering is not per-call authorization.** The public ToolContext
  has no `ask`, but the plugin context exposes `permission.assert`. Image save
  once relied on catalog `edit` gating, which leaves path-specific plan denies
  unenforced when the plan-directory exception keeps the tool visible. Assert
  the actual resource with the executing session, agent and source before any
  write; preserve native rejection identity so plain declines end the host step.
  Apply the same rule to optional todos. Keep native web search on its existing
  executor (`test/plugin-opencode2.test.ts`, `test/todo-tools.test.ts`).
- **`execute` is JavaScript, not an OS shell.** Native commands go to
  shell/bash; Task maps to `subagent` only when advertised
  (`test/tools.test.ts`).
- **2.x calls its patch tool `patch`.** Its parser strips CRLF carriage returns;
  native conversions and direct dynamic calls must refuse lossy content before
  mutation (`test/apply-patch.test.ts`).
- **Read truncation has several forms.** The host removes bytes after 50 KB,
  stops after 2,000 lines and shortens individual lines after 2,000 characters.
  Strip the `Read file`/line-number envelope but retain every actual truncation
  notice; an explicitly bounded page alone is not incomplete
  (`test/read-cap-repro.test.ts`).
- **Host prompt changes do not justify reminting.** Agent switches keep the
  sticky conversation; the changed instruction rides after the frozen baseline
  (`test/context-epoch.test.ts`).

## Native results and shell ownership

- **Capture status before AI SDK lowering.** Native errors became plain text;
  preserve typed failure/refusal metadata, including empty errors and restart
  history, without treating error-shaped success text as failure
  (`test/opencode2-tool-results.test.ts`).
- **Shell create runs before permission scanning.** Rewriting the command hid
  what the host approved. Preserve command and basename via an executable
  adapter; retain native `background` ownership and its completion notice
  (`test/shell-timeout.test.ts`).
- **Match the host's argv grammar, not one release's shape.** OpenCode 2.2.7
  started zsh as `zsh +o nomatch -c <command>`; the adapter matched only
  `-c <command>`, so every zsh background shell ran in the foreground (#190).
  Match the trailing `-c <command>` after `-o`/`+o NAME` pairs and give the
  payload those options. The payload shell rode in `CURSOR_SHELL_EXECUTABLE`,
  which every payload inherited; pass it and the options as wrapper arguments
  (`payloadShellLines`, `shell create adapter argv` in `test/shell-timeout.test.ts`).
- **Native job identity and completion come from OpenCode.** Distinct shell
  handles can share a numeric prefix, and a disappearing PID does not establish
  exit status. Preserve the full handle across the session snapshot and project
  the final status from host lifecycle events. Stop jobs through the native job
  inventory. Test restart in managed server mode with a process-daemon handoff,
  and verify that the same job produces a completion in the session. An
  isolated run can still list and cancel jobs when the process daemon falls
  back to local spawning. Keep its Unix socket inside a short private path
  and require a daemon handoff ticket (`scripts/live-shell.py`).
  Bind Stop to the first payload PID and keep later calls from reusing its
  completion marker. Missing process arguments alone do not prove exit.
  In a process-group fixture, release the payload after the group signal and
  publish its proof by rename. Redirection opens the file before writing it.
- **The host enforces the end of a hard deadline.** The wrapper only exits 124.
  OpenCode 2.4.5's process daemon then signals the failed leader's group with
  TERM and, 3 s later, KILL. Run outside that daemon, the payload survives.
  Prove this with a payload that ignores TERM, on the native host, and keep
  the payload in the host's group (`scripts/live-shell.py`).
- **Notices are untrusted text; host fields are structured.** A fallback read
  the output path from the notice, so a command that printed
  `Output is streaming to: <path>` could pick a file the provider reads without
  a host prompt. Take handle, PID and path only from the structured result;
  use the text only to recognize a notice (`test/shell-timeout.test.ts`), and
  only in a host message. A tool result yields a note only as the read tool's
  `Instructions from:` block (`test/host-notes.test.ts`).
- **Report a completion only where it is kept.** The filter marks a notice
  reported and drops the host's later copies, so a Run that failed to open, or a
  stopped replay, lost it. Store the notice in the same step, persist the
  updated shell watch with settled-replay / quiet-wake snapshot writes so a
  restart does not restore an older `watching` phase, and forget the notice once
  the request is written (`persistSettledToolReplay`, `test/host-notes.test.ts`,
  `test/host-notes-run.test.ts`). When a continuation write fails, let its
  replacement record a completion only after uploading the seed that contains
  it. Otherwise a later host copy reports the same completion again.
  Keep a compacted step's notices even when all its results were settled
  locally. An in-place compaction of an idle wake also needs to save its trailing
  notices for the next turn before OpenCode drops that history. When the replacement import already
  checkpointed the exact host notice, retire its watch before compaction
  releases pending notices (`test/native-compaction.test.ts`).
- **Filtering a notice does not cancel its turn.** OpenCode starts a turn for
  each completion. With the notice filtered out, the request held only `.` and
  the model replied again. End the host step without a Run when every notice in
  it is settled, including a late notice saved by a settled tool replay. Open
  one again when the host retries a turn whose Run
  failed (`endQuietShellWake`, `test/host-notes-run.test.ts`).
- **A dead server reports no exit.** A job that died with it stayed `running`.
  Derive the end from the PID only for a restored view whose PID was alive here
  at registration, check for PID reuse, and never store it as the host's final
  state: a later host notice still wins (`jobLost`, `test/shell-native.test.ts`).
- **The host shows raw wrapper output.** Private markers on native stdout reached
  the notice and the record. Signal through a file beside the wrapper and the
  exit code (`nativeDeadlineExpired`, `test/shell-timeout.test.ts`).
- **Stopping the deadline sleeper is not the same as signalling it.** dash can
  return from `kill` while `sleep` is still running, and the launcher then waits
  for the hard deadline after the command has already finished. Confirm the
  sleeper exited, kill it if it did not, and keep the process tree when that
  wait fails (`test/shell-timeout.test.ts`). Use the same portable `ps`
  columns as the live-shell failure evidence.
- **Take host wording from the latest release.** Code and fixtures matched text
  the host no longer prints, so tests passed while its `Exit code: N` line
  reached Cursor as stdout. Replace the old form in both
  (`test/opencode2-tool-results.test.ts`).
- **Bound views by finished shells.** Evicting the oldest view hid a running
  job's record from its own session. A view that keeps only part of a log must
  say so on every page (`test/shell-native.test.ts`, `test/runtime-files.test.ts`).
- **Scan notices linearly.** Adjacent whitespace and value matches backtracked
  on shell output, and the `<background-result>` regex that replaced another
  one rescanned the rest from every `>`. Use literal prefixes, line boundaries
  and one search per end, and time a 1 MB unclosed input
  (`test/shell-timeout.test.ts`, `test/host-notes.test.ts`).
- **The launcher's process group belongs to the host.** OpenCode 2.3.0's daemon
  kept an exited command's group reserved and SIGKILLed it 25 commands later,
  taking a supervisor that still shared it (#191; 2.3.1 reaps at exit and
  signals only a failed command's group). Start the supervisor in its own
  group; bash job control covers macOS, which has no `setsid`. Leaving the
  group also dropped Stop and the host timeout, which had reached the
  supervisor only as that group's TERM: the launcher's handoff pipe carries
  them now. Write `detached` explicitly, since bash runs the EXIT trap on TERM
  (`managed terminal and the launcher's process group` in
  `test/terminal-runner.test.ts`).
- **Anonymous creates need narrow attribution.** A global gate stalled every
  shell; use identical-command lanes and the live execution input when another
  hook rewrites it (`test/shell-timeout.test.ts`).
- **No-feedback decline can skip execute.after and stop the turn.** Release
  unstarted reservations from permission/terminal events; keep running jobs.
  Immediate cleanup needs an external observer before the next user message
  ([execution checks](../../docs/execution-self-verify.md)).

## Early steers, Stop and restart

- **The compaction hook sees the summary model.** A global agent can change
  it before the hook runs (#273). Observe the session selection first. Manual
  compaction resolves it as `compaction` with the active agent, even without
  a prior primary request. Test both resolution sequences and the saved model.
  Do not clear the selection on an execution's end event: it is delivered
  asynchronously and can land after the next turn resolved its model.
  On the foreign path, OpenCode replays a hosted edit result inside the
  assistant message. Preserve the pair as history for destinations that reject
  that shape (`native compaction preference` and `hosted edit outcomes` in
  `test/plugin-opencode2.test.ts`). For Cursor itself, stamp the result status
  on that assistant part too: the host lowers its error to plain text
  (`test/opencode2-tool-results.test.ts`).
- **A summary a plugin wrote has no tokens in the host.** OpenCode 2.6.6 stores
  `tokens` on a compaction only when the hook returned them
  (`packages/core/src/session/compaction.ts`, `fromHook`), and Cursor sends no
  counters for its own summaries. The live scripts read that completed row as
  lost usage. It is `unreported`; a row that did not finish is still `missing`
  (`test/model-stats.test.ts`).
- **The message that triggers a compaction is sent by nobody.** The host accepts
  it, compacts, and shows it only in `<recent-context>` of the summary copy the
  next Run leaves out, so Cursor was told to continue the old task. 1.19.6 loses
  one too long for its kept tail the same way, when a switch to a model with a
  lower limit makes it compact first. A live scenario that asked again
  after a wrong answer hid it. Record the request on the summary's checkpoint
  and let the next Run send it (`unsentRequest`, `LostRequest.unsent`,
  `test/native-compaction.test.ts`). The host also keeps a stopped request
  without an answer; sending that one again repeats work the user stopped. Save
  which request the last turn began with, so a restart can tell the two apart,
  and trust it only when a checkpoint exists. A plugin can append a reminder
  absent from that history. Matching across joined parts let a literal opening
  tag in the request consume the reminder and replay the stopped request.
  Compare whole parts, including those from 1.x pending messages
  (`keeps literal tags separate` in `test/native-compaction.test.ts`).
- **The summary's message holds more than the summary.** The next Run left the
  whole `<conversation-checkpoint>` message out because Cursor held the summary.
  The host's kept messages and its lists of running subagents went with it, and
  Cursor resumed with a few hundred tokens of conversation. Agents repeated
  reads and launched subagents that were still running. A test expected the
  omission. Leave out only what Cursor holds, and check the rest of a host message
  before dropping it. 1.x keeps those messages after its summary, where the live
  turn does not reach (`historyKeptBesideSummary`, `test/native-compaction.test.ts`).
- **Summary preparation is not a history rewrite.** OpenCode 2.1.4 prepares
  failed summaries and unused background precomputes through the compaction
  hook; applying a cached summary skips that hook. Observe the durable ended
  event instead. Deleting the old snapshot alone lets a held Run's shutdown
  save resurrect it. The server can stop right after that event: stay
  subscribed and await the receipt before disposal ends, or the next start
  resumes the old conversation. Persist the rebase requirement, serialize it with state
  saves across module graphs, and consume it only when replacing the binding
  (`test/plugin-opencode2.test.ts`, committed foreign compaction outcomes;
  `test/host-history-rewrite.test.ts`, `test/run-error-host.test.ts`).
  Closing the held Run for that rebase dropped the host notes only it carried,
  and a restart lost them too, even without a rewrite: a late tool result
  rebuilds from host history. Save the notes the checkpoint holds in every
  snapshot and deliver them only to a Run without that checkpoint. A warm
  request must leave them recorded: a missing-blob recovery can rebase
  that same request without its checkpoint (`keeps restored request notes` in
  `test/run-error-host.test.ts`). A note no changed checkpoint followed, sent
  with the request or injected, may be missing from it, so it is
  deferred. A compaction moves the notes when it adopts its import, or
  the snapshot drops them; deferring them when the import opened sent them twice
  once it failed, because the old checkpoint still held them (#228). The same
  holds for every note only a checkpoint has: an import's seed holds some until
  the summary replaces it, and the others wait for the next turn. Handing the
  record to each new Run lost it when that turn ended, so a later summary in
  place had nothing to send: the record belongs to the checkpoint, not a Run.
  Keep a repeated note's latest place, and never the provider's own edit-rule
  reminder, or an old state comes back (#238, `checkpointHostNotesBySession`). Decide
  helper isolation before closing held Runs, or a helper takes the rebase.
  Keep consumed receipts as bounded tombstones: another copy can deliver the
  same event late (#131, `foreign compaction follow-ups`).
- **Inbox admission precedes the model boundary.** A Cursor-side AwaitShell
  could postpone a host steer until the background job finished. Inject eligible
  plain text into the actively pumping Run, with backpressure and admission
  rechecks (`src/host-steer.ts`, `test/early-steer.test.ts`).
- **A switch's host note arrives after `switchAgent` returns.** The plan
  agent enqueues its reminder from an event subscriber; continuing at once let
  the first step start without it, so the host's per-request check wrote a
  second copy and both reached history and Cursor. Wait (bounded) for the
  matching plan-mode reminder before continuing; an unrelated background
  notice or an older reminder for the opposite mode cannot acknowledge it
  (`test/plugin-opencode2.test.ts`). Reject a native handoff when its target
  already equals the observed host agent: a same-mode approval must not cancel
  the Run and inject another turn, including plan/spec aliases.
- **Delivery receipts must survive with the checkpoint.** Restart/retry repeated
  answered copies when only conversation state survived. Hydrate receipts even
  before a no-Run dedup outcome (`test/early-steer.test.ts`).
- **Dedup is scoped to the consumed host boundary.** Tool-result promotions and
  queued follow-ups also need that scope; otherwise a later identical request
  disappears (`steerHostTurn`, `test/early-steer.test.ts`). Identify the boundary
  by role, text and tool call ids: hashing the whole message never matched in the
  compaction hook, which lowers a failed tool's output differently from a model
  request, so every compaction after a repeated steer failed (#232).
- **Filter matched messages, not the whole range.** One attachment neighbor
  defeated dedup or lost media. Preserve unmatched message order, every part and
  exact image bytes (`test/early-steer.test.ts`).
- **A fresh turn may contain several pending requests.** Selecting only the last
  one lost Stop/mixed-inbox messages. Use the same live range for delivery and
  seed-history exclusion; keep mixed tool results on their held Run and send
  unmatched text in order (`liveUserTurn`, `test/early-steer.test.ts`).
- **Stop must reach Cursor and preserve provenance.** A cancelled consumer could
  leave a remote Run generating; terminal checkpoints and partial emission
  ownership govern the next turn (`test/host-interrupt.test.ts`).
- **An unanswered promoted steer can outlive its recoverable Run.** A failed
  recovery kept a checkpoint that lacked the host's promoted message. Rebuild
  from host history when that unanswered steer was promoted or checkpointed;
  a clean finish must settle receipts so the following turn still warm-reuses
  (`test/early-steer.test.ts`). A failed tool continuation never reached the
  terminal save, and its newer checkpoint had already cleared the lost-request
  record. Save recoverable steer receipts with that checkpoint before the host
  receives the failure so a restart can still recognize the steer. Compaction
  must import on the same
  `needsHostHistory` predicate as the turn path, and clear unanswered receipts
  when the import is adopted, before its save. A successful import can still
  omit a promoted steer when it trims the transcript, or leave stale answered
  receipts that suppress a late host copy after a failed summary. Verify the
  actual retained seed before adopting. Only keep an answered receipt when its
  exact host boundary was already observed and its copy is in that seed. On
  the first resumed request, omit only the first
  matching checkpoint wrapper, and only after Cursor updates its checkpoint.
  A steer quoting the summary and a summary the checkpoint lacks must still
  reach Cursor (`test/native-compaction.test.ts`). A host history rewrite ends
  the conversation the steers waited in: clear them when the turn consumes it,
  not after its Run opens. A turn that then failed with 413 left receipts whose
  copies no longer existed, and compaction refused to discard them (#232). Any
  other reset keeps receipts, waiting notes and shell watches until its Run
  opens: deleting the old snapshot deleted them too, and a restart after a 413
  lost them (#242, #252, `replaceSavedConversation`). Reload the saved workspace
  base when the context cache evicts it before the reset.
