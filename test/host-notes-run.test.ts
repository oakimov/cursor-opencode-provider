/**
 * End-to-end host-note flow through the real provider: doStream → startSession
 * → bidiRunStream → pump, against a local HTTP/2 server that plays Cursor's
 * Run endpoint. No network access.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test"
import fs from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { directoryLinkType } from "./platform.js"
import { pathToFileURL } from "node:url"
import { APICallError, type LanguageModelV3CallOptions, type LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createCursor } from "../src/index.js"
import { CursorPlugin } from "../src/plugin.js"
import { CURSOR_COMPACTION_HOOK_OPTION, CURSOR_COMPACTION_OPTION, CURSOR_HOST_AGENT_OPTION, CURSOR_SESSION_EDITS_DENIED_OPTION, MODEL_CACHE_SCHEMA_VERSION } from "../src/shared.js"
import { CURSOR_VARIANT_PARAMETERS_KEY, CURSOR_WIRE_MODEL_ID_KEY, writeCache } from "../src/models.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { encodeJsonAsValue, readAllFields } from "../src/protocol/struct.js"
import { resetToolRequestsListedSeenForTests } from "../src/parallel-step.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { setHostCacheDirOverride } from "../src/context/paths.js"
import { sessionManager } from "../src/session.js"
import { notifyHostInterrupt } from "../src/host-interrupt.js"
import {
  cancelRunForHostInterrupt, HELD_RUN_SAVE_DELAY_MS, resetTurnStateForTests, restorePersistedHostNotes, settleRunSavesForTests,
} from "../src/language-model.js"
import { decodePersistedHostNotes, encodePersistedHostNotes } from "../src/protocol/host-notes.js"
import { seedText } from "./seed-text.js"
import { setMinSummaryCharsForTests } from "../src/compaction-run.js"
import { getActiveCursorMode, resetActiveCursorModesForTests, setActiveCursorMode, takeActiveCursorModeReminder } from "../src/protocol/switch-mode.js"
import { peekConversationId, resetConversationBindingsForTests, sessionIdToUuid } from "../src/protocol/conversation-bind.js"
import { getCheckpoint, resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import {
  getPersistedConversation,
  resetConversationPersistenceForTests,
  setConversationPersistenceHookForTests,
} from "../src/protocol/conversation-persistence.js"
import { anyMeasuredId, measuredOverflowSystem } from "./committed-metadata.js"
import { resetConversationBlobsForTests } from "../src/protocol/blob-store.js"
import { MAX_FROZEN_REQUEST_CONTEXTS, resetFrozenRequestContextsForTests, setFrozenRequestContext } from "../src/context/frozen.js"
import { resetTurnProvenanceForTests } from "../src/protocol/turn-provenance.js"
import {
  beginShellKillCall, encodeShellCompletions, endShellKillCall, listShellCompletionsForTests, markShellCompletionSeen,
  restoreShellCompletions, setShellCompletionIdleDeliver, trackNativeShellNotice, watchManagedShell,
} from "../src/shell-completion.js"
import { recordNativeShellExit, registerNativeBackgroundedShell, resetNativeShellViews } from "../src/shell-native.js"
import { withTempHostCache } from "./host-cache.js"
import { hostReader } from "./host-reader.js"
import { waitUntil } from "./wait-until.js"

type Prompt = LanguageModelV3CallOptions["prompt"]
type ClientMessage = Record<string, any>

const ORIGIN = "https://agentn.hostnotes-test.cursor.sh"
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const

/** One Run as the fake Cursor server sees it. */
type FakeRun = {
  received: ClientMessage[]
  send(message: Record<string, unknown>): void
  end(error?: string): void
}

let server: http2.Http2Server
let client: http2.ClientHttp2Session
let onRun: (run: FakeRun, message: ClientMessage) => void = () => {}
const runs: FakeRun[] = []
const savedProxy: Record<string, string | undefined> = {}

function frame(payload: Uint8Array, flags = 0): Buffer {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

beforeAll(async () => {
  // Compaction fixtures use short placeholder summaries.
  setMinSummaryCharsForTests(1)
  for (const key of PROXY_KEYS) {
    savedProxy[key] = process.env[key]
    delete process.env[key]
  }
  server = http2.createServer()
  server.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
    stream.on("error", () => {})
    const run: FakeRun = {
      received: [],
      send: (message) => {
        if (!stream.destroyed && !stream.closed) stream.write(frame(encodeMessage("AgentServerMessage", message)))
      },
      end: (error) => {
        if (error) stream.write(frame(Buffer.from(JSON.stringify({ error: { code: error } })), 2))
        stream.end()
      },
    }
    runs.push(run)
    let pending = Buffer.alloc(0)
    stream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const message = decodeMessage<ClientMessage>("AgentClientMessage", decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }))
        pending = pending.subarray(5 + length)
        run.received.push(message)
        onRun(run, message)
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
  setMinSummaryCharsForTests()
  closeCachedHttp2SessionsForTests()
  client?.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) {
    if (savedProxy[key] === undefined) delete process.env[key]
    else process.env[key] = savedProxy[key]
  }
})

afterEach(() => {
  // createCursor({ cacheDir }) sets the process-wide host cache root.
  setHostCacheDirOverride(undefined)
  sessionManager.dispose()
  resetTurnStateForTests()
  resetTurnProvenanceForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
  resetToolRequestsListedSeenForTests()
  resetActiveCursorModesForTests()
  runs.length = 0
  onRun = () => {}
})

function openStream(
  model: ReturnType<ReturnType<typeof createCursor>["languageModel"]>,
  prompt: Prompt,
  sessionKey: string,
  abortSignal?: AbortSignal,
  tools?: LanguageModelV3CallOptions["tools"],
  providerOptions?: LanguageModelV3CallOptions["providerOptions"],
) {
  return model.doStream({
    prompt,
    abortSignal,
    providerOptions,
    tools: tools ?? [{
      type: "function",
      name: "read",
      description: "Read a file from the local filesystem.",
      inputSchema: {
        type: "object",
        properties: { filePath: { type: "string" } },
        required: ["filePath"],
        additionalProperties: false,
      },
    }],
    headers: { "x-opencode-session-id": sessionKey },
  } as LanguageModelV3CallOptions)
}

async function collect(model: ReturnType<ReturnType<typeof createCursor>["languageModel"]>, prompt: Prompt, sessionKey: string,
  tools?: LanguageModelV3CallOptions["tools"], providerOptions?: LanguageModelV3CallOptions["providerOptions"]) {
  const { stream } = await openStream(model, prompt, sessionKey, undefined, tools, providerOptions)
  const parts: LanguageModelV3StreamPart[] = []
  const reader = hostReader(stream)
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const textOf = (parts: LanguageModelV3StreamPart[]) =>
  parts.filter((part) => part.type === "text-delta").map((part) => (part as { delta: string }).delta).join("")

function endTurn(run: FakeRun, text: string): void {
  run.send({ interaction_update: { text_delta: { text } } })
  run.send({ conversation_checkpoint_update: Uint8Array.from([0x0a, 0x00]) })
  run.send({ interaction_update: { turn_ended: { input_tokens: 10, output_tokens: 2 } } })
}

function finishClassicShell(root: string, sessionKey: string, shellId: number, output: string, exit = 0): void {
  const recordPath = path.join(root, `${shellId}.txt`)
  const timestamp = new Date().toISOString()
  fs.writeFileSync(recordPath, [
    "---", "pid: 1", `cwd: ${root}`, "command: true", `status: ${exit === 0 ? "succeeded" : "failed"}`, `started_at: ${timestamp}`,
    "running_for_ms: 10", "---", output, "---", `exit_code: ${exit}`, "elapsed_ms: 10",
    `ended_at: ${timestamp}`, "---", "",
  ].join("\n"))
  watchManagedShell({ sessionKey, shellId, recordPath, command: "true" })
  restoreShellCompletions(sessionKey, encodeShellCompletions(sessionKey))
}

function restartProcess(): void {
  sessionManager.dispose()
  resetTurnStateForTests()
  resetNativeShellViews()
  resetTurnProvenanceForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
  resetConversationBlobsForTests()
  resetFrozenRequestContextsForTests()
}

it("advertises a unique web alias and keeps competing MCP search tools distinct", () => withTempHostCache(async cacheDir => {
  cacheHttp2SessionForTests(ORIGIN, client)
  const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir })
    .languageModel("composer-2.5")
  onRun = (run, message) => {
    if (message.run_request) run.send({ exec_server_message: { id: 1, mcp_state_exec_args: {} } })
    if (message.exec_client_message?.mcp_state_exec_result) endTurn(run, "Done.")
  }
  const names = ["notes_notes_web_search", "other_web_search", "webfetch"]
  await collect(model, [{ role: "user", content: [{ type: "text", text: "List tools." }] }], "web-aliases",
    names.map(name => ({ type: "function", name, inputSchema: { type: "object" } })))
  const messages = runs[0]!.received
  const context = messages[0]!.run_request.action.user_message_action.request_context
  const state = messages.find(message => message.exec_client_message?.mcp_state_exec_result)!
    .exec_client_message.mcp_state_exec_result.success
  for (const servers of [context.mcp_meta_tool_options.mcp_descriptors, state.servers]) {
    const tools = servers.flatMap((server: { tools: { tool_name: string }[] }) => server.tools.map(tool => tool.tool_name))
    expect(tools.sort()).toEqual(["custom_webfetch", "notes_notes_web_search", "other_web_search"])
  }
}))

describe("seeded Runs through a full provider Run", () => {
  it.each([false, true])("supersedes a carried deny without reacting to unrelated notes (carriedDeny=%s)", async carriedDeny => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-replayed-permissions-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      const sessionKey = "ses_replayed_permissions"
      const options = { cursor: { [CURSOR_HOST_AGENT_OPTION]: "plan", [CURSOR_SESSION_EDITS_DENIED_OPTION]: false } }
      onRun = (run, message) => { if (message.run_request) endTurn(run, "Done.") }
      const prompt: Prompt = [{ role: "user", content: [{ type: "text", text: "Review the plan." }] }]
      await collect(model, prompt, sessionKey, undefined, options)
      const stale = takeActiveCursorModeReminder(undefined, { sessionEditsDenied: true })!
      restorePersistedHostNotes(sessionKey, encodePersistedHostNotes([...(carriedDeny ? [stale] : []), "Keep the independent note."]))
      await collect(model, [...prompt,
        { role: "assistant", content: [{ type: "text", text: "Done." }] },
        { role: "user", content: [{ type: "text", text: "Review again." }] },
      ], sessionKey, undefined, options)
      const request = runs[1]!.received.find(message => message.run_request)!.run_request
      const text = request.action.user_message_action.user_message.text as string
      expect(text).toContain("Keep the independent note.")
      if (carriedDeny) {
        expect(text.indexOf("The session has no global edit deny"))
          .toBeGreaterThan(text.lastIndexOf("Execution remains blocked by the session's edit rule"))
      } else expect(text).not.toContain("The session has no global edit deny")
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it.each([false, true])("places current permission after carried stale notes (checkpoint=%s)", async checkpoint => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-carried-permissions-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => { if (message.run_request) endTurn(run, "Done.") }
      for (const denied of [false, true]) {
        const sessionKey = `ses_carried_permissions_${denied}`
        const options = (value: boolean) => ({ cursor: { [CURSOR_HOST_AGENT_OPTION]: "plan", [CURSOR_SESSION_EDITS_DENIED_OPTION]: value } })
        const initial: Prompt = [{ role: "system", content: "Host plan instructions" }, { role: "user", content: [{ type: "text", text: "Review the plan." }] }]
        const before = runs.length
        if (checkpoint) await collect(model, initial, sessionKey, undefined, options(!denied))
        const stale = takeActiveCursorModeReminder(undefined, { sessionEditsDenied: !denied })!
        restorePersistedHostNotes(sessionKey, encodePersistedHostNotes([stale, "Preserve this independent host note."]))
        const prompt: Prompt = checkpoint
          ? [...initial, { role: "assistant", content: [{ type: "text", text: "Done." }] }, { role: "user", content: [{ type: "text", text: "The session rules changed. Review again." }] }]
          : initial
        await collect(model, prompt, sessionKey, undefined, options(denied))
        const request = runs[runs.length - 1]!.received.find(message => message.run_request)!.run_request
        const text = request.action.user_message_action.user_message.text as string
        const current = denied ? "Execution remains blocked by the session's edit rule" : "The session has no global edit deny"
        const old = denied ? "The session has no global edit deny" : "Execution remains blocked by the session's edit rule"
        expect(text).toContain(old)
        expect(text.indexOf(current)).toBeGreaterThan(text.lastIndexOf(old))
        expect(text.indexOf(current)).toBeGreaterThan(text.indexOf("Preserve this independent host note."))
        expect(text).toContain("required plan approval")
        if (checkpoint) {
          const prior = runs[before]!.received.find(message => message.run_request)!.run_request
          expect(request.conversation_id).toBe(prior.conversation_id)
          expect(request.conversation_state.length).toBeGreaterThan(0)
          expect(request.action.user_message_action.request_context).toEqual(prior.action.user_message_action.request_context)
        }
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it.each([true, false])("updates a held Run's edit rule to denied=%s after the result and before further generation", async denied => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-held-permissions-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "alpha")
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      const options = (value: boolean) => ({ cursor: { [CURSOR_SESSION_EDITS_DENIED_OPTION]: value } })
      onRun = (run, message) => {
        if (message.run_request) run.send({ exec_server_message: { id: 1, read_args: { path: file } } })
        const injection = message.conversation_action?.inject_context_action
        if (injection) {
          run.send({ interaction_update: { context_injection_state: { injection_id: injection.injection_id, state: { delivered: {} } } } })
          endTurn(run, "Done.")
        }
      }
      const initial: Prompt = [{ role: "user", content: [{ type: "text", text: "Read probe.txt." }] }]
      const first = await collect(model, initial, "ses_held_permissions", undefined, options(!denied))
      const call = first.find(part => part.type === "tool-call")
      if (call?.type !== "tool-call") throw new Error("Expected read")
      const next: Prompt = [...initial,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read", output: { type: "text", value: "alpha" } }] },
      ]
      expect(textOf(await collect(model, next, "ses_held_permissions", undefined, options(denied)))).toBe("Done.")
      expect(runs).toHaveLength(1)
      const received = runs[0]!.received
      const resultIndex = received.findIndex(message => message.exec_client_message?.read_result)
      const injectionIndex = received.findIndex(message => message.conversation_action?.inject_context_action)
      expect(resultIndex).toBeGreaterThan(0)
      expect(injectionIndex).toBeGreaterThan(resultIndex)
      const text = received[injectionIndex]!.conversation_action.inject_context_action.user_context.user_message.text
      expect(text).toContain(denied ? "Execution remains blocked by the session's edit rule" : "The session has no global edit deny")
      expect(received.filter(message => message.conversation_action?.inject_context_action)).toHaveLength(1)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it("states no edit deny only to supersede a deny Cursor received", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-edit-guidance-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "alpha")
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      const options = (value: boolean) => ({ cursor: { [CURSOR_SESSION_EDITS_DENIED_OPTION]: value } })
      const steps = 4
      onRun = (run, message) => {
        if (message.run_request) run.send({ exec_server_message: { id: 1, read_args: { path: file } } })
        const id = message.exec_client_message?.read_result ? message.exec_client_message.id as number : undefined
        if (id !== undefined) {
          if (id < steps) run.send({ exec_server_message: { id: id + 1, read_args: { path: file } } })
          else endTurn(run, "Done.")
        }
        const injection = message.conversation_action?.inject_context_action
        if (injection) {
          run.send({ interaction_update: { context_injection_state: { injection_id: injection.injection_id, state: { delivered: {} } } } })
        }
      }
      let prompt: Prompt = [{ role: "user", content: [{ type: "text", text: "Read probe.txt four times." }] }]
      let parts = await collect(model, prompt, "ses_edit_guidance", undefined, options(false))
      // Step results carry these edit states in order: allow, deny, allow, allow.
      for (const denied of [false, true, false, false]) {
        const call = parts.find(part => part.type === "tool-call")
        if (call?.type !== "tool-call") throw new Error("Expected read")
        prompt = [...prompt,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read", output: { type: "text", value: "alpha" } }] },
        ]
        parts = await collect(model, prompt, "ses_edit_guidance", undefined, options(denied))
      }
      expect(textOf(parts)).toBe("Done.")
      expect(runs).toHaveLength(1)
      const received = runs[0]!.received
      const initial = received.find(message => message.run_request)!.run_request
      expect(initial.action.user_message_action.user_message.text).not.toContain("global edit deny")
      // Each injection follows the step result it belongs to.
      const notes: Array<{ afterStep: number; text: string }> = []
      let step = 0
      for (const message of received) {
        if (message.exec_client_message?.read_result) step = message.exec_client_message.id
        const injection = message.conversation_action?.inject_context_action
        if (injection) notes.push({ afterStep: step, text: injection.user_context.user_message.text })
      }
      expect(notes.map(note => note.afterStep)).toEqual([2, 3])
      expect(notes[0]!.text).toContain("Execution remains blocked by the session's edit rule")
      expect(notes[1]!.text).toContain("The session has no global edit deny")
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it.each([true, false])("reconciles an uncorrelated plan-stage approval only when edits are allowed (denied=%s)", async denied => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-stage-permissions-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      setActiveCursorMode("ses_stage_permissions", "plan")
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => { if (message.run_request) endTurn(run, "Done.") }
      await collect(model, [
        { role: "user", content: [{ type: "text", text: "Review the plan." }] },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "host-stage", toolName: "cursor_plan_stage", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "host-stage", toolName: "cursor_plan_stage", output: { type: "text", value: "Approved" } }] },
      ], "ses_stage_permissions", undefined, { cursor: { [CURSOR_SESSION_EDITS_DENIED_OPTION]: denied } })
      expect(getActiveCursorMode("ses_stage_permissions")).toBe(denied ? "plan" : "agent")
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it("replaces a lifted session deny chronologically without rewriting the native plan baseline", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-plan-permissions-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => { if (message.run_request) endTurn(run, "Done.") }
      const prompt: Prompt = [{ role: "system", content: "Host plan instructions" }, { role: "user", content: [{ type: "text", text: "Plan the change." }] }]
      const options = (denied: boolean) => ({ cursor: { [CURSOR_HOST_AGENT_OPTION]: "plan", [CURSOR_SESSION_EDITS_DENIED_OPTION]: denied } })
      await collect(model, prompt, "ses_plan_permissions", undefined, options(true))
      await collect(model, [...prompt, { role: "assistant", content: [{ type: "text", text: "Done." }] }, { role: "user", content: [{ type: "text", text: "I lifted the session edit deny. Review the plan." }] }], "ses_plan_permissions", undefined, options(false))
      const requests = runs.map(run => run.received.find(message => message.run_request)!.run_request)
      expect(requests).toHaveLength(2)
      const actions = requests.map(request => request.action.user_message_action)
      expect(actions[0].user_message.text).toContain("Execution remains blocked by the session's edit rule")
      expect(actions[1].user_message.text).toContain("The session has no global edit deny")
      expect(actions[1].user_message.text).toContain("required plan approval")
      expect(requests[1].conversation_id).toBe(requests[0].conversation_id)
      expect(requests[1].conversation_state.length).toBeGreaterThan(0)
      expect(actions[1].request_context).toEqual(actions[0].request_context)
      expect(JSON.stringify(actions[0].request_context.rules)).not.toContain("Execution remains blocked")
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it("rebuilds a closed Run with the history in earlier user turns and the system-instructions rule intact", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-seed-run-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "alpha\n")
      const sessionKey = "ses_seed_rebuild"
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => {
        if (!message.run_request) return
        if (runs.indexOf(run) === 0) run.send({ exec_server_message: { id: 1, read_args: { path: file } } })
        else endTurn(run, "Done.")
      }
      const initial: Prompt = [
        { role: "system", content: "Host system prompt: build with bazel." },
        { role: "user", content: [{ type: "text", text: "Read probe.txt." }] },
      ]
      const first = await collect(model, initial, sessionKey)
      const call = first.find((part) => part.type === "tool-call") as { toolCallId: string; input: string }
      // The held Run is gone when the result arrives (hard cap, process restart).
      sessionManager.dispose()
      const second = await collect(model, [
        ...initial,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read", output: { type: "text", value: "alpha" } }] },
      ] as Prompt, sessionKey)
      expect(textOf(second)).toBe("Done.")
      expect(runs).toHaveLength(2)
      const request = runs[1]!.received.find((message) => message.run_request)!.run_request
      const state = decodeMessage<Record<string, any>>("ConversationStateStructure", request.conversation_state)
      expect(state.root_prompt_messages_json ?? []).toEqual([])
      const action = request.action.user_message_action
      expect(action.user_message.text).toStartWith("Continue the interrupted turn")
      const text = seedText(action)
      expect(text).toStartWith("[Earlier conversation, part 1 of 1]\n<conversation_history>\n<user>\nRead probe.txt.\n\nOpenCode host observation ")
      expect(text).toContain("alpha\n</user>\n</conversation_history>\n\nContinue the interrupted turn")
      const rules = request.action.user_message_action.request_context.rules as Array<{ content: string }>
      expect(rules).toHaveLength(1)
      expect(rules[0]!.content).toStartWith("Host system prompt: build with bazel.")
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }, 30_000)
})

describe("history images through a full provider Run", () => {
  const IMAGE_A = "AQID"
  const IMAGE_B = "BAUG"
  const checkpoint = (n: number) => Uint8Array.from([0x98, 0x06, n])
  const model = (root: string) => createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root })
    .languageModel("claude-sonnet-5-5")
  const user = (text: string, image?: string): Prompt[number] => ({
    role: "user",
    content: [{ type: "text", text }, ...(image ? [{ type: "file" as const, mediaType: "image/png", data: image }] : [])],
  })
  const assistant = (text: string): Prompt[number] => ({ role: "assistant", content: [{ type: "text", text }] })
  const request = (index: number) => runs[index]!.received.find((message) => message.run_request)!.run_request
  const sentImages = (index: number) =>
    ((request(index).action.user_message_action.user_message.selected_context?.selected_images ?? []) as Array<{ data: Uint8Array }>)
      .map((image) => Buffer.from(image.data).toString("base64"))
  const sentCheckpoint = (index: number) => {
    const state = request(index).conversation_state as Uint8Array | undefined
    return state?.length ? Uint8Array.from(state) : undefined
  }

  function endTurnOn(run: FakeRun, bytes: Uint8Array | undefined): void {
    run.send({ interaction_update: { text_delta: { text: "Done." } } })
    if (bytes) run.send({ conversation_checkpoint_update: bytes })
    run.send({ interaction_update: { turn_ended: { input_tokens: 10, output_tokens: 2 } } })
  }

  // Each registration adds listeners to the shared client.
  beforeAll(() => cacheHttp2SessionForTests(ORIGIN, client))

  async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-history-images-"))
    try { await run(root) } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }

  it.each([false, true])("sends images through a catalog alias and keeps the next turn warm (fast=%s)", async (fast) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-alias-images-"))
    try {
      const parameters = [
        { id: "context", value: "500k" },
        { id: "reasoning_effort", value: "low" },
        { id: "fast", value: String(fast) },
      ]
      await writeCache(root, { schemaVersion: MODEL_CACHE_SCHEMA_VERSION, fetchedAt: Date.now(), models: [{
        id: "aliased-model",
        variants: [{ key: "aliased-model", displayName: "500k low", parameterValues: parameters,
          isDefaultNonMax: false, isDefaultMax: true, isMaxMode: true }],
      }] })
      // Classic passes a synthetic catalog id plus its wire-id option; 2.x
      // passes Model.Info.modelID directly. Exercise both call shapes.
      const aliased = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root })
        .languageModel(fast ? "aliased-model-500k-fast" : "aliased-model")
      const options = { cursor: { [CURSOR_VARIANT_PARAMETERS_KEY]: parameters,
        ...(fast ? { [CURSOR_WIRE_MODEL_ID_KEY]: "aliased-model" } : {}) } }
      const sessionKey = `ses_alias_images_${fast}`
      onRun = (run, message) => { if (message.run_request) endTurnOn(run, checkpoint(runs.indexOf(run) + 1)) }
      const initial: Prompt = [user("Describe the attached image.", IMAGE_A)]
      expect(textOf(await collect(aliased, initial, sessionKey, undefined, options))).toBe("Done.")
      await collect(aliased, [...initial, assistant("Done."), user("What shape was it?")], sessionKey, undefined, options)
      expect(sentImages(0)).toEqual([IMAGE_A])
      expect(request(0).requested_model.model_id).toBe("aliased-model")
      expect(request(0).requested_model.max_mode).toBe(true)
      expect(request(1).conversation_id).toBe(request(0).conversation_id)
      expect(sentCheckpoint(1)).toEqual(checkpoint(1))
      expect(sentImages(1)).toEqual([])
      expect(request(1).action.user_message_action.request_context)
        .toEqual(request(0).action.user_message_action.request_context)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      setHostCacheDirOverride(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("opens a text turn with a note when an earlier image cannot be attached", () => withRoot(async (root) => {
    onRun = (run, message) => { if (message.run_request) endTurnOn(run, checkpoint(runs.indexOf(run) + 1)) }
    const prompt = [
      user("Read the screenshot."),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_shot", toolName: "read", input: { filePath: "shot.png" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call_shot", toolName: "read", output: { type: "content", value: [
        { type: "text", text: "Image read successfully" },
        { type: "file-data", mediaType: "image/png", data: "!!!" },
      ] } }] },
      assistant("Done."),
      user("What next?"),
    ] as Prompt
    expect(textOf(await collect(model(root), prompt, "ses_images_omitted"))).toBe("Done.")
    expect(sentImages(0)).toEqual([])
    expect(request(0).action.user_message_action.user_message.text as string).toContain(
      "[1 earlier image(s) could not be attached: unreadable, or past the 20 MiB image budget. Their pixels are unavailable.]",
    )
  }), 30_000)

  it("attaches an explicit image once, and not again after a restart", () => withRoot(async (root) => {
    const sessionKey = "ses_images_restart"
    onRun = (run, message) => { if (message.run_request) endTurnOn(run, checkpoint(runs.indexOf(run) + 1)) }
    const turn1: Prompt = [user("Here is the screenshot.", IMAGE_A)]
    await collect(model(root), turn1, sessionKey)
    const turn2: Prompt = [...turn1, assistant("Done."), user("Second question.")]
    await collect(model(root), turn2, sessionKey)
    restartProcess()
    await collect(model(root), [...turn2, assistant("Done."), user("Third question.")], sessionKey)

    expect(sentImages(0)).toEqual([IMAGE_A])
    expect(sentImages(1)).toEqual([])
    expect(sentCheckpoint(2)).toEqual(checkpoint(2))
    expect(sentImages(2)).toEqual([])
  }), 30_000)

  it("sends again an image whose turn ended without a checkpoint of its own, after a restart too", () => withRoot(async (root) => {
    const sessionKey = "ses_images_no_checkpoint"
    onRun = (run, message) => {
      if (message.run_request) endTurnOn(run, runs.indexOf(run) === 1 ? undefined : checkpoint(runs.indexOf(run) + 1))
    }
    const turn1: Prompt = [user("First screenshot.", IMAGE_A)]
    await collect(model(root), turn1, sessionKey)
    const turn2: Prompt = [...turn1, assistant("Done."), user("Second screenshot.", IMAGE_B)]
    await collect(model(root), turn2, sessionKey)
    restartProcess()
    await collect(model(root), [...turn2, assistant("Done."), user("Which one is newer?")], sessionKey)

    expect(sentImages(1)).toEqual([IMAGE_B])
    expect(sentCheckpoint(2)).toEqual(checkpoint(1))
    expect(sentImages(2)).toEqual([IMAGE_B])
  }), 30_000)

  it("sends again the image of a stopped turn whose cancellation Cursor confirmed on a checkpoint", () => withRoot(async (root) => {
    const sessionKey = "ses_images_stopped_confirmed"
    const file = path.join(root, "probe.txt")
    fs.writeFileSync(file, "alpha\n")
    onRun = (run, message) => {
      const index = runs.indexOf(run)
      if (message.run_request && index === 1) {
        run.send({ conversation_checkpoint_update: checkpoint(20) })
        run.send({ exec_server_message: { id: 1, read_args: { path: file } } })
      } else if (message.exec_client_message?.read_result) {
        run.send({ interaction_update: { text_delta: { text: "Unseen follow-up." } } })
      } else if (message.conversation_action?.cancel_action) {
        run.send({ conversation_checkpoint_update: checkpoint(21) })
        run.end("canceled")
      } else if (message.run_request) {
        endTurnOn(run, checkpoint(index + 1))
      }
    }
    const turn1: Prompt = [user("First screenshot.", IMAGE_A)]
    await collect(model(root), turn1, sessionKey)
    const turn2: Prompt = [...turn1, assistant("Done."), user("Second screenshot.", IMAGE_B)]
    const call = (await collect(model(root), turn2, sessionKey)).find((part) => part.type === "tool-call")
    if (call?.type !== "tool-call") throw new Error("Expected read")
    await collect(model(root), [
      ...turn2,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read",
        output: { type: "error-text", value: "Tool execution aborted" } }] },
      user("Try again."),
    ] as Prompt, sessionKey)

    expect(runs[1]!.received.filter((message) => message.conversation_action?.cancel_action)).toHaveLength(1)
    expect(sentImages(1)).toEqual([IMAGE_B])
    expect(sentCheckpoint(2)).toEqual(checkpoint(21))
    expect(sentImages(2)).toEqual([IMAGE_B])
  }), 30_000)

  it.each([
    ["an OpenCode 2 Stop, when Cursor does not answer the cancel", 2, undefined, checkpoint(20), [IMAGE_B]],
    ["an OpenCode 2 Stop, when Cursor confirms the cancel on a checkpoint", 2, "canceled", checkpoint(21), [IMAGE_B]],
    ["an OpenCode 2 Stop, when Cursor ends the turn on a checkpoint", 2, "turn_ended", checkpoint(22), []],
    ["an OpenCode 1.x Stop", 1, undefined, checkpoint(20), [IMAGE_B]],
  ] as const)("after %s while text streams, resumes the latest checkpoint and resends what it does not hold", (_, host, reply, resumed, resent) => withRoot(async (root) => {
    const sessionKey = `ses_images_stopped_${host}_${reply ?? "none"}`
    onRun = (run, message) => {
      const index = runs.indexOf(run)
      if (message.run_request && index === 1) {
        run.send({ interaction_update: { text_delta: { text: "Looking" } } })
        run.send({ conversation_checkpoint_update: checkpoint(20) })
      } else if (message.conversation_action?.cancel_action && reply === "canceled") {
        run.send({ conversation_checkpoint_update: checkpoint(21) })
        run.end("canceled")
      } else if (message.conversation_action?.cancel_action && reply === "turn_ended") {
        endTurnOn(run, checkpoint(22))
      } else if (message.run_request) {
        endTurnOn(run, checkpoint(index + 1))
      }
    }
    const turn1: Prompt = [user("First screenshot.", IMAGE_A)]
    await collect(model(root), turn1, sessionKey)
    const turn2: Prompt = [...turn1, assistant("Done."), user("Second screenshot.", IMAGE_B)]
    const stop = new AbortController()
    const { stream } = await openStream(model(root), turn2, sessionKey, stop.signal)
    const reader = hostReader(stream)
    const drained = (async () => { try { while (!(await reader.read()).done); } catch { /* cancelled */ } })()
    const conversationId = sessionIdToUuid(sessionKey)
    await waitUntil(() => getCheckpoint(conversationId)?.[2] === 20)
    if (host === 1) {
      // What the AI SDK does when OpenCode 1.x stops a turn.
      stop.abort()
      await reader.cancel()
    } else {
      await reader.cancel()
      await notifyHostInterrupt(sessionKey, "user", Date.now())
    }
    await drained
    await waitUntil(() => !sessionManager.findOpenByOpenCodeSessionId(sessionKey))
    await collect(model(root), [...turn2, assistant("Looking"), user("Try again.")], sessionKey)

    expect(runs[1]!.received.filter((message) => message.conversation_action?.cancel_action)).toHaveLength(1)
    expect(sentImages(1)).toEqual([IMAGE_B])
    expect(sentCheckpoint(2)).toEqual(resumed)
    expect(sentImages(2)).toEqual([...resent])
  }), 30_000)

  it.each([
    ["sends it again when the turn's last checkpoint arrived before it, queued while the tool ran", 100, undefined, checkpoint(40), [IMAGE_B]],
    ["sends it again when the turn's last checkpoint arrived before it, unread when the result was written", 0, undefined, checkpoint(40), [IMAGE_B]],
    ["counts it as held when the turn ends on a checkpoint sent after it", 100, checkpoint(41), checkpoint(41), []],
  ] as const)("after a restart, a tool-result image: %s", (_, toolMs, afterResult, resumed, resent) => withRoot(async (root) => {
    const sessionKey = `ses_images_tool_result_${toolMs}_${afterResult?.[2] ?? "none"}`
    const file = path.join(root, "shot.png")
    fs.writeFileSync(file, Buffer.from(IMAGE_B, "base64"))
    onRun = (run, message) => {
      const index = runs.indexOf(run)
      if (message.run_request && index === 1) {
        run.send({ exec_server_message: { id: 1, read_args: { path: file, tool_call_id: "read-image" } } })
        run.send({ conversation_checkpoint_update: checkpoint(40) })
      } else if (message.exec_client_message?.read_result) {
        run.send({ interaction_update: { tool_call_completed: { call_id: "read-image" } } })
        endTurnOn(run, afterResult)
      } else if (message.run_request) {
        endTurnOn(run, checkpoint(index + 1))
      }
    }
    const turn1: Prompt = [user("First screenshot.", IMAGE_A)]
    await collect(model(root), turn1, sessionKey)
    const turn2: Prompt = [...turn1, assistant("Done."), user("Read shot.png.")]
    const call = (await collect(model(root), turn2, sessionKey)).find((part) => part.type === "tool-call")
    if (call?.type !== "tool-call") throw new Error("Expected read")
    await Bun.sleep(toolMs)
    const turn3: Prompt = [
      ...turn2,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read",
        output: { type: "content", value: [{ type: "text", text: "Image read successfully" },
          { type: "image-data", mediaType: "image/png", data: IMAGE_B }] } }] },
    ] as Prompt
    await collect(model(root), turn3, sessionKey)
    restartProcess()
    await collect(model(root), [...turn3, assistant("Done."), user("What was in it?")], sessionKey)

    const result = runs[1]!.received.find((message) => message.exec_client_message?.read_result)!
    expect(Buffer.from(result.exec_client_message.read_result.success.data).toString("base64")).toBe(IMAGE_B)
    expect(sentCheckpoint(2)).toEqual(resumed)
    expect(sentImages(2)).toEqual([...resent])
  }), 30_000)

  it("skips the image of a turn whose Run failed after a checkpoint and was resumed to its end", () => withRoot(async (root) => {
    const sessionKey = "ses_images_failed"
    onRun = (run, message) => {
      const index = runs.indexOf(run)
      if (message.run_request && index === 1) {
        run.send({ conversation_checkpoint_update: checkpoint(30) })
        run.end()
      } else if (message.run_request) {
        endTurnOn(run, checkpoint(index + 1))
      }
    }
    const turn1: Prompt = [user("First screenshot.", IMAGE_A)]
    await collect(model(root), turn1, sessionKey)
    const turn2: Prompt = [...turn1, assistant("Done."), user("Second screenshot.", IMAGE_B)]
    await collect(model(root), turn2, sessionKey)
    await collect(model(root), [...turn2, assistant("Done."), user("Which one is newer?")], sessionKey)

    expect(sentImages(1)).toEqual([IMAGE_B])
    // Run recovery resumes the turn on the checkpoint the failed Run received.
    // That checkpoint arrived after IMAGE_B, and the resumed Run ended the turn
    // on a checkpoint extending it, so the next turn does not send it again.
    expect(sentCheckpoint(2)).toEqual(checkpoint(30))
    expect(sentCheckpoint(3)).toEqual(checkpoint(3))
    expect(sentImages(3)).toEqual([])
  }), 30_000)

  it("sends every image again after a compaction", () => withRoot(async (root) => {
    const sessionKey = "ses_images_compaction"
    onRun = (run, message) => {
      if (!message.run_request) return
      if (message.run_request.action.summarize_action) {
        // Cursor's answer to summarize_action (live 2026-11-28): summary, checkpoint, empty turn_ended.
        run.send({ interaction_update: { summary_started: {} } })
        run.send({ interaction_update: { summary: { summary: "Summary: a screenshot." } } })
        run.send({ interaction_update: { summary_completed: {} } })
        run.send({ conversation_checkpoint_update: checkpoint(40) })
        run.send({ interaction_update: { turn_ended: {} } })
        return
      }
      endTurnOn(run, checkpoint(runs.indexOf(run) + 1))
    }
    const turn1: Prompt = [user("Here is the screenshot.", IMAGE_A)]
    await collect(model(root), turn1, sessionKey)
    const { stream } = await model(root).doStream({
      prompt: [...turn1, assistant("Done."), user("Summarize the conversation.")],
      tools: [],
      providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true } },
      headers: { "x-opencode-session-id": sessionKey },
    } as LanguageModelV3CallOptions)
    for (const reader = hostReader(stream); !(await reader.read()).done;);
    // OpenCode 1.x after a compaction: the kept tail, its compaction request, the
    // summary as the latest assistant message, then the next user message.
    await collect(model(root), [
      ...turn1, assistant("Done."), user("Summarize the conversation."), assistant("Summary: a screenshot."), user("Next question."),
    ], sessionKey)

    // The compaction summarized the live conversation in place, on its checkpoint.
    expect(request(1).action.summarize_action).toEqual({})
    expect(request(1).conversation_id).toBe(request(0).conversation_id)
    expect(sentCheckpoint(1)).toEqual(checkpoint(1))
    // The next turn continues on the summary's checkpoint and sends the image again:
    // a summarized image is no longer in Cursor's context.
    expect(request(2).conversation_id).toBe(request(0).conversation_id)
    expect(sentCheckpoint(2)).toEqual(checkpoint(40))
    expect(sentImages(2)).toEqual([IMAGE_A])
  }), 30_000)

  /** Complete synthetic categories, so only the conversation's token density changes. */
  const measured = (usedTokens: number, conversationChars: number) => encodeMessage("ConversationStateStructure", {
    token_details: {
      used_tokens: usedTokens,
      max_tokens: 1_000_000,
      breakdown: {
        total_used_tokens: usedTokens,
        max_tokens: 1_000_000,
        categories: [
          { id: "system_prompt", label: "System prompt", estimated_tokens: 20_000, character_count: 80_000 },
          { id: "conversation", label: "Conversation", estimated_tokens: usedTokens - 20_000, character_count: conversationChars },
        ],
      },
    },
  })
  const contextOf = (parts: LanguageModelV3StreamPart[]) => {
    const finish = parts.find((part) => part.type === "finish")
    if (finish?.type !== "finish") throw new Error("Expected finish")
    return finish.providerMetadata?.cursor?.context as Record<string, unknown>
  }
  /** The media reading is a new baseline; a later unexplained jump in the same Run still waits. */
  function admitMediaThenJump(run: FakeRun): void {
    run.send({ conversation_checkpoint_update: measured(240_000, 404_000) })
    run.send({ interaction_update: { step_started: {} } })
    run.send({ conversation_checkpoint_update: measured(480_000, 410_000) })
    run.send({ interaction_update: { text_delta: { text: "Done." } } })
    run.send({ interaction_update: { turn_ended: { input_tokens: 10, output_tokens: 2 } } })
  }
  const heldAfterMedia = { source: "checkpoint-held-spike", stale: true, usedTokens: 240_000, rawUsedTokens: 480_000 }

  it("admits one reading after a prompt image as the occupancy baseline, then holds a later jump", () => withRoot(async (root) => {
    const sessionKey = "ses_images_occupancy_prompt"
    onRun = (run, message) => {
      if (!message.run_request) return
      if (runs.indexOf(run) === 0) {
        run.send({ conversation_checkpoint_update: measured(120_000, 400_000) })
        endTurnOn(run, undefined)
      } else admitMediaThenJump(run)
    }
    const turn1: Prompt = [user("First question.")]
    await collect(model(root), turn1, sessionKey)
    const second = await collect(model(root), [...turn1, assistant("Done."), user("Here is the screenshot.", IMAGE_A)], sessionKey)

    expect(sentImages(1)).toEqual([IMAGE_A])
    expect(contextOf(second)).toMatchObject(heldAfterMedia)
  }), 30_000)

  it("admits a prompt image's checkpoint received before the opening upload drains", () => withRoot(async (root) => {
    const sessionKey = "ses_images_occupancy_upload"
    onRun = (run, message) => {
      if (!message.run_request) return
      if (runs.indexOf(run) === 0) {
        run.send({ conversation_checkpoint_update: measured(120_000, 400_000) })
        endTurnOn(run, undefined)
      } else admitMediaThenJump(run)
    }
    const turn1: Prompt = [user("First question.")]
    await collect(model(root), turn1, sessionKey)
    // Force opening backpressure without delaying the inbound response. The
    // server's measured checkpoints arrive before the upload promise settles.
    const request = client.request
    let checkpointBeforeDrain = false
    client.request = function (...args: Parameters<typeof request>) {
      const stream = Reflect.apply(request, client, args)
      const write = stream.write
      stream.write = (...writeArgs: unknown[]) => {
        stream.write = write
        Reflect.apply(write, stream, writeArgs)
        stream.once("data", () => setImmediate(() => {
          checkpointBeforeDrain = true
          stream.emit("drain")
        }))
        return false
      }
      return stream
    }
    try {
      const turn2: Prompt = [...turn1, assistant("Done."), user("Here is the screenshot.", IMAGE_A)]
      const second = await collect(model(root), turn2, sessionKey)
      expect(checkpointBeforeDrain).toBe(true)
      expect(sentImages(1)).toEqual([IMAGE_A])
      expect(contextOf(second)).toMatchObject(heldAfterMedia)
      client.request = request
      await collect(model(root), [...turn2, assistant("Done."), user("Next question.")], sessionKey)
      expect(sentCheckpoint(2)).toEqual(Uint8Array.from(measured(480_000, 410_000)))
      expect(sentImages(2)).toEqual([])
    } finally {
      client.request = request
    }
  }), 30_000)

  it("admits a tool-result image's reading only from a checkpoint after the result, then holds a later jump", () => withRoot(async (root) => {
    const sessionKey = "ses_images_occupancy_tool"
    const file = path.join(root, "shot.png")
    fs.writeFileSync(file, Buffer.from(IMAGE_B, "base64"))
    onRun = (run, message) => {
      const index = runs.indexOf(run)
      if (message.run_request && index === 0) {
        run.send({ conversation_checkpoint_update: measured(120_000, 400_000) })
        endTurnOn(run, undefined)
      } else if (message.run_request) {
        run.send({ exec_server_message: { id: 1, read_args: { path: file, tool_call_id: "read-image" } } })
        // Queued while the tool runs; it cannot hold the image.
        run.send({ conversation_checkpoint_update: measured(121_000, 401_000) })
      } else if (message.exec_client_message?.read_result) {
        run.send({ interaction_update: { tool_call_completed: { call_id: "read-image" } } })
        admitMediaThenJump(run)
      }
    }
    const turn1: Prompt = [user("First question.")]
    await collect(model(root), turn1, sessionKey)
    const turn2: Prompt = [...turn1, assistant("Done."), user("Read shot.png.")]
    const call = (await collect(model(root), turn2, sessionKey)).find((part) => part.type === "tool-call")
    if (call?.type !== "tool-call") throw new Error("Expected read")
    await Bun.sleep(100)
    const third = await collect(model(root), [
      ...turn2,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read",
        output: { type: "content", value: [{ type: "text", text: "Image read successfully" },
          { type: "image-data", mediaType: "image/png", data: IMAGE_B }] } }] },
    ] as Prompt, sessionKey)

    const result = runs[1]!.received.find((message) => message.exec_client_message?.read_result)!
    expect(Buffer.from(result.exec_client_message.read_result.success.data).toString("base64")).toBe(IMAGE_B)
    expect(contextOf(third)).toMatchObject(heldAfterMedia)
  }), 30_000)
})

describe("host notes through a full provider Run", () => {
  const refusedRead = (toolCallId: string) => ({ type: "tool-result", toolCallId, toolName: "read",
    output: { type: "text", value: "The user declined this tool call" },
    providerOptions: { cursor: { opencodeToolResult: { callID: toolCallId, status: "error",
      failure: { type: "permission.rejected", text: "The user declined this tool call", refusal: "rejected" },
    } } },
  })
  // Hosts that do not identify a refusal: an OpenCode 1.x rejection or
  // interruption, and an OpenCode 2 decline after a host restart.
  const unattributedResults: Record<string, (toolCallId: string) => Record<string, unknown>> = {
    "classic error": (toolCallId) => ({ type: "tool-result", toolCallId, toolName: "read",
      output: { type: "error-text", value: "The user rejected permission to use this specific tool call." } }),
    "native abort": (toolCallId) => ({ type: "tool-result", toolCallId, toolName: "read",
      output: { type: "text", value: "The user declined this tool call" },
      providerOptions: { cursor: { opencodeToolResult: { callID: toolCallId, status: "error",
        failure: { type: "aborted", text: "The user declined this tool call" } } } } }),
  }

  async function abandonReadThenAsk(sessionKey: string, acknowledgement: string,
    toolResult: ((toolCallId: string) => Record<string, unknown>) | undefined) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-abandoned-read-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "protected\n")
      const checkpoint = Uint8Array.from([0x0a, 0x00])
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => {
        if (message.run_request && runs.indexOf(run) === 0) {
          run.send({ conversation_checkpoint_update: checkpoint })
          run.send({ exec_server_message: { id: 1, read_args: { path: file } } })
        } else if (message.exec_client_message?.read_result) {
          run.send({ interaction_update: { text_delta: { text: "Unseen follow-up." } } })
        } else if (message.conversation_action?.cancel_action) {
          if (acknowledgement !== "no-checkpoint") run.send({ conversation_checkpoint_update: checkpoint })
          run.end(acknowledgement === "unexpected-error" ? "internal" : "canceled")
        } else if (message.run_request) endTurn(run, "New user message received.")
      }
      const initial: Prompt = [{ role: "user", content: [{ type: "text", text: "Read probe.txt." }] }]
      const first = await collect(model, initial, sessionKey)
      const call = first.find((part) => part.type === "tool-call")!
      if (call.type !== "tool-call") throw new Error("Expected read")
      const second = await collect(model, [
        ...initial,
        ...(toolResult ? [
          { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
          { role: "tool", content: [toolResult(call.toolCallId)] },
        ] : []),
        { role: "user", content: [{ type: "text", text: "Answer this new message without reading again." }] },
      ] as Prompt, sessionKey)
      expect(textOf(second)).toBe("New user message received.")
      expect(runs).toHaveLength(2)
      const before = runs[0]!.received[0]!.run_request
      const after = runs[1]!.received[0]!.run_request
      expect(runs[0]!.received.filter((message) => message.exec_client_message?.read_result)).toHaveLength(1)
      const cancels = runs[0]!.received.filter((message) => message.conversation_action?.cancel_action)
      expect(cancels).toHaveLength(1)
      expect(cancels[0]!.conversation_action.cancel_action.reason).toBe("host_new_user_turn")
      if (acknowledgement === "checkpoint") {
        expect(after.conversation_id).toBe(before.conversation_id)
        expect(after.conversation_state).toEqual(checkpoint)
        expect(after.action.user_message_action.user_message.text).not.toContain("<conversation_history>")
      } else expect(after.conversation_id).not.toBe(before.conversation_id)
      expect(after.action.user_message_action.user_message.text).toContain("Answer this new message without reading again.")
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }

  for (const [name, result] of Object.entries(unattributedResults)) {
    it(`keeps the checkpoint after a ${name} result is followed by a new user turn`, async () => {
      await abandonReadThenAsk(`ses_unattributed_${name.replace(" ", "_")}`, "checkpoint", result)
    }, 30_000)
  }

  it("keeps the checkpoint after a call the host never answered is followed by a new user turn", async () => {
    await abandonReadThenAsk("ses_abandoned_read", "checkpoint", undefined)
  }, 30_000)

  for (const acknowledgement of ["checkpoint", "no-checkpoint", "unexpected-error"]) {
    it(`settles a rejected read before the next user turn (${acknowledgement})`, async () => {
      await abandonReadThenAsk("ses_rejected_read", acknowledgement, refusedRead)
    }, 30_000)
  }

  it("delivers an idle completion through the classic SDK and forgets the watch on session deletion", () => withTempHostCache(async root => {
    const sessionKey = "ses_classic_idle"
    const posted: unknown[] = []
    const hooks = await CursorPlugin({
      client: { session: { promptAsync: async (args: unknown) => { posted.push(args) } } },
    } as never)
    try {
      finishClassicShell(root, sessionKey, 7, "finished offline")
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(posted).toEqual([{
        path: { id: sessionKey },
        body: { parts: [{ type: "text", synthetic: true, text: expect.stringContaining("finished offline") }] },
        throwOnError: true,
      }])
      await hooks.event?.({ event: { type: "session.deleted", properties: { info: { id: sessionKey } } } } as never)
      expect(encodeShellCompletions(sessionKey)).toBeUndefined()
    } finally {
      await hooks.dispose?.()
    }
  }))

  it("holds the notice of a shell the session killed for the next message", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-shell-killed-"))
    const sessionKey = "ses_classic_killed"
    cacheHttp2SessionForTests(ORIGIN, client)
    const posted: string[] = []
    const dispose = setShellCompletionIdleDeliver(async (_key, notes) => { posted.push(...notes) })
    try {
      beginShellKillCall("cursor_kill_classic", sessionKey, "kill 4242")
      finishClassicShell(root, sessionKey, 10, "server stopped", 143)
      endShellKillCall("cursor_kill_classic")
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(posted).toEqual([])
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => { if (message.run_request) endTurn(run, "Done.") }
      await collect(model, [{ role: "user", content: [{ type: "text", text: "Next." }] }], sessionKey)
      expect(runs[0]!.received[0]!.run_request.action.user_message_action.user_message.text).toContain("server stopped")
    } finally {
      dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([false, true])("carries an idle notice into the next Run if host delivery is unavailable (host rejected=%s)", async rejects => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-shell-idle-fallback-"))
    const sessionKey = "ses_classic_idle_fallback"
    cacheHttp2SessionForTests(ORIGIN, client)
    const dispose = rejects ? setShellCompletionIdleDeliver(async () => { throw new Error("Host is unavailable") }) : undefined
    try {
      finishClassicShell(root, sessionKey, 8, "one completion marker")
      await new Promise<void>(resolve => setImmediate(resolve))
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => { if (message.run_request) endTurn(run, "Done.") }
      const ask: Prompt = [{ role: "user", content: [{ type: "text", text: "What finished?" }] }]
      await collect(model, ask, sessionKey)
      const text = runs[0]!.received.find(message => message.run_request)!.run_request.action.user_message_action.user_message.text
      expect(text).toContain('id="8" state="completed"')
      expect(text).toContain("one completion marker")
    } finally {
      dispose?.()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([true, false])("drops queued and unacknowledged shell notices on Stop and keeps unrelated host instructions (any waiting=%s)", async otherNotes => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-shell-stop-"))
    const sessionKey = "ses_classic_stop"
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      const injected = Promise.withResolvers<string>()
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "probe")
      onRun = (run, message) => {
        if (message.run_request && runs.indexOf(run) === 0) {
          run.send({ conversation_checkpoint_update: Uint8Array.from([0x0a, 0x00]) })
          run.send({ exec_server_message: { id: 1, read_args: { path: file } } })
        } else if (message.conversation_action?.inject_context_action) {
          injected.resolve(message.conversation_action.inject_context_action.user_context.user_message.text)
        } else if (message.conversation_action?.cancel_action) {
          run.send({ conversation_checkpoint_update: Uint8Array.from([0x0a, 0x00]) })
          run.end("canceled")
        } else if (message.run_request) endTurn(run, "Done.")
      }
      const first: Prompt = [{ role: "user", content: [{ type: "text", text: "Read a file." }] }]
      expect((await collect(model, first, sessionKey)).some(part => part.type === "tool-call")).toBe(true)
      const held = sessionManager.findOpenByOpenCodeSessionId(sessionKey)
      if (!held) throw new Error("Missing held Run")
      const deadline = setTimeout(() => injected.reject(new Error("No shell notice reached the held Run")), 2_000)
      try {
        finishClassicShell(root, sessionKey, 9, "unacknowledged notice")
        expect(await injected.promise).toContain("unacknowledged notice")
      } finally { clearTimeout(deadline) }
      restorePersistedHostNotes(sessionKey, encodePersistedHostNotes([
        '<background-result kind="shell" id="10" state="completed" command="true">\nqueued notice\n</background-result>',
        ...(otherNotes ? ["Keep the build instructions."] : []),
      ]))
      await cancelRunForHostInterrupt(held, "user")
      await collect(model, [...first, { role: "user", content: [{ type: "text", text: "New request." }] }], sessionKey)
      expect(runs).toHaveLength(2)
      const next = runs.at(-1)!.received.find(message => message.run_request)!.run_request.action.user_message_action.user_message.text
      expect(next).toContain("New request.")
      expect(next.includes("Keep the build instructions.")).toBe(otherNotes)
      expect(next).not.toContain("queued notice")
      expect(next).not.toContain("unacknowledged notice")
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(["an upload abort without a host Stop", "a failed write and a failed rebuild", "a failed write and a successful rebuild"])("sends a step's background notice on the next message after %s", async (failure) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-undelivered-step-notice-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    const realDeliver = sessionManager.deliverClaim.bind(sessionManager)
    const deliver = spyOn(sessionManager, "deliverClaim")
    try {
      const sessionKey = "ses_undelivered_step_notice"
      let failToken = false
      const model = createCursor({
        name: "cursor", agentBaseURL: ORIGIN, cacheDir: root,
        getAccessToken: async () => { if (failToken) throw new Error("token refresh failed"); return "example-token" },
      }).languageModel("composer-2.5")
      const tools: LanguageModelV3CallOptions["tools"] = [{
        type: "function", name: "shell", description: "Run a native shell command",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      }]
      // Each Run gets its own checkpoint, as on Cursor, so a delivered note counts as checkpointed.
      let checkpoints = 0
      const endRun = (run: FakeRun, text: string) => {
        run.send({ interaction_update: { text_delta: { text } } })
        run.send({ conversation_checkpoint_update: Uint8Array.from([0x98, 0x06, ++checkpoints]) })
        run.send({ interaction_update: { turn_ended: { input_tokens: 10, output_tokens: 2 } } })
      }
      onRun = (run, message) => {
        if (message.exec_client_message) {
          run.send({ interaction_update: { tool_call_completed: { call_id: "call-make" } } })
          endRun(run, "Built.")
          return
        }
        if (!message.run_request) return
        if (runs.length !== 2) { endRun(run, "Ready."); return }
        const struct = readAllFields(encodeJsonAsValue({ command: "make" })).find((field) => field.fn === 5)!.bytes!
        run.send({ exec_server_message: { id: 1, mcp_args: { name: "opencode-shell", tool_call_id: "call-make", args: readAllFields(struct).map((field) => field.bytes!) } } })
      }
      const text = (value: string): Prompt[number] => ({ role: "user", content: [{ type: "text", text: value }] })
      await collect(model, [text("Hello.")], sessionKey, tools)
      const prompt: Prompt = [text("Hello."), { role: "assistant", content: [{ type: "text", text: "Ready." }] }, text("Build it.")]
      const call = (await collect(model, prompt, sessionKey, tools)).find((part) => part.type === "tool-call")
      if (call?.type !== "tool-call") throw new Error("Expected a shell call")
      trackNativeShellNotice({ sessionKey, shellId: 9, command: "serve", hostShellId: "sh_bg9" })
      const notice = '<background-result kind="shell" id="sh_bg9" state="completed" command="serve">\nBG-OUTPUT-9999\n</background-result>'
      const step: Prompt = [
        ...prompt,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "shell", input: JSON.parse(call.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "shell", output: { type: "text", value: "built" } }] },
        text(notice),
      ]
      const controller = new AbortController()
      if (failure === "an upload abort without a host Stop") {
        deliver.mockImplementationOnce(async (claim, frames, before, options) => {
          controller.abort()
          return realDeliver(claim, frames, before, options)
        })
      } else {
        deliver.mockImplementationOnce(async (claim, frames, before, options) => {
          const write = spyOn(claim.session.stream, "write").mockImplementationOnce(() => {
            failToken = failure === "a failed write and a failed rebuild"
            throw new Error("Result upload failed")
          })
          try {
            return await realDeliver(claim, frames, before, options)
          } finally {
            write.mockRestore()
          }
        })
      }
      const stepFailure = await (async () => {
        const { stream } = await openStream(model, step, sessionKey, controller.signal, tools)
        const reader = hostReader(stream)
        while (!(await reader.read()).done) { /* drain */ }
      })().then(() => undefined, (error: unknown) => error)
      if (failure === "a failed write and a successful rebuild") {
        expect(stepFailure).toBeUndefined()
        expect(runs).toHaveLength(3)
        expect(seedText(runs[2]!.received[0]!.run_request.action.user_message_action)).toContain("BG-OUTPUT-9999")
        await collect(model, [...step, { role: "assistant", content: [{ type: "text", text: "Ready." }] }, text(notice), text("next")], sessionKey, tools)
        expect(runs[3]!.received[0]!.run_request.action.user_message_action.user_message.text).not.toContain("BG-OUTPUT-9999")
        return
      }
      expect(stepFailure).toBeInstanceOf(Error)
      failToken = false

      const next: Prompt = [...step, text("continue")]
      await collect(model, next, sessionKey, tools)
      await collect(model, [...next, { role: "assistant", content: [{ type: "text", text: "Ready." }] }, text("next")], sessionKey, tools)
      const sent = runs.map((run) => JSON.stringify(run.received)).join("\n")
      expect(sent.split("BG-OUTPUT-9999")).toHaveLength(2)
      expect(listShellCompletionsForTests(sessionKey)).toMatchObject([{ hostShellId: "sh_bg9", phase: "reported" }])
    } finally {
      deliver.mockRestore()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("continues four pending background launches with completion notices without launching them again", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-background-notes-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const sessionKey = "ses_background_notifications"
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      const tools: LanguageModelV3CallOptions["tools"] = [{
        type: "function", name: "shell", description: "Run a native shell command",
        inputSchema: { type: "object", properties: {
          command: { type: "string" }, background: { type: "boolean" },
        }, required: ["command"] },
      }]
      let results = 0
      onRun = (run, message) => {
        if (message.run_request) {
          // Reopening the pre-result Run re-requests all four side effects.
          run.send({ interaction_update: { tool_requests_listed: { call_count: 4 } } })
          for (let id = 1; id <= 4; id++) {
            const struct = readAllFields(encodeJsonAsValue({ command: `echo MARKER-P${id}; exit ${id}`, background: true }))
              .find((field) => field.fn === 5)!.bytes!
            run.send({ exec_server_message: { id, mcp_args: {
              name: "opencode-shell", args: readAllFields(struct).map((field) => field.bytes!),
            } } })
          }
        } else if (message.exec_client_message?.mcp_result) {
          if (++results === 4) run.send({ interaction_update: { text_delta: { text: "All four jobs were launched once." } } })
        } else if (message.conversation_action?.inject_context_action) {
          const injection = message.conversation_action.inject_context_action
          run.send({ interaction_update: { context_injection_state: {
            injection_id: injection.injection_id, state: { delivered: { step: 1 } },
          } } })
          endTurn(run, "Completion notices received.")
        }
      }
      const initial: Prompt = [{ role: "user", content: [{ type: "text", text: "Launch four uniquely labelled background jobs once." }] }]
      const first = await collect(model, initial, sessionKey, tools)
      const calls = first.filter((part) => part.type === "tool-call")
      expect(calls).toHaveLength(4)
      const notices = [1, 2, 3].map((id) => `<background-result kind="shell" id="sh_test_${id}" state="completed" command="echo MARKER-P${id}; exit ${id}">\nMARKER-P${id}\n\nExit code: ${id}\n</background-result>`)
      const second = await collect(model, [
        ...initial,
        { role: "assistant", content: calls.map((call) => ({ type: "tool-call", toolCallId: call.toolCallId, toolName: "shell", input: JSON.parse(call.input) })) },
        { role: "tool", content: calls.map((call, index) => ({ type: "tool-result", toolCallId: call.toolCallId, toolName: "shell", output: { type: "text", value: `Command moved to the background (shell ID: sh_test_${index + 1}).` } })) },
        ...notices.map((text) => ({ role: "user", content: [{ type: "text", text }] })),
      ] as Prompt, sessionKey, tools)
      expect(second.filter((part) => part.type === "tool-call")).toHaveLength(0)
      expect(runs).toHaveLength(1)
      expect(results).toBe(4)
      expect(textOf(second)).toContain("All four jobs were launched once.")
      const injections = runs[0]!.received.filter((message) => message.conversation_action?.inject_context_action)
      expect(injections).toHaveLength(1)
      expect(injections[0]!.conversation_action.inject_context_action.user_context.user_message.text).toBe(notices.join("\n\n"))
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }, 30_000)

  it.each([
    { scenario: "AwaitShell or a record read already showed", settle: "seen", opensRun: false, carried: 0 },
    { scenario: "the session's own kill ended", settle: "killed", opensRun: false, carried: 1 },
    { scenario: "the model has not seen end", settle: "none", opensRun: true, carried: 0 },
  ] as const)("a wake for a background shell $scenario opens a Run: $opensRun", async ({ settle, opensRun, carried }) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cursor-quiet-wake-")))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const sessionKey = `ses_quiet_wake_${settle}`
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      const user = (text: string): Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
      const assistant = (text: string): Prompt[number] => ({ role: "assistant", content: [{ type: "text", text }] })
      onRun = (run, message) => {
        if (!message.run_request) return
        run.send({ conversation_checkpoint_update: Uint8Array.from([0x98, 0x06, 0x10 + runs.length]) })
        endTurn(run, "Ready.")
      }
      const hostShellId = "sh_wake"
      const view = registerNativeBackgroundedShell({
        sessionKey, hostShellId, outputFile: path.join(root, "output"), command: "serve", workingDirectory: root, terminalsRoot: root,
      })!
      trackNativeShellNotice({ sessionKey, shellId: view.shellId, command: "serve", hostShellId, view })
      const initial = [user("Start the server.")]
      expect(textOf(await collect(model, initial, sessionKey))).toBe("Ready.")
      if (settle === "killed") beginShellKillCall("cursor_kill_1", sessionKey, "kill 4242")
      recordNativeShellExit(hostShellId, "exited", settle === "killed" ? undefined : 0)
      endShellKillCall("cursor_kill_1")
      if (settle === "seen") markShellCompletionSeen(sessionKey, view.shellId)
      const notice = `<background-result kind="shell" id="${hostShellId}" state="completed" command="serve">\nbye\n\nExit code: 143 (SIGTERM)\n</background-result>`
      const wake = [...initial, assistant("Ready."), user(notice)]
      // The host may repeat the step; it must settle the same way.
      for (let attempt = 0; attempt < (opensRun ? 1 : 2); attempt++) {
        const parts = await collect(model, wake, sessionKey)
        expect(textOf(parts)).toBe(opensRun ? "Ready." : "")
        expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
      }
      expect(runs).toHaveLength(opensRun ? 2 : 1)
      await settleRunSavesForTests()
      // Holding a notice back has to survive a restart without another turn.
      if (settle === "killed") {
        restartProcess()
        expect(textOf(await collect(model, wake, sessionKey))).toBe("")
        expect(runs).toHaveLength(1)
      }

      // OpenCode 2 leaves an empty assistant message out of the next request.
      await collect(model, [...wake, ...(opensRun ? [assistant("Ready.")] : []), user("Thanks.")], sessionKey)
      const request = runs.at(-1)!.received[0]!.run_request
      const text = request.action.user_message_action.user_message.text as string
      expect(text).toStartWith("Thanks.")
      expect(text.split(notice)).toHaveLength(carried + 1)
      expect(request.conversation_id).toBe(runs[0]!.received[0]!.run_request.conversation_id)
    } finally {
      resetNativeShellViews()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("a settled wake opens no Run right after a Stop either", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cursor-quiet-wake-stop-")))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const sessionKey = "ses_quiet_wake_stop"
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      const user = (text: string): Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
      onRun = (run, message) => {
        if (message.run_request) run.send({ interaction_update: { text_delta: { text: "Working" } } })
        else if (message.conversation_action?.cancel_action) setTimeout(() => endTurn(run, ""), 100)
      }
      const hostShellId = "sh_wake_stop"
      const view = registerNativeBackgroundedShell({
        sessionKey, hostShellId, outputFile: path.join(root, "output"), command: "serve", workingDirectory: root, terminalsRoot: root,
      })!
      trackNativeShellNotice({ sessionKey, shellId: view.shellId, command: "serve", hostShellId, view })
      const first = collect(model, [user("Go.")], sessionKey).catch(() => undefined)
      await waitUntil(() => runs[0]?.received.some((message) => message.run_request) === true)
      recordNativeShellExit(hostShellId, "exited", 0)
      markShellCompletionSeen(sessionKey, view.shellId)
      await Bun.sleep(20)
      await notifyHostInterrupt(sessionKey, "user", Date.now())
      const notice = `<background-result kind="shell" id="${hostShellId}" state="completed" command="serve">\nbye\n</background-result>`
      const parts = await collect(model, [user("Go."), { role: "assistant", content: [{ type: "text", text: "Working" }] }, user(notice)], sessionKey)
      expect(textOf(parts)).toBe("")
      expect(runs).toHaveLength(1)
      await first
    } finally {
      resetNativeShellViews()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("opens a Run again when the host retries a wake whose Run failed", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-wake-retry-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const sessionKey = "ses_wake_retry"
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      let fail = false
      onRun = (run, message) => {
        if (!message.run_request) return
        if (fail) { run.end("permission_denied"); return }
        run.send({ conversation_checkpoint_update: Uint8Array.from([0x98, 0x06, 0x10 + runs.length]) })
        endTurn(run, "Ready.")
      }
      const initial: Prompt = [{ role: "user", content: [{ type: "text", text: "Start the build." }] }]
      await collect(model, initial, sessionKey)
      trackNativeShellNotice({ sessionKey, shellId: 7, command: "make", hostShellId: "sh_retry" })
      const notice = '<background-result kind="shell" id="sh_retry" state="completed" command="make">\nbuilt\n</background-result>'
      const wake: Prompt = [...initial, { role: "assistant", content: [{ type: "text", text: "Ready." }] }, { role: "user", content: [{ type: "text", text: notice }] }]
      fail = true
      await collect(model, wake, sessionKey).catch(() => undefined)
      const failed = runs.length
      fail = false
      expect(textOf(await collect(model, wake, sessionKey))).toBe("Ready.")
      expect(runs).toHaveLength(failed + 1)
      expect(runs.at(-1)!.received[0]!.run_request.action.user_message_action.user_message.text).toContain("built")
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }, 30_000)

  it.each([
    { scenario: "the host keeps the notice", keepsNotice: true, failsSave: false, anotherCopy: false },
    { scenario: "the host drops the notice", keepsNotice: false, failsSave: false, anotherCopy: false },
    { scenario: "the snapshot write fails", keepsNotice: true, failsSave: true, anotherCopy: false },
    { scenario: "another copy saves first", keepsNotice: true, failsSave: false, anotherCopy: true },
    { scenario: "an earlier replay was stopped", keepsNotice: true, failsSave: false, anotherCopy: false, stopsFirst: true },
  ])("preserves the checkpoint and late notes on settled tool replay when $scenario", async ({ keepsNotice, failsSave, anotherCopy, stopsFirst }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-settled-tool-replay-"))
    let otherPersistence: typeof import("../src/protocol/conversation-persistence.js") | undefined
    let competingWrite: Promise<void> | undefined
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "alpha\n")
      const sessionKey = "ses_settled_tool_replay"
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      const user = (text: string): Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
      const assistant = (text: string): Prompt[number] => ({ role: "assistant", content: [{ type: "text", text }] })
      const instructions = `Instructions from: ${path.join(root, "AGENTS.md")}\nUse bazel.`
      const delayed = '<background-result kind="shell" id="sh_settled" state="completed" command="echo READY">\nREADY\n\nExit code: 0\n</background-result>'
      onRun = (run, message) => {
        if (message.run_request && runs.length === 1) {
          run.send({ exec_server_message: { id: 1, read_args: { path: file, tool_call_id: "read-probe" } } })
        } else if (message.exec_client_message?.read_result) {
          run.send({ interaction_update: { tool_call_completed: { call_id: "read-probe" } } })
        } else if (message.conversation_action?.inject_context_action) {
          const injection = message.conversation_action.inject_context_action
          run.send({ interaction_update: { context_injection_state: {
            injection_id: injection.injection_id, state: { delivered: { step: 1 } },
          } } })
          endTurn(run, "Read complete.")
        } else if (message.run_request) {
          run.send({ conversation_checkpoint_update: Uint8Array.from([0x98, 0x06, 0x10 + runs.length]) })
          endTurn(run, "Ready.")
        }
      }
      const initial = [user("Read probe.txt.")]
      const call = (await collect(model, initial, sessionKey)).find(part => part.type === "tool-call")
      if (call?.type !== "tool-call") throw new Error("Expected read")
      trackNativeShellNotice({ sessionKey, shellId: 7, command: "echo READY", hostShellId: "sh_settled" })
      const step: Prompt = [...initial,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read", output: { type: "text", value: "alpha" } }] },
        user(instructions),
      ]
      expect(textOf(await collect(model, step, sessionKey))).toBe("Read complete.")
      const original = runs[0]!.received
      const conversationId = original[0]!.run_request.conversation_id as string
      const replay = [...step, user(delayed)]
      const notice = "The previous tool step is already complete."
      expect(textOf(await collect(model, step, sessionKey))).toBe(notice)
      const competingNote = "An independent host note from the newer checkpoint."
      const newerCheckpoint = Uint8Array.from([0x98, 0x06, 0x03])
      let replayOptions: LanguageModelV3CallOptions["providerOptions"]
      if (anotherCopy) {
        const graph = path.join(root, "copy")
        fs.cpSync(path.resolve(import.meta.dir, "../src"), path.join(graph, "src"), { recursive: true })
        fs.symlinkSync(path.resolve(import.meta.dir, "../node_modules"), path.join(graph, "node_modules"), directoryLinkType)
        const load = (file: string) => import(pathToFileURL(path.join(graph, "src/protocol", file)).href)
        const otherState: typeof import("../src/protocol/conversation-state.js") = await load("conversation-state.ts")
        const otherCheckpoint: typeof import("../src/protocol/checkpoint.js") = await load("checkpoint.ts")
        const otherProvenance: typeof import("../src/protocol/turn-provenance.js") = await load("turn-provenance.ts")
        otherPersistence = await load("conversation-persistence.ts")
        expect(otherCheckpoint.getCheckpoint).not.toBe(getCheckpoint)
        expect(await otherState.hydrateConversationState(root, sessionKey)).toBeDefined()
        otherCheckpoint.setCheckpoint(conversationId, newerCheckpoint)
        otherProvenance.restoreTurnProvenance(sessionKey, {
          conversationId, toolCallIds: [], text: "Neweranswer.", textWithReasoning: "Neweranswer.",
        })
        replayOptions = {
          // The model reads its compaction option after restoring this copy
          // and before the settled result queues its own snapshot write.
          get cursor() {
            competingWrite ??= otherState.persistConversationState(root, {
              sessionKey, conversationId, requestContext: {}, hostNote: encodePersistedHostNotes([competingNote]),
            })
            return {}
          },
        }
      }
      if (stopsFirst) {
        trackNativeShellNotice({ sessionKey, shellId: 7, command: "echo READY", hostShellId: "sh_settled" })
        const stop = new AbortController()
        const stopped = openStream(model, replay, sessionKey, stop.signal, undefined, {
          get cursor() { stop.abort(); return {} },
        })
        await expect(stopped).rejects.toThrow()
      }
      if (failsSave) {
        expect(await getPersistedConversation(root, sessionKey)).toBeDefined()
        setConversationPersistenceHookForTests(stage => {
          if (stage === "before-write") throw new Error("Replay snapshot write failed")
        })
      }
      expect(textOf(await collect(model, replay, sessionKey, undefined, replayOptions))).toBe(notice)
      if (anotherCopy) {
        expect(competingWrite).toBeDefined()
        await competingWrite
        const snapshot = await getPersistedConversation(root, sessionKey)
        expect(decodePersistedHostNotes(snapshot?.hostNote)).toEqual([competingNote, delayed])
        expect(snapshot?.turnProvenance).toContain("Neweranswer.")
      }
      if (failsSave) {
        setConversationPersistenceHookForTests()
        expect(await getPersistedConversation(root, sessionKey)).toBeUndefined()
      }
      expect(textOf(await collect(model, replay, sessionKey))).toBe(notice)
      expect(runs).toHaveLength(1)
      expect(original.filter(message => message.exec_client_message?.read_result)).toHaveLength(1)
      expect(original.filter(message => message.conversation_action?.inject_context_action)
        .map(message => message.conversation_action.inject_context_action.user_context.user_message.text)).toEqual([instructions])
      await settleRunSavesForTests()
      if (!failsSave) {
        restartProcess()
        const wake = [...step, assistant(anotherCopy ? "Neweranswer." : "Read complete."), user(delayed)]
        expect(textOf(await collect(model, wake, sessionKey))).toBe("")
        expect(runs).toHaveLength(1)
        expect(textOf(await collect(model, replay, sessionKey))).toBe(notice)
      }

      const followup: Prompt = [
        ...replay, assistant(keepsNotice ? notice : "Read complete."), user("What happened?"),
      ]
      expect(textOf(await collect(model, followup, sessionKey))).toBe("Ready.")
      expect(runs).toHaveLength(2)
      const request = runs[1]!.received[0]!.run_request
      expect(request.conversation_id).toBe(conversationId)
      expect(Array.from(request.conversation_state ?? [])).toEqual(anotherCopy ? [...newerCheckpoint] : [0x0a, 0x00])
      const text = request.action.user_message_action.user_message.text as string
      expect(text.split(delayed)).toHaveLength(2)
      if (anotherCopy) expect(text.split(competingNote)).toHaveLength(2)
      expect(text).not.toContain(instructions)
      await collect(model, [...followup, assistant("Ready."), user("Thanks.")], sessionKey)
      const nextRequest = runs[2]!.received[0]!.run_request
      expect(nextRequest.conversation_id).toBe(request.conversation_id)
      expect(nextRequest.action.user_message_action.user_message.text).not.toContain(delayed)
    } finally {
      await competingWrite?.catch(() => {})
      otherPersistence?.resetConversationPersistenceForTests()
      setConversationPersistenceHookForTests()
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("lifts read instructions when their pending result arrives with a fresh user message", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-host-notes-fresh-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "alpha\n")
      const instruction = `Instructions from: ${path.join(root, "AGENTS.md")}\nUse bazel.`
      const sessionKey = "ses_fresh_read_note"
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => {
        if (message.run_request && runs.indexOf(run) === 0) {
          run.send({ exec_server_message: { id: 1, read_args: { path: file } } })
        } else if (message.exec_client_message?.read_result) {
          endTurn(run, "Read complete.")
        } else if (message.run_request) {
          endTurn(run, "Use bazel.")
        }
      }
      const initial: Prompt = [
        { role: "system", content: "Host system prompt." },
        { role: "user", content: [{ type: "text", text: "Read probe.txt." }] },
      ]
      const first = await collect(model, initial, sessionKey)
      const call = first.find((part) => part.type === "tool-call") as { toolCallId: string; input: string }
      const second = await collect(model, [
        ...initial,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read", output: {
          type: "text", value: `<path>${file}</path>\n<type>file</type>\n<content>\n1: alpha\n</content>\n<system-reminder>\n${instruction}\n</system-reminder>`,
        } }] },
        { role: "user", content: [{ type: "text", text: "Which build command should I use?" }] },
      ] as Prompt, sessionKey)
      expect(textOf(second)).toBe("Use bazel.")
      const steers = runs[0]!.received.filter((message) => message.conversation_action?.inject_context_action)
      expect(steers.map((message) => message.conversation_action.inject_context_action.user_context.user_message.text))
        .toEqual([instruction])
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }, 30_000)

  it("rebases a fresh turn when finishing the prior Run throws", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-prior-throw-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "already-read\n")
      const sessionKey = "ses_prior_throw"
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => {
        if (message.run_request && runs.indexOf(run) === 0) {
          run.send({ exec_server_message: { id: 1, read_args: { path: file } } })
        } else if (runs.indexOf(run) === 0 && message.exec_client_message) {
          run.send({ exec_server_message: { id: 9, read_args: { path: file } } })
        } else if (message.run_request) endTurn(run, "Recovered after the prior drain failed.")
      }
      const initial: Prompt = [{ role: "user", content: [{ type: "text", text: "Read probe.txt once." }] }]
      const first = await collect(model, initial, sessionKey)
      const call = first.find((part) => part.type === "tool-call")!
      if (call.type !== "tool-call") throw new Error("Expected the initial read")
      const prior = sessionManager.findOpenByOpenCodeSessionId(sessionKey)
      if (!prior) throw new Error("Expected the held Run")
      const write = prior.stream.write.bind(prior.stream)
      prior.stream.write = (chunk: Uint8Array) => {
        if (Buffer.from(chunk).includes("host_new_user_turn")) throw new Error("cancel write failed")
        return write(chunk)
      }
      const second = await collect(model, [
        ...initial,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read", output: { type: "text", value: "already-read" } }] },
        { role: "user", content: [{ type: "text", text: "Continue from the completed read." }] },
      ] as Prompt, sessionKey)
      expect(textOf(second)).toBe("Recovered after the prior drain failed.")
      expect(runs.length).toBeGreaterThan(1)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }, 30_000)

  for (const toolsEnabled of [true, false]) it(`preserves completed results after an undrained prior Run (tools=${toolsEnabled})`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-undrained-turn-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "already-read\n")
      const sessionKey = "ses_undrained_user_turn"
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => {
        if (message.run_request && runs.indexOf(run) === 0) {
          run.send({ conversation_checkpoint_update: Uint8Array.from([0x0a, 0x00]) })
          run.send({ exec_server_message: { id: 1, read_args: { path: file } } })
        } else if (message.exec_client_message?.read_result) {
          // The drain stops on resumed output before any post-result checkpoint.
          run.send({ interaction_update: { text_delta: { text: "Invisible prior answer." } } })
        } else if (message.conversation_action?.cancel_action) {
          run.end("canceled")
        } else if (message.run_request) endTurn(run, "Newest request received.")
      }
      const initial: Prompt = [{ role: "user", content: [{ type: "text", text: "Read probe.txt once." }] }]
      const first = await collect(model, initial, sessionKey)
      const call = first.find((part) => part.type === "tool-call")!
      if (call.type !== "tool-call") throw new Error("Expected the initial read")
      const second = await collect(model, [
        ...initial,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read", output: { type: "text", value: "already-read" } }] },
        { role: "user", content: [{ type: "text", text: "Summarize the completed read; do not read it again." }] },
      ] as Prompt, sessionKey, toolsEnabled ? undefined : [])
      expect(textOf(second)).toBe("Newest request received.")
      expect(runs).toHaveLength(2)
      expect(runs[0]!.received.filter((message) => message.conversation_action?.cancel_action)).toHaveLength(1)
      const previous = runs[0]!.received[0]!.run_request
      const request = runs[1]!.received[0]!.run_request
      expect(request.conversation_id).not.toBe(previous.conversation_id)
      const text = seedText(request.action.user_message_action)
      expect(text).toContain("already-read")
      expect(text).toContain("OpenCode host observation")
      expect(text).toEndWith("Summarize the completed read; do not read it again.")
      expect(request.action.user_message_action.user_message.text).toBe("Summarize the completed read; do not read it again.")
      // A tool-less lifecycle Run remains ephemeral and cannot rotate the
      // owning conversation's binding merely because preparation was busy.
      if (!toolsEnabled) expect(peekConversationId(sessionKey)).toBe(previous.conversation_id)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }, 30_000)

  it("preserves a deferred note missing from rewritten history across an early Run failure", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-host-notes-rebase-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const sessionKey = "ses_note_rebase"
      const note = "<system-update>Use bazel for builds.</system-update>"
      restorePersistedHostNotes(sessionKey, encodePersistedHostNotes([note]))
      const model = createCursor({
        name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
      }).languageModel("composer-2.5")
      onRun = (run, message) => {
        if (!message.run_request) return
        if (runs.indexOf(run) === 0) run.end()
        else endTurn(run, "Use bazel.")
      }
      const parts = await collect(model, [
        { role: "system", content: "Host system prompt." },
        { role: "user", content: [{ type: "text", text: "Continue from the compacted summary." }] },
      ] as Prompt, sessionKey)
      expect(textOf(parts)).toBe("Use bazel.")
      expect(runs).toHaveLength(2)
      for (const run of runs) {
        const request = run.received.find((message) => message.run_request)!.run_request
        expect(request.action.user_message_action.user_message.text)
          .toContain("<system_reminder>\nUse bazel for builds.\n</system_reminder>")
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it.each([
    { evicted: false, failedSave: false },
    { evicted: true, failedSave: false },
    { evicted: true, failedSave: true },
  ])("keeps background shell watches across a failed reset (evicted base: $evicted, failed prior save: $failedSave)", async ({ evicted, failedSave }) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cursor-reset-shell-watches-")))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const sessionKey = "ses_reset_shell_watches"
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root })
        .languageModel("claude-sonnet-4-5")
      const user = (text: string): Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
      const assistant = (text: string): Prompt[number] => ({ role: "assistant", content: [{ type: "text", text }] })
      onRun = (run, message) => {
        if (!message.run_request) return
        run.send({ conversation_checkpoint_update: Uint8Array.from([0x98, 0x06, 0x11]) })
        endTurn(run, "Started.")
      }
      const hostShellId = "sh_reset_watch"
      const view = registerNativeBackgroundedShell({
        sessionKey, hostShellId, outputFile: path.join(root, "output"), command: "serve", workingDirectory: root, terminalsRoot: root,
      })!
      trackNativeShellNotice({ sessionKey, shellId: view.shellId, command: "serve", hostShellId, view })
      markShellCompletionSeen(sessionKey, view.shellId)
      const initial = [user("Start the server.")]
      if (failedSave) {
        setConversationPersistenceHookForTests((stage) => {
          if (stage === "before-write") throw new Error("Initial snapshot write failed")
        })
      }
      expect(textOf(await collect(model, initial, sessionKey))).toBe("Started.")
      await settleRunSavesForTests()
      setConversationPersistenceHookForTests()
      expect(Boolean(await getPersistedConversation(root, sessionKey))).toBe(!failedSave)

      if (evicted) {
        for (let index = 0; index < MAX_FROZEN_REQUEST_CONTEXTS; index++) {
          setFrozenRequestContext(`other-conversation-${index}`, {})
        }
      }

      // Foreign assistant history forces a conversation reset; the measured
      // seed is oversized so the turn fails with 413 before its Run opens.
      const rebuilt = [
        { role: "system", content: measuredOverflowSystem() } as Prompt[number],
        ...initial,
        assistant("Reply from another model"),
        user("Next"),
      ]
      const failed = await collect(model, rebuilt, sessionKey, undefined, {
        cursor: { [CURSOR_WIRE_MODEL_ID_KEY]: anyMeasuredId() },
      }).then(() => undefined, (error: unknown) => error)
      expect(APICallError.isInstance(failed) && failed.statusCode).toBe(413)
      expect(failed).toMatchObject({ message: expect.stringMatching(/^prompt is too long/i) })
      expect(runs).toHaveLength(1)
      await settleRunSavesForTests()
      // The reset kept field 24 even though there were no steers or waiting notes.
      const saved = await getPersistedConversation(root, sessionKey)
      expect(saved?.conversationId).not.toBe(runs[0]!.received[0]!.run_request.conversation_id)
      expect(saved?.checkpoint).toBeUndefined()
      expect(JSON.parse(saved?.shellCompletions ?? "{}").watches).toMatchObject([
        { shellId: view.shellId, hostShellId, phase: "reported", quiet: true },
      ])

      restartProcess()
      const notice = `<background-result kind="shell" id="${hostShellId}" state="completed" command="serve">\nDone.\n</background-result>`
      const next = [...initial, assistant("Reply from another model"), user(notice), user("Next")]
      expect(textOf(await collect(model, next, sessionKey))).toBe("Started.")
      expect(JSON.parse(encodeShellCompletions(sessionKey)!).watches).toMatchObject([
        { shellId: view.shellId, hostShellId, phase: "reported", quiet: true },
      ])
      const request = runs[1]!.received[0]!.run_request
      expect(request.conversation_id).not.toBe(runs[0]!.received[0]!.run_request.conversation_id)
      expect(seedText(request.action.user_message_action)).toContain("Reply from another model")
      expect(seedText(request.action.user_message_action)).not.toContain(notice)
    } finally {
      setConversationPersistenceHookForTests()
      resetNativeShellViews()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("saves an unacknowledged injection with the deferred notes, not with the held Run's own", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-host-notes-run-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "The build uses make.\n")
      const carried = "<system-update>Use bazel for builds.</system-update>"
      const instructions = `Instructions from: ${path.join(root, "AGENTS.md")}\nThis project builds with bazel.`
      const sessionKey = `ses_unacked_${Date.now()}`
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => {
        if (message.run_request) {
          run.send({ conversation_checkpoint_update: Uint8Array.from([0x98, 0x06, 1]) })
          run.send({ exec_server_message: { id: 0, exec_id: "exec-0", read_args: { path: file, tool_call_id: "tc-0" } } })
        } else if (message.conversation_action?.inject_context_action) {
          // No acknowledgement: the injection may never reach the checkpoint.
          run.send({ exec_server_message: { id: 1, exec_id: "exec-1", read_args: { path: file, tool_call_id: "tc-1" } } })
        }
      }
      restorePersistedHostNotes(sessionKey, encodePersistedHostNotes([carried]))
      const system = { role: "system", content: "Host system prompt." } as Prompt[number]
      const ask = { role: "user", content: [{ type: "text", text: "Read probe.txt twice." }] } as Prompt[number]
      const call = (await collect(model, [system, ask], sessionKey)).find((part) => part.type === "tool-call") as { toolCallId: string; input: string }
      const second = await collect(model, [
        system, ask,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read", output: { type: "text", value: "The build uses make." } }] },
        { role: "user", content: [{ type: "text", text: instructions }] },
      ] as Prompt, sessionKey)
      expect(second.some((part) => part.type === "tool-call")).toBe(true)
      expect(runs[0]!.received.some((message) => message.conversation_action?.inject_context_action)).toBe(true)

      await notifyHostInterrupt(sessionKey, "shutdown")
      await settleRunSavesForTests()
      const saved = await getPersistedConversation(root, sessionKey)
      expect(decodePersistedHostNotes(saved?.runHostNote)).toEqual([carried])
      expect(decodePersistedHostNotes(saved?.hostNote)).toEqual([instructions])
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it.each([true, false])("keeps a delivered note across a restart while its Run waits on a host tool (checkpoint holds the read: %p)", async (completes) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-host-notes-restart-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "data.txt")
      fs.writeFileSync(file, "payload line\n")
      const instructions = `Instructions from: ${path.join(root, "sub", "AGENTS.md")}\nThe build tool here is BAZEL-77.`
      const sessionKey = "ses_note_delivered_after_checkpoint"
      const resultCheckpoint = Uint8Array.from([0x98, 0x06, 2])
      const noteCheckpoint = Uint8Array.from([0x98, 0x06, 3])
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => {
        if (message.run_request && runs.indexOf(run) === 0) {
          run.send({ conversation_checkpoint_update: Uint8Array.from([0x98, 0x06, 1]) })
          run.send({ exec_server_message: { id: 0, exec_id: "exec-0", read_args: { path: file, tool_call_id: "tc-0" } } })
        } else if (message.conversation_action?.inject_context_action) {
          const injectionId = message.conversation_action.inject_context_action.injection_id
          // Live order: the read's completion and the result step's checkpoint, then the delivery ack, then the next host call.
          run.send({ interaction_update: { context_injection_state: { injection_id: injectionId, state: { queued: {} } } } })
          if (completes) run.send({ interaction_update: { tool_call_completed: { call_id: "tc-0" } } })
          run.send({ conversation_checkpoint_update: resultCheckpoint })
          run.send({ interaction_update: { context_injection_state: { injection_id: injectionId, state: { delivered: { step: 1 } } } } })
          run.send({ exec_server_message: { id: 1, exec_id: "exec-1", read_args: { path: file, tool_call_id: "tc-1" } } })
        } else if (message.run_request) endTurn(run, "BAZEL-77")
      }
      const system = { role: "system", content: "Host system prompt." } as Prompt[number]
      const ask = { role: "user", content: [{ type: "text", text: "Read data.txt, then read it again." }] } as Prompt[number]
      const first = (await collect(model, [system, ask], sessionKey)).find((part) => part.type === "tool-call") as { toolCallId: string; input: string }
      const step: Prompt = [
        system, ask,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: first.toolCallId, toolName: "read", input: JSON.parse(first.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: first.toolCallId, toolName: "read", output: { type: "text", value: "payload line" } }] },
        { role: "user", content: [{ type: "text", text: instructions }] },
      ] as Prompt
      const second = (await collect(model, step, sessionKey)).find((part) => part.type === "tool-call") as { toolCallId: string; input: string }
      expect(second).toBeDefined()
      expect(runs[0]!.received.filter((message) => message.conversation_action?.inject_context_action)).toHaveLength(1)
      // While the Run waits on the host, Cursor sends the checkpoint of the step that saw the note.
      const held = sessionManager.findOpenByOpenCodeSessionId(sessionKey)!
      runs[0]!.send({ conversation_checkpoint_update: noteCheckpoint })
      const seen = () => !!held.heldFrames?.length || Buffer.from(getCheckpoint(held.conversationId) ?? []).equals(noteCheckpoint)
      await waitUntil(seen)

      await notifyHostInterrupt(sessionKey, "shutdown")
      await settleRunSavesForTests()
      sessionManager.dispose()
      resetTurnStateForTests()
      resetConversationPersistenceForTests()
      resetConversationBindingsForTests()
      resetCheckpointsForTests()

      await collect(model, [
        ...step,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: second.toolCallId, toolName: "read", input: JSON.parse(second.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: second.toolCallId, toolName: "read",
          output: { type: "error-text", value: "Tool execution was interrupted" } }] },
        { role: "user", content: [{ type: "text", text: "Which build tool do the sub/ instructions name?" }] },
      ] as Prompt, sessionKey)
      expect(runs).toHaveLength(2)
      const request = runs[1]!.received[0]!.run_request
      const notes = seedText(request.action.user_message_action).split("BAZEL-77").length - 1
      expect(request.conversation_state?.length ? "resumed" : "rebuilt").toBe(completes ? "resumed" : "rebuilt")
      // The checkpoint from before the delivery ack lacks the note: start after the note, or carry it once.
      const afterNote = Buffer.from(request.conversation_state ?? []).equals(noteCheckpoint)
      expect({ afterNote, notes }).toEqual(afterNote ? { afterNote, notes: 0 } : { afterNote, notes: 1 })
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("keeps a delivered note across a restart when a compaction follows its dropped Run", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-host-notes-lost-compact-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "data.txt")
      fs.writeFileSync(file, "payload line\n")
      const instructions = `Instructions from: ${path.join(root, "sub", "AGENTS.md")}\nThe build tool here is BAZEL-77.`
      const sessionKey = "ses_note_delivered_lost_compact"
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")
      onRun = (run, message) => {
        if (message.run_request?.action?.summarize_action) {
          run.send({ interaction_update: { summary: { summary: "THE SUMMARY" } } })
          run.send({ conversation_checkpoint_update: Uint8Array.from([0x98, 0x06, 9]) })
          run.send({ interaction_update: { turn_ended: {} } })
        } else if (message.run_request && runs.indexOf(run) === 0) {
          run.send({ conversation_checkpoint_update: Uint8Array.from([0x98, 0x06, 1]) })
          run.send({ exec_server_message: { id: 0, exec_id: "exec-0", read_args: { path: file, tool_call_id: "tc-0" } } })
        } else if (message.conversation_action?.inject_context_action) {
          const injectionId = message.conversation_action.inject_context_action.injection_id
          run.send({ interaction_update: { context_injection_state: { injection_id: injectionId, state: { queued: {} } } } })
          run.send({ conversation_checkpoint_update: Uint8Array.from([0x98, 0x06, 2]) })
          run.send({ interaction_update: { context_injection_state: { injection_id: injectionId, state: { delivered: { step: 1 } } } } })
          run.send({ exec_server_message: { id: 1, exec_id: "exec-1", read_args: { path: file, tool_call_id: "tc-1" } } })
        } else if (message.run_request) endTurn(run, "BAZEL-77")
      }
      const system = { role: "system", content: "Host system prompt." } as Prompt[number]
      const ask = { role: "user", content: [{ type: "text", text: "Read data.txt, then read it again." }] } as Prompt[number]
      const first = (await collect(model, [system, ask], sessionKey)).find((part) => part.type === "tool-call") as { toolCallId: string; input: string }
      // The held Run's state reaches disk once its tool has run a while.
      await Bun.sleep(HELD_RUN_SAVE_DELAY_MS + 200)
      await settleRunSavesForTests()
      const step: Prompt = [
        system, ask,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: first.toolCallId, toolName: "read", input: JSON.parse(first.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: first.toolCallId, toolName: "read", output: { type: "text", value: "payload line" } }] },
        { role: "user", content: [{ type: "text", text: instructions }] },
      ] as Prompt
      const second = (await collect(model, step, sessionKey)).find((part) => part.type === "tool-call") as { toolCallId: string; input: string }
      const held = sessionManager.findOpenByOpenCodeSessionId(sessionKey)!
      runs[0]!.end("unavailable")
      await waitUntil(() => held.closed)

      const interrupted: Prompt = [
        ...step,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: second.toolCallId, toolName: "read", input: JSON.parse(second.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: second.toolCallId, toolName: "read",
          output: { type: "error-text", value: "Tool execution was interrupted" } }] },
      ] as Prompt
      expect(textOf(await collect(model, interrupted, sessionKey, [],
        { cursor: { [CURSOR_COMPACTION_OPTION]: true, [CURSOR_COMPACTION_HOOK_OPTION]: "hook" } }))).toBe("THE SUMMARY")

      await notifyHostInterrupt(sessionKey, "shutdown")
      await settleRunSavesForTests()
      restartProcess()

      await collect(model, [
        system,
        { role: "user", content: [{ type: "text", text: "<conversation-checkpoint>\n<summary>\nTHE SUMMARY\n</summary>\n</conversation-checkpoint>" }] },
        { role: "user", content: [{ type: "text", text: "Which build tool do the sub/ instructions name?" }] },
      ] as Prompt, sessionKey)
      const request = runs.at(-1)!.received[0]!.run_request
      expect(Array.from(request.conversation_state ?? [])).toEqual([0x98, 0x06, 9])
      expect(seedText(request.action.user_message_action).split("BAZEL-77").length - 1).toBe(1)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("injects a mid-step OpenCode 2 instruction once and carries a between-turns update with the next message", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-host-notes-run-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const file = path.join(root, "probe.txt")
      fs.writeFileSync(file, "The build uses make.\n")
      const instructions = `Instructions from: ${path.join(root, "AGENTS.md")}\nThis project builds with bazel.`
      const mcpUpdate = "<system-update>\nInstructions for the following MCP servers are available.\n</system-update>"
      const sessionKey = `ses_run_${Date.now()}`
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root }).languageModel("composer-2.5")

      onRun = (run, message) => {
        if (message.run_request && runs.indexOf(run) === 0) {
          run.send({ exec_server_message: { id: 0, exec_id: "exec-0", read_args: { path: file, tool_call_id: "tc-0" } } })
        } else if (message.conversation_action?.inject_context_action) {
          const injectionId = message.conversation_action.inject_context_action.injection_id
          run.send({ interaction_update: { context_injection_state: { injection_id: injectionId, state: { queued: {} } } } })
          run.send({ interaction_update: { context_injection_state: { injection_id: injectionId, state: { delivered: { step: 1 } } } } })
          endTurn(run, "Use bazel.")
        } else if (message.run_request) {
          endTurn(run, "bazel build //...")
        }
      }

      const system = { role: "system", content: "Host system prompt." } as Prompt[number]
      const ask = { role: "user", content: [{ type: "text", text: "Read probe.txt; how do I build?" }] } as Prompt[number]
      const first = await collect(model, [system, ask], sessionKey)
      const call = first.find((part) => part.type === "tool-call") as { toolCallId: string; toolName: string; input: string }
      expect(call.toolName).toBe("read")

      const step: Prompt = [
        system,
        ask,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "read", input: JSON.parse(call.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "read", output: { type: "text", value: `Read file ${file}, lines 1-1\n1: The build uses make.` } }] },
        { role: "user", content: [{ type: "text", text: instructions }] },
      ] as Prompt
      const second = await collect(model, step, sessionKey)
      expect(textOf(second)).toBe("Use bazel.")

      const turn1 = runs[0]!.received
      const readAt = turn1.findIndex((message) => message.exec_client_message?.read_result)
      const injectAt = turn1.findIndex((message) => message.conversation_action?.inject_context_action)
      expect(readAt).toBeGreaterThanOrEqual(0)
      expect(injectAt).toBeGreaterThan(readAt)
      expect(turn1[readAt]!.exec_client_message.read_result.success.content).toBe("The build uses make.\n")
      const injection = turn1[injectAt]!.conversation_action.inject_context_action
      expect(injection.user_context.user_message.text).toBe(instructions)
      expect(injection.expected_run_id).toBe(turn1[0]!.run_request.run_id)
      expect(turn1.filter((message) => message.conversation_action?.inject_context_action)).toHaveLength(1)

      const third = await collect(model, [
        ...step,
        { role: "assistant", content: [{ type: "text", text: "Use bazel." }] },
        { role: "user", content: [{ type: "text", text: mcpUpdate }] },
        { role: "user", content: [{ type: "text", text: "Which command should CI run?" }] },
      ] as Prompt, sessionKey)
      expect(textOf(third)).toBe("bazel build //...")

      expect(runs).toHaveLength(2)
      const run2 = runs[1]!.received[0]!.run_request
      expect(run2.conversation_state.length).toBeGreaterThan(0)
      const userText = run2.action.user_message_action.user_message.text as string
      expect(userText).toContain("Which command should CI run?")
      expect(userText).toContain("<system_reminder>\nInstructions for the following MCP servers are available.\n</system_reminder>")
      expect(userText).not.toContain("builds with bazel")
      expect(runs[1]!.received.filter((message) => message.conversation_action?.inject_context_action)).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})
