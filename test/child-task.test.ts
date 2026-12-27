import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { awaitChildTask, childWaitRequest, type ChildTasks, type ChildTaskState, type ChildWait } from "../src/child-task.js"
import { refreshMentionedTranscripts, saveChildTranscript } from "../src/child-transcript.js"
import { openChildTranscript, removeSessionTranscripts } from "../src/runtime-files.js"
import { writeStreamMessage } from "../src/stream-write.js"
import { deliverContinuationResults, pump, readHeldRun, resetTurnStateForTests } from "../src/language-model.js"
import { captureChildLaunch, hostChildTasks } from "../src/opencode2/child-task.js"
import type { SessionInfo } from "../src/opencode2/types.js"
import { decodeMessage, decodeMessageSparse, encodeMessage } from "../src/protocol/messages.js"
import { encodeJsonAsValue, readAllFields } from "../src/protocol/struct.js"
import { parseExecServerMessage, remapNativeSubagentForCatalog, toolsToDescriptors } from "../src/protocol/tools.js"
import { sessionManager, type CursorSession, type Frame } from "../src/session.js"
import { sessionFixture } from "./session-fixture.js"
import { settles, waitUntil } from "./wait-until.js"

const CHILD = "ses_child"
type Read = ChildTasks["read"]
const tasks = (read: Read, other: Partial<ChildTasks> = {}): ChildTasks =>
  ({ read, firstRunning: async () => undefined, transcript: async () => undefined, ...other })

function liveRun(id: string, payloads: Uint8Array[] = [], tools = ["subagent"]) {
  const writes: Uint8Array[] = []
  let index = 0
  const frames: AsyncIterator<Frame> = {
    next: async () => index < payloads.length
      ? { done: false, value: { flags: 0, payload: payloads[index++]! } }
      : { done: true, value: undefined },
  }
  const definitions = tools.map(name => ({ name, description: name }))
  const descriptors = toolsToDescriptors(definitions, "opencode", [])
  const session = sessionFixture({
    sessionId: id,
    conversationId: `${id}-conversation`,
    openCodeSessionId: "parent",
    stream: {
      write(data: Uint8Array) { writes.push(data) },
      end() {},
      destroy() {},
      isClosed: () => false,
      frames: () => ({ [Symbol.asyncIterator]: () => frames }),
    } as any,
    frames,
    pending: new Map(),
    displayToolCalls: new Map(),
    nextBridgedExecId: 900_000,
    blobs: new Map(),
    toolCatalog: definitions,
    toolDescriptors: descriptors,
    requestContext: { tools: descriptors },
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    allowTools: true,
    pumpActive: true,
    heartbeat: null,
  })
  return { session, writes }
}

const receipt = (sessionID = CHILD, status = "running") => ({
  metadata: { sessionID, status },
  output: { sessionID, status, output: `The subagent is working in the background (sessionID: ${sessionID}).` },
})

/** The instructions a result carries as `ExecClientMessage.hook_additional_contexts`. */
const hookNotes = (frame: Uint8Array) =>
  decodeMessageSparse<any>("AgentClientMessage", frame).exec_client_message.hook_additional_contexts

const launched = (session: CursorSession, execId: number, extra: Record<string, unknown> = {}) => ({
  toolCallId: `cursor_${session.sessionId}_${execId}`, sessionId: session.sessionId, execId,
  toolName: "subagent", output: receipt().output.output, ...extra,
})

afterEach(() => {
  sessionManager.dispose()
  resetTurnStateForTests()
})

describe("background child launch receipts", () => {
  it("reports a launch as a running background agent, without the launch text as its answer", async () => {
    const { session, writes } = liveRun("owner")
    sessionManager.registerPending(12, session, "subagent_result", "subagent", false, {})
    expect(captureChildLaunch("parent", "cursor_owner_12", receipt())).toBe(true)

    await deliverContinuationResults(session, [launched(session, 12)])

    expect(decodeMessageSparse<any>("AgentClientMessage", writes[0]!).exec_client_message.subagent_result.success)
      .toEqual({ agent_id: CHILD, tool_call_count: 0, background_reason: 1 })
  })

  it("passes on what OpenCode 2 told the model about the launch, beside the typed reply", async () => {
    const { session, writes } = liveRun("instructed")
    sessionManager.registerPending(12, session, "subagent_result", "subagent", false, {})
    expect(captureChildLaunch("parent", "cursor_instructed_12", receipt())).toBe(true)
    // OpenCode 2.6.7 packages/core/src/tool/plugin/subagent.ts `backgroundResult`.
    const output = [
      `The subagent is working in the background (sessionID: ${CHILD}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.`,
      "DO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.",
      "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
      "To send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.",
    ].join("\n")

    await deliverContinuationResults(session, [launched(session, 12, { output })])

    expect(replies(writes, 12)).toEqual([{ success: { agent_id: CHILD, tool_call_count: 0, background_reason: 1 } }])
    expect(hookNotes(writes[0]!)).toEqual([{ hook_event_name: "postToolUse", content: output }])
  })

  it.each([["the model started", { run_in_background: true }, 1], ["the user moved", {}, 2]] as const)(
    "passes on what OpenCode 1.x told the model about a background task %s", async (_name, metadata, reason) => {
      const { session, writes } = liveRun("classic", [], ["task"])
      sessionManager.registerPending(12, session, "subagent_result", "task", false, metadata)
      // OpenCode 1.19.6 packages/opencode/src/tool/task.ts `BACKGROUND_STARTED`.
      const started = [
        "The task is working in the background. You will be notified automatically when it finishes.",
        "DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
        "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
      ].join("\n")
      const output = `<task id="${CHILD}" state="running">\n<summary>Background task started</summary>\n<task_result>\n${started}\n</task_result>\n</task>`

      await deliverContinuationResults(session, [launched(session, 12, { toolName: "task", output })])

      expect(replies(writes, 12)).toEqual([{ success: { agent_id: CHILD, tool_call_count: 0, background_reason: reason } }])
      expect(hookNotes(writes[0]!)).toEqual([{ hook_event_name: "postToolUse", content: started }])
    })

  it("adds no launch instruction to a finished or failed subagent", async () => {
    const { session, writes } = liveRun("settled", [], ["task"])
    sessionManager.registerPending(12, session, "subagent_result", "task", false, {})
    sessionManager.registerPending(13, session, "subagent_result", "task", false, {})
    const task = (state: string, tag: string) => `<task id="${CHILD}" state="${state}">\n<${tag}>\nDone.\n</${tag}>\n</task>`
    await deliverContinuationResults(session, [
      launched(session, 12, { toolName: "task", output: task("completed", "task_result") }),
      launched(session, 13, { toolName: "task", output: task("error", "task_error") }),
    ])
    expect(replies(writes, 12)[0].success.final_message).toBe("Done.")
    expect(replies(writes, 13)[0].error.error).toBe("Done.")
    for (const frame of writes) expect(decodeMessageSparse<any>("AgentClientMessage", frame).exec_client_message?.hook_additional_contexts).toBeUndefined()
  })

  it("routes a prompted follow-up by the returned agent id without a transcript or launch prose", async () => {
    const { session, writes } = liveRun("followup")
    sessionManager.registerPending(12, session, "subagent_result", "subagent", false, {})
    expect(captureChildLaunch("parent", "cursor_followup_12", { metadata: receipt().metadata })).toBe(true)
    await deliverContinuationResults(session, [launched(session, 12, { output: "Started." })])
    // agent.proto: ExecClientMessage #28, SubagentResult.success #1,
    // SubagentSuccess.agent_id #1 and background_reason #4. No field #5.
    const field = (bytes: Uint8Array, n: number) => readAllFields(bytes).find(item => item.fn === n)!.bytes!
    const success = field(field(field(writes[0]!, 2), 28), 1)
    expect(readAllFields(success).some(item => item.fn === 5)).toBe(false)
    const id = new TextDecoder().decode(field(success, 1))
    expect(id).toBe(CHILD)
    const exec = { id: 13, subagent_args: { resume_agent_id: id, subagent_type: "general", prompt: "Check one more file" } }
    expect(childWaitRequest(exec)).toBeUndefined()
    const parsed = parseExecServerMessage(exec)!
    remapNativeSubagentForCatalog(parsed, ["subagent"], { executor: "subagent", agents: [{ name: "general" }], complete: true })
    expect(parsed).toMatchObject({ toolName: "subagent", args: { sessionID: CHILD, prompt: "Check one more file" } })
  })

  it("accepts either structured copy of the receipt alone", () => {
    for (const [index, value] of [{ metadata: receipt().metadata }, { output: receipt().output }].entries()) {
      const { session } = liveRun(`copy${index}`)
      sessionManager.registerPending(12, session, "subagent_result", "subagent", false, {})
      expect(captureChildLaunch("parent", `cursor_copy${index}_12`, value)).toBe(true)
      sessionManager.dispose()
    }
  })

  it("rejects a receipt that is malformed or belongs to another call", () => {
    const { session } = liveRun("owner")
    sessionManager.registerPending(12, session, "subagent_result", "subagent", false, {})
    sessionManager.registerPending(13, session, "read_result", "read", false, {})
    const call = "cursor_owner_12"
    const conflicting = { ...receipt(), metadata: { sessionID: "ses_other", status: "running" } }
    for (const [parent, id, value] of [
      ["", call, receipt()],
      ["unrelated", call, receipt()],
      ["parent", "cursor_owner_13", receipt()],
      ["parent", "cursor_owner_99", receipt()],
      ["parent", call, receipt("parent")],
      ["parent", call, receipt("../ses_child")],
      ["parent", call, receipt(CHILD, "completed")],
      ["parent", call, { metadata: { sessionID: CHILD } }],
      ["parent", call, conflicting],
      ["parent", call, { ...receipt(), metadata: { sessionID: CHILD, status: "completed" } }],
      ["parent", call, receipt().output.output],
      ["parent", call, undefined],
    ] as const) expect(captureChildLaunch(parent, id, value)).toBe(false)
    expect(captureChildLaunch("parent", call, receipt())).toBe(true)
    expect(captureChildLaunch("parent", call, receipt())).toBe(true)
    expect(captureChildLaunch("parent", call, receipt("ses_other"))).toBe(false)
    expect(session.pending.get(12)?.resultMetadata?.hostChildID).toBe(CHILD)
    session.hostInterrupted = "stopped"
    expect(captureChildLaunch("parent", call, receipt())).toBe(false)
  })

  it("reports a launch that failed as failed, whatever its receipt says", async () => {
    const { session, writes } = liveRun("owner")
    sessionManager.registerPending(13, session, "subagent_result", "subagent", false, {})
    expect(captureChildLaunch("parent", "cursor_owner_13", receipt())).toBe(true)
    await deliverContinuationResults(session, [launched(session, 13, { error: "Subagent denied" })])
    expect(decodeMessageSparse<any>("AgentClientMessage", writes[0]!).exec_client_message.subagent_result.error.error)
      .toBe("Subagent denied")
    expect(hookNotes(writes[0]!)).toBeUndefined()
  })

  it("returns OpenCode's launch text for a dynamic subagent call, without naming a transcript", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-child-mcp-"))
    try {
      const { session, writes } = liveRun("mcp")
      session.requestContext = { ...session.requestContext, env: { project_folder: root } }
      sessionManager.registerPending(12, session, "mcp_result", "subagent", false, {})
      expect(captureChildLaunch("parent", "cursor_mcp_12", receipt())).toBe(true)
      expect(session.pending.get(12)?.resultMetadata?.hostTranscriptPath).toContain("agent-transcripts")
      await deliverContinuationResults(session, [launched(session, 12)])
      const reply = decodeMessageSparse<any>("AgentClientMessage", writes[0]!).exec_client_message
      expect(reply.subagent_result).toBeUndefined()
      expect(reply.mcp_result.success.content[0].text.text).toBe(receipt().output.output)
      expect(JSON.stringify(reply.mcp_result)).not.toContain("transcript")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("background child reader", () => {
  const answer = [
    { type: "user" },
    { type: "assistant", finish: "stop", content: [{ type: "text", text: "earlier answer" }] },
    { type: "user" },
    { type: "assistant", finish: "tool-calls", content: [
      { type: "text", text: "looking" }, { type: "tool", output: "private tool result" }] },
    { type: "assistant", finish: "stop", content: [
      { type: "reasoning", text: "private thought" }, { type: "text", text: "ready" }, { type: "text", text: "" }, { type: "text", text: "to merge" }] },
  ]
  const info = (extra: Partial<SessionInfo> = {}): SessionInfo => ({
    id: CHILD, parentID: "parent", outcome: "succeeded", time: { busy: 1, idle: 2 }, location: { directory: "." }, ...extra,
  })
  const read = (states: SessionInfo[], messages: readonly unknown[] | undefined = answer) => {
    let gets = 0
    return hostChildTasks({
      get: async () => states[Math.min(gets++, states.length - 1)]!,
      context: async () => messages,
    }).read("parent", CHILD)
  }

  it("returns the last message's text as OpenCode reports it, and the round's tool count", async () => {
    expect(await read([info()])).toEqual({ state: "complete", text: "ready\n\nto merge", calls: 1 })
    const dated = info({ time: { busy: { epochMillis: 1 }, idle: { epochMillis: 2 } } })
    expect(await read([dated])).toMatchObject({ state: "complete" })
  })

  it("reports a child that has not settled, or that starts again during the read, as running", async () => {
    expect(await read([info({ time: undefined })])).toEqual({ state: "running" })
    expect(await read([info({ time: { busy: 3, idle: 2 } })])).toEqual({ state: "running" })
    expect(await read([info(), info({ time: { busy: 3, idle: 2 } })])).toEqual({ state: "running" })
  })

  it("hides a session that is not this parent's child, before or after the read", async () => {
    expect(await read([info({ parentID: "other" })])).toEqual({ state: "missing" })
    expect(await read([info({ id: "ses_other" })])).toEqual({ state: "missing" })
    expect(await read([info(), info({ parentID: "other" })])).toEqual({ state: "missing" })
    const gone = hostChildTasks({ get: async () => { throw Object.assign(new Error("gone"), { _tag: "SessionNotFoundError" }) } })
    expect(await gone.read("parent", CHILD)).toEqual({ state: "missing" })
    // OpenCode rejects an id of another shape as an invalid request, which is not "not found".
    const strict = hostChildTasks({ get: async () => { throw new Error("invalid id") } })
    expect(await strict.read("parent", "cursor-child")).toEqual({ state: "missing" })
  })

  it("reports why a child failed, and a finished child without text as OpenCode does", async () => {
    const failed = info({ outcome: "failed" })
    expect(await read([failed], [...answer, { type: "assistant", content: [], error: { type: "unknown", message: "Model not found" } }]))
      .toEqual({ state: "failed", error: "Model not found" })
    expect(await read([failed])).toEqual({ state: "failed", error: "Subagent failed" })
    expect(await read([info({ outcome: "interrupted" })])).toEqual({ state: "failed", error: "Subagent cancelled" })
    const silent = { state: "complete", text: "Subagent completed without a text response.", calls: 0 }
    expect(await read([info()], [])).toEqual(silent as ChildTaskState)
    // A new round never reports the previous round's answer.
    expect(await read([info()], [...answer, { type: "user" }, { type: "assistant" }])).toEqual(silent as ChildTaskState)
    const long = "x".repeat(300 * 1024)
    expect(await read([info()], [{ type: "assistant", content: [{ type: "text", text: long }] }]))
      .toEqual({ state: "complete", text: long, calls: 0 })
  })

  it("throws on a host failure, which says nothing about the child", async () => {
    await expect(hostChildTasks({ get: async () => { throw new Error("busy") } }).read("parent", CHILD)).rejects.toThrow("busy")
    await expect(hostChildTasks({ get: async () => info() }).read("parent", CHILD)).rejects.toThrow("session.context")
    await expect(hostChildTasks({ get: async () => info() }).firstRunning("parent")).rejects.toThrow("session.list")
  })

  it("finds the oldest child that is still working, on any page", async () => {
    const working = { time: { busy: 3, idle: 2 } }
    const asked: unknown[] = []
    const pages: Record<string, { data: SessionInfo[]; cursor: { next?: string } }> = {
      first: { data: [info({ id: "ses_done" }), info({ id: "ses_foreign", parentID: "other", ...working })], cursor: { next: "second" } },
      second: { data: [info({ id: "ses_old", ...working }), info({ id: "ses_new", ...working })], cursor: {} },
    }
    const children = hostChildTasks({
      get: async () => info(),
      list: async input => { asked.push(input); return pages[input.cursor ?? "first"]! },
    })
    expect(await children.firstRunning("parent")).toBe("ses_old")
    expect(asked).toEqual([{ parentID: "parent", order: "asc" }, { cursor: "second" }])
    pages.second!.data = []
    expect(await children.firstRunning("parent")).toBeUndefined()
  })

  describe("transcript", () => {
    const lines = async (states: SessionInfo[], messages: readonly unknown[]) => {
      let gets = 0
      const text = await hostChildTasks({
        get: async () => states[Math.min(gets++, states.length - 1)]!,
        context: async () => messages,
      }).transcript("parent", CHILD)
      if (text === undefined) return undefined
      expect(text === "" || text.endsWith("\n")).toBe(true)
      return text.split("\n").filter(Boolean).map(line => JSON.parse(line))
    }
    const working = info({ time: { busy: 3, idle: 2 } })

    it("holds what Cursor's does: text, thinking, tool names and inputs, but no tool output", async () => {
      expect(await lines([info()], [
        { type: "user", text: "Review the change", files: [{ mime: "image/png", name: "shot.png" }, { mime: "text/plain", name: "a.txt" }, { mime: "text/plain" }] },
        { type: "synthetic", text: "host notice" },
        { type: "assistant", content: [
          { type: "reasoning", text: "Start with the diff" }, { type: "text", text: "Looking" }, { type: "text", text: " " },
          { type: "tool", name: "read", state: { status: "completed", input: { path: "a.ts" }, content: [{ type: "text", text: "tool output" }] } },
          { type: "tool", name: "shell", state: { status: "streaming", input: "{\"comm" } },
        ] },
        { type: "assistant", content: [] },
        { type: "assistant", content: [{ type: "text", text: "Ready" }, { type: "text", text: "to merge" }] },
      ])).toEqual([
        { role: "user", message: { content: [{ type: "text", text: "Review the change\n[Image]\n[File: a.txt]\n[File]" }] } },
        { role: "assistant", message: { content: [
          { type: "text", text: "Looking\n\nStart with the diff" }, { type: "tool_use", name: "read", input: { path: "a.ts" } }] } },
        { role: "assistant", message: { content: [{ type: "text", text: "Ready\nto merge" }] } },
        { type: "turn_ended", status: "success" },
      ])
    })

    it("ends with how the turn ended, and with nothing while the child works", async () => {
      const failed = [{ type: "assistant", content: [], error: { message: "Model not found" } }, { type: "idle" }]
      expect(await lines([info({ outcome: "failed" })], failed)).toEqual([{ type: "turn_ended", status: "error", error: "Model not found" }])
      expect(await lines([info({ outcome: "failed" })], [])).toEqual([{ type: "turn_ended", status: "error", error: "Subagent failed" }])
      expect(await lines([info({ outcome: "interrupted" })], [])).toEqual([{ type: "turn_ended", status: "aborted" }])
      expect(await lines([working], [])).toEqual([])
      // It ended, or started again, while its messages were read.
      expect(await lines([working, info()], [])).toEqual([])
      expect(await lines([info(), working], [])).toEqual([])
    })

    it("starts with the summary when OpenCode compacted the child", async () => {
      const [first, ...rest] = await lines([working], [
        { type: "compaction", status: "completed", summary: "Read three files" }, { type: "compaction", status: "running", summary: "" }]) ?? []
      expect(first).toEqual({ role: "user", message: { content: [
        { type: "text", text: "[Earlier messages were compacted. Summary:]\n\nRead three files" }] } })
      expect(rest).toEqual([])
    })

    it("does not exist for a session that is not this parent's child", async () => {
      expect(await lines([info({ parentID: "other" })], answer)).toBeUndefined()
      expect(await lines([info(), info({ parentID: "other" })], answer)).toBeUndefined()
      expect(await hostChildTasks({ get: async () => info() }).transcript("parent", CHILD)).toBeUndefined()
    })
  })
})

/** Cursor CLI's `isAwaitBackgroundMode` arguments. */
const WAIT = { subagent_id: "cursor-child", resume_agent_id: CHILD, prompt: "", readonly: true }
const replies = (writes: Uint8Array[], id = 57) => writes
  .map(bytes => decodeMessageSparse<any>("AgentClientMessage", bytes))
  .flatMap(frame => frame.exec_client_message?.id === id ? [frame.exec_client_message.subagent_result ?? frame.exec_client_message.subagent_await_result] : [])
const control = (writes: Uint8Array[], kind: "heartbeat" | "stream_close", id = 57) => writes
  .filter(bytes => decodeMessage<any>("AgentClientMessage", bytes).exec_client_control_message?.[kind]?.id === id).length

describe("waiting for a background child", () => {
  const wait = (id: string, read: Read | ChildTasks | undefined, permitted = () => true, request: ChildWait = { agentId: CHILD }) => {
    const run = liveRun(id)
    run.session.childTasks = typeof read === "function" ? tasks(read) : read
    return { ...run, done: awaitChildTask(run.session, 57, request, permitted) }
  }
  /** Cursor IDE's form of the wait. */
  const bounded = (id: string, read: Read | ChildTasks | undefined, timeoutMs = 60_000, agentId = CHILD, permitted = () => true) =>
    wait(id, read, permitted, { agentId, timeoutMs })

  it("recognizes only Cursor's wait arguments", () => {
    expect(childWaitRequest({ subagent_args: WAIT })).toEqual({ agentId: CHILD })
    expect(childWaitRequest({ subagent_args: { ...WAIT, prompt: " \n" } })).toEqual({ agentId: CHILD })
    for (const other of [{ prompt: "Continue" }, { readonly: false }, { run_in_background: true }, { resume_agent_id: "" },
      { resume_agent_id: undefined }]) expect(childWaitRequest({ subagent_args: { ...WAIT, ...other } })).toBeUndefined()
    expect(childWaitRequest({ read_args: { path: "a" } })).toBeUndefined()
    expect(childWaitRequest({ subagent_await_args: { agent_id: CHILD, timeout_ms: 5 } })).toEqual({ agentId: CHILD, timeoutMs: 5 })
    expect(childWaitRequest({ subagent_await_args: {} })).toEqual({ agentId: "", timeoutMs: 0 })
  })

  it("uses the agent.v1 field numbers for SubagentAwait in both directions", async () => {
    // Independent transcription of agent.proto: ExecServerMessage #37, Args #1/#2.
    const raw = Uint8Array.of(8, 57, 0xaa, 2, 6, 10, 1, 97, 16, 0xf4, 3)
    expect(childWaitRequest(decodeMessage("ExecServerMessage", raw))).toEqual({ agentId: "a", timeoutMs: 500 })
    const { writes, done } = bounded("wire", async () => ({ state: "complete", text: "ok", calls: 3 }), 0, "a")
    await done
    // AgentClientMessage #2, ExecClientMessage #37, complete #1, id #1, count #3, text #4.
    expect([...writes[0]!]).toEqual([18, 16, 8, 57, 0xaa, 2, 11, 10, 9, 10, 1, 97, 24, 3, 34, 2, 111, 107])
  })

  it.each([
    [{ state: "complete", text: "ready", calls: 2 }, { success: { agent_id: CHILD, final_message: "ready", tool_call_count: 2 } }],
    [{ state: "failed", error: "Model not found" }, { error: { agent_id: CHILD, error: "Model not found" } }],
    [{ state: "missing" }, { error: { agent_id: CHILD, error: `No background subagent found for id: ${CHILD}` } }],
  ] as Array<[ChildTaskState, Record<string, unknown>]>)("answers %j as Cursor CLI does", async (state, reply) => {
    const asked: string[][] = []
    const { session, writes, done } = wait("settled", async (...ids) => { asked.push(ids); return state })
    expect(session.childWaits?.has(57)).toBe(true)
    await done
    expect(asked).toEqual([["parent", CHILD]])
    expect(replies(writes)).toEqual([reply])
    expect(control(writes, "stream_close")).toBe(1)
    expect(session.childWaits?.size).toBe(0)
  })

  it("waits until the child settles, then stops asking", async () => {
    let reads = 0
    const { writes, done } = wait("working", async () => ++reads < 3 ? { state: "running" } : { state: "complete", text: "ready", calls: 0 })
    await done
    expect(reads).toBe(3)
    expect(replies(writes)).toHaveLength(1)
  })

  it("keeps the exec alive while the child works", async () => {
    jest.useFakeTimers()
    try {
      let settle!: (state: ChildTaskState) => void
      const { writes, done } = wait("alive", () => new Promise(resolve => { settle = resolve }))
      // The first write drains before the next tick.
      jest.advanceTimersByTime(3_000)
      await new Promise<void>(resolve => setImmediate(resolve))
      jest.advanceTimersByTime(3_000)
      settle({ state: "complete", text: "ready", calls: 0 })
      await done
      expect(control(writes, "heartbeat")).toBe(2)
      jest.advanceTimersByTime(6_000)
      expect(control(writes, "heartbeat")).toBe(2)
    } finally {
      jest.useRealTimers()
    }
  })

  it("queues only one heartbeat while an earlier write is blocked", async () => {
    jest.useFakeTimers()
    try {
      let finish!: (state: ChildTaskState) => void
      const { session, writes, done } = wait("blocked", () => new Promise(resolve => { finish = resolve }))
      let drain!: () => void
      const write = session.stream.write
      session.stream.write = () => new Promise<boolean>(resolve => { drain = () => resolve(true) })
      const previous = writeStreamMessage(session.stream, new Uint8Array(), "previous")
      await Promise.resolve()
      session.stream.write = write
      jest.advanceTimersByTime(30_000)
      drain()
      finish({ state: "complete", text: "ready", calls: 0 })
      await Promise.all([previous, done])
      expect(control(writes, "heartbeat")).toBe(1)
      expect(control(writes, "stream_close")).toBe(1)
    } finally { jest.useRealTimers() }
  })

  it("does not tell the model to relaunch a child it cannot check", async () => {
    let reads = 0
    const reader: Read = async () => { reads++; throw new Error("private host error") }
    for (const { writes, done } of [
      wait("classic", undefined), wait("withdrawn", reader, () => false), wait("host-error", reader),
    ]) {
      await done
      const [reply] = replies(writes)
      expect(reply.error.error).toContain("Do not launch it again")
      expect(reply.error.error).not.toContain("private")
    }
    expect(reads).toBe(1)
  })

  it.each([
    [{ state: "complete", text: "ready", calls: 2 }, { complete: { agent_id: CHILD, final_message: "ready", tool_call_count: 2 } }],
    [{ state: "failed", error: "Model not found" }, { error: { agent_id: CHILD, error: "Model not found" } }],
    [{ state: "missing" }, { not_found: { agent_id: CHILD } }],
    [{ state: "running" }, { still_running: { agent_id: CHILD } }],
  ] as Array<[ChildTaskState, Record<string, unknown>]>)("answers SubagentAwait about %j as Cursor IDE does", async (state, reply) => {
    let reads = 0
    const { writes, done } = bounded("ide", async () => { reads++; return state }, 0)
    await done
    expect(replies(writes)).toEqual([reply])
    expect(control(writes, "stream_close")).toBe(1)
    expect(reads).toBe(1)
  })

  it("keeps SubagentAwait open for exactly the time Cursor asked for", async () => {
    jest.useFakeTimers()
    try {
      const { writes, done } = bounded("deadline", async () => ({ state: "running" }), 600_250)
      const pass = async (ms: number) => { for (let i = 0; i < 20; i++) await Promise.resolve(); jest.advanceTimersByTime(ms) }
      for (let elapsed = 0; elapsed < 600_000; elapsed += 500) await pass(500)
      await pass(249)
      await pass(0)
      expect(replies(writes)).toEqual([])
      await pass(1)
      await settles(done)
      expect(replies(writes)).toEqual([{ still_running: { agent_id: CHILD } }])
    } finally {
      jest.useRealTimers()
    }
  })

  it("bounds a stalled poll by the original deadline and ignores its late answer", async () => {
    jest.useFakeTimers()
    let finish!: (state: ChildTaskState) => void
    let reads = 0
    const run = bounded("slow", async () => ++reads === 1 ? { state: "running" }
      : new Promise<ChildTaskState>(resolve => { finish = resolve }), 750)
    try {
      await waitUntil(() => reads === 1)
      jest.advanceTimersByTime(500)
      await waitUntil(() => reads === 2, 1000)
      jest.advanceTimersByTime(250)
      await settles(run.done, 1000)
      expect(replies(run.writes)).toEqual([{ still_running: { agent_id: CHILD } }])
    } finally {
      finish?.({ state: "complete", text: "too late", calls: 0 })
      run.session.childWaits?.get(57)?.()
      jest.useRealTimers()
      await run.done
    }
    expect(replies(run.writes)).toHaveLength(1)
  })

  it("checks access when a reply queued behind another write reaches the stream", async () => {
    const { session, writes } = liveRun("queue")
    let release!: () => void
    const write = session.stream.write
    session.stream.write = () => new Promise<boolean>(resolve => { release = () => resolve(true) })
    const previous = writeStreamMessage(session.stream, new Uint8Array(), "previous")
    await waitUntil(() => !!release)
    session.stream.write = write
    let allowed = true
    session.childTasks = tasks(async () => ({ state: "complete", text: "private", calls: 1 }))
    const done = awaitChildTask(session, 57, { agentId: CHILD }, () => allowed)
    await new Promise<void>(resolve => setImmediate(resolve))
    allowed = false
    release()
    await Promise.all([previous, done])
    expect(replies(writes)[0].error?.error).toContain("not available")
    expect(control(writes, "stream_close")).toBe(1)
  })

  it("answers an aborted SubagentAwait as aborted, unless the child has settled", async () => {
    for (const [state, reply] of [
      [{ state: "running" }, { error: { agent_id: CHILD, error: "aborted" } }],
      [{ state: "complete", text: "ready", calls: 0 }, { complete: { agent_id: CHILD, final_message: "ready", tool_call_count: 0 } }],
    ] as Array<[ChildTaskState, Record<string, unknown>]>) {
      const run = bounded("aborted", async () => { queueMicrotask(() => run.session.childWaits!.get(57)!()); return state })
      await run.done
      expect(replies(run.writes)).toEqual([reply])
      sessionManager.dispose()
    }
  })

  it("takes the parent's own id for its first running child, as Cursor IDE does", async () => {
    const asked: string[][] = []
    const read: Read = async (...ids) => { asked.push(ids); return { state: "running" } }
    const first = (child?: string) => tasks(read, { firstRunning: async parent => { asked.push([parent]); return child } })
    for (const id of ["parent", "family-conversation"]) {
      const { writes, done } = bounded("family", first(CHILD), 0, id)
      await done
      expect(replies(writes)).toEqual([{ still_running: { agent_id: CHILD } }])
      sessionManager.dispose()
    }
    expect(asked).toEqual([["parent"], ["parent", CHILD], ["parent"], ["parent", CHILD]])
    const none = bounded("none", first(), 0, "parent")
    await none.done
    expect(replies(none.writes)).toEqual([{ not_found: { agent_id: "parent" } }])
    // Cursor CLI has no such lookup.
    const cli = wait("cli", tasks(async () => ({ state: "missing" }), { firstRunning: first(CHILD).firstRunning }), () => true, { agentId: "parent" })
    await cli.done
    expect(replies(cli.writes)[0].error.error).toContain("No background subagent found")
    expect(asked).toHaveLength(5)
  })

  it.each(["parent", CHILD])("never confirms ownership when the initial lookup stalls for %s", async id => {
    jest.useFakeTimers()
    try {
      const { writes, done } = bounded("initial", tasks(() => new Promise(() => {}),
        { firstRunning: () => new Promise(() => {}) }), 100, id)
      jest.advanceTimersByTime(100)
      await settles(done)
      expect(replies(writes)[0].error).toMatchObject({ agent_id: id, error: expect.stringContaining("Do not launch it again") })
    } finally { jest.useRealTimers() }
  })

  it("ends a stuck search for the first child when Cursor aborts", async () => {
    const { session, writes, done } = bounded("search", tasks(async () => ({ state: "running" }), { firstRunning: () => new Promise(() => {}) }), 1, "parent")
    await Promise.resolve()
    session.childWaits!.get(57)!()
    await settles(done)
    expect(replies(writes)).toEqual([{ error: { agent_id: "parent", error: "aborted" } }])
  })

  it("answers SubagentAwait without access or a host that can read children", async () => {
    for (const { writes, done } of [bounded("classic", undefined), bounded("denied", async () => ({ state: "missing" }), 0, CHILD, () => false)]) {
      await done
      expect(replies(writes)[0].error).toMatchObject({ agent_id: CHILD, error: expect.stringContaining("Do not launch it again") })
    }
  })

  it("withholds an answer when access is withdrawn during the read", async () => {
    let allowed = true
    const { writes, done } = wait("revoked", async () => { allowed = false; return { state: "complete", text: "answer", calls: 0 } }, () => allowed)
    await done
    expect(replies(writes)[0].error.error).toContain("not available")
  })

  it.each([
    ["closed", (session: CursorSession) => { session.closed = true }],
    ["stopped by the host", (session: CursorSession) => { session.hostInterrupted = "stopped" }],
    ["moved to another stream", (session: CursorSession) => { session.stream = liveRun("next").session.stream }],
  ])("sends nothing once the Run was %s", async (_name, change) => {
    const { session, writes, done } = wait("over", async () => { await Promise.resolve(); change(session); return { state: "running" } })
    await done
    expect(writes).toEqual([])
    expect(session.childWaits?.size).toBe(0)
  })

  it("ends a stuck lookup when its Run is gone", async () => {
    jest.useFakeTimers()
    try {
      const { session, writes, done } = wait("stuck", () => new Promise(() => {}))
      session.closed = true
      jest.advanceTimersByTime(3_000)
      await settles(done)
      expect(writes).toEqual([])
    } finally {
      jest.useRealTimers()
    }
  })

  it("closes the Run on a failed reply even if the frame iterator is still open", async () => {
    const { session, done } = wait("lost", async () => {
      await Promise.resolve()
      session.stream.write = () => { throw new Error("write failed") }
      return { state: "complete", text: "ready", calls: 0 }
    })
    await done
    expect(session.childWaits?.size).toBe(0)
    expect(session.closed).toBe(true)
    expect(session.closeError?.replaySafe).toBe(false)
  })
})

describe("a background wait on the Run stream", () => {
  const server = (value: Record<string, unknown>) => encodeMessage("AgentServerMessage", value)
  const waitExec = server({ exec_server_message: { id: 57, subagent_args: WAIT } })
  const awaitExec = server({ exec_server_message: { id: 57, subagent_await_args: { agent_id: CHILD, timeout_ms: 60_000 } } })
  const ended = server({ interaction_update: { turn_ended: { input_tokens: 1, output_tokens: 1 } } })
  /** A Run whose later frames each wait for `gate`. */
  const run = (id: string, later: Array<[gate: () => boolean, payload: Uint8Array]>, tools?: string[], opening = waitExec) => {
    const { session, writes } = liveRun(id, [opening], tools)
    const first = session.frames.next.bind(session.frames)
    let index = -1
    session.frames.next = async () => {
      if (++index === 0) return first()
      const entry = later[index - 1]
      if (!entry) return { done: true, value: undefined }
      await waitUntil(entry[0])
      return { done: false, value: { flags: 0, payload: entry[1] } }
    }
    const parts: any[] = []
    const pumped = () => pump(session, { enqueue(part: unknown) { parts.push(part) }, error(error: Error) { throw error } } as any,
      { textId: "t", reasoningId: "r" })
    return { session, writes, parts, pumped }
  }

  it("bounds both wait forms together, coalesces repeated ids and reuses a released slot", async () => {
    const request = (id: number) => server({ exec_server_message: { id, ...(id % 2
      ? { subagent_args: WAIT }
      : { subagent_await_args: { agent_id: CHILD, timeout_ms: 60_000 } }) } })
    let reads = 0
    const { session, writes, pumped } = run("capacity", [
      [() => true, waitExec],
      ...Array.from({ length: 17 }, (_, i): [() => boolean, Uint8Array] => [() => true, request(58 + i)]),
      [() => {
        expect(session.childWaits?.size).toBe(16)
        expect(reads).toBe(16)
        return control(writes, "stream_close", 74) === 1
      }, server({ exec_server_control_message: { abort: { id: 57 } } })],
      [() => session.childWaits?.size === 15, request(75)],
      [() => control(writes, "stream_close", 75) === 1, ended],
    ])
    session.childTasks = tasks(() => ++reads === 17
      ? Promise.resolve({ state: "complete", text: "ready", calls: 0 }) : new Promise(() => {}))
    try {
      await pumped()
      for (const [id, field] of [[73, "subagent_result"], [74, "subagent_await_result"]] as const) {
        const reply = writes.map(bytes => decodeMessageSparse<any>("AgentClientMessage", bytes).exec_client_message)
          .find(message => message?.id === id)
        expect(reply[field].error).toMatchObject({ agent_id: CHILD, error: expect.stringContaining("Do not launch it again") })
        expect(control(writes, "stream_close", id)).toBe(1)
      }
      expect(replies(writes, 75)[0].success.final_message).toBe("ready")
      expect(control(writes, "stream_close", 57)).toBe(1)
    } finally { sessionManager.close(session) }
    expect(session.childWaits?.size).toBe(0)
  })

  it("answers the wait beside the Run's other frames, without a host tool call", async () => {
    let finish = false
    const { session, writes, parts, pumped } = run("wire", [
      [() => true, server({ interaction_update: { text_delta: { text: "still here" } } })],
      [() => replies(writes).length > 0, ended],
    ])
    session.childTasks = tasks(async () => {
      finish ||= parts.some(part => part.type === "text-delta")
      return finish ? { state: "complete", text: "ready", calls: 1 } : { state: "running" }
    })
    await pumped()
    expect(replies(writes)).toEqual([{ success: { agent_id: CHILD, final_message: "ready", tool_call_count: 1 } }])
    expect(parts.some(part => part.type === "tool-call")).toBe(false)
    expect(parts.some(part => part.type === "finish" && part.finishReason.unified === "stop")).toBe(true)
  })

  it("reports the child as still running when Cursor ends the wait", async () => {
    const { session, writes, pumped } = run("timeout", [
      [() => true, server({ exec_server_control_message: { abort: { id: 57 } } })],
      [() => replies(writes).length > 0, ended],
    ])
    session.childTasks = tasks(async () => ({ state: "running" }))
    await pumped()
    expect(replies(writes)).toEqual([{ error: { agent_id: CHILD, error: "Await timed out while task is still running" } }])
  })

  it("ends the wait on Cursor's abort while the Run is held for a host tool", async () => {
    const { session, writes } = liveRun("held", [server({ exec_server_control_message: { abort: { id: 57 } } })])
    session.pumpActive = false
    session.childTasks = tasks(async () => ({ state: "running" }))
    sessionManager.registerPending(12, session, "shell_result", "bash", false, {})
    const done = awaitChildTask(session, 57, { agentId: CHILD }, () => true)
    readHeldRun(session)
    await settles(done)
    expect(replies(writes)).toEqual([{ error: { agent_id: CHILD, error: "Await timed out while task is still running" } }])
    expect(session.heldFrames ?? []).toEqual([])
    expect(session.pending.get(12)?.aborted).toBeFalsy()
  })

  it.each([
    ["advertised", ["read"], {}],
    ["permitted in this turn", ["subagent", "read"], { permittedToolNames: new Set(["read"]) }],
    ["covered by known session permissions", ["subagent"], { sessionPermissionsUnavailable: true }],
  ] as Array<[string, string[], Partial<CursorSession>]>)("does not read a child unless subagent is %s", async (_name, tools, state) => {
    let reads = 0
    const { session, writes, pumped } = run("unavailable", [[() => replies(writes).length > 0, ended]], tools)
    Object.assign(session, state)
    session.childTasks = tasks(async () => { reads++; return { state: "running" } })
    await pumped()
    expect(replies(writes)[0].error.error).toContain("not available")
    expect(reads).toBe(0)
  })

  it("answers SubagentAwait on the wire, and keeps it as a replay barrier", async () => {
    const { session, writes, parts, pumped } = run("ide-wire", [[() => replies(writes).length > 0, ended]], undefined, awaitExec)
    session.childTasks = tasks(async () => ({ state: "complete", text: "ready", calls: 1 }))
    await pumped()
    expect(replies(writes)).toEqual([{ complete: { agent_id: CHILD, final_message: "ready", tool_call_count: 1 } }])
    expect(parts.some(part => part.type === "tool-call")).toBe(false)
    expect(session.replaySafety?.statefulBarrier).toBe("non-control-exec")
  })

  it("does not read a child for SubagentAwait once the plan was declined", async () => {
    let reads = 0
    const { session, writes, pumped } = run("declined", [[() => replies(writes).length > 0, ended]], undefined, awaitExec)
    session.planReviewDeclined = true
    session.childTasks = tasks(async () => { reads++; return { state: "running" } })
    await pumped()
    expect(replies(writes)[0].error.error).toContain("not available")
    expect(reads).toBe(0)
  })

  it("answers SubagentAwait, but not the CLI's wait, in a turn without tools", async () => {
    let reads = 0
    for (const [opening, error] of [[awaitExec, "Do not launch it again"], [waitExec, ""]] as const) {
      const { session, writes, pumped } = run("text-only", [[() => replies(writes).length > 0, ended]], undefined, opening)
      session.allowTools = false
      session.childTasks = tasks(async () => { reads++; return { state: "running" } })
      await pumped()
      expect(replies(writes)[0].error.error).toContain(error)
      if (!error) expect(replies(writes)[0].error.error).not.toContain("Do not launch it again")
      sessionManager.dispose()
    }
    expect(reads).toBe(0)
  })

  it("does not count Cursor's silence during the wait as a stalled Run", async () => {
    const { session, writes, pumped } = run("silent", [[() => replies(writes).length > 0, ended]])
    session.policy = { ...session.policy, semanticIdleMs: 50 }
    session.semanticDeadlineAt = Date.now() + 50
    let reads = 0
    session.childTasks = tasks(async () => ++reads < 2 ? { state: "running" } : { state: "complete", text: "ready", calls: 0 })
    await pumped()
    expect(replies(writes)).toHaveLength(1)
  })

  it("resumes the semantic idle deadline on the same frame read after the wait", async () => {
    const { session, pumped } = run("idle", [])
    session.policy = { ...session.policy, semanticIdleMs: 20 }
    const next = session.frames.next.bind(session.frames)
    let reads = 0
    session.frames.next = () => ++reads === 1 ? next() : new Promise(() => {})
    session.childTasks = tasks(async () => {
      await waitUntil(() => reads === 2)
      return { state: "complete", text: "done", calls: 0 }
    })
    try {
      await expect(settles(pumped(), 1000)).rejects.toThrow("Cursor Run sent no frames for 20ms")
      expect(reads).toBe(2)
    } finally {
      sessionManager.close(session)
    }
  })
})

describe("a background child's transcript", () => {
  let root: string
  let file: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-child-transcript-"))
    file = path.join(root, "agent-transcripts", "parent", "subagents", `${CHILD}.jsonl`)
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))
  const server = (value: Record<string, unknown>) => encodeMessage("AgentServerMessage", value)
  const ended = server({ interaction_update: { turn_ended: { input_tokens: 1, output_tokens: 1 } } })
  const located = (id: string, payloads: Uint8Array[] = [], tools?: string[]) => {
    const run = liveRun(id, payloads, tools)
    run.session.requestContext = { ...run.session.requestContext, env: { project_folder: root } }
    return run
  }
  const running: Read = async () => ({ state: "running" })
  const answered = async (childTasks: ChildTasks, request: ChildWait = { agentId: CHILD, timeoutMs: 0 }) => {
    const { session, writes } = located("transcript")
    session.childTasks = childTasks
    await awaitChildTask(session, 57, request, () => true)
    sessionManager.dispose()
    return replies(writes)[0]
  }

  it("is named by the launch, where Cursor IDE keeps it", async () => {
    const { session, writes } = located("owner")
    sessionManager.registerPending(12, session, "subagent_result", "subagent", false, {})
    expect(captureChildLaunch("parent", "cursor_owner_12", receipt())).toBe(true)
    await deliverContinuationResults(session, [launched(session, 12)])
    expect(decodeMessageSparse<any>("AgentClientMessage", writes[0]!).exec_client_message.subagent_result.success)
      .toEqual({ agent_id: CHILD, tool_call_count: 0, background_reason: 1, transcript_path: file })
    expect(fs.readFileSync(file, "utf8")).toBe("")
  })

  it("is up to date in SubagentAwait's answers, and absent from the CLI's", async () => {
    let text = "one\n"
    const other = { transcript: async () => text }
    expect(await answered(tasks(running, other))).toEqual({ still_running: { agent_id: CHILD, transcript_path: file } })
    expect(fs.readFileSync(file, "utf8")).toBe("one\n")
    text = "one\ntwo\n"
    const done = tasks(async () => ({ state: "complete", text: "ready", calls: 0 }), other)
    expect(await answered(done)).toEqual({ complete: { agent_id: CHILD, final_message: "ready", tool_call_count: 0, transcript_path: file } })
    expect(fs.readFileSync(file, "utf8")).toBe(text)
    expect(fs.readdirSync(path.dirname(file))).toEqual([`${CHILD}.jsonl`])
    expect(await answered(done, { agentId: CHILD })).toEqual({ success: { agent_id: CHILD, final_message: "ready", tool_call_count: 0 } })
  })

  it("keeps its last content, and its path, when the host cannot give a newer one", async () => {
    await answered(tasks(running, { transcript: async () => "one\n" }))
    for (const transcript of [async () => undefined, async () => { throw new Error("busy") }]) {
      expect((await answered(tasks(running, { transcript }))).still_running.transcript_path).toBe(file)
      expect(fs.readFileSync(file, "utf8")).toBe("one\n")
    }
    jest.useFakeTimers()
    try {
      let asked = false
      const stuck = answered(tasks(running, { transcript: () => { asked = true; return new Promise(() => {}) } }))
      for (let i = 0; i < 20 && !asked; i++) await Promise.resolve()
      jest.advanceTimersByTime(1_500)
      expect((await settles(stuck)).still_running.transcript_path).toBe(file)
    } finally {
      jest.useRealTimers()
    }
  })

  it("does not carry an answer past access withdrawn while it is written", async () => {
    const { session, writes } = located("withdrawn")
    let allowed = true
    session.childTasks = tasks(async () => ({ state: "complete", text: "ready", calls: 0 }),
      { transcript: async () => { allowed = false; return "" } })
    await awaitChildTask(session, 57, { agentId: CHILD, timeoutMs: 0 }, () => allowed)
    expect(replies(writes)[0].error.error).toContain("not available")
  })

  it("withholds the running child's path and contents on withdrawal during refresh", async () => {
    const { session, writes } = located("withdrawn")
    let allowed = true
    session.childTasks = tasks(running, { transcript: async () => { allowed = false; return "private" } })
    await awaitChildTask(session, 57, { agentId: CHILD, timeoutMs: 0 }, () => allowed)
    expect(replies(writes)[0].error?.error).toContain("not available")
    expect(fs.readFileSync(file, "utf8")).toBe("")
  })

  it("does not roll back a newer transcript when concurrent lookups finish out of order", async () => {
    const { session } = located("concurrent")
    let finish!: (text: string) => void
    let reads = 0
    session.childTasks = tasks(running, { transcript: async () => ++reads === 1
      ? new Promise<string>(resolve => { finish = resolve }) : "new" })
    const first = saveChildTranscript(session, CHILD)
    await waitUntil(() => !!finish)
    await saveChildTranscript(session, CHILD)
    finish("old")
    await first
    expect(fs.readFileSync(file, "utf8")).toBe("new")
  })

  it("never resurrects a deleted child's file when its pending refresh returns", async () => {
    const { session } = located("deleted")
    const sibling = openChildTranscript(root, "parent", "ses_sibling")!
    session.childTasks = tasks(running, { transcript: async () => {
      removeSessionTranscripts(root, CHILD)
      return "late"
    } })
    expect(await saveChildTranscript(session, CHILD)).toBeUndefined()
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.existsSync(sibling)).toBe(true)
  })

  it("retries an unsuccessful refresh on the next ordinary read", async () => {
    const { session } = located("retry")
    let attempts = 0
    session.childTasks = tasks(running, { transcript: async () => {
      if (++attempts === 2) throw new Error("unavailable")
      return `version ${attempts}`
    } })
    await saveChildTranscript(session, CHILD)
    await saveChildTranscript(session, CHILD)
    expect(fs.readFileSync(file, "utf8")).toBe("version 1")
    await refreshMentionedTranscripts(session, { read_args: { path: file } })
    expect(fs.readFileSync(file, "utf8")).toBe("version 3")
  })

  it("is left out when there can be no file", async () => {
    fs.writeFileSync(path.join(root, "agent-transcripts"), "not a folder")
    expect(await answered(tasks(running, { transcript: async () => "one\n" }))).toEqual({ still_running: { agent_id: CHILD } })
  })

  const reading = (requested: string) => server({ exec_server_message: { id: 58, read_args: { path: requested } } })
  const pumped = async (exec: Uint8Array, change: (session: CursorSession) => void = () => {}) => {
    const { session, writes } = located("reader", [exec, ended], ["subagent", "bash", "read"])
    let version = 0
    session.childTasks = tasks(running, { transcript: async () => `version ${++version}\n` })
    change(session)
    const parts: any[] = []
    await pump(session, { enqueue(part: unknown) { parts.push(part) }, error(error: Error) { throw error } } as any, { textId: "t", reasoningId: "r" })
    const result = writes.map(bytes => decodeMessageSparse<any>("AgentClientMessage", bytes))
      .find(frame => frame.exec_client_message?.id === 58)?.exec_client_message
    const read = session.replaySafety
    sessionManager.dispose()
    return { result, parts, version, read }
  }

  it("is rewritten for a read, which needs no host permission and keeps the replay barrier", async () => {
    await answered(tasks(running, { transcript: async () => "old\n" }))
    const { result, parts, read } = await pumped(reading(file))
    expect(result.read_result.success).toMatchObject({ path: file, content: "version 1\n" })
    expect(parts.some(part => part.type === "tool-call")).toBe(false)
    // History never holds what the model read here.
    expect(read?.execs).toEqual([expect.objectContaining({ id: 58 })])
    expect(read?.execs?.[0]?.answer).toBeUndefined()
  })

  it("is rewritten for a read over MCP too", async () => {
    await answered(tasks(running, { transcript: async () => "old\n" }))
    const args = readAllFields(readAllFields(encodeJsonAsValue({ filePath: file }))[0]!.bytes!).map(field => field.bytes!)
    const { result, parts } = await pumped(server({ exec_server_message: { id: 58, mcp_args: { name: "opencode-read", args } } }))
    expect(JSON.stringify(result.mcp_result)).toContain("version 1")
    expect(parts.some(part => part.type === "tool-call")).toBe(false)
  })

  it("is rewritten before a command that names it reaches the host", async () => {
    await answered(tasks(running, { transcript: async () => "old\n" }))
    const { parts } = await pumped(server({ exec_server_message: { id: 58, shell_args: { command: `tail ${file}` } } }))
    expect(parts.some(part => part.type === "tool-call")).toBe(true)
    expect(fs.readFileSync(file, "utf8")).toBe("version 1\n")
  })

  it("is not rewritten for another request or a turn without tools", async () => {
    await answered(tasks(running, { transcript: async () => "old\n" }))
    expect((await pumped(server({ exec_server_message: { id: 58, shell_args: { command: "ls" } } }))).version).toBe(0)
    expect((await pumped(reading(file), session => { session.allowTools = false })).version).toBe(0)
    expect(fs.readFileSync(file, "utf8")).toBe("old\n")
  })
})
