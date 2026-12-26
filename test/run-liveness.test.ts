import { afterEach, describe, expect, it } from "bun:test"
import { attachSessionHeartbeat, drainSessionUntilTurnEnded, pump, pumpWithRecovery } from "../src/language-model.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { ASK_QUESTION_RESULT_FIELD } from "../src/protocol/ask-question.js"
import { resolveContinuationPolicy, sessionManager, type CursorSession, type Frame } from "../src/session.js"
import type { CursorProviderError } from "../src/errors.js"
import { sessionFixture } from "./session-fixture.js"

type TimedFrame = { afterMs: number; frame: Frame }

function serverFrame(message: Record<string, unknown>): Frame {
  return { flags: 0, payload: encodeMessage("AgentServerMessage", message) }
}

const heartbeat = () => serverFrame({ interaction_update: { heartbeat: {} } })

/** InteractionUpdate #8 `token_delta{tokens: 5}`; this client keeps it undeclared. */
const tokenDelta = (): Frame => ({ flags: 0, payload: Uint8Array.from([0x0a, 0x04, 0x42, 0x02, 0x08, 0x05]) })

const turnEnded = () => serverFrame({
  interaction_update: { turn_ended: { input_tokens: 4, output_tokens: 2 } },
})

function livenessSession(frames: TimedFrame[], semanticIdleMs: number, written: Uint8Array[] = []): CursorSession {
  let index = 0
  return sessionFixture({
    sessionId: `liveness-${Math.random().toString(16).slice(2)}`,
    conversationId: `conv-liveness-${Math.random().toString(16).slice(2)}`,
    stream: {
      write(frame: Uint8Array) { written.push(frame); return true },
      end() {},
      frames: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
      destroy() {},
      isClosed: () => false,
    } as never,
    frames: {
      next: async () => {
        const next = frames[index++]
        if (!next) return new Promise<never>(() => {})
        await Bun.sleep(next.afterMs)
        return { done: false as const, value: next.frame }
      },
    } as never,
    pending: new Map(),
    displayToolCalls: new Map(),
    nextBridgedExecId: 900_000,
    blobs: new Map(),
    toolDescriptors: [],
    requestContext: {},
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    allowTools: true,
    pumpActive: false,
    heartbeat: null,
    heartbeatCancel: null,
    billing: { key: "run:liveness", prefixTokens: 0 },
    policy: { heartbeatMs: 5, semanticIdleMs, hardCapMs: 10_000 },
    createdAt: Date.now(),
    lastInboundAt: Date.now(),
    lastHeartbeatWriteAt: Date.now(),
    semanticDeadlineAt: Date.now() + semanticIdleMs,
    closed: false,
  })
}

function collect(parts: Array<{ type: string; delta?: string }>) {
  return {
    enqueue(part: { type: string; delta?: string }) { parts.push(part) },
    close() {},
    error(error: unknown) { throw error },
  } as unknown as ReadableStreamDefaultController<any>
}

const live: CursorSession[] = []

afterEach(() => {
  for (const session of live.splice(0)) {
    session.heartbeatCancel?.()
    if (!session.closed) sessionManager.close(session, "ordinary-cleanup")
  }
})

describe("Run liveness", () => {
  it("uses Cursor CLI's 30 second silence default while retaining explicit overrides", () => {
    expect(resolveContinuationPolicy(undefined).semanticIdleMs).toBe(30_000)
    expect(resolveContinuationPolicy({ semanticIdleMs: 180_000 }).semanticIdleMs).toBe(180_000)
    expect(resolveContinuationPolicy({ softHealthMs: 180_000 }).semanticIdleMs).toBe(180_000)
  })

  it("leaves a real silence deadline after reasoning and an unfinished row to the host", async () => {
    const parts: Array<{ type: string; providerExecuted?: boolean }> = []
    const session = livenessSession([
      { afterMs: 0, frame: serverFrame({ interaction_update: { thinking_delta: { text: "Preparing the edit" } } }) },
      { afterMs: 0, frame: serverFrame({ interaction_update: { partial_tool_call: { call_id: "unfinished",
        tool_call: { edit_tool_call: { args: { path: "unfinished.txt" } } } } } }) },
    ], 40)
    session.permittedToolNames = new Set(["write"])
    session.requestContext.env = { workspace_paths: [process.cwd()] }
    live.push(session)
    let sawRow = false
    const output = collect(parts)
    const enqueue = output.enqueue.bind(output)
    output.enqueue = part => {
      enqueue(part)
      if (part.type !== "tool-input-start") return
      sawRow = true
      const deadline = session.semanticDeadlineAt
      // Client traffic is not an inbound server frame and must not delay the cutoff.
      sessionManager.recordHeartbeatWrite(session)
      expect(session.semanticDeadlineAt).toBe(deadline)
    }
    const failure = await pumpWithRecovery({
      initialSession: session, controller: output,
      recover: async () => { throw new Error("The host owns this output-only retry") },
    }).catch((error: unknown) => error)
    expect(sawRow).toBe(true)
    expect(failure).toMatchObject({ hostRetryable: true, code: "CURSOR_SEMANTIC_IDLE_TIMEOUT" })
    expect(parts.filter(part => part.type === "tool-call").every(part => part.providerExecuted)).toBe(true)
    expect(session.pending.size).toBe(0)
  })

  it("keeps a Run alive on heartbeats alone for longer than the idle limit", async () => {
    const parts: Array<{ type: string; delta?: string }> = []
    const session = livenessSession([
      // Together longer than the idle limit, each gap far shorter: a loaded
      // suite can delay a timer by more than the 35 ms this once allowed.
      ...Array.from({ length: 6 }, () => ({ afterMs: 60, frame: heartbeat() })),
      { afterMs: 0, frame: serverFrame({ interaction_update: { text_delta: { text: "answer" } } }) },
      { afterMs: 0, frame: turnEnded() },
    ], 250)
    live.push(session)

    await pump(session, collect(parts), { textId: "t", reasoningId: "r" })

    expect(parts.some((part) => part.type === "text-delta" && part.delta === "answer")).toBe(true)
    expect(parts.at(-1)?.type).toBe("finish")
  })

  it("keeps a Run alive while the model composes a tool input", async () => {
    // The frames together span more than the idle limit, and each gap leaves
    // that limit enough slack for a timer delayed under a loaded full suite.
    const composing: TimedFrame[] = [
      { afterMs: 60, frame: serverFrame({ interaction_update: { partial_tool_call: { call_id: "c1", args_text_delta: "{\"path\":" } } }) },
      { afterMs: 60, frame: tokenDelta() },
      { afterMs: 60, frame: serverFrame({ interaction_update: { tool_call_delta: { call_id: "c1", tool_call_delta: Uint8Array.of(1) } } }) },
      { afterMs: 60, frame: tokenDelta() },
      { afterMs: 60, frame: heartbeat() },
    ]
    const parts: Array<{ type: string; delta?: string }> = []
    const session = livenessSession([
      ...composing,
      { afterMs: 0, frame: serverFrame({ interaction_update: { text_delta: { text: "written" } } }) },
      { afterMs: 0, frame: turnEnded() },
    ], 200)
    live.push(session)

    await pump(session, collect(parts), { textId: "t", reasoningId: "r" })

    expect(parts.some((part) => part.type === "text-delta" && part.delta === "written")).toBe(true)
  })

  it("reads a frame that arrived while this process was busy past the idle limit", async () => {
    const parts: Array<{ type: string; delta?: string }> = []
    const session = livenessSession([
      { afterMs: 0, frame: serverFrame({ interaction_update: { text_delta: { text: "answer" } } }) },
      { afterMs: 0, frame: turnEnded() },
    ], 60)
    const frames = session.frames
    session.frames = { next: async () => {
      // Both already arrived: the wait below is this process's, not Cursor's.
      const result = await frames.next()
      Bun.sleepSync(80)
      return result
    } } as never
    session.semanticDeadlineAt = Date.now() - 1
    live.push(session)

    await pump(session, collect(parts), { textId: "t", reasoningId: "r" })

    expect(parts.some((part) => part.type === "text-delta" && part.delta === "answer")).toBe(true)
    expect(parts.at(-1)?.type).toBe("finish")
  })

  it("still fails a silent Run whose idle limit passed while this process was busy", async () => {
    const session = livenessSession([], 60)
    session.semanticDeadlineAt = Date.now() - 1
    live.push(session)
    await expect(pump(session, collect([]), { textId: "t", reasoningId: "r" }))
      .rejects.toMatchObject({ code: "CURSOR_SEMANTIC_IDLE_TIMEOUT" })
  })

  it("fails a Run that sends no frame within the idle limit, replay-safe before any output", async () => {
    const session = livenessSession([{ afterMs: 10, frame: heartbeat() }], 40)
    live.push(session)

    const error = await pump(session, collect([]), { textId: "t", reasoningId: "r" })
      .then(() => undefined, (cause: unknown) => cause as CursorProviderError)

    expect(error?.code).toBe("CURSOR_SEMANTIC_IDLE_TIMEOUT")
    expect(error?.message).toContain("Cursor Run sent no frames for 40ms")
    expect(error?.replaySafe).toBe(true)
  })

  it("renews the idle deadline from frames the fresh-turn drain reads", async () => {
    const session = livenessSession([
      { afterMs: 0, frame: heartbeat() },
      { afterMs: 0, frame: turnEnded() },
    ], 60_000)
    session.semanticDeadlineAt = Date.now() - 1
    live.push(session)

    const before = Date.now()
    expect(await drainSessionUntilTurnEnded(session, { timeoutMs: 1_000 })).toBe("turn-ended")
    expect(session.semanticDeadlineAt).toBeGreaterThanOrEqual(before + 60_000)
  })
})

function execHeartbeatIds(written: Uint8Array[]): number[] {
  return written.flatMap((frame) => {
    const control = decodeMessage("AgentClientMessage", frame).exec_client_control_message as
      | { heartbeat?: { id?: number } }
      | undefined
    return control?.heartbeat ? [control.heartbeat.id ?? 0] : []
  })
}

describe("exec heartbeats", () => {
  it("heartbeats each exec the host still runs every 3 s, and nothing else", async () => {
    const written: Uint8Array[] = []
    const session = livenessSession([], 60_000, written)
    session.policy = { heartbeatMs: 1_000, semanticIdleMs: 60_000, hardCapMs: 120_000 }
    live.push(session)
    sessionManager.registerPending(7, session, "shell_result", "bash")
    sessionManager.registerPending(8, session, "read_result", "read")
    sessionManager.registerPending(900_001, session, "", "todowrite", true)
    sessionManager.registerPending(900_002, session, ASK_QUESTION_RESULT_FIELD, "question")
    sessionManager.markExecAborted(session, 8)
    attachSessionHeartbeat(session)

    await Bun.sleep(3_300)
    expect(execHeartbeatIds(written)).toEqual([7])

    session.pending.delete(7)
    await Bun.sleep(3_100)
    expect(execHeartbeatIds(written)).toEqual([7])
  }, 15_000)

  it("stops when the heartbeat is cancelled or the session closes", async () => {
    const start = (execId: number) => {
      const written: Uint8Array[] = []
      const session = livenessSession([], 60_000, written)
      session.policy = { heartbeatMs: 1_000, semanticIdleMs: 60_000, hardCapMs: 120_000 }
      live.push(session)
      sessionManager.registerPending(execId, session, "shell_result", "bash")
      attachSessionHeartbeat(session)
      return { session, written }
    }
    const cancelled = start(3)
    cancelled.session.heartbeatCancel?.()
    const closed = start(4)
    sessionManager.close(closed.session, "ordinary-cleanup")
    // Shows that the wait is long enough for a heartbeat that was not stopped.
    const running = start(5)

    await Bun.sleep(3_300)
    expect(execHeartbeatIds(running.written)).toEqual([5])
    expect(execHeartbeatIds(cancelled.written)).toEqual([])
    expect(execHeartbeatIds(closed.written)).toEqual([])
  }, 15_000)
})
