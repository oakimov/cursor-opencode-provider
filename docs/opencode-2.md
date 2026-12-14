# OpenCode 2.x

Add the package name, `cursor-opencode-provider`, to `plugins`: OpenCode 2.x loads its 2.x entry through the `./server` export. Do **not** also load the classic `plugin` entry or `plugin/v2` under OpenCode 2.x — they target OpenCode 1.x APIs.

For OpenCode 1.x, see [opencode-1.md](./opencode-1.md). Shared catalog behavior (variants, 1M, Fast, images) lives in the [root README](../README.md#select-a-model).

If you previously ran this plugin against **OpenCode next** (`ctx.catalog`) or against a build that **wrote Cursor models into `opencode.json`**, start at [Safe transition](#safe-transition).

This guide follows the development checkout. Check [Unreleased](../CHANGELOG.md#unreleased)
for fixes that require a rebuilt local install until the next release.

## How models register (current)

Discovered Cursor models are published **in memory** through `ctx.provider.transform` → `editor.add({ info, models })` → `ctx.provider.reload()`. The plugin does **not** write a model list into `opencode.json`.

The cache seeds the inventory, and `/connect` refreshes it for the selected
credential. After that seed is published, activation rechecks Cursor's model
list even when the cache is still inside its 24-hour lifetime, and publishes
the live catalog when the check succeeds. After the loaded catalog's 24-hour
expiry, host activity triggers discovery without reloading the Location. A
turn also triggers this check if the event stream is unavailable. Failed,
timed-out, or empty refreshes keep the last good picker. An empty discovery
response also leaves the disk cache intact. Later activity retries with a
delay from one minute to 15 minutes.

On OpenCode 2.1.4, session requests wait for plugin activation before resolving
their model. With no usable cache, setup waits for authenticated discovery and
inventory publication, sharing a 10-second readiness budget. A populated cache
publishes immediately without waiting for credential renewal or the live
recheck. That recheck then updates the picker if Cursor's list changed.
Endpoint warmup runs separately from catalog readiness.

A temporary connection-metadata lookup failure does not hide saved or discovered
models: the inventory publishes without that optional metadata. Each Run still
requires a usable current credential; model visibility does not authorize access.

Missing credentials leave `/connect` available. Authentication, network, empty
catalog, publication and readiness-timeout failures are reported in startup
warnings and provider debug logs; setup stays active so later credential events,
host activity and the startup retry window can recover. The host may still
report `Model unavailable` when discovery actually fails: its public plugin API
has no hook to replace that routing error before a model exists. Results from
superseded credentials, expired attempts or disposed setups cannot publish a
new inventory. See [startup acceptance checks](host-compat-acceptance.md#opencode-2x-model-startup).

You do **not** need a hand-written `providers` entry, and there is no `enabled` flag.

Synced models set `time.released` to `0` (Cursor AvailableModels does not expose release dates). OpenCode 2.x's picker sorts by `released` descending, so filter by provider **Cursor** or search a model id if the global list looks empty.

## Compaction on a Cursor model

The plugin answers OpenCode's session `compaction` hook with Cursor's own
summary (`summarize_action`, as Cursor CLI's `/summarize`), so OpenCode skips
its model request and its summary-template check. In-place compaction keeps the
conversation id, and the next turn resumes Cursor's checkpoint.

- **Mid-turn** (Cursor waits on tool results): the provider first ends that
  turn with the tool results in the hook's messages, cancels any call without
  one (saying the tool may have run) and waits for Cursor to end the turn. If
  Cursor has checkpointed those replies, the provider summarizes the
  conversation in place once. OpenCode does not resume the
  waiting Run after a compaction: its next request opens with the summary as a
  `<conversation-checkpoint>` user message. If Cursor updated its checkpoint
  for the summary, every turn that starts on that checkpoint leaves the summary
  out and continues the task. The recent messages OpenCode kept beside it, and its
  lists of subagents and background work (`experimental.compaction_jobs`), are
  sent as history before the request.
  Otherwise it sends the host's summary. If the drain ends without a checkpoint
  covering the delivered replies, the provider imports the hook's messages.
  It remembers an incomplete checkpoint across restarts, including when the
  assistant had started replying after the tool result. If that turn never
  ended (a Run error, a shutdown, a failed or stopped import), the next turn
  rebuilds from the host history.
- The plugin resolves the selected model and variant from OpenCode's current
  catalog and provider settings. This works as the first request after a
  plugin reload, even when OpenCode has cached the language model.
- After a plugin reload, turns can keep running on the provider copy the host
  cached while the compaction hook comes from the new one. The compaction asks
  the copy that holds the session's Run to save and close it, then imports the
  hook's messages if that Run still waited on tool results. It fails only while
  that Run is mid-step, or when the copy predates this hand-off.
- **History Cursor does not hold** (another model answered, no checkpoint, an
  uncheckpointed request, an unanswered steer, a history rewrite, or a restart
  with unanswered tool calls): the hook's messages are imported into a fresh
  conversation as earlier turns, then summarized.
  An uncheckpointed request is imported once among the user's messages; it is
  not appended again as the latest request when tool media, a host note or
  another message followed it. If trimming older history to fit the model would
  drop that request, the import fails even when a tool result quotes it.
  The import carries the compaction agent's system prompt, so the next turn
  replaces that conversation's system rule with the session agent's once,
  instead of resending the agent's prompt as a context update.
  History-import setup, upload and stream failures share the provider's Run
  retry budget. A credential Cursor rejects is renewed once, as in an ordinary
  turn.
  Stop cancels any retry wait. A failed import keeps the prior checkpoint.
  After an import whose latest answer is only tool calls, a failed summary still
  leaves that import in place for the next turn or compaction.
- **Host notes** the conversation's checkpoint holds, such as nested
  `AGENTS.md` instructions, stay with that checkpoint across turns. When a
  summary or a history import replaces it, the next turn sends those notes
  again (after a restart too), up to the newest 64K characters. A failed or
  stopped import does not resend notes the prior checkpoint already holds. A
  failed summary repeats nothing.
- **Background summaries** (`compaction.background`, on by default) are
  declined without a Run: Cursor summarizes in the background itself. OpenCode
  stops asking after two declines until the next compaction; set
  `compaction.background: false` to skip them.
- A summary Cursor reports as failed, or that is empty, model marker tokens
  or under 100 characters, is asked for once more.
- A failed compaction records where it stopped, such as model resolution,
  the held Run, history import or the summary Run. A recognized refusal also
  names its fixed code, and an Anthropic policy block names the refusal too;
  the provider's raw detail never reaches the saved error. A refusal during
  history import means the summary never started. OpenCode records the failure
  without shrinking or retrying the request. The session keeps its latest
  valid checkpoint. With `CURSOR_PROVIDER_DEBUG=1`, the provider trace includes
  the original error.
- A Stop cancels a summary in progress; the conversation keeps its checkpoint.

## Compaction with another provider

By default, `agents.compaction.model` applies to every session. To keep that
setting for other providers and use Cursor's `summarize_action` for Cursor
sessions, set `CURSOR_OPENCODE2_NATIVE_COMPACTION=1` (or `true`) before
starting OpenCode. Restart a running service after changing the setting.

The plugin follows the session model OpenCode resolves for each step or
`/compact`, including agent defaults and model switches. When the compaction
agent selects a different provider, OpenCode falls back to the session's
Cursor model and variant. An explicitly configured Cursor compaction model
still wins. The same choice applies to overflow recovery and background
preparation. Cursor declines background summaries as described above.

When another provider reads Cursor history, the plugin renders completed
Cursor edit status rows as labeled text with the original call id, tool,
input and result. This lets Chat models read the outcome without requesting
another edit. The saved transcript and ordinary tool calls stay intact.
If Cursor needs to import history before summarizing, it also receives
those outcomes as completed observations.

After OpenCode commits a foreign summary, the next normal Cursor request starts from the
compacted host history, keeping the recent messages and completed tool results.
The conversation group stays stable; subsequent turns reuse the new checkpoint.
Preparing a background summary or failing a summary does not reset Cursor.
Host notes the interrupted Run carried, such as system reminders, are sent
again with that request unless the compacted history still holds them.
Completion notices a checkpoint already held are not sent again. A helper call
on the same session, such as a memory or task child with a smaller tool list,
stays isolated and leaves the rebase to the next normal request.

The rebase requirement is saved with the conversation snapshot and survives a
server restart, including a shutdown save from a held tool Run, which also
keeps that Run's host notes. A warm request retains those notes for recovery:
if Cursor cannot load its saved checkpoint, the rebuilt request carries them.
If saving that
requirement fails, the next Cursor request reports the error and retries saving
on a later request. No extra configuration is needed. See the
[compaction acceptance checks](host-compat-acceptance.md#opencode-2x-foreign-compaction).

If a full conversation save fails, the provider invalidates the older snapshot
and its quarantine copies without allocating a directory or inode. After a
restart, the next turn builds from host history until a successful save lands.
A returning Location that cannot read the latest snapshot also drops its own
older checkpoint. See [conversation persistence](../README.md#known-limitations).

## Network interruptions

Name-resolution and routing outages wait inside the provider under the
[shared retry limits](#interrupted-model-requests). Native Stop cancels the wait
even before a Run opens or while its replacement cannot connect. Another
session's Stop does not cancel this turn.

## From npm

```json
{
  "plugins": ["cursor-opencode-provider@latest"]
}
```

`@latest` follows new releases: OpenCode checks at startup and every 24 hours. The bare name
`"cursor-opencode-provider"` stays on the version it installed until `opencode2 plugin update`.
Pin an exact version with `"cursor-opencode-provider@0.10.0"`.

Do not add a subpath. `plugins` accepts npm and Git package specs, so OpenCode 2.x reads
`cursor-opencode-provider/plugin/opencode2` as a local directory and the install fails
([#282](https://github.com/oakimov/cursor-opencode-provider/issues/282)).

OpenCode 2.x installs the published package into its host cache and loads the AI SDK entry from there (`aisdk:cursor-opencode-provider`). No extra env vars are required.

## Config isolation

`opencode2` defaults to the same `~/.config/opencode` as OpenCode 1.x unless you set `OPENCODE_CONFIG_DIR`. Prefer a dedicated directory so 1.x `plugin` / `provider` entries and 2.x `plugins/` do not share one file:

```bash
export OPENCODE_CONFIG_DIR=~/.config/opencode2
```

To load a [local build](#from-a-local-clone) instead of the npm package, create a **plugin directory** under `$OPENCODE_CONFIG_DIR/plugins/` (OpenCode 2.x rejects a bare `.js` path in config — it must be a directory with `package.json`):

```bash
mkdir -p "$OPENCODE_CONFIG_DIR/plugins/cursor"
cat > "$OPENCODE_CONFIG_DIR/plugins/cursor/package.json" <<'EOF'
{ "name": "cursor-local", "type": "module", "main": "./index.js" }
EOF
cat > "$OPENCODE_CONFIG_DIR/plugins/cursor/index.js" <<EOF
export { default } from "/absolute/path/to/cursor-opencode-provider/dist/plugin-opencode2.js"
EOF
cat > "$OPENCODE_CONFIG_DIR/plugins/cursor/tui.js" <<EOF
export { default } from "/absolute/path/to/cursor-opencode-provider/dist/tui/index.js"
EOF
cp /absolute/path/to/cursor-opencode-provider/dist/gui-experimental/plugin.toml \
   /absolute/path/to/cursor-opencode-provider/dist/gui-experimental/init.js \
   "$OPENCODE_CONFIG_DIR/plugins/cursor/"
```

`index.js` is the server half (provider, tools, the usage RPC); `tui.js` is the TUI half and `plugin.toml` + `init.js` the desktop app half (Psychoscript contract `1.22`) that draw [usage limits](#usage-limits). A directory without `exports` in its `package.json` loads them by these file names. If you give it `exports`, map all three: `".": "./index.js"`, `"./tui": "./tui.js"` and `"./gui-experimental": "./plugin.toml"`. OpenCode 2.6+ rejects a `plugin.toml` whose resolved real path escapes the plugin directory, so copy `plugin.toml` and `init.js` into the wrapper directory (rather than symlinking outside it) after rebuilding. Without a display half the provider works, but that client shows no Cursor usage.

## Authenticate

Inside `opencode2`, run `/connect`, choose **Cursor**, then browser login or an API key. `CURSOR_API_KEY` is also picked up automatically.

After auth, Cursor models appear in the picker from the in-memory inventory. The `<host-cache>/cursor-models.json` cache is still used as the discovery source; it is not copied into config.

The 500k max tier appears as `grok-4.7-500k` (and `grok-4.7-500k-fast`),
with its own context limit and variant list. These entries still send
`grok-4.7` to Cursor and retain the tier's declared default effort;
see [shared model selection](../README.md#select-a-model).
Saved 500k variants on the original base/Fast entries remain available after
upgrading. Select the dedicated 500k entry for its full host context budget.

### Short variant ids

The picker shows one entry per variant, using the original display label.
Native OpenCode 2.x session runs also accept an unambiguous short id through
the host's model resolution hook. For example, both of these pick the same tuple:

```
cursor/deepseek-v41-flash-1017#Max
cursor/deepseek-v41-flash-1017#max
```

Ids are the effort value (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`,
`max`) plus a `-1m` / `-500k` context token and/or `-fast` when that entry mixes
those variants. On a mixed-tier entry the bare id uses the entry's own
context tier. An omitted context counts as that tier. `extra-high` normalizes to
`xhigh`.

A short id resolves only when exactly one variant in the effective model
catalog maps to it. Exact variant IDs from the catalog take precedence. A
variant with conflicting effort fields keeps its label and gains no short id.
`claude-opus-5` lists both `No Thinking High` and `High`, so it keeps only those
labels and offers no `#high`; picking one for you would silently change whether
the request thinks. `grok-4.7` mixes context tiers, so it accepts `low`,
`low-500k`, … and reserves the bare id for the 256k tier.

`default` is never published: both OpenCode majors read it as "no variant
override", so a tuple under that id could not be selected. A variant with an
effort value of `default` keeps its display label and gains no short id.

Use the display label with ACP effort selectors, which validate catalog IDs
before the session model resolution hook runs. Older OpenCode versions without
that hook also require the display label.

The plugin supplies its own Cursor SDK even when the host's generic package loader already created one. Each new Run resolves the active integration credential and applies on-demand renewal; a token captured by the generic loader or its options cannot bypass that resolver.

The provider saves copies of attached images and generated images through
`cursor_image_save` with OpenCode's native write permission checks.
Each image can be up to 50 MiB. Pending images and saves in progress share
a 400 MiB budget across the provider process. If a new image won't fit, the
provider refuses it without evicting an unexpired image. Unclaimed save
handles expire after 10 minutes. Once a save starts, the image still counts
against the budget while it waits for permission.

## Original images, PDFs and videos

To keep small text in screenshots legible, enable `originalImages` on the
existing plugin entry. The other fields below opt specific Cursor models
into PDF and video input. Omit the whole `nativeMedia` block for the default
OpenCode attachment handling. The OpenCode 1.x entrypoints are unchanged.

```json
{
  "plugins": [
    {
      "package": "cursor-opencode-provider@latest",
      "options": {
        "nativeMedia": {
          "originalImages": true,
          "pdfModels": ["gemini-4-neon", "gpt-6.3-astra"],
          "videoModels": ["gemini-4-neon"],
          "videoFps": 2
        }
      }
    }
  ]
}
```

- Use the wire model ID for both 300k and 1M entries. A final `*` matches
  a nonempty prefix. Enable only models you have verified can accept the
  format. The plugin advertises your choices to OpenCode. Cursor can still
  refuse a file or model.
- Attach a PNG, JPEG, WebP, GIF, PDF, MP4 or WebM explicitly. A path in
  prose does not grant read access. Pasted images can have a TUI label
  like `[Image 1]` or a Desktop label like `@shot.png`. OpenCode handles
  `@file` path references. For local attachments, OpenCode checks read
  access and, outside the project, external directory access. A replaced file
  must be attached again. Attachments queue behind a running turn. The
  plugin checks file identity, permissions and the model settings again
  before delivery. An inline data URL stays in the user message metadata.
- Current attachments share 20 MiB. Each clip is limited to 15 MiB, with
  at most five clips and sixteen PDFs per turn. Context and server limits
  can make the usable budget smaller. An unprobed model may ignore an
  image. The picker advertises image input only after a positive probe.
- Video travels as the original bytes. `videoFps` is a server hint from
  0.25 to 20. Omit it to use the server default. The plugin does no local
  sampling, conversion or model substitution. A video question runs
  without tools, including after a reconnect. Ask for file changes in the
  next message. When you switch to a model without video enabled, the
  plugin rebuilds context from OpenCode history, including completed tool
  results. Attach the clip again on an enabled model to have it analyzed again.
- A warning means the returned checkpoint did not confirm the original
  clip for this turn. Treat the answer as unverified. A matching receipt
  confirms delivery only, not the server's internal sampling or accuracy.

## From a local clone

```bash
cd /absolute/path/to/cursor-opencode-provider
bun install && bun run build
```

When the plugin's `sdk` hook leaves model creation to OpenCode, the host uses the AI SDK `package` from the provider catalog. A local build publishes `aisdk:file:///absolute/path/to/cursor-opencode-provider/dist/index.js`. After resolving symlinks, the plugin catalog and `dist/index.js` must belong to the same checkout outside `node_modules`. The checkout's `package.json` must name `cursor-opencode-provider` and directly declare `dist/index.js` as its root ESM entry. Registry installs, source runs and unverified layouts publish `aisdk:cursor-opencode-provider`, which OpenCode installs from npm.

```bash
export OPENCODE_CONFIG_DIR=~/.config/opencode2
```

Example config for the plugin directory created above (with its own
`package.json`, `index.js`, `tui.js`, `plugin.toml` and `init.js`):

```json
{
  "plugins": [
    "/absolute/path/to/cursor-plugin"
  ]
}
```

Use the wrapper directory, rather than the provider source root, as the local plugin entry. Its `index.js` loads the clone's `dist/plugin-opencode2.js`, so the clone's `dist/index.js` is published. Check the `package` of the `cursor` provider:

```bash
opencode2 api provider.list
```

- **Choose another entry only when you need one.** `CURSOR_OPENCODE2_DEV_ENTRY`, an absolute path to a built entry file that exports `createCursor`, takes priority over every other choice. `CURSOR_OPENCODE2_USE_LOCAL_DIST=0` publishes `aisdk:cursor-opencode-provider` from a local build.
- **Set them before starting the daemon.** `opencode2 serve` / `service start` inherit env at start time, and the package is chosen when the plugin loads. After changing `CURSOR_OPENCODE2_DEV_ENTRY`, `CURSOR_OPENCODE2_USE_LOCAL_DIST`, `OPENCODE_CONFIG_DIR`, or rebuilding `dist/`, restart the service:

  ```bash
  opencode2 service stop
  export OPENCODE_CONFIG_DIR=~/.config/opencode2
  opencode2 service set env OPENCODE_CONFIG_DIR "$OPENCODE_CONFIG_DIR"
  opencode2 service start
  ```

- **Unset `CURSOR_OPENCODE2_DEV_ENTRY` before returning to the npm plugin.** It also overrides a registry install, so the host's loader would keep importing that file.
- **OpenCode does not install dependencies for local plugin files.** Keep the clone's `bun install` intact and load the plugin from inside the clone (a copied-out file will not resolve `protobufjs`).
- **Rebuild after every change** (`bun run build`). The daemon reads `dist/`, not `src/`.
- **Plugin reload does not refresh the running AI SDK.** The daemon caches SDKs and language models separately from plugin hooks. A new plugin `copy=#…` header can therefore appear while turns still use earlier code. Fully restart the daemon after rebuilding; for cost-reporting changes, confirm fresh `billing: step=` records on tool and final finishes.

## Progress notes

[Progress notes](../README.md#progress-notes) appear as assistant text in the
timeline. Hiding reasoning leaves these notes visible.
An unmarked thinking block immediately before ordinary text stays in reasoning.

## Side questions and warming

OpenCode's `/btw` questions and cache-warming requests do not change the session's
Cursor conversation. They resume its saved state read-only, with tools refused, so
the next turn continues as if they had not run. While a turn is running or waiting
for a tool, after another provider answered, or when the saved state lacks tool
results, they run in a temporary conversation with the session's history instead,
which sends the whole history again.

Side questions receive current instruction updates. The next ordinary turn
still receives those updates. If Cursor resumes an interrupted answer from a
checkpoint, the text received before the interruption stays in the answer.

## Usage and cost

Tool steps report estimates of streamed output and reasoning; the final step
reconciles them with Cursor's Run counters. Input plus output still equals the
accepted checkpoint occupancy. Unexplained isolated jumps can retain the prior
measurement with `checkpoint-held-spike` metadata; see the [confirmation policy](checkpoint-occupancy.md).
Estimates and the one-token display minimum can
exceed measured output, and output at its catalog rate can raise the minimum
settlement cost. See [accounting limits](../README.md#known-limitations) and
the [billing diagnostics](cache-log-runbook.md#3-validate-the-totals-sent-to-opencode).

## Usage limits

The plugin reads the Cursor account's plan usage the way Cursor IDE's usage view does: `DashboardService/GetCurrentPeriodUsage` and `GetPlanInfo` on `apiBaseURL`, with the connection's own token. Recent spend comes from the same service's `GetFilteredUsageEvents`, summed as CodexBar sums Cursor's usage events.

When the service reports no plan usage, the plugin requests `GET /api/usage-summary` from the origin of `CURSOR_WEBSITE_URL` (default `https://cursor.com`). It passes the team ID from `DashboardService/GetMe` when available. Otherwise the website chooses the default team. The request sends the access token as Cursor's web session cookie. Only configure a trusted HTTPS site. The summary also allows HTTP on `localhost`, `127.0.0.1` or `[::1]` for local testing. It refuses redirects and URLs with embedded credentials.

The member's allowance appears as Total and a shared pool as Team. The summary's billing cycle sets the monthly reset. If the website setting or response is unusable, the view keeps the service data and tries the summary again at the next refresh.

The package's `./tui` entry shows usage in the TUI:

- **Sidebar** (`Cursor Usage · <plan>`), laid out like CodexBar: a card per lane (Cursor for Auto; Third Party for API models; then Total, `Weekly` on a weekly plan, or `Team` for a team's pooled allowance) with `N% left` and `Resets in 5d 2h`, a bar, the pace (`N% in reserve/deficit · Lasts until reset` or `Runs out in …`) and, on a monthly plan, `≈ N% / day to last until reset`; then CodexBar's cost grid over the last 7 local days, today included: *Cursor-metered* (what the plan deducted, the events' `chargedCents`), *Today* and *Last 7 days Cost* (token cost at API rates), *Last 7 days tokens* and *Requests*. A sum with an event missing its amount shows `—`, and the grid is left out when the events cannot be read in full. Then extra usage against the spend limit (`(team)` for a pooled budget). Click the title to collapse it to `(Cursor 55% · 3P 47% · Total 55%)`, like the MCP section; the choice persists.
- **Prompt footer**, for a session on a Cursor model: `Cursor 55% · 3P 47% left` (Total only for a plan that reports nothing else; the reset is on each card).

Numbers use the runtime locale, as OpenCode's own counts do. *Refresh Cursor usage* refetches unless the data is under 30 s old.

**OpenCode Desktop** (2.6 or later) loads the `./gui-experimental` entry instead (OpenCode's [GUI plugin API](https://opencode.ai/docs/build/plugins/gui/) is experimental). A session on a Cursor model gets a composer pill with the footer's line, colored when a lane runs low; clicking it opens a popover with the sidebar's content: cards, cost grid and extra usage. *Refresh Cursor usage* is in the command palette. The first run asks you to enable the plugin and its `server-rpc` capability, and OpenCode asks again when an update changes the plugin's files. The desktop app reads plugins from `opencode.json(c)` only, so list the plugin there. With several servers connected, the pill shows the usage of the server the current session belongs to.

**Hiding usage.** One switch covers every TUI and desktop window of a server. `CURSOR_USAGE_UI` sets it: `0` hides usage, `1` or unset shows it. The server reads the variable, so set it in the environment OpenCode's service starts with and restart the service; setting it only for a TUI that joins a running service does nothing. `/cursor-usage` flips the switch at once and for good, in the TUI (palette: *Hide/Show Cursor usage*) and in the desktop app (palette: *Show or hide Cursor usage*). That choice lasts until the variable's value changes, and is kept in `<host cache>/cursor-usage/ui.json`. While usage is hidden, the server requests none from Cursor, and `cursor.usage` answers `{ snapshot: null, disabled: true }`. Another plugin that shows Cursor usage can read the same switch there, so usage is not shown twice. A TUI hidden by an earlier version hides usage in the desktop app too after the upgrade, unless a `/cursor-usage` choice was already saved on that server. That hide is kept in `ui-initial.json` beside it until the next `/cursor-usage`. If the server cannot save the hide, only the TUI stays hidden, and its next start tries again.

**One fetch for every session.** Sessions, Locations and OpenCode processes share one snapshot per Cursor account under `<host cache>/cursor-usage/` (keyed by the SHA-256 hash of the account subject). The first read after upgrading fetches fresh data because older filenames can collide on case-insensitive filesystems. One process fetches at a time under a lease; every other process picks up the new file. As in Cursor IDE, data is fresh for 30 s, refreshed after 5 min while a TUI, desktop window or other RPC client watches, and retried 30 min after a failure. A turn on a Cursor model refreshes it while one watches; nothing refreshes while none does.

**Other clients** call the server plugin's RPC with the definition from `./rpc`:

```ts
import { cursorUsageRpc } from "cursor-opencode-provider/rpc"

const usage = client.rpc(cursorUsageRpc)
const state = await usage.get({})            // { snapshot, error?, retryAt?, disabled? }
await usage.setEnabled({ enabled: false })   // hides usage everywhere, like /cursor-usage
usage.events.on("changed", (event) => event.data)
```

The npm package exports `./tui` and `./gui-experimental` (`plugin.toml`). A local wrapper directory needs its own `tui.js` plus copied `plugin.toml` and `init.js` next to `index.js`, mapped in `exports` when its `package.json` has them; see [Config isolation](#config-isolation).

## Workspace directory

OpenCode 2.x's long-lived daemon often starts from `$HOME` (or another spawn cwd), so `process.cwd()` is not the active project. The provider resolves the session workspace in this order:

1. Request header `x-opencode-directory` (URI-encoded absolute path; per-request). The plugin adds it on `session.hook("model.request")` for the `cursor` provider from `ctx.session.get()` → `info.location.directory`, falling back to the last known session directory, then `ctx.location.directory`. It rides the AI SDK call options only and is never sent to Cursor, so it does not depend on in-memory state shared with the module copy that runs the model.
2. Session mark from session hooks → `ctx.session.get()` (`info.location.directory`) — fallback within the same module copy only
3. Static `createSdk({ workspaceRoot })` / process cwd as last resort

The plugin also forces OpenCode 2.x's `path` / `shell` tool dialect when advertised schemas are opaque, so bridged file tools do not fall back to OpenCode 1.x `filePath` / `bash` under a multi-project daemon.

## MCP tools

OpenCode owns [MCP tool placement](https://opencode.ai/docs/mcp-servers/#permissions). Loading this plugin no longer moves MCP tools onto other providers' direct lists. The same server settings apply to Cursor:

- **Code Mode (default):** Cursor looks up `execute` under `opencode` in GetDynamicTools. It uses CallDynamicTool to run `execute` with `{ code }`. The host's Code Mode catalog and its `search` function supply the nested tool's path and signature. The full MCP definitions stay out of the direct tool list.
- **Direct:** set `codemode: false` on a server if you need Cursor to find each tool individually, as in previous plugin releases. This is a host setting for all providers at that location, and can also change how OpenCode connects to remote servers that bundle their own Code Mode.

If an agent cannot use `execute`, OpenCode lists its permitted tools directly. Neither route grants permission to call a tool. The provider follows the catalog OpenCode supplies, including after discovery or a reload. OpenCode waits only briefly for a server that is still connecting, so a slow server's tools can be missing from the first prompt and appear on a later step.

```json
{
  "mcp": {
    "servers": {
      "github": { "type": "local", "command": ["github-mcp-server", "stdio"], "codemode": false },
      "docs": { "type": "remote", "url": "https://example.com/mcp" },
      "executor": { "type": "local", "command": ["my-executor"], "codemode": true }
    }
  }
}
```

Here `github` is direct. With `execute` allowed, `docs` and `executor` are in Code Mode. For a partial catalog, a Cursor lookup for the `docs` namespace uses this CallDynamicTool payload:

```json
{ "namespace": "opencode", "toolName": "execute", "arguments": { "code": "return search({ namespace: 'docs' })" } }
```

Cursor uses the returned path in a subsequent `execute` call. For a direct tool, it uses the namespace, tool name and input schema from GetDynamicTools instead. Both routes normalize the server name in the namespace: `my.docs` becomes `my_docs`. OpenCode 1.x still advertises MCP tools individually. The [skill routing rules](https://github.com/oakimov/cursor-opencode-provider/issues/29) apply on both majors; skill reminders follow changes to the skill catalog.

## Feature parity vs the classic plugin

| Classic plugin (OpenCode 1.x) | OpenCode 2.x plugin |
|---|---|
| `config` hook registers provider + models | `ctx.provider.transform` + `editor.add` + `reload()` |
| `auth` hook (OAuth + API key) | `ctx.integration.transform` + `/connect` |
| `tool` hook (`custom_websearch`, `cursor_image_save`) | `ctx.tool.transform` registers handle-only `cursor_image_save` (`codemode: false`, `permission: "edit"`, output schema) so generated images can be committed. `todowrite`/`todoread` only when `CURSOR_OPENCODE2_TODOS=1` (or `true`) and the host catalog omits them. Off by default. OpenCode 2.x's native `websearch` tool owns permission checks and uses the provider registered through `ctx.websearch.transform`. Plugin tools call the public `ctx.permission.assert` with the executing session, agent, tool source and actual resource before accessing data or saving an image. Image saves assert `external_directory` and `edit`; optional todos assert their own actions. Missing permission APIs fail closed. Web search keeps its native executor. |
| `event` hook (session activity) | `ctx.event.subscribe` |
| `tool.execute.before` / `.after` | `ctx.tool.hook(...)` |
| Post-approval `shell.env` injects soft-bg / spawn wrappers (1.x has no background jobs) | Soft-background and background-spawn use the host `shell` tool (`timeout` without `background`, or `background: true`). `ctx.shell.hook("create.before")` installs a same-basename adapter for Cursor deadlines the host would otherwise clear. The command stays unchanged for the host's permission scan; the payload uses the selected shell and `-o`/`+o` options before `-c`. A soft-background call with a hard deadline keeps that deadline inside the host-owned process group. Never open shells through HTTP `ShellApi` from the plugin. |
| `chat.params` flags compaction turns and names the current agent | `session.hook("context")` / `"compaction"` sets `options.opencodeCompaction`, `options.opencodeHostAgent`, and the session marker |
| `plan_enter` / `plan_exit` | OpenCode 2.x's primary `plan` / `build` agents are selected through `session.switchAgent`. Cursor mode entry is applied after its Run reaches a safe terminal boundary. CreatePlan persists the plan through an advertised host `write` or `patch` into the Plan directory, shows it, and asks through `question` whether to switch to `build` and start implementing; Yes ends the plan Run before selecting `build` and continuing. No or dismissal ends the current turn, keeps `plan`, and requires a new user message before further work. Typed freeform feedback continues the same turn in plan mode with that text as the CreatePlan reply. |
| Host `todowrite` builtin | OpenCode 2.x dropped host todo tools. Plugin-owned `todowrite`/`todoread` stay **off** unless `CURSOR_OPENCODE2_TODOS=1` (or `true`). When enabled they register as **direct** catalog tools (`codemode: false` + `output` schema, in-memory per session) unless `editor.get`/`list` already owns those names. With the flag unset, no provider todo tools are registered. Cursor TodoWrite/TodoRead mirror into them only when they are advertised. OpenCode 1.x still uses the host builtin and is not gated. |
| Host `task` tool | Native Cursor Task remaps onto advertised `task`, or onto OpenCode 2.x `subagent` (`agent` / `sessionID`) when `task` is absent |
| — | `credential.switched` clears the token cache and reloads models |
| — | `editor.add({ sourceConnection })` binds inventory to the active Cursor connection |
| — | `ctx.websearch.transform` publishes Exa results as `{url,title,content,time}` for OpenCode 2.x's native permission-gated `websearch` tool |
| Package root / `plugin` | OpenCode 2.x `Host.resolve` loads `exports["./server"]` → this entry (`{ id, setup }`). The same module dual-exports `server: CursorPlugin` so OpenCode 1.18 still gets the classic plugin. |

Edit rows use Cursor's own result when an edit finishes without a host write,
including errors after the authorized read. A row still waiting for its exec
may close as deferred when another tool ends the step; a terminal Run closes it
as unfinished, and a refused exec as failed with the refusal reason, including
when other calls are pending or Cursor later reports a different completion.
A binary write staged for the image save tool hands its row to that tool.
Failure labels use the permitted catalog without reading target files.
See [shared early-row behavior](../README.md#known-limitations).

Native soft-background and spawn results come from the host shell tool. Cursor
cancel-on-timeout still wraps the command so the process is killed at Cursor's
deadline (the host otherwise moves a foreground timeout to the background and
would report exit 0). On Windows there is no such wrapper: OpenCode keeps its own
shell, command and timeout, so a command that reaches the timeout keeps running
in the background and is reported to Cursor that way, with its job handle. A
host notice that the user moved a command to the background is reported as
backgrounded, not as success. The native final
`Exit code: N` block remains in history on its own line and is removed
from live stdout when it matches the captured outcome, including when a
command printed nothing and the notice is the whole result. Native signal and
timeout notices also start on their own line. Other text blocks retain their
exact bytes.

AwaitShell polls a session-owned `terminals/<id>.txt` backed by the host's shell
handle and output file. Its footer uses the host's exit status. Past 8 MiB the
record keeps the newest output; it and every read of it say so, and the record
names the host's file with the full log. The native job
appears in OpenCode's job inventory and its Stop action belongs to OpenCode.
A managed server restart with a daemon handoff can recover the same job. A
positive soft window with a hard deadline keeps the deadline inside the native
shell process group, so restarting the server does not restart the deadline. At
the deadline the command's output ends with `Timed out after <N>ms.`

If the OpenCode server stops and takes the job with it, the host never reports
the job's end. After a restart the provider checks whether the recorded process
still runs on this machine. If it does not, the record ends as `aborted` with
`exit_code: unknown`. Its end time is the job's last sign of life: its newest
output, or a read of the record that found its process running. The notice
also says when the provider found the job gone.

OpenCode posts
[`<background-result kind="shell" …>`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/shell/result.ts#L79-L100)
for native background jobs; the provider treats final-state wrappers (all kinds)
as host notes and filters them for #150 (one report; suppress after AwaitShell
final or Stop). OpenCode starts a turn for each notice. When every notice of that
turn was already reported, the provider ends the turn without a request to Cursor.
A shell that a signal ended during, or within 10 seconds after, the session's own
`kill`, `pkill`, `killall` or `fuser` command gets no reply either; its notice goes to Cursor
with your next message. Classic 1.x still uses the supervisor watcher for managed
records because it has no background jobs.

Shell output keeps path-like text, whitespace and successful timeout-shaped
text unchanged. Internal wrapper markers are removed without trimming command
output, and failed shell streams retain partial output alongside their error.
A host shell failure reaches Cursor once as stderr in streamed and unary
results; distinct command output remains on stdout.

The shell integration follows each host's execution order. OpenCode 1.18.31
[checks permissions before `shell.env`](https://github.com/anomalyco/opencode/blob/v1.18.31/packages/opencode/src/tool/shell.ts#L599-L637).
OpenCode 2.5.1 [runs `create.before` before its permission callback and then spawns the selected executable](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/shell.ts#L960-L985),
so the adapter keeps the original command and shell basename intact for
[the native scanner](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/shell.ts#L376-L411).
OpenCode 2.x's [AI SDK conversion lowers tool errors to ordinary text](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/aisdk.ts#L694-L712).
The session hooks preserve the native result status in each tool part's provider
metadata before conversion, so reads, writes, deletes and other tools remain
failures in continuations and replayed history. The tool after hook retains typed
permission causes to distinguish configured denials from user rejection;
successful output that resembles an error is left successful.
A [decline without feedback bypasses the tool after hook](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/permission.ts#L363-L369).
The permission and terminal-failure events release unstarted shell reservations
immediately; running jobs retain their records. Disposing another project's setup
keeps pending shell approvals while an event observer remains. A replacement
setup retains rejections received during its reload gap, including across module
copies. Only the final live observer releases the remaining pending wrappers;
an event subscription that fails during startup does not retain that ownership.

Generated-image saving uses the same handle-only `cursor_image_save` tool on classic and OpenCode 2.x. Classic/OCP surfaces raise `external_directory` then `edit` before the write. Stock OpenCode 2.x has no public `ask` on its tool context, so the 2.x entrypoint advertises the tool with `permission: "edit"` (agents that deny edits do not get it) and, before writing, asserts `external_directory` and `edit` on the actual target through the plugin's `ctx.permission.assert`; without that API the save is refused. The id is opaque, so the model cannot write arbitrary files.

## Task attachments

The provider chooses a recipient from the permission-filtered list in
OpenCode's `subagent` tool. It honors exact custom agent names and falls back
to `general` for unknown Cursor subtypes. If the complete list has no
compatible recipient, the request fails. Primary and hidden agents are
eligible only if OpenCode explicitly lists them as available subagents.

Cursor Task attachments reach the native `subagent` prompt as exact, quoted
file paths, retaining Cursor's description input. The child opens each file
through its own permission-checked tools; attachment bytes are not read into
the parent. Choose an image-capable child model for image inspection.

## Background subagents

OpenCode's `subagent` tool returns at once and the child works in the
background. The provider takes the child's id from the tool's structured
result, never from printed text, and reports the launch to Cursor as a running
background agent. OpenCode's launch text, which tells the model not to poll the
child or duplicate its work, goes with that result as hook context, as Cursor
CLI sends a tool hook's additional context. OpenCode delivers a
`<background-result>` message when the child goes idle.

### Child IDs and follow-ups

Use the ID in `subagent_result.success.agent_id` to address the child. It
is the OpenCode session ID even when there is no transcript. In a
[live Composer 2.5 check](https://github.com/oakimov/cursor-opencode-provider/pull/354#issuecomment-8094512632),
the parent repeated a random ID verbatim. The simulated launch supplied
the ID only in that field, with no transcript path or final message.

Cursor IDE 3.35.11 takes the local child's composer ID from
`createOrResumeSession` and puts it in `SubagentSuccess.agent_id` (field 1).
The background handoff supplies the reason and zero tool calls. It can
omit `transcript_path` (field 5) and leaves `final_message` unset
(`subagentExecutor.js`, `handoffToBackground` and `subagent_exec_pb.js`).

For a follow-up, send the ID in `resume_agent_id` with a prompt and subagent
type. The [provider maps it to `sessionID`](../test/child-task.test.ts#L142-L159).
[OpenCode 2.x checks the parent](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/plugin/subagent.ts#L118-L192)
and accepts a prompt while the child is running. Cursor IDE's ordinary
resume path rejects a prompt for a running background child unless an
interrupt is requested and authorized (`handleRunningBackgroundResume`).

### Waiting for a child

OpenCode's session API confirms that the child belongs to the waiting session
before and after its messages are read. This also holds for a child that an
earlier turn or Run started. A wait needs the `subagent` tool in the current turn.
Each Run accepts up to 16 simultaneous waits across both request types.
Additional waits receive an error. The children keep running.

Cursor can wait for a background subagent with the request Cursor CLI also
answers: a subagent resume that is read-only and has no prompt. The provider
replies once the child settles, with its final text and tool call count or the
reason it failed, the same text OpenCode reports. If Cursor ends the wait
first, the reply says that the child is still running. The Run keeps answering
Cursor's other requests meanwhile. As of December 2026 Cursor's service refused
`AwaitShell` on a subagent id itself ("You should NOT wait for subagents to
complete") for every model tested, so a normal session relies on the
`<background-result>` message.

`SubagentAwait`, which only Cursor IDE answers, is answered as Cursor IDE does.
The provider replies when the child settles or when the time Cursor asked for
has passed, whichever comes first, and a time of zero only checks. If the
deadline expires before OpenCode confirms ownership, the reply says the
child could not be checked. An unknown ID is reported as not found, a wait
Cursor aborts as aborted, and the parent's
own id stands for its first child that is still working. Two things differ:
Cursor IDE forgets a finished child once it has reported it, while OpenCode
keeps the session, so a later wait still returns the answer. Cursor IDE's
switch for this request is off by default, and Cursor's service has not been
seen sending it to this provider.

### Transcripts and cleanup

Like Cursor IDE, the launch and `SubagentAwait`'s replies can name a transcript of
the child, `agent-transcripts/<parent>/subagents/<child>.jsonl` in the project
cache folder. It is written from the child's OpenCode session in Cursor's
format: one JSON line per message with its text, thinking, tool names and tool
inputs, without tool output, and a last line saying how the turn ended. When
OpenCode compacted the child, its summary stands for the earlier messages. The
launch creates an empty file. The provider refreshes it before a wait reply
that names it (allowing up to 1.5 seconds) and before each Cursor request
that mentions the folder. A command that keeps following the old file does
not see later messages. The provider answers direct transcript reads only
for the parent session, without a permission prompt. Shell commands still
go through the host. A launch through a dynamic tool call returns OpenCode's
text and names no transcript.

The parent can still read a finished child's transcript. When OpenCode deletes
a session, the plugin removes its transcript and the transcripts of its own
children, then removes empty session folders. If the plugin missed the event,
project cache maintenance reclaims files last updated at least seven days ago
in batches as the project is used. This retention policy belongs to the provider.

## Limiting subagents

Subagents can start their own subagents, and each one spends tokens on its own.
OpenCode limits how deep they nest, but has no setting for how many run at once.
Set these in `~/.config/opencode/opencode.json`, or in a project's
`.opencode/opencode.json`:

```json
{
  "experimental": {
    "subagent_depth": 1,
    "compaction_jobs": true
  }
}
```

- `subagent_depth` is [2 by default](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/subagent-depth.ts#L13):
  a subagent can start subagents, and those cannot. With `1`, only the main
  agent can. With `0`, none can.
- `compaction_jobs` lists the session's subagents, with their session IDs, and
  its running background jobs in every compaction summary. Without it, an agent
  can forget a running subagent after a compaction and start the same work again.

To limit how many run at once, save this plugin as
`~/.config/opencode/plugins/subagent-limit.ts`. OpenCode loads it from there
without a config entry:

```ts
const LIMIT = 6 // running subagents per parent session
const STALE_MS = 10 * 60_000

export default {
  id: "subagent-limit",
  async setup(ctx: any) {
    // Launches admitted but not yet listed as running: call id → parent and time.
    const starting = new Map<string, { parent: string; at: number }>()
    let turn: Promise<unknown> = Promise.resolve()
    const ms = (value: any) => (typeof value === "number" ? value : value?.epochMillis)

    const running = async (parentID: string) => {
      let count = 0
      let page = await ctx.session.list({ parentID, order: "asc" })
      for (;;) {
        for (const { time } of page.data) {
          const busy = ms(time?.busy)
          const idle = ms(time?.idle)
          if (idle === undefined || (busy !== undefined && busy > idle)) count++
        }
        if (!page.cursor.next) return count
        page = await ctx.session.list({ cursor: page.cursor.next })
      }
    }

    await ctx.tool.hook("execute.before", (event: any) => {
      // A follow-up to an existing subagent carries its sessionID.
      if (event.tool !== "subagent" || event.input?.sessionID) return
      // One at a time: a model can launch several in the same step.
      const admit = turn.then(async () => {
        for (const [id, { at }] of starting) if (Date.now() - at > STALE_MS) starting.delete(id)
        const pending = [...starting.values()].filter((launch) => launch.parent === event.sessionID).length
        if (pending + (await running(event.sessionID)) >= LIMIT) {
          throw new Error(
            `Subagent limit reached (${LIMIT} running). Do not retry now: wait for a <background-result>, ` +
              "or send a follow-up to a running subagent with its sessionID.",
          )
        }
        starting.set(event.id, { parent: event.sessionID, at: Date.now() })
      })
      turn = admit.catch(() => {})
      return admit
    })
    await ctx.tool.hook("execute.after", (event: any) => {
      starting.delete(event.id)
    })
  },
}
```

A launch over the limit fails with that message, and the model continues
without it. Follow-ups to an existing subagent always pass. The limit is per
parent session, so keep `subagent_depth` at `1` for it to cover the whole tree.
It does not cover agents that a Code Mode script starts with `agent()`, which
are not calls of the `subagent` tool. Checked on OpenCode 2.6.7: with a limit
of 2, four launches in one step started two subagents and refused two.

## File editing

OpenCode 2.x selects `patch` (input `{ patchText }`) for eligible GPT models and
removes `edit` / `write`. The provider accepts direct dynamic patch calls and
converts Cursor-native file execs from the current permitted catalog. It refuses
patch operations that would lose CRLF bytes before changing a file. Native
`edit` keeps the changed region and any lines needed to identify it even when
Cursor returns LF text for a CRLF file. In mixed files, native text edits
check for overlapping matches after converting CRLF to LF for comparison.
Direct writes keep their requested bytes.

OpenCode 2.x starts every tool call of a step as soon as it arrives. In a step
that changes a file, calls the model wrote after the change reach OpenCode in a
later step, once the change finished. A denied or stopped change cancels them,
and Cursor is told they did not run.

## Interrupted model requests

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
An early steer or host note Cursor took into that Run does not block the
rebuild when host history holds it: a steer once OpenCode has added its copy,
a note while its text is still in history.
The rebuilt history goes in as earlier user turns, so Cursor summarizes what
does not fit and keeps the request. A model with a measured silent cutoff
([effective context](effective-context.md)) reports a rebuild over 80% of that
limit as a context overflow (413), so OpenCode compacts instead of retrying. Recovery retains the latest eligible checkpoint across token renewal, including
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
Completed inline catalog lookups do not block it; unfinished, spilled, malformed,
and unknown server-side work still do. For sleep/wake diagnostics, set
`CURSOR_PROVIDER_RECOVERY_DEBUG=1` before starting the daemon. This records recovery
metadata without prompts or tool payloads. By default, full and recovery-only logs share the
[recycling policy](cache-log-runbook.md#log-recycling-design): on the first write
and hourly thereafter, a file above 50 MiB is compacted in place to roughly its
newest 25 MiB of complete lines.
Set `CURSOR_PROVIDER_DEBUG_LOG_MODE=rotate` before starting the daemon for
configurable [numbered archives](cache-log-runbook.md#numbered-rotation).

The provider shares Cursor CLI's limits of 10 transport retries and 3 server
retries across this turn, including OpenCode's retries. OpenCode can stop earlier.
The host's plain-text interruption notice does not reset the provider's budget,
including appended `<system-reminder>` or `<system-update>` text parts.
Only retry identity ignores these notes; Cursor still receives their content.
Set `CURSOR_ENDLESS_RETRIES=1` or `true` before starting the host (or its daemon)
to bypass count limits while retaining replay guards, Stop, final errors, the
two-resume cutoff and the 180 s consecutive semantic-stall retry window. A step
the host receives ends that window; the next stall starts a new one.

## Mid-turn steers and Stop

A plain-text steer without files or skills can reach an actively pumping Cursor
Run before OpenCode reaches its next step boundary, including during AwaitShell.
Messages that cannot be admitted early retain the normal host delivery path.
Answered copies are deduplicated across restart/retry, while later identical
requests, unmatched messages and attachments remain intact. If a Run fails after
an unanswered steer was promoted or checkpointed and recovery cannot preserve
it, the provider saves the receipt with the checkpoint. The next attempt or
compaction rebuilds from host history, including after a restart and when that
rebuilt turn itself failed before its Run opened. Compaction fails
if the import would lose a promoted steer. The next turn sends any answered
steer's host copy that arrives after the import. Stop
notifies the Cursor Run and saves recoverable state; the next turn preserves the checkpoint
when safe and otherwise rebuilds from host history. See [2.x incident lessons](../tasks/lessons/opencode-2.md#early-steers-stop-and-restart)
and [acceptance checks](host-compat-acceptance.md#opencode-2x-early-steers-and-stop).

## Planning and prompt ownership

Cursor tools use their advertised invocation route. A supplied top-level
function is called directly; a SwitchMode, CreatePlan or GenerateImage listed
in a dynamic namespace is discovered and invoked through GetDynamicTools /
CallDynamicTool with its namespace, tool name and arguments. Discovery alone
does not invoke the tool or install a new top-level function. Each tool's
route is chosen per turn: SwitchMode can be dynamic while the following plan
turn supplies CreatePlan directly, so the model looks up a tool only in the
turn that invokes it and never looks up a supplied function.

If OpenCode cannot save a CreatePlan file, no review opens. When Cursor gives
no final text, the provider reports the save failure and any reason the tool supplied.

An approved CreatePlan review ends the old plan Run before the host switches
to its build agent and continues implementation. Declining leaves it in plan.
Selecting the already active native agent keeps the current Run and adds no
continuation turn.

OpenCode 2.x owns its full system prompt and its vendor-maintained Plan agent. The provider forwards the host prompt verbatim as Cursor's always-apply system-instructions rule (Cursor does not follow a client-seeded `system` message); it does not copy or replace the 2.x prompt templates. Provider-added guidance is limited to protocol facts the host cannot know, such as Cursor interaction bridging and the advertised direct tool catalog.

For [MCP tools](#mcp-tools), the provider distinguishes individual tools in the direct list from tools called inside OpenCode's `execute`.

When Cursor raises SwitchMode for `plan` or `spec`, the plugin selects OpenCode 2.x's `plan` primary agent after the current Cursor Run has safely ended. Approved implementing targets select `build`. Cursor's read-only Ask targets (`chat`, `ask`, `search`) keep the current agent, so they are approved even under the `plan` agent or a session edit deny. While the session runs the `plan` agent and no native `plan_exit` tool exists, a Cursor SwitchMode out of plan mode is declined with a pointer to CreatePlan, whose `question` prompt is the approval to start implementing (without `question`, the user switches agents). A user switching agents in the OpenCode UI follows the same state path because `session.hook("context")` carries the active agent into the provider. After its own switch the plugin waits briefly for OpenCode's plan-mode note before continuing the turn, so that note is written once.

A session-wide edit deny keeps a saved plan from approving implementation or
switching to build, even if edits to the plan file are allowed. Change that
session rule in the client first. The plugin reads current `permissions` on
each context request and retries a failed lookup once. If the rules remain
unreadable, CreatePlan and implementing mode switches are blocked; ordinary
requests and native tool permission checks remain usable. Unknown rules are
never treated as an empty ruleset. Saving a plan under an edit deny ends that
turn before queued tools can run. Compaction reads no rules; a plan approval it
delivers for a waiting turn follows that turn's rules, and the session continues
under the build agent.
Current rule reminders also reach held tool continuations. Lifting a deny
supersedes its earlier reminder while preserving normal plan approval, including
when a deferred note restores an older deny. Ordinary tool steps without a deny
to supersede send no rule reminder.

An OpenCode agent or system-prompt change keeps the sticky Cursor conversation, as Cursor CLI keeps its conversation across mode flips. The conversation's first system context stays frozen as the system-instructions rule, so the prompt cache survives; the new agent and the changed host instructions arrive as a Mid-Conversation System Message on the next user turn, which the model follows. The host agent and prompt hash are persisted with the checkpoint for diagnostics only. Ephemeral title/generation calls do not alter that identity.

## Safe transition

Three plugin shapes have existed for OpenCode 2.x. Only the last one is current.

| Era | How models showed up | Status |
|---|---|---|
| OpenCode 2.x **next** (`@opencode-ai/plugin@next`, `ctx.catalog`) | In-memory `ctx.catalog.transform` | **Removed.** OpenCode 2.x has no `ctx.catalog`. |
| Config dump (`55126a8` and follow-ups) | Surgical JSONC upsert into `$OPENCODE_CONFIG_DIR/opencode.json(c)` → `providers.cursor` (often a large `models` map) | **Deprecated.** The plugin no longer writes config. A leftover `providers.cursor` is a second writer and can fight the in-memory inventory. |
| **Current** | In-memory `ctx.provider.transform` + `editor.add` + `reload()` | **Use this.** Nothing is written into `opencode.json`. |

`55126a8` (`fix(opencode2): support stable 2.x without ctx.catalog`) is the commit that introduced the `opencode.json` dump: stable OpenCode 2.x had dropped `ctx.catalog`, so the plugin copied the discovered list into `providers.cursor`. That file could grow to thousands of lines. The current plugin replaces that workaround with the host's in-memory provider editor.

### Before you switch

1. **Stop the daemon** so it cannot rewrite config while you edit it:

   ```bash
   opencode2 service stop
   ```

2. **Use a dedicated config dir** (recommended even if you already do):

   ```bash
   export OPENCODE_CONFIG_DIR=~/.config/opencode2
   ```

   Mixing OpenCode 1.x `plugin` / `provider.cursor` with OpenCode 2.x `plugins/` in `~/.config/opencode` is the usual source of “models vanished after upgrade” reports.

3. **Back up config** before deleting the dump:

   ```bash
   cp "$OPENCODE_CONFIG_DIR/opencode.json" "$OPENCODE_CONFIG_DIR/opencode.json.bak"
   ```

4. **Install the current plugin** ([from npm](#from-npm), or a rebuilt local clone). Do not keep a next-era or dump-era `dist/` loaded via `$OPENCODE_CONFIG_DIR/plugins/cursor`.

### Remove the deprecated catalog dump

Open `$OPENCODE_CONFIG_DIR/opencode.json` (or `opencode.jsonc`).

- Delete the entire `"cursor"` object under `"providers"`.
- If `"providers"` is then empty, delete `"providers"` too.
- **Keep** MCP, permissions, `plugin` / `plugins/` entries, and anything else you added.
- Do **not** leave a stub such as:

  ```json
  "providers": {
    "cursor": {
      "name": "Cursor",
      "package": "aisdk:file:///…/dist/index.js",
      "integrationID": "cursor"
    }
  }
  ```

  OpenCode 2.x still applies that block through its built-in config-provider plugin. Name, package, and integration belong to the in-memory inventory now.

You can leave `<host-cache>/cursor-models.json` alone. That cache is discovery input, not the deprecated config dump.

Old `opencode.json.bak-*` copies from the dump era are safe to delete after the picker works.

### Load only the OpenCode 2.x entrypoint

Config should load **one** of:

- `"plugins": ["cursor-opencode-provider@latest"]` (npm; see [From npm](#from-npm) for other version forms)
- a `$OPENCODE_CONFIG_DIR/plugins/<name>/` directory that re-exports `dist/plugin-opencode2.js` (local)

Remove, if present:

- `"plugin": ["cursor-opencode-provider"]` (the 1.x key; 2.x uses `plugins`)
- any `cursor-opencode-provider/…` subpath under `plugins`, including `/plugin/opencode2` and `/plugin/v2`
- any `file://…/dist/plugin.js` or `plugin-v2.js` path under this config dir
- `@opencode-ai/plugin-next` / “next” plugin pins in this package (the current 2.x entrypoint duck-types the host; it does not depend on `@opencode/plugin`)

### Restart and confirm

```bash
opencode2 service set env OPENCODE_CONFIG_DIR "$OPENCODE_CONFIG_DIR"
opencode2 service start
```

A local clone needs no further variable; see [From a local clone](#from-a-local-clone).

Then `/connect` → **Cursor** if credentials are missing. Filter the picker by provider **Cursor**. Models should appear without a `providers.cursor` block.

## Troubleshooting

| Problem | What to try |
|---------|-------------|
| `opencode2 plugin list` shows `-` for the ID and version, or the log says `Plugin entrypoint not found` or `Package checks only support registry and Git package specs` | The `plugins` entry has a subpath. Use the package name: `"cursor-opencode-provider@latest"` ([From npm](#from-npm)), then restart the service. |
| No Cursor models in the picker | `/connect` → **Cursor** (or shared `auth.json`). Dedicated `OPENCODE_CONFIG_DIR`. npm: the `plugins` entry is the package name without a subpath. Local build: it is a **directory** re-exporting `dist/plugin-opencode2.js`, not a bare `.js`. Filter by provider **Cursor** (`time.released` is `0`). Remove leftover `providers.cursor` (see [Safe transition](#safe-transition)). |
| Local daemon publishes the npm package | `opencode2 api provider.list` shows `"package": "aisdk:cursor-opencode-provider"` for `cursor`. Rebuild (`bun run build`) so `dist/index.js` exists, load the plugin from that build rather than a copy under `node_modules`, unset `CURSOR_OPENCODE2_USE_LOCAL_DIST`, and restart the daemon. To name the entry yourself, set `CURSOR_OPENCODE2_DEV_ENTRY` before start; see [From a local clone](#from-a-local-clone). |
| No *Cursor Usage* sidebar section or footer | **No `/cursor-usage` command in the palette:** the TUI half did not load. A local wrapper needs `tui.js`, or a `"./tui"` export when its `package.json` has `exports` ([Config isolation](#config-isolation)); restart OpenCode after adding it. **The command is there:** check that it reads *Hide Cursor usage*; *Show Cursor usage* means the display is off, by `/cursor-usage` or `CURSOR_USAGE_UI=0` ([Hiding usage](#usage-limits)). The footer shows only in a session on a Cursor model, and so does the section until a first snapshot exists. **Still nothing:** the TUI waits for the server plugin's `cursor.usage` RPC, retrying up to every 30 s, so the server half (`index.js`) must load too. With `CURSOR_PROVIDER_DEBUG=1`, a host that refuses the RPC logs `opencode2 usage: rpc registration failed`. `Usage unavailable: …` in the section is the fetch's error; every process retries it 30 min later. |
| No Cursor usage pill in OpenCode Desktop | The pill shows only on a session whose composer uses a Cursor model, once the server answered, and not while usage is hidden (run `/cursor-usage`; see [Hiding usage](#usage-limits)). Check that the plugin is listed in `opencode.json(c)` (the desktop app ignores `cli.json`) and that **Settings › Extensions › Plugins** lists it as loaded, approved (`server-rpc` capability) and switched on. A local wrapper needs `plugin.toml` and `init.js` inside the wrapper directory (not symlinked outside it), or a `"./gui-experimental"` export when its `package.json` has `exports` ([Config isolation](#config-isolation)); re-copy after `bun run build`. |
| Usage cards but no cost grid | The grid needs every usage event of the last 7 days. A page that fails, a count that changes while paging, or a malformed event drops the grid until the next refresh; the cards stay. |
| The model searches files for an MCP tool | Ask it to discover `execute` and use Code Mode search. To expose that server's tools individually, set `codemode: false`; see [MCP tools](#mcp-tools). |
| A server's tools are missing | Check that it is connected and the agent permits its tools. With Code Mode enabled, look in `execute` rather than only the direct list. Right after startup a slow server may still be connecting; its tools appear on a later step. |
| Picker / auth broke after an upgrade | You are likely still on the next-era `ctx.catalog` build or the dump-era plugin. Follow [Safe transition](#safe-transition) and restart. |
| `opencode.json` ballooned to thousands of lines | That was the dump-era `providers.cursor.models` map. Remove `providers.cursor` as above. The current plugin will not recreate it. |
| `401` / "sign in to Cursor again" | A browser login is renewed through Cursor's `/oauth/token` when a request needs a token and less than 1272 h of the 60-day session remain. The credential stores the JWT expiry as `expires`; the 2.x host refreshes it within five minutes of that and persists the renewal the plugin already holds in memory. A daemon that serves no request for the whole 60 days lets the session expire; reconnect (`/connect` → **Cursor**) then. API keys (`/connect` key or `CURSOR_API_KEY`) are re-exchanged within five minutes of the exchanged JWT's expiry. |
| Content refusal that looks like auth | When the model's provider refuses the request for its content, Cursor can return the same Connect code and login action as a rejected session. The provider reports that as a refused request and records it as a content-filter failure (final, no token renewal), not as a failed login. Do not reconnect for that message. |

## Cloud Agent worker

Use a dedicated, authenticated OpenCode 2.x server with the Cursor plugin. Set
`CURSOR_WORKER_HOST=1` on that server to enable `cursor.worker.host`. Anyone
with RPC access to this server can request an unattended session and execute
commands as its OS user. Use an isolated machine or container for untrusted
work. Workspace checks on file operations and working directories do **not**
sandbox shell commands.

The plugin and CLI ship in the same package. OpenCode loads the plugin.
The CLI connects to Cursor and forwards work to the server. Use matching
versions of both.

- For unreleased changes, [load the local build](#from-a-local-clone) in
  OpenCode and run `node dist/worker/cli.js` from that checkout in place of
  `cursor-opencode-worker`. Pass the intended project path to `--dir`.
- For a release that includes the worker, [configure the npm plugin](#from-npm)
  in OpenCode. Install the CLI separately with `npm install --global cursor-opencode-provider`
  or use the executable in a local install's `node_modules/.bin`.

Set the same private `OPENCODE_SERVER_PASSWORD` in both terminals. Start the server
in one terminal, then run one of the worker commands in the other. Use a Git
workspace with an existing HEAD for Cloud's revision checks.

```bash
CURSOR_WORKER_HOST=1 opencode serve --hostname 127.0.0.1 --port 4096
```

```bash
cursor-opencode-worker start --dir "$PWD" --server http://127.0.0.1:4096 --name "My worker"
# Alternatively, set CURSOR_API_KEY in this terminal for a pool worker.
cursor-opencode-worker start --dir "$PWD" --server http://127.0.0.1:4096 --pool my-pool
```

```bash
cursor-opencode-worker status --dir "$PWD"
cursor-opencode-worker stop --dir "$PWD"
```

- **My Machines** uses the personal Cursor credential stored by OpenCode.
  Set `--name "My worker"` at startup to choose its display name. The separate
  `--agent` flag selects the OpenCode agent that handles claims.
  Multiple agents can claim the same workspace. A controller cancellation ends
  its own work. An untargeted `ReleaseWorker` stops the worker.
- **Plugin sync** can send commands and file writes to the server user's
  Cursor plugin directory. Use a dedicated server account. Create that
  directory on the server and pass its path as an extra root to `start`,
  for example `--worker-dir "$HOME/.cursor/plugins"` when both processes share
  that home. Cloud can also sync `.cursor/skills-cursor` and `.cursor/agent-hooks`
  and stage files in a private temporary directory. Repeat `--worker-dir` for
  the dedicated directories you want to grant. Each grants read and write
  access to worker file controls. Avoid granting an entire home or shared
  temporary directory. Control writes expect the parent directory
  to exist. Skill and plugin reload requests acknowledge completion without
  installing or reloading OpenCode plugins.
- **Local artifacts** are listed from `artifacts` under the server's
  `CURSOR_EXEC_DAEMON_DATA_DIR` (default base `/opt/cursor`) when the artifact
  directory falls within a granted root. Extra paths require read access.
  Listing reports file metadata and per-path errors. The worker does not
  upload artifacts or mount an agent store.
- **Pool mode** accepts one agent. Set `CURSOR_API_KEY` to a service-account
  key or use `--auth-token-file` for a session token read on each reconnect.
  Personal and delegated credentials are refused. `--pool` without a name and
  `--single-use` select `default` unless `--pool-name` or `CURSOR_WORKER_POOL_NAME`
  supplies a name. Release, reset of a held claim, and renewal exit the worker.
  Run it under a supervisor for automatic restarts.
- **Permissions** default to `--permission-mode unattended`. The session allows
  read, glob, grep, edit and shell and denies external directories. Use
  `--permission-mode interactive` to keep the agent rules and approve prompts
  in an attached OpenCode client. The worker streams shell output to Cursor.
  Stopping waits up to two seconds and reports `stopping` if still running.
- **Connections** use `https://api2.cursor.sh` unless `--endpoint` or
  `CURSOR_API_ENDPOINT` selects another trusted origin. The bridge receives the
  credential, workspace path, repository URLs, machine metadata and command
  results. Use HTTPS except for local loopback testing.

The worker supports native read, write, edit, grep, glob and shell tools.
It does not manage MCP installations, fetch Git branches, run the pool controller,
or serve desktop, computer-use or cursor-server streams.

### Debug a Cloud Agent worker

For a live trace, add `--debug` to `start`. To pause Cloud commands before
dispatch, use `--debug-intercept` instead. Both modes write JSON lines to stderr
and print a `listening` event with a private Unix socket path. Without either
flag the worker opens no debug socket. On macOS or Linux, start the worker
and connect from a second terminal using the printed `socket` value.

```bash
cursor-opencode-worker start --dir "$PWD" --server http://127.0.0.1:4096 --debug-intercept
```

```bash
nc -U "<socket>"
```

Follow `id` from `request` through `dispatch`, `result` and `finished`. The
socket adds decoded commands, file operations, output chunks and errors in
`detail`. The trace also shows host RPC timings, exit codes, connection attempts,
heartbeats, retries, cancellation and shutdown. An attached client receives
the current connection stage and any paused requests. A cold OpenCode server
can emit `host-retry` with `rpc.unavailable` until the plugin registers.
Check for a successful `host-reply`, `bridge-http` status 200, `connected`,
then `heartbeat` events in both directions. A claim arrives separately.
Compare the request IDs when commands look repeated. A `cancel` event for
`CancelController` retires the controller prefix. The next controller can
request the same setup again. A missing file probe returns `not_found`
(bridge code 5). A denied file operation returns `permission_denied` (7).

In intercept mode, inspect each `paused` event and type `allow 1` or `deny 1`,
substituting its numeric `ticket`. Each decision applies once. This covers both
Exec services, file access, Git and other control requests. Claims, release,
connection maintenance, ping and capability checks continue while you decide.
An allowed request still goes through OpenCode permissions. A ticket expires
after 60 seconds. Disconnecting refuses outstanding requests. Cancellation or
claim release invalidates the ticket. At most 16 requests can wait.

Only one client can attach. Treat local processes running under the worker's
OS account as trusted. Debugging does not isolate a shell from its own user.
The worker omits auth headers, claim configuration and environment values from
the trace. **Command arguments, file text and program output can contain
secrets.** Keep traces private. Binary fields show byte counts. Previews stop
at 65,536 characters and messages over 1 MiB show only their size. Deny a
request if its preview is insufficient. The socket is removed on normal exit.
