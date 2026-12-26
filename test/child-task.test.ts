import { afterEach, describe, expect, it } from "bun:test"
import { childTaskStatus, type ChildTaskReader } from "../src/child-task.js"
import { deliverContinuationResults, pump, resetTurnStateForTests } from "../src/language-model.js"
import { captureChildLaunch, childTaskReader } from "../src/opencode2/child-task.js"
import type { SessionInfo } from "../src/opencode2/types.js"
import { decodeMessage, decodeMessageSparse, encodeMessage } from "../src/protocol/messages.js"
import { toolsToDescriptors } from "../src/protocol/tools.js"
import { sessionManager, type CursorSession, type Frame } from "../src/session.js"
import { sessionFixture } from "./session-fixture.js"

const CHILD = "ses_child"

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

const launched = (session: CursorSession, execId: number, extra: Record<string, unknown> = {}) => ({
  toolCallId: `cursor_${session.sessionId}_${execId}`, sessionId: session.sessionId, execId,
  toolName: "subagent", output: receipt().output.output, ...extra,
})

function awaiting(reader?: ChildTaskReader, owned = true): CursorSession {
  const { session } = liveRun("status")
  session.readChildTask = reader
  if (owned) session.childTaskIds = new Set([CHILD])
  return session
}

afterEach(() => {
  sessionManager.dispose()
  resetTurnStateForTests()
})

describe("background child launch receipts", () => {
  it.each(["subagent_result", "mcp_result"])("trusts a child only once its %s receipt was delivered", async field => {
    const { session, writes } = liveRun("owner")
    session.readChildTask = async () => ({ state: "running" })
    sessionManager.registerPending(12, session, field, "subagent", false, {})
    expect(captureChildLaunch("parent", "cursor_owner_12", receipt())).toBe(true)
    expect(session.childTaskIds).toBeUndefined()

    await deliverContinuationResults(session, [launched(session, 12)])

    expect([...session.childTaskIds ?? []]).toEqual([CHILD])
    if (field === "subagent_result") {
      expect(decodeMessageSparse<any>("AgentClientMessage", writes[0]!).exec_client_message.subagent_result.success)
        .toMatchObject({ agent_id: CHILD, background_reason: 1 })
    }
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

  it("does not trust printed ids or a launch that failed", async () => {
    const { session } = liveRun("owner")
    session.readChildTask = async () => ({ state: "running" })
    sessionManager.registerPending(12, session, "mcp_result", "subagent", false, {})
    await deliverContinuationResults(session, [launched(session, 12, { output: '<task id="ses_child" state="running"></task>' })])
    expect(session.childTaskIds).toBeUndefined()

    sessionManager.registerPending(13, session, "subagent_result", "subagent", false, {})
    expect(captureChildLaunch("parent", "cursor_owner_13", receipt())).toBe(true)
    await deliverContinuationResults(session, [launched(session, 13, { error: "Subagent denied" })])
    expect(session.childTaskIds).toBeUndefined()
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
      { type: "reasoning", text: "private thought" }, { type: "text", text: "rea" }, { type: "text", text: "dy" }] },
  ]
  const info = (extra: Partial<SessionInfo> = {}): SessionInfo => ({
    id: CHILD, parentID: "parent", outcome: "succeeded", time: { busy: 1, idle: 2 }, location: { directory: "." }, ...extra,
  })
  const read = (states: SessionInfo[], messages: readonly unknown[] | undefined = answer) => {
    let gets = 0
    return childTaskReader({
      get: async () => states[Math.min(gets++, states.length - 1)]!,
      context: async () => messages,
    } as any)("parent", CHILD)
  }

  it("returns only the last round's final text and tool count", async () => {
    expect(await read([info()])).toEqual({ state: "complete", text: "ready", calls: 1 })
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
    expect(await childTaskReader({ get: async () => info({ parentID: CHILD }) } as any)(CHILD, CHILD)).toEqual({ state: "missing" })
  })

  it("fails when there is no confirmed final answer", async () => {
    expect(await read([info({ outcome: "failed" })])).toEqual({ state: "failed" })
    expect(await read([info({ outcome: "interrupted" })])).toEqual({ state: "failed" })
    expect(await read([info(), info({ outcome: "failed" })])).toEqual({ state: "failed" })
    expect(await read([info()], [])).toEqual({ state: "failed" })
    expect(await read([info()], [...answer, { type: "assistant", finish: "stop" }])).toEqual({ state: "failed" })
    expect(await read([info()], answer.slice(0, 4))).toEqual({ state: "failed" })
    expect(await read([info()], [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "x".repeat(256 * 1024 + 1) }] }]))
      .toEqual({ state: "failed" })
    expect(await childTaskReader({ get: async () => info() } as any)("parent", CHILD)).toEqual({ state: "failed" })
  })
})

describe("SubagentAwait status", () => {
  const ask = (session: CursorSession, timeout_ms = 0, permitted = true, agent_id: unknown = CHILD) =>
    childTaskStatus(session, { agent_id, timeout_ms }, permitted)

  it("keeps a launch receipt on resend but drops it when the same session starts another Run", async () => {
    let reads = 0
    const session = awaiting(async () => {
      reads++
      return { state: "complete", text: "from the first Run", calls: 1 }
    })
    session.runId = "first"
    sessionManager.replaceStream(session, liveRun("resend").session.stream, "first")
    expect(await ask(session)).toHaveProperty("complete")
    const pending = ask(session)
    sessionManager.replaceStream(session, liveRun("continuation").session.stream, "second")
    expect(await pending).toEqual({ not_found: { agent_id: CHILD } })
    expect(await ask(session)).toEqual({ not_found: { agent_id: CHILD } })
    expect(reads).toBe(2)
  })

  it("drops an in-flight result if subagent access is withdrawn before the host answers", async () => {
    const session = awaiting(async () => ({ state: "complete", text: "old answer", calls: 1 }))
    session.permittedToolNames = new Set(["subagent"])
    const pending = ask(session)
    session.permittedToolNames = new Set(["read"])
    expect(await pending).toEqual({ not_found: { agent_id: CHILD } })
  })

  it("maps each child state to Cursor's result", async () => {
    expect(await ask(awaiting(async () => ({ state: "complete", text: "ready", calls: 2 }))))
      .toEqual({ complete: { agent_id: CHILD, final_message: "ready", tool_call_count: 2 } })
    expect(await ask(awaiting(async () => ({ state: "running" })))).toEqual({ still_running: { agent_id: CHILD } })
    expect(await ask(awaiting(async () => ({ state: "missing" })))).toEqual({ not_found: { agent_id: CHILD } })
    expect(await ask(awaiting(async () => ({ state: "failed" })))).toHaveProperty("error")
  })

  it("never reads a child this Run did not launch, or one it may not use", async () => {
    let reads = 0
    const reader: ChildTaskReader = async () => { reads++; return { state: "running" } }
    expect(await ask(awaiting(reader, false))).toEqual({ not_found: { agent_id: CHILD } })
    expect(await ask(awaiting(reader), 0, false)).toHaveProperty("error")
    for (const id of [null, "", "x".repeat(257)]) expect(await ask(awaiting(reader), 0, true, id)).toHaveProperty("error")
    for (const change of [{ allowTools: false }, { planReviewDeclined: true }, { sessionPermissionsUnavailable: true },
      { openCodeSessionId: undefined }]) {
      expect(await ask(Object.assign(awaiting(reader), change))).toHaveProperty("error")
    }
    expect(await ask(Object.assign(awaiting(reader), { hostInterrupted: "stopped" }))).toEqual({ not_found: { agent_id: CHILD } })
    expect(reads).toBe(0)
  })

  it("explains that OpenCode 1.x has no status to read", async () => {
    const result = await ask(awaiting(undefined)) as { error: { error: string } }
    expect(result.error.error).toContain("not available in this session")
  })

  it("waits briefly for a child that finishes, and drops the answer after an interruption", async () => {
    let reads = 0
    const finishing = awaiting(async () => ++reads > 1 ? { state: "complete", text: "ready", calls: 0 } : { state: "running" })
    expect(await ask(finishing, 60_000)).toHaveProperty("complete")
    const stopped = awaiting(async () => {
      stopped.hostInterrupted = "stopped"
      return { state: "complete", text: "ready", calls: 0 }
    })
    expect(await ask(stopped)).toEqual({ not_found: { agent_id: CHILD } })
    const stoppedLater = awaiting(async () => {
      setTimeout(() => { stoppedLater.hostInterrupted = "stopped" }, 20)
      return { state: "running" }
    })
    expect(await ask(stoppedLater, 60_000)).toEqual({ not_found: { agent_id: CHILD } })
  })

  it("bounds a long wait and a stuck host, and keeps host errors private", async () => {
    const started = Date.now()
    expect(await ask(awaiting(async () => ({ state: "running" })), 600_000)).toEqual({ still_running: { agent_id: CHILD } })
    expect(await ask(awaiting(() => new Promise(() => {})))).toHaveProperty("error")
    expect(Date.now() - started).toBeLessThan(8_000)
    const result = await ask(awaiting(async () => { throw new Error("private host error") }))
    expect(JSON.stringify(result)).not.toContain("private")
    expect(result).toHaveProperty("error")
  })
})

describe("SubagentAwait on the Run stream", () => {
  it.each([["subagent", "complete"], ["read", "error"]] as const)("answers and closes the exec with %s advertised", async (tool, kind) => {
    const { session, writes } = liveRun("wire", [
      encodeMessage("AgentServerMessage", { exec_server_message: { id: 57, subagent_await_args: { agent_id: CHILD, timeout_ms: 0 } } }),
      encodeMessage("AgentServerMessage", { interaction_update: { turn_ended: { input_tokens: 1, output_tokens: 1 } } }),
    ], [tool])
    session.childTaskIds = new Set([CHILD])
    session.readChildTask = async () => ({ state: "complete", text: "ready", calls: 1 })
    const parts: any[] = []
    await pump(session, { enqueue(part: unknown) { parts.push(part) }, error(error: Error) { throw error } } as any,
      { textId: "t", reasoningId: "r" })
    const sent = writes.map(bytes => decodeMessageSparse<any>("AgentClientMessage", bytes))
    const reply = sent.find(frame => frame.exec_client_message?.id === 57)?.exec_client_message.subagent_await_result
    expect(Object.keys(reply)).toEqual([kind])
    if (kind === "complete") expect(reply.complete).toMatchObject({ agent_id: CHILD, final_message: "ready", tool_call_count: 1 })
    expect(writes.some(bytes => decodeMessage<any>("AgentClientMessage", bytes)
      .exec_client_control_message?.stream_close?.id === 57)).toBe(true)
    expect(parts.some(part => part.type === "tool-call")).toBe(false)
    expect(parts.some(part => part.type === "finish")).toBe(true)
  })

  it("fails the Run when the answer cannot be written", async () => {
    const { session } = liveRun("unwritable", [
      encodeMessage("AgentServerMessage", { exec_server_message: { id: 57, subagent_await_args: { agent_id: CHILD, timeout_ms: 0 } } }),
      encodeMessage("AgentServerMessage", { interaction_update: { turn_ended: { input_tokens: 1, output_tokens: 1 } } }),
    ])
    session.childTaskIds = new Set([CHILD])
    session.readChildTask = async () => ({ state: "complete", text: "ready", calls: 1 })
    session.stream.write = () => { throw new Error("write failed") }
    const parts: any[] = []
    const errors: unknown[] = []
    const failure = await pump(session, {
      enqueue(part: unknown) { parts.push(part) }, error(error: unknown) { errors.push(error) },
    } as any, { textId: "t", reasoningId: "r" }).then(() => undefined, (error: unknown) => error)
    const reported = [failure, ...errors, ...parts.filter(part => part.type === "error").map(part => part.error)].map(String).join("\n")
    expect(reported).toContain("subagent-await reply failed")
    expect(parts.some(part => part.type === "finish" && part.finishReason?.unified === "stop")).toBe(false)
  })
})
