import { afterEach, describe, expect, it } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { pump, resetTurnStateForTests } from "../src/language-model.js"
import { canBeProgressUpdate } from "../src/narration.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { encodeJsonAsValue, readAllFields } from "../src/protocol/struct.js"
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
// Independent agent.v1 bytes: AgentServerMessage #1, InteractionUpdate #5,
// ThinkingCompletedUpdate #2 (optional narration). No duration is required.
const completed = (flag: number): Frame => ({ flags: 0, payload: Uint8Array.of(10, 4, 42, 2, 16, flag) })
const unstyled = (text: string) => frame({ interaction_update: { thinking_delta: { text } } })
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
const choice = { question: "Which?", header: "Cache", options: [{ label: "Fast" }, { label: "Thorough" }] }
const askQuestion = () => frame({ interaction_query: { id: 1, ask_question_interaction_query: encodeMessage("AskQuestionInteractionQuery", {
  tool_call_id: "choice",
  args: { title: "Choose", questions: [{ id: "q", prompt: choice.question,
    options: [{ id: "a", label: "Fast" }, { id: "b", label: "Thorough" }] }] },
}) } })
const questionTool = () => {
  const struct = readAllFields(encodeJsonAsValue({ questions: [choice] })).find((field) => field.fn === 5)!.bytes!
  const args = readAllFields(struct).map((field) => field.bytes!)
  return [frame({ exec_server_message: { id: 1, mcp_args: {
    name: "opencode-question", tool_name: "question", provider_identifier: "opencode", tool_call_id: "choice", args,
  } } })]
}

let seq = 0
function fakeRun(queue: Frame[]): CursorSession {
  const iterator: AsyncIterator<Frame> = {
    next: () => {
      const next = queue.shift()
      return next ? Promise.resolve({ done: false, value: next }) : new Promise(() => {})
    },
  }
  const tools = [{ name: "bash", description: "Shell" }, { name: "question", description: "Ask" }]
  const descriptors = toolsToDescriptors(tools, "opencode")
  const session = sessionFixture({
    sessionId: `narration-${++seq}`,
    conversationId: `narration-conversation-${seq}`,
    stream: {
      write() { return true }, end() {}, destroy() {}, isClosed: () => false,
      frames: () => ({ [Symbol.asyncIterator]: () => iterator }), onTerminal: () => () => {},
    },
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
    // InteractionUpdate #4, ThinkingDeltaUpdate #1 text and #2 style.
    const decode = (payload: Uint8Array) =>
      decodeMessage<{ interaction_update: Record<string, unknown> }>("AgentServerMessage", payload).interaction_update
    expect(decode(Uint8Array.of(10, 7, 34, 5, 10, 1, 120, 16, 2)).thinking_delta)
      .toEqual({ text: "x", thinking_style: CODEX_STYLE })
    expect(decode(Uint8Array.of(10, 5, 42, 3, 8, 176, 9)).thinking_completed)
      .toEqual({ thinking_duration_ms: 1200 })
    for (const flag of [0, 1]) {
      expect(decode(completed(flag).payload).thinking_completed).toMatchObject({ narration: flag === 1 })
    }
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

  it.each([0, DEFAULT_STYLE, CODEX_STYLE, 3, 99])("shows a first marked note of style %i exactly once before a tool", async (style) => {
    const parts = await pass([thinking("Check ", style), frame({ interaction_update: { heartbeat: {} } }),
      unstyled("the totals."), completed(1), ...shellCall(1, "call-1")])
    expect(joined(parts, "reasoning-delta")).toBe("")
    expect(joined(parts, "text-delta")).toBe("Check the totals.")
    expect(kinds(parts)).toEqual(["text-start", "text-end", "tool-call", "finish"])
    expectSeparateSpans(parts)
  })

  it("honors false over position and true after text or several blocks, even without style", async () => {
    const parts = await pass([
      thinking("one"), thinkingDone, thinking("two"), completed(0), unstyled("Note"), completed(1),
      text("Answer"), unstyled("More"), completed(1), unstyled("Last"), completed(1), ended,
    ])
    expect(joined(parts, "reasoning-delta")).toBe("onetwo")
    expect(joined(parts, "text-delta")).toBe("Note\n\nAnswer\n\nMore\n\nLast")
    expectSeparateSpans(parts)
  })

  it("never guesses from an empty, mixed-style, marked, or longer sequence", async () => {
    for (const [prefix, expected] of [
      [[thinking(" "), thinkingDone], ""], [[thinking("a", CODEX_STYLE), thinkingDone], ""],
      [[thinking("a"), completed(1)], "a"], [[thinking("a"), thinkingDone, thinking("b"), thinkingDone], ""],
    ] as const) {
      const parts = await pass([...prefix, thinking("private"), thinkingDone, ...shellCall(1, "call-1")])
      expect(joined(parts, "reasoning-delta")).toContain("private")
      expect(joined(parts, "text-delta")).toBe(expected)
    }
  })

  it("flushes incomplete or malformed thinking as reasoning and ignores orphan markers", async () => {
    const parts = await pass([thinking("one"), thinkingDone, thinking("two"), text("Answer"),
      completed(1), text("!"), thinking("three"), completed(2), thinking("four"), ended])
    expect(joined(parts, "reasoning-delta")).toBe("onetwothreefour")
    expect(joined(parts, "text-delta")).toBe("Answer!")
    expectSeparateSpans(parts)
  })

  it("never applies a later marker across corrupt gzip or truncated protobuf", async () => {
    for (const damaged of [
      { flags: 1, payload: Uint8Array.of(0x1f, 0x8b) },
      { flags: 0, payload: Uint8Array.of(10, 4, 42) },
    ]) {
      const parts = await pass([thinking("partial"), damaged, completed(1), text("Answer"), ended])
      expect(joined(parts, "reasoning-delta")).toBe("partial")
      expect(joined(parts, "text-delta")).toBe("Answer")
    }
  })

  it("keeps setup probes transparent inside a block and before a third block", async () => {
    const probe = (id: number) => frame({ exec_server_message: { id, request_context_args: {} } })
    const parts = await pass([thinking("Checking "), probe(1), thinking("files."), completed(1),
      text("Next"), thinking("a"), thinkingDone, thinking("b"), thinkingDone,
      probe(2), thinking("c"), thinkingDone, ended])
    expect(joined(parts, "text-delta")).toBe("Checking files.\n\nNext")
    expect(joined(parts, "reasoning-delta")).toBe("abc")
  })

  it("keeps explicitly marked thinking out of titles", async () => {
    const parts = await pass([thinking("Note"), completed(1), text("Title"), ended], session => { session.allowTools = false })
    expect(joined(parts, "text-delta")).toBe("Title")
    expect(joined(parts, "reasoning-delta")).toBe("Note")
  })

  it("delivers the explanation before opening the question", async () => {
    const parts = await pass([thinking("The second option checks more files."), completed(1), askQuestion()])
    expect(joined(parts, "text-delta")).toBe("The second option checks more files.")
    expect(kinds(parts)).toEqual(["text-start", "text-end", "tool-call", "finish"])
    expect(parts.find(part => part.type === "tool-call")?.toolName).toBe("question")
  })

  // The live question eval's shape: reasoning, then the note, then the question.
  it.each([
    ["AskQuestion", 1, true], ["AskQuestion", 0, false], ["AskQuestion", undefined, true],
    ["question tool", 1, true], ["question tool", 0, false], ["question tool", undefined, true],
  ] as const)("routes a note before a %s with marker %p to text: %p", async (route, flag, shown) => {
    const note = "Caching trades freshness for speed."
    const parts = await pass([thinking("Read the loader first. "), thinkingDone, thinking(note),
      flag === undefined ? thinkingDone : completed(flag), ...(route === "AskQuestion" ? [askQuestion()] : questionTool())])
    expect(joined(parts, "text-delta")).toBe(shown ? note : "")
    expect(joined(parts, "reasoning-delta")).toBe("Read the loader first. " + (shown ? "" : note))
    const noteSpan = shown ? (["text-start", "text-end"] as const) : []
    expect(kinds(parts)).toEqual(["reasoning-start", "reasoning-end", ...noteSpan, "tool-call", "finish"])
    expect(parts.find(part => part.type === "tool-call")?.toolName).toBe("question")
    expectSeparateSpans(parts)
  })

  it("does not promote a conflicting style or duplicate marker, even after a default block", async () => {
    const duplicate = { flags: 0, payload: Uint8Array.of(10, 6, 42, 4, 16, 0, 16, 1) }
    const parts = await pass([thinking("a"), thinkingDone, thinking("b"), thinking("c", 3), thinkingDone,
      text("Answer"), thinking("d"), duplicate, ended])
    expect(joined(parts, "text-delta")).toBe("Answer")
    expect(joined(parts, "reasoning-delta")).toBe("abcd")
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

  it("keeps both unmarked blocks in reasoning when text precedes a tool call", async () => {
    // Independent completion bytes: duration only, no narration marker (#287).
    const unmarked = { flags: 0, payload: Uint8Array.of(10, 5, 42, 3, 8, 176, 9) }
    const second = "More reasoning.\n\n".repeat(300)
    const parts = await pass([
      thinking("First. "), unmarked, thinking(second), thinking("Last.\n\n"), unmarked,
      checkpoint, text("Checking "), text("the totals."), ...shellCall(1, "call-1"),
    ])
    expect(joined(parts, "reasoning-delta")).toBe(`First. ${second}Last.\n\n`)
    expect(joined(parts, "text-delta")).toBe("Checking the totals.")
    expect(kinds(parts)).toEqual(["reasoning-start", "reasoning-end", "text-start", "text-end", "tool-call", "finish"])
    expectSeparateSpans(parts)
  })

  it.each([undefined, 0, 1])("shows only marked notes before the final answer (marker %p)", async (flag) => {
    const parts = await pass([
      thinking("Check the totals.\n\n"),
      thinkingDone,
      thinking("All totals match.\n\n"),
      flag === undefined ? thinkingDone : completed(flag),
      text("Done."),
      checkpoint,
      ended,
    ])
    expect(joined(parts, "reasoning-delta")).toBe(flag === 1 ? "Check the totals.\n\n" : "Check the totals.\n\nAll totals match.\n\n")
    expect(joined(parts, "text-delta")).toBe(flag === 1 ? "All totals match.\n\nDone." : "Done.")
    expectSeparateSpans(parts)
  })

  it("breaks the paragraph between a marked note and the answer", async () => {
    const parts = await pass([
      thinking("Check the totals."),
      thinkingDone,
      thinking("All totals match."),
      completed(1),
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
