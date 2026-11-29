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

await check("classic-entrypoint", async () => {
  const plugin = await load("src/plugin.ts")
  const hooks = await plugin.CursorPlugin({
    directory: subject,
    client: {
      session: {
        promptAsync: async () => {},
        get: async () => { throw new Error("session unread") },
      },
    },
  })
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

await check("opencode2-entrypoint", async () => {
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
    },
  }
  const cleanup = await plugin.default.setup(ctx)
  try {
    if (typeof hooks.get("session.compaction") !== "function") {
      throw new Error("session.compaction was not registered")
    }
    const languageHook = hooks.get("language")
    if (typeof languageHook !== "function") throw new Error("aisdk language hook was not registered")
    await languageHook({
      model: { providerID: shared.CURSOR_PROVIDER_ID, id: "composer-2.5", modelID: "composer-2.5" },
      language: {
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-delta", id: "contract", delta: "CONTRACT SUMMARY" })
              controller.close()
            },
          }),
        }),
      },
    })
    const event = {
      sessionID: "contract-session",
      agent: "compaction",
      model: { providerID: shared.CURSOR_PROVIDER_ID, id: "composer-2.5", modelID: "composer-2.5" },
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "Hello from the contract" }] }],
      options: {},
    }
    await hooks.get("session.compaction")(event)
    if (event.result?.summary !== "CONTRACT SUMMARY") {
      throw new Error(`hook result was ${JSON.stringify(event.result ?? null)}`)
    }
  } finally {
    if (typeof cleanup === "function") await cleanup()
  }
})

console.log(`REVIEW_CONTRACT_COMPLETE=COMPACTION_CONTRACTS:${failed ? "failed" : "passed"}`)
process.exitCode = failed ? 1 : 0
