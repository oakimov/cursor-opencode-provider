// Compaction wire and entrypoint probes. Runs inside isolate-run.sh against
// the subject; no host or Cursor credential. Expected shapes live here, not
// in the subject's own tests.
import { mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const subject = resolve(process.argv[2] ?? process.cwd())
const load = (name) => import(pathToFileURL(resolve(subject, name)).href)
const { Reader } = createRequire(join(subject, "package.json"))("protobufjs")
let failed = false

async function check(name, fn) {
  try {
    await fn()
    console.log(`COMPACTION_CONTRACT=${name}:passed`)
  } catch (error) {
    failed = true
    const message = error instanceof Error ? error.message : String(error)
    console.error(`COMPACTION_CONTRACT=${name}:failed ${message}`)
  }
}

function wireFields(bytes) {
  const reader = Reader.create(bytes)
  const fields = []
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const wireType = tag & 7
    if (wireType === 2) fields.push({ id: tag >>> 3, bytes: reader.bytes() })
    else {
      fields.push({ id: tag >>> 3 })
      reader.skipType(wireType)
    }
  }
  return fields
}

function wireBytes(fields, id) {
  const matches = fields.filter((field) => field.id === id)
  if (matches.length !== 1 || !matches[0].bytes) throw new Error(`expected one bytes field ${id}`)
  return matches[0].bytes
}

const request = await load("src/protocol/request.ts")
const language = await load("src/language-model.ts")
const persistence = await load("src/protocol/conversation-persistence.ts")
const shared = await load("src/shared.ts")

await check("summarize-action", async () => {
  const checkpoint = Uint8Array.from([1, 2, 3, 4])
  const bytes = request.buildRunRequest({
    text: "this text must not be sent",
    modelId: "composer-2.5",
    conversationId: "conv-contract",
    conversationState: checkpoint,
    action: "summarize",
  })
  // Cursor CLI's wire IDs, also exercised by the independent wire fixture in
  // test/compaction-run.test.ts. The subject's descriptor can drift together
  // with its encoder and still decode its own request.
  const run = wireFields(wireBytes(wireFields(bytes), 1))
  const action = wireFields(wireBytes(run, 2))
  if (action.length !== 1 || wireBytes(action, 4).length !== 0) {
    throw new Error("expected only an empty summarize_action at field 4")
  }
  const actual = Buffer.from(wireBytes(run, 1))
  if (!actual.equals(checkpoint)) throw new Error(`checkpoint was ${actual.toString("hex")}`)
  if (Buffer.from(wireBytes(run, 5)).toString() !== "conv-contract") {
    throw new Error("conversation id was not preserved")
  }
})

await check("prepend-cap", async () => {
  const history = Array.from({ length: 7 }, (_, index) => ({ role: "user", content: `turn ${index}` }))
  const parts = request.seedHistoryParts(history)
  if (request.MAX_PREPENDED_HISTORY_PARTS !== 5) {
    throw new Error(`cap is ${request.MAX_PREPENDED_HISTORY_PARTS}`)
  }
  if (!Array.isArray(parts) || parts.length !== 5) {
    throw new Error(`prepended ${parts?.length}, expected 5`)
  }
})

await check("template-stripped", async () => {
  const prompt = [{
    role: "user",
    content: [{
      type: "text",
      text: "<conversation>\n[User]: Build the parser\n\n[User]: Add tests\n</conversation>\n\n<prior-summary>\nKept the parser.\n</prior-summary>\n\nCreate a new anchored summary.\n## Objective",
    }],
  }]
  const history = language.compactionCallHistory(prompt)
  const joined = JSON.stringify(history)
  if (!joined.includes("Kept the parser.")) throw new Error("prior summary was dropped")
  if (!joined.includes("[User]: Build the parser")) throw new Error("first turn was dropped")
  if (!joined.includes("[User]: Add tests")) throw new Error("second turn was dropped")
  if (joined.includes("anchored summary") || joined.includes("## Objective")) {
    throw new Error("template instructions were imported")
  }
})

await check("provisional-field", async () => {
  const now = 1_900_000_000_000
  const withField = await mkdtemp(join(tmpdir(), "compaction-contract-"))
  const withoutField = await mkdtemp(join(tmpdir(), "compaction-contract-"))
  try {
    const base = {
      sessionKey: "compaction-contract",
      conversationId: "conv-contract",
      blobs: [],
      requestContext: { rules_info_complete: true },
    }
    await persistence.persistConversation(withField, { ...base, provisionalBaseline: true }, now)
    await persistence.waitForConversationMaintenanceForTests(withField, now)
    persistence.resetConversationPersistenceForTests()
    const kept = await persistence.loadPersistedConversation(withField, base.sessionKey, now)
    if (kept.value?.provisionalBaseline !== true) {
      throw new Error(`field 23 did not round-trip, status=${kept.status}`)
    }
    await persistence.persistConversation(withoutField, base, now)
    await persistence.waitForConversationMaintenanceForTests(withoutField, now)
    persistence.resetConversationPersistenceForTests()
    const plain = await persistence.loadPersistedConversation(withoutField, base.sessionKey, now)
    if (plain.value?.provisionalBaseline === true) throw new Error("a snapshot without field 23 restored it")
  } finally {
    persistence.resetConversationPersistenceForTests()
    await rm(withField, { recursive: true, force: true })
    await rm(withoutField, { recursive: true, force: true })
  }
})

const classicHooks = async () => (await load("src/plugin.ts")).CursorPlugin({
  directory: subject,
  client: {
    session: {
      promptAsync: async () => {},
      get: async () => { throw new Error("session unread") },
    },
  },
})

await check("classic-entrypoint", async () => {
  const hooks = await classicHooks()
  const compact = { options: {} }
  await hooks["chat.params"]({
    sessionID: "contract-compact",
    model: { providerID: shared.CURSOR_PROVIDER_ID },
    agent: "compaction",
  }, compact)
  if (compact.options[shared.CURSOR_COMPACTION_OPTION] !== true) {
    throw new Error("compaction agent did not set the compaction option")
  }
  const build = { options: {} }
  await hooks["chat.params"]({
    sessionID: "contract-build",
    model: { providerID: shared.CURSOR_PROVIDER_ID },
    agent: "build",
  }, build)
  if (build.options[shared.CURSOR_COMPACTION_OPTION] === true) {
    throw new Error("build agent set the compaction option")
  }
})

async function withOpencode2Hooks(run) {
  const plugin = await load("src/plugin-opencode2.ts")
  const hooks = new Map()
  const dispose = async () => {}
  const registration = (name, callback) => {
    hooks.set(name, callback)
    return { dispose }
  }
  const ctx = {
    location: { directory: subject },
    event: { subscribe() { return undefined } },
    integration: {
      transform: async (callback) => {
        callback({
          update(_id, apply) { apply({}) },
          method: { update() {} },
        })
        return { dispose }
      },
      connection: {
        active: async () => undefined,
        resolve: async () => undefined,
      },
    },
    provider: {
      transform: async (callback) => {
        callback({})
        return { dispose }
      },
      reload: async () => {},
    },
    aisdk: { hook: async (name, callback) => registration(name, callback) },
    tool: {
      transform: async (callback) => {
        callback({ add() {}, get() { return undefined }, list() { return [] }, update() {} })
        return { dispose }
      },
      hook: async () => ({ dispose }),
    },
    session: {
      hook: async (name, callback) => registration(`session.${name}`, callback),
      get: async () => { throw new Error("no session") },
      context: async () => [{
        id: "latest-answer",
        type: "assistant",
        model: { providerID: shared.CURSOR_PROVIDER_ID },
        tokens: { input: 1 },
      }],
    },
  }
  const cleanup = await plugin.default.setup(ctx)
  try {
    await run(hooks)
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
}

await check("opencode2-entrypoint", () => withOpencode2Hooks(async (hooks) => {
  if (typeof hooks.get("session.compaction") !== "function") {
    throw new Error("session.compaction was not registered")
  }
  const languageHook = hooks.get("language")
  if (typeof languageHook !== "function") throw new Error("aisdk language hook was not registered")
  const event = {
    sessionID: "contract-session",
    agent: "compaction",
    model: { providerID: shared.CURSOR_PROVIDER_ID, id: "composer-2.5", modelID: "composer-2.5" },
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: "Hello from the contract" }] }],
    options: {},
  }
  await hooks.get("session.compaction")(event)
  // A background prefix lacks the measured assistant message. The positive
  // foreground case runs through the fake Run peer in review-compaction-retry.mjs.
  if (event.options[shared.CURSOR_COMPACTION_HOOK_OPTION] !== "declined" || event.result) {
    throw new Error("compaction hook did not decline the background prefix")
  }
}))

// Another model cannot answer for an edit Cursor ran: its row has to arrive as
// text with the outcome, and never between a call and that call's output.
const ROW = "cursor-early_session_0123456789ab"
const REFUSED = "old text not found"
function expectHistoryText(parts, callIndex) {
  if (parts.some((part) => (part.callID ?? part.id) === ROW && part.type !== "text")) {
    throw new Error("the edit row is still a tool call")
  }
  const rows = parts.flatMap((part, index) => part.type === "text" && part.text.includes(REFUSED) ? [index] : [])
  if (rows.length !== 1) throw new Error(`the edit outcome is in ${rows.length} text parts, expected 1`)
  if (callIndex < 0) throw new Error("the host call disappeared")
  if (rows[0] > callIndex) throw new Error("the edit row separates a host call from its output")
}

await check("classic-edit-rows", async () => {
  const hooks = await classicHooks()
  const tool = (callID, state, metadata) => ({ type: "tool", tool: "edit", callID, state: { input: {}, ...state }, metadata })
  const request = (providerID) => [
    { info: { role: "assistant", providerID: shared.CURSOR_PROVIDER_ID }, parts: [
      { type: "step-start" },
      tool("host-call", { status: "completed", output: "written" }, {}),
      tool(ROW, { status: "error", error: REFUSED }, { providerExecuted: true }),
    ] },
    { info: { role: "user", model: { providerID, modelID: "model" } }, parts: [] },
  ]
  const transform = hooks["experimental.chat.messages.transform"]
  if (typeof transform !== "function") throw new Error("the message transform was not registered")
  const messages = request("other")
  await transform({}, { messages })
  expectHistoryText(messages[0].parts, messages[0].parts.findIndex((part) => part.callID === "host-call"))
  const own = request(shared.CURSOR_PROVIDER_ID)
  await transform({}, { messages: own })
  if (!own[0].parts.some((part) => part.callID === ROW)) throw new Error("Cursor lost its own edit row")
})

await check("opencode2-edit-rows", () => withOpencode2Hooks(async (hooks) => {
  const row = { id: ROW, name: "edit", providerExecuted: true }
  const refused = { type: "error", value: { error: { type: "tool.execution", message: REFUSED }, content: [] } }
  const send = async (providerID) => {
    const event = { sessionID: "contract-session", agent: "build", model: { providerID, id: "model" }, system: [], messages: [
      { role: "assistant", content: [
        { type: "tool-call", id: "host-call", name: "edit", input: {} },
        { ...row, type: "tool-call", input: {} },
        { ...row, type: "tool-result", result: refused },
      ] },
      { role: "tool", content: [{ type: "tool-result", id: "host-call", name: "edit", result: { type: "text", value: "written" } }] },
    ] }
    const hook = hooks.get("session.context")
    if (typeof hook !== "function") throw new Error("session.context was not registered")
    await hook(event)
    return event.messages[0].content
  }
  const parts = await send("other")
  expectHistoryText(parts, parts.findIndex((part) => part.id === "host-call"))
  if (!(await send(shared.CURSOR_PROVIDER_ID)).some((part) => part.id === ROW)) throw new Error("Cursor lost its own edit row")
}))

console.log(`REVIEW_CONTRACT_COMPLETE=COMPACTION_CONTRACTS:${failed ? "failed" : "passed"}`)
process.exitCode = failed ? 1 : 0
