import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime } from "bun:test"
import fs from "node:fs"
import http2 from "node:http2"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { createCursor } from "../src/index.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { closeCachedHttp2SessionsForTests, routeHttp2ConnectionsForTests } from "../src/transport/connect.js"
import { notifyHostInterrupt } from "../src/host-interrupt.js"
import { sessionManager } from "../src/session.js"
import { resetTurnStateForTests, settleRunSavesForTests } from "../src/language-model.js"
import { peekLostRequest, rememberLostRequest, resetLostRequestsForTests } from "../src/lost-request.js"
import { peekConversationId, resetConversationBindingsForTests } from "../src/protocol/conversation-bind.js"
import { getConversationBlob } from "../src/protocol/blob-store.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { persistConversationState } from "../src/protocol/conversation-state.js"
import { resetConversationPersistenceForTests, setConversationPersistenceHookForTests } from "../src/protocol/conversation-persistence.js"
import { getHostCacheDirOverride, setHostCacheDirOverride } from "../src/context/paths.js"
import { hostReader } from "./host-reader.js"
import { seedText } from "./seed-text.js"
import { waitUntil } from "./wait-until.js"

const ORIGIN = "https://agentn.lifecycle-isolation-test.cursor.sh"
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const

let server: http2.Http2Server
let runs = 0
/** Client messages on the first (parent) Run after its run_request. */
let parentWrites: string[] = []
type RunRequest = {
  conversation_id: string
  conversation_state?: Uint8Array
  action: { resume_action?: unknown; user_message_action?: { user_message: { text: string } } }
}
let requests: RunRequest[] = []
type Send = (message: Record<string, unknown>) => void
/** Answers a client message of a Run in place of the replies below; false leaves it to them. */
let script: ((run: number, message: Record<string, unknown>, send: Send, stream: http2.ServerHttp2Stream) => boolean) | undefined
const savedProxy: Record<string, string | undefined> = {}

function frame(payload: Uint8Array, flags = 0): Buffer {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

beforeAll(async () => {
  for (const key of PROXY_KEYS) {
    savedProxy[key] = process.env[key]
    delete process.env[key]
  }
  server = http2.createServer()
  server.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
    stream.on("error", () => {})
    let pending = Buffer.alloc(0)
    let run = 0
    stream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const message = decodeMessage<Record<string, unknown>>("AgentClientMessage", decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }))
        pending = pending.subarray(5 + length)
        const send: Send = (value) => { stream.write(frame(encodeMessage("AgentServerMessage", value))) }
        if (!message.run_request) {
          if (run === 1) parentWrites.push(Object.keys(message).join(","))
          script?.(run, message, send, stream)
          continue
        }
        run = ++runs
        requests.push(message.run_request as RunRequest)
        if (script?.(run, message, send, stream)) continue
        if (run === 1) {
          // The parent asks the host to run a long shell command and waits on it.
          stream.write(frame(encodeMessage("AgentServerMessage", {
            exec_server_message: { id: 1, shell_args: { command: "sleep 50", tool_call_id: "call-shell" } },
          })))
        } else {
          stream.write(frame(encodeMessage("AgentServerMessage", {
            interaction_update: { text_delta: { text: "A title" } },
          })))
          stream.write(frame(encodeMessage("AgentServerMessage", {
            interaction_update: { turn_ended: { input_tokens: 1, output_tokens: 1 } },
          })))
          stream.end()
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address() as net.AddressInfo
  routeHttp2ConnectionsForTests(() => net.connect(address.port, "127.0.0.1"))
})

afterAll(async () => {
  closeCachedHttp2SessionsForTests()
  routeHttp2ConnectionsForTests()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) {
    if (savedProxy[key] === undefined) delete process.env[key]
    else process.env[key] = savedProxy[key]
  }
})

// `createCursor({ cacheDir })` sets the process-wide host cache root; a later
// test would write into this file's removed temp dir.
let previousCache: string | undefined
beforeEach(() => { previousCache = getHostCacheDirOverride() })

function resetProcessState(): void {
  sessionManager.dispose()
  resetTurnStateForTests()
  resetLostRequestsForTests()
  resetConversationPersistenceForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
}

afterEach(() => {
  setHostCacheDirOverride(previousCache)
  resetProcessState()
  runs = 0
  parentWrites = []
  requests = []
  script = undefined
})

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as LanguageModelV3Prompt[number]

type Part = { type: string; toolCallId?: string; delta?: string }
async function streamParts(root: string, options: Partial<LanguageModelV3CallOptions>, maxAttempts?: number): Promise<Part[]> {
  const model = createCursor({ name: "cursor", accessToken: "example-token", agentBaseURL: ORIGIN, cacheDir: root,
    retry: { baseDelayMs: 1, maxDelayMs: 1, maxAttempts } })
    .languageModel("composer-2.5")
  const { stream } = await model.doStream({
    headers: { "x-opencode-session-id": "ses_lifecycle_parent" },
    ...options,
  } as LanguageModelV3CallOptions)
  const parts: Part[] = []
  const reader = hostReader(stream)
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return parts
    parts.push(value as Part)
  }
}

describe("tool-less lifecycle call beside a held Run", () => {
  it("leaves the parent's running tool and Run alone", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-lifecycle-"))
    try {
      const parentParts = await streamParts(root, {
        prompt: [user("run sleep 50")],
        tools: [{ type: "function", name: "bash", description: "Run a shell command", inputSchema: { type: "object", properties: { command: { type: "string" } } } }],
      })
      expect(parentParts.some((part) => part.type === "tool-call")).toBe(true)
      const parent = sessionManager.findOpenByOpenCodeSessionId("ses_lifecycle_parent")
      expect(parent?.pending.size).toBe(1)

      // While the host still runs that tool, it asks for a title with no tools.
      const titleParts = await streamParts(root, { prompt: [user("Generate a title for: run sleep 50")] })
      expect(titleParts.some((part) => part.type === "text-delta")).toBe(true)
      expect(runs).toBe(2)

      expect(parent?.closed).toBe(false)
      expect(parent?.pending.size).toBe(1)
      expect(sessionManager.findOpenByOpenCodeSessionId("ses_lifecycle_parent")).toBe(parent)
      // No cancel result and no cancel action reached the parent Run.
      expect(parentWrites.filter((kind) => kind !== "client_heartbeat" && kind !== "exec_client_control_message")).toEqual([])
    } finally {
      // The parent Run is still held for its tool and saves its state after a
      // second; close it and wait for that save, or it recreates the root.
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("a side request whose Run is replaced", () => {
  const SESSION = "ses_lifecycle_parent"
  const tool = (name: string) => ({ type: "function" as const, name, description: name,
    inputSchema: { type: "object" as const, properties: { command: { type: "string" as const } } } })
  const parentTools = [tool("bash"), tool("read")]
  const checkpoint = (id: number) => Uint8Array.of(10, 1, id)
  const refuse = (stream: http2.ServerHttp2Stream) =>
    stream.end(frame(Buffer.from(JSON.stringify({ error: { code: "unavailable", message: "try again" } })), 2))
  const textOf = (parts: Part[]) => parts.flatMap((part) => part.type === "text-delta" ? [part.delta] : []).join("")
  const callOf = (parts: Part[]) => parts.find((part) => part.type === "tool-call")!.toolCallId!
  const withResult = (prompt: LanguageModelV3Prompt, toolCallId: string, value: string): LanguageModelV3Prompt => [...prompt,
    { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value } }] }]
  const parentRun = (message: Record<string, unknown>, send: Send, stream: http2.ServerHttp2Stream) => {
    if (message.run_request) {
      send({ conversation_checkpoint_update: checkpoint(11) })
      send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
    } else if (message.exec_client_message) {
      send({ interaction_update: { tool_call_completed: {
        call_id: "call-make", tool_call: { shell_tool_call: { args: { command: "make" } } } } } })
      send({ interaction_update: { text_delta: { text: "Built." } } })
      send({ conversation_checkpoint_update: checkpoint(12) })
      send({ interaction_update: { turn_ended: {} } })
      stream.end()
    }
    return true
  }
  const inTempRoot = async (use: (root: string) => Promise<void>) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-side-request-"))
    try {
      await use(root)
    } finally {
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  for (const cut of ["refused", "cut after a checkpoint"] as const) {
    for (const when of ["held", "ended"] as const) {
      it(`leaves the session's conversation alone (${cut}, main turn ${when})`, () => inTempRoot(async (root) => {
        script = (run, message, send, stream) => {
          if (run === 1) return parentRun(message, send, stream)
          if (!message.run_request) return false
          if (run === 2 && cut === "cut after a checkpoint") send({ conversation_checkpoint_update: checkpoint(21) })
          if (run === 2) refuse(stream)
          if (run === 3) {
            send({ interaction_update: { text_delta: { text: "A title" } } })
            send({ conversation_checkpoint_update: checkpoint(22) })
            send({ interaction_update: { turn_ended: {} } })
            stream.end()
          }
          return run === 2 || run === 3
        }
        const side = async () => {
          const parts = await streamParts(root, { prompt: [user("Name this session")] })
          expect(textOf(parts)).toBe("A title")
        }
        const prompt: LanguageModelV3Prompt = [user("Run make")]
        const toolCallId = callOf(await streamParts(root, { prompt, tools: parentTools }))
        const step = withResult(prompt, toolCallId, "RESULT-9")
        if (when === "held") await side()
        expect(textOf(await streamParts(root, { prompt: step, tools: parentTools }))).toBe("Built.")
        if (when === "ended") await side()

        expect(requests).toHaveLength(3)
        const [parent, first, retry] = requests
        expect(peekConversationId(SESSION)).toBe(parent!.conversation_id)
        expect([first!.conversation_id, retry!.conversation_id]).not.toContain(parent!.conversation_id)
        if (cut === "refused") {
          expect(retry!.action.resume_action).toBeUndefined()
          expect(seedText(retry!.action.user_message_action)).toContain("Name this session")
          expect(retry!.action.user_message_action!.user_message.text).toBe(first!.action.user_message_action!.user_message.text)
        } else {
          expect(retry!.conversation_id).toBe(first!.conversation_id)
          expect(retry!.action.resume_action).toBeDefined()
        }
        // The saved conversation must be the session's own too.
        await settleRunSavesForTests()
        resetProcessState()

        await streamParts(root, { prompt: [...step, { role: "assistant", content: [{ type: "text", text: "Built." }] }, user("Next")], tools: parentTools })
        expect(requests[3]!.conversation_id).toBe(parent!.conversation_id)
        expect(Buffer.from(requests[3]!.conversation_state!)).toEqual(Buffer.from(checkpoint(12)))
      }), 30_000)
    }
  }

  it("keeps a retried helper with a smaller tool catalog off the held parent", () => inTempRoot(async (root) => {
    script = (run, message, send, stream) => {
      if (run === 1) return parentRun(message, send, stream)
      if (run === 2 && message.run_request) refuse(stream)
      return run === 2
    }
    const prompt = [user("Run make")]
    const call = callOf(await streamParts(root, { prompt, tools: parentTools }))
    await streamParts(root, { prompt: [user("Check the docs")], tools: [tool("read")] })
    expect(peekConversationId(SESSION)).toBe(requests[0]!.conversation_id)
    expect(seedText(requests[2]!.action.user_message_action)).toBe("Check the docs")
    expect(textOf(await streamParts(root, { prompt: withResult(prompt, call, "ok"), tools: parentTools }))).toBe("Built.")
  }), 30_000)

  for (const lookup of ["normal", "offline"]) {
    it(`keeps a helper isolated when the parent finishes during ${lookup} credential lookup`, () => inTempRoot(async (root) => {
      script = (run, message, send, stream) => {
        if (run === 1) return parentRun(message, send, stream)
        if (run === 2 && message.run_request) refuse(stream)
        return run === 2
      }
      const prompt = [user("Run make")]
      const call = callOf(await streamParts(root, { prompt, tools: parentTools }))
      let finished = false
      const model = createCursor({
        name: "cursor", agentBaseURL: ORIGIN, cacheDir: root, retry: { baseDelayMs: 1, maxDelayMs: 1 },
        async getAccessToken() {
          if (!finished) {
            const parts = await streamParts(root, { prompt: withResult(prompt, call, "ok"), tools: parentTools })
            expect(textOf(parts)).toBe("Built.")
            finished = true
            if (lookup === "offline") throw Object.assign(new Error("network unreachable"), { code: "ENETUNREACH" })
          }
          return "example-token"
        },
      }).languageModel("composer-2.5")
      const answer = await model.doGenerate({ headers: { "x-opencode-session-id": SESSION },
        prompt: [user("Check the docs")], tools: [tool("read")] })
      expect(answer.content).toContainEqual({ type: "text", text: "A title" })
      expect(requests[1]!.conversation_id).not.toBe(requests[0]!.conversation_id)
      expect(seedText(requests[2]!.action.user_message_action)).toBe("Check the docs")
      expect(peekConversationId(SESSION)).toBe(requests[0]!.conversation_id)
    }), 30_000)
  }

  for (const cut of ["before", "after"] as const) {
    it(`keeps a helper isolated when it disconnects ${cut} tool delivery`, () => inTempRoot(async (root) => {
      script = (run, message, send, stream) => {
        if (run === 1) return parentRun(message, send, stream)
        if (run !== 2) return false
        if (message.run_request) {
          send({ exec_server_message: { id: 2, shell_args: { command: "make", tool_call_id: "helper-call" } } })
        } else if (message.exec_client_message) refuse(stream)
        return true
      }
      const prompt = [user("Run make")]
      const call = callOf(await streamParts(root, { prompt, tools: parentTools }))
      const helper = [user("Check the docs")]
      const tools = [tool("bash")]
      const helperCall = callOf(await streamParts(root, { prompt: helper, tools }))
      if (cut === "before") {
        const held = sessionManager.openSessionsStoppedWith(SESSION).find(run => run.conversationId === requests[1]!.conversation_id)
        sessionManager.close(held!, "remote-error")
      }
      await streamParts(root, { prompt: withResult(helper, helperCall, "helper output"), tools })
      expect(seedText(requests[2]!.action.user_message_action)).toContain("helper output")
      expect(peekConversationId(SESSION)).toBe(requests[0]!.conversation_id)
      expect(textOf(await streamParts(root, { prompt: withResult(prompt, call, "ok"), tools: parentTools }))).toBe("Built.")
    }), 30_000)
  }

  it("keeps a disconnected helper isolated when its tool returns hours later", () => inTempRoot(async (root) => {
    script = (run, message, send, stream) => {
      if (run === 1) return parentRun(message, send, stream)
      if (run !== 2) return false
      if (message.run_request) send({ exec_server_message: { id: 2, shell_args: { command: "make", tool_call_id: "helper-call" } } })
      return true
    }
    const prompt = [user("Run make")]
    const call = callOf(await streamParts(root, { prompt, tools: parentTools }))
    const helper = [user("Check the docs")]
    const tools = [tool("bash")]
    const helperCall = callOf(await streamParts(root, { prompt: helper, tools }))
    const parentId = requests[0]!.conversation_id
    const held = sessionManager.openSessionsStoppedWith(SESSION).find(run => run.conversationId !== parentId)
    sessionManager.close(held!, "remote-error")
    expect(textOf(await streamParts(root, { prompt: withResult(prompt, call, "ok"), tools: parentTools }))).toBe("Built.")
    // Host tools may run for four hours, far longer than a delivery record is kept.
    setSystemTime(new Date(Date.now() + 3 * 60 * 60_000))
    try {
      await streamParts(root, { prompt: withResult(helper, helperCall, "helper output"), tools })
    } finally {
      setSystemTime()
    }
    expect(seedText(requests[2]!.action.user_message_action)).toContain("helper output")
    expect(requests[2]!.conversation_id).not.toBe(parentId)
    expect(peekConversationId(SESSION)).toBe(parentId)
  }), 30_000)

  it("does not charge a title for retries of the same user message on the parent", () => inTempRoot(async (root) => {
    script = (run, message, send, stream) => {
      if (run === 2) return parentRun(message, send, stream)
      if (run !== 1 && run !== 3) return false
      if (message.run_request) refuse(stream)
      return true
    }
    const prompt = [user("Run make")]
    const call = callOf(await streamParts(root, { prompt, tools: parentTools }, 2))
    const title = await streamParts(root, { prompt: [{ role: "system", content: "Name the session" }, ...prompt] }, 2)
    expect(textOf(title)).toBe("A title")
    expect(requests).toHaveLength(4)
    expect(textOf(await streamParts(root, { prompt: withResult(prompt, call, "ok"), tools: parentTools }))).toBe("Built.")
  }), 30_000)

  it("keeps an undrained result in the summary on every attempt", () => inTempRoot(async (root) => {
    script = (run, message, send, stream) => {
      if (run === 1) {
        if (message.run_request) return parentRun(message, send, stream)
        if (message.exec_client_message) send({ interaction_update: { text_delta: { text: "Still running" } } })
        if (message.conversation_action) stream.end()
        return true
      }
      if (run === 2 && message.run_request) refuse(stream)
      return run === 2
    }
    const prompt = [user("Run make")]
    const call = callOf(await streamParts(root, { prompt, tools: parentTools }))
    await streamParts(root, { prompt: [...withResult(prompt, call, "build output"), user("Summarize the result")] })
    const summary = seedText(requests[1]!.action.user_message_action)
    expect(summary).toContain("build output")
    expect(seedText(requests[2]!.action.user_message_action)).toBe(summary)
    expect(peekConversationId(SESSION)).toBe(requests[0]!.conversation_id)
  }), 30_000)

  it("retries a summary with the same history it sent the first time", () => inTempRoot(async (root) => {
    script = (run, message, _send, stream) => {
      if (run === 1 && message.run_request) refuse(stream)
      return run === 1
    }
    const history = withResult([user("Run make")], "previous", "old tool output")
    await streamParts(root, { prompt: [...history, user("Summarize this session")] })
    expect(seedText(requests[0]!.action.user_message_action)).toContain("Summarize this session")
    expect(seedText(requests[0]!.action.user_message_action)).not.toContain("old tool output")
    expect(seedText(requests[1]!.action.user_message_action)).toBe(seedText(requests[0]!.action.user_message_action))
  }), 30_000)

  it("keeps the parent's spent allowance when a title finishes before a tool-free final step", () => inTempRoot(async (root) => {
    const endless = process.env.CURSOR_ENDLESS_RETRIES
    try {
      delete process.env.CURSOR_ENDLESS_RETRIES
      script = (run, message, send, stream) => {
        if (run === 1 && message.run_request) refuse(stream)
        if (run === 2 && message.exec_client_message) refuse(stream)
        if (run === 2 && message.run_request) return parentRun(message, send, stream)
        return run <= 2
      }
      const prompt = [user("Run make")]
      const call = callOf(await streamParts(root, { prompt, tools: parentTools }, 2))
      await streamParts(root, { prompt: [{ role: "system", content: "Name the session" }, ...prompt] })
      await expect(streamParts(root, { prompt: withResult(prompt, call, "ok"), tools: parentTools,
        toolChoice: { type: "none" } }, 2)).rejects.toThrow("failed after 2 attempts")
      expect(requests).toHaveLength(3)
    } finally {
      if (endless === undefined) delete process.env.CURSOR_ENDLESS_RETRIES
      else process.env.CURSOR_ENDLESS_RETRIES = endless
    }
  }), 30_000)

  it("still rebuilds a turn whose last step has no tools as the session's own", () => inTempRoot(async (root) => {
    script = (run, message, send, stream) => {
      if (run !== 1) return false
      if (message.exec_client_message) refuse(stream)
      return message.run_request ? parentRun(message, send, stream) : true
    }
    const prompt: LanguageModelV3Prompt = [user("Run make")]
    const toolCallId = callOf(await streamParts(root, { prompt, tools: parentTools }))
    const step = withResult(prompt, toolCallId, "RESULT-9")
    expect(textOf(await streamParts(root, { prompt: step, tools: parentTools, toolChoice: { type: "none" } }))).toBe("A title")
    expect(requests).toHaveLength(2)
    expect(seedText(requests[1]!.action.user_message_action)).toContain("RESULT-9")
    expect(requests[1]!.conversation_id).not.toBe(requests[0]!.conversation_id)
    expect(peekConversationId(SESSION)).toBe(requests[1]!.conversation_id)
  }), 30_000)

  it("keeps the request a later turn of the session still has to carry", () => inTempRoot(async (root) => {
    script = (run, message, _send, stream) => {
      if (run !== 1 || !message.run_request) return run === 1
      refuse(stream)
      return true
    }
    const lost = { sessionKey: SESSION, conversationId: peekConversationId(SESSION), checkpoint: checkpoint(11), text: "Deploy it" }
    rememberLostRequest(lost)
    await streamParts(root, { prompt: [user("Name this session")] })
    expect(requests).toHaveLength(2)
    expect(peekLostRequest(SESSION)?.text).toBe("Deploy it")
  }), 30_000)
})

describe("a message sent right after a Stop", () => {
  const SESSION = "ses_lifecycle_parent"
  const tool = (name: string) => ({ type: "function" as const, name, description: name, inputSchema: { type: "object" as const } })
  const text = (request: RunRequest) => request.action.user_message_action!.user_message.text
  const checkpoint = (id: number) => Uint8Array.of(10, 1, id)

  /** Stops the first Run while it writes; Cursor ends it a little later. The next request lists fewer tools, as a held Run's catalog keeps every tool seen. */
  async function afterStop(use: (send: (texts: string[]) => Promise<Part[]>) => Promise<void>, ending: "eof" | "turn_ended" | "canceled" = "eof") {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-after-stop-"))
    try {
      script = (run, message, send, stream) => {
        if (run !== 1) return false
        if (message.run_request) {
          send({ conversation_checkpoint_update: checkpoint(11) })
          send({ interaction_update: { text_delta: { text: "Working" } } })
        } else if (message.conversation_action) {
          setTimeout(() => {
            send({ conversation_checkpoint_update: checkpoint(12) })
            if (ending === "turn_ended") send({ interaction_update: { turn_ended: {} } })
            if (ending === "canceled") stream.write(frame(Buffer.from(JSON.stringify({ error: { code: "canceled", message: "canceled" } })), 2))
            stream.end()
          }, 100)
        }
        return true
      }
      const first = streamParts(root, { prompt: [user("Run make")], tools: [tool("bash"), tool("read")] }).catch(() => undefined)
      await waitUntil(() => (sessionManager.findOpenByOpenCodeSessionId(SESSION)?.resumeCheckpoint?.length ?? 0) > 0)
      await notifyHostInterrupt(SESSION, "user", Date.now())
      await use((texts) => streamParts(root, { tools: [tool("bash")], prompt: [user("Run make"),
        ...texts.flatMap((next, index) => [
          { role: "assistant" as const, content: [{ type: "text" as const, text: index === 0 ? "Working" : "A title" }] }, user(next)])] }))
      await first
    } finally {
      setConversationPersistenceHookForTests(undefined)
      sessionManager.dispose()
      await settleRunSavesForTests()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  it("goes on in the session's conversation, and so does the one after it", () => afterStop(async (send) => {
    await send(["Go on"])
    await send(["Go on", "And then"])
    expect(requests.map((request) => request.conversation_id)).toEqual(Array(3).fill(requests[0]!.conversation_id))
    expect([...requests[1]!.conversation_state ?? []]).toEqual([...checkpoint(12)])
    expect(text(requests[1]!)).toStartWith("Go on")
    // This server's second Run saved no checkpoint, so its request goes out again.
    expect(text(requests[2]!)).toStartWith("Go on\n\nAnd then")
  }), 30_000)

  it.each(["eof", "turn_ended", "canceled"] as const)("does not wait for the save of a stopped Run Cursor ends with %s", (ending) => afterStop(async (send) => {
    let finish!: () => void
    const slow = new Promise<void>((resolve) => { finish = resolve })
    setConversationPersistenceHookForTests(async (phase) => { if (phase === "before-write") await slow })
    const next = send(["Go on"])
    try {
      await waitUntil(() => requests.length === 2, 5_000)
    } finally { finish() }
    await next
    expect(requests[1]!.conversation_id).toBe(requests[0]!.conversation_id)
  }, ending), 30_000)

  it("keeps what Cursor stores for it when the stopped Run's save waits for an earlier one", () => afterStop(async (send) => {
    const conversationId = requests[0]!.conversation_id
    const blobId = Uint8Array.from({ length: 32 }, (_, index) => 200 + index)
    let finish!: () => void
    const slow = new Promise<void>((resolve) => { finish = resolve })
    let saves = 0
    setConversationPersistenceHookForTests(async (phase) => { if (phase === "before-write" && ++saves === 1) await slow })
    const earlier = persistConversationState(getHostCacheDirOverride()!, { sessionKey: SESSION, conversationId, requestContext: {}, runInProgress: true })
    let kept: Uint8Array | undefined
    const stopped = script!
    script = (run, message, sendMessage, stream) => {
      if (run === 1) return stopped(run, message, sendMessage, stream)
      if (message.run_request) {
        sendMessage({ kv_server_message: { id: 1, set_blob_args: { blob_id: blobId, blob_data: Buffer.from("next") } } })
      } else if ((message.kv_client_message as { set_blob_result?: unknown } | undefined)?.set_blob_result) {
        finish()
        void earlier.then(() => settleRunSavesForTests()).then(() => {
          kept = getConversationBlob(conversationId, blobId)
          sendMessage({ interaction_update: { turn_ended: {} } })
          stream.end()
        })
      }
      return true
    }
    try {
      await send(["Go on"])
    } finally { finish() }
    expect(saves).toBeGreaterThanOrEqual(2)
    expect(Buffer.from(kept ?? []).toString()).toBe("next")
  }, "turn_ended"), 30_000)

  it.each(["eof", "turn_ended"] as const)("has its stopped Run saved before a shutdown returns, ended with %s", (ending) => afterStop(async () => {
    let started = 0
    let finished = 0
    setConversationPersistenceHookForTests(async (phase) => {
      if (phase !== "before-write") return
      started++
      await Bun.sleep(150)
      finished++
    })
    await notifyHostInterrupt(undefined, "shutdown")
    expect([started, finished]).toEqual([2, 2])
  }, ending), 30_000)
})
