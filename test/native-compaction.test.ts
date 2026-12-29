/**
 * Native compaction through the real provider against a local HTTP/2 server
 * that plays Cursor's Run endpoint. Cursor summarizes its conversation with
 * `summarize_action` (Cursor CLI `/summarize`), answering as it did live
 * 2026-11-28: summary updates, a checkpoint, an empty `turn_ended`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test"
import crypto from "node:crypto"
import fs from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { heldTimers } from "./short-timers.js"
import { directoryLinkType } from "./platform.js"
import { pathToFileURL } from "node:url"
import { APICallError, type JSONValue, type LanguageModelV3CallOptions, type LanguageModelV3Prompt, type LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { billingLedger } from "../src/billing.js"
import { CursorLocalCancellationError } from "../src/errors.js"
import { createCursor, type CursorRetryOptions } from "../src/index.js"
import plugin from "../src/plugin-opencode2.js"
import { earlyRowToolCallId } from "../src/early-tool-rows.js"
import { hookPrompt as compactionPrompt } from "../src/opencode2/compaction-hook.js"
import { markCompactionSession } from "../src/compaction-marker.js"
import type { AISDKHooks, PluginContext, SessionCompaction } from "../src/opencode2/types.js"
import { CURSOR_WIRE_MODEL_ID_KEY } from "../src/models.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { encodePersistedHostNotes } from "../src/protocol/host-notes.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { sessionManager } from "../src/session.js"
import { anyMeasuredId, measuredFiller, measuredOverflowSystem, measuredPromptPads } from "./committed-metadata.js"
import {
  COMPACTION_CONTINUE_TEXT,
  COMPACTION_PENDING_CANCEL_REASON,
  compactionCallHistory,
  extractTrailingToolResults,
  HELD_RUN_SAVE_DELAY_MS,
  HISTORY_IMPORT_ACK,
  resetTurnStateForTests,
  restorePersistedHostNotes,
  settleRunSavesForTests,
  steerHostTurn,
} from "../src/language-model.js"
import { resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { resetTurnProvenanceForTests } from "../src/protocol/turn-provenance.js"
import { resetFrozenRequestContextsForTests } from "../src/context/frozen.js"
import {
  getPersistedConversation,
  persistConversation,
  resetConversationPersistenceForTests,
  setConversationPersistenceHookForTests,
} from "../src/protocol/conversation-persistence.js"
import { resetToolRequestsListedSeenForTests } from "../src/parallel-step.js"
import { getHostCacheDirOverride, setHostCacheDirOverride } from "../src/context/paths.js"
import {
  CURSOR_COMPACTION_CODE_OPTION,
  CURSOR_COMPACTION_FAILURE_OPTION,
  CURSOR_COMPACTION_HOOK_OPTION,
  CURSOR_COMPACTION_LATEST_ANSWER_OPTION,
  CURSOR_COMPACTION_OPTION,
  CURSOR_COMPACTION_PENDING_OPTION,
  CURSOR_COMPACTION_TOOL_RESULTS_OPTION,
  CURSOR_HISTORY_REWRITE_OPTION,
  CURSOR_HOST_AGENT_OPTION,
  CURSOR_SESSION_EDITS_DENIED_OPTION,
  CURSOR_SESSION_GENERATE_OPTION,
} from "../src/shared.js"
import { getActiveCursorMode, resetActiveCursorModesForTests, SESSION_EDITS_DENIED_REMINDER } from "../src/protocol/switch-mode.js"
import { resetHostAgentModeSwitchForTests, setHostAgentModeSwitch } from "../src/host-agent-mode.js"
import { getCheckpoint } from "../src/protocol/checkpoint.js"
import { decodeConversationTokenDetails } from "../src/protocol/token-details.js"
import { emptyLanguageModelV3Usage } from "../src/usage.js"
import { setSummarizeReadIdleMsForTests } from "../src/language-model.js"
import { setMinSummaryCharsForTests } from "../src/compaction-run.js"
import { notifyHostInterrupt } from "../src/host-interrupt.js"
import { setOfflineClockForTests } from "../src/offline.js"
import { noteHostHistoryRewrite, resetHostHistoryRewritesForTests } from "../src/host-history-rewrite.js"
import { CursorPlugin } from "../src/plugin.js"
import { hasLostRequest, peekLostRequest, rememberLostRequest, resetLostRequestsForTests } from "../src/lost-request.js"
import { recordEarlySteer, resetHostSteersForTests, serializeEarlySteers } from "../src/host-steer.js"
import { MAX_ACTIVE_CONVERSATION_BINDINGS, peekConversationId, sessionIdToUuid } from "../src/protocol/conversation-bind.js"
import { textBlock } from "../scripts/lib/cursor-frames.mjs"
import { seedText } from "./seed-text.js"
import { hostReader } from "./host-reader.js"
import { markShellCompletionSeen, trackNativeShellNotice } from "../src/shell-completion.js"
import { settles, waitUntil } from "./wait-until.js"

const MEASURED = anyMeasuredId()
const ORIGIN = "https://agentn.native-compaction-test.cursor.sh"
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const

type Run = {
  request: Record<string, any>
  authorization: string
  headers: http2.IncomingHttpHeaders
  received: Array<Record<string, any>>
  send: (message: Record<string, unknown>) => void
  raw: (bytes: Buffer) => void
  end: () => void
  fail: (error: Error) => void
}
let server: http2.Http2Server
let client: http2.ClientHttp2Session
let runs: Run[] = []
let script: (run: Run, message: Record<string, any>) => void = () => {}
/** The next streams stop reading their request: cut off, or ended with a Connect end-stream error. */
let cutUploads: Array<"reset" | "disconnect" | "end" | { code: string }> = []
let streams = 0
const savedProxy: Record<string, string | undefined> = {}

function frame(payload: Uint8Array): Buffer {
  const header = Buffer.alloc(5)
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

function rejectRun(run: Run, code: string, retryAfter?: { seconds: number }): void {
  const failure = frame(Buffer.from(JSON.stringify({ error: { code, retryAfter } })))
  failure[0] = 2
  run.raw(failure)
  run.end()
}

beforeAll(async () => {
  for (const key of PROXY_KEYS) {
    savedProxy[key] = process.env[key]
    delete process.env[key]
  }
  server = http2.createServer()
  server.on("stream", (stream, headers) => {
    stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
    stream.on("error", () => {})
    streams++
    const cut = cutUploads.shift()
    if (cut) {
      setTimeout(() => {
        if (stream.closed) return
        if (cut === "reset") return stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR)
        if (cut === "disconnect") return stream.session?.destroy()
        if (cut === "end") return stream.end()
        const failure = frame(Buffer.from(JSON.stringify({ error: { code: cut.code } })))
        failure[0] = 2
        stream.end(failure)
      }, 100)
      return
    }
    let pending = Buffer.alloc(0)
    let run: Run | undefined
    stream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const message = decodeMessage<Record<string, any>>("AgentClientMessage", decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }))
        pending = pending.subarray(5 + length)
        if (message.run_request) {
          run = {
            request: message.run_request,
            authorization: String(headers.authorization ?? ""),
            headers,
            received: [],
            send: (value) => { if (!stream.closed) stream.write(frame(encodeMessage("AgentServerMessage", value))) },
            raw: (bytes) => { if (!stream.closed) stream.write(bytes) },
            end: () => { if (!stream.closed) stream.end() },
            fail: (error) => { if (!stream.closed) stream.destroy(error) },
          }
          runs.push(run)
        } else {
          run?.received.push(message)
        }
        if (run) script(run, message)
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address() as net.AddressInfo
  client = http2.connect(`http://127.0.0.1:${address.port}`)
  await new Promise<void>((resolve, reject) => {
    client.once("connect", () => resolve())
    client.once("error", reject)
  })
})

afterAll(async () => {
  closeCachedHttp2SessionsForTests()
  client?.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) {
    if (savedProxy[key] === undefined) delete process.env[key]
    else process.env[key] = savedProxy[key]
  }
})

let previousCache: string | undefined
let root = ""

async function ensureClient(): Promise<void> {
  if (!client || client.closed || client.destroyed) {
    const address = server.address() as net.AddressInfo
    client = http2.connect(`http://127.0.0.1:${address.port}`)
    await new Promise<void>((resolve, reject) => {
      client.once("connect", () => resolve())
      client.once("error", reject)
    })
  }
  cacheHttp2SessionForTests(ORIGIN, client)
}

beforeEach(async () => {
  previousCache = getHostCacheDirOverride()
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-native-compaction-"))
  // Fixtures use short placeholder summaries; the degenerate-summary tests restore the floor.
  setMinSummaryCharsForTests(1)
  await ensureClient()
})

afterEach(async () => {
  setMinSummaryCharsForTests()
  setOfflineClockForTests(undefined)
  sessionManager.dispose()
  await settleRunSavesForTests()
  setHostCacheDirOverride(previousCache)
  resetTurnStateForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
  resetToolRequestsListedSeenForTests()
  resetLostRequestsForTests()
  resetHostHistoryRewritesForTests()
  resetHostSteersForTests()
  resetActiveCursorModesForTests()
  resetHostAgentModeSwitchForTests()
  fs.rmSync(root, { recursive: true, force: true })
  runs = []
  script = () => {}
  cutUploads = []
  streams = 0
})

const checkpoint = (n: number) => Uint8Array.from([0x2a, 5, 8, 42, 16, 0x80, n])
const user = (text: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string): LanguageModelV3Prompt[number] => ({ role: "assistant", content: [{ type: "text", text }] })
const tools = [{ type: "function" as const, name: "bash", description: "Run a shell command", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]
const SESSION = "ses_native_compaction"

function model(retry?: CursorRetryOptions) {
  return createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root, retry })
    .languageModel("composer-2.5")
}

async function read(options: Partial<LanguageModelV3CallOptions>, sessionId = SESSION, language = model()): Promise<LanguageModelV3StreamPart[]> {
  const { stream } = await language.doStream({
    headers: { "x-opencode-session-id": sessionId },
    ...options,
  } as LanguageModelV3CallOptions)
  const parts: LanguageModelV3StreamPart[] = []
  const reader = hostReader(stream)
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return parts
    parts.push(value)
  }
}
/**
 * The host stops the session after every call made so far. A Stop in the same
 * millisecond as a request counts as before it (`requestedAt < at`), and a
 * local exchange can fit in one millisecond, so wait for the clock to move on.
 */
async function stopAfterEarlierCalls(sessionId = SESSION): Promise<void> {
  const seen = Date.now()
  while (Date.now() <= seen) await Bun.sleep(1)
  await notifyHostInterrupt(sessionId, "user")
}
const textOf = (parts: LanguageModelV3StreamPart[]) => parts.map((part) => part.type === "text-delta" ? part.delta : "").join("")
const compaction = (prompt: LanguageModelV3Prompt, extra: Record<string, unknown> = {}, sessionId = SESSION) =>
  read({ prompt, tools: [], providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true, ...extra } } }, sessionId)

/** Cursor's answer: an ordinary turn, or a summary for `summarize_action`. */
function answer(run: Run, message: Record<string, any>, summaryText = "CURSOR SUMMARY"): void {
  if (!message.run_request) return
  if (message.run_request.action.summarize_action) {
    run.send({ interaction_update: { summary_started: {} } })
    run.send({ interaction_update: { summary: { summary: summaryText } } })
    run.send({ interaction_update: { summary_completed: {} } })
    run.send({ conversation_checkpoint_update: checkpoint(90 + runs.length) })
    run.send({ interaction_update: { turn_ended: {} } })
    run.end()
    return
  }
  run.send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
  run.send({ conversation_checkpoint_update: checkpoint(runs.length) })
  run.send({ interaction_update: { turn_ended: {} } })
  run.end()
}

/** The first Run waits on a shell call; once it gets a result it ends its turn (or just closes). */
const heldFirst = (opts: { endsWithoutTurnEnded?: boolean; checkpointBeforeCompletion?: boolean } = {}) => (run: Run, message: Record<string, any>) => {
  if (runs.indexOf(run) === 0) {
    if (message.run_request) {
      run.send({ conversation_checkpoint_update: checkpoint(1) })
      run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
    } else if (message.exec_client_message) {
      if (!opts.endsWithoutTurnEnded) {
        const checkpointUpdate = { conversation_checkpoint_update: checkpoint(2) }
        if (opts.checkpointBeforeCompletion) run.send(checkpointUpdate)
        run.send({ interaction_update: { tool_call_completed: {
          call_id: "call-make", tool_call: { shell_tool_call: { args: { command: "make" } } },
        } } })
        if (!opts.checkpointBeforeCompletion) run.send(checkpointUpdate)
        run.send({ interaction_update: { turn_ended: {} } })
      }
      run.end()
    }
    return
  }
  answer(run, message)
}

/** Cursor ends a Run without ending its turn while the host runs a tool, and the provider has seen it. */
async function loseHeldRun(run: Run): Promise<void> {
  const held = sessionManager.findOpenByOpenCodeSessionId(SESSION)!
  run.end()
  await waitUntil(() => held.closed)
}

/**
 * Set up the 2.x plugin without a model list. It asks for one again every 3 s
 * once it is connected, which a slow machine reaches within a test.
 */
async function setupWithoutModels(ctx: PluginContext): Promise<() => Promise<void>> {
  const fetching = spyOn(globalThis, "fetch").mockImplementation((async () =>
    new Response("unavailable", { status: 503 })) as unknown as typeof fetch)
  const cleanup = await plugin.setup(ctx)
  return async () => {
    try { await cleanup?.() } finally { fetching.mockRestore() }
  }
}

const summaryCopy = () => user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")

describe("native compaction", () => {
  it.each([false, true])("summarizes in place and continues on the summary checkpoint (idle eviction: %s)", async evict => {
    using idle = heldTimers(ms => ms === 900_000)
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    if (evict) {
      idle.elapse()
      expect(getCheckpoint(runs[0]!.request.conversation_id)).toBeUndefined()
    }
    const parts = await compaction([user("<conversation>\n[User]: Hello\n</conversation>\n\nSummarize.")])
    expect(textOf(parts)).toBe("CURSOR SUMMARY")
    const finish = parts.find((part) => part.type === "finish")
    expect(finish?.type === "finish" && finish.providerMetadata?.cursor?.compactionMode).toBe("live")

    const summarize = runs[1]!.request
    expect(summarize.action.summarize_action).toEqual({})
    expect(summarize.action.user_message_action).toBeUndefined()
    expect(summarize.conversation_id).toBe(runs[0]!.request.conversation_id)
    expect(Array.from(summarize.conversation_state)).toEqual(Array.from(checkpoint(1)))
    // Cursor asks for the request context; the Run carries none of its own.
    expect(summarize.action.user_message_action?.request_context).toBeUndefined()

    if (evict) {
      idle.elapse()
      expect(getCheckpoint(summarize.conversation_id)).toBeUndefined()
    }
    // OpenCode 1.x after a compaction that kept no tail: its request, the summary, the next message.
    await read({ prompt: [user("What did we do so far?"), assistant("CURSOR SUMMARY"), user("Next")], tools })
    const next = runs[2]!.request
    expect(next.conversation_id).toBe(runs[0]!.request.conversation_id)
    expect(Array.from(next.conversation_state)).toEqual(Array.from(checkpoint(92)))
    expect(next.action.user_message_action.prepend_user_messages ?? []).toEqual([])
    expect(next.action.user_message_action.user_message.text).toContain("Next")
  })

  it.each([false, true])("uses the current OpenCode 2 compaction variant (held Run and prior language hook: %s)", async (held) => {
    script = held ? heldFirst() : (run, message) => answer(run, message)
    const parts = await read({ prompt: [user("Hello")], tools })
    const call = parts.find((part) => part.type === "tool-call")

    const registration = async () => ({ dispose: async () => {} })
    const reload = async () => {}
    let compact: ((event: SessionCompaction) => void | Promise<void>) | undefined
    let resolveLanguage: ((event: AISDKHooks["language"]) => void | Promise<void>) | undefined
    let connected = false
    const ctx = {
      aisdk: {
        hook: async (name, callback) => {
          if (name === "language") resolveLanguage = callback as typeof resolveLanguage
          return registration()
        },
      },
      event: { subscribe: () => undefined },
      location: { directory: root },
      integration: {
        transform: registration,
        reload,
        connection: {
          active: async () => connected ? { type: "credential", id: "fake-account", label: "Cursor" } : undefined,
          resolve: async () => ({ type: "key", key: "fake-compaction-token" }),
        },
      },
      provider: {
        transform: registration,
        reload,
        get: async ({ providerID }) => {
          expect(providerID).toBe("cursor")
          return { data: {
            settings: { agentBaseURL: ORIGIN },
            headers: { authorization: "Bearer stale-token", "x-model-route": "provider" },
          } }
        },
      },
      model: {
        list: async () => ({ data: [{
          id: "composer-long",
          providerID: "cursor",
          modelID: "composer-2.5",
          limit: { context: 1_000_000, output: 32_000 },
          settings: { reasoningEffort: "low" },
          headers: { "X-Model-Route": "model" },
          variants: [{
            id: "high",
            settings: { reasoningEffort: "high", maxMode: true },
            headers: { "x-model-route": "variant" },
          }],
        }] }),
      },
      session: {
        hook: async (name, callback) => {
          if (name === "compaction") compact = callback as typeof compact
          return registration()
        },
        get: async ({ sessionID }) => ({ id: sessionID, location: { directory: root } }),
      },
      tool: { transform: registration, hook: registration, reload },
    } satisfies PluginContext
    const cleanup = await setupWithoutModels(ctx)
    try {
      connected = true
      const event: SessionCompaction = {
        sessionID: SESSION,
        agent: "compaction",
        model: { id: "composer-long", providerID: "cursor", variant: "high" },
        system: [],
        messages: [user("Hello"), assistant("Cursor answer")],
        tools: {},
      }
      if (!compact || !resolveLanguage) throw new Error("Missing plugin hooks")
      if (held) {
        if (!call) throw new Error("Missing held tool call")
        await resolveLanguage({
          model: { ...event.model, modelID: "composer-2.5" },
          sdk: {},
          options: {},
          // A different variant's SDK resolved last and its endpoint is no longer usable.
          language: { doStream: async () => { throw new Error("stale model") } },
        })
        event.messages = [
          { id: "user", ...user("Hello") },
          { id: "assistant", role: "assistant", content: [
            { type: "tool-call", id: call.toolCallId, name: call.toolName, input: { command: "make" } },
          ] },
          { role: "tool", content: [
            { type: "tool-result", id: call.toolCallId, name: call.toolName, result: { type: "text", value: "built once" } },
          ] },
        ]
        Object.assign(ctx.session, {
          context: async () => [{ id: "assistant", type: "assistant", model: event.model, tokens: { input: 1 } }],
        })
      }
      await compact(event)
      expect(event.result).toEqual({ summary: "CURSOR SUMMARY" })
      expect(runs).toHaveLength(2)
      const { request, authorization, headers } = runs[1]!
      expect(authorization).toBe("Bearer fake-compaction-token")
      expect(headers["x-model-route"]).toBe("variant")
      expect(request.action).toEqual({ summarize_action: {} })
      expect(request.conversation_id).toBe(runs[0]!.request.conversation_id)
      expect(request.conversation_state).toEqual(checkpoint(held ? 2 : 1))
      if (held) {
        const results = runs[0]!.received.filter((message) => message.exec_client_message)
        expect(results).toHaveLength(1)
        expect(JSON.stringify(results[0])).toContain("built once")
      }
      expect(request.requested_model).toMatchObject({
        model_id: "composer-2.5",
        max_mode: true,
        parameters: [{ id: "effort", value: "high" }],
      })

      const stale: SessionCompaction = { ...event, model: { ...event.model, variant: "removed" } }
      await compact(stale)
      expect(stale.options?.[CURSOR_COMPACTION_HOOK_OPTION]).toBe("failed")
      expect(stale.options?.[CURSOR_COMPACTION_FAILURE_OPTION]).toBe("model-resolution")
      await expect(compaction([user("Summarize")], stale.options)).rejects.toMatchObject({
        message: "Cursor compaction could not resolve the selected model and variant",
        isRetryable: false,
        responseHeaders: { "x-should-retry": "false" },
      })
      expect(runs).toHaveLength(2)

      markCompactionSession(SESSION, false)
      await read({ prompt: [summaryCopy(), user("Next")], tools })
      expect(runs[2]!.request.conversation_id).toBe(request.conversation_id)
      expect(runs[2]!.request.conversation_state).toEqual(checkpoint(92))
      expect(runs[2]!.request.action.user_message_action.user_message.text).not.toContain("CURSOR SUMMARY")

      script = (run, message) => {
        if (message.run_request?.action.summarize_action) rejectRun(run, "invalid_argument")
        else answer(run, message)
      }
      const failed: SessionCompaction = {
        ...event,
        messages: [summaryCopy(), user("Next"), { id: "assistant", ...assistant("Cursor answer") }],
        result: undefined,
        options: {},
      }
      const preserved = getCheckpoint(request.conversation_id)
      await compact(failed)
      expect(failed.options?.[CURSOR_COMPACTION_FAILURE_OPTION]).toBe("summary-run")
      await expect(compaction([user("Summarize")], failed.options)).rejects.toMatchObject({
        message: "Cursor compaction could not complete its summary Run (invalid_argument)",
        isRetryable: false,
        responseHeaders: { "x-should-retry": "false" },
      })
      expect(getCheckpoint(request.conversation_id)).toBe(preserved)
      expect(runs).toHaveLength(4)
    } finally {
      markCompactionSession(SESSION, false)
      await cleanup()
    }
  })

  it("re-sends chronological instruction updates on the next turn after an in-place summary", async () => {
    const system = (text: string): LanguageModelV3Prompt[number] => ({ role: "system", content: text })
    script = (run, message) => answer(run, message)
    await read({
      prompt: [system("You are build."), user("Hello")],
      tools,
      providerOptions: { cursor: { [CURSOR_HOST_AGENT_OPTION]: "build" } },
    })
    await read({
      prompt: [system("You are plan. No edits."), user("Switch")],
      tools,
      providerOptions: { cursor: { [CURSOR_HOST_AGENT_OPTION]: "plan" } },
    })
    const switched = runs[1]!.request.action.user_message_action.user_message.text as string
    expect(switched).toContain("Host primary agent is now \"plan\"")
    expect(switched).toContain("You are plan. No edits.")

    expect(textOf(await compaction([user("Summarize.")]))).toBe("CURSOR SUMMARY")
    expect(runs[2]!.request.action.summarize_action).toEqual({})

    await read({
      prompt: [
        system("You are plan. No edits."),
        user("Hello"), assistant("Cursor answer"),
        user("Switch"), assistant("ok"),
        user("Summarize."), assistant("CURSOR SUMMARY"),
        user("Next"),
      ],
      tools,
      providerOptions: { cursor: { [CURSOR_HOST_AGENT_OPTION]: "plan" } },
    })
    const after = runs[3]!.request.action.user_message_action.user_message.text as string
    expect(after).toContain("Next")
    expect(after).toContain("Host primary agent is now \"plan\"")
    expect(after).toContain("You are plan. No edits.")
    expect(JSON.stringify(runs[3]!.request.action.user_message_action.request_context.rules ?? []))
      .toContain("You are build.")
  })

  it("answers Cursor's request_context_args exec on the summarize Run with the conversation's RequestContext", async () => {
    script = (run, message) => {
      if (message.run_request?.action.summarize_action) {
        run.send({ exec_server_message: { id: 3, request_context_args: {} } })
        return
      }
      if (message.exec_client_message?.request_context_result) {
        answer(run, { run_request: { action: { summarize_action: {} } } })
        return
      }
      answer(run, message)
    }
    await read({ prompt: [user("Hello")], tools })
    expect(textOf(await compaction([user("Summarize.")]))).toBe("CURSOR SUMMARY")
    const reply = runs[1]!.received.find((message) => message.exec_client_message)!.exec_client_message
    expect(reply.id).toBe(3)
    expect(reply.request_context_result.success.request_context).toEqual(runs[0]!.request.action.user_message_action.request_context)
  })

  it("fails a host model call after the 2.x hook declined, without opening a Run", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const failure = await read({
      prompt: [user("Summarize.")], tools: [],
      providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "declined" } },
    }).then(() => undefined, (error: unknown) => error)
    expect(APICallError.isInstance(failure)).toBe(true)
    const error = failure as APICallError
    // Final, not payload-too-large and not an overflow: OpenCode neither shrinks nor retries.
    expect(error.statusCode).toBe(400)
    expect(error.responseHeaders?.["x-should-retry"]).toBe("false")
    expect(error.message).not.toMatch(/too long|too large|context/i)
    expect(runs).toHaveLength(1)
  })

  it("names a refused history import in the saved 2.x compaction error, without the provider's detail", async () => {
    // Independent ErrorDetails wire bytes: { error: 13, details { title, detail, is_retryable: false } }.
    const title = Buffer.from("Request blocked by Anthropic")
    const detail = Buffer.from("private provider detail")
    const body = [10, title.length, ...title, 18, detail.length, ...detail, 32, 0]
    const value = Buffer.from([8, 13, 18, body.length, ...body]).toString("base64")
    script = (run, message) => {
      if (!message.run_request) return
      const end = frame(Buffer.from(JSON.stringify({ error: { code: "invalid_argument", message: "Error",
        details: [{ type: "aiserver.v1.ErrorDetails", value }] } })))
      end[0] = 2
      run.raw(end)
      run.end()
    }
    const registration = async () => ({ dispose: async () => {} })
    const reload = async () => {}
    let compact: ((event: SessionCompaction) => void | Promise<void>) | undefined
    let connected = false
    const ctx = {
      aisdk: {
        hook: async () => registration(),
      },
      event: { subscribe: () => undefined },
      location: { directory: root },
      integration: {
        transform: registration,
        reload,
        connection: {
          active: async () => connected ? { type: "credential", id: "fake-account", label: "Cursor" } : undefined,
          resolve: async () => ({ type: "key", key: "fake-compaction-token" }),
        },
      },
      provider: {
        transform: registration,
        reload,
        get: async ({ providerID }) => {
          expect(providerID).toBe("cursor")
          return { data: {
            settings: { agentBaseURL: ORIGIN },
            headers: { authorization: "Bearer stale-token", "x-model-route": "provider" },
          } }
        },
      },
      model: {
        list: async () => ({ data: [{
          id: "composer-long",
          providerID: "cursor",
          modelID: "composer-2.5",
          limit: { context: 1_000_000, output: 32_000 },
          settings: { reasoningEffort: "low" },
          headers: { "X-Model-Route": "model" },
          variants: [{
            id: "high",
            settings: { reasoningEffort: "high", maxMode: true },
            headers: { "x-model-route": "variant" },
          }],
        }] }),
      },
      session: {
        hook: async (name, callback) => {
          if (name === "compaction") compact = callback as typeof compact
          return registration()
        },
        get: async ({ sessionID }) => ({ id: sessionID, location: { directory: root } }),
      },
      tool: { transform: registration, hook: registration, reload },
    } satisfies PluginContext
    // The plugin resolves the host cache root at setup: point it at this test's
    // dir first, the way `read` does through `createCursor({ cacheDir })`.
    model()
    const cleanup = await setupWithoutModels(ctx)
    const sessionId = "ses_import_refusal"
    try {
      connected = true
      if (!compact) throw new Error("Missing plugin compaction hook")
      // Synthetic history from another provider; this session has no Cursor checkpoint.
      const event: SessionCompaction = {
        sessionID: sessionId,
        agent: "compaction",
        model: { id: "composer-long", providerID: "cursor", variant: "high" },
        system: [],
        messages: [user("Earlier request"), assistant("Another model's answer")],
        tools: {},
      }
      await compact(event)
      expect(event.result).toBeUndefined()
      expect(event.options?.[CURSOR_COMPACTION_HOOK_OPTION]).toBe("failed")
      expect(event.options?.[CURSOR_COMPACTION_FAILURE_OPTION]).toBe("history-import")
      expect(event.options?.[CURSOR_COMPACTION_CODE_OPTION]).toBe("anthropic-policy")
      // Only the fixed refusal crosses the hook boundary: never the provider's raw detail.
      expect(JSON.stringify(event.options)).not.toContain("private provider detail")
      // The host records the failed step and the refusal; OpenCode neither shrinks nor retries.
      const failure = await compaction([user("Summarize.")], event.options ?? {}, sessionId)
        .then(() => undefined, (error: unknown) => error)
      expect(APICallError.isInstance(failure)).toBe(true)
      const error = failure as APICallError
      expect(error.statusCode).toBe(400)
      expect(error.isRetryable).toBe(false)
      expect(error.responseHeaders?.["x-should-retry"]).toBe("false")
      expect(JSON.parse(String(error.responseBody))).toEqual({ error: {
        message: "Cursor compaction could not import the session history (invalid_argument). Request blocked by Anthropic under its usage policy.",
      } })
      expect(String(error.responseBody)).not.toContain("private provider detail")
      // One import attempt, no summary Run and no retry of the refused request.
      expect(runs).toHaveLength(1)
      expect(runs[0]!.request.action.summarize_action).toBeUndefined()
    } finally {
      markCompactionSession(sessionId, false)
      await cleanup()
    }
  })

  it.each([
    { type: "error", value: "edit refused", status: "error", text: "" },
    { type: "text", value: "edit completed", status: "completed", text: "Done." },
  ])("imports a hosted edit result once without treating it as a pending exec ($status)", async ({ type, value, status, text }) => {
    script = (run, message) => answer(run, message, "IMPORTED SUMMARY")
    const row = { id: earlyRowToolCallId("session", "first"), name: "edit", providerExecuted: true }
    const prompt = compactionPrompt([], [user("Apply the edit"), { role: "assistant", content: [
      { ...row, type: "tool-call", input: {} },
      { ...row, type: "tool-result", result: { type, value } },
      { type: "text", text },
    ] }])
    expect(extractTrailingToolResults(prompt)).toEqual([])
    const options = { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }
    expect(textOf(await compaction(prompt, options))).toBe("IMPORTED SUMMARY")
    expect(runs).toHaveLength(2)
    const seed = seedText(runs[0]!.request.action.user_message_action)
    expect(seed.split(value)).toHaveLength(2)
    expect(seed).toContain(`"status":"${status}"`)
    if (text) expect(seed).toContain(text)
    expect(runs[1]!.request.action.summarize_action).toEqual({})
    await compaction(prompt, options)
    expect(runs).toHaveLength(3)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
  })

  it("imports history Cursor does not hold as earlier turns, then summarizes that conversation", async () => {
    script = (run, message) => answer(run, message, "IMPORTED SUMMARY")
    const prompt = [user(
      "Here is the conversation so far:\n\n<conversation>\n[User]: Build the parser\n[Assistant]: Done: parser.ts\n\n" +
      "[User]: Add tests\n[Assistant]: Added parser.test.ts\n</conversation>\n\n" +
      "Create a new anchored summary from the conversation history in the <conversation> tags above.\n## Objective",
    )]
    expect(textOf(await compaction(prompt))).toBe("IMPORTED SUMMARY")
    expect(runs).toHaveLength(2)
    const imported = runs[0]!.request.action.user_message_action
    expect(imported.user_message.text).toBe(HISTORY_IMPORT_ACK)
    const parts = (imported.prepend_user_messages as Array<{ text: string }>).map((part) => part.text)
    expect(parts).toHaveLength(2)
    expect(parts[0]).toContain("[User]: Build the parser")
    expect(parts[1]).toContain("[User]: Add tests")
    // The host's own summary instructions stay out of the import.
    expect(seedText(imported)).not.toContain("anchored summary")
    expect(runs[1]!.request.action.summarize_action).toEqual({})
    expect(runs[1]!.request.conversation_id).toBe(runs[0]!.request.conversation_id)
  })

  it("ends a held turn with OpenCode 1.x's step results, then summarizes the conversation in place once", async () => {
    script = heldFirst()
    const first = await read({ prompt: [user("Run make")], tools })
    const call = first.find((part) => part.type === "tool-call")
    expect(call?.type).toBe("tool-call")
    const liveId = runs[0]!.request.conversation_id

    // OpenCode 1.x compacts mid-turn; its plugin read the step's result from the session.
    const results = [{ toolCallId: call!.type === "tool-call" ? call!.toolCallId : "", toolName: "bash",
      output: { type: "text", value: "make: all targets built" } }]
    const summary = await compaction([user("<conversation>\n[User]: Run make\n</conversation>\n\nSummarize.")],
      { [CURSOR_COMPACTION_TOOL_RESULTS_OPTION]: results })
    expect(textOf(summary)).toBe("CURSOR SUMMARY")
    expect(JSON.stringify(runs[0]!.received.find((message) => message.exec_client_message))).toContain("make: all targets built")
    // One summary, in place, on the checkpoint of the ended turn.
    expect(runs).toHaveLength(2)
    const summarize = runs[1]!.request
    expect(summarize.action.summarize_action).toEqual({})
    expect(summarize.conversation_id).toBe(liveId)
    expect(Array.from(summarize.conversation_state)).toEqual(Array.from(checkpoint(2)))

    // OpenCode 1.x continues with a synthetic user message, on the summary's checkpoint.
    await read({ prompt: [user("Summarize."), assistant("CURSOR SUMMARY"), user("Continue if you have next steps.")], tools })
    const next = runs[2]!.request
    expect(next.conversation_id).toBe(liveId)
    expect(Array.from(next.conversation_state)).toEqual(Array.from(checkpoint(92)))
    expect(next.action.user_message_action.user_message.text).toContain("Continue if you have next steps.")
  })

  it("cancels a pending exec without a result, saying the tool may have run", async () => {
    script = heldFirst()
    await read({ prompt: [user("Run make")], tools })
    expect(textOf(await compaction([user("Summarize.")]))).toBe("CURSOR SUMMARY")
    const delivered = JSON.stringify(runs[0]!.received.find((message) => message.exec_client_message))
    expect(delivered).toContain(COMPACTION_PENDING_CANCEL_REASON.slice(0, 40))
    expect(runs[1]!.request.action.summarize_action).toEqual({})
  })

  it("ends a held turn with the 2.x hook's results; the next Run leaves out OpenCode's copy of the summary", async () => {
    script = heldFirst()
    const first = await read({ prompt: [user("Run make")], tools })
    const call = first.find((part) => part.type === "tool-call")
    const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
    const liveId = runs[0]!.request.conversation_id
    const hookPrompt: LanguageModelV3Prompt = [
      user("Run make"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "built by 2.x" } }] },
    ]
    expect(textOf(await compaction(hookPrompt, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }))).toBe("CURSOR SUMMARY")
    expect(JSON.stringify(runs[0]!.received.find((message) => message.exec_client_message))).toContain("built by 2.x")
    expect(runs[1]!.request.action.summarize_action).toEqual({})

    // OpenCode 2.4 opens its next request with the summary as a user message
    // (upstream `session/runner/to-llm-message.ts`), and nothing after it mid-turn.
    const carrier = user("<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n\n" +
      "<summary>\nCURSOR SUMMARY\n</summary>\n\n<recent-context>\n[User]: Run make\n</recent-context>\n</conversation-checkpoint>")
    await read({ prompt: [carrier], tools })
    const next = runs[2]!.request
    expect(next.conversation_id).toBe(liveId)
    expect(Array.from(next.conversation_state)).toEqual(Array.from(checkpoint(92)))
    expect(next.action.user_message_action.user_message.text).toContain(COMPACTION_CONTINUE_TEXT)
    expect(next.action.user_message_action.user_message.text).not.toContain("CURSOR SUMMARY")
    expect(next.action.user_message_action.user_message.text).toContain("<recent-context>\n[User]: Run make\n</recent-context>")

    // Only that first Run: a later request carries the summary as history again.
    await read({ prompt: [carrier, assistant("Cursor answer"), user("Next")], tools })
    expect(runs[3]!.request.action.user_message_action.user_message.text).toContain("Next")
  })

  // OpenCode 2.6.7 `session/runner/to-llm-message.ts`: the kept messages and the
  // lists are in the summary's message only, and the lists are newer than the summary.
  const NOTES = "<subagents> lists this session's direct subagent sessions, with their status when this checkpoint was written. "
    + "Where the summary and this list disagree, the list is newer."
  const KEPT = "<recent-context>\n[Assistant tool call]: subagent({\"description\":\"Map 0.11.0\"})\n[Tool result]: working in the background\n</recent-context>"
  const LISTS = "<subagents>\n- ses_child (running): Map 0.11.0\n</subagents>"
  const fullCopy = (...rest: string[]) => user([
    "<conversation-checkpoint>",
    `The following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions. ${NOTES}`,
    "", "<summary>\nCURSOR SUMMARY\n</summary>", ...rest.flatMap((block) => ["", block]), "</conversation-checkpoint>",
  ].join("\n"))
  const sent = (index: number) => runs[index]!.request.action.user_message_action.user_message.text as string

  it.each([
    ["mid-task", [] as LanguageModelV3Prompt, COMPACTION_CONTINUE_TEXT],
    ["before a new message", [user("Next")], "Next"],
  ])("sends what OpenCode 2 kept beside a summary Cursor holds, %s", async (_when, extra, request) => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    await read({ prompt: [fullCopy(KEPT, LISTS), ...extra], tools })
    expect(runs[2]!.request.conversation_id).toBe(runs[0]!.request.conversation_id)
    expect(sent(2)).toContain(`${KEPT}\n\n${LISTS}`)
    expect(sent(2)).toContain(NOTES)
    expect(sent(2)).not.toContain("CURSOR SUMMARY")
    // History first: the request stays the last thing the model reads.
    expect(sent(2).indexOf(request)).toBeGreaterThan(sent(2).indexOf("</conversation-checkpoint>"))

    await read({ prompt: [fullCopy(KEPT, LISTS), ...extra, assistant("Cursor answer"), user("Later")], tools })
    expect(sent(3)).toContain("Later")
    expect(sent(3)).not.toContain(LISTS)
  })

  it("sends the kept history again when the first Run on the summary fails, and never as the user's request", async () => {
    script = (run, message) => {
      if (runs.indexOf(run) === 2) {
        if (message.run_request) rejectRun(run, "invalid_argument")
        return
      }
      answer(run, message)
    }
    await read({ prompt: [user("Hello")], tools })
    await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    await read({ prompt: [fullCopy(KEPT, LISTS), user("Next")], tools }, SESSION, model({ maxAttempts: 1 })).catch(() => undefined)
    await read({ prompt: [fullCopy(KEPT, LISTS), user("Next")], tools })
    expect(sent(3).split(LISTS)).toHaveLength(2)
    expect(sent(3).split("Next")).toHaveLength(2)
  })

  it("sends the messages OpenCode 1.x kept after a summary Cursor holds", async () => {
    script = (run, message) => {
      if (runs.indexOf(run) !== 0) return answer(run, message)
      if (message.run_request) return heldFirst()(run, message)
      if (!message.exec_client_message) return
      run.send({ interaction_update: { tool_call_completed: {
        call_id: "call-make", tool_call: { shell_tool_call: { args: { command: "make" } } },
      } } })
      answer(run, { run_request: runs[0]!.request })
    }
    const call = (await read({ prompt: [user("Run make")], tools })).find((part) => part.type === "tool-call")
    const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
    // The empty result says nothing about the command that ran.
    const kept: LanguageModelV3Prompt = [
      user("Run make"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "" } }] },
    ]
    expect(textOf(await read({ prompt: kept, tools }))).toBe("Cursor answer")
    kept.push(assistant("Cursor answer"))
    await compaction([user("<conversation>\n[User]: Earlier\n</conversation>\n\nSummarize.")],
      { [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "cursor" })
    const command = (id: string, command: string) => ({ type: "tool-call" as const, toolCallId: id, toolName: "bash", input: { command } })
    const output = (id: string, type: "text" | "error-text", value: string) =>
      ({ type: "tool-result" as const, toolCallId: id, toolName: "bash", output: { type, value } })
    kept.unshift(
      { role: "tool", content: [output("earlier", "text", "EARLIER-CALL")] },
      { role: "system", content: "HOST-SYSTEM" },
      { role: "assistant", content: [{ type: "reasoning", text: "PRIVATE-THOUGHT" }, { type: "text", text: "Checking both." },
        command("lint", "make lint"), command("docs", "make docs"), command("stopped", "make stopped")] },
      { role: "tool", content: [output("docs", "error-text", "No rule"), output("lint", "text", "LINT")] },
    )
    const summaryRun = runs.length
    await read({ prompt: [user("What did we do so far?"), assistant("CURSOR SUMMARY"), ...kept, user("Continue if you have next steps")],
      tools, providerOptions: await classicTurn("cursor") })
    expect(runs[summaryRun]!.request.conversation_id).toBe(runs[0]!.request.conversation_id)
    const text = sent(summaryRun)
    expect(text).toContain([
      "<recent-context>",
      "[Tool result]: EARLIER-CALL",
      "",
      "[Assistant]: Checking both.",
      '[Assistant tool call]: bash({"command":"make lint"})',
      "[Tool result]: LINT",
      '[Assistant tool call]: bash({"command":"make docs"})',
      "[Tool error]: No rule",
      '[Assistant tool call]: bash({"command":"make stopped"})',
      "",
      "[User]: Run make",
      "",
      '[Assistant tool call]: bash({"command":"make"})',
      "[Tool result]: ",
      "",
      "[Assistant]: Cursor answer",
      "</recent-context>",
    ].join("\n"))
    expect(text).not.toContain("CURSOR SUMMARY")
    expect(text.indexOf("Continue if you have next steps")).toBeGreaterThan(text.indexOf("</recent-context>"))
  })

  it("keeps a new message after OpenCode 2's summary copy on an idle compaction", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    expect(textOf(await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })))
      .toBe("CURSOR SUMMARY")
    await read({ prompt: [user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>"), user("Next")], tools })
    const text = runs[2]!.request.action.user_message_action.user_message.text as string
    expect(text).toContain("Next")
    expect(text).not.toContain("CURSOR SUMMARY")
  })

  it("omits a checkpointed summary for a side question without consuming it for the next turn", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    await read({
      prompt: [summaryCopy(), user("Why?")], tools,
      providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: false, [CURSOR_SESSION_GENERATE_OPTION]: true } },
    })
    await read({ prompt: [summaryCopy(), user("Next")], tools })
    for (const [index, question] of [[2, "Why?"], [3, "Next"]] as const) {
      const request = runs[index]!.request
      expect(Array.from(request.conversation_state)).toEqual(Array.from(checkpoint(92)))
      expect(request.action.user_message_action.user_message.text).toContain(question)
      expect(request.action.user_message_action.user_message.text).not.toContain("CURSOR SUMMARY")
    }
  })

  it("still leaves out OpenCode 2's summary copy when the first turn after it failed before a Run took it", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    const failed = await read({ prompt: [summaryCopy()], tools, providerOptions: { cursor: { cursorVariantParameters: "malformed" } } })
      .then(() => undefined, (error: unknown) => error)
    expect(failed).toBeInstanceOf(Error)
    expect(runs).toHaveLength(2)
    await read({ prompt: [summaryCopy()], tools })
    const text = runs[2]!.request.action.user_message_action.user_message.text as string
    expect(text).toContain(COMPACTION_CONTINUE_TEXT)
    expect(text).not.toContain("CURSOR SUMMARY")
  })

  it("still leaves out OpenCode 2's summary copy when Cursor failed the first turn after it before a new checkpoint", async () => {
    script = (run, message) => {
      if (runs.indexOf(run) === 2 && message.run_request) {
        rejectRun(run, "resource_exhausted")
        return
      }
      answer(run, message)
    }
    await read({ prompt: [user("Hello")], tools })
    await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    await read({ prompt: [summaryCopy()], tools }, SESSION, model({ maxAttempts: 1 })).catch(() => undefined)
    expect(runs).toHaveLength(3)
    await read({ prompt: [summaryCopy()], tools })
    const retry = runs[3]!.request
    expect(retry.conversation_id).toBe(runs[2]!.request.conversation_id)
    expect(Array.from(retry.conversation_state)).toEqual(Array.from(runs[2]!.request.conversation_state))
    const text = retry.action.user_message_action.user_message.text as string
    expect(text).toContain(COMPACTION_CONTINUE_TEXT)
    expect(text).not.toContain("CURSOR SUMMARY")
  })

  it("does not add the continue text to a turn without OpenCode 2's summary copy", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    await read({ prompt: [user("<system-update>\nTools updated.\n</system-update>")], tools })
    expect(runs[2]!.request.action.user_message_action.user_message.text).not.toContain(COMPACTION_CONTINUE_TEXT)
  })

  it("does not import the continue text as a user request after the Run that carried it was lost", async () => {
    script = (run, message) => {
      if (runs.indexOf(run) === 2 && message.run_request) {
        rejectRun(run, "resource_exhausted")
        return
      }
      answer(run, message)
    }
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    await read({ prompt: [summaryCopy()], tools }, SESSION, model({ maxAttempts: 1 })).catch(() => undefined)
    expect(runs[2]!.request.action.user_message_action.user_message.text).toContain(COMPACTION_CONTINUE_TEXT)

    await compaction([summaryCopy()], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    expect(runs.slice(3).map((run) => seedText(run.request.action.user_message_action)).join("\n")).not.toContain(COMPACTION_CONTINUE_TEXT)
    expect(runs).toHaveLength(4)
    expect(runs[3]!.request.action.summarize_action).toEqual({})
    expect(runs[3]!.request.conversation_id).toBe(liveId)
  })

  it.each([true, false])("keeps the session's own agent across a history import, so leaving plan mode still works (OpenCode 1.x: %p)", async (classic) => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Plan it")], tools, providerOptions: { cursor: { [CURSOR_HOST_AGENT_OPTION]: "plan" } } })
    expect(getActiveCursorMode(SESSION)).toBe("plan")
    // OpenCode 1.x reports its `compaction` agent with a compaction call; OpenCode 2's compaction hook reports none.
    if (classic) {
      await compaction([user("<conversation>\n[User]: Plan it\n</conversation>\n\nSummarize.")],
        { [CURSOR_HOST_AGENT_OPTION]: "compaction", [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "other" })
    } else {
      await compaction([user("Plan it"), assistant("OTHER MODEL PLAN")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    }
    expect(runs[1]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    await settleRunSavesForTests()
    const saved = await getPersistedConversation(root, SESSION)
    const next = classic
      ? [user("Summarize."), assistant("CURSOR SUMMARY"), user("Build it")]
      : [user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>"), user("Build it")]
    await read({ prompt: next, tools, providerOptions: { cursor: { [CURSOR_HOST_AGENT_OPTION]: "build" } } })
    const text = runs.at(-1)!.request.action.user_message_action.user_message.text as string
    expect(text).toContain("Build it")
    expect(text).not.toContain("Plan mode is active")
    expect(getActiveCursorMode(SESSION)).toBe("agent")
    // The snapshot saved after the summary keeps the session's agent too.
    expect(saved?.hostAgent).toBe("plan")
  })

  it.each([true, false])("applies the held turn's edit rule to a staged plan a compaction delivers (edits denied: %p)", async (denied) => {
    const stageTools = [...tools, { type: "function" as const, name: "cursor_plan_stage", description: "Stage the plan", inputSchema: { type: "object", properties: {} } }]
    script = (run, message) => {
      if (runs.indexOf(run) === 0) {
        if (message.run_request) {
          run.send({ conversation_checkpoint_update: checkpoint(1) })
          run.send({ exec_server_message: { id: 1, mcp_args: { name: "opencode-cursor_plan_stage", args: [], tool_call_id: "stage" } } })
        } else if (message.exec_client_message) {
          run.send({ conversation_checkpoint_update: checkpoint(2) })
          run.send({ interaction_update: { turn_ended: {} } })
          run.end()
        }
        return
      }
      answer(run, message)
    }
    const first = await read({ prompt: [user("Plan the change")], tools: stageTools,
      providerOptions: { cursor: { [CURSOR_HOST_AGENT_OPTION]: "plan", [CURSOR_SESSION_EDITS_DENIED_OPTION]: denied } } })
    const call = first.find((part) => part.type === "tool-call")
    const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
    expect(getActiveCursorMode(SESSION)).toBe("plan")
    // Neither plugin reads session permissions for a compaction call.
    await compaction([
      user("Plan the change"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "cursor_plan_stage", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "cursor_plan_stage", output: { type: "text", value: "Approved" } }] },
    ], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook", [CURSOR_HOST_AGENT_OPTION]: "compaction" })
    const delivered = JSON.stringify(runs[0]!.received.find((message) => message.exec_client_message))
    expect(delivered.includes("Execution remains blocked by the session's edit rule")).toBe(denied)
    expect(getActiveCursorMode(SESSION)).toBe(denied ? "plan" : "agent")
  })

  it.each([true, false])("hands a plan approval a compaction delivers to the host agent switch (switch selects without a turn: %p)", async (selects) => {
    const applied: string[] = []
    setHostAgentModeSwitch(async ({ agent }) => { applied.push(`turn:${agent}`) }, {
      resumesTurn: true,
      ...(selects ? { select: async ({ agent }) => { applied.push(`select:${agent}`) } } : {}),
      accepts: ({ hostAgent, agent }) => hostAgent !== agent,
    })
    script = heldFirst()
    const plan = { cursor: { [CURSOR_HOST_AGENT_OPTION]: "plan" } }
    const first = await read({ prompt: [user("Plan it")], tools, providerOptions: plan })
    const call = first.find((part) => part.type === "tool-call")
    const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
    const held = sessionManager.findOpenByOpenCodeSessionId(SESSION)!
    sessionManager.registerPending(900, held, "create_plan_request_response", "question", false, {
      interactionId: 7, createPlanBridgeKind: "approve", planUri: "file:///plans/review.md", createPlanQuestion: "Approve?",
    })
    const reviewId = `cursor_${held.sessionId}_900`
    await compaction([
      user("Plan it"),
      { role: "assistant", content: [
        { type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } },
        { type: "tool-call", toolCallId: reviewId, toolName: "question", input: {} },
      ] },
      { role: "tool", content: [
        { type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "built" } },
        { type: "tool-result", toolCallId: reviewId, toolName: "question",
          output: { type: "text", value: "User has answered your questions: \"Approve?\"=\"Yes\". You can now continue." } },
      ] },
    ], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook", [CURSOR_HOST_AGENT_OPTION]: "compaction" })
    const reply = runs[0]!.received.find((message) => message.interaction_response)
      ?.interaction_response.create_plan_request_response.result
    expect(reply?.success).toBeDefined()
    expect(getActiveCursorMode(SESSION)).toBe("agent")
    // OpenCode goes on with the turn after its compaction: a switch that can, only selects the agent here.
    expect(applied).toEqual(selects ? ["select:build"] : [])
    // Otherwise the turn the host continues applies it once it ends.
    await read({ prompt: [user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")], tools, providerOptions: plan })
    expect(applied).toEqual([selects ? "select:build" : "turn:build"])
  })

  it("closes a held Run that would not end before it imports the history and switches the agent", async () => {
    let openAtSwitch: boolean | undefined
    setHostAgentModeSwitch(async () => {}, {
      resumesTurn: true,
      select: async () => { openAtSwitch = !!sessionManager.findOpenByOpenCodeSessionId(SESSION) },
      accepts: ({ hostAgent, agent }) => hostAgent !== agent,
    })
    script = (run, message) => {
      if (runs.indexOf(run) !== 0) return answer(run, message)
      if (message.run_request) {
        run.send({ conversation_checkpoint_update: checkpoint(1) })
        run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
      } else if (message.exec_client_message) {
        run.send({ interaction_update: { text_delta: { text: "Going on" } } })
      } else if (message.conversation_action?.cancel_action) {
        // No checkpoint acknowledges the cancellation, and the stream stays open.
        run.send({ interaction_update: { turn_ended: {} } })
      }
    }
    const first = await read({ prompt: [user("Plan it")], tools, providerOptions: { cursor: { [CURSOR_HOST_AGENT_OPTION]: "plan" } } })
    const call = first.find((part) => part.type === "tool-call")
    const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
    const held = sessionManager.findOpenByOpenCodeSessionId(SESSION)!
    sessionManager.registerPending(900, held, "create_plan_request_response", "question", false, {
      interactionId: 7, createPlanBridgeKind: "approve", planUri: "file:///plans/review.md", createPlanQuestion: "Approve?",
    })
    const reviewId = `cursor_${held.sessionId}_900`
    expect(textOf(await compaction([
      user("Plan it"),
      { role: "assistant", content: [
        { type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } },
        { type: "tool-call", toolCallId: reviewId, toolName: "question", input: {} },
      ] },
      { role: "tool", content: [
        { type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "built" } },
        { type: "tool-result", toolCallId: reviewId, toolName: "question",
          output: { type: "text", value: "User has answered your questions: \"Approve?\"=\"Yes\". You can now continue." } },
      ] },
    ], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook", [CURSOR_HOST_AGENT_OPTION]: "compaction" }))).toBe("CURSOR SUMMARY")
    expect(runs[0]!.received.some((message) => message.conversation_action?.cancel_action)).toBe(true)
    expect(held.closed).toBe(true)
    expect(openAtSwitch).toBe(false)
    expect(runs[1]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
  })
})

describe("compaction when the checkpoint is missing host history", () => {
  const hook = { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" as const }
  const importCall = (prompt: LanguageModelV3Prompt, viaHook = true) => ({
    prompt,
    tools: [],
    providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true, ...(viaHook ? hook : {}) } },
  })

  it.each([
    { host: "1.x", output: "silence", viaHook: false, update: undefined },
    { host: "2.x", output: "reasoning", viaHook: true, update: { thinking_delta: { text: "Import reasoning" } } },
    { host: "2.x", output: "text", viaHook: true, update: { text_delta: { text: "Partial import reply" } } },
  ])("retries a dropped history import on OpenCode $host after $output", async ({ viaHook, update }) => {
    const history = viaHook
      ? [user("Check the build"), { role: "tool" as const, content: [{
          type: "tool-result" as const, toolName: "bash", toolCallId: "build-call",
          output: { type: "text" as const, value: "Build completed" },
        }] }, assistant("Build reported by another model")]
      : [user("<conversation>\n[User]: Check the build\n[Tool result]: Build completed\n</conversation>\n\nSummarize.")]
    script = (run, message) => {
      if (!message.run_request) return
      if (runs.length === 1) {
        if (update) run.send({ interaction_update: update })
        rejectRun(run, "unavailable")
      } else {
        answer(run, message, "IMPORTED SUMMARY")
      }
    }

    const parts = await read(importCall(history, viaHook), SESSION, model({ maxAttempts: 2, baseDelayMs: 1 }))
    expect(textOf(parts)).toBe("IMPORTED SUMMARY")
    expect(parts.some((part) => part.type === "reasoning-delta")).toBe(false)
    expect(runs).toHaveLength(3)
    const [first, retry, summary] = runs.map((run) => run.request)
    const original = first!.action.user_message_action
    const reopened = retry!.action.user_message_action
    expect(original.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(reopened.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(reopened)).toBe(seedText(original))
    expect(seedText(reopened)).toContain("Build completed")
    expect(retry!.conversation_id).not.toBe(first!.conversation_id)
    expect(summary!.action.summarize_action).toEqual({})
    expect(summary!.conversation_id).toBe(retry!.conversation_id)
    expect(Array.from(summary!.conversation_state)).toEqual(Array.from(checkpoint(2)))
  })

  it.each(["history import", "rebuilt turn"])("retries a %s dropped after Cursor summarized its oversized input", async (kind) => {
    script = (run, message) => {
      if (!message.run_request) return
      if (runs.length === 1) {
        run.send({ interaction_update: { summary_started: {} } })
        run.send({ interaction_update: { summary: { summary: "Cursor's in-turn summary" } } })
        run.send({ interaction_update: { summary_completed: {} } })
        rejectRun(run, "unavailable")
      } else {
        answer(run, message)
      }
    }
    const history = [user("Check the build"), assistant("Build reported by another model")]
    const call = kind === "history import" ? importCall(history) : { prompt: [...history, user("Continue")], tools }

    expect(textOf(await read(call, SESSION, model({ maxAttempts: 2, baseDelayMs: 1 }))))
      .toBe(kind === "history import" ? "CURSOR SUMMARY" : "Cursor answer")
    expect(seedText(runs[1]!.request.action.user_message_action)).toContain("Build reported by another model")
  })

  it("resumes a checkpointed import and stops after two resumes stream without a new checkpoint", async () => {
    script = (run, message) => {
      if (!message.run_request) return
      if (runs.length === 1) run.send({ conversation_checkpoint_update: checkpoint(1) })
      else if (runs.length === 2) run.send({ interaction_update: { thinking_delta: { text: "Still importing" } } })
      else run.send({ interaction_update: { text_delta: { text: "Partial reply" } } })
      rejectRun(run, "unavailable")
    }

    await expect(read(importCall([user("Earlier request")]), SESSION, model({ maxAttempts: 4, baseDelayMs: 1 })))
      .rejects.toThrow("2 resume attempts made no progress")
    expect(runs).toHaveLength(3)
    const conversationId = runs[0]!.request.conversation_id
    for (const { request } of runs.slice(1)) {
      expect(request.action.resume_action).toBeDefined()
      expect(request.action.user_message_action).toBeUndefined()
      expect(request.conversation_id).toBe(conversationId)
      expect(Array.from(request.conversation_state)).toEqual(Array.from(checkpoint(1)))
    }
    expect(getCheckpoint(conversationId)).toBeUndefined()
  })

  it("keeps the replay barrier for a refused exec after discarded import reasoning", async () => {
    script = (run, message) => {
      if (message.run_request) {
        run.send({ interaction_update: { thinking_delta: { text: "Import reasoning" } } })
        run.send({ exec_server_message: { id: 1, shell_args: { command: "echo hello", tool_call_id: "call-echo" } } })
      } else if (message.exec_client_message) {
        rejectRun(run, "unavailable")
      }
    }

    await expect(read(importCall([user("Earlier request")]), SESSION, model({ maxAttempts: 2, baseDelayMs: 1 })))
      .rejects.toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
    expect(runs).toHaveLength(1)
    expect(runs[0]!.received.find((message) => message.exec_client_message)?.exec_client_message.id).toBe(1)
  })

  it("honors retry.maxAttempts for a dropped history import", async () => {
    script = (run, message) => {
      if (!message.run_request) return
      if (runs.length === 1) rejectRun(run, "unavailable")
      else answer(run, message)
    }

    await expect(read(importCall([user("Earlier request")]), SESSION, model({ maxAttempts: 1 })))
      .rejects.toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
    expect(runs).toHaveLength(1)
  })

  // Random text stays larger than the stream window once gzipped, so the upload is still waiting for drain.
  const largeText = () => crypto.randomBytes(300_000).toString("base64")

  /** A cut closes the HTTP/2 session too; each Run resolves a token first, so reconnect to the stub there. */
  const reconnecting = (renewals?: { count: number }, maxAttempts = 2) => createCursor({
    name: "cursor", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
    retry: { maxAttempts, baseDelayMs: 1 },
    getAccessToken: async (request?: { forceRefresh?: boolean }) => {
      if (request?.forceRefresh && renewals) renewals.count++
      await ensureClient()
      return "example-token"
    },
  }).languageModel("composer-2.5")
  const largeHistory = () => [user(largeText()), assistant("Reply from another model")]

  it.each([
    { cut: "reset" as const, viaHook: false },
    { cut: "reset" as const, viaHook: true },
    { cut: "disconnect" as const, viaHook: true },
    { cut: "end" as const, viaHook: true },
    { cut: { code: "unavailable" }, viaHook: true },
  ])("sends a history import again after its upload was cut (%p)", async ({ cut, viaHook }) => {
    script = (run, message) => answer(run, message)
    cutUploads = [cut]
    const history = viaHook ? largeHistory() : [user(`<conversation>\n[User]: ${largeText()}\n</conversation>\n\nSummarize.`)]

    expect(textOf(await read(importCall(history, viaHook), SESSION, reconnecting()))).toBe("CURSOR SUMMARY")
    expect(streams).toBe(3)
    expect(runs).toHaveLength(2)
    expect(runs[0]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(runs[1]!.request.action.summarize_action).toEqual({})
  })

  it.each([2, 3])("sends a replacement import again under the same retry budget (%p attempts)", async (maxAttempts) => {
    script = (run, message) => {
      if (runs.length > 1 || !message.run_request) return answer(run, message)
      cutUploads = ["reset"]
      rejectRun(run, "unavailable")
    }
    const result = read(importCall(largeHistory()), SESSION, reconnecting(undefined, maxAttempts))
    if (maxAttempts === 2) {
      await expect(result).rejects.toMatchObject({ isRetryable: false })
      expect(streams).toBe(2)
    } else {
      expect(textOf(await result)).toBe("CURSOR SUMMARY")
      expect(streams).toBe(4)
    }
  })

  it("reports why Cursor refused a history import it had not read yet, without sending it again", async () => {
    script = (run, message) => answer(run, message)
    cutUploads = Array.from({ length: 12 }, () => ({ code: "permission_denied" }))

    await expect(read(importCall(largeHistory()), SESSION, reconnecting()))
      .rejects.toMatchObject({ isRetryable: false, message: expect.stringContaining("permission_denied") })
    expect(streams).toBe(1)
  })

  it("renews a credential Cursor rejects while the history import uploads", async () => {
    script = (run, message) => answer(run, message)
    cutUploads = [{ code: "unauthenticated" }]
    const renewals = { count: 0 }

    expect(textOf(await read(importCall(largeHistory()), SESSION, reconnecting(renewals)))).toBe("CURSOR SUMMARY")
    expect(renewals.count).toBe(1)
    expect(streams).toBe(3)
  })

  it.each(["permission_denied", "unauthenticated"])("renews only a rejected credential while a replacement import uploads (%p)", async (code) => {
    script = (run, message) => {
      if (runs.length > 1 || !message.run_request) return answer(run, message)
      cutUploads = [{ code }]
      rejectRun(run, "unavailable")
    }
    const renewals = { count: 0 }
    const result = read(importCall(largeHistory()), SESSION, reconnecting(renewals))
    if (code === "unauthenticated") expect(textOf(await result)).toBe("CURSOR SUMMARY")
    else await expect(result).rejects.toMatchObject({ isRetryable: false, message: expect.stringContaining(code) })
    expect(renewals.count).toBe(code === "unauthenticated" ? 1 : 0)
    expect(streams).toBe(code === "unauthenticated" ? 4 : 2)
  })

  it.each([false, true])("renews a credential Cursor rejects while an ordinary turn uploads (replacement: %p)", async (replacement) => {
    script = (run, message) => {
      if (!replacement || runs.length > 1 || !message.run_request) return answer(run, message)
      cutUploads = [{ code: "unauthenticated" }]
      rejectRun(run, "unavailable")
    }
    if (!replacement) cutUploads = [{ code: "unauthenticated" }]
    const renewals = { count: 0 }

    expect(textOf(await read({ prompt: [user(largeText())], tools }, SESSION, reconnecting(renewals)))).toBe("Cursor answer")
    expect(renewals.count).toBe(1)
    expect(streams).toBe(replacement ? 3 : 2)
  })

  it("ends the turn when the renewed credential is rejected while uploading too", async () => {
    script = (run, message) => answer(run, message)
    cutUploads = [{ code: "unauthenticated" }, { code: "unauthenticated" }]
    const renewals = { count: 0 }

    await expect(read({ prompt: [user(largeText())], tools }, SESSION, reconnecting(renewals))).rejects.toThrow("reauthenticate")
    expect(renewals.count).toBe(1)
    expect(streams).toBe(2)
  })

  it.each([
    { cut: "reset" as const, reason: "automatic retry unsafe" },
    { cut: { code: "permission_denied" }, reason: "permission_denied" },
  ])("never replays an ordinary turn whose upload was cut (%p)", async ({ cut, reason }) => {
    script = (run, message) => answer(run, message)
    cutUploads = [cut]

    await expect(read({ prompt: [user(largeText())], tools }, SESSION, reconnecting()))
      .rejects.toMatchObject({ isRetryable: false, message: expect.stringContaining(reason) })
    expect(streams).toBe(1)
  })

  it.each([false, true])("shares the import retry budget with setup failures (dropped Run: %p)", async (drop) => {
    let tokenRequests = 0
    const language = createCursor({
      name: "cursor", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
      retry: { maxAttempts: 2, baseDelayMs: 1 },
      getAccessToken: async () => {
        // The first resolution finds the agent host. Each Run then needs its own token.
        if (++tokenRequests === 2) throw Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" })
        return "example-token"
      },
    }).languageModel("composer-2.5")
    script = (run, message) => {
      if (drop && message.run_request) return rejectRun(run, "unavailable")
      answer(run, message)
    }

    const result = read(importCall([user("Earlier request")]), SESSION, language)
    if (drop) {
      await expect(result).rejects.toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      expect(runs).toHaveLength(1)
    } else {
      expect(textOf(await result)).toBe("CURSOR SUMMARY")
      expect(runs).toHaveLength(2)
      expect(runs[1]!.request.action.summarize_action).toEqual({})
    }
    expect(tokenRequests).toBe(drop ? 3 : 4)
    expect(runs[0]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
  })

  it.each([false, true])("waits through an import setup outage unless the native host stops it (%p)", async (stop) => {
    let tokenRequests = 0
    let waits = 0
    setOfflineClockForTests({
      now: () => 0,
      sleep: async () => {
        waits++
        expect(runs).toHaveLength(0)
        if (stop) await stopAfterEarlierCalls()
      },
    })
    const language = createCursor({
      name: "cursor", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
      retry: { baseDelayMs: 1 },
      getAccessToken: async () => {
        tokenRequests++
        if (tokenRequests > 1 && tokenRequests <= 13) {
          throw Object.assign(new Error("Name resolution failed"), { code: "ENOTFOUND" })
        }
        return "example-token"
      },
    }).languageModel("composer-2.5")
    script = (run, message) => answer(run, message)

    const result = read(importCall([user("Earlier request")]), SESSION, language)
    if (stop) {
      await expect(result).rejects.toBeInstanceOf(CursorLocalCancellationError)
      expect(tokenRequests).toBe(2)
      expect(waits).toBe(1)
      expect(runs).toHaveLength(0)
    } else {
      expect(textOf(await result)).toBe("CURSOR SUMMARY")
      expect(tokenRequests).toBe(15)
      expect(waits).toBe(12)
      expect(runs).toHaveLength(2)
      expect(runs[0]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
      expect(runs[1]!.request.action.summarize_action).toEqual({})
    }
  })

  it("cancels the history import during retry backoff on a native Stop", async () => {
    const firstClosed = Promise.withResolvers<void>()
    const close = sessionManager.close.bind(sessionManager)
    const closeSpy = spyOn(sessionManager, "close").mockImplementation((...args) => {
      close(...args)
      if (args[1] === "remote-error") firstClosed.resolve()
    })
    script = (run, message) => {
      if (message.run_request) rejectRun(run, "unavailable", { seconds: 60 })
    }
    const result = read(importCall([user("Earlier request")]), SESSION, model({ maxAttempts: 2 }))
      .then(() => undefined, (error: unknown) => error)
    try {
      await firstClosed.promise
      await stopAfterEarlierCalls()
      // Long before Cursor's retry delay.
      expect(await settles(result)).toBeInstanceOf(CursorLocalCancellationError)
      expect(runs).toHaveLength(1)
    } finally {
      closeSpy.mockRestore()
    }
  })

  it("keeps cost and output unsettled when a retried import discards its finish", async () => {
    const sessionId = "ses_native_compaction_billing"
    let importAttempts = 0
    script = (run, message) => {
      if (!message.run_request) return
      if (run.request.action.summarize_action) return answer(run, message)
      if (++importAttempts === 1) {
        run.send({ interaction_update: { text_delta: { text: "Partial import reply" } } })
        return rejectRun(run, "unavailable")
      }
      run.send({ conversation_checkpoint_update: encodeMessage("ConversationStateStructure", {
        token_details: { used_tokens: 1000, max_tokens: 200_000 },
      }) })
      run.send({ interaction_update: { turn_ended: { input_tokens: 950, output_tokens: 50 } } })
      run.end()
    }

    const parts = await read(importCall([user("Earlier request")]), sessionId, model({ maxAttempts: 2, baseDelayMs: 1 }))
    const finish = parts.find((part) => part.type === "finish")
    expect(importAttempts).toBe(2)
    expect(finish?.usage).toEqual(emptyLanguageModelV3Usage())
    expect(finish?.providerMetadata?.copilot).toEqual({ totalNanoAiu: 0 })
    expect(billingLedger.outputTotals(sessionId).reported.output).toBe(0)
    expect(billingLedger.totals(sessionId).billedUsd).toBe(0)
    expect(billingLedger.totals(sessionId).realUsd).toBeGreaterThan(0)
    expect(billingLedger.outstandingOutput(sessionId).output).toBe(50)

    script = (run, message) => {
      if (!message.run_request) return
      run.send({ conversation_checkpoint_update: encodeMessage("ConversationStateStructure", {
        token_details: { used_tokens: 1000, max_tokens: 200_000 },
      }) })
      run.send({ interaction_update: { turn_ended: { input_tokens: 950, output_tokens: 1 } } })
      run.end()
    }
    const next = await read({ prompt: [user("Earlier request"), user("Next request")], tools }, sessionId)
    expect(next.find((part) => part.type === "finish")?.usage.outputTokens.total).toBe(51)
    expect(billingLedger.outstandingOutput(sessionId).output).toBe(0)
  })

  const transcript = (lines: string[]) => [user(lines.join("\n\n"))]
  const summaries = (...replies: Array<string | { text: string; failed: true }>) => (run: Run, message: Record<string, any>) => {
    if (!message.run_request) return
    if (!message.run_request.action?.summarize_action) return answer(run, message)
    const reply = replies[runs.filter((each) => each.request?.action?.summarize_action).indexOf(run)] ?? "UNEXPECTED"
    const text = typeof reply === "string" ? reply : reply.text
    run.send({ interaction_update: { summary_started: {} } })
    run.send({ interaction_update: { summary_completed: typeof reply === "string" ? {} : { failed: true } } })
    run.send({ interaction_update: { summary: { summary: text } } })
    run.send({ conversation_checkpoint_update: checkpoint(90 + runs.length) })
    run.send({ interaction_update: { turn_ended: {} } })
    run.end()
  }
  async function restart(): Promise<void> {
    await settleRunSavesForTests()
    sessionManager.dispose()
    resetTurnStateForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    resetLostRequestsForTests()
    resetHostHistoryRewritesForTests()
  }

  // OpenCode 2 accepts a message, compacts before sending it, and then shows it only inside its summary copy.
  describe("a request Cursor was not sent before the compaction", () => {
    const HOOK = { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }
    const sentText = (index: number) => runs[index]!.request.action.user_message_action.user_message.text as string
    const times = (text: string, part: string) => text.split(part).length - 1
    const turn = [user("Hello"), assistant("Cursor answer")]

    it("is sent by the next Run instead of the continue text", async () => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("What is the code?")], HOOK)
      expect(runs[1]!.request.action.summarize_action).toEqual({})
      await read({ prompt: [summaryCopy()], tools })
      expect(runs[2]!.request.conversation_id).toBe(runs[0]!.request.conversation_id)
      expect(times(sentText(2), "What is the code?")).toBe(1)
      expect(sentText(2)).not.toContain(COMPACTION_CONTINUE_TEXT)
      // Cursor has it now.
      await read({ prompt: [summaryCopy(), assistant("Cursor answer"), user("Next")], tools })
      expect(sentText(3)).not.toContain("What is the code?")
    })

    it("goes before a newer message, and a retry sends it once", async () => {
      script = (run, message) => {
        if (runs.indexOf(run) === 2 && message.run_request) return rejectRun(run, "resource_exhausted")
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("First"), user("Second")], HOOK)
      await read({ prompt: [summaryCopy()], tools }, SESSION, model({ maxAttempts: 1 })).catch(() => undefined)
      await read({ prompt: [summaryCopy(), user("Third")], tools })
      for (const index of [2, 3]) {
        expect(times(sentText(index), "First\n\nSecond")).toBe(1)
        expect(sentText(index)).not.toContain(COMPACTION_CONTINUE_TEXT)
      }
      expect(sentText(3)).toContain("First\n\nSecond\n\nThird")
    })

    it("is sent after a restart", async () => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("What is the code?")], HOOK)
      await restart()
      await read({ prompt: [summaryCopy()], tools })
      expect(runs[2]!.request.conversation_id).toBe(runs[0]!.request.conversation_id)
      expect(times(sentText(2), "What is the code?")).toBe(1)
    })

    it("is sent after a history import, and after a second compaction with no turn between", async () => {
      script = (run, message) => answer(run, message)
      await compaction([user("Hello"), assistant("OTHER MODEL WORK"), user("What is the code?")], HOOK)
      expect(runs).toHaveLength(2)
      await compaction([summaryCopy()], HOOK)
      expect(runs).toHaveLength(3)
      expect(runs[2]!.request.action.summarize_action).toEqual({})
      const before = runs.length
      await read({ prompt: [summaryCopy()], tools })
      expect(times(sentText(before), "What is the code?")).toBe(1)
      expect(sentText(before)).not.toContain(COMPACTION_CONTINUE_TEXT)
    })

    // A host plugin can add a `<system-reminder>` part to the request it sends, which the compaction's history lacks.
    const pluginReminder = { type: "text" as const, text: "<system-reminder>\nThe user's environment.\n</system-reminder>" }
    const reminded = (text: string): LanguageModelV3Prompt[number] =>
      ({ role: "user", content: [{ type: "text", text }, pluginReminder] })

    it.each([
      ["OpenCode 2", false, false, false], ["OpenCode 2", false, true, false], ["OpenCode 1.x", true, false, false], ["OpenCode 1.x", true, true, false],
      ["OpenCode 2", false, false, true], ["OpenCode 1.x", true, false, true],
    ])("is not one Cursor already took before the host stopped the turn (%s, classic: %p, restart: %p, reminder: %p)", async (_host, classic, restarted, reminder) => {
      script = (run, message) => {
        if (runs.indexOf(run) === 1 && message.run_request) {
          run.send({ conversation_checkpoint_update: checkpoint(55) })
          run.send({ interaction_update: { turn_ended: {} } })
          return run.end()
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await read({ prompt: [...turn, (reminder ? reminded : user)("Delete it")], tools }, SESSION, model({ maxAttempts: 1 }))
        .catch(() => undefined)
      if (restarted) {
        await restart()
        resetTurnProvenanceForTests()
      }
      if (classic) {
        await compaction([user("<conversation>\n[User]: Hello\n[Assistant]: Cursor answer\n\n[User]: Delete it\n</conversation>\n\nSummarize.")], {
          [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "cursor",
          [CURSOR_COMPACTION_PENDING_OPTION]: [{ text: "Delete it", attempted: true }],
        })
      } else {
        await compaction([...turn, user("Delete it")], HOOK)
      }
      expect(runs[2]!.request.action.summarize_action).toEqual({})
      const before = runs.length
      const compacted = classic ? [user("What did we do so far?"), assistant("CURSOR SUMMARY")] : [summaryCopy()]
      await read({ prompt: [...compacted, user("Next")], tools, ...(classic ? { providerOptions: await classicTurn("cursor") } : {}) })
      expect(sentText(before)).toStartWith("Next")
      expect(sentText(before)).not.toContain("Delete it")
    })

    // OpenCode 1.x session/reminders.ts can also persist prompt/build-switch.txt.
    const buildSwitch = `<system-reminder>
Your operational mode has changed from plan to build.
You are no longer in read-only mode.
You are permitted to make file changes, run shell commands, and utilize your arsenal of tools as needed.
</system-reminder>
`
    it.each([
      { host: "OpenCode 1.x", classic: true, stored: [] },
      { host: "OpenCode 1.x after plan mode", classic: true, stored: [buildSwitch] },
      { host: "OpenCode 2.x", classic: false, stored: [] },
    ])("keeps literal tags separate from a plugin reminder across Stop and restart ($host)", async ({ classic, stored }) => {
      const request = "Delete lines starting with <system-reminder> from the example."
      const parts = [request, ...stored].map((text) => ({ type: "text" as const, text }))
      const pumping = Promise.withResolvers<void>()
      script = (run, message) => {
        if (runs.indexOf(run) !== 1) return answer(run, message)
        if (message.run_request) {
          run.send({ conversation_checkpoint_update: checkpoint(55) })
          run.send({ exec_server_message: { id: 1, request_context_args: {} } })
        } else if (message.exec_client_message?.request_context_result) {
          pumping.resolve()
        } else if (message.conversation_action?.cancel_action) {
          run.send({ interaction_update: { turn_ended: {} } })
          run.end()
        }
      }
      await read({ prompt: [user("Hello")], tools })
      const live = { role: "user" as const, content: [...parts, pluginReminder] }
      const stopped = read({ prompt: [...turn, live], tools }).catch((error: unknown) => error)
      await pumping.promise
      await stopAfterEarlierCalls()
      expect(await stopped).toBeInstanceOf(CursorLocalCancellationError)
      expect(runs[1]!.received.some((message) => message.conversation_action?.cancel_action)).toBe(true)
      expect(sentText(1)).toContain(request)
      expect(sentText(1)).toContain("The user's environment.")
      await restart()
      resetTurnProvenanceForTests()

      if (classic) {
        const messages = async () => [
          { info: { role: "user", id: "msg_stop" }, parts },
          { info: { role: "assistant", providerID: "cursor", parentID: "msg_stop", error: { name: "MessageAbortedError" } }, parts: [] },
        ]
        const hooks = await CursorPlugin({ directory: root, client: { session: { messages } } } as never)
        const output = { options: {} as Record<string, JSONValue> }
        await hooks["chat.params"]?.({ sessionID: SESSION, agent: "compaction", model: { providerID: "cursor" } } as never, output as never)
        const body = [request, ...stored].join("\n")
        await compaction([user(`<conversation>\n[User]: ${body}\n</conversation>\n\nSummarize.`)], output.options)
      } else {
        await compaction(compactionPrompt([], [...turn, user(request)]), HOOK)
      }
      expect(runs[2]!.request.action.summarize_action).toEqual({})
      expect(Array.from(runs[2]!.request.conversation_state)).toEqual(Array.from(checkpoint(55)))
      const compacted = classic ? [user("What did we do so far?"), assistant("CURSOR SUMMARY")] : [summaryCopy()]
      await read({ prompt: [...compacted, user("Next")], tools, ...(classic ? { providerOptions: await classicTurn("cursor") } : {}) })
      expect(runs[3]!.request.conversation_id).toBe(runs[1]!.request.conversation_id)
      expect(sentText(3)).toStartWith("Next")
      expect(sentText(3)).not.toContain(request)
    })

    it.each([
      { host: "the build switch", reminder: buildSwitch },
      { host: "the build switch with a plan file", reminder: `${buildSwitch}\n\nA plan file exists at /plans/a.md.` },
    ])("sends no stored reminder for an image-only 1.x request Cursor took ($host)", async ({ reminder }) => {
      script = (run, message) => {
        if (runs.indexOf(run) === 1 && message.run_request) {
          run.send({ conversation_checkpoint_update: checkpoint(55) })
          run.send({ interaction_update: { turn_ended: {} } })
          return run.end()
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      const live: LanguageModelV3Prompt[number] = { role: "user",
        content: [{ type: "file", mediaType: "image/png", data: "AQID" }, { type: "text", text: reminder }] }
      await read({ prompt: [...turn, live], tools }, SESSION, model({ maxAttempts: 1 })).catch(() => undefined)
      const messages = async () => [
        { info: { role: "user", id: "msg_stop" }, parts: [
          { type: "file", mime: "image/png", url: "data:image/png;base64,AQID" },
          { type: "text", text: reminder, synthetic: true },
        ] },
        { info: { role: "assistant", providerID: "cursor", parentID: "msg_stop", error: { name: "MessageAbortedError" } }, parts: [] },
      ]
      const hooks = await CursorPlugin({ directory: root, client: { session: { messages } } } as never)
      const output = { options: {} as Record<string, JSONValue> }
      await hooks["chat.params"]?.({ sessionID: SESSION, agent: "compaction", model: { providerID: "cursor" } } as never, output as never)
      await compaction([user("<conversation>\n[User]: [Attached image/png: shot.png]\n</conversation>\n\nSummarize.")], output.options)
      await read({ prompt: [user("What did we do so far?"), assistant("CURSOR SUMMARY"), user("Next")], tools,
        providerOptions: await classicTurn("cursor") })
      expect(sentText(3)).toStartWith("Next")
      expect(sentText(3)).not.toContain("operational mode")
    })

    it("keeps a different attempted 1.x request intact when the first delivery fails", async () => {
      const request = "Explain <system-reminder>second</system-reminder>."
      const parts = [request, pluginReminder.text]
      const text = parts.join("\n")
      script = (run, message) => {
        if (runs.indexOf(run) === 2 && message.run_request) return rejectRun(run, "resource_exhausted")
        answer(run, message)
      }
      await read({ prompt: [user("Explain <system-reminder>first</system-reminder>.")], tools })
      await compaction([user(`<conversation>\n[User]: ${text}\n</conversation>\n\nSummarize.`)], {
        [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "cursor",
        [CURSOR_COMPACTION_PENDING_OPTION]: [{ text, parts, attempted: true }],
      })
      const next = {
        prompt: [user("What did we do so far?"), assistant("CURSOR SUMMARY"), user("Next")],
        tools, providerOptions: await classicTurn("cursor"),
      }
      await expect(read(next, SESSION, model({ maxAttempts: 1 }))).rejects.toThrow()
      await restart()
      resetTurnProvenanceForTests()
      await read(next)
      for (const index of [2, 3]) {
        expect(sentText(index)).toStartWith(`${text}\n\nNext`)
        expect(times(sentText(index), request)).toBe(1)
      }
    })

    it("is not one Cursor already took when the next message is inside the compaction too", async () => {
      script = (run, message) => {
        if (runs.indexOf(run) === 1 && message.run_request) {
          run.send({ conversation_checkpoint_update: checkpoint(55) })
          run.send({ interaction_update: { turn_ended: {} } })
          return run.end()
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await read({ prompt: [...turn, reminded("Delete it")], tools }, SESSION, model({ maxAttempts: 1 })).catch(() => undefined)
      await compaction([...turn, user("Delete it"), user("Next")], HOOK)
      expect(runs[2]!.request.action.summarize_action).toEqual({})
      const before = runs.length
      await read({ prompt: [summaryCopy()], tools })
      expect(sentText(before)).toStartWith("Next")
      expect(sentText(before)).not.toContain("Delete it")
    })

    it.each([false, true])("is one whose Run failed before its conversation had a checkpoint (restart: %p)", async (restarted) => {
      script = (run, message) => {
        if (runs.indexOf(run) === 0 && message.run_request) return rejectRun(run, "resource_exhausted")
        answer(run, message)
      }
      const history = [user("Hello"), assistant("OTHER MODEL WORK"), user("What is the code?")]
      await read({ prompt: history, tools }, SESSION, model({ maxAttempts: 1 })).catch(() => undefined)
      if (restarted) {
        await restart()
        resetTurnProvenanceForTests()
      }
      await compaction(history, HOOK)
      const before = runs.length
      await read({ prompt: [summaryCopy()], tools })
      expect(times(sentText(before), "What is the code?")).toBe(1)
      expect(sentText(before)).not.toContain(COMPACTION_CONTINUE_TEXT)
    })

    it("joins a task it arrived in the middle of", async () => {
      script = heldFirst()
      const call = (await read({ prompt: [user("Run make")], tools })).find((part) => part.type === "tool-call")
      const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
      await compaction([
        user("Run make"),
        { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
        user("Use tabs"),
      ], HOOK)
      await read({ prompt: [summaryCopy()], tools })
      expect(sentText(2)).toContain(`${COMPACTION_CONTINUE_TEXT}\n\nUse tabs`)
    })

    it("does not continue a task whose Run is over", async () => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      await compaction([
        user("Run make"),
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_old", toolName: "bash", input: { command: "make" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "call_old", toolName: "bash", output: { type: "text", value: "stopped" } }] },
        user("Explain the Makefile instead"),
      ], HOOK)
      const before = runs.length
      await read({ prompt: [summaryCopy()], tools })
      expect(sentText(before)).toStartWith("Explain the Makefile instead")
    })

    it("does not count host notes or a step waiting to continue", async () => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("<system-update>\nTools updated.\n</system-update>")], HOOK)
      await read({ prompt: [summaryCopy()], tools })
      expect(sentText(2)).toContain(COMPACTION_CONTINUE_TEXT)
    })

    it.each([
      ["left out of its kept tail", [], "Long request\n\nContinue if you have next steps"],
      ["kept", [user("Long request")], "Long request\n\nContinue if you have next steps"],
    ])("is sent once when OpenCode 1.x %s", async (_where, tail, expected) => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      await compaction([user("<conversation>\n[User]: Hello\n[Assistant]: Cursor answer\n\n[User]: Long request\n</conversation>\n\nSummarize.")], {
        [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "cursor",
        [CURSOR_COMPACTION_PENDING_OPTION]: [{ text: "Long request", attempted: false }],
      })
      await read({ prompt: [user("What did we do so far?"), assistant("CURSOR SUMMARY"), ...tail, user("Continue if you have next steps")],
        tools, providerOptions: await classicTurn("cursor") })
      expect(runs[2]!.request.conversation_id).toBe(runs[0]!.request.conversation_id)
      expect(sentText(2)).toContain(expected)
      expect(times(sentText(2), "Long request")).toBe(1)
    })

    const summaryCopyWithRecentContext = (recent: string) => user(
      "<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n\n"
      + `<summary>\nCURSOR SUMMARY\n</summary>\n\n<recent-context>\n[User]: ${recent}\n</recent-context>\n</conversation-checkpoint>`,
    )
    it("is sent once, apart from the history OpenCode 2 kept before it", async () => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("First"), user("Second")], HOOK)
      await read({ prompt: [summaryCopyWithRecentContext("Hello\n\n[Assistant]: Cursor answer\n\n[User]: First\n\n[User]: Second")], tools })
      expect(sentText(2)).toContain("<recent-context>\n[User]: Hello\n\n[Assistant]: Cursor answer\n</recent-context>")
      expect(times(sentText(2), "First")).toBe(1)
      expect(times(sentText(2), "Second")).toBe(1)
      expect(sentText(2)).toContain("</conversation-checkpoint>\n\nFirst\n\nSecond")
    })

    it.each([
      ["nothing else", "", undefined],
      ["the host's lists", "\n\n<subagents>\n- ses_child (running): Map\n</subagents>", "<subagents>\n- ses_child (running): Map\n</subagents>"],
    ])("leaves no empty record when OpenCode 2 kept only it and %s", async (_what, lists, kept) => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("What is the code?")], HOOK)
      await read({ prompt: [user("<conversation-checkpoint>\nHistory.\n\n<summary>\nCURSOR SUMMARY\n</summary>\n\n"
        + `<recent-context>\n[User]: What is the code?\n</recent-context>${lists}\n</conversation-checkpoint>`)], tools })
      expect(times(sentText(2), "What is the code?")).toBe(1)
      expect(sentText(2)).not.toContain("<recent-context>")
      if (kept) expect(sentText(2)).toContain(kept)
      else expect(sentText(2)).toStartWith("What is the code?")
    })

    it("keeps an earlier message that only ends like the waiting one", async () => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("Go")], HOOK)
      await read({ prompt: [summaryCopyWithRecentContext("Ready, Go\n\n[Assistant]: Cursor answer")], tools })
      expect(sentText(2)).toContain("[User]: Ready, Go\n\n[Assistant]: Cursor answer")
    })
    const actionText = (index: number) => seedText(runs[index]!.request.action.user_message_action)
    const blobMissThenFail = (run: Run, message: Record<string, any>) => {
      if (message.run_request) {
        run.send({ kv_server_message: { id: 0, get_blob_args: { blob_id: Uint8Array.from({ length: 32 }, (_, i) => 200 + (i % 50)) } } })
        return
      }
      if (message.kv_client_message) rejectRun(run, "internal")
    }

    it.each([
      { name: "resource_exhausted", code: "resource_exhausted", extra: [] as LanguageModelV3Prompt },
      { name: "unavailable", code: "unavailable", extra: [] as LanguageModelV3Prompt },
      { name: "internal with a newer message", code: "internal", extra: [user("Third")] },
      { name: "internal with a host note", code: "internal", extra: [user("<system-update>\nNote after copy.\n</system-update>")] },
      { name: "blob miss", code: "blob-miss", extra: [] as LanguageModelV3Prompt },
      { name: "blob miss with a newer message", code: "blob-miss", extra: [user("Third")] },
    ])("is sent again by the turn's own retry after a $name failure before Cursor checkpointed it (#315)", async ({ code, extra }) => {
      script = (run, message) => {
        if (runs.indexOf(run) === 2) {
          if (code === "blob-miss") return blobMissThenFail(run, message)
          if (message.run_request) return rejectRun(run, code)
          return
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("First"), user("Second")], HOOK)
      await read({ prompt: [summaryCopy(), ...extra], tools })
      expect(runs).toHaveLength(4)
      for (const index of [2, 3]) {
        expect(times(sentText(index), "First\n\nSecond")).toBe(1)
        expect(sentText(index)).not.toContain("Continue the interrupted turn")
        expect(sentText(index)).not.toContain(COMPACTION_CONTINUE_TEXT)
        expect(sentText(index)).not.toContain("CURSOR SUMMARY")
        if (extra.length === 1 && extra[0]!.role === "user") {
          const text = (extra[0]!.content[0] as { text: string }).text
          if (text === "Third") {
            expect(times(actionText(index), "Third")).toBe(1)
            expect(sentText(index)).toContain("First\n\nSecond\n\nThird")
          } else {
            expect(times(actionText(index), "Note after copy.")).toBe(1)
          }
        }
      }
      expect(times(actionText(3), "CURSOR SUMMARY")).toBe(1)
    })

    it.each([
      { name: "resource_exhausted", code: "resource_exhausted" },
      { name: "blob miss", code: "blob-miss" },
    ])("is sent again by the turn's own retry on OpenCode 1.x after $name (#315)", async ({ code }) => {
      script = (run, message) => {
        if (runs.indexOf(run) === 2) {
          if (code === "blob-miss") return blobMissThenFail(run, message)
          if (message.run_request) return rejectRun(run, code)
          return
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await compaction([user("<conversation>\n[User]: Hello\n[Assistant]: Cursor answer\n\n[User]: Long request\n</conversation>\n\nSummarize.")], {
        [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "cursor",
        [CURSOR_COMPACTION_PENDING_OPTION]: [{ text: "Long request", attempted: false }],
      })
      await read({
        prompt: [user("What did we do so far?"), assistant("CURSOR SUMMARY"), user("Continue if you have next steps")],
        tools,
        providerOptions: await classicTurn("cursor"),
      })
      expect(runs).toHaveLength(4)
      for (const index of [2, 3]) {
        expect(times(sentText(index), "Long request")).toBe(1)
        expect(sentText(index)).toContain("Long request\n\nContinue if you have next steps")
        expect(sentText(index)).not.toContain("Continue the interrupted turn")
      }
    })

    it.each([
      { mode: "refused-twice", followUp: [] as LanguageModelV3Prompt },
      { mode: "refused-twice", followUp: [user("Third")] },
      { mode: "cut-after-output", followUp: [] as LanguageModelV3Prompt },
      { mode: "cut-after-output", followUp: [user("Third")] },
      { mode: "cut-after-message-id", followUp: [] as LanguageModelV3Prompt },
      { mode: "cut-after-message-id", followUp: [user("Third")] },
    ])("is still sent by a later Run after its rebuilt Run fails too ($mode, followUp: $followUp.length) (#315)", async ({ mode, followUp }) => {
      script = (run, message) => {
        const index = runs.indexOf(run)
        if (index === 2 && message.run_request) return rejectRun(run, "resource_exhausted")
        if (index === 3 && message.run_request) {
          if (mode === "cut-after-message-id") {
            // Both live layouts from #330, including the first delta's timing metrics.
            for (const delta of textBlock("Partial")) run.raw(frame(delta))
            return run.end()
          }
          if (mode === "cut-after-output") {
            run.send({ interaction_update: { text_delta: { text: "Partial" } } })
            return run.end()
          }
          return rejectRun(run, "resource_exhausted")
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("First"), user("Second")], HOOK)
      // The first refusal spends one retry. Leave room for a host retry after
      // visible output in the wire case, and keep the exhausted-budget controls.
      const withId = mode === "cut-after-message-id"
      const failed = read({ prompt: [summaryCopy()], tools }, SESSION, model({ maxAttempts: withId ? 3 : 2 }))
      if (withId) await expect(failed).rejects.toMatchObject({ isRetryable: true, responseHeaders: { "x-should-retry": "true" } })
      else await expect(failed).rejects.toThrow("failed after 2 attempts")
      expect(runs).toHaveLength(4)
      await read({ prompt: [summaryCopy(), ...followUp], tools })
      expect(runs).toHaveLength(5)
      expect(times(sentText(4), "First\n\nSecond")).toBe(1)
      expect(sentText(4)).not.toContain("Continue the interrupted turn")
      expect(sentText(4)).not.toContain("CURSOR SUMMARY")
      expect(times(actionText(4), "CURSOR SUMMARY")).toBe(1)
      if (followUp.length) {
        expect(sentText(4)).toContain("First\n\nSecond\n\nThird")
        expect(times(actionText(4), "Third")).toBe(1)
      }
    })

    it("sends the summary once after a restart when the first Run fails (#315)", async () => {
      script = (run, message) => {
        if (runs.indexOf(run) === 2 && message.run_request) return rejectRun(run, "resource_exhausted")
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("First"), user("Second")], HOOK)
      await restart()
      await read({ prompt: [summaryCopy(), user("Third")], tools })
      expect(runs).toHaveLength(4)
      expect(times(sentText(2), "First\n\nSecond")).toBe(1)
      expect(times(sentText(2), "CURSOR SUMMARY")).toBe(1)
      expect(times(sentText(2), "Third")).toBe(1)
      expect(times(sentText(3), "First\n\nSecond\n\nThird")).toBe(1)
      expect(sentText(3)).not.toContain("CURSOR SUMMARY")
      expect(times(actionText(3), "CURSOR SUMMARY")).toBe(1)
      expect(times(actionText(3), "Third")).toBe(1)
    })

    it("survives a restart after its rebuilt Run fails before it opens (#315)", async () => {
      script = (run, message) => {
        if (runs.indexOf(run) === 2 && message.run_request) {
          cutUploads.push({ code: "invalid_argument" })
          return rejectRun(run, "resource_exhausted")
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("First"), user("Second")], HOOK)
      await read({ prompt: [summaryCopy()], tools }, SESSION, model({ maxAttempts: 2 })).catch(() => undefined)
      expect(runs).toHaveLength(3)
      await restart()
      await read({ prompt: [summaryCopy()], tools })
      expect(runs).toHaveLength(4)
      expect(times(sentText(3), "First\n\nSecond")).toBe(1)
      expect(times(actionText(3), "CURSOR SUMMARY")).toBe(1)
      expect(sentText(3)).not.toContain("Continue the interrupted turn")
    })

    it.each([false, true])("drops the waiting request on host history rewrite or foreign history (restart: %p) (#315)", async (restarted) => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("First"), user("Second")], HOOK)
      if (restarted) await restart()
      await read({
        prompt: [summaryCopy(), user("Fresh after foreign compaction")],
        tools,
        providerOptions: { cursor: { [CURSOR_HISTORY_REWRITE_OPTION]: true } },
      })
      expect(sentText(2)).not.toContain("First")
      expect(sentText(2)).toContain("Fresh after foreign compaction")
      expect(hasLostRequest(SESSION)).toBe(false)
    })

    it.each([
      { loss: "lost", recentContext: false, extra: [] as LanguageModelV3Prompt },
      { loss: "restart", recentContext: false, extra: [] as LanguageModelV3Prompt },
      { loss: "lost", recentContext: true, extra: [] as LanguageModelV3Prompt },
      { loss: "restart", recentContext: true, extra: [] as LanguageModelV3Prompt },
      { loss: "lost", recentContext: false, extra: [user("Also check B")] },
    ])("stays the task of a Run rebuilt while its tool runs ($loss, recentContext: $recentContext, extra: $extra.length) (#316)", async ({ loss, recentContext, extra }) => {
      let droppedRun: Run | undefined
      script = (run, message) => {
        const index = runs.indexOf(run)
        if (index === 2 && message.run_request) {
          droppedRun = run
          run.send({ conversation_checkpoint_update: checkpoint(77) })
          for (const delta of textBlock("Checking code.")) run.raw(frame(delta))
          run.send({ interaction_update: { tool_call_started: {
            call_id: "call-code",
            tool_call: { shell_tool_call: { args: { command: "cat code.txt" } } },
          } } })
          run.send({ exec_server_message: { id: 1, shell_stream_args: { command: "cat code.txt", tool_call_id: "call-code" } } })
          return
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("What is the code?")], HOOK)
      const copy = recentContext ? summaryCopyWithRecentContext("What is the code?") : summaryCopy()
      const step1 = await read({ prompt: [copy, ...extra], tools })
      const partial = textOf(step1)
      expect(partial).toBe("Checking code.")
      const call = step1.find((part) => part.type === "tool-call")
      expect(call?.type).toBe("tool-call")
      const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""

      if (loss === "lost") {
        await loseHeldRun(droppedRun!)
      } else {
        await restart()
      }

      const toolPrompt: LanguageModelV3Prompt = [
        copy,
        ...extra,
        { role: "assistant", content: [{ type: "text", text: partial }, { type: "tool-call", toolCallId, toolName: "bash", input: { command: "cat code.txt" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "CODE-42" } }] },
      ]
      await read({ prompt: toolPrompt, tools })
      expect(runs).toHaveLength(4)
      const rebuilt = actionText(3)
      const afterCheckpoint = rebuilt.slice(rebuilt.indexOf("</conversation-checkpoint>"))
      expect(times(afterCheckpoint, "What is the code?")).toBe(1)
      expect(afterCheckpoint.indexOf("What is the code?")).toBeGreaterThan(0)
      expect(times(afterCheckpoint, partial)).toBe(1)
      expect(afterCheckpoint.indexOf("What is the code?")).toBeLessThan(afterCheckpoint.indexOf(partial))
      expect(afterCheckpoint.indexOf(partial)).toBeLessThan(afterCheckpoint.indexOf("CODE-42"))
      if (!recentContext) expect(times(rebuilt, "What is the code?")).toBe(1)
      if (extra.length) {
        expect(times(rebuilt, "Also check B")).toBe(1)
        expect(afterCheckpoint.indexOf("What is the code?")).toBeLessThan(afterCheckpoint.indexOf("Also check B"))
      }

      // After turn_ended, the task record is gone and must not reappear on a later compaction or turn.
      expect(hasLostRequest(SESSION)).toBe(false)
      await compaction([...toolPrompt, assistant("The code is CODE-42.")], HOOK)
      await read({ prompt: [summaryCopy()], tools })
      expect(sentText(runs.length - 1)).not.toContain("What is the code?")
    })

    it.each(["lost", "restart"] as const)("stays the task of a Run rebuilt while its tool runs on OpenCode 1.x (%s) (#316)", async (loss) => {
      let droppedRun: Run | undefined
      script = (run, message) => {
        if (runs.indexOf(run) === 2 && message.run_request) {
          droppedRun = run
          run.send({ conversation_checkpoint_update: checkpoint(78) })
          for (const delta of textBlock("Checking code.")) run.raw(frame(delta))
          run.send({ interaction_update: { tool_call_started: {
            call_id: "call-1x",
            tool_call: { shell_tool_call: { args: { command: "cat code.txt" } } },
          } } })
          run.send({ exec_server_message: { id: 1, shell_stream_args: { command: "cat code.txt", tool_call_id: "call-1x" } } })
          return
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await compaction([user("<conversation>\n[User]: Hello\n[Assistant]: Cursor answer\n\n[User]: Long request\n</conversation>\n\nSummarize.")], {
        [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "cursor",
        [CURSOR_COMPACTION_PENDING_OPTION]: [{ text: "Long request", attempted: false }],
      })
      const basePrompt: LanguageModelV3Prompt = [user("What did we do so far?"), assistant("CURSOR SUMMARY"), user("Continue if you have next steps")]
      const step1 = await read({ prompt: basePrompt, tools, providerOptions: await classicTurn("cursor") })
      const partial = textOf(step1)
      expect(partial).toBe("Checking code.")
      const call = step1.find((part) => part.type === "tool-call")
      const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
      if (loss === "lost") {
        await loseHeldRun(droppedRun!)
      } else {
        await restart()
      }
      await read({
        prompt: [
          ...basePrompt,
          { role: "assistant", content: [{ type: "text", text: partial }, { type: "tool-call", toolCallId, toolName: "bash", input: { command: "cat code.txt" } }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "CODE-1X" } }] },
        ],
        tools,
        providerOptions: await classicTurn("cursor"),
      })
      expect(runs).toHaveLength(4)
      const rebuilt = actionText(3)
      expect(times(rebuilt, "Long request")).toBe(1)
      expect(rebuilt.indexOf("CURSOR SUMMARY")).toBeLessThan(rebuilt.indexOf("Long request"))
      expect(times(rebuilt, partial)).toBe(1)
      expect(rebuilt.indexOf("Long request")).toBeLessThan(rebuilt.indexOf(partial))
      expect(rebuilt.indexOf(partial)).toBeLessThan(rebuilt.indexOf("CODE-1X"))
      expect(hasLostRequest(SESSION)).toBe(false)
    })

    it.each(["lost", "restart"] as const)("keeps the task across a mid-turn checkpoint resume before a tool rebuild (%s) (#316)", async (loss) => {
      let droppedRun: Run | undefined
      script = (run, message) => {
        const index = runs.indexOf(run)
        if (index === 2 && message.run_request) {
          // Cursor stores a newer checkpoint (unsent -> activeTurn) and then drops transiently.
          run.send({ conversation_checkpoint_update: checkpoint(79) })
          return rejectRun(run, "unavailable")
        }
        if (index === 3 && message.run_request) {
          // Resumed Run (recovery.kind === "resume") asks for a tool call and is later lost/restarted.
          droppedRun = run
          run.send({ interaction_update: { tool_call_started: {
            call_id: "call-resume",
            tool_call: { shell_tool_call: { args: { command: "cat code.txt" } } },
          } } })
          run.send({ exec_server_message: { id: 1, shell_stream_args: { command: "cat code.txt", tool_call_id: "call-resume" } } })
          return
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("What is the code?")], HOOK)
      const copy = summaryCopyWithRecentContext("What is the code?")
      const step1 = await read({ prompt: [copy], tools })
      expect(runs).toHaveLength(4)
      expect(runs[3]!.request.action.resume_action).toBeDefined()
      const call = step1.find((part) => part.type === "tool-call")
      const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""

      if (loss === "lost") {
        await loseHeldRun(droppedRun!)
      } else {
        await restart()
      }

      const toolPrompt: LanguageModelV3Prompt = [
        copy,
        { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "cat code.txt" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "CODE-RESUME" } }] },
      ]
      await read({ prompt: toolPrompt, tools })
      expect(runs).toHaveLength(5)
      const rebuilt = actionText(4)
      const afterCheckpoint = rebuilt.slice(rebuilt.indexOf("</conversation-checkpoint>"))
      expect(times(afterCheckpoint, "What is the code?")).toBe(1)
      expect(afterCheckpoint.indexOf("What is the code?")).toBeLessThan(afterCheckpoint.indexOf("CODE-RESUME"))
      expect(hasLostRequest(SESSION)).toBe(false)
    })

    it("includes the activeTurn task when a mid-turn compaction imports after a lost tool Run (#316)", async () => {
      let droppedRun: Run | undefined
      script = (run, message) => {
        if (runs.indexOf(run) === 2 && message.run_request) {
          droppedRun = run
          run.send({ conversation_checkpoint_update: checkpoint(80) })
          run.send({ interaction_update: { tool_call_started: {
            call_id: "call-mid-compact",
            tool_call: { shell_tool_call: { args: { command: "cat code.txt" } } },
          } } })
          run.send({ exec_server_message: { id: 1, shell_stream_args: { command: "cat code.txt", tool_call_id: "call-mid-compact" } } })
          return
        }
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      await compaction([...turn, user("What is the code?")], HOOK)
      const copy = summaryCopy()
      const step1 = await read({ prompt: [copy], tools })
      const call = step1.find((part) => part.type === "tool-call")
      const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
      await loseHeldRun(droppedRun!)

      const toolPrompt: LanguageModelV3Prompt = [
        copy,
        { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "cat code.txt" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "CODE-COMPACT" } }] },
      ]
      await compaction(toolPrompt, HOOK)
      const importRun = runs[3]!
      const imported = seedText(importRun.request.action.user_message_action)
      expect(times(imported, "What is the code?")).toBe(1)
      expect(imported.indexOf("CURSOR SUMMARY")).toBeLessThan(imported.indexOf("What is the code?"))
      expect(imported.indexOf("What is the code?")).toBeLessThan(imported.indexOf("CODE-COMPACT"))
    })
  })
  const unansweredSteer = (
    overrides: { promoted?: boolean; checkpointed?: boolean; answered?: boolean; hostTurn?: string } = {},
    text = "Also check the tests",
  ) =>
    recordEarlySteer({
      sessionID: SESSION, inboxID: "msg_unanswered", text,
      injectionId: "inj_unanswered", run: "run-gone", delivered: true,
      checkpointed: overrides.checkpointed ?? true, answered: overrides.answered ?? false,
      ...(overrides.promoted !== undefined ? { promoted: overrides.promoted } : {}),
      ...(overrides.hostTurn ? { hostTurn: overrides.hostTurn } : {}),
    })
  const steerHistory = [user("Hello"), assistant("Cursor answer"), user("Also check the tests")]
  const steerBoundary = steerHostTurn(steerHistory, 2)
  const failFirstSummary = () => {
    let failed = false
    return (run: Run, message: Record<string, any>) => {
      if (message.run_request?.action?.summarize_action && !failed) {
        failed = true
        const body = Buffer.from(JSON.stringify({ error: { code: "resource_exhausted" } }))
        const header = Buffer.alloc(5)
        header[0] = 0x02
        header.writeUInt32BE(body.length, 1)
        run.raw(Buffer.concat([header, body]))
        return
      }
      answer(run, message)
    }
  }

  it.each([
    { label: "checkpointed", overrides: { checkpointed: true } },
    {
      label: "promoted-only",
      overrides: {
        promoted: true,
        checkpointed: false,
        hostTurn: steerBoundary,
      },
    },
    {
      label: "promoted-only, other-boundary",
      overrides: {
        promoted: true,
        checkpointed: false,
        hostTurn: steerHostTurn([user("Hello"), assistant("An earlier answer")], 2),
      },
    },
  ])("imports over a $label steer Cursor never answered, and the next turn continues on the summary", async ({ overrides }) => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    unansweredSteer(overrides)
    expect(textOf(await compaction(steerHistory, hook))).toBe("CURSOR SUMMARY")
    const imported = runs[1]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(imported.action.user_message_action)).toContain("Also check the tests")
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    await read({ prompt: [user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")], tools })
    const next = runs[3]!.request
    expect(next.conversation_id).toBe(imported.conversation_id)
    expect(Array.from(next.conversation_state ?? [])).toEqual(Array.from(checkpoint(93)))
    // The turn it steered is over, so it is the request now.
    expect(next.action.user_message_action.user_message.text).toStartWith("Also check the tests")
  })

  it("scopes a steer boundary the same way however the host lowered its tool results and options", () => {
    const toolStep = (toolCallId: string, output: Record<string, unknown>, cursor?: Record<string, unknown>) => [
      user("continue"),
      { role: "tool", content: [{
        type: "tool-result", toolCallId, toolName: "read", output, ...(cursor ? { providerOptions: { cursor } } : {}),
      }] },
    ] as LanguageModelV3Prompt
    const failed = { opencodeToolResult: { callID: "call-1", status: "error" } }
    const hook = steerHostTurn(toolStep("call-1", { type: "error-text", value: "denied" }, failed), 2)
    expect(steerHostTurn(toolStep("call-1", { type: "text", value: "denied" }, { ...failed, observed: true }), 2)).toBe(hook)
    expect(steerHostTurn(toolStep("call-2", { type: "error-text", value: "denied" }, failed), 2)).not.toBe(hook)
    const annotated = { ...steerHistory[1]!, providerOptions: { cursor: { observed: true } } } as LanguageModelV3Prompt[number]
    expect(steerHostTurn([steerHistory[0]!, annotated], 2)).toBe(steerBoundary)
  })

  it.each([false, true])("sends the host summary without a new checkpoint after import (echoed: %p)", async (echoed) => {
    script = (run, message) => {
      if (message.run_request?.action.summarize_action) {
        run.send({ interaction_update: { summary: { summary: "CURSOR SUMMARY" } } })
        if (echoed) run.send({ conversation_checkpoint_update: run.request.conversation_state })
        run.send({ interaction_update: { turn_ended: {} } })
        run.end()
      } else {
        answer(run, message)
      }
    }
    await read({ prompt: [user("Hello")], tools })
    unansweredSteer()
    expect(textOf(await compaction(steerHistory, hook))).toBe("CURSOR SUMMARY")
    const imported = runs[1]!.request
    const checkpointBeforeSummary = runs[2]!.request.conversation_state

    await read({ prompt: [user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")], tools })
    const next = runs[3]!.request
    expect(next.conversation_id).toBe(imported.conversation_id)
    expect(next.conversation_state).toEqual(checkpointBeforeSummary)
    expect(next.action.user_message_action.user_message.text).toContain("CURSOR SUMMARY")
  })

  it.each([false, true])("summarizes the imported conversation in place when a compaction over an unanswered steer is retried (restart: %p)",
    async (restarted) => {
      script = failFirstSummary()
      await read({ prompt: [user("Hello")], tools })
      unansweredSteer()
      expect(await compaction(steerHistory, hook).then(() => undefined, (error: unknown) => error)).toBeInstanceOf(Error)
      expect(runs[1]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
      if (restarted) {
        await restart()
        resetHostSteersForTests()
      }
      expect(textOf(await compaction(steerHistory, hook))).toBe("CURSOR SUMMARY")
      expect(runs).toHaveLength(4)
      expect(runs[3]!.request.action.summarize_action).toEqual({})
      expect(runs[3]!.request.conversation_id).toBe(runs[1]!.request.conversation_id)
    })

  it("retains the unanswered steer receipt and prior checkpoint when the history import fails before checkpointing", async () => {
    script = (run, message) => {
      if (message.run_request && runs.length === 2) {
        rejectRun(run, "permission_denied")
      } else {
        answer(run, message)
      }
    }
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    unansweredSteer()
    await expect(compaction(steerHistory, hook)).rejects.toBeInstanceOf(Error)
    expect(Array.from(getCheckpoint(liveId) ?? [])).toEqual(Array.from(checkpoint(1)))
    await compaction(steerHistory, hook)
    expect(runs[2]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(runs[2]!.request.action.user_message_action)).toContain("Also check the tests")
  })

  it("keeps the previous checkpoint when a checkpointed import cannot write a tool refusal", async () => {
    script = (run, message) => {
      if (message.run_request && runs.length === 2) {
        run.send({ conversation_checkpoint_update: checkpoint(2) })
        run.send({ exec_server_message: { id: 1, shell_args: { command: "echo hello", tool_call_id: "call-echo" } } })
      } else {
        answer(run, message)
      }
    }
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    unansweredSteer()

    let failedWrites = 0
    const beginPump = sessionManager.beginPump.bind(sessionManager)
    const pumpSpy = spyOn(sessionManager, "beginPump").mockImplementation((session, owner) => {
      beginPump(session, owner)
      session.stream.write = () => {
        failedWrites++
        throw new TypeError("Reply could not be written")
      }
    })
    try {
      await expect(compaction(steerHistory, hook)).rejects.toThrow("Failed to reject allowTools=false")
    } finally {
      pumpSpy.mockRestore()
    }

    expect(failedWrites).toBe(1)
    expect(runs).toHaveLength(2)
    expect(getCheckpoint(liveId)).toEqual(checkpoint(1))
    expect(getCheckpoint(runs[1]!.request.conversation_id)).toBeUndefined()
    expect(textOf(await compaction(steerHistory, hook))).toBe("CURSOR SUMMARY")
    expect(seedText(runs[2]!.request.action.user_message_action)).toContain("Also check the tests")
    expect(runs[3]!.request.conversation_id).toBe(runs[2]!.request.conversation_id)
  })

  it("keeps compaction in place when the only steer receipt is already answered", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    unansweredSteer({ answered: true, checkpointed: true })
    expect(textOf(await compaction(steerHistory, hook))).toBe("CURSOR SUMMARY")
    expect(runs).toHaveLength(2)
    expect(runs[1]!.request.action.summarize_action).toEqual({})
    expect(runs[1]!.request.conversation_id).toBe(liveId)
  })

  it("keeps the previous checkpoint and retries when the import budget would drop a promoted unanswered steer", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    unansweredSteer({ promoted: true, checkpointed: false })
    const oversizedHistory: LanguageModelV3Prompt = [
      { role: "system", content: measuredOverflowSystem(MEASURED) },
      ...steerHistory,
    ]
    const settings = { ...hook, [CURSOR_WIRE_MODEL_ID_KEY]: MEASURED }

    await expect(compaction(oversizedHistory, settings)).rejects.toThrow("would discard a promoted steer")
    expect(runs).toHaveLength(1)
    expect(getCheckpoint(liveId)).toEqual(checkpoint(1))

    expect(textOf(await compaction(steerHistory, settings))).toBe("CURSOR SUMMARY")
    expect(runs).toHaveLength(3)
    expect(seedText(runs[1]!.request.action.user_message_action)).toContain("Also check the tests")
    expect(runs[2]!.request.conversation_id).toBe(runs[1]!.request.conversation_id)
  })

  it.each([false, true])("sends a late answered steer after an import and failed summary (restart: %p)", async (restarted) => {
    script = failFirstSummary()
    await read({ prompt: [user("Hello")], tools })
    unansweredSteer({ answered: true })
    recordEarlySteer({
      sessionID: SESSION, inboxID: "msg_promoted", text: "Use the fast runner",
      injectionId: "inj_promoted", run: "run-gone", delivered: true,
      checkpointed: false, answered: false, promoted: true,
    })
    const history = [user("Hello"), user("Use the fast runner"), assistant("Cursor answer")]
    await expect(compaction(history, hook)).rejects.toBeInstanceOf(Error)
    const imported = runs[1]!.request
    expect(seedText(imported.action.user_message_action)).not.toContain("Also check the tests")
    if (restarted) await restart()

    await read({ prompt: [...history, user("Also check the tests")], tools })
    expect(runs).toHaveLength(4)
    const next = runs[3]!.request
    expect(next.conversation_id).toBe(imported.conversation_id)
    expect(next.action.user_message_action.user_message.text).toContain("Also check the tests")
  })

  it("retires an unobserved answered copy on a foreign-history import even when the seed repeats its text", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    unansweredSteer({ answered: true })
    const history = [user("Hello"), assistant("Another model answered"), user("Also check the tests")]
    expect(textOf(await compaction(history, hook))).toBe("CURSOR SUMMARY")
    const imported = runs[1]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(imported.action.user_message_action)).toContain("Also check the tests")

    await restart()
    const saved = await getPersistedConversation(root, SESSION)
    expect(saved?.conversationId).toBe(imported.conversation_id)
    expect(saved?.earlySteers).toBeUndefined()
  })

  it("still deduplicates an answered host copy seeded before a failed summary", async () => {
    script = failFirstSummary()
    await read({ prompt: [user("Hello")], tools })
    unansweredSteer({ answered: true, hostTurn: steerBoundary })
    recordEarlySteer({
      sessionID: SESSION, inboxID: "msg_promoted", text: "Use the fast runner",
      injectionId: "inj_promoted", run: "run-gone", delivered: true,
      checkpointed: false, answered: false, promoted: true,
    })
    const history = [...steerHistory, user("Use the fast runner")]
    await expect(compaction(history, hook)).rejects.toBeInstanceOf(Error)
    const imported = runs[1]!.request
    expect(seedText(imported.action.user_message_action)).toContain("Also check the tests")
    await restart()

    await read({ prompt: history, tools })
    expect(runs).toHaveLength(4)
    const next = runs[3]!.request
    expect(next.conversation_id).toBe(imported.conversation_id)
    expect(next.action.user_message_action.user_message.text).toContain("Use the fast runner")
    expect(next.action.user_message_action.user_message.text).not.toContain("Also check the tests")
  })

  it.each(["Also check the tests", "Add CURSOR SUMMARY to the report"])(
    "continues on the imported conversation when the host's copy of the unanswered steer arrives after compaction: %s",
    async (steer) => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      unansweredSteer({}, steer)
      // Host history at compact time omits the steer; its copy is still to come.
      expect(textOf(await compaction([user("Hello"), assistant("Cursor answer")], hook))).toBe("CURSOR SUMMARY")
      const imported = runs[1]!.request
      expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
      expect(seedText(imported.action.user_message_action)).not.toContain(steer)
      await read({
        prompt: [
          user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>"),
          user(steer),
        ],
        tools,
      })
      const next = runs[3]!.request
      expect(next.conversation_id).toBe(imported.conversation_id)
      expect(next.action.user_message_action?.user_message.text).toContain(steer)
      expect(next.action.user_message_action?.user_message.text).not.toContain("<conversation-checkpoint>")
      expect(next.action.user_message_action?.user_message.text).not.toBe(HISTORY_IMPORT_ACK)
    },
  )

  it("imports a lost request on the current checkpoint, then summarizes the next compaction in place", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    const group = sessionIdToUuid(SESSION)
    expect(runs[0]!.request.conversation_group_id).toBe(group)
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: "Old request", latest: "Old request" })
    await compaction([user("Hello"), assistant("Cursor answer"), user("Old request")], hook)
    const imported = runs[1]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(imported.action.user_message_action)).toContain("Old request")
    expect(imported.conversation_id).not.toBe(liveId)
    expect(imported.conversation_group_id).toBe(group)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs[2]!.request.conversation_id).toBe(imported.conversation_id)
    // No answer followed it, so the next Run sends it.
    expect(peekLostRequest(SESSION)).toMatchObject({ conversationId: imported.conversation_id, text: "Old request", unsent: true })

    await compaction([user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")], hook)
    const again = runs[3]!.request
    expect(again.action.summarize_action).toEqual({})
    expect(again.conversation_id).toBe(imported.conversation_id)
    expect(again.conversation_group_id).toBe(group)
    expect(again.action.user_message_action).toBeUndefined()
    await read({ prompt: [summaryCopy()], tools })
    expect(runs[4]!.request.action.user_message_action.user_message.text).toContain("Old request")
  })

  it.each([
    { scenario: "the host replaces its history", restarted: false },
    { scenario: "the provider restarts", restarted: true },
    { scenario: "the host retries the wake after restart", restarted: true, repeatsWake: true },
    { scenario: "the summary fails and is retried", restarted: false, failsFirst: true },
    { scenario: "the notice was already reported", restarted: true, reported: true },
  ])("keeps an idle shell notice across in-place compaction when $scenario", async ({ restarted, repeatsWake, failsFirst, reported }) => {
    script = failsFirst ? failFirstSummary() : (run, message) => answer(run, message)
    const start = user("Start the server")
    const hostShellId = "sh_idle"
    trackNativeShellNotice({ sessionKey: SESSION, shellId: 9, command: "serve", hostShellId })
    if (reported) markShellCompletionSeen(SESSION, 9)
    expect(textOf(await read({ prompt: [start], tools }))).toBe("Cursor answer")
    expect(sessionManager.findOpenByOpenCodeSessionId(SESSION)).toBeUndefined()
    const notice = `<background-result kind="shell" id="${hostShellId}" state="completed" command="serve">\nIDLE-COMPACTION-MARKER\n</background-result>`
    const history = [start, assistant("Cursor answer"), user(notice)]
    if (failsFirst) {
      await expect(compaction(history, hook)).rejects.toThrow()
      expect((await getPersistedConversation(root, SESSION))?.hostNote).toBeUndefined()
    }
    expect(textOf(await compaction(history, hook))).toBe("CURSOR SUMMARY")
    const firstContinuation = runs.length
    expect(firstContinuation).toBe(failsFirst ? 3 : 2)
    expect(runs.at(-1)!.request.action.summarize_action).toEqual({})

    if (restarted) await restart()
    const carrier = user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")
    await read({ prompt: repeatsWake ? [carrier, user(notice)] : [carrier], tools })
    const resumed = runs[firstContinuation]!.request
    expect(resumed.conversation_id).toBe(runs[0]!.request.conversation_id)
    expect(resumed.action.user_message_action.user_message.text.split("IDLE-COMPACTION-MARKER")).toHaveLength(reported ? 1 : 2)
    await read({ prompt: [carrier, assistant("Cursor answer"), user(notice), user("Next")], tools })
    expect(runs[firstContinuation + 1]!.request.action.user_message_action.user_message.text).not.toContain("IDLE-COMPACTION-MARKER")
  })

  it.each([
    { restarted: false, imports: false },
    { restarted: true, imports: false },
    { restarted: true, imports: true },
  ])("delivers once a notice that trailed the held step compaction ended (restart: $restarted, import: $imports)", async ({ restarted, imports }) => {
    script = heldFirst({ endsWithoutTurnEnded: imports })
    const first = await read({ prompt: [user("Run make")], tools })
    const call = first.find((part) => part.type === "tool-call")
    const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
    trackNativeShellNotice({ sessionKey: SESSION, shellId: 9, command: "serve", hostShellId: "sh_bg9" })
    const notice = '<background-result kind="shell" id="sh_bg9" state="completed" command="serve">\nBG-OUTPUT-9999\n</background-result>'
    const hookPrompt: LanguageModelV3Prompt = [
      user("Run make"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
      user(notice),
    ]
    expect(textOf(await compaction(hookPrompt, hook))).toBe("CURSOR SUMMARY")
    expect(runs[imports ? 2 : 1]!.request.action.summarize_action).toEqual({})
    await Bun.sleep(0)
    if (restarted) await restart()

    const carrier = user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")
    await read({ prompt: [carrier], tools })
    await read({ prompt: [carrier, assistant("Cursor answer"), user("Next")], tools })
    const sent = runs.map((run) => JSON.stringify(run.request) + JSON.stringify(run.received))
    expect(sent.join("\n").split("BG-OUTPUT-9999")).toHaveLength(2)
    expect(sent[imports ? 1 : 2]).toContain("BG-OUTPUT-9999")
  })

  it.each(["a bridged todowrite", "an aborted bash", "only a bridged todowrite"])("delivers once after the compaction a notice that trailed a held step ending in %s", async (last) => {
    const todo = { update_todos_tool_call: { args: { todos: [{ id: "todo", content: "Review the logs", status: 1 }] } } }
    script = (run, message) => {
      if (runs.indexOf(run) !== 0) return answer(run, message)
      if (message.run_request) {
        run.send({ conversation_checkpoint_update: checkpoint(1) })
        const onlyMirror = last === "only a bridged todowrite"
        run.send({ interaction_update: { tool_requests_listed: { call_count: onlyMirror ? 1 : 2 } } })
        if (!onlyMirror) run.send({ exec_server_message: { id: 1, shell_args: { command: "ls -la", tool_call_id: "call-make" } } })
        if (last.includes("todowrite")) {
          run.send({ interaction_update: { tool_call_started: { call_id: "todo-call", tool_call: todo } } })
          run.send({ interaction_update: { tool_call_completed: { call_id: "todo-call", tool_call: todo } } })
        } else {
          // Read-only, so the step's two shells run together instead of the second waiting for the first's result.
          run.send({ exec_server_message: { id: 2, shell_args: { command: "ls -la src", tool_call_id: "call-list" } } })
        }
      } else if (message.exec_client_message) {
        run.send({ interaction_update: { tool_call_completed: {
          call_id: "call-make", tool_call: { shell_tool_call: { args: { command: "make" } } },
        } } })
        run.send({ conversation_checkpoint_update: checkpoint(2) })
        run.send({ interaction_update: { turn_ended: {} } })
        run.end()
      }
    }
    const todoTool = { type: "function" as const, name: "todowrite", inputSchema: { type: "object", properties: { todos: { type: "array" } } } }
    const first = await read({ prompt: [user("Run make")], tools: [...tools, todoTool] })
    const calls = first.flatMap((part) => part.type === "tool-call" ? [part] : [])
    expect(calls).toHaveLength(last === "only a bridged todowrite" ? 1 : 2)
    if (last === "only a bridged todowrite") {
      const held = runs[0]!
      held.send({ conversation_checkpoint_update: checkpoint(2) })
      held.send({ interaction_update: { turn_ended: {} } })
    }
    if (last === "an aborted bash") {
      expect(sessionManager.markExecAborted(sessionManager.findOpenByOpenCodeSessionId(SESSION)!, 2)).toBe(true)
    }
    trackNativeShellNotice({ sessionKey: SESSION, shellId: 9, command: "serve", hostShellId: "sh_bg9" })
    const notice = '<background-result kind="shell" id="sh_bg9" state="completed" command="serve">\nBG-OUTPUT-9999\n</background-result>'
    const hookPrompt: LanguageModelV3Prompt = [
      user("Run make"),
      { role: "assistant", content: calls.map((call) => ({ type: "tool-call" as const, toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) })) },
      { role: "tool", content: calls.map((call) => ({ type: "tool-result" as const, toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text" as const, value: "done" } })) },
      user(notice),
    ]
    expect(textOf(await compaction(hookPrompt, hook))).toBe("CURSOR SUMMARY")
    expect(runs[1]!.request.action.summarize_action).toEqual({})
    await Bun.sleep(0)

    const carrier = user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")
    await read({ prompt: [carrier], tools })
    await read({ prompt: [carrier, assistant("Cursor answer"), user("Next")], tools })
    const sent = runs.map((run) => JSON.stringify(run.request) + JSON.stringify(run.received))
    expect(sent.join("\n").split("BG-OUTPUT-9999")).toHaveLength(2)
    expect(sent[2]).toContain("BG-OUTPUT-9999")
  })

  it("recognizes the assistant answer included in the imported history after restart", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const history = [user("Hello"), assistant("Other model's answer")]
    await compaction(history, hook)
    const imported = runs[1]!.request
    expect(seedText(imported.action.user_message_action)).toContain("Other model's answer")
    const summary = runs[2]!.request
    await restart()
    await compaction(history, hook)
    expect(runs).toHaveLength(4)
    expect(runs[3]!.request.action.summarize_action).toEqual({})
    expect(runs[3]!.request.conversation_id).toBe(summary.conversation_id)
  })

  const toolCallHistory: LanguageModelV3Prompt = [
    user("Build it"),
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_other", toolName: "bash", input: { command: "make" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call_other", toolName: "bash", output: { type: "text", value: "built" } }] },
  ]

  it("resumes an import whose latest answer is a tool call after its summary failed", async () => {
    script = failFirstSummary()
    await expect(compaction(toolCallHistory, hook)).rejects.toBeInstanceOf(Error)
    const imported = runs[0]!.request
    await read({ prompt: [...toolCallHistory, user("Next")], tools })
    expect(runs[2]!.request.conversation_id).toBe(imported.conversation_id)
    expect(runs[2]!.request.conversation_state?.length).toBeGreaterThan(0)
  })

  it.each([false, true])("summarizes an import whose latest answer is a tool call in place when the compaction is retried after its summary failed (restart: %p)", async (restarted) => {
    script = failFirstSummary()
    await expect(compaction(toolCallHistory, hook)).rejects.toBeInstanceOf(Error)
    const imported = runs[0]!.request
    if (restarted) {
      await restart()
      resetTurnProvenanceForTests()
    }
    expect(textOf(await compaction(toolCallHistory, hook))).toBe("CURSOR SUMMARY")
    expect(runs).toHaveLength(3)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs[2]!.request.conversation_id).toBe(imported.conversation_id)
  })

  it("imports again when the history lacked the result of its latest tool call", async () => {
    script = failFirstSummary()
    await expect(compaction(toolCallHistory.slice(0, 2), hook)).rejects.toBeInstanceOf(Error)
    await compaction(toolCallHistory, hook)
    const again = runs[2]!.request
    expect(again.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(again.action.user_message_action)).toContain("built")
  })

  it("imports a lost request the host transcript omitted, on the 2.x hook and the 1.x transcript", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: "Old request", latest: "Old request" })
    await compaction([user("Hello"), assistant("Cursor answer")], hook)
    expect(seedText(runs[1]!.request.action.user_message_action)).toContain("Old request")
    expect(runs[1]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)

    await restart()
    runs = []
    await read({ prompt: [user("Hello")], tools })
    const again = runs[0]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: again, checkpoint: getCheckpoint(again), text: "Old request", latest: "Old request" })
    await compaction([user("<conversation>\n[User]: Hello\n</conversation>\n\nSummarize.")])
    expect(runs[1]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(runs[1]!.request.action.user_message_action)).toContain("Old request")
  })

  it("imports the latest lost request even when its text occurs in older transcript content", async () => {
    script = (run, message) => answer(run, message)
    const request = "Use blue"
    const cases: { prompt: LanguageModelV3Prompt; options: Record<string, unknown> }[] = [
      { prompt: [user("Do not Use blue"), assistant("Use blue")], options: hook },
      { prompt: [user("<conversation>\n[User]: Use blue\n\n[Assistant]: Used blue\n\n[User]: Switch to red\n</conversation>\n\nSummarize.")], options: {} },
    ]
    for (const { prompt, options } of cases) {
      await read({ prompt: [user("Hello")], tools })
      const liveId = runs.at(-1)!.request.conversation_id
      rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: request })
      await compaction(prompt, options)
      const action = runs.at(-2)!.request.action.user_message_action
      expect(action.user_message.text).toBe(HISTORY_IMPORT_ACK)
      expect(action.prepend_user_messages.at(-1).text).toContain("<user>\nUse blue\n</user>")
    }
  })

  it("imports a completed request when Cursor only echoed its starting checkpoint", async () => {
    script = (run, message) => {
      if (message.run_request && runs.length === 2) {
        run.send({ interaction_update: { text_delta: { text: "Blue it is" } } })
        run.send({ conversation_checkpoint_update: checkpoint(1) })
        run.send({ interaction_update: { turn_ended: {} } })
        run.end()
      } else {
        answer(run, message)
      }
    }
    await read({ prompt: [user("Hello")], tools })
    await read({ prompt: [user("Hello"), assistant("Cursor answer"), user("Use blue")], tools })
    expect(hasLostRequest(SESSION)).toBe(true)
    await restart()
    await compaction([user("Hello"), assistant("Cursor answer"), user("Use blue"), assistant("Blue it is")], hook)
    const imported = runs[2]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(imported.action.user_message_action).match(/Use blue/g)).toHaveLength(1)
  })

  it("retains the last checkpoint and omitted request when the history import fails before checkpointing", async () => {
    script = (run, message) => {
      if (message.run_request && runs.length === 2) {
        rejectRun(run, "permission_denied")
      } else {
        answer(run, message)
      }
    }
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: "Use blue" })
    await expect(compaction([user("Hello")], hook)).rejects.toBeInstanceOf(Error)
    expect(Array.from(getCheckpoint(liveId) ?? [])).toEqual(Array.from(checkpoint(1)))
    expect(hasLostRequest(SESSION)).toBe(true)
    await compaction([user("Hello")], hook)
    expect(seedText(runs[2]!.request.action.user_message_action)).toContain("Use blue")
  })

  it("keeps a failed history rewrite available after restart and consumes it on retry", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    const before = Array.from(getCheckpoint(liveId)!)
    await noteHostHistoryRewrite(root, SESSION, "evt_rewrite_import_retry")
    await restart()
    script = (run, message) => { if (message.run_request) rejectRun(run, "permission_denied") }
    const history = [user("Rewritten host history")]
    await expect(compaction(history, hook)).rejects.toBeInstanceOf(Error)
    expect(Array.from(getCheckpoint(liveId) ?? [])).toEqual(before)
    expect(getCheckpoint(runs[1]!.request.conversation_id)).toBeUndefined()
    await restart()
    script = (run, message) => answer(run, message)
    await compaction(history, hook)
    const imported = runs[2]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(imported.action.user_message_action)).toContain("Rewritten host history")
    await restart()
    await compaction(history, hook)
    expect(runs).toHaveLength(5)
    expect(runs[4]!.request.conversation_id).toBe(imported.conversation_id)
  })

  it("fails safely when the measured seed budget would remove the uncheckpointed request", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    const request = measuredFiller(MEASURED)
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: request })
    await expect(compaction([user("Hello")], { ...hook, [CURSOR_WIRE_MODEL_ID_KEY]: MEASURED }))
      .rejects.toThrow("would discard an uncheckpointed request")
    expect(runs).toHaveLength(1)
    expect(Array.from(getCheckpoint(liveId) ?? [])).toEqual(Array.from(checkpoint(1)))
    expect(hasLostRequest(SESSION)).toBe(true)
  })

  it("cancels the staged import without replacing the prior checkpoint", async () => {
    let acknowledgeImport: () => void = () => {}
    const importPumping = new Promise<void>((resolve) => { acknowledgeImport = resolve })
    script = (run, message) => {
      if (message.run_request?.action.user_message_action?.user_message.text === HISTORY_IMPORT_ACK) {
        run.send({ conversation_checkpoint_update: checkpoint(2) })
        run.send({ exec_server_message: { id: 9, request_context_args: {} } })
      } else if (message.exec_client_message?.request_context_result) {
        acknowledgeImport()
      } else if (message.conversation_action?.cancel_action) {
        run.send({ interaction_update: { turn_ended: {} } })
        run.end()
      } else {
        answer(run, message)
      }
    }
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: "Use blue" })
    const pending = compaction([user("Hello")], hook).catch((error: unknown) => error)
    await importPumping
    const imported = runs[1]!.request.conversation_id
    await stopAfterEarlierCalls()
    expect(await pending).toBeInstanceOf(Error)
    expect(runs[1]!.received.some((message) => message.conversation_action?.cancel_action)).toBe(true)
    expect(getCheckpoint(imported)).toBeUndefined()
    expect(Array.from(getCheckpoint(liveId) ?? [])).toEqual(Array.from(checkpoint(1)))
    expect(hasLostRequest(SESSION)).toBe(true)
  })

  it.each(["fails", "is stopped", "succeeds"])("sends a restored held Run's note once when its staged import %s", async (ending) => {
    script = (run, message) => {
      if (runs.indexOf(run) === 1) {
        if (message.run_request) {
          run.send({ conversation_checkpoint_update: checkpoint(2) })
          run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
        }
        return
      }
      if (ending !== "succeeds" && message.run_request?.action.user_message_action?.user_message.text === HISTORY_IMPORT_ACK) {
        if (ending === "fails") rejectRun(run, "permission_denied")
        return
      }
      if (message.conversation_action?.cancel_action) return run.end()
      answer(run, message)
    }
    await read({ prompt: [user("Hello")], tools })
    const turn = [user("Hello"), assistant("Cursor answer"), user("<system-update>NOTE-99 shell finished</system-update>"), user("Run make")]
    const first = await read({ prompt: turn, tools })
    expect(JSON.stringify(runs[1]!.request.action.user_message_action)).toContain("NOTE-99")
    const call = first.find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected the held shell call")
    const liveId = runs[1]!.request.conversation_id
    await notifyHostInterrupt(SESSION, "shutdown")
    await restart()
    resetTurnProvenanceForTests()
    resetFrozenRequestContextsForTests()
    const history: LanguageModelV3Prompt = [...turn,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
    ]
    const compacted = compaction(history, hook).then(() => undefined, (error: unknown) => error)
    if (ending === "is stopped") {
      while (runs.length < 3) await Bun.sleep(5)
      await stopAfterEarlierCalls()
    }
    const failure = await compacted
    expect(runs[2]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    if (ending === "succeeds") {
      expect(failure).toBeUndefined()
      // The main Run after the import continues on the summary, which need not hold the note.
      await read({ prompt: [user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")], tools })
      const next = runs.at(-1)!.request
      expect(next.conversation_id).toBe(runs[2]!.request.conversation_id)
      expect(next.action.user_message_action.user_message.text).toContain("NOTE-99")
      return
    }
    expect(failure).toBeInstanceOf(Error)
    await read({ prompt: [...history, user("Next step")], tools })
    const next = runs.at(-1)!.request
    // The checkpoint the next Run resumes already holds the note.
    expect(next.conversation_id).toBe(liveId)
    expect(Array.from(next.conversation_state)).toEqual(Array.from(checkpoint(2)))
    expect(JSON.stringify(next.action.user_message_action)).not.toContain("NOTE-99")
  })

  it("does not send a restored held Run's note again on the import's checkpoint after its summary failed", async () => {
    script = (run, message) => {
      if (runs.indexOf(run) === 1) {
        if (message.run_request) {
          run.send({ conversation_checkpoint_update: checkpoint(2) })
          run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
        }
        return
      }
      if (message.run_request?.action.summarize_action) return rejectRun(run, "resource_exhausted")
      answer(run, message)
    }
    await read({ prompt: [user("Hello")], tools })
    const turn = [user("Hello"), assistant("Cursor answer"), user("<system-update>NOTE-99 shell finished</system-update>"), user("Run make")]
    const call = (await read({ prompt: turn, tools })).find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected the held shell call")
    await notifyHostInterrupt(SESSION, "shutdown")
    await restart()
    resetTurnProvenanceForTests()
    resetFrozenRequestContextsForTests()
    const history: LanguageModelV3Prompt = [...turn,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
    ]
    expect(await compaction(history, hook).then(() => undefined, (error: unknown) => error)).toBeInstanceOf(Error)
    const imported = runs[2]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(imported.action.user_message_action)).toContain("NOTE-99")
    await read({ prompt: [...history, user("Next step")], tools })
    const next = runs.at(-1)!.request
    expect(next.conversation_id).toBe(imported.conversation_id)
    expect(next.conversation_state?.length).toBeGreaterThan(0)
    expect(JSON.stringify(next.action.user_message_action)).not.toContain("NOTE-99")
  })

  it("discards an in-flight summary when a newer request failed on the same checkpoint", async () => {
    let acknowledgeSummary: () => void = () => {}
    const summaryPumping = new Promise<void>((resolve) => { acknowledgeSummary = resolve })
    script = (run, message) => {
      if (message.run_request?.action.summarize_action) {
        run.send({ exec_server_message: { id: 9, request_context_args: {} } })
      } else if (message.exec_client_message?.request_context_result) {
        acknowledgeSummary()
      } else if (message.run_request && runs.length === 3) {
        rejectRun(run, "permission_denied")
      } else {
        answer(run, message)
      }
    }
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    const pending = compaction([user("Hello"), assistant("Cursor answer")], hook).catch((error: unknown) => error)
    await summaryPumping
    const address = server.address() as net.AddressInfo
    // Keep the summary and the concurrent request on separate local connections.
    const parallelClient = http2.connect(`http://127.0.0.1:${address.port}`)
    const summaryRun = runs[1]!
    try {
      await new Promise<void>((resolve, reject) => {
        parallelClient.once("connect", () => resolve())
        parallelClient.once("error", reject)
      })
      cacheHttp2SessionForTests(ORIGIN, parallelClient)
      await expect(read({ prompt: [user("Hello"), assistant("Cursor answer"), user("Use blue")], tools }))
        .rejects.toBeInstanceOf(Error)
      expect(runs[2]?.request.action.user_message_action.user_message.text).toContain("Use blue")
    } finally {
      answer(summaryRun, { run_request: { action: { summarize_action: {} } } })
      parallelClient.destroy()
      await pending
    }
    expect(await pending).toBeInstanceOf(Error)
    expect(Array.from(getCheckpoint(liveId) ?? [])).toEqual(Array.from(checkpoint(1)))
    expect(hasLostRequest(SESSION)).toBe(true)
  })

  it("still summarizes in place over a lost request of another checkpoint or another conversation", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    const before = Array.from(getCheckpoint(liveId)!)
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: Uint8Array.of(1), text: "Stale", latest: "Stale" })
    await compaction([user("Hello"), assistant("Cursor answer")], hook)
    expect(runs[1]!.request.action.summarize_action).toEqual({})
    expect(runs[1]!.request.conversation_id).toBe(liveId)
    expect(Array.from(runs[1]!.request.conversation_state)).toEqual(before)

    rememberLostRequest({ sessionKey: SESSION, conversationId: "00000000-0000-4000-8000-000000000099", checkpoint: getCheckpoint(liveId), text: "Other conversation", latest: "Other conversation" })
    await compaction([user("Hello"), assistant("Cursor answer")], hook)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs[2]!.request.conversation_id).toBe(liveId)
    expect(hasLostRequest(SESSION)).toBe(true)
    await read({ prompt: [user("Hello"), assistant("CURSOR SUMMARY"), user("Next")], tools })
    expect(runs[3]!.request.action.user_message_action.user_message.text).toContain("Next")
    expect(runs[3]!.request.action.user_message_action.user_message.text).not.toContain("Other conversation")
    expect(hasLostRequest(SESSION)).toBe(false)
  })

  it("keeps another session's lost request, and a task session's compaction off the parent's checkpoint", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const parentId = runs[0]!.request.conversation_id
    const parentGroup = runs[0]!.request.conversation_group_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: parentId, checkpoint: getCheckpoint(parentId), text: "Old request", latest: "Old request" })
    const parentCheckpoint = Array.from(getCheckpoint(parentId)!)
    await read({ prompt: [user("Child task")], tools }, "ses_task_child")
    const childId = runs[1]!.request.conversation_id
    expect(runs[1]!.request.conversation_group_id).toBe(sessionIdToUuid("ses_task_child"))
    expect(runs[1]!.request.conversation_group_id).not.toBe(parentGroup)
    await compaction([user("Child task"), assistant("Cursor answer")], hook, "ses_task_child")
    const childCheckpoint = Array.from(getCheckpoint(childId)!)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs[2]!.request.conversation_id).toBe(childId)
    expect(Array.from(getCheckpoint(parentId)!)).toEqual(parentCheckpoint)
    expect(hasLostRequest(SESSION)).toBe(true)
    expect(hasLostRequest("ses_task_child")).toBe(false)
    await compaction([user("Hello"), assistant("Cursor answer"), user("Old request")], hook)
    expect(runs[3]!.request.conversation_id).not.toBe(parentId)
    expect(runs[3]!.request.conversation_group_id).toBe(parentGroup)
    expect(Array.from(getCheckpoint(childId)!)).toEqual(childCheckpoint)
  })

  it("imports a host history rewrite restored after a restart, once, with or without the option", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    await noteHostHistoryRewrite(root, SESSION, "evt_other_provider_compacted")
    await restart()
    await compaction(transcript(["<conversation-checkpoint>\n<summary>\nOTHER PROVIDER SUMMARY\n</summary>\n</conversation-checkpoint>"]), hook)
    const imported = runs[1]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(imported.action.user_message_action)).toContain("OTHER PROVIDER SUMMARY")
    expect(imported.conversation_id).not.toBe(liveId)
    await compaction(transcript(["OTHER PROVIDER SUMMARY"]), hook)
    expect(runs[3]!.request.action.summarize_action).toEqual({})
    expect(runs[3]!.request.conversation_id).toBe(imported.conversation_id)
    expect(runs.filter((run) => run.request.action?.user_message_action?.user_message?.text === HISTORY_IMPORT_ACK)).toHaveLength(1)

    await restart()
    runs = []
    await read({ prompt: [user("Hello")], tools })
    await noteHostHistoryRewrite(root, SESSION, "evt_option_and_snapshot")
    await restart()
    await compaction(transcript(["<conversation-checkpoint>\n<summary>\nOTHER PROVIDER SUMMARY\n</summary>\n</conversation-checkpoint>"]),
      { ...hook, [CURSOR_HISTORY_REWRITE_OPTION]: true })
    expect(runs[1]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(runs.filter((run) => run.request.action?.user_message_action?.user_message?.text === HISTORY_IMPORT_ACK)).toHaveLength(1)
  })

  it("lets the next ordinary turn consume a restored rewrite, so a later compaction stays on that checkpoint", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await noteHostHistoryRewrite(root, SESSION, "evt_then_turn")
    await restart()
    await read({ prompt: [user("<conversation-checkpoint>\n<summary>\nOTHER PROVIDER SUMMARY\n</summary>\n</conversation-checkpoint>")], tools })
    await settleRunSavesForTests()
    const turned = runs[1]!.request.conversation_id
    expect(turned).not.toBe(runs[0]!.request.conversation_id)
    expect(runs[1]!.request.conversation_state?.length ?? 0).toBe(0)
    await compaction([user("OTHER PROVIDER SUMMARY"), user("Next")], hook)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs[2]!.request.conversation_id).toBe(turned)
  })

  it.each(["none", "before the turn", "after the turn"])("forgets a steer another provider's compaction absorbed when the next turn fails before its Run (restart: %s)",
    async (restarted) => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      unansweredSteer({ promoted: true, checkpointed: false })
      await settleRunSavesForTests()
      const saved = (await getPersistedConversation(root, SESSION))!
      await persistConversation(root, { ...saved, earlySteers: serializeEarlySteers(SESSION) })
      await noteHostHistoryRewrite(root, SESSION, "evt_other_provider_compacted")
      const restartHost = async () => {
        await restart()
        resetHostSteersForTests()
      }
      if (restarted === "before the turn") await restartHost()
      const history: LanguageModelV3Prompt = [
        { role: "system", content: measuredOverflowSystem(MEASURED) },
        user("<conversation-checkpoint>\n<summary>\nOTHER PROVIDER SUMMARY\n</summary>\n</conversation-checkpoint>"),
        user("Next"),
      ]
      const settings = { [CURSOR_WIRE_MODEL_ID_KEY]: MEASURED }
      const turn = await read({ prompt: history, tools, providerOptions: { cursor: settings } })
        .then(() => undefined, (error: unknown) => error)
      expect(APICallError.isInstance(turn) && turn.statusCode).toBe(413)
      expect(runs).toHaveLength(1)
      if (restarted === "after the turn") await restartHost()

      expect(textOf(await compaction(history, { ...hook, ...settings }))).toBe("CURSOR SUMMARY")
      expect(runs[1]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
      expect(runs[2]!.request.action.summarize_action).toEqual({})
    })

  it.each(["none", "before the turn", "after the turn"])("still refuses to drop a steer Cursor never answered when the rebuilt next turn fails before its Run (restart: %s)",
    async (restarted) => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      unansweredSteer({ promoted: true, checkpointed: false })
      await settleRunSavesForTests()
      const saved = (await getPersistedConversation(root, SESSION))!
      await persistConversation(root, { ...saved, earlySteers: serializeEarlySteers(SESSION) })
      const restartHost = async () => {
        await restart()
        resetHostSteersForTests()
      }
      if (restarted === "before the turn") await restartHost()
      const history: LanguageModelV3Prompt = [
        { role: "system", content: measuredOverflowSystem(MEASURED) },
        ...steerHistory,
        user("Next"),
      ]
      const settings = { [CURSOR_WIRE_MODEL_ID_KEY]: MEASURED }
      const turn = await read({ prompt: history, tools, providerOptions: { cursor: settings } })
        .then(() => undefined, (error: unknown) => error)
      expect(APICallError.isInstance(turn) && turn.statusCode).toBe(413)
      expect(runs).toHaveLength(1)
      if (restarted === "after the turn") await restartHost()

      await expect(compaction(history, { ...hook, ...settings })).rejects.toThrow("would discard a promoted steer")
      expect(runs).toHaveLength(1)
    })

  it("forgets the replaced conversation's steer receipts once the rebuilt turn's Run opens", async () => {
    script = (run, message) => {
      if (!message.run_request) return
      if (runs.length === 1) return answer(run, message)
      rejectRun(run, "permission_denied")
    }
    await read({ prompt: [user("Hello")], tools })
    unansweredSteer({ promoted: true, checkpointed: false })
    await settleRunSavesForTests()
    const saved = (await getPersistedConversation(root, SESSION))!
    await persistConversation(root, { ...saved, earlySteers: serializeEarlySteers(SESSION) })
    await expect(read({ prompt: [...steerHistory, user("Next")], tools })).rejects.toBeInstanceOf(Error)
    expect(runs).toHaveLength(2)
    await restart()
    resetHostSteersForTests()
    expect((await getPersistedConversation(root, SESSION))?.earlySteers).toBeUndefined()
  })

  it.each(["opens its Run", "takes over a host history rewrite"])(
    "forgets receipts kept by a rebuilt turn that failed before its Run once the next turn %s", async (next) => {
      script = (run, message) => {
        if (!message.run_request) return
        if (runs.length === 2 && next === "opens its Run") return rejectRun(run, "permission_denied")
        answer(run, message)
      }
      await read({ prompt: [user("Hello")], tools })
      unansweredSteer({ promoted: true, checkpointed: false })
      await settleRunSavesForTests()
      const saved = (await getPersistedConversation(root, SESSION))!
      await persistConversation(root, { ...saved, earlySteers: serializeEarlySteers(SESSION) })
      const settings = { [CURSOR_WIRE_MODEL_ID_KEY]: MEASURED }
      const oversized: LanguageModelV3Prompt = [
        { role: "system", content: measuredOverflowSystem(MEASURED) },
        ...steerHistory,
        user("Next"),
      ]
      const tooLarge = async () => {
        const turn = await read({ prompt: oversized, tools, providerOptions: { cursor: settings } })
          .then(() => undefined, (error: unknown) => error)
        expect(APICallError.isInstance(turn) && turn.statusCode).toBe(413)
      }
      await tooLarge()
      if (next === "opens its Run") {
        await expect(read({ prompt: [...steerHistory, user("Next")], tools })).rejects.toBeInstanceOf(Error)
        expect(runs).toHaveLength(2)
      } else {
        await noteHostHistoryRewrite(root, SESSION, "evt_compacted_after_413")
        await tooLarge()
        expect(runs).toHaveLength(1)
      }
      await restart()
      resetHostSteersForTests()
      expect((await getPersistedConversation(root, SESSION))?.earlySteers).toBeUndefined()
      expect(textOf(await compaction([user("Hello"), assistant("Hi"), user("Next")], hook))).toBe("CURSOR SUMMARY")
    })

  it("keeps a waiting host note over a restart when the rebuilt turn failed before its Run", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const note = "Instructions from: /repo/AGENTS.md\nUse BAZEL-77."
    restorePersistedHostNotes(SESSION, encodePersistedHostNotes([note]))
    const rebuilt = [user("Hello"), assistant("Reply from another model"), user("Next")]
    const turn = await read({
      prompt: [{ role: "system", content: measuredOverflowSystem(MEASURED) }, ...rebuilt], tools,
      providerOptions: { cursor: { [CURSOR_WIRE_MODEL_ID_KEY]: MEASURED } },
    }).then(() => undefined, (error: unknown) => error)
    expect(APICallError.isInstance(turn) && turn.statusCode).toBe(413)
    expect(runs).toHaveLength(1)
    await restart()
    resetFrozenRequestContextsForTests()

    await read({ prompt: rebuilt, tools })
    const next = runs[1]!.request
    // The replaced checkpoint is gone; the turn seeds from host history.
    expect(next.conversation_state?.length ?? 0).toBe(0)
    expect(seedText(next.action.user_message_action)).toContain("Reply from another model")
    expect(JSON.stringify(next.action.user_message_action).split("BAZEL-77")).toHaveLength(2)
  })

  it("still rebuilds the turn, with its waiting note, when saving the reset conversation fails", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await settleRunSavesForTests()
    restorePersistedHostNotes(SESSION, encodePersistedHostNotes(["Instructions from: /repo/AGENTS.md\nUse BAZEL-77."]))
    let failedSaves = 0
    setConversationPersistenceHookForTests((phase) => {
      if (phase !== "before-write" || runs.length > 1) return
      failedSaves++
      throw new Error("disk full")
    })
    try {
      const turn = [user("Hello"), assistant("Reply from another model"), user("Next")]
      expect(textOf(await read({ prompt: turn, tools }))).toBe("Cursor answer")
    } finally {
      setConversationPersistenceHookForTests(undefined)
    }
    expect(failedSaves).toBe(1)
    const rebuilt = runs[1]!.request
    expect(rebuilt.conversation_id).not.toBe(runs[0]!.request.conversation_id)
    expect(JSON.stringify(rebuilt.action.user_message_action).split("BAZEL-77")).toHaveLength(2)
    expect((await getPersistedConversation(root, SESSION))?.conversationId).toBe(rebuilt.conversation_id)
  })

  it("forgets receipts one module copy kept once another copy's next turn opens its Run", async () => {
    script = (run, message) => {
      if (!message.run_request) return
      if (runs.length === 2) return rejectRun(run, "permission_denied")
      answer(run, message)
    }
    await read({ prompt: [user("Hello")], tools })
    unansweredSteer({ promoted: true, checkpointed: false })
    await settleRunSavesForTests()
    const saved = (await getPersistedConversation(root, SESSION))!
    await persistConversation(root, { ...saved, earlySteers: serializeEarlySteers(SESSION) })
    const settings = { [CURSOR_WIRE_MODEL_ID_KEY]: MEASURED }
    const oversized: LanguageModelV3Prompt = [
      { role: "system", content: measuredOverflowSystem(MEASURED) },
      ...steerHistory,
      user("Next"),
    ]
    const turn = await read({ prompt: oversized, tools, providerOptions: { cursor: settings } })
      .then(() => undefined, (error: unknown) => error)
    expect(APICallError.isInstance(turn) && turn.statusCode).toBe(413)
    await withEarlierCopy(async ({ language }) => {
      await expect(read({ prompt: [...steerHistory, user("Next")], tools }, SESSION, language)).rejects.toBeInstanceOf(Error)
    })
    expect(runs).toHaveLength(2)
    await restart()
    resetHostSteersForTests()
    expect((await getPersistedConversation(root, SESSION))?.earlySteers).toBeUndefined()
    expect(textOf(await compaction([user("Hello"), assistant("Hi"), user("Next")], hook))).toBe("CURSOR SUMMARY")
  })

  it("imports when the call carries opencodeHistoryRewrite, and again only while the call still carries it", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    await compaction([user("<conversation-checkpoint>\n<summary>\nOTHER PROVIDER SUMMARY\n</summary>\n</conversation-checkpoint>")],
      { ...hook, [CURSOR_HISTORY_REWRITE_OPTION]: true })
    const imported = runs[1]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(imported.conversation_id).not.toBe(liveId)
    await compaction([user("OTHER PROVIDER SUMMARY")], hook)
    expect(runs[3]!.request.action.summarize_action).toEqual({})
    expect(runs[3]!.request.conversation_id).toBe(imported.conversation_id)
    await compaction([user("OTHER PROVIDER SUMMARY")], { ...hook, [CURSOR_HISTORY_REWRITE_OPTION]: true })
    expect(runs[4]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(runs[4]!.request.conversation_id).not.toBe(imported.conversation_id)
    expect(runs[4]!.request.conversation_group_id).toBe(sessionIdToUuid(SESSION))
  })

  it("drains a pending tool turn before summarizing, and a lost request for that pre-drain checkpoint stays in place", async () => {
    script = heldFirst()
    const first = await read({ prompt: [user("Run make")], tools })
    const liveId = runs[0]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: "Run make", latest: "Run make" })
    const call = first.find((part) => part.type === "tool-call")
    expect(call?.type).toBe("tool-call")
    const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
    await compaction([
      user("Run make"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
    ], hook)
    expect(JSON.stringify(runs[0]!.received.find((message) => message.exec_client_message))).toContain("built")
    expect(runs[1]!.request.action.summarize_action).toEqual({})
    expect(runs[1]!.request.conversation_id).toBe(liveId)
    expect(Array.from(runs[1]!.request.conversation_state)).toEqual(Array.from(checkpoint(2)))
  })

  it("closes a pending Run when history was replaced, instead of leaving its exec open", async () => {
    script = heldFirst()
    await read({ prompt: [user("Run make")], tools })
    const prior = sessionManager.findOpenByOpenCodeSessionId(SESSION)
    expect(prior?.pending.size).toBeGreaterThan(0)
    await compaction([user("Run make"), assistant("working")], { ...hook, [CURSOR_HISTORY_REWRITE_OPTION]: true })
    expect(prior!.closed).toBe(true)
    expect(runs[0]!.received.some((message) => message.exec_client_message)).toBe(false)
    expect(runs[1]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs[2]!.request.conversation_id).toBe(runs[1]!.request.conversation_id)
  })

  it("leaves a pending Run open when a compaction that would replace history is already aborted", async () => {
    script = heldFirst()
    await read({ prompt: [user("Run make")], tools })
    const prior = sessionManager.findOpenByOpenCodeSessionId(SESSION)
    const liveId = runs[0]!.request.conversation_id
    const before = Array.from(getCheckpoint(liveId)!)
    const abort = new AbortController()
    abort.abort()
    const failure = await read({
      prompt: [user("Run make")],
      tools: [],
      abortSignal: abort.signal,
      providerOptions: {
        cursor: {
          [CURSOR_COMPACTION_OPTION]: true,
          [CURSOR_COMPACTION_HOOK_OPTION]: "hook",
          [CURSOR_HISTORY_REWRITE_OPTION]: true,
        },
      },
    }).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(prior!.closed).toBe(false)
    expect(runs).toHaveLength(1)
    expect(Array.from(getCheckpoint(liveId)!)).toEqual(before)
  })

  it("does not remint when a compaction that would import is already aborted", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    const before = Array.from(getCheckpoint(liveId)!)
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: "Old request", latest: "Old request" })
    const abort = new AbortController()
    abort.abort()
    const failure = await read({
      prompt: [user("Hello"), assistant("Cursor answer"), user("Old request")],
      tools: [],
      abortSignal: abort.signal,
      providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true, ...hook } },
    }).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(runs).toHaveLength(1)
    expect(Array.from(getCheckpoint(liveId) ?? [])).toEqual(before)
    expect(hasLostRequest(SESSION)).toBe(true)
  })

  it("retries an unusable summary after the import, on the imported checkpoint", async () => {
    script = summaries("[toxicity=0]<bos>", "CURSOR SUMMARY")
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: "Old request", latest: "Old request" })
    expect(textOf(await compaction([user("Hello"), user("Old request")], hook))).toBe("CURSOR SUMMARY")
    const imported = runs[1]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    const [first, second] = [runs[2]!.request, runs[3]!.request]
    expect(first.action.summarize_action).toEqual({})
    expect(second.action.summarize_action).toEqual({})
    expect(first.conversation_id).toBe(imported.conversation_id)
    expect(second.conversation_id).toBe(imported.conversation_id)
    expect(Array.from(first.conversation_state)).toEqual(Array.from(checkpoint(2)))
    expect(Array.from(second.conversation_state)).toEqual(Array.from(checkpoint(2)))
  })

  it("keeps the imported checkpoint when both summaries are unusable, and the next turn resumes it", async () => {
    script = summaries("[toxicity=0]<bos>", "[toxicity=0]<bos>")
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: "Old request", latest: "Old request" })
    const failure = await compaction([user("Hello"), user("Old request")], hook).then(() => undefined, (error: unknown) => error)
    expect(APICallError.isInstance(failure)).toBe(true)
    const error = failure as APICallError
    expect(error.statusCode).toBe(400)
    expect(error.responseHeaders?.["x-should-retry"]).toBe("false")
    const imported = runs[1]!.request
    const importedCheckpoint = Array.from(getCheckpoint(imported.conversation_id)!)
    expect(imported.conversation_id).not.toBe(liveId)
    expect(getCheckpoint(liveId)).toBeUndefined()
    expect(runs.filter((run) => run.request.action?.summarize_action)).toHaveLength(2)
    await read({ prompt: [user("Hello"), user("Old request"), user("Next")], tools })
    const next = runs.at(-1)!.request
    expect(next.conversation_id).toBe(imported.conversation_id)
    expect(Array.from(next.conversation_state)).toEqual(importedCheckpoint)
  })

  it("summarizes in place after a summary replaces the checkpoint a lost request was bound to", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    const original = getCheckpoint(liveId)
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: original, text: "Old request", latest: "Old request" })
    // The record matches, so this compaction imports. A later lost request bound to the
    // pre-summary checkpoint must not import again once the summary has replaced it.
    await compaction([user("Hello"), user("Old request")], hook)
    const importedId = runs[1]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: importedId, checkpoint: original, text: "Stale after summary", latest: "Stale after summary" })
    const current = Array.from(getCheckpoint(importedId)!)
    await compaction([user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")], hook)
    expect(runs[3]!.request.action.summarize_action).toEqual({})
    expect(runs[3]!.request.conversation_id).toBe(importedId)
    expect(Array.from(runs[3]!.request.conversation_state)).toEqual(current)
  })
})

describe("native compaction occupancy and a second summary", () => {
  const occupancyCheckpoint = () => encodeMessage("ConversationStateStructure", {
    token_details: { used_tokens: 6299, max_tokens: 200_000 },
  })

  it("keeps the summary checkpoint's occupancy, and the compaction finish stays unbilled", async () => {
    script = (run, message) => {
      if (!message.run_request) return
      if (message.run_request.action?.summarize_action) {
        run.send({ interaction_update: { summary: { summary: "CURSOR SUMMARY" } } })
        run.send({ conversation_checkpoint_update: occupancyCheckpoint() })
        run.send({ interaction_update: { turn_ended: {} } })
        run.end()
        return
      }
      if (runs.length === 1) {
        answer(run, message)
        return
      }
      // The next turn sends no new occupancy. Its finish reports the summary checkpoint.
      run.send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
      run.send({ interaction_update: { turn_ended: {} } })
      run.end()
    }
    await read({ prompt: [user("Hello")], tools })
    const parts = await compaction([user("Summarize.")])
    const finish = parts.find((part) => part.type === "finish")
    expect(finish?.type === "finish" && finish.usage).toEqual(emptyLanguageModelV3Usage())
    expect(finish?.type === "finish" && finish.providerMetadata?.copilot).toEqual({ totalNanoAiu: 0 })
    expect(finish?.type === "finish" && finish.providerMetadata?.cursor?.occupancyOnly).toBe(true)
    expect(decodeConversationTokenDetails(getCheckpoint(runs[0]!.request.conversation_id))?.usedTokens).toBe(6299)

    const next = await read({
      prompt: [user("Hello"), assistant("Cursor answer"), user("Summarize."), assistant("CURSOR SUMMARY"), user("Next")],
      tools,
    })
    const nextFinish = next.find((part) => part.type === "finish")
    const context = nextFinish?.type === "finish" ? nextFinish.providerMetadata?.cursor?.context as { usedTokens?: number } | undefined : undefined
    expect(context?.usedTokens).toBe(6299)
  })

  it("summarizes a second time on the same conversation and leaves only that summary out", async () => {
    const summaries = ["FIRST SUMMARY", "SECOND SUMMARY"]
    script = (run, message) => {
      if (!message.run_request) return
      if (message.run_request.action?.summarize_action) {
        const text = summaries.shift() ?? "UNEXPECTED SUMMARY"
        run.send({ interaction_update: { summary: { summary: text } } })
        run.send({ conversation_checkpoint_update: checkpoint(90 + runs.length) })
        run.send({ interaction_update: { turn_ended: {} } })
        run.end()
        return
      }
      answer(run, message)
    }
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    expect(textOf(await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })))
      .toBe("FIRST SUMMARY")
    await read({
      prompt: [
        user("<conversation-checkpoint>\n<summary>\nFIRST SUMMARY\n</summary>\n</conversation-checkpoint>"),
        user("Keep parseHeader"),
      ],
      tools,
    })
    expect(textOf(await compaction([
      user("Hello"),
      assistant("Cursor answer"),
      user("<conversation-checkpoint>\n<summary>\nFIRST SUMMARY\n</summary>\n</conversation-checkpoint>"),
      user("Keep parseHeader"),
    ], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }))).toBe("SECOND SUMMARY")

    const summarized = runs.filter((run) => run.request.action?.summarize_action)
    expect(summarized).toHaveLength(2)
    expect(summarized.every((run) => JSON.stringify(run.request.action.summarize_action) === "{}")).toBe(true)
    expect(summarized.every((run) => run.request.conversation_id === liveId)).toBe(true)
    expect(summarized.every((run) => run.request.action.user_message_action === undefined)).toBe(true)

    await read({
      prompt: [
        user("FIRST SUMMARY stays as an earlier note"),
        user("<conversation-checkpoint>\n<summary>\nSECOND SUMMARY\n</summary>\n</conversation-checkpoint>"),
        user("Ship the parser"),
      ],
      tools,
    })
    expect(runs).toHaveLength(5)
    const text = runs.at(-1)!.request.action.user_message_action.user_message.text as string
    expect(text).toContain("Ship the parser")
    expect(text).toContain("FIRST SUMMARY stays")
    expect(text).not.toContain("SECOND SUMMARY")
  })

  it("fails a Connect end-stream, a silent summarize stream, and a failed hook without retrying or moving the checkpoint", async () => {
    const endFrame = (payload: string) => {
      const body = Buffer.from(payload)
      const header = Buffer.alloc(5)
      header[0] = 0x02
      header.writeUInt32BE(body.length, 1)
      return Buffer.concat([header, body])
    }
    const fail = async (runScript: (run: Run, message: Record<string, any>) => void, extra: Record<string, unknown> = {}) => {
      await ensureClient()
      script = runScript
      await read({ prompt: [user("Hello")], tools })
      const liveId = runs.at(-1)!.request.conversation_id
      const before = Array.from(getCheckpoint(liveId) ?? [])
      const opened = runs.length
      const failure = await compaction([user("Summarize.")], extra).then(() => undefined, (error: unknown) => error)
      expect(APICallError.isInstance(failure)).toBe(true)
      const error = failure as APICallError
      expect(error.statusCode).toBeLessThan(500)
      expect(error.statusCode).not.toBe(413)
      expect(error.isRetryable).toBe(false)
      expect(error.responseHeaders?.["x-should-retry"]).toBe("false")
      expect(Array.from(getCheckpoint(liveId) ?? [])).toEqual(before)
      return opened
    }

    const opened = await fail((run, message) => {
      if (message.run_request?.action?.summarize_action) {
        run.send({ conversation_checkpoint_update: occupancyCheckpoint() })
        run.raw(endFrame(JSON.stringify({ error: { code: "resource_exhausted" } })))
        return
      }
      answer(run, message)
    })
    expect(runs.length).toBe(opened + 1)

    sessionManager.dispose()
    await settleRunSavesForTests()
    resetTurnStateForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    resetToolRequestsListedSeenForTests()
    setSummarizeReadIdleMsForTests(400)
    const silentOpened = await fail((run, message) => {
      if (message.run_request?.action?.summarize_action) return
      answer(run, message)
    })
    expect(runs.length).toBe(silentOpened + 1)
    setSummarizeReadIdleMsForTests(undefined)

    sessionManager.dispose()
    await settleRunSavesForTests()
    resetTurnStateForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    resetToolRequestsListedSeenForTests()
    const hookOpened = await fail((run, message) => answer(run, message), { [CURSOR_COMPACTION_HOOK_OPTION]: "failed" })
    expect(runs.length).toBe(hookOpened)
  })
})

describe("native compaction with an unusable summary", () => {
  beforeEach(() => setMinSummaryCharsForTests())
  const REAL_SUMMARY = "## Objective\n- Build the parser and its tests.\n\n## Progress\n- parser.ts handles numbers, strings and lists; " +
    "`make test` passes.\n\n## Next\n- Report error positions."
  /** Summarize attempt n answers `replies[n]`; `failed` marks Cursor's summary_completed as failed. */
  const summaries = (...replies: Array<string | { text: string; failed: true }>) => (run: Run, message: Record<string, any>) => {
    if (!message.run_request?.action?.summarize_action) return answer(run, message)
    const reply = replies[runs.filter((each) => each.request?.action?.summarize_action).indexOf(run)] ?? "UNEXPECTED"
    const text = typeof reply === "string" ? reply : reply.text
    run.send({ interaction_update: { summary_started: {} } })
    run.send({ interaction_update: { summary_completed: typeof reply === "string" ? {} : { failed: true } } })
    run.send({ interaction_update: { summary: { summary: text } } })
    run.send({ conversation_checkpoint_update: checkpoint(90 + runs.length) })
    run.send({ interaction_update: { turn_ended: {} } })
    run.end()
  }
  const failureOf = (prompt: LanguageModelV3Prompt) =>
    compaction(prompt, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }).then(() => undefined, (error: unknown) => error)

  it("asks again after the summary Cursor sent in issue #208, and keeps the second summary and its checkpoint", async () => {
    script = summaries("[toxicity=0]<bos>", REAL_SUMMARY)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    expect(textOf(await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })))
      .toBe(REAL_SUMMARY)
    expect(runs).toHaveLength(3)
    const [first, second] = [runs[1]!.request, runs[2]!.request]
    expect(first.action.summarize_action).toEqual({})
    expect(second.action.summarize_action).toEqual({})
    expect(second.run_id).not.toBe(first.run_id)
    expect(second.conversation_id).toBe(liveId)
    // Both attempts summarize the conversation's own checkpoint, not the first attempt's.
    expect(Array.from(first.conversation_state)).toEqual(Array.from(checkpoint(1)))
    expect(Array.from(second.conversation_state)).toEqual(Array.from(checkpoint(1)))
    expect(Array.from(getCheckpoint(liveId)!)).toEqual(Array.from(checkpoint(93)))
  })

  it("asks again on OpenCode 1.x's compaction call too", async () => {
    script = summaries("<|endoftext|>", REAL_SUMMARY)
    await read({ prompt: [user("Hello")], tools })
    expect(textOf(await compaction([user("Hello"), assistant("Cursor answer"), user("Summarize.")]))).toBe(REAL_SUMMARY)
    expect(runs.filter((run) => run.request.action?.summarize_action)).toHaveLength(2)
  })

  it("asks again when Cursor reports the summary failed", async () => {
    script = summaries({ text: REAL_SUMMARY, failed: true }, REAL_SUMMARY)
    await read({ prompt: [user("Hello")], tools })
    expect(textOf(await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })))
      .toBe(REAL_SUMMARY)
    expect(runs).toHaveLength(3)
  })

  it("fails the compaction after a second unusable summary, and the next turn resumes the old checkpoint", async () => {
    script = summaries("[toxicity=0]<bos>", "OK.")
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    const before = Array.from(getCheckpoint(liveId)!)
    const failure = await failureOf([user("Hello"), assistant("Cursor answer")])
    expect(APICallError.isInstance(failure)).toBe(true)
    const error = failure as APICallError
    // Final, not payload-too-large and not an overflow: OpenCode neither shrinks nor retries.
    expect(error.statusCode).toBe(400)
    expect(error.responseHeaders?.["x-should-retry"]).toBe("false")
    expect(error.message).toContain("not usable")
    expect(error.message).not.toMatch(/too long|too large|context/i)
    expect(runs).toHaveLength(3)
    expect(Array.from(getCheckpoint(liveId)!)).toEqual(before)
    await read({ prompt: [user("Hello"), assistant("Cursor answer"), user("Next")], tools })
    expect(runs[3]!.request.conversation_id).toBe(liveId)
    expect(Array.from(runs[3]!.request.conversation_state)).toEqual(before)
  })

  it("keeps a usable summary that carries a marker token, without asking again", async () => {
    script = summaries(`${REAL_SUMMARY}<eos>`)
    await read({ prompt: [user("Hello")], tools })
    expect(textOf(await compaction([user("Hello"), assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })))
      .toBe(`${REAL_SUMMARY}<eos>`)
    expect(runs).toHaveLength(2)
  })

  it("does not ask again after a final Cursor error", async () => {
    script = (run, message) => {
      if (!message.run_request?.action?.summarize_action) return answer(run, message)
      run.fail(new Error("summary stream failed"))
    }
    await read({ prompt: [user("Hello")], tools })
    expect(APICallError.isInstance(await failureOf([user("Hello"), assistant("Cursor answer")]))).toBe(true)
    expect(runs).toHaveLength(2)
  })
})

describe("native compaction with a credential Cursor rejects", () => {
  let renewals = 0
  const renewing = () => createCursor({
    name: "cursor", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
    retry: { maxAttempts: 2, baseDelayMs: 1 },
    getAccessToken: async (request?: { forceRefresh?: boolean }) => {
      if (request?.forceRefresh) renewals++
      return renewals ? "renewed-token" : "example-token"
    },
  }).languageModel("composer-2.5")
  const hookCompaction = (prompt: LanguageModelV3Prompt) => read({
    prompt, tools: [], providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" } },
  }, SESSION, renewing())
  const rejectFirst = (action: "user_message_action" | "summarize_action") => {
    let rejected = false
    return (run: Run, message: Record<string, any>) => {
      if (!rejected && message.run_request?.action?.[action]) {
        rejected = true
        return rejectRun(run, "unauthenticated")
      }
      answer(run, message)
    }
  }
  beforeEach(() => { renewals = 0 })

  it("renews it once on the summary Run", async () => {
    script = rejectFirst("summarize_action")
    await read({ prompt: [user("Hello")], tools }, SESSION, renewing())

    expect(textOf(await hookCompaction([user("Hello"), assistant("Cursor answer")]))).toBe("CURSOR SUMMARY")
    expect(renewals).toBe(1)
    expect(runs).toHaveLength(3)
    expect(runs.slice(1).map((run) => Object.keys(run.request.action))).toEqual([["summarize_action"], ["summarize_action"]])
    expect(runs[2]!.authorization).toBe("Bearer renewed-token")
  })

  it("renews it once on the history-import Run, and the summary uses the renewed token", async () => {
    script = rejectFirst("user_message_action")

    expect(textOf(await hookCompaction([user("Build it"), assistant("Reply from another model")]))).toBe("CURSOR SUMMARY")
    expect(renewals).toBe(1)
    expect(runs).toHaveLength(3)
    expect(runs[1]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs.map((run) => run.authorization)).toEqual(["Bearer example-token", "Bearer renewed-token", "Bearer renewed-token"])
  })

  it("renews it only once per compaction", async () => {
    const rejectImport = rejectFirst("user_message_action")
    const rejectSummary = rejectFirst("summarize_action")
    script = (run, message) => message.run_request?.action?.summarize_action ? rejectSummary(run, message) : rejectImport(run, message)

    await expect(hookCompaction([user("Build it"), assistant("Reply from another model")]))
      .rejects.toThrow("reauthenticate")
    expect(renewals).toBe(1)
    expect(runs).toHaveLength(3)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
  })
})

/** The options the 1.x plugin gives a turn whose prompt ends on an answer by `providerID`. */
async function classicTurn(providerID: string): Promise<LanguageModelV3CallOptions["providerOptions"]> {
  const hooks = await CursorPlugin({ directory: root } as never)
  const info = { sessionID: SESSION, role: "assistant", providerID }
  await hooks["experimental.chat.messages.transform"]?.({}, { messages: [{ info, parts: [{ type: "text", text: "Cursor answer" }] }] } as never)
  const output = { options: {} as Record<string, JSONValue> }
  await hooks["chat.params"]?.({ sessionID: SESSION, agent: "build", model: { providerID: "cursor" } } as never, output as never)
  return { cursor: output.options }
}

describe("native compaction guards", () => {
  it("imports the 1.x transcript when another model gave the latest answer after Cursor's checkpoint", async () => {
    script = (run, message) => answer(run, message, "IMPORTED SUMMARY")
    await read({ prompt: [user("Hello")], tools })
    const transcript = [user("<conversation>\n[User]: Hello\n[Assistant]: Cursor answer\n\n[User]: Other model, go\n" +
      "[Assistant]: OTHER MODEL WORK\n</conversation>\n\nSummarize.")]
    expect(textOf(await compaction(transcript, { [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "other" }))).toBe("IMPORTED SUMMARY")
    const imported = runs[1]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(imported.conversation_id).not.toBe(runs[0]!.request.conversation_id)
    expect(seedText(imported.action.user_message_action)).toContain("OTHER MODEL WORK")
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs[2]!.request.conversation_id).toBe(imported.conversation_id)
  })

  // OpenCode 1.19.6 `filterCompacted` replays the tail it kept after the summary.
  it.each([
    ["a whole turn", [user("Hello"), assistant("Cursor answer")]],
    ["the end of a turn", [assistant("Cursor answer")]],
  ])("goes on from its own summary when OpenCode 1.x kept %s after it", async (_kept, tail) => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await compaction([user("<conversation>\n[User]: Earlier\n</conversation>\n\nSummarize.")],
      { [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "cursor" })
    const compacted = [user("What did we do so far?"), assistant("CURSOR SUMMARY"), ...tail]
    await read({ prompt: [...compacted, user("Next")], tools, providerOptions: await classicTurn("cursor") })
    expect(runs[2]!.request.conversation_id).toBe(runs[0]!.request.conversation_id)
    expect(Array.from(runs[2]!.request.conversation_state)).toEqual(Array.from(checkpoint(92)))
  })

  it("rebuilds when another model repeated the request and words of the turn OpenCode 1.x kept", async () => {
    script = (run, message) => answer(run, message)
    const turn = [user("continue"), assistant("Cursor answer")]
    await read({ prompt: [user("continue")], tools })
    await read({ prompt: [...turn, user("continue")], tools })
    await compaction([user("<conversation>\n[User]: continue\n</conversation>\n\nSummarize.")],
      { [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "cursor" })
    await read({ prompt: [user("What did we do so far?"), assistant("CURSOR SUMMARY"), ...turn,
      user("The code is 4217."), assistant("Noted."), ...turn, user("Next")], tools, providerOptions: await classicTurn("fixture") })
    expect(runs[3]!.request.conversation_id).not.toBe(runs[0]!.request.conversation_id)
    expect(seedText(runs[3]!.request.action.user_message_action)).toContain("4217")
  })

  it("rebuilds when another model repeated Cursor's last turn after an OpenCode 2 summary", async () => {
    script = (run, message) => answer(run, message)
    const turn = [user("continue"), assistant("Cursor answer")]
    await read({ prompt: [user("continue")], tools })
    await compaction(turn, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    await read({ prompt: [user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>"),
      user("The code is 4217."), assistant("Noted."), ...turn, user("Next")], tools })
    expect(runs[2]!.request.conversation_id).not.toBe(runs[0]!.request.conversation_id)
    expect(seedText(runs[2]!.request.action.user_message_action)).toContain("4217")
  })

  // OpenCode 1.19.6 publishes the finished summary, then `session.compacted`, before the next prompt.
  it.each([
    ["another model's summary", "fixture", {}, true],
    ["Cursor's own summary", "cursor", {}, false],
    ["another model's failed summary", "fixture", { error: { name: "APIError" } }, false],
  ])("replaces its conversation once only for %s when OpenCode 1.x kept Cursor's last answer", async (_by, providerID, failure, replaced) => {
    script = (run, message) => answer(run, message)
    const hooks = await CursorPlugin({ directory: root } as never)
    await read({ prompt: [user("Hello")], tools })
    const info = { id: "msg_summary", sessionID: SESSION, role: "assistant", summary: true, providerID }
    await hooks.event?.({ event: { id: "evt_started", type: "message.updated", properties: { info } } } as never)
    await hooks.event?.({ event: { id: "evt_finished", type: "message.updated", properties: { info: { ...info, finish: "stop", ...failure } } } } as never)
    await hooks.event?.({ event: { id: "evt_compacted", type: "session.compacted", properties: { sessionID: SESSION } } } as never)
    await hooks.dispose?.()
    const compacted = [user("What did we do so far?"), assistant("THE SUMMARY"), user("Hello"), assistant("Cursor answer"), user("Next")]
    await read({ prompt: compacted, tools })
    const next = runs[1]!.request
    expect(next.conversation_id !== runs[0]!.request.conversation_id).toBe(replaced)
    expect(seedText(next.action.user_message_action).includes("THE SUMMARY")).toBe(replaced)
    await read({ prompt: [...compacted, assistant("Cursor answer"), user("Again")], tools })
    expect(runs[2]!.request.conversation_id).toBe(next.conversation_id)
  })

  it("rebuilds after a restart that followed another model's OpenCode 1.x summary", async () => {
    script = (run, message) => answer(run, message)
    const hooks = await CursorPlugin({ directory: root } as never)
    await read({ prompt: [user("Hello")], tools })
    await settleRunSavesForTests()
    const info = { id: "msg_summary", sessionID: SESSION, role: "assistant", summary: true, finish: "stop", providerID: "fixture" }
    void hooks.event?.({ event: { id: "evt_finished", type: "message.updated", properties: { info } } } as never)
    void hooks.event?.({ event: { id: "evt_compacted", type: "session.compacted", properties: { sessionID: SESSION } } } as never)
    // The host disposes the plugin without waiting for its event hook.
    await hooks.dispose?.()
    expect((await getPersistedConversation(root, SESSION))?.postCompactionRebase).toBe(true)
  })

  it("rebuilds when OpenCode 1.x kept a tail an imported summary never saw", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await compaction([user("<conversation>\n[User]: Hello\n[Assistant]: Cursor answer\n</conversation>\n\nSummarize.")],
      { [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "other" })
    await read({ prompt: [user("What did we do so far?"), assistant("CURSOR SUMMARY"),
      user("Other model, go"), assistant("OTHER MODEL WORK"), user("Next")], tools })
    const next = runs[3]!.request
    expect(next.conversation_id).not.toBe(runs[2]!.request.conversation_id)
    expect(seedText(next.action.user_message_action)).toContain("OTHER MODEL WORK")
  })

  it("a host Stop cancels the summary Run and keeps the conversation's checkpoint", async () => {
    let started: () => void = () => {}
    const summaryOpened = new Promise<void>((resolve) => { started = resolve })
    script = (run, message) => {
      // Ask for the request context first: its answer proves the summary Run's
      // pump is reading, so the Stop lands after the upload, not during it.
      if (message.run_request?.action.summarize_action) {
        run.send({ exec_server_message: { id: 9, request_context_args: {} } })
        return
      }
      if (message.exec_client_message?.request_context_result) {
        run.send({ interaction_update: { summary_started: {} } })
        started()
        return
      }
      if (message.conversation_action?.cancel_action) {
        run.send({ conversation_checkpoint_update: checkpoint(77) })
        run.end()
        return
      }
      answer(run, message)
    }
    await read({ prompt: [user("Hello")], tools })
    const conversationId = runs[0]!.request.conversation_id
    const pending = compaction([user("Summarize.")]).then(() => undefined, (error: unknown) => error)
    await summaryOpened
    await stopAfterEarlierCalls()
    const failure = await pending
    expect(failure).toBeInstanceOf(Error)
    expect(runs[1]!.received.some((message) => message.conversation_action?.cancel_action)).toBe(true)
    expect(Array.from(getCheckpoint(conversationId) ?? [])).toEqual(Array.from(checkpoint(1)))
  })

  it("a Stop that races a broken summary stream stays a cancellation and keeps the checkpoint", async () => {
    let started: () => void = () => {}
    const summaryReading = new Promise<void>((resolve) => { started = resolve })
    script = (run, message) => {
      if (message.run_request?.action.summarize_action) {
        run.send({ exec_server_message: { id: 9, request_context_args: {} } })
        return
      }
      if (message.exec_client_message?.request_context_result) {
        started()
        return
      }
      answer(run, message)
    }
    await read({ prompt: [user("Hello")], tools })
    const conversationId = runs[0]!.request.conversation_id
    const pending = compaction([user("Summarize.")]).then(() => undefined, (error: unknown) => error)
    await summaryReading
    await stopAfterEarlierCalls()
    runs[1]!.fail(new Error("summary stream failed"))
    const failure = await pending
    expect(failure).toBeInstanceOf(CursorLocalCancellationError)
    expect((failure as Error).message).toBe("Cursor Run setup cancelled")
    const raced = (failure as Error & { cause?: unknown }).cause
    expect(raced).toBeInstanceOf(CursorLocalCancellationError)
    expect((raced as Error).message).toBe("Cursor summary cancelled")
    expect((raced as Error & { cause?: unknown }).cause).toBeInstanceOf(Error)
    expect(Array.from(getCheckpoint(conversationId) ?? [])).toEqual(Array.from(checkpoint(1)))
  })
})

describe("native compaction edge cases", () => {
  it.each(["1.x", "2.x"])("imports OpenCode %s history when the held turn ends on a checkpoint before tool completion", async (major) => {
    script = heldFirst({ checkpointBeforeCompletion: true })
    const first = await read({ prompt: [user("Run make")], tools })
    const call = first.find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected the held shell call")
    const result = { type: "tool-result" as const, toolCallId: call.toolCallId, toolName: "bash",
      output: { type: "text" as const, value: "IMPORTANT BUILD RESULT" } }
    const original = runs[0]!.request
    const parts = major === "1.x"
      ? await compaction([user("<conversation>\n[User]: Run make\n[Assistant tool call]: bash({\"command\":\"make\"})\n" +
          "[Tool result]: IMPORTANT BUILD RESULT\n</conversation>\n\nSummarize.")], {
          [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "cursor", [CURSOR_COMPACTION_TOOL_RESULTS_OPTION]: [result],
        })
      : await compaction([
          user("Run make"),
          { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
          { role: "tool", content: [result] },
        ], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    expect(textOf(parts)).toBe("CURSOR SUMMARY")
    expect(JSON.stringify(runs[0]!.received.find((message) => message.exec_client_message))).toContain("IMPORTANT BUILD RESULT")
    const imported = runs[1]!.request
    expect(imported.action.user_message_action?.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(imported.action.user_message_action)).toContain("IMPORTANT BUILD RESULT")
    expect(imported.conversation_id).not.toBe(original.conversation_id)
    expect(imported.conversation_group_id).toBe(original.conversation_group_id)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs[2]!.request.conversation_id).toBe(imported.conversation_id)
    expect(runs).toHaveLength(3)
  })

  it("sends the held turn's note again after a history import replaced the checkpoint that held it", async () => {
    script = heldFirst({ checkpointBeforeCompletion: true })
    const turn = [user("<system-update>NOTE-77 shell finished</system-update>"), user("Run make")]
    const first = await read({ prompt: turn, tools })
    expect(JSON.stringify(runs[0]!.request.action.user_message_action)).toContain("NOTE-77")
    const call = first.find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected the held shell call")
    const history: LanguageModelV3Prompt = [...turn,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
    ]
    expect(textOf(await compaction(history, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }))).toBe("CURSOR SUMMARY")
    expect(runs[1]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    await read({ prompt: [user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")], tools })
    const next = runs.at(-1)!.request
    expect(next.conversation_id).toBe(runs[1]!.request.conversation_id)
    expect(next.action.user_message_action.user_message.text).toContain("NOTE-77")
  })

  it("does not send the held turn's note again on the import's checkpoint after its summary failed", async () => {
    const held = heldFirst({ checkpointBeforeCompletion: true })
    let summaryFailed = false
    script = (run, message) => {
      if (message.run_request?.action?.summarize_action && !summaryFailed) {
        summaryFailed = true
        return rejectRun(run, "resource_exhausted")
      }
      held(run, message)
    }
    const turn = [user("<system-update>NOTE-77 shell finished</system-update>"), user("Run make")]
    const first = await read({ prompt: turn, tools })
    const call = first.find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected the held shell call")
    const history: LanguageModelV3Prompt = [...turn,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
    ]
    const failure = await compaction(history, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    const imported = runs[1]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(imported.action.user_message_action)).toContain("NOTE-77")
    await read({ prompt: [...history, user("Next")], tools })
    const next = runs.at(-1)!.request
    expect(next.conversation_id).toBe(imported.conversation_id)
    expect(next.conversation_state?.length).toBeGreaterThan(0)
    expect(JSON.stringify(next.action.user_message_action)).not.toContain("NOTE-77")
  })

  it.each([false, true])("sends the held turn's note once after a retried compaction replaced the import's checkpoint (restart: %p)", async (restarted) => {
    const held = heldFirst({ checkpointBeforeCompletion: true })
    let summaryFailed = false
    script = (run, message) => {
      if (message.run_request?.action?.summarize_action && !summaryFailed) {
        summaryFailed = true
        return rejectRun(run, "resource_exhausted")
      }
      held(run, message)
    }
    const turn = [user("<system-update>NOTE-77 shell finished</system-update>"), user("Run make")]
    const call = (await read({ prompt: turn, tools })).find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected the held shell call")
    const history: LanguageModelV3Prompt = [...turn,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
    ]
    const hook = { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }
    expect(await compaction(history, hook).then(() => undefined, (error: unknown) => error)).toBeInstanceOf(Error)
    if (restarted) await restartProcess()

    const opened = runs.length
    expect(textOf(await compaction(history, hook))).toBe("CURSOR SUMMARY")
    // The import still holds the history, so the retry only summarizes it.
    expect(runs.slice(opened).map((run) => Object.keys(run.request.action))).toEqual([["summarize_action"]])
    const copy = user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")
    await read({ prompt: [copy], tools })
    expect(runs.at(-1)!.request.action.user_message_action.user_message.text).toContain("NOTE-77")
    await read({ prompt: [copy, assistant("Cursor answer"), user("Next")], tools })
    expect(JSON.stringify(runs.at(-1)!.request.action.user_message_action)).not.toContain("NOTE-77")
  })

  const summaryCopy = user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")
  const noteTurn = [user("Hello"), assistant("Cursor answer"), user("<system-update>NOTE-55 shell finished</system-update>"), user("Run make")]
  const timesSent = (run: Run, text: string) => JSON.stringify(run.request.action).split(text).length - 1

  it.each(["never", "before the summary", "after the summary"])("sends a completed turn's note once more after a summary in place (restart: %s)", async (restarted) => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await read({ prompt: noteTurn, tools })
    expect(timesSent(runs[1]!, "NOTE-55")).toBe(1)
    if (restarted === "before the summary") await restartProcess()
    const history = [...noteTurn, assistant("Cursor answer")]
    expect(textOf(await compaction(history, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }))).toBe("CURSOR SUMMARY")
    expect(runs.slice(2).map((run) => Object.keys(run.request.action))).toEqual([["summarize_action"]])
    if (restarted === "after the summary") await restartProcess()
    await read({ prompt: [summaryCopy, user("Next")], tools })
    expect(runs[3]!.request.conversation_state?.length).toBeGreaterThan(0)
    expect(timesSent(runs[3]!, "NOTE-55")).toBe(1)
    await read({ prompt: [summaryCopy, user("Next"), assistant("Cursor answer"), user("More")], tools })
    expect(timesSent(runs[4]!, "NOTE-55")).toBe(0)
  })

  it.each([false, true])("keeps a checkpoint's note through ordinary turns until a summary replaces it (restart: %p)", async (restarted) => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await read({ prompt: noteTurn, tools })
    if (restarted) await restartProcess()
    const later = [...noteTurn, assistant("Cursor answer"), user("And test")]
    await read({ prompt: later, tools })
    expect(timesSent(runs[2]!, "NOTE-55")).toBe(0)
    await compaction([...later, assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    expect(runs[3]!.request.action.summarize_action).toEqual({})
    await read({ prompt: [summaryCopy, user("Next")], tools })
    expect(timesSent(runs[4]!, "NOTE-55")).toBe(1)
  })

  it("sends the notes of a held turn once more when the compaction ends that turn and summarizes in place", async () => {
    script = heldFirst()
    const turn = [user("<system-update>NOTE-77 shell finished</system-update>"), user("Run make")]
    const call = (await read({ prompt: turn, tools })).find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected the held shell call")
    await compaction([...turn,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
    ], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    expect(runs.slice(1).map((run) => Object.keys(run.request.action))).toEqual([["summarize_action"]])
    await read({ prompt: [summaryCopy, user("Next")], tools })
    expect(timesSent(runs[2]!, "NOTE-77")).toBe(1)
  })

  it.each([false, true])("sends a note injected into a completed turn once more after a summary in place, without its old edit rule (restart: %p)", async (restarted) => {
    script = (run, message) => {
      const injected = message.conversation_action?.inject_context_action
      if (runs.indexOf(run) !== 0) return answer(run, message)
      if (message.run_request) {
        run.send({ conversation_checkpoint_update: checkpoint(1) })
        run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
      } else if (injected) {
        run.send({ interaction_update: { tool_call_completed: {
          call_id: "call-make", tool_call: { shell_tool_call: { args: { command: "make" } } },
        } } })
        run.send({ interaction_update: { context_injection_state: { injection_id: injected.injection_id, state: { delivered: { step: 1 } } } } })
        run.send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
        run.send({ conversation_checkpoint_update: checkpoint(2) })
        run.send({ interaction_update: { turn_ended: {} } })
        run.end()
      }
    }
    const edits = (denied: boolean) => ({ cursor: { [CURSOR_SESSION_EDITS_DENIED_OPTION]: denied } })
    const call = (await read({ prompt: [user("Run make")], tools, providerOptions: edits(true) })).find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected the shell call")
    const step: LanguageModelV3Prompt = [user("Run make"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
      user("Instructions from: /repo/AGENTS.md\nUse BAZEL-77."),
    ]
    await read({ prompt: step, tools, providerOptions: edits(true) })
    const injection = JSON.stringify(runs[0]!.received.find((message) => message.conversation_action))
    expect(injection).toContain("BAZEL-77")
    expect(injection).toContain(SESSION_EDITS_DENIED_REMINDER)
    if (restarted) await restartProcess()
    await compaction([...step, assistant("Cursor answer")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    expect(runs.slice(1).map((run) => Object.keys(run.request.action))).toEqual([["summarize_action"]])
    await read({ prompt: [summaryCopy, user("Next")], tools, providerOptions: edits(false) })
    expect(timesSent(runs[2]!, "BAZEL-77")).toBe(1)
    expect(timesSent(runs[2]!, SESSION_EDITS_DENIED_REMINDER)).toBe(0)
  })

  it.each(["fails", "leaves the checkpoint unchanged"])("does not repeat a completed turn's note when the summary %s", async (outcome) => {
    script = (run, message) => {
      if (!message.run_request?.action.summarize_action) return answer(run, message)
      if (outcome === "fails") return rejectRun(run, "resource_exhausted")
      run.send({ interaction_update: { summary: { summary: "CURSOR SUMMARY" } } })
      run.send({ interaction_update: { turn_ended: {} } })
      run.end()
    }
    await read({ prompt: [user("Hello")], tools })
    await read({ prompt: noteTurn, tools })
    const history = [...noteTurn, assistant("Cursor answer")]
    const failure = await compaction(history, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }).then(() => undefined, (error: unknown) => error)
    expect(failure instanceof Error).toBe(outcome === "fails")
    await read({ prompt: [...history, user("Next")], tools })
    expect(Array.from(runs[3]!.request.conversation_state)).toEqual(Array.from(checkpoint(2)))
    expect(timesSent(runs[3]!, "NOTE-55")).toBe(0)
  })

  it.each([false, true])("sends a deferred note again when its turn ended on the checkpoint it started from (restart: %p)", async (restarted) => {
    script = (run, message) => {
      if (runs.indexOf(run) !== 1) return answer(run, message)
      if (!message.run_request) return
      run.send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
      run.send({ conversation_checkpoint_update: checkpoint(1) })
      run.send({ interaction_update: { turn_ended: {} } })
      run.end()
    }
    await read({ prompt: [user("Hello")], tools })
    restorePersistedHostNotes(SESSION, encodePersistedHostNotes(["Instructions from: /repo/AGENTS.md\nUse BAZEL-77."]))
    const turn = [user("Hello"), assistant("Cursor answer"), user("Build it")]
    await read({ prompt: turn, tools })
    expect(timesSent(runs[1]!, "BAZEL-77")).toBe(1)
    if (restarted) await restartProcess()
    await read({ prompt: [...turn, assistant("Cursor answer"), user("Next")], tools })
    expect(timesSent(runs[2]!, "BAZEL-77")).toBe(1)
    await read({ prompt: [...turn, assistant("Cursor answer"), user("Next"), assistant("Cursor answer"), user("More")], tools })
    expect(timesSent(runs[3]!, "BAZEL-77")).toBe(0)
  })

  it("imports the host history when the held turn ends without turn_ended", async () => {
    script = heldFirst({ endsWithoutTurnEnded: true })
    await read({ prompt: [user("Run make")], tools })
    const liveId = runs[0]!.request.conversation_id
    expect(textOf(await compaction([user("Build it"), assistant("Running make"), user("Summarize.")]))).toBe("CURSOR SUMMARY")
    const imported = runs[1]!.request
    expect(imported.conversation_id).not.toBe(liveId)
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs[2]!.request.conversation_id).toBe(imported.conversation_id)
  })

  async function restartProcess(): Promise<void> {
    await settleRunSavesForTests()
    sessionManager.dispose()
    resetTurnStateForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    resetFrozenRequestContextsForTests()
    resetTurnProvenanceForTests()
    resetLostRequestsForTests()
  }

  const builtStep = (call: LanguageModelV3StreamPart | undefined): LanguageModelV3Prompt => {
    if (!call || call.type !== "tool-call") throw new Error("Expected the held shell call")
    return [
      user("Run make"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "bash", output: { type: "text", value: "BUILT-RESULT" } }] },
    ]
  }

  it.each([["fails", ""], ["fails", " after a restart"], ["is stopped", ""]])(
    "rebuilds the next turn from the host history when the import after a held turn ended without turn_ended %s%s", async (ending, restart) => {
      const held = heldFirst({ endsWithoutTurnEnded: true })
      let importOpened: () => void = () => {}
      const importPumping = new Promise<void>((resolve) => { importOpened = resolve })
      let imports = 0
      script = (run, message) => {
        if (message.run_request?.action.user_message_action?.user_message.text === HISTORY_IMPORT_ACK && ++imports === 1) {
          if (ending === "fails") return rejectRun(run, "permission_denied")
          return importOpened()
        }
        if (run === runs[1] && message.conversation_action?.cancel_action) {
          run.send({ interaction_update: { turn_ended: {} } })
          return run.end()
        }
        held(run, message)
      }
      const history = builtStep((await read({ prompt: [user("Run make")], tools })).find((part) => part.type === "tool-call"))
      const liveId = runs[0]!.request.conversation_id
      // The held Run's state reaches disk once its tool has run a while.
      if (restart) await Bun.sleep(HELD_RUN_SAVE_DELAY_MS + 150)
      const hook = { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }
      const failed = compaction(history, hook).then(() => undefined, (error: unknown) => error)
      if (ending === "is stopped") {
        await importPumping
        await stopAfterEarlierCalls()
      }
      expect(await failed).toBeInstanceOf(Error)
      expect(Array.from(getCheckpoint(liveId) ?? [])).toEqual(Array.from(checkpoint(1)))
      if (restart) await restartProcess()

      const opened = runs.length
      await read({ prompt: [...history, user("Next step")], tools })
      const next = runs[opened]!.request
      expect(seedText(next.action.user_message_action)).toContain("BUILT-RESULT")
      expect(next.conversation_id).not.toBe(liveId)
      expect(textOf(await compaction([...history, user("Next step"), assistant("Cursor answer")], hook))).toBe("CURSOR SUMMARY")
      expect(runs[opened + 1]!.request.action.summarize_action).toEqual({})
      expect(runs[opened + 1]!.request.conversation_id).toBe(next.conversation_id)
    })

  it.each(["a final error", "a shutdown"])(
    "imports on the next compaction after a continuation that streamed past its delivered result ends with %s", async (ending) => {
      script = (run, message) => {
        if (run !== runs[0]) return answer(run, message)
        if (message.run_request) {
          run.send({ conversation_checkpoint_update: checkpoint(1) })
          run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
        } else if (message.exec_client_message) {
          run.send({ interaction_update: { tool_call_completed: {
            call_id: "call-make", tool_call: { shell_tool_call: { args: { command: "make" } } },
          } } })
          run.send({ interaction_update: { text_delta: { text: "Build finished, now" } } })
          if (ending === "a final error") rejectRun(run, "permission_denied")
        }
      }
      const step = builtStep((await read({ prompt: [user("Run make")], tools })).find((part) => part.type === "tool-call"))
      if (ending === "a final error") {
        expect(await read({ prompt: step, tools }).then(() => undefined, (error: unknown) => error)).toBeInstanceOf(Error)
      } else {
        const { stream } = await model().doStream({ prompt: step, tools, headers: { "x-opencode-session-id": SESSION } })
        const reader = hostReader(stream)
        for (;;) {
          const part = await reader.read()
          if (part.done) throw new Error("Expected the continuation's text before the shutdown")
          if (part.value.type === "text-delta") break
        }
        await notifyHostInterrupt(SESSION, "shutdown")
        // A real shutdown ends the process after this save; here the Run's stream closes and saves again.
        const shutdownSave = await getPersistedConversation(root, SESSION)
        await restartProcess()
        for (;;) {
          const part = await reader.read().catch(() => undefined)
          if (!part || part.done) break
        }
        await settleRunSavesForTests()
        await persistConversation(root, shutdownSave!)
        resetConversationPersistenceForTests()
      }
      expect(JSON.stringify(runs[0]!.received.find((message) => message.exec_client_message))).toContain("BUILT-RESULT")
      script = (run, message) => answer(run, message)
      await compaction([...step, assistant("Build finished, now")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
      const next = runs[1]!.request
      expect(next.action.summarize_action).toBeUndefined()
      expect(next.action.user_message_action?.user_message.text).toBe(HISTORY_IMPORT_ACK)
      expect(seedText(next.action.user_message_action)).toContain("BUILT-RESULT")
    })

  it.each([
    ["no checkpoint", "rebuilds", false], ["no checkpoint", "rebuilds", true],
    ["a checkpoint after the result", "resumes", false],
    ["turn_ended", "resumes", false], ["turn_ended", "resumes", true],
  ] as const)("after a continuation cut with %s the next turn %s (restart: %p)", async (ending, next, restart) => {
    script = (run, message) => {
      if (run !== runs[0]) return answer(run, message)
      if (message.run_request) {
        run.send({ conversation_checkpoint_update: checkpoint(1) })
        run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
      } else if (message.exec_client_message) {
        // An ended turn keeps its conversation even when its last checkpoint came before the completion.
        if (ending === "turn_ended") run.send({ conversation_checkpoint_update: checkpoint(2) })
        run.send({ interaction_update: { tool_call_completed: {
          call_id: "call-make", tool_call: { shell_tool_call: { args: { command: "make" } } },
        } } })
        run.send({ interaction_update: { text_delta: { text: "Build finished, now" } } })
        if (ending === "a checkpoint after the result") run.send({ conversation_checkpoint_update: checkpoint(2) })
        if (ending === "turn_ended") {
          run.send({ interaction_update: { turn_ended: {} } })
          run.end()
        } else rejectRun(run, "permission_denied")
      }
    }
    const step = builtStep((await read({ prompt: [user("Run make")], tools })).find((part) => part.type === "tool-call"))
    const failure = await read({ prompt: step, tools }).then(() => undefined, (error: unknown) => error)
    expect(failure instanceof Error).toBe(ending !== "turn_ended")
    if (restart) await restartProcess()

    const liveId = runs[0]!.request.conversation_id
    await read({ prompt: [...step, assistant("Build finished, now"), user("Next step")], tools })
    expect(runs).toHaveLength(2)
    const request = runs[1]!.request
    const seed = seedText(request.action.user_message_action)
    expect(request.action.user_message_action.user_message.text).toContain("Next step")
    if (next === "resumes") {
      expect(request.conversation_id).toBe(liveId)
      expect(Array.from(request.conversation_state)).toEqual(Array.from(checkpoint(2)))
      expect(seed).not.toContain("BUILT-RESULT")
    } else {
      expect(request.conversation_id).not.toBe(liveId)
      expect(seed.match(/BUILT-RESULT/g)).toHaveLength(1)
      expect(seed.match(/Run make/g)).toHaveLength(1)
    }
  })

  it("still appends a request the 1.x transcript omits when the import of an unfinished held turn is retried", async () => {
    let imports = 0
    script = (run, message) => {
      if (message.run_request?.action.user_message_action?.user_message.text === HISTORY_IMPORT_ACK && ++imports === 1) {
        return rejectRun(run, "permission_denied")
      }
      if (run !== runs[1]) return answer(run, message)
      if (message.run_request) run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
      else if (message.exec_client_message) run.end()
    }
    await read({ prompt: [user("Hello")], tools })
    await read({ prompt: [user("Hello"), assistant("Cursor answer"), user("Run make")], tools })
    const transcript = [user("<conversation>\n[User]: Hello\n\n[Assistant]: Cursor answer\n</conversation>\n\nSummarize.")]
    expect(await compaction(transcript).then(() => undefined, (error: unknown) => error)).toBeInstanceOf(Error)
    expect(textOf(await compaction(transcript))).toBe("CURSOR SUMMARY")
    const seeds = runs.filter((run) => run.request.action.user_message_action?.user_message.text === HISTORY_IMPORT_ACK)
      .map((run) => seedText(run.request.action.user_message_action).match(/Run make/g)?.length)
    expect(seeds).toEqual([1, 1])
  })

  /**
   * The agent's shell call waits on the host; the host stops the turn and then
   * compacts with the call's result in its history (#216). `cancel` is when
   * Cursor answers the Stop's `cancel_action`, relative to the compaction:
   * before it starts, or while it waits on that cancel; and how: by ending the
   * stream without `turn_ended`, or by acknowledging with a checkpoint.
   */
  async function compactAfterStop(cancel: { answered: "before-compaction" | "while-compaction-waits"; turnEnded: boolean }) {
    let answerCancel: () => void = () => {}
    const cancelAnswered = new Promise<void>((resolve) => { answerCancel = resolve })
    script = (run, message) => {
      if (runs.indexOf(run) !== 0) return answer(run, message)
      if (message.run_request) {
        run.send({ conversation_checkpoint_update: checkpoint(1) })
        run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
      } else if (message.conversation_action?.cancel_action) {
        void cancelAnswered.then(() => {
          if (cancel.turnEnded) {
            run.send({ conversation_checkpoint_update: checkpoint(5) })
            run.send({ interaction_update: { turn_ended: {} } })
          }
          run.end()
        })
      }
    }
    const first = await read({ prompt: [user("Run make")], tools })
    const call = first.find((part) => part.type === "tool-call")
    const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
    const liveId = runs[0]!.request.conversation_id
    // The compaction's first check after it looked up the held Run; nothing
    // awaits between there and its wait on the Stop's cancel.
    let heldWhenCompactionLooked: boolean | undefined
    const prototype = Object.getPrototypeOf(sessionManager) as typeof sessionManager
    const looked = spyOn(sessionManager, "hasOpenRunElsewhere").mockImplementation((sessionId) => {
      heldWhenCompactionLooked ??= !!sessionManager.findOpenByOpenCodeSessionId(SESSION)
      answerCancel()
      return prototype.hasOpenRunElsewhere.call(sessionManager, sessionId)
    })
    try {
      await stopAfterEarlierCalls()
      if (cancel.answered === "before-compaction") {
        answerCancel()
        await settleRunSavesForTests()
      }
      const summary = await compaction([
        user("Run make"),
        { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "IMPORTANT BUILD RESULT" } }] },
      ], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
      expect(textOf(summary)).toBe("CURSOR SUMMARY")
    } finally {
      looked.mockRestore()
    }
    expect(heldWhenCompactionLooked).toBe(cancel.answered === "while-compaction-waits")
    // The Stop wrote no result for the call; the compaction delivered none either.
    expect(runs[0]!.received.some((message) => message.exec_client_message)).toBe(false)
    const imported = runs[1]!.request
    expect(imported.conversation_id).not.toBe(liveId)
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(seedText(imported.action.user_message_action)).toContain("IMPORTANT BUILD RESULT")
    expect(runs[2]!.request.action.summarize_action).toEqual({})
    expect(runs[2]!.request.conversation_id).toBe(imported.conversation_id)
    expect(runs).toHaveLength(3)
  }

  it("imports the host's tool result when a Stop ended the held turn before the compaction", async () => {
    await compactAfterStop({ answered: "before-compaction", turnEnded: false })
  })

  it("imports the host's tool result when the compaction waits on a Stop that ends the held turn without turn_ended", async () => {
    await compactAfterStop({ answered: "while-compaction-waits", turnEnded: false })
  })

  it("imports the host's tool result when the compaction waits on a Stop that Cursor acknowledges", async () => {
    await compactAfterStop({ answered: "while-compaction-waits", turnEnded: true })
  })

  it.each([
    { checkpointed: false, name: "retries the import after Stop left a delivered tool result outside the checkpoint" },
    { checkpointed: true, name: "summarizes in place after Stop when the checkpoint holds the delivered tool result" },
  ])("$name", async ({ checkpointed }) => {
    let importAttempts = 0
    script = (run, message) => {
      if (run !== runs[0]) {
        if (message.run_request?.action.user_message_action?.user_message.text === HISTORY_IMPORT_ACK
          && ++importAttempts === 1) return rejectRun(run, "permission_denied")
        return answer(run, message)
      }
      if (message.run_request) {
        run.send({ conversation_checkpoint_update: checkpoint(1) })
        run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
      } else if (message.exec_client_message) {
        if (checkpointed) {
          run.send({ interaction_update: { tool_call_completed: {
            call_id: "call-make", tool_call: { shell_tool_call: { args: { command: "make" } } },
          } } })
          run.send({ conversation_checkpoint_update: checkpoint(2) })
        }
        run.send({ interaction_update: { text_delta: { text: "The build" } } })
      } else if (message.conversation_action?.cancel_action) {
        run.send({ interaction_update: { turn_ended: {} } })
        run.end()
      }
    }
    const first = await read({ prompt: [user("Run make")], tools })
    const call = first.find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected the held shell call")
    const history: LanguageModelV3Prompt = [
      user("Run make"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "bash", output: { type: "text", value: "IMPORTANT BUILD RESULT" } }] },
    ]
    const { stream } = await model().doStream({ prompt: history, tools, headers: { "x-opencode-session-id": SESSION } })
    const reader = hostReader(stream)
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) throw new Error("Expected partial text before Stop")
        if (part.value.type === "text-delta") {
          expect(part.value.delta).toBe("The build")
          break
        }
      }
      await stopAfterEarlierCalls()
      await settleRunSavesForTests()
    } finally {
      await reader.cancel().catch(() => {})
    }
    expect(runs).toHaveLength(1)
    expect(JSON.stringify(runs[0]!.received.find((message) => message.exec_client_message))).toContain("IMPORTANT BUILD RESULT")
    const original = runs[0]!.request.conversation_id
    expect(Array.from(getCheckpoint(original) ?? [])).toEqual(Array.from(checkpoint(checkpointed ? 2 : 1)))
    const summarize = () => compaction([...history, assistant("The build")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    if (checkpointed) {
      expect(textOf(await summarize())).toBe("CURSOR SUMMARY")
      expect(importAttempts).toBe(0)
      expect(runs[1]!.request.conversation_id).toBe(original)
      expect(Array.from(runs[1]!.request.conversation_state)).toEqual(Array.from(checkpoint(2)))
      return
    }

    await expect(summarize()).rejects.toThrow()
    expect(importAttempts).toBe(1)
    expect(Array.from(getCheckpoint(original) ?? [])).toEqual(Array.from(checkpoint(1)))
    expect(getCheckpoint(runs[1]!.request.conversation_id)).toBeUndefined()
    expect(runs).toHaveLength(2)

    resetTurnStateForTests()
    resetTurnProvenanceForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    expect(textOf(await summarize())).toBe("CURSOR SUMMARY")
    expect(importAttempts).toBe(2)
    for (const imported of [runs[1]!, runs[2]!]) {
      expect(seedText(imported.request.action.user_message_action)).toContain("IMPORTANT BUILD RESULT")
    }
    expect(runs[3]!.request.action.summarize_action).toEqual({})
    expect(runs[3]!.request.conversation_id).toBe(runs[2]!.request.conversation_id)
    expect(runs).toHaveLength(4)
  })

  const caption = (): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text: "Attached media from tool result:" },
    { type: "file", mediaType: "image/png", data: "AQID" }] })
  const turnTails: Record<string, LanguageModelV3Prompt> = {
    "a tool-media caption after the result": [caption()],
    "a host note after the result": [user("<system-update>BG SHELL DONE</system-update>")],
    "a reminder after the result": [user("<system-reminder>Plan mode is active.</system-reminder>")],
    "a host note after Cursor's answer": [assistant("Built"), user("<system-update>BG SHELL DONE</system-update>")],
    "a caption between two tool steps": [caption(),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_two", toolName: "bash", input: { command: "make test" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call_two", toolName: "bash", output: { type: "text", value: "tested" } }] }],
    "a later user message after the result": [user("Then test it")],
  }
  it.each(Object.keys(turnTails))("imports a held turn's uncheckpointed request once with %s", async (tail) => {
    script = (run, message) => {
      if (runs.indexOf(run) !== 1) return answer(run, message)
      if (message.run_request) run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
      else if (message.exec_client_message) run.end()
    }
    await read({ prompt: [user("Hello")], tools })
    const turn: LanguageModelV3Prompt = [user("Hello"), assistant("Cursor answer"), user("Run make")]
    const call = (await read({ prompt: turn, tools })).find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected the held shell call")
    expect(hasLostRequest(SESSION)).toBe(true)
    const history: LanguageModelV3Prompt = [...turn,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "bash", input: { command: "make" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "bash", output: { type: "text", value: "BUILT-RESULT" } }] },
      ...turnTails[tail]!,
    ]
    expect(textOf(await compaction(history, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }))).toBe("CURSOR SUMMARY")
    const imported = runs.find((run) => run.request.action.user_message_action?.user_message.text === HISTORY_IMPORT_ACK)
    expect(seedText(imported!.request.action.user_message_action).match(/Run make/g)).toHaveLength(1)
  })

  it("imports carried requests once when interrupted answers separate them", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId),
      text: "Run make\n\nUse clang", latest: "Use clang" })
    await compaction([user("Hello"), assistant("Cursor answer"), user("Run make"), assistant("Starting"), user("Use clang")],
      { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    const seed = seedText(runs[1]!.request.action.user_message_action)
    expect(seed.match(/Run make/g)).toHaveLength(1)
    expect(seed.match(/Use clang/g)).toHaveLength(1)
  })

  it.each(["keeps", "would remove part of", "would remove, though a tool result quotes it,"])(
    "checks carried requests message by message when the measured seed budget %s them", async (budget) => {
      script = (run, message) => answer(run, message)
      await read({ prompt: [user("Hello")], tools })
      const liveId = runs[0]!.request.conversation_id
      const request = "Run make\n\nUse clang"
      rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: request, latest: "Use clang" })
      const filler = measuredFiller(MEASURED)
      const output = budget.includes("quotes") ? `Log:\n\n${request}\n\nDone` : "built"
      const step: LanguageModelV3Prompt = [
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_make", toolName: "bash", input: { command: "make" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "call_make", toolName: "bash", output: { type: "text", value: output } }] },
      ]
      const history: LanguageModelV3Prompt = budget === "keeps"
        ? [user(filler), assistant("Cursor answer"), user("Run make"), ...step, user("Use clang")]
        : budget.includes("part")
          ? [user("Hello"), user("Run make"), assistant(filler), ...step, user("Use clang")]
          : [user("Run make"), user("Use clang"), assistant(filler), ...step]
      const compacted = compaction(history, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook", [CURSOR_WIRE_MODEL_ID_KEY]: MEASURED })
      if (budget !== "keeps") {
        await expect(compacted).rejects.toThrow("would discard an uncheckpointed request")
        expect(runs).toHaveLength(1)
        expect(hasLostRequest(SESSION)).toBe(true)
        return
      }
      expect(textOf(await compacted)).toBe("CURSOR SUMMARY")
      const seed = seedText(runs[1]!.request.action.user_message_action)
      expect(seed).toContain("earlier message(s) omitted")
      expect(seed.match(/Run make/g)).toHaveLength(1)
      expect(seed.match(/Use clang/g)).toHaveLength(1)
    })

  it.each(["keeps", "would remove"])("checks an OpenCode 1.x transcript's lost request when the measured seed budget %s it", async (budget) => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: "Run make" })
    const filler = measuredFiller(MEASURED)
    const transcript = budget === "keeps"
      ? `[User]: ${filler}\n\n[Assistant]: Cursor answer\n\n[User]: Run make\n\n[Assistant]: Starting`
      : `[User]: Hello\n\n[User]: Run make\n\n[Assistant]: ${filler}`
    const compacted = compaction([user(`<conversation>\n${transcript}\n</conversation>\n\nSummarize.`)], { [CURSOR_WIRE_MODEL_ID_KEY]: MEASURED })
    if (budget !== "keeps") {
      await expect(compacted).rejects.toThrow("would discard an uncheckpointed request")
      expect(hasLostRequest(SESSION)).toBe(true)
      return
    }
    expect(textOf(await compacted)).toBe("CURSOR SUMMARY")
    const seed = seedText(runs[1]!.request.action.user_message_action)
    expect(seed).toContain("earlier message(s) omitted")
    expect(seed.match(/Run make/g)).toHaveLength(1)
  })

  it("counts the system prompt once when it trims a compaction import to a measured route's context", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const liveId = runs[0]!.request.conversation_id
    rememberLostRequest({ sessionKey: SESSION, conversationId: liveId, checkpoint: getCheckpoint(liveId), text: "Continue" })
    const pads = measuredPromptPads(MEASURED)
    const system = { role: "system" as const, content: `Host system prompt ${"s".repeat(pads.systemChars)}` }
    const history: LanguageModelV3Prompt = [
      system,
      user("Hello"),
      assistant(`Other model ${"x".repeat(pads.historyChars)}`),
      user("Continue"),
    ]
    expect(textOf(await compaction(history, { [CURSOR_WIRE_MODEL_ID_KEY]: MEASURED }))).toBe("CURSOR SUMMARY")
    const imported = runs[1]!.request
    expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    const seed = seedText(imported.action.user_message_action)
    expect(seed).toContain("Other model")
    expect(seed).toContain("Continue")
    expect(seed).not.toContain("earlier message(s) omitted")
  })

  it("opens no summary Run for a request that is already aborted", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const abort = new AbortController()
    abort.abort()
    const failure = await read({ prompt: [user("Summarize.")], tools: [], abortSignal: abort.signal,
      providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true } } }).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(runs).toHaveLength(1)
  })

  it("still answers with the summary when its snapshot save fails", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    await settleRunSavesForTests()
    setConversationPersistenceHookForTests((phase) => {
      if (phase === "before-write") throw new Error("disk full")
    })
    try {
      expect(textOf(await compaction([user("Summarize.")]))).toBe("CURSOR SUMMARY")
    } finally {
      setConversationPersistenceHookForTests(undefined)
    }
  })

  it("fails a compaction with nothing to summarize, without a Run", async () => {
    const failure = await compaction([]).then(() => undefined, (error: unknown) => error)
    expect(APICallError.isInstance(failure)).toBe(true)
    expect((failure as APICallError).message).toContain("Nothing to compact yet")
    expect(runs).toHaveLength(0)
  })
})

describe("native compaction import baseline", () => {
  const system = (text: string): LanguageModelV3Prompt[number] => ({ role: "system", content: text })
  const ruleOf = (run: Run) => JSON.stringify(run.request.action.user_message_action.request_context.rules ?? [])
  const COMPACTION_AGENT = "COMPACTION AGENT PROMPT: summarize the conversation."
  const BUILD_AGENT = "BUILD AGENT PROMPT: you are the coding agent."

  /** Another model answered, then OpenCode 2 compacts on Cursor: the hook's prompt carries the compaction agent's system. */
  async function importThenSummarize() {
    script = (run, message) => answer(run, message, "IMPORTED SUMMARY")
    const hookPrompt = [system(COMPACTION_AGENT), user("Build it"), assistant("OTHER MODEL WORK")]
    expect(textOf(await compaction(hookPrompt, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }))).toBe("IMPORTED SUMMARY")
    const imported = runs[0]!
    expect(imported.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
    expect(ruleOf(imported)).toContain(COMPACTION_AGENT)
    return imported.request.conversation_id as string
  }
  const nextTurn = (text = "Next") => read({
    prompt: [system(BUILD_AGENT), user("<conversation-checkpoint>\n<summary>\nIMPORTED SUMMARY\n</summary>\n</conversation-checkpoint>"), user(text)],
    tools,
  })

  it("replaces an import's baseline with the agent's on the first ordinary Run, sending no update", async () => {
    const conversationId = await importThenSummarize()
    await nextTurn()
    const next = runs[2]!
    expect(next.request.conversation_id).toBe(conversationId)
    expect(ruleOf(next)).toContain(BUILD_AGENT)
    expect(ruleOf(next)).not.toContain(COMPACTION_AGENT)
    const text = next.request.action.user_message_action.user_message.text as string
    expect(text).toContain("Next")
    expect(text).not.toContain("Host system instructions were updated")
    expect(text).not.toContain("Host primary agent is now")
    expect(text).not.toContain(BUILD_AGENT)

    // The replacement is one-time: a later change rides an update as before.
    await read({ prompt: [system(BUILD_AGENT + " Also run the linter."), user("More")], tools })
    expect(ruleOf(runs[3]!)).toContain(BUILD_AGENT)
    expect(ruleOf(runs[3]!)).not.toContain("Also run the linter.")
    expect(runs[3]!.request.action.user_message_action.user_message.text).toContain("Host system instructions were updated")
  })

  it("replaces it after a restart too", async () => {
    await importThenSummarize()
    await settleRunSavesForTests()
    // A host restart: in-memory state is gone; the snapshot on disk holds the provisional mark.
    sessionManager.dispose()
    resetTurnStateForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    resetFrozenRequestContextsForTests()
    await nextTurn()
    const next = runs[2]!
    expect(Array.from(next.request.conversation_state ?? [])).toEqual(Array.from(checkpoint(92)))
    expect(ruleOf(next)).toContain(BUILD_AGENT)
    expect(ruleOf(next)).not.toContain(COMPACTION_AGENT)
    expect(next.request.action.user_message_action.user_message.text).not.toContain("Host system instructions")
  })
})

// OpenCode 2.5.1 loads a fresh copy of the plugin's module graph on every
// plugin reload (`packages/plugin/src/source.bun.ts` `prepareSource`); the
// copy it replaced still holds the Run its last step left waiting on tools.
async function withEarlierCopy(body: (copy: {
  language: ReturnType<typeof model>
  persistence: typeof import("../src/protocol/conversation-persistence.js")
  sessions: typeof import("../src/session.js")
}) => Promise<void>): Promise<void> {
  const globals = globalThis as unknown as Record<symbol, unknown>
  const handoffs = globals[Symbol.for("cursor-opencode-provider.run-handoff-listeners.v1")] as Map<string, unknown>
  const stops = globals[Symbol.for("cursor-opencode-provider.host-interrupt-listeners")] as Set<unknown>
  const ownHandoffs = new Set(handoffs.keys())
  const ownStops = new Set(stops)
  const graph = path.join(root, "earlier-copy")
  fs.cpSync(path.resolve(import.meta.dir, "../src"), path.join(graph, "src"), { recursive: true })
  fs.symlinkSync(path.resolve(import.meta.dir, "../node_modules"), path.join(graph, "node_modules"), directoryLinkType)
  const load = (file: string) => import(pathToFileURL(path.join(graph, "src", file)).href)
  const earlier = await load("index.ts") as typeof import("../src/index.js")
  const earlierConnect = await load("transport/connect.ts") as typeof import("../src/transport/connect.js")
  const earlierModel = await load("language-model.ts") as typeof import("../src/language-model.js")
  const earlierSessions = await load("session.ts") as typeof import("../src/session.js")
  const earlierPersistence = await load("protocol/conversation-persistence.ts") as
    typeof import("../src/protocol/conversation-persistence.js")
  const earlierCompaction = await load("compaction-run.ts") as typeof import("../src/compaction-run.js")
  const address = server.address() as net.AddressInfo
  earlierConnect.routeHttp2ConnectionsForTests(() => net.connect(address.port, "127.0.0.1"))
  try {
    earlierCompaction.setMinSummaryCharsForTests(1)
    const language = earlier.createCursor({
      name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
    }).languageModel("composer-2.5")
    await body({ language, persistence: earlierPersistence, sessions: earlierSessions })
  } finally {
    earlierSessions.sessionManager.dispose()
    await earlierModel.settleRunSavesForTests()
    earlierCompaction.setMinSummaryCharsForTests()
    earlierConnect.routeHttp2ConnectionsForTests()
    earlierConnect.closeCachedHttp2SessionsForTests()
    earlierPersistence.resetConversationPersistenceForTests()
    earlierModel.resetTurnStateForTests()
    for (const id of [...handoffs.keys()]) if (!ownHandoffs.has(id)) handoffs.delete(id)
    for (const listener of [...stops]) if (!ownStops.has(listener)) stops.delete(listener)
  }
}

describe("native compaction across OpenCode Locations", () => {
  it("refuses to summarize a conversation whose Run a copy that cannot hand it over holds", async () => {
    script = (run, message) => answer(run, message)
    await read({ prompt: [user("Hello")], tools })
    const shared = (globalThis as unknown as Record<symbol, Map<string, Set<string>>>)[
      Symbol.for("cursor-opencode-provider.open-runs-by-session.v1")]!
    shared.set(SESSION, new Set(["run-in-another-location"]))
    try {
      const failure = await compaction([user("Summarize.")]).then(() => undefined, (error: unknown) => error)
      expect(APICallError.isInstance(failure)).toBe(true)
      expect((failure as APICallError).message).toContain("another OpenCode location")
      expect(runs).toHaveLength(1)
    } finally {
      shared.delete(SESSION)
    }
  })

  it("takes the session's held Run over from an earlier copy, and imports the host's history with its results", async () => {
    await withEarlierCopy(async ({ language: earlierLanguage, persistence: earlierPersistence, sessions: earlierSessions }) => {
      script = heldFirst()
      const first = await read({ prompt: [user("Run make")], tools }, SESSION, earlierLanguage)
      const call = first.find((part) => part.type === "tool-call")
      const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
      expect(sessionManager.hasOpenRunElsewhere(SESSION)).toBe(true)

      const hookPrompt: LanguageModelV3Prompt = [
        user("Run make"),
        { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "built by 2.x" } }] },
      ]
      const earlierRun = earlierSessions.sessionManager.findOpenByOpenCodeSessionId(SESSION)!
      const missingBefore = earlierRun.checkpointMissingToolResults
      const refused = async () => {
        const failure = await compaction(hookPrompt).then(() => undefined, (error: unknown) => error)
        expect(APICallError.isInstance(failure) && failure.message).toContain("another OpenCode location")
        expect(earlierSessions.sessionManager.findOpenByOpenCodeSessionId(SESSION)).toBe(earlierRun)
        expect(!!earlierRun.checkpointMissingToolResults).toBe(!!missingBefore)
        expect(runs).toHaveLength(1)
      }
      // Mid-step, the earlier copy keeps its Run.
      earlierRun.pumpActive = true
      await refused()
      earlierRun.pumpActive = false
      // So it does when a step starts while the Run is being saved, and the Run is left as it was.
      earlierPersistence.setConversationPersistenceHookForTests((phase) => {
        if (phase === "before-write") earlierRun.pumpActive = true
      })
      try {
        await refused()
      } finally {
        earlierPersistence.setConversationPersistenceHookForTests(undefined)
        earlierRun.pumpActive = false
      }

      expect(textOf(await compaction(hookPrompt, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" }))).toBe("CURSOR SUMMARY")
      expect(earlierSessions.sessionManager.findOpenByOpenCodeSessionId(SESSION)).toBeUndefined()
      expect(sessionManager.hasOpenRunElsewhere(SESSION)).toBe(false)
      // The earlier copy's Run got no result: its checkpoint lacks it, so the import brings it.
      expect(runs[0]!.received.some((message) => message.exec_client_message)).toBe(false)
      const imported = runs[1]!.request
      expect(imported.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
      expect(seedText(imported.action.user_message_action)).toContain("built by 2.x")
      expect(runs[2]!.request.action.summarize_action).toEqual({})
      expect(runs[2]!.request.conversation_id).toBe(imported.conversation_id)
      expect(runs).toHaveLength(3)
    })
  })

  it.each([false, true])("restores a request-only note after a classic transcript import (already closed: %p)", async (closed) => {
    await withEarlierCopy(async ({ language }) => {
      script = answer
      await read({ prompt: [user("Hello")], tools })
      script = (run, message) => {
        if (message.run_request) run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
      }
      await read({ prompt: [user("Hello"), assistant("Cursor answer"), user("Run make"), user("<system-update>CHECK BUILD</system-update>")], tools })
      expect(sessionManager.findOpenByOpenCodeSessionId(SESSION)).toBeDefined()
      if (closed) {
        await notifyHostInterrupt(SESSION, "shutdown")
        sessionManager.dispose()
      }
      script = answer
      const transcript = user("<conversation>\n[User]: Hello\n[Assistant]: Cursor answer\n[User]: Run make\n[Tool result]: built\n</conversation>\n\nSummarize.")
      const parts = await read({ prompt: [transcript], tools: [], providerOptions: { cursor: {
        [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "other",
      } } }, SESSION, language)
      expect(textOf(parts)).toBe("CURSOR SUMMARY")
      expect(seedText(runs[2]!.request.action.user_message_action)).toContain("built")
      expect(sessionManager.findOpenByOpenCodeSessionId(SESSION)).toBeUndefined()
      await read({ prompt: [user("Summarize."), assistant("CURSOR SUMMARY"), user("Next")], tools })
      const next = runs[4]!.request
      expect(next.conversation_id).toBe(runs[2]!.request.conversation_id)
      expect(Array.from(next.conversation_state)).toEqual(Array.from(checkpoint(94)))
      expect(next.action.user_message_action.user_message.text.match(/CHECK BUILD/g)).toHaveLength(1)
    })
  })

  it.each([
    { scenario: "returns first", expected: 1 },
    { scenario: "returns after this copy", otherFirst: true, expected: 0 },
    { scenario: "returns after a failed import", failed: true, expected: 1 },
    { scenario: "returns after a failed import and binding eviction", failed: true, evict: true, expected: 1 },
    { scenario: "closed before a failed import and binding eviction", closed: true, failed: true, evict: true, expected: 1 },
    { scenario: "returns after the import reported a shell", shell: true, expected: 0 },
    { scenario: "already saved and closed the Run before compaction", closed: true, expected: 1 },
    { scenario: "returns after a failed hand-off save", fault: "write", expected: 1 },
    { scenario: "returns after this copy recovered a failed save", fault: "write", otherFirst: true, expected: 0 },
    { scenario: "returns after a failed hand-off read", fault: "read", expected: 1 },
    { scenario: "returns after a failed summary save", fault: "summary", expected: 1 },
    { scenario: "cannot read the saved summary", fault: "restore", expected: 1 },
  ])("carries a Run's note once when the earlier copy $scenario", async ({ failed, evict, shell, closed, otherFirst, fault, expected }) => {
    await withEarlierCopy(async ({ language, sessions, persistence }) => {
      if (shell) trackNativeShellNotice({ sessionKey: SESSION, shellId: 9, command: "serve", hostShellId: "sh_bg9" })
      const note = shell
        ? '<background-result kind="shell" id="sh_bg9" state="completed" command="serve">\nBG SHELL DONE\n</background-result>'
        : "<system-update>BG SHELL DONE</system-update>"
      const notesIn = (run: Run) => JSON.stringify([run.request, ...run.received]).split("BG SHELL DONE").length - 1
      script = answer
      await read({ prompt: [user("Hello")], tools }, SESSION, language)
      // The Run waits on a shell call before any checkpoint holds the note.
      script = (run, message) => {
        if (message.run_request) run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
      }
      const turn: LanguageModelV3Prompt = [user("Hello"), assistant("Cursor answer"), user("Run make"), user(note)]
      const held = await read({ prompt: turn, tools }, SESSION, language)
      expect(notesIn(runs[1]!)).toBe(1)
      expect(sessions.sessionManager.findOpenByOpenCodeSessionId(SESSION)).toBeDefined()
      if (closed) {
        await notifyHostInterrupt(SESSION, "shutdown")
        sessions.sessionManager.dispose()
        expect(sessionManager.hasOpenRunElsewhere(SESSION)).toBe(false)
      }
      const call = held.find((part) => part.type === "tool-call")
      const toolCallId = call?.type === "tool-call" ? call.toolCallId : ""
      const history: LanguageModelV3Prompt = [
        ...turn,
        { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value: "built" } }] },
      ]
      // In the fault cases the host omitted the request-only note from its history.
      const withoutNote = history.filter((message) => message !== turn[3])
      let faults = 0
      const fail = () => {
        faults++
        throw new Error("snapshot unavailable")
      }
      persistence.setConversationPersistenceHookForTests(phase => {
        if (fault === "write" && phase === "before-write" && runs.length === 2) fail()
        if (fault === "restore" && phase === "full-decode" && runs.length === 4) fail()
      })
      setConversationPersistenceHookForTests(phase => {
        if (fault === "read" && phase === "full-decode" && runs.length === 2) fail()
        if (fault === "summary" && phase === "before-write" && runs.length === 4) fail()
      })
      script = failed ? (run, message) => { if (message.run_request) rejectRun(run, "permission_denied") } : answer
      try {
        const compacting = compaction(fault ? withoutNote : history, { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
        if (failed) await expect(compacting).rejects.toThrow()
        else expect(textOf(await compacting)).toBe("CURSOR SUMMARY")
      } finally {
        setConversationPersistenceHookForTests()
      }
      expect(sessions.sessionManager.findOpenByOpenCodeSessionId(SESSION)).toBeUndefined()
      expect(runs[2]!.request.action.user_message_action.user_message.text).toBe(HISTORY_IMPORT_ACK)
      expect(notesIn(runs[2]!)).toBe(fault ? 0 : 1)
      script = answer
      await settleRunSavesForTests()
      if (evict) {
        for (let i = 0; i < MAX_ACTIVE_CONVERSATION_BINDINGS; i++) peekConversationId(`ses_other_${i}`)
      }
      const summary = user("<conversation-checkpoint>\n<summary>\nCURSOR SUMMARY\n</summary>\n</conversation-checkpoint>")
      const prompt = [...(failed ? withoutNote : [summary]), user("Next")]
      if (otherFirst) {
        await read({ prompt, tools })
        expect(notesIn(runs.at(-1)!)).toBe(1)
        await settleRunSavesForTests()
        prompt.push(assistant("Cursor answer"), user("Then"))
      }
      expect(textOf(await read({ prompt, tools }, SESSION, language))).toBe("Cursor answer")
      persistence.setConversationPersistenceHookForTests()
      if (fault) expect(faults).toBeGreaterThan(0)
      expect(notesIn(runs.at(-1)!)).toBe(expected)
      await read({ prompt: [...prompt, assistant("Cursor answer"), user("More")], tools })
      expect(notesIn(runs.at(-1)!)).toBe(0)
    })
  })
})

describe("a message sent right after a Stop and compacted before it goes out", () => {
  it("is not told to go on with the task the user stopped", async () => {
    script = (run, message) => {
      if (runs.indexOf(run) !== 0) return answer(run, message)
      if (message.run_request) {
        run.send({ conversation_checkpoint_update: checkpoint(1) })
        run.send({ interaction_update: { text_delta: { text: "Working" } } })
      } else if (message.conversation_action) {
        setTimeout(() => { run.send({ conversation_checkpoint_update: checkpoint(2) }); run.end() }, 300)
      }
    }
    const first = read({ prompt: [user("Refactor everything")], tools }).catch(() => undefined)
    await waitUntil(() => (sessionManager.findOpenByOpenCodeSessionId(SESSION)?.resumeCheckpoint?.length ?? 0) > 0)
    await stopAfterEarlierCalls()
    await compaction([user("Refactor everything"), assistant("Working"), user("Only explain it")], { [CURSOR_COMPACTION_HOOK_OPTION]: "hook" })
    await first
    await read({ prompt: [user("<conversation-checkpoint>\nHistory.\n\n<summary>\nCURSOR SUMMARY\n</summary>\n\n<recent-context>\n"
      + "[User]: Refactor everything\n\n[Assistant]: Working\n\n[User]: Only explain it\n</recent-context>\n</conversation-checkpoint>")], tools })
    const text = runs.at(-1)!.request.action.user_message_action.user_message.text as string
    expect(text).not.toContain(COMPACTION_CONTINUE_TEXT)
    expect(text.split("Only explain it")).toHaveLength(2)
  })
})

describe("compactionCallHistory", () => {
  it("takes OpenCode 1.x's transcript, split at each user entry, with its prior summary and without the template", () => {
    const history = compactionCallHistory([user(
      "Here is the conversation so far:\n\n<conversation>\n[User]: a\n[Assistant]: b\n\n[Tool result]: c\n\n[User]: d\n</conversation>\n\n" +
      "Here is the summary of the conversation before the <conversation> above:\n\n<prior-summary>\nOLD\n</prior-summary>\n\n## Objective",
    )])
    expect(history.map((message) => (message.content as Array<{ text: string }>)[0]!.text)).toEqual([
      "[Summary of the conversation before these turns]\nOLD",
      "[User]: a\n[Assistant]: b\n\n[Tool result]: c",
      "[User]: d",
    ])
  })

  it("keeps a message-shaped history without its final request, and imports any other single message whole", () => {
    expect(compactionCallHistory([user("a"), assistant("b"), user("Summarize.")])).toEqual([user("a"), assistant("b")])
    expect(compactionCallHistory([user("custom prompt")])).toEqual([user("custom prompt")])
    expect(compactionCallHistory([])).toEqual([])
  })
})
