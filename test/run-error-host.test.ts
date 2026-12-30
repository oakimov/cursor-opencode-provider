import { hasHostHistoryRewrite, noteHostHistoryRewrite, resetHostHistoryRewritesForTests } from "../src/host-history-rewrite.js"
import { onCopyStateReplaced } from "../src/protocol/conversation-state.js"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test"
import fs from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { directoryLinkType } from "./platform.js"
import { pathToFileURL } from "node:url"
import { APICallError, type LanguageModelV3, type LanguageModelV3CallOptions, type LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createCursor } from "../src/index.js"
import { CursorAuthError, CursorRetryExhaustedError, CursorServerError, CursorTransportError } from "../src/errors.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests, frameArrival, lastFrameArrival } from "../src/transport/connect.js"
import { setHostCacheDirOverride } from "../src/context/paths.js"
import { sessionManager } from "../src/session.js"
import { resetTurnStateForTests, restorePersistedHostNotes, settleRunSavesForTests } from "../src/language-model.js"
import { encodePersistedHostNotes } from "../src/protocol/host-notes.js"
import { peekConversationId, resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { resetConversationPersistenceForTests } from "../src/protocol/conversation-persistence.js"
import { notifyHostInterrupt } from "../src/host-interrupt.js"
import { CURSOR_COMPACTION_OPTION, CURSOR_INTERRUPTED_CALLS_OPTION, CURSOR_SESSION_GENERATE_OPTION } from "../src/shared.js"
import { encodeJsonAsValue, readAllFields } from "../src/protocol/struct.js"
import { TOOL_RESULT_STATUS_KEY } from "../src/opencode2/tool-results.js"
import { seedText } from "./seed-text.js"
import { withTempHostCache } from "./host-cache.js"
import { hostReader } from "./host-reader.js"
import { setMinSummaryCharsForTests } from "../src/compaction-run.js"
import { waitUntil } from "./wait-until.js"
import {
  anyMeasuredId,
  anyUnmeasuredId,
  measuredPromptPads,
} from "./committed-metadata.js"

const MEASURED = anyMeasuredId()
const UNMEASURED = anyUnmeasuredId()

const ORIGIN = "https://agentn.run-error-test.cursor.sh"
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const
// ErrorDetails{error:13, details{title, detail, is_retryable:false, analytics}, is_expected:true}, as Cursor sent it.
const POLICY_BLOCK = "CA0SlgEKHFJlcXVlc3QgYmxvY2tlZCBieSBBbnRocm9waWMSXVdlIGFyZSB1bmFibGUgdG8gY29tcGxldGUgdGhpcyByZXF1ZXN0IGJlY2F1c2UgaXQgd2FzIGJsb2NrZWQgdW5kZXIgQW50aHJvcGljJ3MgVXNhZ2UgUG9saWN5LiAAUhUKE2N5YmVyX3BvbGljeV9yZXZpZXcYAQ"
// ErrorDetails{error:ERROR_UNAUTHORIZED, details{title:"Unauthorized request.", detail:"The provider refused to serve
// this request based on the content", is_retryable:false, analytics{action_required:"login"}}, is_expected:true}, as Cursor sent it.
const CONTENT_REFUSAL = "CCYSYwoVVW5hdXRob3JpemVkIHJlcXVlc3QuEj9UaGUgcHJvdmlkZXIgcmVmdXNlZCB0byBzZXJ2ZSB0aGlzIHJlcXVlc3QgYmFzZWQgb24gdGhlIGNvbnRlbnQgAFIHCgVsb2dpbhgB"

let server: http2.Http2Server
let client: http2.ClientHttp2Session
let trailer: Record<string, unknown> = {}
let runs = 0
let partialOutput: boolean | Buffer = false
let bareEof = false
let scripted: ((stream: http2.ServerHttp2Stream, message: Record<string, unknown>) => void) | undefined
const savedProxy: Record<string, string | undefined> = {}

function frame(payload: Uint8Array, flags = 0): Buffer {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

/** `mcp_args.args` map entries, as raw protobuf bytes. */
function mcpArgs(args: Record<string, unknown>): Uint8Array[] {
  const struct = readAllFields(encodeJsonAsValue(args)).find((field) => field.fn === 5)!.bytes!
  return readAllFields(struct).map((field) => field.bytes!)
}

/**
 * A text delta as Cursor sends it since 2026-12-22 (#330), in independent bytes: AgentServerMessage #1 →
 * InteractionUpdate text_delta #1 {text #1, message id #3} beside message_started_at_ms #25. The schema has no #3.
 */
function textDeltaWithId(text: string, ids = 1): Buffer {
  const field = (fn: number, body: Uint8Array) => Buffer.from([fn << 3 | 2, body.length, ...body])
  const id = field(3, Buffer.from("7f1c1d0e-5a52-4c39-9d0b-0c6f1f3f2a11"))
  const delta = Buffer.concat([field(1, Buffer.from(text)), ...Array<Buffer>(ids).fill(id)])
  return frame(field(1, Buffer.concat([field(1, delta), Buffer.from([0xc8, 0x01, 0x05])])))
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
    let pending = Buffer.alloc(0)
    stream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const message = decodeMessage<Record<string, unknown>>("AgentClientMessage", decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }))
        pending = pending.subarray(5 + length)
        if (scripted) { scripted(stream, message); continue }
        if (!message.run_request) continue
        runs++
        if (partialOutput) {
          stream.write(partialOutput === true ? frame(encodeMessage("AgentServerMessage", {
            interaction_update: { thinking_delta: { text: "Already delivered" } },
          })) : partialOutput)
        }
        if (!bareEof) stream.write(frame(Buffer.from(JSON.stringify(trailer)), 2))
        stream.end()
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
  setHostCacheDirOverride(undefined)
  sessionManager.dispose()
  resetTurnStateForTests()
  resetHostHistoryRewritesForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
  runs = 0
  partialOutput = false
  bareEof = false
  scripted = undefined
})

async function streamError(sessionKey: string, tools?: LanguageModelV3CallOptions["tools"]): Promise<unknown> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-run-error-"))
  cacheHttp2SessionForTests(ORIGIN, client)
  try {
    const model = createCursor({
      name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
      retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
    })
      .languageModel("composer-2.5")
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      ...(tools ? { tools } : {}),
      headers: { "x-opencode-session-id": sessionKey },
    } as LanguageModelV3CallOptions)
    const reader = hostReader(stream)
    for (;;) {
      const { done } = await reader.read()
      if (done) return undefined
    }
  } catch (error) {
    return error
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

describe("checkpoint eligibility across host results", () => {
  const readParts = async (model: LanguageModelV3, options: LanguageModelV3CallOptions) => {
    const parts: LanguageModelV3StreamPart[] = []
    const { stream } = await model.doStream(options)
    const reader = hostReader(stream)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return parts
      parts.push(value)
    }
  }
  const appendResult = (prompt: LanguageModelV3CallOptions["prompt"], parts: LanguageModelV3StreamPart[], output: string) => {
    const call = parts.find(part => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected a host tool call")
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
    prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: output } }] })
  }

  for (const scenario of ["finished", "held", "restart"] as const) {
    it(`rebases committed foreign compaction from ${scenario} and keeps the next turn warm`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-compaction-"))
      const key = `ses_foreign_compaction_${scenario}`
      const checkpoint = Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, 2)
      type Request = { conversation_id: string; conversation_group_id: string; conversation_state?: Uint8Array;
        action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }
      const requests: Request[] = []
      scripted = (stream, message) => {
        if (!message.run_request) return
        requests.push(message.run_request as Request)
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        send({ conversation_checkpoint_update: checkpoint })
        if (scenario === "held" && requests.length === 1) {
          send({ exec_server_message: { id: 1, shell_args: { command: "echo done", tool_call_id: "command" } } })
        } else {
          send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
          send({ interaction_update: { turn_ended: {} } })
          stream.end()
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
          cacheDir: root, workspaceRoot: root }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Original large history" }] }]
        const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key },
          tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        const parts = await readParts(model, options)
        if (scenario === "held") {
          appendResult(prompt, parts, "COMPLETED_HOST_RESULT")
          await notifyHostInterrupt(key, "shutdown")
        } else prompt.push({ role: "assistant", content: [{ type: "text", text: "Cursor answer" }] })
        await noteHostHistoryRewrite(root, key, "evt_compacted")
        if (scenario === "restart") {
          sessionManager.dispose()
          await settleRunSavesForTests()
          resetTurnStateForTests()
          resetHostHistoryRewritesForTests()
          resetConversationPersistenceForTests()
          resetConversationBindingsForTests()
          resetCheckpointsForTests()
        }
        if (scenario === "restart") {
          // A title request can hydrate the snapshot before the main request.
          await readParts(model, { ...options, tools: [], prompt: [
            { role: "user", content: [{ type: "text", text: "Generate a title" }] },
          ] })
        }
        const replacementIndex = requests.length
        // Native compaction replaces the prefix while retaining a recent tail.
        prompt[0] = { role: "user", content: [{ type: "text", text: "COMPACTED_HOST_SUMMARY" }] }
        if (scenario !== "held") prompt.push({ role: "user", content: [{ type: "text", text: "Continue" }] })
        expect((await readParts(model, options)).some(part => part.type === "finish")).toBe(true)
        expect(requests).toHaveLength(replacementIndex + 1)
        expect(requests[replacementIndex]!.conversation_id).not.toBe(requests[0]!.conversation_id)
        expect(requests[replacementIndex]!.conversation_group_id).toBe(requests[0]!.conversation_group_id)
        expect(requests[replacementIndex]!.conversation_state?.length ?? 0).toBe(0)
        expect(requests[replacementIndex]!.action.resume_action).toBeUndefined()
        const seed = seedText(requests[replacementIndex]!.action.user_message_action)
        expect(seed).toContain("COMPACTED_HOST_SUMMARY")
        expect(seed).not.toContain("Original large history")
        if (scenario === "held") expect(seed).toContain("COMPLETED_HOST_RESULT")
        expect(hasHostHistoryRewrite(root, key)).toBe(false)
        prompt.push({ role: "assistant", content: [{ type: "text", text: "Cursor answer" }] },
          { role: "user", content: [{ type: "text", text: "Next warm turn" }] })
        await readParts(model, options)
        expect(requests).toHaveLength(replacementIndex + 2)
        expect(requests[replacementIndex + 1]!.conversation_id).toBe(requests[replacementIndex]!.conversation_id)
        expect(requests[replacementIndex + 1]!.conversation_state).toEqual(checkpoint)
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    })
  }

  for (const checkpointAt of ["prefix-drain", "final-drain"] as const) {
    it(`uses the actual result write cutoff when a checkpoint arrives during ${checkpointAt}`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-result-drain-"))
      const checkpoint = Uint8Array.of(10, 1, 8)
      let resumed = false
      let resumedState: Uint8Array | undefined
      let blocked = false
      let checkpointSent = false
      let checkpointArrivedDuringDrain = false
      let boundary = 0
      let drainDone!: () => void
      const drained = new Promise<void>(resolve => { drainDone = resolve })
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          runs++
          resumed = !!(message.run_request as { action?: { resume_action?: unknown } }).action?.resume_action
          resumedState = (message.run_request as { conversation_state?: Uint8Array }).conversation_state
          if (runs > 1) {
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          } else send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo done", tool_call_id: "command" } } })
          return
        }
        const control = message.exec_client_control_message as { stream_close?: { id: number } } | undefined
        const result = message.exec_client_message as { shell_stream?: { start?: unknown } } | undefined
        if (!checkpointSent && (checkpointAt === "final-drain" ? control?.stream_close?.id === 1 : result?.shell_stream?.start)) {
          checkpointSent = true
          if (checkpointAt === "final-drain") send({ interaction_update: { tool_call_completed: { call_id: "command" } } })
          send({ conversation_checkpoint_update: checkpoint })
        }
        if (control?.stream_close?.id === 1) {
          void drained.then(() => new Promise<void>(resolve => setImmediate(resolve))).then(() => {
            send({ interaction_update: { thinking_delta: { text: "after the result" } } })
            stream.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
          })
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const key = `ses_checkpoint_${checkpointAt}`
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
          workspaceRoot: root, retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run the command" }] }]
        const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key },
          tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        appendResult(prompt, await readParts(model, options), "done")
        const held = sessionManager.findOpenByOpenCodeSessionId(key)!
        const write = held.stream.write.bind(held.stream)
        const waitForDrain = held.stream.waitForDrain?.bind(held.stream)
        held.stream.write = bytes => {
          const message = decodeMessage<{ exec_client_message?: { shell_stream?: { start?: unknown } }; exec_client_control_message?: { stream_close?: { id: number } } }>("AgentClientMessage", bytes)
          const block = checkpointAt === "final-drain"
            ? message.exec_client_control_message?.stream_close?.id === 1
            : !!message.exec_client_message?.shell_stream?.start
          if (block) { blocked = true; boundary = lastFrameArrival() }
          const accepted = write(bytes)
          return block ? false : accepted
        }
        held.stream.waitForDrain = async () => {
          if (!blocked) { await waitForDrain?.(); return }
          const arrived = () => held.heldFrames?.some(queued => {
            if ((frameArrival(queued) ?? 0) <= boundary) return false
            const message = decodeMessage<{ conversation_checkpoint_update?: Uint8Array }>("AgentServerMessage", queued.payload)
            return message.conversation_checkpoint_update?.every((byte, index) => byte === checkpoint[index])
              && message.conversation_checkpoint_update.length === checkpoint.length
          }) ?? false
          await waitUntil(arrived)
          checkpointArrivedDuringDrain = true
          blocked = false
          drainDone()
        }
        if (checkpointAt === "final-drain") {
          expect((await readParts(model, options)).some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(resumed).toBe(true)
          expect(resumedState).toEqual(checkpoint)
          expect(runs).toBe(2)
        } else {
          expect(await readParts(model, options).catch((error: unknown) => error)).toMatchObject({ isRetryable: false })
          expect(runs).toBe(1)
        }
        expect(checkpointArrivedDuringDrain).toBe(true)
      } finally {
        drainDone()
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  for (const [nextId, incomplete, opaque, lateCompletion] of [
    [1, false, false, false], [2, false, false, false], [2, true, false, false],
    [2, false, true, false], [2, false, false, true],
  ] as const) {
    it(`recovers after a resumed Run's completed exec (id=${nextId}, incomplete=${incomplete}, opaque=${opaque}, lateCompletion=${lateCompletion})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-resumed-result-"))
      const requests: Array<{ conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }> = []
      const contexts: Uint8Array[] = []
      const delivered = new Set<string>()
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          requests.push(message.run_request as typeof requests[number])
          if (requests.length === 3) { send({ interaction_update: { turn_ended: {} } }); stream.end(); return }
          send({ exec_server_message: { id: 90, request_context_args: {} } })
          if (requests.length === 1 && opaque) stream.write(frame(Uint8Array.of(0xa2, 0x06, 0)))
          send({ interaction_update: { tool_call_started: { call_id: `command-${requests.length}` } } })
          send({ exec_server_message: { id: requests.length === 1 ? 1 : nextId,
            shell_args: { command: `echo step-${requests.length}`, tool_call_id: `command-${requests.length}` } } })
        } else if (message.exec_client_message) {
          const reply = message.exec_client_message as { request_context_result?: { success?: { request_context?: Record<string, unknown> } } }
          const context = reply.request_context_result?.success?.request_context
          if (context) contexts.push(encodeMessage("RequestContext", context))
        } else if (message.exec_client_control_message) {
          const close = (message.exec_client_control_message as { stream_close?: { id: number } }).stream_close
          const key = `${requests.length}:${close?.id}`
          if (!close || close.id !== (requests.length === 1 ? 1 : nextId) || delivered.has(key)) return
          delivered.add(key)
          send({ interaction_update: { tool_call_completed: { call_id: `command-${requests.length}` } } })
          if (requests.length === 1) {
            send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 9) })
            send({ interaction_update: { thinking_delta: { text: "checkpointed first result" } } })
            stream.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
          } else {
            // A resumed conversation can still complete an older display call.
            if (lateCompletion) send({ interaction_update: { tool_call_completed: { call_id: "command-1" } } })
            stream.end()
          }
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
          workspaceRoot: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run both commands" }] }]
        const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": `ses_resume_owners_${nextId}_${incomplete}_${opaque}_${lateCompletion}` },
          tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        appendResult(prompt, await readParts(model, options), "first command completed")
        appendResult(prompt, await readParts(model, options), "second command completed")
        expect(requests).toHaveLength(2)
        expect(requests[1]!.action.resume_action).toBeDefined()
        expect(requests[1]!.conversation_id).toBe(requests[0]!.conversation_id)
        await waitUntil(() => contexts.length >= 2)
        expect(contexts).toHaveLength(2)
        const beforeContext = decodeMessage<Record<string, unknown>>("RequestContext", contexts[0]!)
        const afterContext = decodeMessage<Record<string, unknown>>("RequestContext", contexts[1]!)
        const changed = [...new Set([...Object.keys(beforeContext), ...Object.keys(afterContext)])]
          .filter(key => JSON.stringify(beforeContext[key]) !== JSON.stringify(afterContext[key]))
        expect(changed).toEqual([])
        if (incomplete) prompt.splice(1, 2)
        if (incomplete || opaque) {
          expect(await readParts(model, options).catch((error: unknown) => error)).toMatchObject({ isRetryable: false })
          expect(requests).toHaveLength(2)
        } else {
          expect((await readParts(model, options)).some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(requests).toHaveLength(3)
          expect(requests[2]!.action.resume_action).toBeUndefined()
          expect(requests[2]!.conversation_id).not.toBe(requests[0]!.conversation_id)
          const text = seedText(requests[2]!.action.user_message_action)
          expect(text.match(/first command completed/g)).toHaveLength(1)
          expect(text.match(/second command completed/g)).toHaveLength(1)
        }
        expect(delivered.size).toBe(2)
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  for (const scenario of [
    "complete", "announced", "announced-shell", "missing-history", "unknown", "unrepresented-exec", "duplicate-exec",
    "followup-before-result", "new-output", "final-error", "cursor-run-call", "unannounced-completion", "oversized",
    "malformed-completion", "repeated-completion-id",
    "inline-catalog", "spilled-catalog", "unfinished-catalog", "unacknowledged-checkpoint",
    "post-result-abort", "malformed-abort", "text-then-abort", "repeated-id-then-abort",
    "usage-update", "mixed-usage", "usage-without-result",
    "terminal-poll", "terminal-poll-after-result",
    "missing-read", "missing-read-after-result", "refused-read", "new-file-edit",
    "soft-denied-background", "soft-denied-background-after-result", "soft-denied-fetch",
    "await-sleep", "await-timed-out", "await-named-poll", "await-finished", "await-woken", "await-short-sleep",
    "await-mismatched-task", "await-mismatched-duration",
    "held-wait", "held-wait-cut", "held-wait-timed-out", "held-wait-lost-reply", "held-wait-text-lost-reply",
    "held-wait-woken", "held-wait-shell-ended", "held-wait-own-read",
    "web-fetch", "summarized", "text-message-id", "text-repeated-message-id",
    "spill-write", "spill-write-failed", "spill-write-after-result", "spill-write-cut", "spill-write-then-poll",
    "spill-read", "spill-mcp-read", "spill-read-after-result",
    "spill-write-cursor-call", "spill-write-cursor-call-completed",
  ] as const) {
    it(`recovers a post-result drop only from represented completed work (${scenario})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-result-history-"))
      type RunRequest = { conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }
      const requests: RunRequest[] = []
      const delivered: number[] = []
      // Cursor announces each host call before its exec and closes it after the result.
      const lifecycle = scenario === "announced" || scenario === "announced-shell" || scenario === "cursor-run-call"
        || scenario === "text-message-id" || scenario === "text-repeated-message-id"
        || scenario === "unannounced-completion" || scenario === "oversized"
        || scenario === "malformed-completion" || scenario === "repeated-completion-id"
      const withAbortText = scenario === "text-then-abort" || scenario === "repeated-id-then-abort"
      const postResultAbort = scenario === "post-result-abort" || withAbortText
      const shellVariant = scenario === "announced-shell" ? "shell_args" : "shell_stream_args"
      const newFileEdit = scenario === "new-file-edit"
      const fileReads = newFileEdit || scenario === "spill-mcp-read" || scenario === "missing-read" || scenario === "missing-read-after-result"
      const softDenied: number[] = []
      const spilled: Array<"success" | "error" | "read"> = []
      const spillFile = () => {
        const env = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!.requestContext.env as { project_folder: string }
        return path.join(env.project_folder, "agent-tools", "12345678-1234-1234-1234-123456789abc.txt")
      }
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        const shell = (callId: string, command: string) => ({ shell_tool_call: { args: { command, tool_call_id: callId } } })
        // Independent wire bytes; the local schema has neither these exec requests nor AwaitToolCall.result.
        const varint = (value: number) => {
          const out: number[] = []
          for (; value > 0x7f; value >>>= 7) out.push((value & 0x7f) | 0x80)
          return [...out, value]
        }
        const bytes = (fn: number, value: number[]) => [...varint((fn << 3) | 2), ...varint(value.length), ...value]
        const text = (fn: number, value: string) => bytes(fn, [...Buffer.from(value)])
        const number = (fn: number, value: number) => [...varint(fn << 3), ...varint(value)]
        // AgentServerMessage #2 ExecServerMessage {id #1, variant}: the provider soft-denies both requests
        // itself. force_background_shell_args #30 {tool_call_id #1} asks to move a running shell to the
        // background (Cursor sends it to deliver a queued host note); fetch_args #20 {url #1} is a model call.
        const unsupportedExec = (id: number, field: 20 | 30, value: string) =>
          stream.write(frame(Uint8Array.from(bytes(2, [...number(1, id), ...bytes(field, text(1, value))]))))
        const started = (callId: string, command: string) => {
          if (lifecycle) send({ interaction_update: { tool_call_started: { call_id: callId, tool_call: shell(callId, command) } } })
        }
        const completed = (callId: string, command: string) => {
          if (lifecycle) send({ interaction_update: { tool_call_completed: { call_id: callId, tool_call: shell(callId, command) } } })
        }
        // Cursor stores a large output it already holds in its own agent-tools file.
        const spillWrite = (callId: string, content = "large output\n") =>
          send({ exec_server_message: { id: 80, write_args: { path: spillFile(), file_text: content, tool_call_id: callId } } })
        const spillRead = (id: number) => send({ exec_server_message: { id, read_args: { path: spillFile(), tool_call_id: `read-${id}` } } })
        // An AwaitShell (`wait`) on background shell 7, open beside the second command (#355).
        const heldWait = (update: 2 | 3, result: number[] = []) => stream.write(frame(Uint8Array.from(bytes(1, bytes(update, [
          ...text(1, "wait"), ...bytes(2, bytes(42, [...bytes(1, [...text(1, "7"), ...number(2, 30_000)]), ...result])),
        ])))))
        const endHeldWait = (extra: number[] = []) => heldWait(3, bytes(2, bytes(4, bytes(2, [...text(1, "7"), ...number(2, 30_000), ...extra]))))
        if (message.run_request) {
          requests.push(message.run_request as RunRequest)
          if (requests.length > (scenario === "followup-before-result" ? 2 : 1)) {
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          if (requests.length === 1) send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          if (scenario === "followup-before-result" && requests.length === 1) {
            send({ interaction_update: { text_delta: { text: "Checking the workspace" } } })
            send({ interaction_update: { turn_ended: {} } })
            return
          }
          // A valid post-result abort must preserve the earlier text delta's replay verdict.
          if (withAbortText) stream.write(textDeltaWithId("Checking both.", scenario === "text-then-abort" ? 1 : 2))
          if (scenario === "unknown") stream.write(frame(Uint8Array.of(0xa2, 0x06, 0))) // unknown field 100
          if (scenario === "usage-update" || scenario === "mixed-usage" || scenario === "usage-without-result") {
            // InteractionUpdate.model_call_completed, independent of our decoder.
            const usage = bytes(31, [...text(1, "call-1"), ...number(2, 42)])
            const extra = scenario === "mixed-usage" ? bytes(99, []) : []
            stream.write(frame(Uint8Array.from(bytes(1, [...usage, ...number(1001, 7000), ...extra]))))
          }
          if (scenario === "unrepresented-exec") send({ exec_server_message: { id: 90, list_mcp_resources_exec_args: {} } })
          if (scenario === "duplicate-exec") send({ exec_server_message: { id: 1, list_mcp_resources_exec_args: {} } })
          // A call Cursor runs itself: announced, never claimed by a host exec.
          if (scenario === "cursor-run-call") send({ interaction_update: { tool_call_started: { call_id: "cursor-internal" } } })
          if (scenario === "inline-catalog" || scenario === "spilled-catalog" || scenario === "unfinished-catalog") {
            const args = { server: "opencode", tool_name: "bash" }
            send({ interaction_update: { tool_call_started: { call_id: "catalog", tool_call: {
              get_mcp_tools_tool_call: { args },
            } } } })
            if (scenario !== "unfinished-catalog") send({ interaction_update: { tool_call_completed: { call_id: "catalog", tool_call: {
              get_mcp_tools_tool_call: { args, result: { success: {
                content: "bash: run a command", ...(scenario === "spilled-catalog" ? { output_file_path: "/catalog.json" } : {}),
              } } },
            } } } })
          }
          // Text in an earlier step reached the host, so its history holds it.
          if (scenario === "text-message-id") stream.write(textDeltaWithId("Checking first."))
          if (scenario === "text-repeated-message-id") stream.write(textDeltaWithId("Checking first.", 2))
          started("first", "echo first")
          send({ exec_server_message: { id: 1, [shellVariant]: { command: "echo first", tool_call_id: "first" } } })
        } else if (message.exec_client_message) {
          const id = (message.exec_client_message as { id: number }).id
          if (scenario.startsWith("held-wait") && id === 51) {
            if (scenario === "held-wait-timed-out") endHeldWait()
            if (scenario === "held-wait-woken") endHeldWait(text(7, "user_message"))
            stream.end()
            return
          }
          if (id >= 80) {
            const { write_result: write } = message.exec_client_message as { write_result?: { success?: unknown } }
            spilled.push(!write ? "read" : write.success ? "success" : "error")
            if (scenario === "spill-write-then-poll" && write) {
              send({ exec_server_message: { id: 82, read_args: { path: path.join(path.dirname(spillFile()), "..", "terminals", "7.txt") } } })
            }
            if (scenario === "spill-write-after-result" || scenario === "spill-write-then-poll") stream.end()
            return
          }
          const reply = message.exec_client_message as { force_background_shell_result?: unknown; fetch_result?: unknown }
          if (reply.force_background_shell_result || reply.fetch_result) softDenied.push(id)
          // A result is complete with its exit; a large stdout arrives first.
          const hostReply = message.exec_client_message as { shell_stream?: { exit?: unknown }; shell_result?: unknown; write_result?: unknown }
          if ((!hostReply.shell_stream?.exit && !hostReply.shell_result && !hostReply.write_result) || delivered.includes(id)) return
          delivered.push(id)
          if (id === 1) {
            // Live mid-Run abort after a delivered result (#286): 5:2{1:2{1:0}} for exec 1,
            // and 5:2{1:2} (empty abort body, id=0) as a zero-id wire form.
            if (postResultAbort) {
              stream.write(frame(Uint8Array.of(0x2a, 0x04, 0x0a, 0x02, 0x08, 0x01)))
              stream.write(frame(Uint8Array.of(0x2a, 0x02, 0x0a, 0x00)))
            }
            if (scenario === "malformed-abort") {
              stream.write(frame(Uint8Array.of(0x2a, 0x06, 0x0a, 0x04, 0x08, 0x01, 0x10, 0x00)))
            }
            completed("first", "echo first")
            // AwaitShell: Cursor polls the terminal record of a background shell; the provider answers each read.
            if (scenario === "terminal-poll") {
              const env = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!.requestContext.env as { project_folder: string }
              const record = path.join(env.project_folder, "terminals", "7.txt")
              fs.mkdirSync(path.dirname(record), { recursive: true })
              fs.writeFileSync(record, "running\n")
              for (const poll of [50, 51, 52]) {
                send({ exec_server_message: { id: poll, read_args: { path: record, tool_call_id: `poll-${poll}` } } })
              }
            }
            // The provider answers a read of a missing path itself, with a typed file_not_found.
            // Without an advertised `read` (`refused-read`) it refuses the call instead, which stays final.
            if (scenario === "missing-read" || scenario === "refused-read") {
              send({ exec_server_message: { id: 60, read_args: { path: path.join(root, "absent.txt"), tool_call_id: "absent" } } })
            }
            // The refusal of a request about a call already sent ran nothing and told the model nothing.
            // A refused model call (`soft-denied-fetch`) showed the model text history lacks.
            if (scenario === "soft-denied-background") unsupportedExec(70, 30, "first")
            if (scenario === "spill-write" || scenario === "spill-read" || scenario === "spill-mcp-read") spillWrite("first")
            if (scenario === "spill-write-failed") spillWrite("first", "binary\0output")
            // The model read the spilled bytes, and history does not hold them.
            if (scenario === "spill-read") spillRead(81)
            if (scenario === "spill-mcp-read") {
              send({ exec_server_message: { id: 81, mcp_args: { name: "opencode-read", tool_name: "read", provider_identifier: "opencode",
                args: mcpArgs({ filePath: spillFile() }) } } })
            }
            // The spilled output belongs to a call Cursor ran itself: history has neither the call nor its result.
            if (scenario === "spill-write-cursor-call" || scenario === "spill-write-cursor-call-completed") {
              const fetch = { web_fetch_tool_call: { args: { url: "https://example.com/status" } } }
              send({ interaction_update: { tool_call_started: { call_id: "fetch", tool_call: fetch } } })
              spillWrite("fetch")
              if (scenario === "spill-write-cursor-call-completed") {
                send({ interaction_update: { tool_call_completed: { call_id: "fetch", tool_call: fetch } } })
              }
            }
            if (scenario === "soft-denied-fetch") unsupportedExec(70, 20, "https://example.com/status")
            // AwaitShell runs in Cursor; only its lifecycle reaches the provider. ToolCall #2 holds
            // await_tool_call #42 {args #1 {task_id #1, block_until_ms #2}, result #2 = AwaitResult
            // success #4 {complete #1 | still_running #2 {task_id #1, runtime_ms #2, output_file_path #3,
            // output_length #4, exit_code #7 (complete) / wake_reason #7 (still_running)}}}.
            if (scenario.startsWith("await-")) {
              const sleep = scenario === "await-sleep" || scenario === "await-short-sleep" || scenario === "await-mismatched-duration"
              const argFields = sleep ? number(2, 20_000) : [...text(1, "7"), ...number(2, 30_000)]
              const lifecycle = (update: 2 | 3, result: number[] = []) => stream.write(frame(Uint8Array.from(bytes(1, bytes(update, [
                ...text(1, "wait"), ...bytes(2, bytes(42, [
                  ...bytes(1, update === 2 && scenario === "await-mismatched-duration" ? number(2, 30_000) : argFields),
                  ...result,
                ])),
              ])))))
              lifecycle(2)
              if (!sleep) {
                const env = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!.requestContext.env as { project_folder: string }
                const record = path.join(env.project_folder, "terminals", "7.txt")
                fs.mkdirSync(path.dirname(record), { recursive: true })
                fs.writeFileSync(record, "running\n")
                // Cursor's polls of the record; only some name the wait.
                for (const poll of [50, 51]) {
                  send({ exec_server_message: { id: poll, read_args: { path: record,
                    ...scenario === "await-named-poll" ? { tool_call_id: "wait" } : {} } } })
                }
              }
              const task = [...text(1, scenario === "await-mismatched-task" ? "8" : "7"),
                ...number(2, 30_000), ...text(3, "terminals/7.txt"), ...number(4, 812)]
              const outcome = scenario === "await-sleep" || scenario === "await-mismatched-duration" ? bytes(1, number(2, 20_000))
                : scenario === "await-short-sleep" ? bytes(1, number(2, 4_000))
                : scenario === "await-finished" ? bytes(1, [...task, ...number(7, 0)])
                : scenario === "await-woken" ? bytes(2, [...task, ...text(7, "user_message")])
                : bytes(2, task)
              lifecycle(3, bytes(2, bytes(4, outcome)))
            }
            // A call Cursor ran itself whose result history cannot hold.
            if (scenario === "web-fetch") {
              const fetch = { web_fetch_tool_call: { args: { url: "https://example.com/status" } } }
              send({ interaction_update: { tool_call_started: { call_id: "fetch", tool_call: fetch } } })
              send({ interaction_update: { tool_call_completed: { call_id: "fetch", tool_call: fetch } } })
            }
            // A new file's edit: the provider answers its read with an empty file, then the write goes to the host.
            if (newFileEdit) {
              const target = path.join(root, "created.txt")
              send({ interaction_update: { tool_call_started: { call_id: "edit", tool_call: { edit_tool_call: { args: { path: target } } } } } })
              send({ exec_server_message: { id: 61, read_args: { path: target, tool_call_id: "edit" } } })
              send({ exec_server_message: { id: 2, write_args: { path: target, file_text: "created\n", tool_call_id: "edit" } } })
            } else {
              if (scenario.startsWith("held-wait")) heldWait(2)
              started("second", "echo second")
              send({ exec_server_message: { id: 2, [shellVariant]: { command: "echo second", tool_call_id: "second" } } })
            }
          } else {
            if (postResultAbort) {
              stream.write(frame(Uint8Array.of(0x2a, 0x04, 0x0a, 0x02, 0x08, 0x02)))
            }
            completed("second", "echo second")
            if (scenario.startsWith("held-wait")) {
              const held = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!
              const env = held.requestContext.env as { project_folder: string }
              const record = path.join(env.project_folder, "terminals", "7.txt")
              fs.mkdirSync(path.dirname(record), { recursive: true })
              fs.writeFileSync(record, scenario === "held-wait-shell-ended"
                ? "---\npid: 7\nstatus: succeeded\n---\nJOB-DONE\n---\nexit_code: 0\nelapsed_ms: 10\nended_at: 2026-12-26T00:00:00.000Z\n---\n" : "running\n")
              if (scenario.endsWith("lost-reply")) {
                held.stream.write = () => { throw Object.assign(new Error("Stream closed"), { code: "ERR_HTTP2_STREAM_ERROR" }) }
              }
              if (scenario === "held-wait-text-lost-reply") send({ interaction_update: { text_delta: { text: "new output" } } })
              for (const poll of [50, 51]) {
                send({ exec_server_message: { id: poll, read_args: { path: record,
                  tool_call_id: scenario === "held-wait-own-read" ? `read-${poll}` : "wait" } } })
              }
              // Otherwise the cut follows the second reply, or needs none: the reply itself fails.
              if (scenario === "held-wait-cut") stream.end()
              return
            }
            // A poll after the last result belongs to the cut step itself, so the rebuild would lose it.
            if (scenario === "terminal-poll-after-result") {
              const env = sessionManager.findOpenByOpenCodeSessionId(`ses_result_history_${scenario}`)!.requestContext.env as { project_folder: string }
              send({ exec_server_message: { id: 50, read_args: { path: path.join(env.project_folder, "terminals", "7.txt") } } })
            }
            // A provider answer after the last result belongs to the cut attempt.
            if (scenario === "missing-read-after-result") {
              send({ exec_server_message: { id: 60, read_args: { path: path.join(root, "absent.txt"), tool_call_id: "absent" } } })
            }
            if (scenario === "soft-denied-background-after-result") unsupportedExec(71, 30, "second")
            // A spill write tells the model nothing, wherever the cut falls; any other answer still does.
            if (scenario === "spill-write-after-result" || scenario === "spill-write-cut" || scenario === "spill-write-then-poll") {
              spillWrite("second")
            }
            if (scenario === "spill-write-after-result" || scenario === "spill-write-then-poll") return
            if (scenario === "spill-read-after-result") spillRead(81)
            if (scenario === "malformed-completion" || scenario === "repeated-completion-id") {
              // Independent lifecycle wire: completion #3, call_id #1.
              // The decoder discards the unknown field or duplicate call id.
              const callId = [0x0a, 5, ...Buffer.from("first")]
              const body = [...callId, ...(scenario === "malformed-completion" ? [0x9a, 0x06, 0] : callId)]
              stream.write(frame(Uint8Array.from([0x0a, body.length + 2, 0x1a, body.length, ...body])))
            }
            if (scenario === "unannounced-completion") send({ interaction_update: { tool_call_completed: { call_id: "never-started" } } })
            // Cursor's in-turn summary: InteractionUpdate summary_started #10, summary #9 {summary #1}, summary_completed #11.
            if (scenario === "summarized") {
              for (const update of [bytes(10, []), bytes(9, text(1, "Condensed history")), bytes(11, [])]) {
                stream.write(frame(Uint8Array.from(bytes(1, update))))
              }
            }
            if (scenario === "new-output") send({ interaction_update: { text_delta: { text: "new output" } } })
            // Arrival after a local write does not prove the checkpoint holds its result.
            if (scenario === "unacknowledged-checkpoint") send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
            if (scenario === "final-error") stream.end(frame(Buffer.from('{"error":{"code":"permission_denied"}}'), 2))
            else stream.end() // no checkpoint after either completed result
          }
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        // A route with a measured silent cutoff (src/effective-context-data.ts) checks its seed; others do not.
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
          workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } })
          .languageModel(scenario === "oversized" ? MEASURED : UNMEASURED)
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run both commands" }] }]
        const options = { prompt, headers: { "x-opencode-session-id": `ses_result_history_${scenario}` },
          tools: [
            { type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
            // Without an advertised `read` the provider refuses the read instead of answering it.
            ...(fileReads ? [{ type: "function" as const, name: "read", inputSchema: { type: "object",
              properties: { filePath: { type: "string" } }, required: ["filePath"] } }] : []),
            ...(newFileEdit ? [{ type: "function" as const, name: "write", inputSchema: { type: "object",
              properties: { filePath: { type: "string" }, content: { type: "string" } }, required: ["filePath", "content"] } }] : []),
          ] }
        const read = async () => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            parts.push(value)
          }
          return parts
        }
        // The rebuild seeds every result; this one cannot fit the measured route's context.
        const secondOutput = scenario === "oversized" ? `second completed ${"z".repeat(1_000_000)}` : "second completed"
        for (const output of ["first completed", secondOutput]) {
          const parts = await read()
          const call = parts.find(part => part.type === "tool-call")
          if (!call || call.type !== "tool-call") throw new Error("Expected a host command")
          const text = parts.flatMap(part => part.type === "text-delta" ? [part.delta] : []).join("")
          if (output === "first completed" && (scenario === "text-message-id" || scenario === "text-repeated-message-id")) {
            expect(text).toBe("Checking first.")
          }
          prompt.push({ role: "assistant", content: [
            ...(text ? [{ type: "text" as const, text }] : []),
            { type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) },
          ] })
          prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: output } }] })
        }
        if (scenario === "missing-history" || scenario === "usage-without-result") prompt.splice(1, 2)
        if (scenario === "complete" || scenario === "announced" || scenario === "announced-shell" || scenario === "inline-catalog"
          || scenario === "post-result-abort" || scenario === "text-then-abort" || scenario === "usage-update"
          || scenario === "unacknowledged-checkpoint" || scenario === "terminal-poll"
          || scenario === "missing-read" || scenario === "new-file-edit" || scenario === "soft-denied-background"
          // A wait that timed out, or a sleep that ran its whole length, told the model nothing history lacks.
          || scenario === "await-sleep" || scenario === "await-timed-out" || scenario === "await-named-poll"
          // Polls of a wait that is still open, or that timed out, told the model nothing, replied to or not.
          || scenario === "held-wait" || scenario === "held-wait-cut" || scenario === "held-wait-timed-out"
          || scenario === "held-wait-lost-reply"
          || scenario === "summarized" || scenario === "text-message-id"
          || scenario === "spill-write" || scenario === "spill-write-failed"
          || scenario === "spill-write-after-result" || scenario === "spill-write-cut") {
          const parts = await read()
          expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(parts.some(part => part.type === "tool-call")).toBe(false)
          expect(requests).toHaveLength(2)
          expect(requests[1]!.action.resume_action).toBeUndefined()
          expect(requests[1]!.conversation_id).not.toBe(requests[0]!.conversation_id)
          const text = seedText(requests[1]!.action.user_message_action)
          if (scenario === "text-message-id") {
            expect(text.match(/Checking first\./g)).toHaveLength(1)
            expect(text.indexOf("Checking first.")).toBeLessThan(text.indexOf("first completed"))
          }
          expect(text.match(/first completed/g)).toHaveLength(1)
          expect(text.match(/second completed/g)).toHaveLength(1)
          if (scenario === "text-then-abort") {
            expect(text.match(/Checking both\./g)).toHaveLength(1)
            expect(text.indexOf("Checking both.")).toBeLessThan(text.indexOf("first completed"))
          }
          expect(text).toContain("Do not repeat completed work")
        } else if (scenario === "oversized") {
          // The host compacts on this context overflow instead of retrying.
          const error = await read().catch((caught: unknown) => caught)
          expect(APICallError.isInstance(error)).toBe(true)
          expect(error).toMatchObject({ statusCode: 413, isRetryable: false })
          expect((error as APICallError).message).toMatch(/^prompt is too long/)
          expect((error as APICallError).responseBody).toBe(
            JSON.stringify({ error: { message: (error as APICallError).message } }),
          )
          expect(requests).toHaveLength(1)
        } else {
          expect(await read().catch((error: unknown) => error)).toMatchObject({ isRetryable: false,
            responseHeaders: { "x-should-retry": "false" } })
          expect(requests).toHaveLength(scenario === "followup-before-result" ? 2 : 1)
        }
        expect(delivered).toEqual([1, 2])
        // The provider stored each spill itself, or refused it. A reply after the cut may not arrive.
        if (scenario === "spill-write-failed") expect(spilled).toEqual(["error"])
        else if (scenario === "spill-read" || scenario === "spill-mcp-read") expect(spilled).toEqual(["success", "read"])
        else if (scenario === "spill-write" || scenario === "spill-write-after-result" || scenario.startsWith("spill-write-cursor-call")) {
          expect(spilled).toEqual(["success"])
        }
        // The provider answered each unsupported request itself; nothing reached the host. A request
        // sent just before the cut may be answered after the stream ended.
        if (scenario !== "soft-denied-background-after-result") {
          expect(softDenied).toEqual(scenario === "soft-denied-background" || scenario === "soft-denied-fetch" ? [70] : [])
        }
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  for (const mode of ["answered-grep-glob", "running-held", "running-pump", "malformed-held"] as const) {
    it(`handles mid-Run exec aborts during history recovery (${mode})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-exec-abort-"))
      type RunRequest = { conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }
      const requests: RunRequest[] = []
      const delivered: number[] = []
      let runStream: http2.ServerHttp2Stream | undefined
      // Independent wire bytes (#286): 5:2{1:2} (id=0 omitted), 5:2{1:2{1:0}} (id=N),
      // and 5:2{1:2{1:0,2:0}} (abort with an unknown extra field #2).
      const abortZero = Uint8Array.of(0x2a, 0x02, 0x0a, 0x00)
      const abortId = (id: number) => Uint8Array.of(0x2a, 0x04, 0x0a, 0x02, 0x08, id)
      const abortExtraField = (id: number) => Uint8Array.of(0x2a, 0x06, 0x0a, 0x04, 0x08, id, 0x10, 0x00)

      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          requests.push(message.run_request as RunRequest)
          if (requests.length > 1) {
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          runStream = stream
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          if (mode === "answered-grep-glob") {
            send({ interaction_update: { tool_call_started: { call_id: "grep-0", tool_call: { grep_tool_call: { args: { pattern: "marker" } } } } } })
            send({ exec_server_message: { id: 0, grep_args: { pattern: "marker", path: root, tool_call_id: "grep-0" } } })
          } else {
            send({ interaction_update: { tool_call_started: { call_id: "step-1", tool_call: { shell_tool_call: { args: { command: "echo one", tool_call_id: "step-1" } } } } } })
            send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo one", tool_call_id: "step-1" } } })
          }
        } else if (message.exec_client_message) {
          const id = (message.exec_client_message as { id: number }).id
          const reply = message.exec_client_message as { shell_stream?: { exit?: unknown }; grep_result?: unknown; mcp_result?: unknown }
          if ((!reply.shell_stream?.exit && !reply.grep_result && !reply.mcp_result) || delivered.includes(id)) return
          delivered.push(id)
          if (mode === "answered-grep-glob") {
            if (id === 0) {
              stream.write(frame(abortZero))
              send({ interaction_update: { tool_call_completed: { call_id: "grep-0", tool_call: { grep_tool_call: { args: { pattern: "marker" } } } } } })
              send({ interaction_update: { tool_call_started: { call_id: "glob-1", tool_call: { glob_tool_call: { args: { glob_pattern: "*.ts" } } } } } })
              send({ exec_server_message: { id: 1, mcp_args: { name: "glob", tool_name: "glob", tool_call_id: "glob-1" } } })
            } else {
              stream.write(frame(abortId(1)))
              send({ interaction_update: { tool_call_completed: { call_id: "glob-1", tool_call: { glob_tool_call: { args: { glob_pattern: "*.ts" } } } } } })
              stream.end()
            }
          } else if (id === 1) {
            send({ interaction_update: { tool_call_completed: { call_id: "step-1", tool_call: { shell_tool_call: { args: { command: "echo one", tool_call_id: "step-1" } } } } } })
            if (mode === "running-pump") {
              send({ interaction_update: { tool_requests_listed: { call_count: 2 } } })
              send({ interaction_update: { tool_call_started: { call_id: "step-2", tool_call: { shell_tool_call: { args: { command: "echo two", tool_call_id: "step-2" } } } } } })
              send({ exec_server_message: { id: 2, shell_stream_args: { command: "echo two", tool_call_id: "step-2" } } })
              stream.write(frame(abortId(2)))
              send({ interaction_update: { tool_call_started: { call_id: "step-3", tool_call: { shell_tool_call: { args: { command: "echo three", tool_call_id: "step-3" } } } } } })
              send({ exec_server_message: { id: 3, shell_stream_args: { command: "echo three", tool_call_id: "step-3" } } })
            } else {
              send({ interaction_update: { tool_call_started: { call_id: "step-2", tool_call: { shell_tool_call: { args: { command: "echo two", tool_call_id: "step-2" } } } } } })
              send({ exec_server_message: { id: 2, shell_stream_args: { command: "echo two", tool_call_id: "step-2" } } })
            }
          } else {
            // In running-held, result 2 is dropped by the provider so this branch fires only for running-pump (id=3) or malformed-held (id=2).
            stream.end()
          }
        }
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const key = `ses_exec_abort_${mode}`
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
          workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Search and run" }] }]
        const options = {
          prompt,
          headers: { "x-opencode-session-id": key },
          tools: [
            { type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
            { type: "function" as const, name: "grep", inputSchema: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } } },
            { type: "function" as const, name: "glob", inputSchema: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } } } },
          ],
        }
        const read = async () => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            parts.push(value)
          }
          return parts
        }
        const appendToolStep = (parts: LanguageModelV3StreamPart[], output: (index: number) => string) => {
          const calls = parts.filter((part): part is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => part.type === "tool-call")
          expect(calls.length).toBeGreaterThan(0)
          prompt.push({ role: "assistant", content: calls.map((call) => ({ type: "tool-call" as const, toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) })) })
          prompt.push({ role: "tool", content: calls.map((call, index) => ({ type: "tool-result" as const, toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text" as const, value: output(index) } })) })
        }

        // Step 1
        appendToolStep(await read(), () => "first output")
        // Step 2
        const step2 = await read()
        if (mode === "running-held") {
          const open = sessionManager.findOpenByOpenCodeSessionId(key)!
          runStream!.write(frame(abortId(2)))
          await waitUntil(() => open.pending.get(2)?.aborted === true)
          // Cursor closes the stream after aborting step 2; host still delivers step 2's result to doStream.
          runStream!.end()
        } else if (mode === "malformed-held") {
          const open = sessionManager.findOpenByOpenCodeSessionId(key)!
          runStream!.write(frame(abortExtraField(2)))
          await waitUntil(() => (open.heldFrames?.length ?? 0) > 0)
          expect(open.pending.get(2)?.aborted).toBeUndefined()
          expect(open.heldFrames?.length).toBe(1)
        }
        appendToolStep(step2, (index) => index === 0 ? "second output" : "third output")

        if (mode === "answered-grep-glob") {
          const finalParts = await read()
          expect(finalParts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(requests).toHaveLength(2)
          const seed = seedText(requests[1]!.action.user_message_action)
          expect(seed).toContain("first output")
          expect(seed).toContain("second output")
          expect(delivered).toEqual([0, 1])
        } else {
          expect(await read().catch((error: unknown) => error)).toMatchObject({
            isRetryable: false,
            responseHeaders: { "x-should-retry": "false" },
          })
          expect(requests).toHaveLength(1)
          if (mode === "running-held") expect(delivered).toEqual([1])
          if (mode === "running-pump") expect(delivered).toEqual([1, 3])
          if (mode === "malformed-held") expect(delivered).toEqual([1, 2])
        }
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  // Cursor answers a delivered injection with `user_message_appended` echoing its
  // `message_id` (#159). Independent bytes: InteractionUpdate #6 → user_message #1 →
  // text #1, message_id #2, then a flag and two timestamps (#24–#26).
  const appendedEcho = (text: string, messageId: string, extra: number[] = []) => {
    const field = (fn: number, bytes: Uint8Array) => {
      const tag: number[] = []
      for (let value = (fn << 3) | 2; ; value >>>= 7) {
        if (value < 0x80) { tag.push(value); break }
        tag.push((value & 0x7f) | 0x80)
      }
      const length: number[] = []
      for (let value = bytes.length; ; value >>>= 7) {
        if (value < 0x80) { length.push(value); break }
        length.push((value & 0x7f) | 0x80)
      }
      return Uint8Array.from([...tag, ...length, ...bytes])
    }
    const message = Uint8Array.from([
      ...field(1, Buffer.from(text)), ...field(2, Buffer.from(messageId)),
      0xc0, 0x01, 0x01, 0xc8, 0x01, 0x05, 0xd0, 0x01, 0x06, ...extra,
    ])
    return field(1, field(6, field(1, message)))
  }

  for (const scenario of [
    "echo", "checkpointed", "unmatched-id", "duplicate", "extra-field", "undelivered", "checkpointed-missing",
    "carried-missing", "carried-missing-retry",
  ] as const) {
    it(`rebuilds a post-result drop past its own host note's echo only when history holds the note (${scenario})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-note-echo-"))
      const requests: Array<{ conversation_id: string; action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } } }> = []
      const injections: Array<{ injection_id: string; user_context: { user_message: { text: string; message_id: string } } }> = []
      const delivered: number[] = []
      scripted = (stream, message) => {
        const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
        if (message.run_request) {
          requests.push(message.run_request as typeof requests[number])
          if (requests.length > 1) {
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
            return
          }
          send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
          send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo first", tool_call_id: "first" } } })
          return
        }
        const injection = (message.conversation_action as { inject_context_action?: typeof injections[number] } | undefined)?.inject_context_action
        if (injection) {
          injections.push(injection)
          const { text, message_id } = injection.user_context.user_message
          if (scenario !== "undelivered") {
            send({ interaction_update: { context_injection_state: { injection_id: injection.injection_id, state: { delivered: {} } } } })
          }
          const echo = appendedEcho(text, scenario === "unmatched-id" ? "another-message" : message_id,
            scenario === "extra-field" ? [0x20, 0x01] : [])
          stream.write(frame(echo))
          if (scenario === "duplicate") stream.write(frame(echo))
          // Cursor stores the note; the result written next revokes this checkpoint.
          if (scenario === "checkpointed" || scenario === "checkpointed-missing") {
            send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 8) })
          }
          send({ exec_server_message: { id: 2, shell_stream_args: { command: "echo second", tool_call_id: "second" } } })
          return
        }
        const reply = message.exec_client_message as { id: number; shell_stream?: { exit?: unknown } } | undefined
        if (!reply?.shell_stream?.exit || delivered.includes(reply.id)) return
        delivered.push(reply.id)
        // Cut right after the second result, before any later checkpoint.
        if (reply.id === 2) stream.end()
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        let tokenRequests = 0
        const model = createCursor({ name: "cursor", getAccessToken: async () => {
          if (++tokenRequests === 2 && scenario === "carried-missing-retry") {
            throw new CursorTransportError("Credential service connection reset", { transient: true, replaySafe: true })
          }
          return "example-token"
        }, agentBaseURL: ORIGIN,
          workspaceRoot: root, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run both commands" }] }]
        const options = { prompt, headers: { "x-opencode-session-id": `ses_note_echo_${scenario}` },
          tools: [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
        const read = async () => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            parts.push(value)
          }
          return parts
        }
        // OpenCode 2.x's notice that a background shell finished, after the first result.
        const notice = `<background-result kind="shell" id="job-1" state="completed" command="sleep 1">\nbackground job finished\n</background-result>`
        for (const output of ["first completed", "second completed"]) {
          const parts = await read()
          const call = parts.find(part => part.type === "tool-call")
          if (!call || call.type !== "tool-call") throw new Error("Expected a host command")
          prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
          prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: output } }] })
          if (output === "first completed") prompt.push({ role: "user", content: [{ type: "text", text: notice }] })
        }
        expect(injections.map(injection => injection.user_context.user_message.text)).toEqual([notice])
        // Host history no longer holds the note Cursor already stored.
        if (scenario === "checkpointed-missing" || scenario === "carried-missing" || scenario === "carried-missing-retry") {
          prompt.splice(prompt.findIndex(message => message.role === "user" && message.content.some(part => part.type === "text" && part.text === notice)), 1)
        }
        if (scenario === "echo" || scenario === "checkpointed" || scenario === "carried-missing" || scenario === "carried-missing-retry") {
          const parts = await read()
          expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(requests).toHaveLength(2)
          expect(requests[1]!.action.resume_action).toBeUndefined()
          expect(requests[1]!.conversation_id).not.toBe(requests[0]!.conversation_id)
          const text = seedText(requests[1]!.action.user_message_action)
          expect(text.match(/first completed/g)).toHaveLength(1)
          expect(text.match(/second completed/g)).toHaveLength(1)
          expect(text.match(/background job finished/g)).toHaveLength(1)
          expect(text).toContain("Do not repeat completed work")
          expect(injections).toHaveLength(1)
          expect(tokenRequests).toBe(scenario === "carried-missing-retry" ? 3 : 2)
        } else {
          expect(await read().catch((error: unknown) => error)).toMatchObject({ isRetryable: false,
            responseHeaders: { "x-should-retry": "false" } })
          expect(requests).toHaveLength(1)
        }
        expect(delivered).toEqual([1, 2])
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }

  it("reports a foreign-history rebase over a measured route's context as an overflow, and sends it whole elsewhere", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-rebase-overflow-"))
    let requests = 0
    scripted = (stream, message) => {
      if (!message.run_request) return
      requests++
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
      send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
      send({ interaction_update: { turn_ended: {} } })
      stream.end()
    }
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const cursor = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        workspaceRoot: root, cacheDir: root })
      const model = cursor.languageModel(MEASURED)
      // A tool-less call would be a lifecycle helper, which never rebases.
      const headers = { "x-opencode-session-id": "ses_rebase_overflow" }
      const tools = [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]
      const first = await model.doStream({ headers, tools, prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] })
      for (const reader = hostReader(first.stream); !(await reader.read()).done;) { /* drain */ }
      // Another model answered since, at a length the 200k window cannot hold.
      const error = await Promise.resolve(model.doStream({ headers, tools, prompt: [
        { role: "user", content: [{ type: "text", text: "Hello" }] },
        { role: "assistant", content: [{ type: "text", text: `Other model ${"x".repeat(1_000_000)}` }] },
        { role: "user", content: [{ type: "text", text: "Continue" }] },
      ] })).catch((caught: unknown) => caught)
      expect(APICallError.isInstance(error)).toBe(true)
      expect(error).toMatchObject({ statusCode: 413, isRetryable: false })
      expect((error as APICallError).message).toMatch(/^prompt is too long/)
      expect((error as APICallError).responseBody).toBe(
        JSON.stringify({ error: { message: (error as APICallError).message } }),
      )
      expect(requests).toBe(1)
      // Like Cursor CLI, an unmeasured route gets the whole history; Cursor's harness summarizes what does not fit.
      const other = { "x-opencode-session-id": "ses_rebase_whole" }
      const hello = await cursor.languageModel(UNMEASURED).doStream({ headers: other, tools,
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] })
      for (const reader = hostReader(hello.stream); !(await reader.read()).done;) { /* drain */ }
      const whole = await cursor.languageModel(UNMEASURED).doStream({ headers: other, tools, prompt: [
        { role: "user", content: [{ type: "text", text: "Hello" }] },
        { role: "assistant", content: [{ type: "text", text: `Other model ${"x".repeat(1_000_000)}` }] },
        { role: "user", content: [{ type: "text", text: "Continue" }] },
      ] })
      for (const reader = hostReader(whole.stream); !(await reader.read()).done;) { /* drain */ }
      expect(requests).toBe(3)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      setHostCacheDirOverride(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("counts the system prompt once when it checks a rebase against a measured route's context", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-rebase-system-"))
    let requests = 0
    scripted = (stream, message) => {
      if (!message.run_request) return
      requests++
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
      send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
      send({ interaction_update: { turn_ended: {} } })
      stream.end()
    }
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        workspaceRoot: root, cacheDir: root }).languageModel(MEASURED)
      const headers = { "x-opencode-session-id": "ses_rebase_system_once" }
      const tools = [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]
      const pads = measuredPromptPads(MEASURED)
      const system = { role: "system" as const, content: `Host system prompt ${"s".repeat(pads.systemChars)}` }
      const first = await model.doStream({ headers, tools, prompt: [system, { role: "user", content: [{ type: "text", text: "Hello" }] }] })
      for (const reader = hostReader(first.stream); !(await reader.read()).done;) { /* drain */ }
      // Fits when the system prompt is counted once; overflows if it is counted twice.
      const rebased = await model.doStream({ headers, tools, prompt: [
        system,
        { role: "user", content: [{ type: "text", text: "Hello" }] },
        { role: "assistant", content: [{ type: "text", text: `Other model ${"x".repeat(pads.historyChars)}` }] },
        { role: "user", content: [{ type: "text", text: "Continue" }] },
      ] })
      for (const reader = hostReader(rebased.stream); !(await reader.read()).done;) { /* drain */ }
      expect(requests).toBe(2)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      setHostCacheDirOverride(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  for (const [afterResult, rejectReplacement] of [[false, false], [true, false], [true, true]] as const) {
    it(`only resumes a checkpoint received after the result (after: ${afterResult}, expired replacement: ${rejectReplacement})`, async () => {
      const checkpoint = Uint8Array.of(10, 1, 7)
      let resumed = false
      let renewals = 0
      scripted = (stream, message) => {
        const send = (message: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", message)))
        if (message.run_request) {
          runs++
          resumed = !!(message.run_request as { action?: { resume_action?: unknown } }).action?.resume_action
          if (resumed) {
            if (rejectReplacement && runs === 2) {
              stream.end(frame(Buffer.from('{"error":{"code":"unauthenticated"}}'), 2))
              return
            }
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          } else {
            send({ exec_server_message: { id: 1, shell_stream_args: { command: "echo done", tool_call_id: "command" } } })
            // This frame arrives while the host tool is outstanding. The held
            // reader may queue it until after the host has delivered its result.
            if (!afterResult) send({ conversation_checkpoint_update: checkpoint })
          }
        } else if (message.exec_client_message) {
          if (afterResult) {
            send({ interaction_update: { tool_call_completed: { call_id: "command" } } })
            send({ conversation_checkpoint_update: checkpoint })
          }
          send({ interaction_update: { thinking_delta: { text: "after the command" } } })
          stream.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
        }
      }
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-result-checkpoint-"))
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({
          name: "cursor", agentBaseURL: ORIGIN, cacheDir: root,
          getAccessToken: async request => {
            if (request?.forceRefresh) renewals++
            return renewals ? "renewed-test-token" : "example-token"
          },
          retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
        }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run echo done" }] }]
        const options = {
          prompt,
          tools: [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }],
          headers: { "x-opencode-session-id": `ses_result_checkpoint_${afterResult}` },
        }
        const read = async (options: LanguageModelV3CallOptions) => {
          const parts: LanguageModelV3StreamPart[] = []
          const { stream } = await model.doStream(options)
          const reader = hostReader(stream)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) return parts
            parts.push(value)
          }
        }
        const first = await read(options)
        const call = first.find(part => part.type === "tool-call")
        if (!call || call.type !== "tool-call") throw new Error("Expected the shell call")
        await new Promise<void>(resolve => setImmediate(resolve))
        prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
        prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: "done" } }] })
        if (afterResult) {
          const parts = await read(options)
          expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
          expect(resumed).toBe(true)
          expect(runs).toBe(rejectReplacement ? 3 : 2)
          expect(renewals).toBe(rejectReplacement ? 1 : 0)
        } else {
          const error = await read(options).catch((error: unknown) => error)
          expect(error).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
          expect(resumed).toBe(false)
          expect(runs).toBe(1)
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }
})

describe("a Run lost while the host ran its call", () => {
  type Request = { conversation_id: string; conversation_state?: Uint8Array
    action: { resume_action?: unknown; summarize_action?: unknown; user_message_action?: { user_message: { text: string } } } }
  type Prompt = LanguageModelV3CallOptions["prompt"]
  const user = (value: string) => ({ role: "user" as const, content: [{ type: "text" as const, text: value }] })
  const assistant = (value: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text: value }] })
  const read = async (model: LanguageModelV3, options: LanguageModelV3CallOptions) => {
    const parts: LanguageModelV3StreamPart[] = []
    const reader = hostReader((await model.doStream(options)).stream)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return parts
      parts.push(value)
    }
  }
  const append = (prompt: Prompt, parts: LanguageModelV3StreamPart[], output: string, outcome: "finished" | "interrupted" = "finished") => {
    const call = parts.find((part) => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected a host tool call")
    const { toolCallId, toolName } = call
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input: JSON.parse(call.input) }] })
    prompt.push({ role: "tool", content: [outcome === "finished"
      ? { type: "tool-result", toolCallId, toolName, output: { type: "text", value: output } }
      : { type: "tool-result", toolCallId, toolName, output: { type: "error-text", value: output },
          // What the 2.x plugin attaches to a call the host stopped.
          providerOptions: { cursor: { [TOOL_RESULT_STATUS_KEY]: { callID: toolCallId, status: "error", failure: { type: "aborted", text: output } } } } }] })
  }
  const checkpointOf = (run: number) => Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, run)

  /**
   * Run 1 checkpoints its first command's result and asks for a second one; `lose` then drops it
   * while the host still runs that command. Later Runs answer and end their turn unless `later` takes them.
   */
  const withLostRun = async (
    test: (run: {
      model: LanguageModelV3; options: LanguageModelV3CallOptions; prompt: Prompt; requests: Request[]; key: string
      second: LanguageModelV3StreamPart[]; lose: (how?: "error" | "eof") => Promise<void>
    }) => Promise<void>,
    later?: (request: number, stream: http2.ServerHttp2Stream, send: (value: Record<string, unknown>) => void) => boolean,
  ) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-lost-run-"))
    const key = "ses_lost_run"
    const requests: Request[] = []
    // Its own connection: one of the losses below is a dropped connection.
    const { port } = server.address() as net.AddressInfo
    const connect = () => {
      const connection = http2.connect(`http://127.0.0.1:${port}`)
      connection.on("error", () => {})
      cacheHttp2SessionForTests(ORIGIN, connection)
      return connection
    }
    let connection = connect()
    let first!: http2.ServerHttp2Stream
    let asked = false
    scripted = (stream, message) => {
      const send = (value: Record<string, unknown>) => { stream.write(frame(encodeMessage("AgentServerMessage", value))) }
      if (message.run_request) {
        requests.push(message.run_request as Request)
        const { action } = message.run_request as Request
        if (requests.length === 1) {
          first = stream
          send({ exec_server_message: { id: 1, shell_args: { command: "echo first", tool_call_id: "first" } } })
          return
        }
        if (later?.(requests.length, stream, send)) return
        if (action.summarize_action) send({ interaction_update: { summary: { summary: "CURSOR_SUMMARY" } } })
        send({ conversation_checkpoint_update: checkpointOf(requests.length) })
        send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
        return
      }
      if (stream !== first || !(message.exec_client_message as { shell_result?: unknown } | undefined)?.shell_result) return
      if (asked) {
        // The second result reached the Run it belongs to.
        send({ interaction_update: { tool_call_completed: { call_id: "second" } } })
        send({ conversation_checkpoint_update: checkpointOf(9) })
        send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
      } else {
        asked = true
        send({ interaction_update: { tool_call_completed: { call_id: "first" } } })
        send({ conversation_checkpoint_update: checkpointOf(1) })
        send({ exec_server_message: { id: 2, shell_args: { command: "echo second", tool_call_id: "second" } } })
      }
    }
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
        workspaceRoot: root, retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const prompt: Prompt = [user("Run both commands")]
      const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key },
        tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }] }
      append(prompt, await read(model, options), "first completed")
      const second = await read(model, options)
      const lose = async (how: "error" | "eof" = "eof") => {
        const held = sessionManager.findOpenByOpenCodeSessionId(key)!
        expect(held.pending.size).toBe(1)
        if (how === "error") {
          connection.destroy()
          connection = connect()
        } else first.end()
        await waitUntil(() => held.closed)
        expect(sessionManager.classify(held.sessionId, 2)).toEqual({ kind: "terminal", reason: how === "error" ? "remote-error" : "remote-clean-close" })
      }
      await test({ model, options, prompt, requests, key, second, lose })
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      connection.destroy()
      setHostCacheDirOverride(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  const expectRebuilt = (request: Request | undefined, previous: Request) => {
    expect(request!.conversation_id).not.toBe(previous.conversation_id)
    expect(request!.conversation_state?.length ?? 0).toBe(0)
    const seed = seedText(request!.action.user_message_action)
    expect(seed.match(/first completed/g)).toHaveLength(1)
    expect(seed.match(/second completed/g)).toHaveLength(1)
    return seed
  }
  const expectWarm = (request: Request | undefined, previous: Request, checkpoint: Uint8Array) => {
    expect(request!.conversation_id).toBe(previous.conversation_id)
    expect(request!.conversation_state).toEqual(checkpoint)
  }

  for (const how of ["error", "eof"] as const) {
    it(`rebuilds the next prompt once with the result that finished after the Run was lost (${how})`, () =>
      withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
        await lose(how)
        append(prompt, second, "second completed")
        prompt.push(user("What did they print?"))
        await read(model, options)
        expect(requests).toHaveLength(2)
        expect(expectRebuilt(requests[1], requests[0]!)).toContain("What did they print?")

        prompt.push(assistant("Cursor answer"), user("And now?"))
        await read(model, options)
        expect(requests).toHaveLength(3)
        expectWarm(requests[2], requests[1]!, checkpointOf(2))
      }))
  }

  it("resumes the checkpoint when the host interrupted the lost call, or history has no result for it", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      const withoutResult: Prompt = [...prompt, user("Never mind")]
      append(prompt, second, "Tool execution aborted", "interrupted")
      prompt.push(user("Never mind"))
      await read(model, options)
      expectWarm(requests[1], requests[0]!, checkpointOf(1))

      await read(model, { ...options, prompt: [...withoutResult, assistant("Cursor answer"), user("Go on")] })
      expectWarm(requests[2], requests[0]!, checkpointOf(2))
    }))

  it("resumes the checkpoint when the user stopped the lost call's OpenCode 2.x shell", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      // The host reports it as an ordinary failure, not as `aborted`.
      const text = "partial\n\nCommand interrupted by the user (shell ID: sh_1)."
      append(prompt, second, text, "interrupted")
      const [result] = prompt.at(-1)!.content as unknown as [{ toolCallId: string; toolName: string; providerOptions: unknown }]
      result.toolName = "shell"
      result.providerOptions = { cursor: { [TOOL_RESULT_STATUS_KEY]: { callID: result.toolCallId, status: "error", failure: { type: "tool.execution", text } } } }
      prompt.push(user("Never mind"))
      await read(model, options)
      expectWarm(requests[1], requests[0]!, checkpointOf(1))
    }))

  it("resumes the checkpoint when OpenCode 1.x lists the lost call as interrupted", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      append(prompt, second, "Tool execution aborted")
      prompt.push(user("Never mind"))
      const call = second.find((part) => part.type === "tool-call")!
      const interrupted = (calls: string[]) => ({ ...options, providerOptions: { cursor: { [CURSOR_INTERRUPTED_CALLS_OPTION]: calls } } })
      await read(model, interrupted([(call as { toolCallId: string }).toolCallId]))
      expectWarm(requests[1], requests[0]!, checkpointOf(1))

      // Another call's interruption says nothing about this one.
      prompt.push(assistant("Cursor answer"), user("Go on"))
      await read(model, interrupted(["cursor_other_1"]))
      expect(requests[2]!.conversation_id).not.toBe(requests[1]!.conversation_id)
    }))

  it("stays warm after a turn that ended normally", () =>
    withLostRun(async ({ model, options, prompt, requests, second }) => {
      append(prompt, second, "second completed")
      await read(model, options)
      prompt.push(assistant("Cursor answer"), user("Next"))
      await read(model, options)
      expect(requests).toHaveLength(2)
      expectWarm(requests[1], requests[0]!, checkpointOf(9))
    }))

  it("keeps every result when Cursor cannot restore the checkpoint", () =>
    withLostRun(async ({ model, options, prompt, requests, second }) => {
      append(prompt, second, "second completed")
      await read(model, options)
      prompt.push(assistant("Cursor answer"), user("Next"))
      await read(model, options)
      expect(requests).toHaveLength(3)
      expectWarm(requests[1], requests[0]!, checkpointOf(9))
      expectRebuilt(requests[2], requests[1]!)
    }, (request, stream, send) => {
      if (request !== 2) return false
      stream.once("data", () => stream.end(frame(Buffer.from('{"error":{"code":"unavailable","message":"missing blob"}}'), 2)))
      send({ kv_server_message: { id: 1, get_blob_args: { blob_id: Uint8Array.from({ length: 32 }, (_, i) => 200 + (i % 50)) } } })
      return true
    }))

  it("stays warm after the same turn already took the lost call's result", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      append(prompt, second, "second completed")
      await read(model, options)
      // Every step's result, not only the lost one's.
      expectRebuilt(requests[1], requests[0]!)
      prompt.push(assistant("Cursor answer"), user("Next"))
      await read(model, options)
      expectWarm(requests[2], requests[1]!, checkpointOf(2))
    }))

  it("keeps every result when the rebuilt Run fails before it did anything", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      append(prompt, second, "second completed")
      await read(model, options)
      expect(requests).toHaveLength(3)
      expectRebuilt(requests[1], requests[0]!)
      expectRebuilt(requests[2], requests[1]!)
    }, (request, stream) => {
      if (request !== 2) return false
      stream.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
      return true
    }))

  it("leaves the rebuild to the user's turn when a title or session.generate call comes first", () =>
    withLostRun(async ({ model, options, prompt, requests, key, second, lose }) => {
      await lose()
      append(prompt, second, "second completed")
      await read(model, { ...options, tools: [], prompt: [...prompt, user("Generate a title")] })
      await read(model, { ...options, prompt: [...prompt, user("Side question")],
        providerOptions: { cursor: { [CURSOR_SESSION_GENERATE_OPTION]: true } } })
      expect(requests).toHaveLength(3)
      // The title keeps its ordinary seed, without tool results.
      expect(seedText(requests[1]!.action.user_message_action)).not.toContain("second completed")
      expect(peekConversationId(key)).toBe(requests[0]!.conversation_id)

      prompt.push(user("What did they print?"))
      await read(model, options)
      expectRebuilt(requests[3], requests[0]!)
    }))

  for (const failure of ["before a checkpoint", "after a checkpoint"] as const) {
    it(`handles a rebuilt Run that fails ${failure}`, () =>
      withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
        await lose()
        append(prompt, second, "second completed")
        prompt.push(user("What did they print?"))
        await read(model, options).catch(() => {})
        expectRebuilt(requests[1], requests[0]!)

        // The host keeps what the failed Run showed.
        prompt.push(assistant("Partial answer"), user("Please answer"))
        await read(model, options)
        expect(requests).toHaveLength(3)
        // The failed rebuild never saved the results, so only host history has them.
        if (failure === "before a checkpoint") expectRebuilt(requests[2], requests[1]!)
        else expectWarm(requests[2], requests[1]!, checkpointOf(2))
      }, (request, stream, send) => {
        if (request !== 2) return false
        if (failure === "after a checkpoint") send({ conversation_checkpoint_update: checkpointOf(2) })
        send({ interaction_update: { text_delta: { text: "Partial answer" } } })
        stream.end(frame(Buffer.from('{"error":{"code":"permission_denied"}}'), 2))
        return true
      }))
  }

  it("imports host history when the session is compacted after the loss, and stays warm afterwards", () =>
    withLostRun(async ({ model, options, prompt, requests, second, lose }) => {
      await lose()
      append(prompt, second, "second completed")
      await read(model, { ...options, tools: [], prompt: [...prompt, user("Summarize the conversation")],
        providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true } } })
      // The import holds the lost result; the summary then runs on it.
      const seeded = expectRebuilt(requests[1], requests[0]!)
      expect(seeded).toContain("Run both commands")
      const summarized = requests.findIndex((request) => request.action.summarize_action)
      expect(summarized).toBe(2)
      expect(requests[2]!.conversation_id).toBe(requests[1]!.conversation_id)

      await read(model, { ...options, prompt: [user("What did we do so far?"), assistant("CURSOR_SUMMARY"), user("Go on")] })
      expect(requests).toHaveLength(4)
      expectWarm(requests[3], requests[1]!, checkpointOf(3))
    }))
})

describe("follow-up checkpoint arrival", () => {
  it("resumes a progress follow-up checkpoint received before reopen returns", async () => {
    const checkpoint = Uint8Array.of(10, 1, 8)
    let firstRun: http2.ServerHttp2Stream | undefined
    const requests: Record<string, unknown>[] = []
    scripted = (run, message) => {
      if (!message.run_request) return
      const request = message.run_request as Record<string, unknown>
      requests.push(request)
      const send = (message: Record<string, unknown>) => run.write(frame(encodeMessage("AgentServerMessage", message)))
      if (requests.length === 1) {
        firstRun = run
        send({ conversation_checkpoint_update: Uint8Array.of(10, 1, 7) })
        send({ interaction_update: { text_delta: { text: "Checking the workspace" } } })
      } else if (requests.length === 2) {
        send({ conversation_checkpoint_update: checkpoint })
        send({ interaction_update: { thinking_delta: { text: "Continuing the follow-up" } } })
        run.end(frame(Buffer.from('{"error":{"code":"unavailable"}}'), 2))
      } else {
        send({ interaction_update: { text_delta: { text: "Finished." } } })
        send({ interaction_update: { turn_ended: {} } })
        run.end()
      }
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-followup-checkpoint-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const key = "ses_progress_early_checkpoint"
      const model = createCursor({
        name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
      }).languageModel("composer-2.5")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Check the workspace" }] }],
        tools: [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }],
        headers: { "x-opencode-session-id": key },
      })
      let wrapped = false
      let arrivedBeforeReopenReturned = false
      const parts: LanguageModelV3StreamPart[] = []
      const reader = hostReader(stream)
      for (;;) {
        const { done, value: part } = await reader.read()
        if (done) break
        parts.push(part)
        if (part.type !== "text-delta" || wrapped) continue
        wrapped = true
        const session = sessionManager.findOpenByOpenCodeSessionId(key)!
        const reopen = session.reopenWithUserMessage!
        session.reopenWithUserMessage = async (text, signal) => {
          const before = lastFrameArrival()
          await reopen(text, signal)
          // Force the replacement's frames into the transport queue while the
          // caller still awaits reopen (as while draining the previous stream).
          await waitUntil(() => lastFrameArrival() > before)
          arrivedBeforeReopenReturned = true
        }
        firstRun!.write(frame(encodeMessage("AgentServerMessage", { interaction_update: { turn_ended: {} } })))
      }
      expect(arrivedBeforeReopenReturned).toBe(true)
      expect(requests).toHaveLength(3)
      expect(requests[2]).toMatchObject({ action: { resume_action: {} }, conversation_state: checkpoint,
        conversation_id: requests[0]!.conversation_id })
      expect(parts.some(part => part.type === "text-delta" && part.delta === "Finished.")).toBe(true)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("Run errors as the host sees them", () => {
  for (const method of ["doStream", "doGenerate"] as const) {
    for (const failure of ["empty token", "rejected login"] as const) {
      it(`ends ${method} on a pre-stream ${failure} without opening a Run`, async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-run-auth-error-"))
        let requests = 0
        const authError = new CursorAuthError("Cursor login expired; sign in again")
        try {
          const model = createCursor({
            name: "cursor",
            cacheDir: root,
            getAccessToken: async () => {
              requests++
              if (failure === "rejected login") throw authError
              return ""
            },
          }).languageModel("composer-2.5")
          let caught: unknown
          try {
            await model[method]({
              prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
              headers: { "x-opencode-session-id": `ses_auth_${method}_${failure}` },
            })
          } catch (error) {
            caught = error
          }
          expect(APICallError.isInstance(caught)).toBe(true)
          expect(caught).toMatchObject({
            statusCode: 401,
            isRetryable: false,
            responseHeaders: { "x-should-retry": "false" },
          })
          expect((caught as APICallError).responseBody).toBe(
            JSON.stringify({ error: { message: (caught as APICallError).message } }),
          )
          expect((caught as APICallError).cause).toBeInstanceOf(CursorAuthError)
          if (failure === "rejected login") expect((caught as APICallError).cause).toBe(authError)
          expect(requests).toBe(1)
          expect(runs).toBe(0)
        } finally {
          fs.rmSync(root, { recursive: true, force: true })
        }
      })
    }
  }

  it("reports a request Cursor declared not retryable as a 400 APICallError, without a provider retry", async () => {
    trailer = {
      error: { code: "invalid_argument", message: "Error", details: [{ type: "aiserver.v1.ErrorDetails", value: POLICY_BLOCK }] },
    }
    const error = await streamError("ses_policy_block")

    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({ statusCode: 400, isRetryable: false })
    expect((error as Error).message).toBe("Cursor API error (code=invalid_argument): Request blocked by Anthropic " +
      "We are unable to complete this request because it was blocked under Anthropic's Usage Policy.")
    expect(runs).toBe(1)
  }, 30_000)

  it.each([
    ["with", [{ type: "aiserver.v1.ErrorDetails", value: CONTENT_REFUSAL }]],
    ["without", undefined],
  ])("reports a content refusal %s ErrorDetails as a refused request, not a login failure", async (_, details) => {
    trailer = { error: { code: "unauthenticated", message: "The provider refused to serve this request based on the content", details } }
    let renewals = 0
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-content-refusal-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({
        name: "cursor", agentBaseURL: ORIGIN, cacheDir: root,
        getAccessToken: async (request) => {
          if (request?.forceRefresh) renewals++
          return "example-token"
        },
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
      }).languageModel("composer-2.5")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        headers: { "x-opencode-session-id": "ses_content_refusal" },
      } as LanguageModelV3CallOptions)
      const error = await (async () => {
        for (const reader = hostReader(stream); !(await reader.read()).done;) { /* drain */ }
      })().then(() => undefined, (caught: unknown) => caught)

      expect(APICallError.isInstance(error)).toBe(true)
      expect({ status: (error as APICallError).statusCode, runs, renewals }).toEqual({ status: 400, runs: 1, renewals: 0 })
      expect(error).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      // OpenCode 2 classifies this provider code as `provider.content-filter`.
      expect((error as APICallError).data).toEqual({ error: { code: "content_filter" } })
      expect((error as APICallError).responseBody).toBe(
        JSON.stringify({ error: { message: (error as Error).message, code: "content_filter" } }),
      )
      expect((error as Error).message).toBe("Cursor refused the request: The provider refused to serve this request based on the content")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  // OpenCode 2.6 reads the status, `x-should-retry` and body of a mid-stream failure only from an `error` part
  // (upstream packages/core/src/aisdk.ts `failure`); a stream that rejects is an unknown failure, which it retries.
  it.each([
    ["a final verdict", { code: "invalid_argument", message: "Error", details: [{ type: "aiserver.v1.ErrorDetails", value: POLICY_BLOCK }] }, 400],
    ["a content refusal", { code: "unauthenticated", message: "The provider refused to serve this request based on the content" }, 400],
    ["a spent retry budget", { code: "unavailable" }, 400],
  ])("hands the host %s as an error part and ends the stream", async (label, error, statusCode) => {
    trailer = { error }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-error-part-"))
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({
        name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
        retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
      }).languageModel("composer-2.5")
      const call = (session: string) => ({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
        headers: { "x-opencode-session-id": session },
      }) as LanguageModelV3CallOptions
      const parts: LanguageModelV3StreamPart[] = []
      const reader = (await model.doStream(call(`ses_part_${label}`))).stream.getReader()
      for (let step = await reader.read(); !step.done; step = await reader.read()) parts.push(step.value)

      expect(parts.map((part) => part.type)).toEqual(["stream-start", "error"])
      const failure = (parts[1] as { error: unknown }).error as APICallError
      expect(APICallError.isInstance(failure)).toBe(true)
      expect(failure).toMatchObject({ statusCode, responseHeaders: { "x-should-retry": "false" } })
      expect(JSON.parse(failure.responseBody!).error.message).toBe(failure.message)

      const generated = await Promise.resolve(model.doGenerate(call(`ses_generate_${label}`))).catch((caught: unknown) => caught)
      expect(APICallError.isInstance(generated)).toBe(true)
      expect(generated).toMatchObject({ statusCode, isRetryable: false })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it.each(["throw", "drain"])("ends a failed missing-file reply (%s) with one terminal error part", async (mode) => {
    await withTempHostCache(async (root) => {
      const key = `ses_failed_reply_${mode}`
      let peer: http2.ServerHttp2Stream | undefined
      scripted = (run, message) => {
        if (!message.run_request) return
        runs++
        peer = run
        run.write(frame(encodeMessage("AgentServerMessage", {
          interaction_update: { text_delta: { text: "Checking" } },
        })))
      }
      cacheHttp2SessionForTests(ORIGIN, client)
      const model = createCursor({
        name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root,
      }).languageModel("composer-2.5")
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Check" }] }],
        tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } }],
        headers: { "x-opencode-session-id": key },
      })
      const parts: LanguageModelV3StreamPart[] = []
      const reader = stream.getReader()
      for (let step = await reader.read(); !step.done; step = await reader.read()) {
        parts.push(step.value)
        if (step.value.type !== "text-delta") continue
        const session = sessionManager.findOpenByOpenCodeSessionId(key)!
        session.stream.write = () => {
          if (mode === "throw") throw new Error("reply write failed")
          return false
        }
        session.stream.waitForDrain = async () => { throw new Error("drain failed") }
        peer!.write(frame(encodeMessage("AgentServerMessage", {
          exec_server_message: { id: 21, read_args: { path: path.join(root, "absent.txt") } },
        })))
      }
      expect(parts.filter(part => part.type === "error" || part.type === "finish")).toHaveLength(1)
      const last = parts.at(-1)
      if (last?.type !== "error" || !APICallError.isInstance(last.error)) throw new Error("Expected terminal APICallError")
      expect(last.error).toMatchObject({ statusCode: 400, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      expect(JSON.parse(last.error.responseBody!).error.message).toBe(last.error.message)
      expect(runs).toBe(1)
      expect(sessionManager.findOpenByOpenCodeSessionId(key)).toBeUndefined()
    })
  })

  it("keeps an error without a Cursor verdict as the provider error", async () => {
    trailer = { error: { code: "invalid_argument" } }
    const error = await streamError("ses_plain_error")

    expect(APICallError.isInstance(error)).toBe(false)
    expect(error).toBeInstanceOf(CursorServerError)
    expect((error as Error).message).toBe("Cursor API error (code=invalid_argument)")
    expect(runs).toBe(1)
  }, 30_000)

  it("stops host retries after the Run retry budget is spent", async () => {
    trailer = { error: { code: "unavailable" } }
    const error = await streamError("ses_terminal_budget")

    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({
      statusCode: 400,
      isRetryable: false,
      responseHeaders: { "x-should-retry": "false" },
    })
    const cause = (error as APICallError).cause
    expect(cause).toBeInstanceOf(CursorRetryExhaustedError)
    expect(cause).toMatchObject({ transient: false, replaySafe: false, code: "unavailable" })
    expect(runs).toBe(2)
  }, 30_000)

  it("reports High Load as a final server error once the Run retries are spent, not as a usage limit", async () => {
    // ErrorDetails{error:RESOURCE_EXHAUSTED, details{title:"High Load", is_retryable:true}}
    const title = Buffer.from("High Load")
    const details = [0x0a, title.length, ...title, 0x20, 0x01]
    const value = Buffer.from([0x08, 41, 0x12, details.length, ...details]).toString("base64")
    trailer = { error: { code: "resource_exhausted", message: "Error", details: [{ type: "aiserver.v1.ErrorDetails", value }] } }
    const error = await streamError("ses_high_load")

    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({ statusCode: 400, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
    const cause = (error as APICallError).cause
    expect(cause).toBeInstanceOf(CursorRetryExhaustedError)
    expect(cause).toMatchObject({ code: "resource_exhausted", cursorError: 41 })
    expect(runs).toBe(2)
  }, 30_000)

  // Cursor CLI sends the same action again. The provider cannot, because the
  // host already shows the reasoning, so the host retries the turn.
  it("leaves the retry to the host after output only, before any checkpoint", async () => {
    trailer = { error: { code: "unavailable" } }
    partialOutput = true
    const error = await streamError("ses_host_retry")

    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({
      statusCode: undefined,
      isRetryable: true,
      responseHeaders: { "x-should-retry": "true" },
    })
    expect((error as Error).message).not.toContain("automatic retry unsafe")
    const cause = (error as APICallError).cause
    expect(cause).toMatchObject({ hostRetryable: true, transient: false, replaySafe: false, code: "unavailable" })
    expect(runs).toBe(1)
  }, 30_000)

  it.each([[1, true], [2, false]])("retries after a text delta with %i message id(s) only when its shape is known", async (ids, retryable) => {
    trailer = { error: { code: "unavailable" } }
    partialOutput = textDeltaWithId("Already delivered", ids)
    // A call without tools holds its text, so nothing would have reached the host.
    const error = await streamError(`ses_text_message_id_${ids}`,
      [{ type: "function", name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }])

    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({ isRetryable: retryable, responseHeaders: { "x-should-retry": String(retryable) } })
    expect((error as Error).message.includes("automatic retry unsafe")).toBe(!retryable)
    expect(runs).toBe(1)
  }, 30_000)
})

describe("retry limits across OpenCode calls", () => {
  it("also budgets transient setup errors and refuses ambiguous uploads", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-setup-retry-budget-"))
    let renewals = 0
    let ambiguous = false
    let transient = true
    const model = createCursor({
      name: "cursor", agentBaseURL: ORIGIN, cacheDir: root,
      getAccessToken: async () => {
        renewals++
        throw new CursorTransportError("connection reset", { transient, replaySafe: !ambiguous, code: "ECONNRESET" })
      },
    }).languageModel("composer-2.5")
    const attempt = async (): Promise<unknown> => {
      try {
        return await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
          headers: { "x-opencode-session-id": "ses_setup_retries" },
        })
      } catch (error) { return error }
    }
    try {
      const setupAttempts = []
      for (let i = 0; i < 10; i++) {
        const error = await attempt() as { isRetryable?: boolean; message?: string }
        setupAttempts.push({
          i,
          isRetryable: error?.isRetryable ?? null,
          mentionsVisibleOutput: String(error?.message ?? "").includes("after visible output"),
        })
      }
      expect(setupAttempts).toEqual(Array.from({ length: 10 }, (_, i) => ({
        i,
        isRetryable: true,
        mentionsVisibleOutput: false,
      })))
      expect(await attempt()).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      expect(renewals).toBe(11)
      await notifyHostInterrupt("ses_setup_retries", "test-stop")
      ambiguous = true
      expect(await attempt()).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      transient = false
      expect(await attempt()).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
      expect(runs).toBe(0)
    } finally {
      setHostCacheDirOverride(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  for (const [endless, maxAttempts, retries, reminderParts, incomplete] of [
    [false, undefined, 3, false, false], [false, 2, 1, false, false], [true, 2, 14, false, false],
    [false, undefined, 3, true, false], [false, 2, 1, true, false], [true, 2, 14, true, false],
    [false, undefined, 10, true, true],
  ] as const) {
    it(`bounds output-only host retries (endless=${endless}, maxAttempts=${maxAttempts}, reminderParts=${reminderParts}, bareEOF=${incomplete})`, async () => {
      const saved = process.env.CURSOR_ENDLESS_RETRIES
      if (endless) process.env.CURSOR_ENDLESS_RETRIES = "true"
      else delete process.env.CURSOR_ENDLESS_RETRIES
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-host-retry-budget-"))
      cacheHttp2SessionForTests(ORIGIN, client)
      trailer = { error: { code: "unavailable" } }
      partialOutput = true
      bareEof = incomplete
      const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Hello" }] }]
      const attempt = async () => {
        // Hosts may reload the SDK model between retries. State belongs to the turn.
        const model = createCursor({
          name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
          retry: { maxAttempts, baseDelayMs: 1, maxDelayMs: 1 },
        }).languageModel("composer-2.5")
        try {
          // A plugin transforms this request, not the host's stored history.
          const requestPrompt = structuredClone(prompt)
          const last = requestPrompt.at(-1)
          if (reminderParts && last?.role === "user") last.content.push({ type: "text",
            text: `<system-reminder>Pending task reminder ${runs}</system-reminder>` })
          const { stream } = await model.doStream({ prompt: requestPrompt, headers: { "x-opencode-session-id": "ses_repeated_output" } })
          const reader = hostReader(stream)
          while (!(await reader.read()).done) { /* drain host-visible output */ }
        } catch (error) { return error }
        return undefined
      }
      try {
        const continued = []
        for (let i = 0; i < retries; i++) {
          const error = await attempt() as { isRetryable?: boolean; responseHeaders?: Record<string, string> }
          continued.push({
            i,
            isRetryable: error?.isRetryable ?? null,
            retry: error?.responseHeaders?.["x-should-retry"] ?? null,
          })
          // OpenCode 2.5.1 retries a failed stream with the turn's own prompt:
          // `runner/to-llm-message.ts` cuts the failed reply back to its last
          // tool result that ran, here none, and adds no message of its own.
        }
        expect(continued).toEqual(Array.from({ length: retries }, (_, i) => ({
          i,
          isRetryable: true,
          retry: "true",
        })))
        expect(runs).toBe(retries)
        if (endless) {
          trailer = { error: { code: "permission_denied" } }
          expect(await attempt()).toMatchObject({ isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
        } else {
          expect(await attempt()).toMatchObject({ isRetryable: false, statusCode: 400, responseHeaders: { "x-should-retry": "false" } })
          expect(runs).toBe(retries + 1)
          // After a final error the user's next message is a new turn with its
          // own allowance, which its host retries share.
          prompt.push({ role: "user", content: [{ type: "text", text: "Please continue" }] })
          const next = []
          for (let i = 0; i < retries; i++) {
            const error = await attempt() as { isRetryable?: boolean }
            next.push({ i, isRetryable: error?.isRetryable ?? null })
          }
          expect(next).toEqual(Array.from({ length: retries }, (_, i) => ({ i, isRetryable: true })))
          expect(await attempt()).toMatchObject({ isRetryable: false })
          // A later identical user message is a new turn, even in the same session.
          prompt.push({ role: "user", content: [{ type: "text", text: "Hello" }] })
          expect(await attempt()).toMatchObject({ isRetryable: true })
          // Stop also resets a failed turn when there is no longer an open Run.
          await notifyHostInterrupt("ses_repeated_output", "test-stop")
          expect(await attempt()).toMatchObject({ isRetryable: true })
          scripted = (stream, message) => {
            if (!message.run_request) return
            stream.end(frame(encodeMessage("AgentServerMessage", { interaction_update: { turn_ended: {} } })))
          }
          expect(await attempt()).toBeUndefined()
          scripted = undefined
          expect(await attempt()).toMatchObject({ isRetryable: true })
        }
      } finally {
        if (saved === undefined) delete process.env.CURSOR_ENDLESS_RETRIES
        else process.env.CURSOR_ENDLESS_RETRIES = saved
        sessionManager.dispose()
        setHostCacheDirOverride(undefined)
        fs.rmSync(root, { recursive: true, force: true })
      }
    }, 30_000)
  }
})

describe("a session that returns to a Location", () => {
  // Register each directory before copying or linking the second module graph.
  const directories: string[] = []
  function scratch(prefix: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    directories.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  it("resumes the conversation another Location advanced, without that Location's stale turn state", async () => {
    const root = scratch("cursor-location-return-")
    const graph = scratch("cursor-location-graph-")
    fs.cpSync(path.resolve(import.meta.dir, "../src"), path.join(graph, "src"), { recursive: true })
    fs.symlinkSync(path.resolve(import.meta.dir, "../node_modules"), path.join(graph, "node_modules"), directoryLinkType)
    const load = (file: string) => import(pathToFileURL(path.join(graph, "src", file)).href)
    const other = await load("index.ts") as typeof import("../src/index.js")
    const otherConnect = await load("transport/connect.ts") as typeof import("../src/transport/connect.js")
    const otherModel = await load("language-model.ts") as typeof import("../src/language-model.js")
    const otherSessions = await load("session.ts") as typeof import("../src/session.js")
    type Request = { conversation_id: string; conversation_state?: Uint8Array; action: { summarize_action?: unknown } }
    const requests: Request[] = []
    scripted = (stream, message) => {
      if (!message.run_request) return
      requests.push(message.run_request as Request)
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      if ((message.run_request as Request).action.summarize_action) {
        send({ interaction_update: { summary: { summary: "SUMMARY" } } })
      } else {
        send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
      }
      send({ conversation_checkpoint_update: Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, requests.length) })
      send({ interaction_update: { turn_ended: {} } })
      stream.end()
    }
    const read = async (model: LanguageModelV3, options: LanguageModelV3CallOptions) => {
      const reader = hostReader((await model.doStream(options)).stream)
      while (!(await reader.read()).done) { /* drain */ }
    }
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
    const answer = { role: "assistant" as const, content: [{ type: "text" as const, text: "Cursor answer" }] }
    const headers = { "x-opencode-session-id": "ses_location_return" }
    const tools = [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]
    cacheHttp2SessionForTests(ORIGIN, client)
    otherConnect.cacheHttp2SessionForTests(ORIGIN, client)
    const options = { name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root }
    try {
      const locationA = createCursor(options).languageModel("composer-2.5")
      const locationB = other.createCursor(options).languageModel("composer-2.5")
      await read(locationA, { headers, tools, prompt: [user("Hello")] })
      // Location A compacts on the Cursor model: Cursor summarizes the conversation in place.
      await read(locationA, { headers, tools, prompt: [user("Hello"), answer, user("Summarize")],
        providerOptions: { cursor: { opencodeCompaction: true } } })
      await settleRunSavesForTests()
      expect(requests[1]!.action.summarize_action).toEqual({})
      expect(requests[1]!.conversation_id).toBe(requests[0]!.conversation_id)
      // The session moves to Location B, which continues on the summary's checkpoint.
      const summary = { role: "assistant" as const, content: [{ type: "text" as const, text: "SUMMARY" }] }
      await read(locationB, { headers, tools, prompt: [user("Summarize"), summary, user("Continue")] })
      await otherModel.settleRunSavesForTests()
      const advanced = requests.at(-1)!
      expect(advanced.conversation_id).toBe(requests[0]!.conversation_id)
      expect(Array.from(advanced.conversation_state ?? [])).toEqual([0x2a, 5, 8, 42, 16, 0x80, 2])
      // Back in Location A, the next turn resumes B's conversation.
      await read(locationA, { headers, tools, prompt: [user("Summarize"), summary, user("Continue"), answer, user("Next")] })
      const returned = requests.at(-1)!
      expect(requests).toHaveLength(4)
      expect(returned.conversation_id).toBe(advanced.conversation_id)
      expect(Array.from(returned.conversation_state ?? [])).toEqual([0x2a, 5, 8, 42, 16, 0x80, 3])
    } finally {
      otherSessions.sessionManager.dispose()
      await otherModel.settleRunSavesForTests()
      otherModel.resetTurnStateForTests()
      sessionManager.dispose()
      await settleRunSavesForTests()
      setHostCacheDirOverride(undefined)
    }
  }, 30_000)

  it("leaves a Run it still holds alone when another Location advanced the conversation meanwhile", async () => {
    const root = scratch("cursor-location-held-")
    const graph = scratch("cursor-location-graph-")
    fs.cpSync(path.resolve(import.meta.dir, "../src"), path.join(graph, "src"), { recursive: true })
    fs.symlinkSync(path.resolve(import.meta.dir, "../node_modules"), path.join(graph, "node_modules"), directoryLinkType)
    const load = (file: string) => import(pathToFileURL(path.join(graph, "src", file)).href)
    const other = await load("index.ts") as typeof import("../src/index.js")
    const otherConnect = await load("transport/connect.ts") as typeof import("../src/transport/connect.js")
    const otherModel = await load("language-model.ts") as typeof import("../src/language-model.js")
    const otherSessions = await load("session.ts") as typeof import("../src/session.js")
    const replaced: string[] = []
    onCopyStateReplaced(key => replaced.push(key))
    const requests: unknown[] = []
    let heldResult = false
    scripted = (stream, message) => {
      const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
      if (message.run_request) {
        requests.push(message.run_request)
        send({ conversation_checkpoint_update: Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, requests.length) })
        if (requests.length === 1) {
          send({ exec_server_message: { id: 1, shell_args: { command: "echo done", tool_call_id: "command" } } })
          return
        }
        send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
        return
      }
      if (message.exec_client_message && !heldResult) {
        heldResult = true
        send({ interaction_update: { tool_call_completed: { call_id: "command" } } })
        send({ conversation_checkpoint_update: Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, 9) })
        send({ interaction_update: { text_delta: { text: "Done" } } })
        send({ interaction_update: { turn_ended: {} } })
        stream.end()
      }
    }
    const read = async (model: LanguageModelV3, options: LanguageModelV3CallOptions) => {
      const parts: LanguageModelV3StreamPart[] = []
      const reader = hostReader((await model.doStream(options)).stream)
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return parts
        parts.push(value)
      }
    }
    const headers = { "x-opencode-session-id": "ses_location_held" }
    const tools = [{ type: "function" as const, name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } }]
    cacheHttp2SessionForTests(ORIGIN, client)
    otherConnect.cacheHttp2SessionForTests(ORIGIN, client)
    const options = { name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root, workspaceRoot: root }
    try {
      const locationA = createCursor(options).languageModel("composer-2.5")
      const locationB = other.createCursor(options).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Run it" }] }]
      const call = (await read(locationA, { headers, tools, prompt })).find(part => part.type === "tool-call")
      if (!call || call.type !== "tool-call") throw new Error("Expected the shell call")
      await read(locationB, { headers, tools, prompt: [{ role: "user", content: [{ type: "text", text: "Meanwhile" }] }] })
      await otherModel.settleRunSavesForTests()
      prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
      prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: "done" } }] })
      const parts = await read(locationA, { headers, tools, prompt })
      expect(replaced).toEqual([])
      expect(heldResult).toBe(true)
      expect(requests).toHaveLength(2)
      expect(parts.some(part => part.type === "finish")).toBe(true)
    } finally {
      otherSessions.sessionManager.dispose()
      await otherModel.settleRunSavesForTests()
      otherModel.resetTurnStateForTests()
      sessionManager.dispose()
      await settleRunSavesForTests()
      setHostCacheDirOverride(undefined)
    }
  }, 30_000)
})


describe("foreign compaction follow-ups", () => {
  type Request = { conversation_id: string; conversation_state?: Uint8Array
    action: { resume_action?: unknown; summarize_action?: unknown; user_message_action?: { user_message: { text: string } } } }
  const textOf = (parts: LanguageModelV3StreamPart[]) =>
    parts.map(part => part.type === "text-delta" ? part.delta : "").join("")
  const tool = (name: string) => ({ type: "function" as const, name, inputSchema: { type: "object", properties: { command: { type: "string" } } } })
  const text = (value: string) => ({ role: "user" as const, content: [{ type: "text" as const, text: value }] })
  const readParts = async (model: LanguageModelV3, options: LanguageModelV3CallOptions) => {
    const parts: LanguageModelV3StreamPart[] = []
    const reader = hostReader((await model.doStream(options)).stream)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return parts
      parts.push(value)
    }
  }
  const appendResult = (prompt: LanguageModelV3CallOptions["prompt"], parts: LanguageModelV3StreamPart[], output: string) => {
    const call = parts.find(part => part.type === "tool-call")
    if (!call || call.type !== "tool-call") throw new Error("Expected a host tool call")
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] })
    prompt.push({ role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: output } }] })
  }
  // The first Run waits on a shell call; every later Run answers and ends its turn.
  const heldThenAnswer = (requests: Request[]) => (stream: http2.ServerHttp2Stream, message: Record<string, unknown>) => {
    if (!message.run_request) return
    requests.push(message.run_request as Request)
    const send = (value: Record<string, unknown>) => stream.write(frame(encodeMessage("AgentServerMessage", value)))
    if ((message.run_request as Request).action.summarize_action) {
      // Cursor's answer to summarize_action (live 2026-11-28).
      send({ interaction_update: { summary: { summary: "CURSOR_SUMMARY" } } })
      send({ conversation_checkpoint_update: Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, 0x7f) })
      send({ interaction_update: { turn_ended: {} } })
      stream.end()
      return
    }
    send({ conversation_checkpoint_update: Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, requests.length) })
    if (requests.length === 1) {
      send({ exec_server_message: { id: 1, shell_args: { command: "echo done", tool_call_id: "command" } } })
      return
    }
    send({ interaction_update: { text_delta: { text: "Cursor answer" } } })
    send({ interaction_update: { turn_ended: {} } })
    stream.end()
  }
  const restart = async () => {
    sessionManager.dispose()
    await settleRunSavesForTests()
    resetTurnStateForTests()
    resetHostHistoryRewritesForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
  }

  // Without a rewrite, a restart still rebuilds the late tool result from host history.
  for (const scenario of ["live", "restart", "restart-without-rewrite"] as const) {
    it(`keeps the host notes a held Run carried when its next Run starts without its checkpoint (${scenario})`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-notes-"))
      const key = `ses_foreign_notes_${scenario}`
      const requests: Request[] = []
      scripted = heldThenAnswer(requests)
      cacheHttp2SessionForTests(ORIGIN, client)
      try {
        const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
          cacheDir: root, workspaceRoot: root }).languageModel("composer-2.5")
        const prompt: LanguageModelV3CallOptions["prompt"] = [text("Original large history")]
        const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key }, tools: [tool("bash")] }
        restorePersistedHostNotes(key, encodePersistedHostNotes(["<system-update>Use bazel for builds.</system-update>"]))
        const parts = await readParts(model, options)
        expect(seedText(requests[0]!.action.user_message_action)).toContain("Use bazel for builds.")
        appendResult(prompt, parts, "COMPLETED_HOST_RESULT")
        const restarts = scenario !== "live"
        const rewrites = scenario !== "restart-without-rewrite"
        if (restarts) await notifyHostInterrupt(key, "shutdown")
        if (rewrites) await noteHostHistoryRewrite(root, key, "evt_compacted")
        if (restarts) await restart()
        if (rewrites) prompt[0] = text("COMPACTED_HOST_SUMMARY")
        await readParts(model, options)
        const seed = seedText(requests.at(-1)!.action.user_message_action)
        expect(requests.at(-1)!.conversation_state?.length ?? 0).toBe(0)
        if (rewrites) expect(seed).toContain("COMPACTED_HOST_SUMMARY")
        expect(seed.split("Use bazel for builds.")).toHaveLength(2)
      } finally {
        sessionManager.dispose()
        await settleRunSavesForTests()
        fs.rmSync(root, { recursive: true, force: true })
      }
    })
  }

  it("keeps a held Run's notes through restart, a compaction Run and another restart", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-notes-compaction-"))
    const key = "ses_foreign_notes_compaction"
    const requests: Request[] = []
    scripted = heldThenAnswer(requests)
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        cacheDir: root, workspaceRoot: root }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [text("Original large history")]
      const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key }, tools: [tool("bash")] }
      restorePersistedHostNotes(key, encodePersistedHostNotes(["<system-update>Use bazel for builds.</system-update>"]))
      appendResult(prompt, await readParts(model, options), "COMPLETED_HOST_RESULT")
      await notifyHostInterrupt(key, "shutdown")
      await restart()
      // The restored checkpoint predates the held call's host result, so the
      // compaction imports the host history, then summarizes that conversation.
      // Neither Run delivers the note.
      const summary = textOf(await readParts(model, { prompt: [...prompt, text("Summarize the conversation.")], tools: [],
        headers: { "x-opencode-session-id": key }, providerOptions: { cursor: { [CURSOR_COMPACTION_OPTION]: true } } }))
      expect(summary).toBe("CURSOR_SUMMARY")
      const [imported, summarized] = requests.slice(-2)
      expect(imported!.conversation_id).not.toBe(requests[0]!.conversation_id)
      expect(seedText(imported!.action.user_message_action)).toContain("COMPLETED_HOST_RESULT")
      expect(seedText(imported!.action.user_message_action)).not.toContain("Use bazel for builds.")
      expect(summarized!.action.summarize_action).toEqual({})
      expect(summarized!.conversation_id).toBe(imported!.conversation_id)
      await restart()
      prompt.splice(0, prompt.length, text("COMPACTED_HOST_SUMMARY"), text("Continue."))
      await readParts(model, options)
      // The next turn continues on the summary's checkpoint and delivers the note once.
      const next = requests.at(-1)!
      expect(next.conversation_id).toBe(imported!.conversation_id)
      expect(next.conversation_state?.length ?? 0).toBeGreaterThan(0)
      expect(next.action.user_message_action!.user_message.text.split("Use bazel for builds.")).toHaveLength(2)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps restored request notes when its checkpoint cannot be loaded and recovery rebuilds history", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-notes-missing-blob-"))
    const key = "ses_restored_notes_missing_blob"
    const requests: Request[] = []
    const answer = heldThenAnswer(requests)
    scripted = (stream, message) => {
      if (message.run_request && requests.length === 1) {
        requests.push(message.run_request as Request)
        stream.write(frame(encodeMessage("AgentServerMessage", {
          kv_server_message: { id: 1, get_blob_args: { blob_id: new Uint8Array(32).fill(0xc8) } },
        })))
      } else if (message.kv_client_message && requests.length === 2) {
        stream.end(frame(Buffer.from(JSON.stringify({ error: { code: "internal" } })), 2))
      } else answer(stream, message)
    }
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        cacheDir: root, workspaceRoot: root, retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [text("Original history")]
      const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key }, tools: [tool("bash")] }
      restorePersistedHostNotes(key, encodePersistedHostNotes(["<system-update>Use bazel for builds.</system-update>"]))
      await readParts(model, options)
      await notifyHostInterrupt(key, "shutdown")
      await restart()
      prompt.push(text("Continue."))
      await readParts(model, options)
      expect(requests).toHaveLength(3)
      expect(requests[1]!.conversation_state!.length).toBeGreaterThan(0)
      expect(seedText(requests[1]!.action.user_message_action)).not.toContain("Use bazel for builds.")
      expect(requests[2]!.conversation_state?.length ?? 0).toBe(0)
      expect(seedText(requests[2]!.action.user_message_action).split("Use bazel for builds.")).toHaveLength(2)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("leaves the rebase to the main turn when a smaller-catalog helper arrives first", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-helper-"))
    const key = "ses_foreign_helper"
    const requests: Request[] = []
    scripted = heldThenAnswer(requests)
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        cacheDir: root, workspaceRoot: root }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [text("Original large history")]
      const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key }, tools: [tool("bash"), tool("task")] }
      appendResult(prompt, await readParts(model, options), "COMPLETED_HOST_RESULT")
      await noteHostHistoryRewrite(root, key, "evt_compacted")
      prompt[0] = text("COMPACTED_HOST_SUMMARY")
      await readParts(model, { prompt: [text("Helper task")], headers: { "x-opencode-session-id": key }, tools: [tool("bash")] })
      expect(hasHostHistoryRewrite(root, key)).toBe(true)
      await readParts(model, options)
      const main = requests.at(-1)!
      expect(main.conversation_state?.length ?? 0).toBe(0)
      expect(seedText(main.action.user_message_action)).toContain("COMPACTED_HOST_SUMMARY")
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps a consumed rewrite only as a tombstone against a late copy of its event", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-foreign-forget-"))
    const key = "ses_foreign_forget"
    const requests: Request[] = []
    scripted = heldThenAnswer(requests)
    cacheHttp2SessionForTests(ORIGIN, client)
    try {
      const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN,
        cacheDir: root, workspaceRoot: root }).languageModel("composer-2.5")
      const prompt: LanguageModelV3CallOptions["prompt"] = [text("Original large history")]
      const options: LanguageModelV3CallOptions = { prompt, headers: { "x-opencode-session-id": key }, tools: [tool("bash")] }
      appendResult(prompt, await readParts(model, options), "COMPLETED_HOST_RESULT")
      await noteHostHistoryRewrite(root, key, "evt_compacted")
      prompt[0] = text("COMPACTED_HOST_SUMMARY")
      await readParts(model, options)
      expect(hasHostHistoryRewrite(root, key)).toBe(false)
      // Another module copy can deliver the same compaction event after the main turn consumed it.
      await noteHostHistoryRewrite(root, key, "evt_compacted")
      expect(hasHostHistoryRewrite(root, key)).toBe(false)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
