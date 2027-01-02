import { describe, expect, it } from "bun:test"
import { CursorTransportError } from "../src/errors.js"
import {
  analyzeReplayFrame,
  announcedCallsClaimed,
  AttemptReplaySafety,
  describeFrameLayout,
  historyCoverage,
  markRunInjectionDelivered,
  takeAppendedInjection,
  trackRunInjection,
  type ProviderAnswer,
  type ReplaySafetyState,
  type RunInjection,
} from "../src/replay-safety.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import { shellIdFromWaitArgs } from "../src/shell-completion.js"

function varint(value: number): number[] {
  const out: number[] = []
  while (value > 0x7f) {
    out.push((value & 0x7f) | 0x80)
    value >>>= 7
  }
  out.push(value)
  return out
}

function lengthDelimited(field: number, bytes: Uint8Array = new Uint8Array()): number[] {
  return [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes]
}

function kvFrame(...fields: number[][]): Uint8Array {
  return Uint8Array.from(lengthDelimited(4, Uint8Array.from(fields.flat())))
}

const id = [...varint(1 << 3), 7]
const getBlob = lengthDelimited(2, Uint8Array.from(lengthDelimited(1, new TextEncoder().encode("blob"))))
// `KvServerMessage.span_context` (#4): Cursor sends it on live KV requests.
const span = lengthDelimited(4, Uint8Array.from(lengthDelimited(1, new TextEncoder().encode("trace"))))
const kv = { id: 7, get_blob_args: { blob_id: new TextEncoder().encode("blob") } }

describe("inline catalog recovery", () => {
  const analyze = (completed: boolean, extra: number[] = [], spill = false, toolExtra: number[] = []) => {
    const args = lengthDelimited(1, new TextEncoder().encode("opencode"))
    const success = [...lengthDelimited(1, new TextEncoder().encode("tools")),
      ...(spill ? lengthDelimited(2, new TextEncoder().encode("/catalog.json")) : [])]
    const catalog = [...lengthDelimited(1, Uint8Array.from(args)),
      ...(completed ? lengthDelimited(2, Uint8Array.from(lengthDelimited(1, Uint8Array.from(success)))) : []), ...extra]
    const frame = updateFrame(completed ? 3 : 2, [
      ...lengthDelimited(1, new TextEncoder().encode("catalog")),
      ...lengthDelimited(2, Uint8Array.from([
        ...lengthDelimited(44, Uint8Array.from(catalog)),
        ...lengthDelimited(57, new TextEncoder().encode("catalog")),
        ...varint(59 << 3), 1,
        ...(completed ? [...varint(60 << 3), 2] : []),
        ...toolExtra,
      ])),
    ])
    const decoded = decodeMessage<{ interaction_update: Record<string, unknown> }>("AgentServerMessage", frame)
    return analyzeReplayFrame(frame, { interactionUpdate: decoded.interaction_update }).toolLifecycle
  }

  it("accounts for a completed read-only catalog but does not authorize a naked replay", () => {
    const state: ReplaySafetyState = {}
    const safety = new AttemptReplaySafety("run", state)
    safety.recordToolLifecycle(analyze(false))
    expect(announcedCallsClaimed(state)).toBe(false)
    safety.recordToolLifecycle(analyze(true))
    expect(state.historyRebaseUnsafe).toBeUndefined()
    expect(announcedCallsClaimed(state)).toBe(true)
    expect(safety.applyTo(new CursorTransportError("drop", { transient: true, replaySafe: true })).replaySafe).toBe(false)
  })

  it.each([
    ["unknown field", lengthDelimited(90), false],
    ["repeated args", lengthDelimited(1), false],
    ["spilled result", [], true],
  ] as const)("rejects a catalog completion with %s", (_name, extra, spill) => {
    const state: ReplaySafetyState = {}
    const safety = new AttemptReplaySafety("run", state)
    safety.recordToolLifecycle(analyze(false))
    const completion = analyze(true, [...extra], spill)
    expect(completion?.catalog).toBeUndefined()
    safety.recordToolLifecycle(completion)
    expect(state.historyRebaseUnsafe).toBe(true)
    expect(announcedCallsClaimed(state)).toBe(false)
  })

  it("requires the matching start and rejects duplicate starts", () => {
    const state: ReplaySafetyState = {}
    const safety = new AttemptReplaySafety("run", state)
    safety.recordToolLifecycle(analyze(true))
    expect(state.historyRebaseUnsafe).toBe(true)
    const duplicate: ReplaySafetyState = {}
    const other = new AttemptReplaySafety("run", duplicate)
    other.recordToolLifecycle(analyze(false))
    other.recordToolLifecycle(analyze(false))
    other.recordToolLifecycle(analyze(true))
    expect(duplicate.historyRebaseUnsafe).toBe(true)
  })

  it("does not discard mixed variants or malformed catalog metadata", () => {
    for (const extra of [lengthDelimited(15), lengthDelimited(90), lengthDelimited(59),
      [...varint(59 << 3), 3], lengthDelimited(57), [...varint(60 << 3), 3]]) {
      expect(analyze(true, [], false, extra)?.catalog).toBeUndefined()
    }
  })
})

describe("Cursor-side waits", () => {
  // Independent bytes from the Cursor CLI 2026.10.22 descriptors: ToolCall await_tool_call #42 =
  // AwaitToolCall {args #1, result #2}; AwaitArgs {task_id #1, block_until_ms #2, regex #3};
  // AwaitResult {complete #1, still_running #2, error #3, success #4}; AwaitSuccess {complete #1,
  // still_running #2}; AwaitTaskStillRunning {task_id #1, runtime_ms #2, output_file_path #3,
  // output_length #4, regex_requested #5, regex_match #6, wake_reason #7}; AwaitTaskComplete
  // {#1–#6 likewise, exit_code #7, wake_reason #8}.
  const bytes = (field: number, body: number[] = []) => lengthDelimited(field, Uint8Array.from(body))
  const text = (field: number, value: string) => lengthDelimited(field, new TextEncoder().encode(value))
  const number = (field: number, value: number) => [...varint(field << 3), ...varint(value)]
  const taskArgs = [...text(1, "7"), ...number(2, 30_000)]
  const sleepArgs = number(2, 20_000)
  const task = [...text(1, "7"), ...number(2, 30_000), ...text(3, "terminals/7.txt"), ...number(4, 812)]
  const timedOut = bytes(4, bytes(2, task))
  const slept = bytes(4, bytes(1, number(2, 20_000)))
  const analyze = (completed: boolean, args: number[], result?: number[], toolExtra: number[] = [], callId = "wait") => {
    const frame = updateFrame(completed ? 3 : 2, [
      ...text(1, callId),
      ...bytes(2, [
        ...bytes(42, [...bytes(1, args), ...(result ? bytes(2, result) : [])]),
        ...text(57, callId), ...number(59, 1), ...(completed ? number(60, 2) : []),
        ...toolExtra,
      ]),
    ])
    const decoded = decodeMessage<{ interaction_update: Record<string, unknown> }>("AgentServerMessage", frame)
    return analyzeReplayFrame(frame, { interactionUpdate: decoded.interaction_update }).toolLifecycle
  }

  it.each([
    ["a wait whose task is still running when it times out", taskArgs, timedOut],
    ["a timed-out wait for a regex that did not match", [...taskArgs, ...text(3, "ready")],
      bytes(4, bytes(2, [...task, ...number(5, 1)]))],
    ["a sleep that ran its whole length", sleepArgs, slept],
  ] as const)("accounts for %s without authorizing a naked replay", (_name, args, result) => {
    const start = analyze(false, [...args])
    expect(start).toEqual({ kind: "started", callId: "wait", waitArgs: expect.any(String) })
    expect(analyze(true, [...args], [...result])).toEqual({ kind: "completed", callId: "wait", waitArgs: start?.waitArgs })
    const state: ReplaySafetyState = {}
    const safety = new AttemptReplaySafety("run", state)
    safety.recordToolLifecycle(analyze(false, [...args]))
    expect(announcedCallsClaimed(state)).toBe(false)
    safety.recordToolLifecycle(analyze(true, [...args], [...result]))
    expect(state.historyRebaseUnsafe).toBeUndefined()
    expect(announcedCallsClaimed(state)).toBe(true)
    // The model saw the wait's result: the attempt that received it stays a barrier.
    expect(safety.applyTo(new CursorTransportError("drop", { transient: true, replaySafe: true })))
      .toMatchObject({ replaySafe: false, replayBarrier: "stateful" })
  })

  it("only identifies an AwaitShell final result for the task it named", () => {
    const final = bytes(4, bytes(1, [...task, ...number(7, 0)]))
    const wrongTask = bytes(4, bytes(1, text(1, "17")))
    expect(analyze(true, taskArgs, final)?.finalWaitArgs).toEqual(analyze(false, taskArgs)?.waitArgs)
    expect(analyze(true, taskArgs, wrongTask)?.finalWaitArgs).toBeUndefined()
    expect(analyze(true, taskArgs, bytes(3))?.finalWaitArgs).toBeUndefined()
  })

  it.each([
    ["a finished task's exit code", taskArgs, bytes(4, bytes(1, [...task, ...number(7, 0)]))],
    ["a finished task without an exit code", taskArgs, bytes(4, bytes(1, task))],
    ["a regex match", taskArgs, bytes(4, bytes(2, [...task, ...text(6, "ready")]))],
    ["a wake reason", taskArgs, bytes(4, bytes(2, [...task, ...text(7, "user_message")]))],
    ["an error", taskArgs, bytes(3, text(1, "no such task"))],
    ["a result outside success", taskArgs, bytes(2, task)],
    ["an unknown success variant", taskArgs, bytes(4, bytes(3, task))],
    ["an unknown result field", taskArgs, bytes(4, bytes(2, [...task, ...number(9, 1)]))],
    ["a repeated task id", taskArgs, bytes(4, bytes(2, [...task, ...text(1, "7")]))],
    ["no task id", taskArgs, bytes(4, bytes(2, number(2, 30_000)))],
    ["a different result task id", taskArgs, bytes(4, bytes(2, [...text(1, "8"), ...number(2, 30_000)]))],
    ["a sleep that ended early", sleepArgs, bytes(4, bytes(1, number(2, 4_000)))],
    ["a sleep result naming a task", sleepArgs, bytes(4, bytes(1, [...number(2, 20_000), ...text(1, "7")]))],
    ["a sleep that timed out like a task", sleepArgs, timedOut],
    ["a wait with neither task nor duration", [], slept],
    ["a regex wait with no task", [...sleepArgs, ...text(3, "ready")], slept],
    ["an empty task id", text(1, ""), timedOut],
    ["an unknown argument", [...taskArgs, ...number(9, 1)], timedOut],
  ] as const)("keeps a wait with %s unaccounted for", (_name, args, result) => {
    expect(analyze(true, [...args], [...result])?.waitArgs).toBeUndefined()
    const state: ReplaySafetyState = {}
    const safety = new AttemptReplaySafety("run", state)
    safety.recordToolLifecycle(analyze(false, [...args]))
    safety.recordToolLifecycle(analyze(true, [...args], [...result]))
    expect(state.historyRebaseUnsafe).toBe(true)
    expect(announcedCallsClaimed(state)).toBe(false)
  })

  it("rejects other tool-call members beside the wait and a start that already holds a result", () => {
    for (const extra of [bytes(15), bytes(54), text(57, "again"), bytes(59)]) {
      expect(analyze(false, taskArgs, undefined, extra)?.waitArgs).toBeUndefined()
      expect(analyze(true, taskArgs, timedOut, extra)?.waitArgs).toBeUndefined()
    }
    expect(analyze(false, taskArgs, timedOut)?.waitArgs).toBeUndefined()
    expect(analyze(true, taskArgs)?.waitArgs).toBeUndefined()
  })

  it("requires its own start, once, and keeps an unfinished wait unaccounted for", () => {
    const unstarted: ReplaySafetyState = {}
    new AttemptReplaySafety("run", unstarted).recordToolLifecycle(analyze(true, taskArgs, timedOut))
    expect(unstarted.historyRebaseUnsafe).toBe(true)

    const duplicate: ReplaySafetyState = {}
    const twice = new AttemptReplaySafety("run", duplicate)
    twice.recordToolLifecycle(analyze(false, taskArgs))
    twice.recordToolLifecycle(analyze(false, taskArgs))
    expect(duplicate.historyRebaseUnsafe).toBe(true)

    const other: ReplaySafetyState = {}
    const mismatched = new AttemptReplaySafety("run", other)
    mismatched.recordToolLifecycle(analyze(false, taskArgs, undefined, [], "wait-1"))
    mismatched.recordToolLifecycle(analyze(true, taskArgs, timedOut, [], "wait-2"))
    expect(other.historyRebaseUnsafe).toBe(true)

    const unfinished: ReplaySafetyState = {}
    new AttemptReplaySafety("run", unfinished).recordToolLifecycle(analyze(false, sleepArgs))
    expect(unfinished.historyRebaseUnsafe).toBeUndefined()
    expect(announcedCallsClaimed(unfinished)).toBe(false)
  })

  it("leaves a wait its terminal polls claimed to the host-exec rule", () => {
    const state: ReplaySafetyState = {}
    const safety = new AttemptReplaySafety("run", state)
    safety.recordToolLifecycle(analyze(false, taskArgs))
    safety.markBarrier("non-control-exec")
    safety.recordExec(50, "wait")
    safety.recordProviderAnswer(50, "terminal-read")
    // A claimed completion leaves history usable, whatever its result.
    safety.recordToolLifecycle(analyze(true, taskArgs, bytes(4, bytes(1, [...task, ...number(7, 0)]))))
    expect(state.historyRebaseUnsafe).toBeUndefined()
    expect(state.waitCalls).toEqual({ wait: { args: expect.any(String), ended: true } })
    expect(announcedCallsClaimed(state)).toBe(true)
  })

  describe("polled in the cut attempt (#355)", () => {
    const poll = (safety: AttemptReplaySafety, id: number, { callId = "wait" as string | null, shell = 7, ended = false } = {}) => {
      safety.markBarrier("non-control-exec", id)
      safety.recordExec(id, callId ?? undefined)
      safety.recordTerminalRead(id, ended, waitArgs => shellIdFromWaitArgs(waitArgs) === shell)
    }
    /** The wait starts in the step before the one `record` describes. */
    const rebuildable = (record: (safety: AttemptReplaySafety) => void, state: ReplaySafetyState = {}) => {
      new AttemptReplaySafety("run", state).recordToolLifecycle(analyze(false, taskArgs))
      const safety = new AttemptReplaySafety("run", state)
      record(safety)
      return safety.applyTo(new CursorTransportError("drop", { transient: true, replaySafe: true })).replayBarrierRebuildable === true
    }
    const finished = bytes(4, bytes(1, [...task, ...number(7, 0)]))
    const matched = bytes(4, bytes(2, [...task, ...text(6, "ready")]))

    it("is no barrier while the wait is open or after it times out", () => {
      const state: ReplaySafetyState = {}
      expect(rebuildable((safety) => { poll(safety, 50); poll(safety, 51) }, state)).toBe(true)
      expect(announcedCallsClaimed(state)).toBe(true)
      expect(historyCoverage(state, new Set())).toEqual({ hostExecs: 0, answers: { "terminal-read": 2 }, complete: true })
      expect(rebuildable((safety) => { poll(safety, 50); safety.recordToolLifecycle(analyze(true, taskArgs, timedOut)) })).toBe(true)
    })

    it.each([
      ["a poll that read the shell's end", (safety) => poll(safety, 50, { ended: true })],
      ["a poll of another shell", (safety) => poll(safety, 50, { shell: 8 })],
      ["a read the model made itself", (safety) => poll(safety, 50, { callId: "read" })],
      ["a read without a call id", (safety) => poll(safety, 50, { callId: null })],
      ["a finished wait", (safety) => { poll(safety, 50); safety.recordToolLifecycle(analyze(true, taskArgs, finished)) }],
      ["a regex match", (safety) => { poll(safety, 50); safety.recordToolLifecycle(analyze(true, taskArgs, matched)) }],
      ["a poll after the wait timed out", (safety) => {
        poll(safety, 50); safety.recordToolLifecycle(analyze(true, taskArgs, timedOut)); poll(safety, 51)
      }],
      ["a poll after the wait finished", (safety) => {
        poll(safety, 50); safety.recordToolLifecycle(analyze(true, taskArgs, finished)); poll(safety, 51)
      }],
      ["other output", (safety) => { poll(safety, 50); safety.markBarrier("visible-text") }],
      ["the start of the wait", (safety) => {
        safety.recordToolLifecycle(analyze(false, taskArgs, undefined, [], "second")); poll(safety, 50, { callId: "second" })
      }],
    ] as Array<[string, (safety: AttemptReplaySafety) => void]>)("keeps %s a barrier", (_name, record) => {
      expect(rebuildable(record)).toBe(false)
    })

    it("carries the end of a polled wait into no later attempt", () => {
      const state: ReplaySafetyState = {}
      rebuildable((safety) => { poll(safety, 50); safety.recordToolLifecycle(analyze(true, taskArgs, finished)) }, state)
      const next = new AttemptReplaySafety("run", state)
      next.recordToolLifecycle(analyze(true, taskArgs, finished))
      expect(next.applyTo(new CursorTransportError("drop", { transient: true, replaySafe: true })).replayBarrier).toBeUndefined()
    })
  })

  it("does not account for a completion whose args changed since the start", () => {
    for (const [started, completed, result] of [
      [sleepArgs, taskArgs, timedOut],
      [number(2, 30_000), sleepArgs, slept],
      [[...taskArgs, ...text(3, "ready")], taskArgs, timedOut],
    ] as const) {
      const state: ReplaySafetyState = {}
      const safety = new AttemptReplaySafety("run", state)
      safety.recordToolLifecycle(analyze(false, [...started]))
      safety.recordToolLifecycle(analyze(true, [...completed], result))
      expect(state.historyRebaseUnsafe).toBe(true)
      expect(announcedCallsClaimed(state)).toBe(false)
    }
  })
})

describe("replay frame analysis", () => {
  it("treats a KV request with its span context as a control frame", () => {
    expect(analyzeReplayFrame(kvFrame(id, getBlob, span), { kv })).toEqual({ barrier: undefined })
    expect(analyzeReplayFrame(kvFrame(id, getBlob), { kv }).barrier).toBeUndefined()
  })

  it("keeps the barrier for unknown or repeated KV fields", () => {
    const unknown = [...varint((20 << 3) | 0), 1]
    expect(analyzeReplayFrame(kvFrame(id, getBlob, unknown), { kv }).barrier).toBe("unknown-or-malformed-frame")
    expect(analyzeReplayFrame(kvFrame(id, getBlob, span, span), { kv }).barrier).toBe("unknown-or-malformed-frame")
  })
})

function updateFrame(field: number, body: number[]): Uint8Array {
  return Uint8Array.from(lengthDelimited(1, Uint8Array.from(lengthDelimited(field, Uint8Array.from(body)))))
}

describe("interaction update analysis", () => {
  const text = lengthDelimited(1, new TextEncoder().encode("hm"))

  it("accepts Cursor's informational updates and styled thinking", () => {
    // thinking_completed{thinking_duration_ms} #5, token_delta{tokens} #8.
    expect(analyzeReplayFrame(updateFrame(5, [...varint(1 << 3), 42]), { interactionUpdate: {} }).barrier).toBeUndefined()
    expect(analyzeReplayFrame(updateFrame(8, [...varint(1 << 3), 3]), { interactionUpdate: {} }).barrier).toBeUndefined()
    // thinking_delta{text, thinking_style} #4.
    const styled = updateFrame(4, [...text, ...varint(2 << 3), 1])
    expect(analyzeReplayFrame(styled, { interactionUpdate: { thinking_delta: { text: "hm" } } }))
      .toEqual({ barrier: undefined })
  })

  it("accepts Cursor's in-turn summary of an oversized input", () => {
    // summary_started #10, summary{summary} #9, summary_completed #11.
    expect(analyzeReplayFrame(updateFrame(10, []), { interactionUpdate: { summary_started: {} } }).barrier).toBeUndefined()
    expect(analyzeReplayFrame(updateFrame(9, text), { interactionUpdate: { summary: { summary: "hm" } } }).barrier).toBeUndefined()
    expect(analyzeReplayFrame(updateFrame(11, []), { interactionUpdate: { summary_completed: {} } }).barrier).toBeUndefined()
  })

  it("keeps the barrier for undeclared updates and unknown delta fields", () => {
    // shell_output_delta #12 is not a member this client declares.
    expect(analyzeReplayFrame(updateFrame(12, text), { interactionUpdate: {} }).barrier).toBe("unknown-or-malformed-frame")
    const textWithUnknown = updateFrame(1, [...text, ...varint(3 << 3), 1])
    expect(analyzeReplayFrame(textWithUnknown, { interactionUpdate: { text_delta: { text: "hm" } } }).barrier)
      .toBe("unknown-or-malformed-frame")
    // A second top-level oneof member, or a repeated timing field, is not a frame this client knows.
    const twoMembers = Uint8Array.from([...updateFrame(13, []), ...lengthDelimited(4, Uint8Array.from(id))])
    expect(analyzeReplayFrame(twoMembers, { interactionUpdate: { heartbeat: {} } }).barrier).toBe("unknown-or-malformed-frame")
  })
})

describe("user-message-appended updates", () => {
  // Independent bytes from the shipped CLI descriptors: InteractionUpdate #6,
  // UserMessageAppendedUpdate.user_message #1, UserMessage text #1 / id #2 / mode #4.
  const userMessage = Uint8Array.of(0x0a, 0x02, 0x68, 0x69, 0x12, 0x02, 0x6d, 0x31, 0x20, 0x03)
  const appended = lengthDelimited(1, userMessage)
  const frame = updateFrame(6, appended)
  const decoded = decodeMessage<{ interaction_update: Record<string, unknown> }>("AgentServerMessage", frame)

  it("decodes the appended user message using the vendor field numbers", () => {
    expect(decoded).toMatchObject({ interaction_update: {
      user_message_appended: { user_message: { text: "hi", message_id: "m1", mode: 3 } },
    } })
  })

  it("recognizes a stateful update, including the timing field seen after injection", () => {
    expect(analyzeReplayFrame(frame, { interactionUpdate: decoded.interaction_update }).barrier)
      .toBe("stateful-interaction")
    const timed = Uint8Array.from(lengthDelimited(1, Uint8Array.from([
      ...lengthDelimited(6, Uint8Array.from(appended)), 0xc8, 0x01, 0x01,
    ])))
    expect(describeFrameLayout(timed)).toBe("1:2{6:2{1:2},25:0}")
    expect(analyzeReplayFrame(timed, { interactionUpdate: decoded.interaction_update }).barrier)
      .toBe("stateful-interaction")
  })

  it("keeps missing, repeated, unknown, or mistyped appended-message fields unknown", () => {
    for (const body of [[], [...appended, ...appended], lengthDelimited(2, userMessage), [0x08, 0x01]]) {
      expect(analyzeReplayFrame(updateFrame(6, body), { interactionUpdate: decoded.interaction_update }).barrier)
        .toBe("unknown-or-malformed-frame")
    }
    expect(analyzeReplayFrame(frame, { interactionUpdate: {} }).barrier).toBe("unknown-or-malformed-frame")
  })

  it("keeps mixed update members unknown", () => {
    const mixed = Uint8Array.from(lengthDelimited(1, Uint8Array.from([
      ...lengthDelimited(6, Uint8Array.from(appended)), ...lengthDelimited(13),
    ])))
    expect(analyzeReplayFrame(mixed, { interactionUpdate: decoded.interaction_update }).barrier)
      .toBe("unknown-or-malformed-frame")
  })
})

describe("echoes of the Run's own injections", () => {
  const utf8 = (text: string) => new TextEncoder().encode(text)
  // Independent bytes: UserMessage text #1, message_id #2, then the flag and two
  // timestamps (#24–#26, varints) a recorded echo of an injection carries.
  const metadata = [...varint(24 << 3), 1, ...varint(25 << 3), ...varint(1_791_275_000), ...varint(26 << 3), ...varint(1_791_275_001)]
  const userMessage = (text = "steer", messageId = "m-1", extra: number[] = metadata) =>
    [...lengthDelimited(1, utf8(text)), ...lengthDelimited(2, utf8(messageId)), ...extra]
  const echo = (body: number[]) => updateFrame(6, lengthDelimited(1, Uint8Array.from(body)))
  const analyze = (frame: Uint8Array) => analyzeReplayFrame(frame, {
    interactionUpdate: decodeMessage<{ interaction_update: Record<string, unknown> }>("AgentServerMessage", frame).interaction_update,
  })

  it("reads the message id and text of an echo, with or without Cursor's metadata", () => {
    expect(describeFrameLayout(echo(userMessage()), 4)).toBe("1:2{6:2{1:2{1:2,2:2,24:0,25:0,26:0}}}")
    for (const body of [userMessage(), userMessage("steer", "m-1", [])]) {
      expect(analyze(echo(body))).toEqual({
        barrier: "stateful-interaction", appendedUserMessage: { messageId: "m-1", text: "steer" },
      })
    }
  })

  it("does not read a message carrying anything an injection does not send", () => {
    for (const body of [
      [], // an empty user_message
      [...userMessage(), ...varint(4 << 3), 3], // mode
      [...userMessage(), ...lengthDelimited(3)], // selected_context
      [...userMessage(), ...lengthDelimited(1, utf8("again"))],
      [...userMessage(), ...varint(24 << 3), 0],
      [...lengthDelimited(1, utf8("steer")), ...lengthDelimited(2, utf8("m-1")), ...lengthDelimited(24)],
      [...lengthDelimited(1, utf8("steer")), ...metadata],
      [...lengthDelimited(2, utf8("m-1")), ...metadata],
      [...lengthDelimited(1, Uint8Array.of(0xff)), ...lengthDelimited(2, utf8("m-1"))],
    ]) {
      const result = analyze(echo(body))
      expect(result.barrier).toBe("stateful-interaction")
      expect(result.appendedUserMessage).toBeUndefined()
    }
  })

  it("matches a delivered injection once, by message id and text", () => {
    const injections: RunInjection[] = []
    trackRunInjection(injections, { kind: "note", injectionId: "i-1", messageId: "m-1", text: "note", notes: ["<system-update>note</system-update>"] })
    trackRunInjection(injections, { kind: "steer", injectionId: "i-2", messageId: "m-2", text: "steer" })
    expect(takeAppendedInjection(injections, { messageId: "m-2", text: "steer" })).toBeUndefined()
    markRunInjectionDelivered(injections, "i-2")
    expect(takeAppendedInjection(injections, { messageId: "m-2", text: "other" })).toBeUndefined()
    expect(takeAppendedInjection(injections, { messageId: "m-3", text: "steer" })).toBeUndefined()
    expect(takeAppendedInjection(injections, { messageId: "m-2", text: "steer" })).toEqual({ kind: "steer", injectionId: "i-2" })
    expect(takeAppendedInjection(injections, { messageId: "m-2", text: "steer" })).toBeUndefined()
    markRunInjectionDelivered(injections, "i-1")
    expect(takeAppendedInjection(injections, { messageId: "m-1", text: "note" }))
      .toEqual({ kind: "note", injectionId: "i-1", notes: ["<system-update>note</system-update>"] })
  })

  it("keeps a matched echo a stateful barrier that leaves the rebuild to its history check", () => {
    const failure = () => new CursorTransportError("drop", { transient: true, replaySafe: true })
    const state: ReplaySafetyState = {}
    const safety = new AttemptReplaySafety("run-1", state)
    safety.recordAppendedMessage({ kind: "steer", injectionId: "i-1" })
    expect(safety.applyTo(failure())).toMatchObject({ replaySafe: false, replayBarrier: "stateful", replayBarrierRebuildable: true })
    expect(state).toEqual({ statefulBarrier: "stateful-interaction", appendedInjections: [{ kind: "steer", injectionId: "i-1" }] })

    safety.recordAppendedMessage(undefined)
    expect(state.historyRebaseUnsafe).toBe(true)
    expect(safety.applyTo(failure()).replayBarrierRebuildable).toBeUndefined()
  })

  it("leaves no echo-only exemption to an attempt with other activity", () => {
    for (const other of [
      (safety: AttemptReplaySafety) => safety.markBarrier("visible-text"),
      (safety: AttemptReplaySafety) => safety.markBarrier("non-control-exec"),
    ]) {
      const safety = new AttemptReplaySafety("run-1", {})
      safety.recordAppendedMessage({ kind: "note", injectionId: "i-1", notes: ["note"] })
      other(safety)
      expect(safety.applyTo(new CursorTransportError("drop", { transient: true, replaySafe: true })))
        .toMatchObject({ replayBarrier: "stateful", replaySafe: false })
      expect(safety.applyTo(new CursorTransportError("drop", { transient: true, replaySafe: true })).replayBarrierRebuildable)
        .toBeUndefined()
    }
  })
})

describe("display tool lifecycle", () => {
  // Independent bytes from the shipped CLI descriptors: InteractionUpdate
  // tool_call_started #2 / tool_call_completed #3; both updates carry call_id #1.
  const lifecycleFrame = (field: 2 | 3, callId?: string) =>
    updateFrame(field, callId === undefined ? [] : lengthDelimited(1, new TextEncoder().encode(callId)))
  const analyze = (field: 2 | 3, callId?: string) => {
    const frame = lifecycleFrame(field, callId)
    const decoded = decodeMessage<{ interaction_update: Record<string, unknown> }>("AgentServerMessage", frame)
    return analyzeReplayFrame(frame, { interactionUpdate: decoded.interaction_update })
  }
  const failure = () => new CursorTransportError("Cursor Run transport interrupted", { transient: true, replaySafe: true })

  it("correlates started and completed frames by call id", () => {
    expect(analyze(2, "call-1")).toEqual({
      barrier: "display-tool-lifecycle", toolLifecycle: { kind: "started", callId: "call-1" },
    })
    expect(analyze(3, "call-1")).toEqual({
      barrier: "display-tool-lifecycle", toolLifecycle: { kind: "completed", callId: "call-1" },
    })
  })

  it("does not correlate a frame without a call id or with another member", () => {
    expect(analyze(2)).toEqual({ barrier: "display-tool-lifecycle" })
    const frame = lifecycleFrame(2, "call-1")
    const decoded = decodeMessage<{ interaction_update: Record<string, unknown> }>("AgentServerMessage", frame)
    const mixed = Uint8Array.from(lengthDelimited(1, Uint8Array.from([
      ...lengthDelimited(2, Uint8Array.from(lengthDelimited(1, new TextEncoder().encode("call-1")))),
      ...lengthDelimited(13),
    ])))
    expect(analyzeReplayFrame(mixed, { interactionUpdate: decoded.interaction_update }))
      .toEqual({ barrier: "display-tool-lifecycle" })
  })

  it("lets history represent a call its host exec claimed", () => {
    const state: ReplaySafetyState = {}
    const toolStep = new AttemptReplaySafety("run-1", state)
    toolStep.recordToolLifecycle(analyze(2, "call-1").toolLifecycle)
    expect(announcedCallsClaimed(state)).toBe(false)
    toolStep.markBarrier("non-control-exec")
    toolStep.recordExec(1, "call-1")
    expect(toolStep.applyTo(failure())).toMatchObject({ replaySafe: false, replayBarrier: "stateful" })
    expect(state.historyRebaseUnsafe).toBeUndefined()
    expect(announcedCallsClaimed(state)).toBe(true)

    // The completion Cursor sends after the delivered result marks nothing.
    const continuation = new AttemptReplaySafety("run-1", state)
    continuation.recordToolLifecycle(analyze(3, "call-1").toolLifecycle)
    const continued = continuation.applyTo(failure())
    expect(continued.replayBarrier).toBeUndefined()
    expect(continued.replaySafe).toBe(false)
    expect(state.historyRebaseUnsafe).toBeUndefined()
  })

  it("retains a preceding Run's display claim across resume", () => {
    const state: ReplaySafetyState = {}
    const previous = new AttemptReplaySafety("run-1", state)
    previous.recordToolLifecycle(analyze(2, "call-1").toolLifecycle)
    previous.markBarrier("non-control-exec")
    previous.recordExec(1, "call-1")
    previous.recordToolLifecycle(analyze(3, "call-1").toolLifecycle)

    const resumed = new AttemptReplaySafety("run-2", state)
    resumed.recordToolLifecycle(analyze(3, "call-1").toolLifecycle)
    expect(state.historyRebaseUnsafe).toBeUndefined()
    expect(announcedCallsClaimed(state)).toBe(true)
    expect(resumed.applyTo(failure()).replayBarrier).toBeUndefined()
  })

  it("keeps malformed nested lifecycle fields from claiming completed work", () => {
    const callId = lengthDelimited(1, new TextEncoder().encode("call-1"))
    for (const body of [
      [...callId, ...callId],
      [...callId, ...lengthDelimited(99)],
      [...callId, ...varint(3 << 3), 0],
    ]) {
      const frame = updateFrame(3, body)
      const decoded = decodeMessage<{ interaction_update: Record<string, unknown> }>("AgentServerMessage", frame)
      expect(analyzeReplayFrame(frame, { interactionUpdate: decoded.interaction_update }))
        .toEqual({ barrier: "display-tool-lifecycle" })
    }
  })

  it("keeps blocking calls no host exec claimed and unknown lifecycle frames", () => {
    const cursorRun: ReplaySafetyState = {}
    const run = new AttemptReplaySafety("run-1", cursorRun)
    run.recordToolLifecycle(analyze(2, "web-1").toolLifecycle)
    expect(announcedCallsClaimed(cursorRun)).toBe(false)
    run.recordToolLifecycle(analyze(3, "web-1").toolLifecycle)
    expect(cursorRun.historyRebaseUnsafe).toBe(true)

    for (const record of [
      (safety: AttemptReplaySafety) => safety.recordToolLifecycle(analyze(3, "never-started").toolLifecycle),
      (safety: AttemptReplaySafety) => safety.recordToolLifecycle(analyze(2).toolLifecycle),
      (safety: AttemptReplaySafety) => {
        safety.recordExec(1, "call-1")
        safety.recordToolLifecycle(analyze(2, "call-1").toolLifecycle)
      },
    ]) {
      const state: ReplaySafetyState = {}
      const safety = new AttemptReplaySafety("run-1", state)
      record(safety)
      expect(state.historyRebaseUnsafe).toBe(true)
      expect(safety.applyTo(failure()).replayBarrier).toBe("stateful")
    }
  })
})

describe("history coverage of provider answers", () => {
  // `sessionId:execId` of each host result the rebuilt prompt holds.
  const run = (record: (safety: AttemptReplaySafety) => void, sessionId = "run-1", state: ReplaySafetyState = {}) => {
    record(new AttemptReplaySafety(sessionId, state))
    return state
  }

  it("needs a result for every exec the host ran", () => {
    const state = run((safety) => { safety.recordExec(1, "a"); safety.recordExec(2, "b") })
    expect(historyCoverage(state, new Set(["run-1:1", "run-1:2"]))).toEqual({ hostExecs: 2, answers: {}, complete: true })
    expect(historyCoverage(state, new Set(["run-1:1"])).complete).toBe(false)
    expect(historyCoverage(undefined, new Set())).toEqual({ hostExecs: 0, answers: {}, complete: true })
  })

  it("needs no result for terminal-record and missing-target reads", () => {
    const state = run((safety) => {
      safety.recordExec(1, "shell")
      safety.recordExec(50, "poll")
      safety.recordProviderAnswer(50, "terminal-read")
      safety.recordExec(60)
      safety.recordProviderAnswer(60, "missing-read")
    })
    expect(historyCoverage(state, new Set(["run-1:1"]))).toEqual({
      hostExecs: 1, answers: { "terminal-read": 1, "missing-read": 1 }, complete: true,
    })
  })

  it("needs no result for a refused request to background a call already sent", () => {
    const state = run((safety) => {
      safety.recordExec(1, "shell")
      safety.recordExec(70)
      safety.recordProviderAnswer(70, "force-background")
    })
    expect(historyCoverage(state, new Set(["run-1:1"]))).toEqual({
      hostExecs: 1, answers: { "force-background": 1 }, complete: true,
    })
    // An exec the provider refused any other way still needs a result.
    const refused = run((safety) => { safety.recordExec(1, "shell"); safety.recordExec(70) })
    expect(historyCoverage(refused, new Set(["run-1:1"])).complete).toBe(false)
  })

  it("needs no result for a spill write, but one for a read of the spilled file", () => {
    const state = run((safety) => {
      safety.recordExec(1, "shell")
      safety.recordExec(80, "shell")
      safety.recordProviderAnswer(80, "spill-write")
    })
    expect(historyCoverage(state, new Set(["run-1:1"]))).toEqual({
      hostExecs: 1, answers: { "spill-write": 1 }, complete: true,
    })
    run((safety) => safety.recordExec(81, "read"), "run-1", state)
    expect(historyCoverage(state, new Set(["run-1:1"])).complete).toBe(false)
  })

  it("never lets a spill write claim the call whose output it stores", () => {
    const spill = (safety: AttemptReplaySafety) => {
      safety.recordExec(80, "call")
      safety.recordProviderAnswer(80, "spill-write")
    }
    // Cursor ran the call itself: its completion shows the model a result history lacks.
    const cursorRun = run((safety) => {
      safety.recordToolLifecycle({ kind: "started", callId: "call" })
      spill(safety)
    })
    expect(announcedCallsClaimed(cursorRun)).toBe(false)
    expect(cursorRun.historyRebaseUnsafe).toBeUndefined()
    run((safety) => safety.recordToolLifecycle({ kind: "completed", callId: "call" }), "run-1", cursorRun)
    expect(cursorRun.historyRebaseUnsafe).toBe(true)

    // The host ran it: its exec claims the call, and the completion adds nothing.
    const hostRun = run((safety) => {
      safety.recordToolLifecycle({ kind: "started", callId: "call" })
      spill(safety)
      safety.recordExec(1, "call")
      safety.recordToolLifecycle({ kind: "completed", callId: "call" })
    })
    expect(announcedCallsClaimed(hostRun)).toBe(true)
    expect(hostRun.historyRebaseUnsafe).toBeUndefined()
  })

  it("lets a spill write of the cut attempt be rebuilt, and no other exec or answer", () => {
    const verdict = (record: (safety: AttemptReplaySafety) => void) => {
      const safety = new AttemptReplaySafety("run-1", {})
      record(safety)
      return safety.applyTo(new CursorTransportError("drop", { transient: true, replaySafe: true }))
    }
    const exec = (safety: AttemptReplaySafety, id: number | undefined, answer?: ProviderAnswer) => {
      safety.markBarrier("non-control-exec", id)
      safety.recordExec(id)
      if (answer) safety.recordProviderAnswer(id!, answer)
    }
    const spilled = verdict((safety) => exec(safety, 80, "spill-write"))
    expect(spilled).toMatchObject({ replaySafe: false, replayBarrier: "stateful", replayBarrierRebuildable: true })
    for (const record of [
      (safety: AttemptReplaySafety) => { exec(safety, 80, "spill-write"); exec(safety, 81) },
      (safety: AttemptReplaySafety) => { exec(safety, 80, "spill-write"); exec(safety, 50, "terminal-read") },
      (safety: AttemptReplaySafety) => { exec(safety, 80, "spill-write"); exec(safety, undefined) },
      (safety: AttemptReplaySafety) => { exec(safety, 80, "spill-write"); safety.markBarrier("visible-text") },
    ]) expect(verdict(record).replayBarrierRebuildable).toBeUndefined()
  })

  for (const answer of ["edit-handshake", "task-attachment"] as const) {
    it(`needs the host result of the call a ${answer} read belongs to`, () => {
      const state = run((safety) => {
        safety.recordExec(61, "call")
        safety.recordProviderAnswer(61, answer)
        safety.recordExec(2, "call")
      })
      expect(historyCoverage(state, new Set(["run-1:2"]))).toEqual({ hostExecs: 1, answers: { [answer]: 1 }, complete: true })
      // The call's own exec has no result in history.
      expect(historyCoverage(state, new Set(["run-1:9"])).complete).toBe(false)

      // No host exec of that call: its write or Task never reached the host.
      const unowned = run((safety) => {
        safety.recordExec(1, "other")
        safety.recordExec(61, "call")
        safety.recordProviderAnswer(61, answer)
      })
      expect(historyCoverage(unowned, new Set(["run-1:1"])).complete).toBe(false)

      // Without a call id nothing can own it, and another answer of the same call is no owner.
      const uncorrelated = run((safety) => {
        safety.recordExec(1, "other")
        safety.recordExec(61)
        safety.recordProviderAnswer(61, answer)
      })
      expect(historyCoverage(uncorrelated, new Set(["run-1:1"])).complete).toBe(false)
      const answeredOwner = run((safety) => {
        safety.recordExec(1, "other")
        safety.recordExec(61, "call")
        safety.recordProviderAnswer(61, answer)
        safety.recordExec(62, "call")
        safety.recordProviderAnswer(62, "missing-read")
      })
      expect(historyCoverage(answeredOwner, new Set(["run-1:1"])).complete).toBe(false)
    })
  }

  it("matches an owner on a resumed Run by call id", () => {
    const state = run((safety) => {
      safety.recordExec(61, "call")
      safety.recordProviderAnswer(61, "edit-handshake")
    })
    run((safety) => safety.recordExec(1, "call"), "run-2", state)
    expect(historyCoverage(state, new Set(["run-2:1"])).complete).toBe(true)
  })

  it("marks only the current Run's exec", () => {
    const state = run((safety) => safety.recordExec(1, "call"))
    run((safety) => safety.recordProviderAnswer(1, "missing-read"), "run-2", state)
    expect(state.execs).toEqual([{ sessionId: "run-1", id: 1, callId: "call" }])
  })
})

describe("frame layout", () => {
  it("accepts known exec metadata without hiding unknown or malformed variants", () => {
    for (const variant of [10, 36]) {
      for (const [valid, extra] of [
        [true, [...varint(55 << 3), 1]],
        [false, lengthDelimited(55)],
        [false, [...varint(55 << 3), 1, ...varint(55 << 3), 0]],
        [false, [...varint(55 << 3), 1, ...lengthDelimited(90)]],
      ] as const) {
        const frame = Uint8Array.from(lengthDelimited(2, Uint8Array.from([
          ...id, ...lengthDelimited(variant), ...extra,
        ])))
        const result = analyzeReplayFrame(frame, { exec: { id: 7 } })
        expect(result.barrier).toBe(valid ? undefined : "non-control-exec")
      }
    }
  })
  it("names field numbers and wire types without payload bytes", () => {
    const frame = updateFrame(16, [...varint(1 << 3), 5])
    expect(describeFrameLayout(frame)).toBe("1:2{16:2{1:0}}")
    expect(describeFrameLayout(kvFrame(id, getBlob))).toBe("4:2{1:0,2:2{1:2}}")
  })
})

function fixed64(field: number): number[] {
  return [...varint((field << 3) | 1), 1, 0, 0, 0, 0, 0, 0, 0]
}

describe("Cursor CLI 2026.09.28 frame shapes", () => {
  const text = lengthDelimited(1, new TextEncoder().encode("hm"))
  const startedAt = [...varint(25 << 3), ...varint(1_791_275_000)]
  const update = (field: number, body: number[], extra: number[] = startedAt): number[] =>
    lengthDelimited(1, Uint8Array.from([...lengthDelimited(field, Uint8Array.from(body)), ...extra]))
  const ttft = lengthDelimited(8, Uint8Array.from([...fixed64(1), ...fixed64(2), ...fixed64(3), ...fixed64(4)]))
  const messageId = lengthDelimited(3, new TextEncoder().encode("7f1c1d0e-5a52-4c39-9d0b-0c6f1f3f2a11"))
  const callId = lengthDelimited(1, new TextEncoder().encode("call-1"))
  const nested = lengthDelimited(2, Uint8Array.from(lengthDelimited(1, new TextEncoder().encode("x"))))

  // Layouts logged live by `replay frame unknown: layout=…`.
  const cases: Array<[string, number[], Record<string, unknown>]> = [
    ["1:2{4:2{1:2,2:0},25:0},8:2{1:1,2:1,3:1,4:1}", [...update(4, [...text, ...varint(2 << 3), 1]), ...ttft], { thinking_delta: { text: "hm" } }],
    ["1:2{4:2{1:2,2:0},25:0}", update(4, [...text, ...varint(2 << 3), 1]), { thinking_delta: { text: "hm" } }],
    ["1:2{5:2{1:0},25:0}", update(5, [...varint(1 << 3), 42]), {}],
    ["1:2{1:2{1:2},25:0}", update(1, text), { text_delta: { text: "hm" } }],
    // Message id #3 on text deltas, with and without the timing metrics (#330).
    ["1:2{1:2{1:2,3:2},25:0}", update(1, [...text, ...messageId]), { text_delta: { text: "hm" } }],
    ["1:2{1:2{1:2,3:2},25:0},8:2{1:1,2:1,3:1,4:1,8:1}", [...update(1, [...text, ...messageId]), ...lengthDelimited(8, Uint8Array.from(
      [1, 2, 3, 4, 8].flatMap(fixed64)))], { text_delta: { text: "hm" } }],
    ["1:2{27:2{1:0}}", update(27, [...varint(1 << 3), 2], []), {}],
    ["1:2{7:2{1:2,2:2,4:2},25:0}", update(7, [...callId, ...nested, ...lengthDelimited(4, new TextEncoder().encode("m"))]), { partial_tool_call: {} }],
    ["1:2{15:2{1:2,2:2,3:2},25:0}", update(15, [...callId, ...nested, ...lengthDelimited(3, new TextEncoder().encode("m"))]), {}],
    // context_injection_state{injection_id, state} after an inject_context_action.
    ["1:2{23:2{1:2,2:2}}", update(23, [...callId, ...lengthDelimited(2, Uint8Array.from(lengthDelimited(3)))], []), {}],
  ]

  for (const [layout, bytes, interactionUpdate] of cases) {
    it(`accepts ${layout}`, () => {
      const frame = Uint8Array.from(bytes)
      expect(describeFrameLayout(frame)).toBe(layout)
      expect(analyzeReplayFrame(frame, { interactionUpdate }).barrier).toBeUndefined()
    })
  }

  // The 2.0.25 and 2.0.31 agent hosts also send timing and model usage.
  it("accepts a single microsecond timestamp alongside a recognized update", () => {
    const micros = [...varint(1001 << 3), 1]
    const analyze = (extra: number[]) => analyzeReplayFrame(Uint8Array.from(update(1, text, extra)),
      { interactionUpdate: { text_delta: { text: "hm" } } }).barrier
    expect(analyze([...startedAt, ...micros])).toBeUndefined()
    expect(analyze([...micros, ...micros])).toBe("unknown-or-malformed-frame")
    expect(analyze(lengthDelimited(1001))).toBe("unknown-or-malformed-frame")
  })

  it("recognizes model usage without accepting mixed, duplicated or malformed fields", () => {
    const usage = [...callId, 16, 1, 24, 2, 32, 3, 40, 4, 48, 5]
    const valid = updateFrame(31, usage)
    const decoded = decodeMessage<{ interaction_update: Record<string, unknown> }>("AgentServerMessage", valid)
    expect(analyzeReplayFrame(valid, { interactionUpdate: decoded.interaction_update }).barrier).toBeUndefined()
    expect(analyzeReplayFrame(valid, { interactionUpdate: { user_message_appended: {} } }).barrier).toBe("unknown-or-malformed-frame")
    for (const body of [[], [10, 0], [10, 1, 255], [...usage, 16, 2], [...usage, ...callId], [...usage, 56, 1],
      [...callId, 18, 0], [...callId, 16, ...Array(9).fill(255), 1]]) {
      expect(analyzeReplayFrame(updateFrame(31, body), { interactionUpdate: {} }).barrier).toBe("unknown-or-malformed-frame")
    }
  })

  it("checks timing fields instead of discarding arbitrary bytes beside an update", () => {
    const timing = (fields: number[]) => lengthDelimited(8, Uint8Array.from(fields))
    const legs = (fields: number[]) => lengthDelimited(9, Uint8Array.from(fields))
    const analyze = (fields: number[]) => analyzeReplayFrame(Uint8Array.from([...update(13, []), ...timing(fields)]),
      { interactionUpdate: { heartbeat: {} } }).barrier
    expect(analyze([...fixed64(1), 56, 1, ...legs([...fixed64(2), 80, 3])])).toBeUndefined()
    for (const extra of [[8, 1], [56, 2], [56, 1, 56, 1], [80, 0], legs([96, 0]), legs([88, 128, 128, 128, 128, 16]),
      [9, 0, 0, 0, 0, 0, 0, 0xf0, 0x7f]]) expect(analyze(extra)).toBe("unknown-or-malformed-frame")
  })

  it("accepts a message id only on a text delta, once and length-delimited", () => {
    const flag = [...varint(2 << 3), 0]
    const barrier = (field: number, body: number[]) => analyzeReplayFrame(Uint8Array.from(update(field, body)), {
      interactionUpdate: { [field === 1 ? "text_delta" : "thinking_delta"]: { text: "hm" } },
    }).barrier
    expect(barrier(1, [...text, ...flag, ...messageId])).toBeUndefined()
    expect(barrier(1, [...messageId, ...text])).toBeUndefined()
    for (const [name, field, body] of [
      ["repeated id", 1, [...text, ...messageId, ...messageId]],
      ["varint id", 1, [...text, ...varint(3 << 3), 1]],
      ["truncated id", 1, [...text, ...messageId.slice(0, -1)]],
      ["repeated text", 1, [...text, ...messageId, ...text]],
      ["repeated notice", 1, [...text, ...flag, ...messageId, ...flag]],
      ["mistyped notice", 1, [...text, ...lengthDelimited(2), ...messageId]],
      ["another field beside the id", 1, [...text, ...messageId, ...lengthDelimited(4, Uint8Array.of(1))]],
      ["id without text", 1, messageId],
      ["thinking delta", 4, [...text, ...messageId]],
    ] as const) {
      expect(barrier(field, [...body]), name).toBe("unknown-or-malformed-frame")
    }
  })

  it("decodes an injection state update as status without a barrier", () => {
    const frame = encodeMessage("AgentServerMessage", {
      interaction_update: {
        context_injection_state: { injection_id: "inj-1", state: { rejected: { reason: "run ended" } } },
      },
    })
    const decoded = decodeMessage<any>("AgentServerMessage", frame).interaction_update
    expect(decoded.context_injection_state.injection_id).toBe("inj-1")
    expect(decoded.context_injection_state.state.rejected.reason).toBe("run ended")
    expect(analyzeReplayFrame(frame, { interactionUpdate: decoded })).toEqual({ barrier: undefined })
  })

  it("keeps the barrier for an undeclared member or a repeated timing field", () => {
    // `grok_bot_nudge` #26 is not one this client accepts.
    expect(analyzeReplayFrame(Uint8Array.from(update(26, text)), { interactionUpdate: {} }).barrier).toBe("unknown-or-malformed-frame")
    expect(analyzeReplayFrame(Uint8Array.from([...update(1, text), ...ttft, ...ttft]), { interactionUpdate: { text_delta: { text: "hm" } } }).barrier)
      .toBe("unknown-or-malformed-frame")
  })
})

describe("exec server control aborts", () => {
  // Independent wire bytes from live captures (#286): AgentServerMessage #5 ->
  // ExecServerControlMessage.abort #1 -> ExecServerAbort.id #1 (uint32, omitted for 0).
  const abortZeroOmitted = Uint8Array.of(0x2a, 0x02, 0x0a, 0x00)
  const abortZeroExplicit = Uint8Array.of(0x2a, 0x04, 0x0a, 0x02, 0x08, 0x00)
  const abortThree = Uint8Array.of(0x2a, 0x04, 0x0a, 0x02, 0x08, 0x03)
  const abortMaxUint32 = Uint8Array.of(0x2a, 0x08, 0x0a, 0x06, 0x08, 0xff, 0xff, 0xff, 0xff, 0x0f)

  it("treats exact exec abort frames as control frames with no replay barrier", () => {
    expect(describeFrameLayout(abortZeroOmitted)).toBe("5:2{1:2}")
    expect(describeFrameLayout(abortZeroExplicit)).toBe("5:2{1:2{1:0}}")
    expect(describeFrameLayout(abortThree)).toBe("5:2{1:2{1:0}}")

    for (const [frame, expectedId] of [
      [abortZeroOmitted, 0],
      [abortZeroExplicit, 0],
      [abortThree, 3],
      [abortMaxUint32, 0xffff_ffff],
    ] as const) {
      const decoded = decodeMessage<{ exec_server_control_message: Record<string, unknown> }>("AgentServerMessage", frame)
      expect(decoded.exec_server_control_message).toEqual({ abort: { id: expectedId } })
      expect(analyzeReplayFrame(frame, { execControl: decoded.exec_server_control_message })).toEqual({ barrier: undefined })
    }
    expect(analyzeReplayFrame(abortZeroOmitted, { execControl: { abort: {} } })).toEqual({ barrier: undefined })
  })

  it.each([
    ["empty control message", Uint8Array.of(0x2a, 0x00), {}],
    ["unknown control member", Uint8Array.of(0x2a, 0x02, 0x12, 0x00), {}],
    ["extra field beside abort", Uint8Array.of(0x2a, 0x04, 0x0a, 0x00, 0x10, 0x01), { abort: { id: 0 } }],
    ["repeated abort", Uint8Array.of(0x2a, 0x04, 0x0a, 0x00, 0x0a, 0x00), { abort: { id: 0 } }],
    ["non-length-delimited abort", Uint8Array.of(0x2a, 0x02, 0x08, 0x01), {}],
    ["extra field inside abort", Uint8Array.of(0x2a, 0x06, 0x0a, 0x04, 0x08, 0x02, 0x10, 0x00), { abort: { id: 2 } }],
    ["repeated id inside abort", Uint8Array.of(0x2a, 0x06, 0x0a, 0x04, 0x08, 0x01, 0x08, 0x02), { abort: { id: 2 } }],
    ["non-varint id inside abort", Uint8Array.of(0x2a, 0x04, 0x0a, 0x02, 0x0a, 0x00), { abort: { id: 0 } }],
    ["id overflowing uint32", Uint8Array.of(0x2a, 0x08, 0x0a, 0x06, 0x08, 0x80, 0x80, 0x80, 0x80, 0x10), { abort: { id: 0 } }],
    ["second top-level oneof member", Uint8Array.from([...abortZeroOmitted, ...updateFrame(13, [])]), { abort: { id: 0 } }],
    ["unknown top-level field beside abort", Uint8Array.from([...abortZeroOmitted, 0xa2, 0x06, 0x00]), { abort: { id: 0 } }],
    ["decoded control missing abort", abortZeroOmitted, {}],
    ["decoded abort id mismatch", abortThree, { abort: { id: 1 } }],
  ] as const)("keeps %s as unknown-or-malformed-frame", (_name, frame, execControl) => {
    expect(analyzeReplayFrame(frame, { execControl }).barrier).toBe("unknown-or-malformed-frame")
  })

  it("keeps a field-5 frame without decoded execControl as unknown-or-malformed-frame", () => {
    expect(analyzeReplayFrame(abortZeroOmitted, {}).barrier).toBe("unknown-or-malformed-frame")
  })
})
