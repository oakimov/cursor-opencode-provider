import { afterEach, describe, expect, it } from "bun:test"
import {
  lacksLostRunResults,
  noteConversationRebuilt,
  rememberLostRunCalls,
  resetLostRunCallsForTests,
} from "../src/lost-run-calls.js"
import { SessionManager, type PendingExec, type SessionCloseReason } from "../src/session.js"
import { sessionFixture } from "./session-fixture.js"

afterEach(resetLostRunCallsForTests)

const lacks = (session: string, conversation: string | undefined, results: string[], checkpoint = true) =>
  lacksLostRunResults(session, conversation, new Set(results), checkpoint)

describe("lost Run calls", () => {
  it("names a finished result of the same session, conversation and call only", () => {
    rememberLostRunCalls("ses", "conv", ["run:1", "run:2"])
    expect(lacks("ses", "conv", [])).toBe(false)
    expect(lacks("ses", "conv", ["run:3", "other:1"])).toBe(false)
    expect(lacks("elsewhere", "conv", ["run:1"])).toBe(false)
    expect(lacks("ses", "conv", ["run:2"])).toBe(true)
  })

  it("adds later losses of a conversation, and drops the record once the session has another one", () => {
    rememberLostRunCalls("ses", "conv", ["run:1"])
    rememberLostRunCalls("ses", "conv", ["run-2:1"])
    expect(lacks("ses", "conv", ["run:1"])).toBe(true)
    expect(lacks("ses", "conv", ["run-2:1"])).toBe(true)
    expect(lacks("ses", "next", ["run:1"])).toBe(false)
    expect(lacks("ses", "conv", ["run:1"])).toBe(false)

    rememberLostRunCalls("ses", "conv", ["run:1"])
    rememberLostRunCalls("ses", "next", ["run-3:1"])
    expect(lacks("ses", "next", ["run:1"])).toBe(false)
    expect(lacks("ses", "next", ["run-3:1"])).toBe(true)
  })

  it("asks for another rebuild until the rebuilt conversation has a checkpoint", () => {
    rememberLostRunCalls("ses", "conv", ["run:1"])
    noteConversationRebuilt("ses", "rebuilt")
    expect(lacks("ses", "rebuilt", ["run:1"], false)).toBe(true)
    expect(lacks("ses", "rebuilt", ["run:1"], true)).toBe(false)
    // The rebuilt Run is lost in turn, before its first checkpoint.
    rememberLostRunCalls("ses", "rebuilt", ["run-2:1"])
    expect(lacks("ses", "rebuilt", [], false)).toBe(true)
    expect(lacks("ses", "rebuilt", ["run-2:1"], true)).toBe(true)
  })

  it("keeps the record when a later Run is lost without a running call", () => {
    rememberLostRunCalls("ses", "conv", ["run:1"])
    rememberLostRunCalls("ses", "next", [])
    expect(lacks("ses", "conv", ["run:1"])).toBe(true)
  })

  it("bounds sessions and calls, dropping the oldest", () => {
    for (let i = 0; i <= 256; i++) rememberLostRunCalls(`ses-${i}`, "conv", ["run:1"])
    expect(lacks("ses-0", "conv", ["run:1"])).toBe(false)
    expect(lacks("ses-1", "conv", ["run:1"])).toBe(true)
    rememberLostRunCalls("ses-256", "conv", Array.from({ length: 256 }, (_, i) => `run-2:${i}`))
    expect(lacks("ses-256", "conv", ["run:1"])).toBe(false)
    expect(lacks("ses-256", "conv", ["run-2:0"])).toBe(true)
  })
})

describe("calls a closing Run leaves behind", () => {
  const close = (reason: SessionCloseReason, opts: { flags?: Partial<PendingExec>; session?: string; readOnly?: boolean } = {}) => {
    const manager = new SessionManager()
    const run = sessionFixture({
      sessionId: "run", conversationId: "conv",
      ...("session" in opts ? { openCodeSessionId: opts.session } : { openCodeSessionId: "ses" }),
      ...(opts.readOnly ? { readOnlyConversation: true } : {}),
      stream: { write() {}, end() {}, frames: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }) as never,
        destroy() {}, isClosed: () => false, onTerminal: () => () => {} },
      frames: { next: async () => ({ done: true, value: undefined }) } as never,
      pending: new Map(), displayToolCalls: new Map(), nextBridgedExecId: 900_000, blobs: new Map(), toolDescriptors: [],
      requestContext: {}, usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
      allowTools: true, pumpActive: false, heartbeat: null,
    })
    manager.registerPending(7, run, "shell_result", "bash")
    Object.assign(run.pending.get(7)!, opts.flags)
    manager.close(run, reason)
    const remembered = lacks("ses", "conv", ["run:7"])
    resetLostRunCallsForTests()
    return remembered
  }

  // Every reason, so a new one has to be decided here too.
  const reasons: Record<SessionCloseReason, boolean> = {
    "hard-cap-expired": true,
    "remote-clean-close": true,
    "remote-error": true,
    "result-write-failed": true,
    "ambiguous-partial-write": true,
    "heartbeat-write-failed": true,
    "reply-write-failed": true,
    "host-interrupted": false,
    "process-disposed": false,
    "superseded-by-new-run": false,
    "open-session-cap-exceeded": false,
    "ordinary-cleanup": false,
    "turn-ended": false,
    "initial-write-failed": false,
  }
  for (const [reason, lost] of Object.entries(reasons) as Array<[SessionCloseReason, boolean]>) {
    it(`${lost ? "remembers" : "does not remember"} them after ${reason}`, () => expect(close(reason)).toBe(lost))
  }

  it("leaves out calls Cursor no longer waits for, read-only Runs and Runs outside a session", () => {
    expect(close("remote-error", { flags: { bridged: true } })).toBe(false)
    expect(close("remote-error", { flags: { answered: true } })).toBe(false)
    expect(close("remote-error", { flags: { aborted: true } })).toBe(false)
    expect(close("remote-error", { readOnly: true })).toBe(false)
    expect(close("remote-error", { session: undefined })).toBe(false)
  })
})
