import { afterEach, describe, expect, it } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { pump, resetTurnStateForTests } from "../src/language-model.js"
import { canBeProgressUpdate } from "../src/narration.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { toolsToDescriptors } from "../src/protocol/tools.js"
import { sessionManager, type CursorSession, type Frame } from "../src/session.js"
import { sessionFixture } from "./session-fixture.js"
import { useTempHostCache } from "./host-cache.js"

const DEFAULT_STYLE = 1
const CODEX_STYLE = 2

const frame = (message: Record<string, unknown>): Frame => ({ flags: 0, payload: encodeMessage("AgentServerMessage", message) })
const thinking = (text: string, thinking_style = DEFAULT_STYLE) =>
  frame({ interaction_update: { thinking_delta: { text, thinking_style } } })
const thinkingDone = frame({ interaction_update: { thinking_completed: { thinking_duration_ms: 1200 } } })
const text = (value: string) => frame({ interaction_update: { text_delta: { text: value } } })
const ended = frame({ interaction_update: { turn_ended: { input_tokens: 10, output_tokens: 2 } } })
const checkpoint = frame({
  conversation_checkpoint_update: encodeMessage("ConversationStateStructure", { token_details: { used_tokens: 200, max_tokens: 1_000_000 } }),
})
const cursorTool = (callId: string) => [
  frame({ interaction_update: { tool_call_started: { call_id: callId, tool_call: {} } } }),
  frame({ interaction_update: { tool_call_completed: { call_id: callId, tool_call: {} } } }),
]
const shellCall = (id: number, callId: string, command = "echo hi") => [
  frame({ interaction_update: { tool_call_started: { call_id: callId, tool_call: { shell_tool_call: { args: { command, tool_call_id: callId } } } } } }),
  frame({ interaction_update: { tool_requests_listed: { call_count: 1 } } }),
  frame({ exec_server_message: { id, shell_stream_args: { command, tool_call_id: callId } } }),
]

let seq = 0
function fakeRun(queue: Frame[]): CursorSession {
  const iterator: AsyncIterator<Frame> = {
    next: () => {
      const next = queue.shift()
      return next ? Promise.resolve({ done: false, value: next }) : new Promise(() => {})
    },
  }
  const tools = [{ name: "bash", description: "Shell" }]
  const descriptors = toolsToDescriptors(tools, "opencode")
  const session = sessionFixture({
    sessionId: `narration-${++seq}`,
    conversationId: `narration-conversation-${seq}`,
    stream: {
      write() { return true }, end() {}, destroy() {}, isClosed: () => false,
      frames: () => ({ [Symbol.asyncIterator]: () => iterator }),
    } as any,
    frames: iterator, pending: new Map(), displayToolCalls: new Map(),
    nextBridgedExecId: 900_000, blobs: new Map(), toolCatalog: tools,
    toolDescriptors: descriptors, requestContext: { tools: descriptors },
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    allowTools: true, pumpActive: true, heartbeat: null,
  })
  sessionManager.registerSession(session)
  return session
}

async function pass(frames: Frame[], prepare?: (session: CursorSession, queue: Frame[]) => void) {
  const parts: LanguageModelV3StreamPart[] = []
  const controller = {
    enqueue(part: LanguageModelV3StreamPart) { parts.push(part) },
    error(error: unknown) { throw error },
  } as unknown as ReadableStreamDefaultController<LanguageModelV3StreamPart>
  const queue = [...frames]
  const session = fakeRun(queue)
  prepare?.(session, queue)
  await pump(session, controller, { textId: "text", reasoningId: "reasoning" })
  return parts
}

const joined = (parts: LanguageModelV3StreamPart[], type: "text-delta" | "reasoning-delta") =>
  parts.flatMap((part) => (part.type === type ? [part.delta] : [])).join("")
const kinds = (parts: LanguageModelV3StreamPart[]) => parts.map((part) => part.type).filter((type) => !type.endsWith("-delta"))

/** Text and reasoning spans never overlap, and no span reuses an ended id. */
function expectSeparateSpans(parts: LanguageModelV3StreamPart[]) {
  const open = new Set<string>()
  const ended = new Set<string>()
  for (const part of parts) {
    const [kind, phase] = part.type.split("-")
    if (kind !== "text" && kind !== "reasoning") continue
    const key = `${kind}:${(part as { id: string }).id}`
    if (phase === "start") {
      expect(ended.has(key)).toBe(false)
      expect(open.size).toBe(0)
      open.add(key)
    } else if (phase === "delta") {
      expect(open.has(key)).toBe(true)
    } else if (phase === "end") {
      expect(open.delete(key)).toBe(true)
      ended.add(key)
    }
  }
  expect(open.size).toBe(0)
}

describe("thinking_delta fields", () => {
  it("decodes thinking_style and thinking_completed", () => {
    const style = decodeMessage<any>("AgentServerMessage", thinking("x", CODEX_STYLE).payload)
    expect(style.interaction_update.thinking_delta.thinking_style).toBe(CODEX_STYLE)
    const done = decodeMessage<any>("AgentServerMessage", thinkingDone.payload)
    expect(done.interaction_update.thinking_completed.thinking_duration_ms).toBe(1200)
  })

  it("allows a progress update only in the default thinking style", () => {
    expect(canBeProgressUpdate(DEFAULT_STYLE)).toBe(true)
    for (const style of [0, CODEX_STYLE, 3, undefined]) expect(canBeProgressUpdate(style)).toBe(false)
  })
})

describe("progress update streamed as a thinking block", () => {
  useTempHostCache()
  afterEach(() => {
    sessionManager.dispose()
    resetTurnStateForTests()
  })

  it("shows the second block before a tool call as text", async () => {
    const parts = await pass([
      thinking("The user wants a choice. "),
      thinking("I'll explain, then ask.\n\n"),
      thinkingDone,
      thinking("Three options fit; I recommend the first.\n\n"),
      thinkingDone,
      ...shellCall(1, "call-1"),
    ])
    expect(joined(parts, "reasoning-delta")).toBe("The user wants a choice. I'll explain, then ask.\n\n")
    expect(joined(parts, "text-delta")).toBe("Three options fit; I recommend the first.\n\n")
    expect(kinds(parts)).toEqual(["reasoning-start", "reasoning-end", "text-start", "text-end", "tool-call", "finish"])
  })

  it("shows the second block before the final answer as text", async () => {
    const parts = await pass([
      thinking("Check the totals.\n\n"),
      thinkingDone,
      thinking("All totals match.\n\n"),
      thinkingDone,
      text("Done."),
      checkpoint,
      ended,
    ])
    expect(joined(parts, "reasoning-delta")).toBe("Check the totals.\n\n")
    expect(joined(parts, "text-delta")).toBe("All totals match.\n\nDone.")
  })

  it("breaks the paragraph between the shown block and the answer", async () => {
    const parts = await pass([
      thinking("Check the totals."),
      thinkingDone,
      thinking("All totals match."),
      thinkingDone,
      text("Done."),
      checkpoint,
      ended,
    ])
    expect(joined(parts, "text-delta")).toBe("All totals match.\n\nDone.")
  })

  it("keeps every block of a tool-less turn as reasoning", async () => {
    const parts = await pass(
      [
        thinking("Name the session.\n\n"),
        thinkingDone,
        thinking("I'll write a short title now."),
        thinkingDone,
        text("Fix login bug"),
        checkpoint,
        ended,
      ],
      (session) => { session.allowTools = false },
    )
    expect(joined(parts, "reasoning-delta")).toBe("Name the session.\n\nI'll write a short title now.")
    expect(joined(parts, "text-delta")).toBe("Fix login bug")
  })

  it("keeps a lone block as reasoning", async () => {
    const parts = await pass([
      thinking("Just run it."),
      thinking(" Nothing to say first.\n\n"),
      thinkingDone,
      ...shellCall(1, "call-1"),
    ])
    expect(joined(parts, "reasoning-delta")).toBe("Just run it. Nothing to say first.\n\n")
    expect(joined(parts, "text-delta")).toBe("")
  })

  it("keeps every codex-style block as reasoning", async () => {
    const parts = await pass([
      thinking("**Evaluating invoice calculations**\n\n", CODEX_STYLE),
      thinkingDone,
      thinking("**Checking rounding rules**\n\n", CODEX_STYLE),
      thinkingDone,
      thinking("**Planning the test run**\n\n", CODEX_STYLE),
      thinkingDone,
      ...shellCall(1, "call-1"),
    ])
    expect(joined(parts, "reasoning-delta")).toBe(
      "**Evaluating invoice calculations**\n\n**Checking rounding rules**\n\n**Planning the test run**\n\n",
    )
    expect(joined(parts, "text-delta")).toBe("")
  })

  it("keeps codex-style blocks out of the final answer", async () => {
    const parts = await pass([
      thinking("**Reviewing the diff**\n\n", CODEX_STYLE),
      thinkingDone,
      thinking("**Summarizing findings**\n\n", CODEX_STYLE),
      thinkingDone,
      text("Found two bugs."),
      checkpoint,
      ended,
    ])
    expect(joined(parts, "reasoning-delta")).toBe("**Reviewing the diff**\n\n**Summarizing findings**\n\n")
    expect(joined(parts, "text-delta")).toBe("Found two bugs.")
  })

  it("keeps a block after text as reasoning", async () => {
    const parts = await pass([
      thinking("Explain first.\n\n"),
      thinkingDone,
      text("Here is what I found."),
      thinking("Now the shell.\n\n"),
      thinkingDone,
      ...shellCall(1, "call-1"),
    ])
    expect(joined(parts, "reasoning-delta")).toBe("Explain first.\n\nNow the shell.\n\n")
    expect(joined(parts, "text-delta")).toBe("Here is what I found.")
  })

  it("starts counting again after a tool call", async () => {
    const parts = await pass([
      thinking("Look up the tools.\n\n"),
      thinkingDone,
      ...cursorTool("internal-1"),
      thinking("Now the shell.\n\n"),
      thinkingDone,
      thinking("Running the check now.\n\n"),
      thinkingDone,
      ...shellCall(1, "call-1"),
    ])
    expect(joined(parts, "reasoning-delta")).toBe("Look up the tools.\n\nNow the shell.\n\n")
    expect(joined(parts, "text-delta")).toBe("Running the check now.\n\n")
  })

  it("starts counting again after a steer Cursor appended", async () => {
    const parts = await pass([
      thinking("Read the config.\n\n"),
      thinkingDone,
      frame({ interaction_update: { user_message_appended: { user_message: { text: "use staging", message_id: "m1", mode: 1 } } } }),
      thinking("Switch to staging.\n\n"),
      thinkingDone,
      ...shellCall(1, "call-1"),
    ])
    expect(joined(parts, "reasoning-delta")).toBe("Read the config.\n\nSwitch to staging.\n\n")
    expect(joined(parts, "text-delta")).toBe("")
  })

  it("keeps text and reasoning spans apart across a Cursor-side tool", async () => {
    const parts = await pass([
      thinking("Need the MCP tools.\n\n"),
      thinkingDone,
      thinking("Looking up the tools first.\n\n"),
      thinkingDone,
      ...cursorTool("internal-1"),
      thinking("Now run it.\n\n"),
      thinkingDone,
      text("Running the check."),
      ...shellCall(1, "call-1"),
    ])
    expectSeparateSpans(parts)
    expect(joined(parts, "reasoning-delta")).toBe("Need the MCP tools.\n\nNow run it.\n\n")
    expect(joined(parts, "text-delta")).toBe("Looking up the tools first.\n\nRunning the check.")
  })

  it("starts a text part after reasoning without a blank line", async () => {
    const parts = await pass([
      thinking("Need the MCP tools."),
      thinkingDone,
      thinking("Looking up the tools first."),
      thinkingDone,
      ...cursorTool("internal-1"),
      thinking("Now run it."),
      thinkingDone,
      text("Running the check."),
      ...shellCall(1, "call-1"),
    ])
    const deltas = parts.flatMap((part) => (part.type === "text-delta" ? [[part.id, part.delta]] : []))
    expect(deltas).toEqual([["text", "Looking up the tools first."], ["text:2", "Running the check."]])
  })

  it("gives text after a held tool call its own span", async () => {
    const started = (callId: string) => frame({
      interaction_update: { tool_call_started: { call_id: callId, tool_call: { shell_tool_call: { args: { command: "echo hi", tool_call_id: callId } } } } },
    })
    const exec = (id: number, callId: string) =>
      frame({ exec_server_message: { id, shell_stream_args: { command: "echo hi", tool_call_id: callId } } })
    const parts = await pass([
      thinking("Run both checks.\n\n"),
      thinkingDone,
      thinking("Starting both checks."),
      thinkingDone,
      frame({ interaction_update: { tool_requests_listed: { call_count: 2 } } }),
      started("call-1"),
      exec(1, "call-1"),
      text("Second one next."),
      started("call-2"),
      exec(2, "call-2"),
    ])
    expectSeparateSpans(parts)
    expect(parts.filter((part) => part.type === "tool-call")).toHaveLength(2)
    const deltas = parts.flatMap((part) => (part.type === "text-delta" ? [[part.id, part.delta]] : []))
    expect(deltas).toEqual([["text", "Starting both checks."], ["text:2", "Second one next."]])
  })

  it("starts counting again at a step boundary", async () => {
    const parts = await pass([
      thinking("Step one.\n\n"),
      thinkingDone,
      frame({ interaction_update: { step_completed: {} } }),
      frame({ interaction_update: { step_started: {} } }),
      thinking("Step two.\n\n"),
      thinkingDone,
      text("Done."),
      checkpoint,
      ended,
    ])
    expect(joined(parts, "reasoning-delta")).toBe("Step one.\n\nStep two.\n\n")
    expect(joined(parts, "text-delta")).toBe("Done.")
  })

  it("shows no thinking after a declined plan review", async () => {
    const parts = await pass(
      [thinking("Plan declined.\n\n"), thinkingDone, thinking("I'll stop here."), thinkingDone, checkpoint, ended],
      (session) => { session.planReviewDeclined = true },
    )
    expect(joined(parts, "reasoning-delta")).toBe("")
    expect(joined(parts, "text-delta")).not.toContain("I'll stop here.")
  })

  it("starts counting again in a Run reopened for a follow-up", async () => {
    let reopened = 0
    const parts = await pass(
      [
        thinking("Plan the check.\n\n"),
        thinkingDone,
        thinking("Checking the workspace files"),
        thinkingDone,
        checkpoint,
        ended,
      ],
      (session, queue) => {
        session.reopenWithUserMessage = async () => {
          reopened++
          queue.push(
            thinking("Fresh reasoning in the follow-up.\n\n"),
            thinkingDone,
            text("All files are present."),
            ended,
          )
        }
      },
    )
    expect(reopened).toBe(1)
    expect(joined(parts, "reasoning-delta")).toBe("Plan the check.\n\nFresh reasoning in the follow-up.\n\n")
    expect(joined(parts, "text-delta")).toBe("Checking the workspace filesAll files are present.")
  })
})
