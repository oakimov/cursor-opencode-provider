# OpenCode 1.x

Classic OpenCode and the 1.18 Effect/Promise **v2** plugin API. For OpenCode 2.x, see [opencode-2.md](./opencode-2.md). Shared catalog behavior (variants, 1M, Fast, images) lives in the [root README](../README.md#select-a-model).

This guide follows the development checkout. Check [Unreleased](../CHANGELOG.md#unreleased)
for fixes that require a rebuilt local install until the next release.

## From npm

OpenCode installs npm plugins with Bun at startup (cached under `~/.cache/opencode/node_modules/`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["cursor-opencode-provider"],
  "provider": {
    "cursor": {
      "npm": "cursor-opencode-provider",
      "name": "Cursor",
      "models": {}
    }
  }
}
```

Pin a version if you want: `"cursor-opencode-provider@0.10.0"`.

You can also install it yourself first:

```bash
npm install cursor-opencode-provider
# or: bun add cursor-opencode-provider
```

If the `cursor` provider block is omitted, the classic plugin auto-registers it on startup (as **Cursor Integration**) using this package's entry. Model entries come from the local cache. After auth, startup and reload recheck Cursor's model list even when that cache is still fresh. If the recheck fails, the cached list stays in place.

## From a local clone

```bash
git clone https://github.com/oakimov/cursor-opencode-provider.git
cd cursor-opencode-provider
bun install
bun run build
```

Point classic OpenCode config at the built files with absolute `file://` URLs:

```json
{
  "plugin": ["file:///absolute/path/to/cursor-opencode-provider/dist/plugin.js"],
  "provider": {
    "cursor": {
      "npm": "file:///absolute/path/to/cursor-opencode-provider/dist/index.js",
      "name": "Cursor",
      "models": {}
    }
  }
}
```

OpenCode does not install dependencies for a copied-out plugin file. Load the plugin from inside the clone so `protobufjs` resolves. Rebuild (`bun run build`) after every change; the host reads `dist/`, not `src/`.

## 1.18 v2 plugin API

For OpenCode builds that use the Effect/Promise **v2** plugin API (`plugins` field), also load:

```json
{
  "plugins": ["file:///absolute/path/to/cursor-opencode-provider/dist/plugin-v2.js"]
}
```

Point it at a local clone, or at `node_modules/cursor-opencode-provider` where you ran
`npm install cursor-opencode-provider`. A package subpath such as `cursor-opencode-provider/plugin/v2`
does not work here: npm reads it as a local directory, and OpenCode 1.x skips the failed plugin without an error.

That entry registers the provider via `ctx.aisdk.sdk` / `ctx.aisdk.language`. Keep the classic `plugin` entry for auth **and** plugin tools (notably `cursor_image_save` / `custom_websearch`): the 1.18 `/v2/promise` API has no `tool` domain, so a v2-only load silently disables Cursor image generation.

Do **not** load `cursor-opencode-provider/plugin/opencode2` under OpenCode 1.x. That entrypoint is OpenCode 2.x only.

OpenCode 1.18 prefers `package.json` `exports["./server"]` when resolving a package-dir plugin. That subpath is the OpenCode 2.x module, but it dual-exports `server: CursorPlugin`, so classic 1.x hooks still run. Keep using `"plugin": ["cursor-opencode-provider"]` — do not point 1.x config at `/plugin/opencode2` for its `setup()` API.

## Authenticate

```bash
opencode auth login
```

Choose the **cursor** provider, then browser login (PKCE) or a legacy (`crsr_...`) or fine-grained (`grok_...`) API key from the [Cursor API Keys page](https://cursor.com/dashboard/api). A fine-grained key needs the [Sign in to the Cursor CLI and SDK permission](https://docs.grok.com/build/agents-window/security/api-keys#permissions). After login, the plugin fetches available models into `<host-cache>/cursor-models.json`.

## Select a model

```bash
opencode run --model cursor/composer-2.5 "Hello from Cursor via OpenCode"
```

Variant, long-context, Fast, image, and Max Mode behavior is the same on every host — see [Select a model](../README.md#select-a-model) in the root README.

Choose `cursor/grok-4.7-500k` (or `-500k-fast`) for its advertised 500k tier;
the base `cursor/grok-4.7` entry keeps its 256k limit. Selecting a model entry
without a variant retains Cursor's declared default effort for that tier.
Saved 500k variants on the base/Fast entries remain valid after upgrading;
reselect the dedicated 500k entry to use its full host context budget.

The provider saves copies of attached images and generated images through
`cursor_image_save` with the classic plugin's write permission checks.
Each image can be up to 50 MiB. Pending images and saves in progress share
a 400 MiB budget across the provider process. If a new image won't fit, the
provider refuses it without evicting an unexpired image. Unclaimed save
handles expire after 10 minutes. Once a save starts, the image still counts
against the budget while it waits for permission.

## Progress notes

The classic plugin shows [progress notes](../README.md#progress-notes) as
assistant text before the tool or question, even with thinking hidden.
An unmarked thinking block immediately before ordinary text stays in reasoning.

## Usage and cost

Tool steps report estimates of streamed output and reasoning; the final step
reconciles them with Cursor's Run counters. Input plus output still equals the
accepted checkpoint occupancy. Unexplained isolated jumps can retain the prior
measurement with `checkpoint-held-spike` metadata; see the [confirmation policy](checkpoint-occupancy.md).
Estimates and the one-token display minimum can
exceed measured output, and output at its catalog rate can raise the minimum
settlement cost. See [accounting limits](../README.md#known-limitations) and
the [billing diagnostics](cache-log-runbook.md#3-validate-the-totals-sent-to-opencode).

## Conversation recovery

A saved session can leave memory after 15 idle minutes or sooner when the
provider copy has more than 64 MiB of idle checkpoints and blobs. The next
request reloads the snapshot. If it has expired or disappeared, the request
starts from host history. A Run waiting on a tool keeps its state in memory.

If a full conversation save fails, the provider invalidates the older snapshot
and its quarantine copies without allocating a directory or inode. After a
restart, the next turn builds from host history until a successful save lands.
See [conversation persistence](../README.md#known-limitations).

## Compaction

OpenCode's compaction on a Cursor model is Cursor's own summary
(`summarize_action`, as Cursor CLI's `/summarize`). The provider ignores the
compaction prompt's template and streams Cursor's summary as the reply, so its
sections follow Cursor's layout. In-place compaction keeps the conversation id,
and the next turn continues on the summarized checkpoint. When compaction comes while
Cursor waits on tool results, the provider first ends that turn, as a new user
turn would: the plugin reads the step's tool results from the session's
messages, the provider delivers them, cancels any call without one (saying the
tool may have run) and waits for Cursor to end the turn. If Cursor has
checkpointed those replies, the provider summarizes the conversation in place
once. OpenCode continues with its synthetic "Continue" message on the
summarized checkpoint; the provider sends the messages OpenCode kept after the
summary as history before it. Cursor CLI never compacts a busy conversation from the
client, and OpenCode does not resume the waiting Run after a compaction. If the
drain ends without a checkpoint covering the delivered replies, the provider
imports the transcript. When Cursor does not hold the session's history (another
model answered, no checkpoint, an uncheckpointed request, or a restart with
unanswered tool calls), the provider imports OpenCode's transcript as earlier
turns, then summarizes it. The next turn gives that
conversation the session agent's system rule once, instead of resending the
agent's prompt as a context update. The plugin reads the session's
messages to see whether another model gave the latest answer; if it cannot
read them, the provider imports too. Only completed compaction summaries count.
History-import setup, upload and stream failures share the provider's Run retry
budget. A credential Cursor rejects is renewed once, as in an ordinary turn.
A failed import keeps the prior checkpoint. If that checkpoint lacks tool results
Cursor received in a turn that never ended, the next turn rebuilds from the host
history, also after a Run error or a restart. Stop cancels the import, including
any retry wait, or the summary in progress. A summary Cursor reports as failed, or
that is empty, model marker tokens or under 100 characters, is asked for once
more. If the summary still fails, compaction ends and the last checkpoint stays
available, including any successful history import. After an import whose latest
answer is only tool calls, a failed summary still leaves that import in place for
the next turn or compaction.

Host notes the conversation's checkpoint holds, such as nested `AGENTS.md`
instructions, stay with that checkpoint across turns. When a summary or a history
import replaces it, the next turn sends those notes again (after a restart too),
up to the newest 64K characters. A failed or stopped import does not resend notes
the prior checkpoint already holds. A failed summary repeats nothing.

## Planning and session edit rules

Cursor tools use the route advertised for the current turn. Call a supplied
top-level SwitchMode/CreatePlan function directly; when listed in a dynamic
namespace, discover its schema and invoke it through CallDynamicTool with the
discovered namespace, tool name and arguments. Discovery is not a mode switch.

When the provider owns the native agent handoff, approval ends the plan Run
before starting the build turn. Declining or dismissing the review ends the
current turn and keeps the session in plan; a new user message is required
before any further work, including self-test images or scoring. Typing freeform
feedback into the provider's emulated `question` review keeps the turn open in
plan mode and sends that text back as the CreatePlan reply so the model can revise.
Host-owned `plan_exit` and plan-stage reviews retain their native outcomes.

CreatePlan persists the plan through an advertised host `write` or patch tool,
shows it, then asks whether to implement. If the save fails, no review opens.
When Cursor gives no final text, the provider reports the save failure and any
reason the tool supplied. When a plan-file exception permits
saving, a session-wide edit deny keeps the saved plan without an implementation approval
or a build-agent handoff; allowing only the plan file does not lift that deny.
Host file permission may still prompt for the save.
Change the session rule in the client before approving implementation. The
classic plugin reads native `permission` rules, retries a failed session lookup
once, and blocks CreatePlan and implementing mode switches if the rules remain
unreadable. Ordinary requests and native tool permission checks still work;
lookup failure is not treated as an empty ruleset. A saved plan held by an edit
deny ends its turn before any queued tool can execute. Compaction reads no
rules; a plan approval it delivers for a waiting turn follows that turn's rules.
OpenCode continues a compacted turn under its old agent, so the approved switch
to build applies when that turn ends.
Rule changes reach held tool continuations too; lifting a deny replaces its
earlier reminder without bypassing the normal plan review, including when a
deferred note restores an older deny. Ordinary tool steps without a deny to
supersede send no rule reminder.

## Task attachments

The provider chooses a recipient from the permission-filtered list in
OpenCode's `task` tool. It honors exact custom agent names and falls back
to `general` for unknown Cursor subtypes. If the complete list has no
compatible recipient, the request fails. Primary and hidden agents are
eligible only if OpenCode explicitly lists them as available subagents.

Cursor Task attachments reach the native `task` prompt as exact, quoted file
paths, retaining Cursor's description. The child opens each file through its
own permission-checked tools; attachment bytes are not read into the parent.
Choose an image-capable child model for image inspection.

## File editing

Eligible GPT models receive `apply_patch` instead of `edit` / `write`. The
provider advertises that host tool and converts Cursor-native file execs using
the current permitted catalog, including after a model switch. Targeted edits
preserve existing LF/CRLF conventions. An LF reply for a CRLF file no longer
expands a small native edit to the entire file. In a file with mixed endings,
`edit` and `apply_patch` can convert LF to CRLF before matching. If a correlated
edit needs a bare LF to identify the right text, the provider refuses it.
Use a smaller, unique replacement. Intentional whole-file writes retain
their requested contents. See [shared patch behavior](../README.md#apply_patch--patch-on-gpt-models)
and [1.x incident lessons](../tasks/lessons/opencode-1.md).

Edit rows use Cursor's own result when an edit finishes without a host write,
including errors after the authorized read. A row still waiting for its exec
may close as deferred when another tool ends the step; a terminal Run closes it
as unfinished, and a refused exec as failed with the refusal reason, including
when other calls are pending or Cursor later reports a different completion.
A binary write staged for the image save tool hands its row to that tool.
Failure labels use the permitted catalog without reading target files.
See [shared early-row behavior](../README.md#known-limitations).

OpenCode 1.x leaves a step's tool calls to the AI SDK, which runs them
concurrently. In a step that changes a file, calls the model wrote after the
change reach OpenCode in a later step, once the change finished. Denying the
change's permission stops the turn, so the held calls never run, and the next
message tells Cursor so. With `experimental.continue_loop_on_deny`, OpenCode 1.x
reports the denial as an ordinary failed result, and the held calls then run.

## Shell failures and interruption

Wrapped commands expose their real exit status to the host. A hard timeout
exits 124; a background handoff exits 0. The request projection adds failed
command status from `metadata.exit` for history rebuilds and removes that
notice from live stdout while preserving command bytes.

Terminal-record headers and footers stay out of command stdout, including
when completion races a timeout or background handoff. A handoff result holds
only the foreground window's output; later output stays in the terminal file.

OpenCode 1.x has no background jobs: soft-background and spawn stay on the
classic supervisor / wrapper fallback. When a Cursor-managed background or
soft-background shell finishes (or its supervisor dies), the provider posts one
`<background-result kind="shell" …>` host note for that shell id: it continues a
held Run, or starts a turn through `session.promptAsync` with a synthetic part
when the session is idle. An AwaitShell that already returned the final state,
or a read of the terminal record that includes its footer, suppresses the
notice; Stop drops queued completions. The notice of a shell that a signal ended
during, or within 10 seconds after, the session's own `kill`, `pkill`, `killall` or `fuser`
command starts no turn and waits for your next message. Unmanaged wrappers (native Windows, or
when runtime storage was never advertised) still have no completion notice.
An idle session can also receive these completions after the server restarts.

Shell output keeps path-like text, whitespace and successful timeout-shaped
text unchanged. Internal wrapper markers are removed without trimming command
output, and failed shell streams retain partial output alongside their error.
A host shell failure reaches Cursor once as stderr in streamed and unary
results; distinct command output remains on stdout.

The classic plugin releases unstarted shell reservations from persisted tool
error events as well as the after hook, because rejection can stop the host
before a continuation. OpenCode 1's shell [returns a null exit after abort or
timeout](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/tool/shell.ts#L542-L589);
the provider preserves that outcome before parsing wrapper output.

For model requests, interrupted partial output stays an error with its progress
text. The host otherwise [converts interrupted error state to successful
output](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/session/message-v2.ts#L325-L346).
The plugin adjusts only the request's projection of Cursor-owned results;
stored messages are preserved.

After a switch to another provider, the same projection renders Cursor's edit
status rows as labeled text with their outcome. The AI SDK's OpenAI converters
otherwise send those rows as calls without a result. For completed rows that
OpenCode has pruned, the new provider sees `[Old tool result content cleared]`.

## Interrupted model requests

Name-resolution and routing outages wait inside the provider under the
shared retry limits below. Stop cancels that wait,
including while a turn is opening or recovering.

OpenCode retries a transient failure after only text or reasoning when the
turn has no new checkpoint. An unfinished tool display row also permits retry
if no exec or started tool lifecycle arrived; it closes without execution.
Stateful activity stays a replay barrier; Cursor summarizing an oversized
history inside the turn is not one. Like Cursor CLI, an active Run with no
pending host work fails after 30 s without an inbound frame; heartbeats and
partial inputs renew that deadline, while client heartbeats do not. The 120 s
transport read-idle watchdog remains a backstop. A drop immediately after
completed tool results can rebuild from complete host history
before new output; missing results or unrepresented activity remain final.
Polls of a background shell's terminal record, which the provider
answers itself, need no result in history, and polls of an AwaitShell that is
still open or timed out do not block the rebuild. A poll that showed the
shell's end, a wait that ended any other way, a wait that started after the
last tool result, or a record the model read itself does, until the next tool
result. Nor is a result needed for the provider's bare-status
refusal of Cursor's request to move a running shell or subagent to the
background, or an AwaitShell Cursor ran that slept its whole length or timed
out with the shell still running.
A host note Cursor took into that Run does not block the rebuild while its
text is still in host history.
The rebuilt history goes in as earlier user turns, so Cursor summarizes what
does not fit and keeps the request. A model with a measured silent cutoff
([effective context](effective-context.md)) reports a rebuild over 80% of that
limit as a context overflow (413) so the host can compact. Recovery retains the latest eligible checkpoint across token renewal, including
a rejected credential on an untouched resumed attempt. Checkpoints received
while a completed tool result drains remain eligible only after Cursor acknowledges
the matching tool completion. A late pre-result checkpoint cannot authorize replay.
Question, mode-switch and plan replies use the same acknowledgement guard;
display-only todo mirrors do not wait for a second completion. Saves of
Cursor's input-image copies, which name no call and are never completed, do
not wait either; Cursor gets their reply at once, and a Run it finishes while a
save waits for approval is kept until the save is answered. The provider skips
passive copies into the cache assets folder in the plan agent or under a session-wide
edit deny. The model still receives the image. Explicit workspace saves use the
host's native path permissions. A generated image's save waits for its
GenerateImage completion. A resumed Run counts the images
the interrupted Run sent. Terminal drains
recognize matching completions too. Follow-ups retain
checkpoints received while opening the new Run. Two resumed attempts that stream without saving a
checkpoint end the turn.
History recovery keeps completed results from earlier resumed Runs too.
Timing and model usage updates do not count as tool results. If a retry stops,
check which tools finished before continuing. The error includes the HTTP/2
reset code when the runtime supplies one.
Completed inline catalog lookups do not block it; unfinished, spilled, malformed,
and unknown server-side work still do. For recovery metadata without prompts or
tool payloads, set `CURSOR_PROVIDER_RECOVERY_DEBUG=1` before starting the host.
By default, full and recovery-only logs follow the same [recycling policy](cache-log-runbook.md#log-recycling-design):
on the first write and hourly thereafter, a file above 50 MiB is compacted in
place to roughly its newest 25 MiB of complete lines.
Set `CURSOR_PROVIDER_DEBUG_LOG_MODE=rotate` before startup for configurable
[numbered archives](cache-log-runbook.md#numbered-rotation).

The provider shares Cursor CLI's limits of 10 transport retries and 3 server
retries across this turn, including OpenCode's retries. OpenCode can stop earlier.
Set `CURSOR_ENDLESS_RETRIES=1` or `true` before starting the host
to bypass count limits while retaining replay guards, Stop, final errors, the
two-resume cutoff and the 180 s consecutive semantic-stall retry window. A step
the host receives ends that window; the next stall starts a new one.

## Troubleshooting

| Problem | What to try |
|---------|-------------|
| No Cursor models in the picker | Confirm Cursor auth (`opencode auth login` → **cursor**). Restart OpenCode — if auth is present and the cache is empty, models are fetched on startup. Confirm `provider.cursor.npm` is the package name (or a built `file://…/dist/index.js`). |
| Empty or stale model list | Delete `<host-cache>/cursor-models.json` (default `~/.cache/opencode/`) and restart. Existing Cursor auth is enough to refill the cache. |
| Image save / web search missing | You loaded v2 without the classic `plugin` entry. Keep both. |
| `401` / "sign in to Cursor again" | A browser login renews itself through Cursor's `/oauth/token` and is saved back to `auth.json`; an API-key login re-exchanges its stored key. Run `opencode auth login` → **cursor** again when the error says the session was ended, the key was rejected, or the login was saved without its key (API-key logins made before the key was kept in `metadata.apiKey`). |
| Content refusal that looks like auth | When the model's provider refuses the request for its content, Cursor can return the same Connect code and login action as a rejected session. The provider reports that as a refused request (final, no token renewal), not as a failed login. Do not re-authenticate for that message. |
