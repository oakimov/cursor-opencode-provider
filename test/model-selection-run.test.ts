import { withTempHostCache } from "./host-cache.js"
import { selectTurnVideos } from "../src/opencode2/native-video.js"
import type { SessionContext } from "../src/opencode2/types.js"
import { afterAll, afterEach, beforeAll, expect, it } from "bun:test"
import { APICallError, type JSONValue } from "@ai-sdk/provider"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import http2 from "node:http2"
import os from "node:os"
import path from "node:path"
import { createCursor } from "../src/index.js"
import { modelsToConfig } from "../src/model-config.js"
import { modelsToCatalogModelMap, shortVariantAliases } from "../src/opencode2/catalog.js"
import { setHostCacheDirOverride } from "../src/context/paths.js"
import { resetTurnStateForTests, settleRunSavesForTests } from "../src/language-model.js"
import { CURSOR_VARIANT_PARAMETERS_KEY, cacheFilePath, mapAvailableModelsResponse, writeCache } from "../src/models.js"
import { resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { resetConversationPersistenceForTests } from "../src/protocol/conversation-persistence.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { sessionManager } from "../src/session.js"
import { CURSOR_DROPPED_VARIANT_OPTION, MODEL_CACHE_SCHEMA_VERSION } from "../src/shared.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { hostReader } from "./host-reader.js"
import {
  anyCommittedId,
  anyFastPair,
} from "./committed-metadata.js"

// Fast entries need a Fast price. The windows are fixed: 1M variants leave the base picker.
const MODEL = anyFastPair().base
const BASE_WINDOW = "256k"
const MAX_WINDOW = "500k"

const origin = "https://agentn.model-selection-test.cursor.sh"
const proxyKeys = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const
const savedProxy = new Map<string, string | undefined>()
let server: http2.Http2Server
let client: http2.ClientHttp2Session
const requests: Array<{ requested_model: {
  model_id: string; max_mode: boolean; parameters: Array<{ id: string; value: string }>
} }> = []

function frame(payload: Uint8Array): Buffer {
  const header = Buffer.alloc(5)
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

beforeAll(async () => {
  for (const key of proxyKeys) {
    savedProxy.set(key, process.env[key])
    delete process.env[key]
  }
  server = http2.createServer()
  server.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
    stream.on("error", () => {})
    let pending = Buffer.alloc(0)
    stream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const message = decodeMessage<{ run_request?: typeof requests[number] }>(
          "AgentClientMessage", decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }),
        )
        pending = pending.subarray(5 + length)
        if (!message.run_request) continue
        requests.push(message.run_request)
        stream.write(frame(encodeMessage("AgentServerMessage", {
          interaction_update: { turn_ended: { input_tokens: 10, output_tokens: 1 } },
        })))
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected a TCP test server")
  client = http2.connect(`http://127.0.0.1:${address.port}`)
  await new Promise<void>((resolve, reject) => {
    client.once("connect", resolve)
    client.once("error", reject)
  })
})

afterEach(() => {
  sessionManager.dispose()
  resetTurnStateForTests()
  resetConversationBindingsForTests()
  resetConversationPersistenceForTests()
  resetCheckpointsForTests()
  setHostCacheDirOverride(undefined)
  requests.length = 0
})

afterAll(async () => {
  closeCachedHttp2SessionsForTests()
  client?.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of proxyKeys) {
    const value = savedProxy.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

it("delivers original mixed media through the SDK and warns when the checkpoint is absent", () =>
  withTempHostCache(async cacheDir => {
    const fixture = JSON.parse(await fs.readFile(path.join(import.meta.dir, "fixtures/grok-build-media.vendor.json"), "utf8"))
    const mp4 = Buffer.from(fixture.mp4Shape, "hex")
    const pdf = Buffer.from("%PDF-1.4\n%%EOF\n")
    const modelId = anyCommittedId()
    cacheHttp2SessionForTests(origin, client)
    const model = createCursor({ name: "cursor", accessToken: "test-token", cacheDir, agentBaseURL: origin,
      nativeMedia: { videoModels: [modelId], pdfModels: [modelId], videoFps: 2 },
    }).languageModel(modelId)
    const media = (mediaType: string, data: Buffer) => ({ type: "media", media: {
      mediaType, source: { type: "bytes", data },
    } })
    const event: SessionContext = {
      model: { providerID: "cursor", id: modelId }, sessionID: "media", agent: "build", tools: {}, system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "describe" },
        media("video/mp4", mp4), media("application/pdf", pdf)] }],
    }
    selectTurnVideos(event, modelId, undefined, true, true)
    const tools = [{ type: "function" as const, name: "lookup", inputSchema: { type: "object" as const } }]
    const result = await model.doGenerate({ prompt: event.messages, tools,
      providerOptions: { cursor: JSON.parse(JSON.stringify(event.options)) } })
    expect(JSON.stringify(result.content)).toContain("unverified")
    const action = () => (requests.at(-1) as any).action.user_message_action
    const selected = action().user_message.selected_context
    expect(selected.selected_videos).toHaveLength(1)
    expect(selected.selected_videos[0].fps).toBe(2)
    expect(Buffer.from(selected.selected_videos[0].data)).toEqual(mp4)
    expect(Buffer.from(selected.selected_documents[0].data)).toEqual(pdf)
    expect(selected.selected_images ?? []).toEqual([])
    expect(JSON.stringify(action())).not.toContain("lookup")
    expect(JSON.stringify(action())).not.toContain("[cursor-video:")
    await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "next" }] }], tools })
    expect(requests).toHaveLength(2)
    expect(action().user_message.selected_context ?? null).toBeNull()
    expect(JSON.stringify(action())).toContain("lookup")
  }))

it("has its cache directory created once the saves are settled, so removing it is final", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-model-cache-"))
  // Many levels take a while to create. Windows limits the length of a path.
  const cacheDir = path.join(directory, ...Array<string>(process.platform === "win32" ? 20 : 300).fill("d"))
  try {
    createCursor({ name: "cursor", accessToken: "example-token", cacheDir, agentBaseURL: origin }).languageModel(MODEL)
    await settleRunSavesForTests()
    // Read at once: an asynchronous read would give the directory time to appear.
    expect(existsSync(path.join(cacheDir, "cursor-conversations"))).toBe(true)
  } finally {
    await settleRunSavesForTests()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

it("keeps cache roots and atomic generations distinct even when timestamps match", async () => {
  const directories = await Promise.all([0, 1].map(() => fs.mkdtemp(path.join(os.tmpdir(), "cursor-cache-identity-"))))
  const timestamp = 1_800_000_000_000
  const parameters = [{ id: "context", value: "1m" }, { id: "reasoning_effort", value: "high" }, { id: "fast", value: "true" }]
  const write = async (directory: string, max: boolean) => {
    const models = mapAvailableModelsResponse({ models: [{ name: MODEL, variants: [{
      parameterValues: parameters, isMaxMode: max, isDefaultNonMaxConfig: true,
    }] }] })
    await writeCache(directory, { models, fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
    await fs.utimes(cacheFilePath(directory), new Date(timestamp), new Date(timestamp))
  }
  try {
    await write(directories[0]!, true)
    await write(directories[1]!, false)
    const steps = [
      { directory: directories[0]!, expected: true },
      { directory: directories[1]!, expected: false },
      { directory: directories[1]!, expected: false },
      { directory: directories[1]!, expected: true, update: true },
      { directory: directories[1]!, expected: false, update: false },
      { directory: directories[1]!, expected: false, corrupt: true },
      { directory: directories[1]!, expected: false, update: false },
      // Missing metadata must refuse the explicit pick, not reuse old variants.
      { directory: directories[1]!, expected: true, remove: true },
    ]
    for (const step of steps) {
      if (step.update !== undefined) await write(step.directory, step.update)
      if (step.corrupt) await fs.writeFile(cacheFilePath(step.directory), "{")
      if (step.remove) await fs.unlink(cacheFilePath(step.directory))
      cacheHttp2SessionForTests(origin, client)
      const model = createCursor({ name: "cursor", accessToken: "example-token", cacheDir: step.directory, agentBaseURL: origin })
        .languageModel(MODEL)
      const call = {
        prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "Hello" }] }],
        providerOptions: { cursor: { [CURSOR_VARIANT_PARAMETERS_KEY]: parameters } },
      }
      if (step.remove || step.corrupt) {
        const count = requests.length
        await expect(model.doStream(call)).rejects.toMatchObject({
          cause: expect.objectContaining({ message: expect.stringContaining("no cached variants") }),
        })
        expect(requests).toHaveLength(count)
        continue
      }
      const { stream } = await model.doStream(call)
      const reader = hostReader(stream)
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        expect(value.type).not.toBe("error")
      }
      expect(requests.at(-1)?.requested_model).toMatchObject({ model_id: MODEL, max_mode: step.expected, parameters })
      await settleRunSavesForTests()
      sessionManager.dispose()
    }
  } finally {
    await settleRunSavesForTests()
    sessionManager.dispose()
    setHostCacheDirOverride(undefined)
    await Promise.all(directories.map(directory => fs.rm(directory, { recursive: true, force: true })))
  }
})

const scenarios: Array<{
  context: string; fast: string; max: boolean
  options: { maxMode?: boolean; picked?: string }
  marker?: boolean | "absent"
}> = [
  { context: BASE_WINDOW, fast: "false", max: false, options: {} },
  { context: MAX_WINDOW, fast: "false", max: true, options: { maxMode: true } },
  { context: MAX_WINDOW, fast: "true", max: true, options: { maxMode: false, picked: MAX_WINDOW } },
  { context: BASE_WINDOW, fast: "true", max: false, options: { maxMode: true, picked: BASE_WINDOW } },
  { context: "1m", fast: "true", max: true, options: { maxMode: false, picked: "1m" }, marker: "absent" },
  { context: "1m", fast: "true", max: false, options: { maxMode: true, picked: "1m" }, marker: false },
]

it.each(scenarios)("sends cached selection $context fast=$fast max=$max through startSession", async (scenario) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-model-run-"))
  try {
    const parameters = (context: string, fast: boolean) => [
      { id: "context", value: context },
      { id: "reasoning_effort", value: "high" },
      { id: "fast", value: String(fast) },
    ]
    const maxContext = scenario.context === "1m" ? "1m" : MAX_WINDOW
    const models = mapAvailableModelsResponse({ models: [{ name: MODEL, variants:
      [BASE_WINDOW, maxContext].flatMap((context) => [false, true].map((fast) => ({
        parameterValues: parameters(context, fast),
        ...(scenario.marker === "absent" ? {} : { isMaxMode: scenario.marker ?? context === maxContext }),
        isDefaultNonMaxConfig: context === BASE_WINDOW && fast,
        isDefaultMaxConfig: context === maxContext && fast,
      }))),
    }] })
    await writeCache(directory, { models, fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
    cacheHttp2SessionForTests(origin, client)
    const model = createCursor({ name: "cursor", accessToken: "example-token", cacheDir: directory, agentBaseURL: origin })
      .languageModel(MODEL)
    const { picked, ...hints } = scenario.options
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      providerOptions: { cursor: {
        ...hints,
        ...(picked ? { [CURSOR_VARIANT_PARAMETERS_KEY]: parameters(picked, true) } : {}),
      } },
    })
    const reader = hostReader(stream)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      expect(value.type).not.toBe("error")
    }
    expect(requests).toHaveLength(1)
    expect(requests[0]?.requested_model).toMatchObject({
      model_id: MODEL, max_mode: scenario.max,
      parameters: parameters(scenario.context, scenario.fast === "true"),
    })
  } finally {
    await settleRunSavesForTests()
    sessionManager.dispose()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

for (const host of ["classic", "modern"] as const) {
  it.each(["__proto__", "constructor", "toString"])(`sends an escaped model and variant from the ${host} catalog (%s)`, async (wireId) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-escaped-model-run-"))
    const parameters = [{ id: "effort", value: "high" }]
    try {
      const models = mapAvailableModelsResponse({ models: [{ name: wireId, client_display_name: "Review fixture", variants: [
        { displayName: "Low", isDefaultNonMaxConfig: true, parameterValues: [{ id: "effort", value: "low" }] },
        { displayName: "__proto__", parameterValues: parameters },
      ] }] })
      const id = `${wireId}-cursor`
      const classic = modelsToConfig(models)[id]
      const modern = modelsToCatalogModelMap(models)[id]!
      const settings = host === "classic" ? classic.variants["__proto__ Variant"]
        : modern.variants.find((variant) => variant.id === "__proto__ Variant")?.settings
      expect(settings?.[CURSOR_VARIANT_PARAMETERS_KEY]).toEqual(parameters)
      await writeCache(directory, { models, fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
      cacheHttp2SessionForTests(origin, client)
      const model = createCursor({ name: "cursor", accessToken: "example-token", cacheDir: directory, agentBaseURL: origin })
        .languageModel(host === "classic" ? id : modern.modelID)
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        providerOptions: { cursor: { ...(host === "classic" ? classic.options : modern.settings), ...settings } },
      })
      const reader = hostReader(stream)
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        expect(value.type).not.toBe("error")
      }
      expect(requests).toHaveLength(1)
      expect(requests[0]?.requested_model).toMatchObject({ model_id: wireId, parameters })
    } finally {
      await settleRunSavesForTests()
      sessionManager.dispose()
      await fs.rm(directory, { recursive: true, force: true })
    }
  })

  const selections = [false, true].flatMap((fast) => [
    { fast, id: `High ${MAX_WINDOW}` },
    ...(host === "modern" ? [{ fast, id: `high-${MAX_WINDOW}` }] : []),
  ])
  it.each(selections)(`sends $id from the ${host} base/Fast catalog (fast=$fast)`, async ({ fast, id: variantId }) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-saved-variant-run-"))
    const parameters = (context: string, speed: boolean) => [
      { id: "context", value: context },
      { id: "reasoning_effort", value: "high" },
      { id: "fast", value: String(speed) },
    ]
    const label = (context: string, speed: boolean) => `${MODEL} High ${speed ? "Fast " : ""}${context}`
    try {
      const models = mapAvailableModelsResponse({ models: [{ name: MODEL,
        client_display_name: MODEL,
        variants:
        [BASE_WINDOW, MAX_WINDOW].flatMap((context) => [false, true].map((speed) => ({
          displayName: label(context, speed), parameterValues: parameters(context, speed),
          isMaxMode: context === MAX_WINDOW, isDefaultNonMaxConfig: context === BASE_WINDOW,
          isDefaultMaxConfig: context === MAX_WINDOW,
        }))),
      }] })
      const id = `${MODEL}${fast ? "-fast" : ""}`
      const classic = modelsToConfig(models)[id]
      const modern = modelsToCatalogModelMap(models)[id]!
      const displayId = shortVariantAliases(modern.variants, modern.limit.context).get(variantId) ?? variantId
      const settings = host === "classic"
        ? classic.variants[variantId]
        : modern.variants.find((variant) => variant.id === displayId)?.settings
      expect(settings?.[CURSOR_VARIANT_PARAMETERS_KEY]).toEqual(parameters(MAX_WINDOW, fast))
      await writeCache(directory, { models, fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
      cacheHttp2SessionForTests(origin, client)
      const model = createCursor({ name: "cursor", accessToken: "example-token", cacheDir: directory, agentBaseURL: origin })
        .languageModel(host === "classic" ? id : modern.modelID)
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        providerOptions: { cursor: {
          ...(host === "classic" ? classic.options : modern.settings), ...settings,
        } },
      })
      const reader = hostReader(stream)
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        expect(value.type).not.toBe("error")
      }
      expect(requests).toHaveLength(1)
      expect(requests[0]?.requested_model).toMatchObject({
        model_id: MODEL, max_mode: true, parameters: parameters(MAX_WINDOW, fast),
      })
    } finally {
      await settleRunSavesForTests()
      sessionManager.dispose()
      await fs.rm(directory, { recursive: true, force: true })
    }
  })

  it(`runs a pick from the ${host} catalog after Cursor added a context parameter to the model`, async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-widened-variant-run-"))
    const effort = (value: string) => ({ id: "reasoning_effort", value })
    const xhigh = [effort("xhigh")]
    try {
      const widen = "widen-model"
      const before = mapAvailableModelsResponse({ models: [{ name: widen, client_display_name: "Widen Model", variants: [
        { displayName: "Widen Model", isDefaultNonMaxConfig: true, parameterValues: [effort("medium")] },
        { displayName: "Widen Model Extra High", parameterValues: xhigh },
      ] }] })
      const classic = modelsToConfig(before)[widen]
      const modern = modelsToCatalogModelMap(before)[widen]!
      const settings = host === "classic"
        ? Object.values(classic.variants as Record<string, Record<string, unknown>>).find((variant) => Bun.deepEquals(variant[CURSOR_VARIANT_PARAMETERS_KEY], xhigh))
        : modern.variants.find((variant) => Bun.deepEquals(variant.settings?.[CURSOR_VARIANT_PARAMETERS_KEY], xhigh))?.settings
      expect(settings?.[CURSOR_VARIANT_PARAMETERS_KEY]).toEqual(xhigh)

      const after = mapAvailableModelsResponse({ models: [{ name: widen, variants:
        [BASE_WINDOW, "1m"].flatMap((context) => ["medium", "xhigh"].map((value) => ({
          parameterValues: [{ id: "context", value: context }, effort(value)],
          isMaxMode: context === "1m",
          isDefaultNonMaxConfig: context === BASE_WINDOW && value === "medium",
          isDefaultMaxConfig: context === "1m" && value === "medium",
        }))),
      }] })
      await writeCache(directory, { models: after, fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
      cacheHttp2SessionForTests(origin, client)
      const model = createCursor({ name: "cursor", accessToken: "example-token", cacheDir: directory, agentBaseURL: origin })
        .languageModel(host === "classic" ? widen : modern.modelID)
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        providerOptions: { cursor: { ...(host === "classic" ? classic.options : modern.settings), ...settings } },
      })
      const reader = hostReader(stream)
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        expect(value.type).not.toBe("error")
      }
      expect(requests).toHaveLength(1)
      expect(requests[0]?.requested_model).toMatchObject({
        model_id: widen, max_mode: false, parameters: [{ id: "context", value: BASE_WINDOW }, ...xhigh],
      })
    } finally {
      await settleRunSavesForTests()
      sessionManager.dispose()
      await fs.rm(directory, { recursive: true, force: true })
    }
  })
}

it.each<{ name: string; options: Record<string, JSONValue>; reason: string }>([
  { name: "a stale pick", options: { [CURSOR_VARIANT_PARAMETERS_KEY]: [{ id: "reasoning_effort", value: "max" }] }, reason: "is stale" },
  { name: "an effort hint the model lacks", options: { reasoningEffort: "xhigh" }, reason: "is not offered" },
  { name: "a variant OpenCode 1.x dropped", options: { [CURSOR_DROPPED_VARIANT_OPTION]: `${MODEL} Max` }, reason: "no longer offers" },
])("ends the turn on $name instead of running another variant", async ({ options, reason }) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-refused-variant-run-"))
  try {
    const models = mapAvailableModelsResponse({ models: [{ name: MODEL, variants: ["low", "high"].map((value) => ({
      parameterValues: [{ id: "reasoning_effort", value }], isDefaultNonMaxConfig: value === "low",
    })) }] })
    await writeCache(directory, { models, fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
    cacheHttp2SessionForTests(origin, client)
    const model = createCursor({ name: "cursor", accessToken: "example-token", cacheDir: directory, agentBaseURL: origin })
      .languageModel(MODEL)
    const error = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      providerOptions: { cursor: options },
    }).then(() => undefined, (failure: unknown) => failure)
    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({
      statusCode: 400, isRetryable: false, responseHeaders: { "x-should-retry": "false" },
      message: expect.stringContaining("pick a variant"),
      cause: expect.objectContaining({ name: "CursorVariantSelectionError", message: expect.stringContaining(reason) }),
    })
    expect(requests).toHaveLength(0)
  } finally {
    await settleRunSavesForTests()
    sessionManager.dispose()
    await fs.rm(directory, { recursive: true, force: true })
  }
})
