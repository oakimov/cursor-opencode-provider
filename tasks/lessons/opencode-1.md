# OpenCode 1.x lessons

[Index](../lessons.md) · [General](opencode.md) · [2.x](opencode-2.md) · [Pricing](pricing.md)

Operator setup: [OpenCode 1.x](../../docs/opencode-1.md).

## Plugin loading and request hooks

- **The config hook is the 1.x model list.** OpenCode publishes whatever
  `config()` writes into `provider.cursor.models`. A fresh `cursor-models.json`
  still has to be rechecked there, or reload keeps the cached list (#301).
  `auth.loader` runs later and cannot replace that list. A failed recheck
  keeps the cached models (`src/plugin.ts`, `test/plugin.test.ts`).

- **The 1.18 v2 API is not OpenCode 2.x.** Similar names hid incompatible hook
  signatures and provider schemas. Keep separate entrypoints and check the
  installed declarations (`src/plugin-v2.ts`).
- **v2-only loading loses classic tools.** The 1.18 API has no tool domain;
  image save and web search require the classic plugin alongside it
  (`src/plugin-v2.ts`, `src/plugin.ts`).
- **The root export is a plugin surface.** Classic loaders call exported
  functions as plugins. Keep auxiliary APIs on subpaths and host imports in
  their owning leaf modules (`test/architecture.test.ts`).
- **Mutate the messages array, not its container.** The experimental hook's
  returned object was ignored; request-only clones must replace entries in the
  original array without rewriting stored history (`test/plugin.test.ts`).
- **SessionRetry reads message text, not the verdict.** A usage-limit refusal
  with `isRetryable: false` and `x-should-retry: false` was still sent six
  times because its message said `resource_exhausted`; bare `429`/`500` digits
  (`$1500`, `500k`) match too. Terminal host messages pass through
  `sanitizeHostTerminalMessage`. 1.x also retries every status >= 500, so a
  final `internal`/`unknown` error is reported below 500; Cursor CLI decides
  from the verdict, never the code (`test/errors.test.ts`).

## File tools and planning

- **Patch selection is a host gate, not a provider model rule.** 1.x substitutes
  `apply_patch` for edit/write on eligible GPT ids. Model switches and restricted
  turns require remapping from permitted tools (`test/apply-patch.test.ts`).
- **CRLF edits need native edit semantics.** Cursor sent LF-only whole-file
  replacements after CRLF reads. Normalize targeted old/new text, including
  copied direct-patch context; leave intentional writes unchanged and reject
  unsafe mixed/unterminated direct updates (`test/apply-patch.test.ts`).
- **Reasoning can return as text after a model switch.** A text-only provenance
  comparison mistook our own answer for a foreign provider. Match both emission
  projections (`src/protocol/turn-provenance.ts`).
- **History after a compaction is not in order.** OpenCode 1.19.6
  `filterCompacted` sends its compaction request, the summary, then the tail it
  kept, so the latest answer is one from before the summary. Our own tail looked
  foreign and every automatic compaction rebuilt the conversation; the test had
  the tail before the summary. Keep the step an in-place summary covered and
  match the tail to it. An import never saw the tail, so one after an imported
  summary still rebuilds (`test/native-compaction.test.ts`).
- **A prompt cannot show who wrote an answer.** Counting repeated requests took
  another model's turn for the kept tail when it repeated Cursor's request and
  words. `chat.params` follows `experimental.chat.messages.transform`, whose
  messages name their provider: take the writer from there
  (`CURSOR_LATEST_ANSWER_OPTION`). 2.x needs no such fact after a summary: it
  sends the turns it keeps as text inside `<conversation-checkpoint>`, so every
  later assistant message is newer (2.5.1 `recent-text.ts`).
- **The kept tail hides who wrote the summary.** With another summary model, the
  tail can still end on Cursor's own answer, so the prompt looks like Cursor's
  and the old checkpoint resumed. The summary then freed nothing and OpenCode
  compacted again on the next turns. Take the writer from the host: the finished
  summary's `message.updated` names its provider and `session.compacted` commits
  it, both published before the next prompt (1.19.6 `compaction.ts`,
  `recordCompaction`).
- **A hosted row is not portable after a model switch.** The AI SDK's OpenAI
  Chat converters drop a hosted result and keep its call, and the Responses one
  references the row's id. Other providers get Cursor's edit rows as text, put
  before the step's first host call: left in place, a deferred row's text split
  a Responses call from its output, which a strict backend refused with a 400
  while another accepted it. The same holds on 2.x (`replayCursorRows`). The
  transform hook names no model; read the last user message's
  (`replayClassicCursorRows`, `test/plugin.test.ts`). 1.x compaction already
  serializes history as text. Converting a tool to text bypassed the pruning
  checks in both `message-v2.ts` and `compaction.ts`. Check a completed row with
  `time.compacted` alongside a recent result in the same hook test.
- **A stored reminder is not a request.** 1.19.6 `session/reminders.ts` saves its
  plan or build-switch reminder on the latest user message. On an image-only
  message it was the only pending text, matched nothing, and was sent as the
  user's message after a compaction. The build switch can end with a plan path
  after the closing tag: drop `synthetic` parts that open with the tag
  (`pendingUserMessages`, `test/plugin.test.ts`).
- **Plan entry can exist without `plan_enter`.** The primary-agent continuation
  and native `plan_exit` review still work. Resolve `Session.plan`, not a config
  directory, and never inject primary turns into helpers
  (`test/switch-mode.test.ts`, `src/host-plan-file.ts`).
- **Read envelopes carry notices outside the file.** Lift the trailing host
  reminder out of `<content>` without losing the 50 KB cap's meaning. The native
  `truncated` flag alone did not stop models treating a page as a complete file
  (`test/read-cap-repro.test.ts`, `test/host-notes.test.ts`).
- **Image-save attachments can break continuation.** Classic OpenCode extracts
  third-party tool media into a user message. A save-tool attachment opened a
  new Run and stranded the pending binary write. Return only the commit result;
  correlate detached images from real reads/MCP results separately
  (`test/generate-image.test.ts`, `test/image-input.test.ts`).

## Shell outcomes and billing

- **The shell environment hook follows approval.** bash/zsh can receive the
  wrapper via startup variables; sh/dash ignore those argv paths and need an
  explicit launcher (`test/shell-timeout.test.ts`).
- **Abort is not successful partial output.** Classic SDK conversion and null
  shell exits hid interruptions. Preserve provenance in the request projection;
  rejection cleanup must also handle paths that skip the after hook
  (`test/classic-tool-results.test.ts`).
- **OpenCode 1.x installs npm packages before it loads a plugin.** It waits for
  an `@opencode-ai/plugin` install in the global config directory,
  `OPENCODE_CONFIG_DIR` and `~/.opencode`. With a registry that did not answer,
  a fresh profile timed out with no plugin loaded. Shorter npm retries only
  hid that. Seed each directory with `node_modules` and a lock that names the
  package, and give the profile its own home (`scripts/configure-opencode.sh`).
  A listening server may still be loading the plugin, so verify its
  initialization on both sides of a restart (`scripts/live-shell.py`).
- **The cost override is specific to classic OpenCode.** A zero
  `copilot.totalNanoAiu` hid billing here while 2.x still charged token prices.
  Test both formulas rather than extrapolating (`test/billing.test.ts`).
