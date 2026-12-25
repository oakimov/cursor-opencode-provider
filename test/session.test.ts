import { describe, it, expect, setSystemTime } from "bun:test"
import { SessionManager, type CursorSession } from "../src/session.js"
import { SessionActivityTracker } from "../src/activity.js"
import { CursorProtocolError } from "../src/errors.js"
import type { BidiStream, BidiTerminalEvent } from "../src/transport/connect.js"
import { sessionFixture } from "./session-fixture.js"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createManagedTerminal } from "../src/terminal-runner.js"
import { writeStreamMessage } from "../src/stream-write.js"
import { posixOnly } from "./platform.js"

let _seq = 0
it.skipIf(posixOnly)("releases an unstarted shell reservation when cancellation closes its Run without a tool result", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-session-terminal-"))
  try {
    const terminal = createManagedTerminal({ command: "touch denied", workingDirectory: root, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true }, root)
    const mgr = new SessionManager()
    const session = fakeSession()
    mgr.registerPending(1, session, "background_shell_spawn_result", "shell", false, { managed_job_directory: terminal.directory })
    mgr.close(session, "process-disposed")
    expect(fs.existsSync(terminal.directory)).toBe(false)
    expect(fs.existsSync(terminal.file)).toBe(false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
it.skipIf(posixOnly)("releases an unstarted shell reservation when a host Stop abandons its pending exec", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-session-terminal-"))
  try {
    const terminal = createManagedTerminal({ command: "touch stopped", workingDirectory: root, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true }, root)
    const mgr = new SessionManager()
    const session = fakeSession()
    mgr.registerPending(1, session, "background_shell_spawn_result", "shell", false, { managed_job_directory: terminal.directory })
    expect(mgr.abandonPending(session)).toBe(1)
    expect(fs.existsSync(terminal.directory)).toBe(false)
    expect(fs.existsSync(terminal.file)).toBe(false)
    mgr.close(session, "host-interrupted")
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
function fakeSession(): CursorSession {
  return sessionFixture({
    sessionId: `sess_test_${++_seq}`,
    conversationId: `conv_test_${_seq}`,
    stream: { write() {}, end() {}, frames: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }) as any, destroy() {}, isClosed: () => false, onTerminal: () => () => {} },
    frames: { next: async () => ({ done: true, value: undefined }) } as any,
    pending: new Map(),
    displayToolCalls: new Map(),
    nextBridgedExecId: 900_000,
    blobs: new Map(),
    toolDescriptors: [],
    requestContext: {},
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    allowTools: false,
    pumpActive: false,
    heartbeat: null,
  })
}

describe("SessionManager", () => {
  it("correlates a pending exec id back to its session with its result field", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    mgr.registerPending(7, s, "read_result")
    expect(mgr.findByExecIds(s.sessionId, [7])).toBe(s)
    expect(mgr.pendingFor(s.sessionId, 7)?.resultField).toBe("read_result")
    expect(mgr.findByExecIds(s.sessionId, [99])).toBeUndefined()
  })

  it("remembers a bounded number of helper Runs, dropping the least recently used and no parent Run", () => {
    const mgr = new SessionManager({ tombstoneLimit: 2 })
    const [first, second, third, parent] = [fakeSession(), fakeSession(), fakeSession(), fakeSession()]
    const deliver = (run: CursorSession, execId: number) => {
      mgr.registerPending(execId, run, "shell_result")
      mgr.resolve(run.sessionId, execId)
    }
    for (const helper of [first, second, third]) helper.sideRun = true
    deliver(first, 1)
    deliver(second, 1)
    // A later result of the first helper makes the second the oldest.
    deliver(first, 2)
    deliver(parent, 1)
    deliver(parent, 2)
    expect([first, second, parent].map(run => mgr.wasSideRun(run))).toEqual([true, true, false])
    deliver(third, 1)
    expect([first, second, third].map(run => mgr.wasSideRun(run))).toEqual([true, false, true])
    mgr.dispose()
  })

  it("keeps a bounded number of tool call routes, dropping the oldest binding", () => {
    const mgr = new SessionManager({ tombstoneLimit: 2 })
    mgr.bindToolCall("first", "run", 1)
    mgr.bindToolCall("second", "run", 2)
    mgr.bindToolCall("first", "run", 3)
    mgr.bindToolCall("third", "run", 4)
    expect(mgr.toolCallExec("second")).toBeUndefined()
    expect(mgr.toolCallExec("first")).toEqual({ sessionId: "run", execId: 3 })
    expect(mgr.toolCallExec("third")).toEqual({ sessionId: "run", execId: 4 })
    mgr.dispose()
  })

  it("stores optional toolName on pending for continuation unwrap gating", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    mgr.registerPending(3, s, "mcp_result", "read")
    expect(mgr.pendingFor(s.sessionId, 3)).toMatchObject({
      resultField: "mcp_result",
      toolName: "read",
      bridged: false,
      state: "pending",
    })
  })

  it("marks bridged pending entries so continuation skips Cursor exec writes", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    mgr.registerPending(900_001, s, "bridged", "todowrite", true)
    expect(mgr.pendingFor(s.sessionId, 900_001)).toMatchObject({
      resultField: "bridged",
      toolName: "todowrite",
      bridged: true,
      state: "pending",
    })
    expect(mgr.findByExecIds(s.sessionId, [900_001])).toBe(s)
  })

  it("resolves an exec id so it is no longer found", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    mgr.registerPending(7, s, "mcp_result")
    mgr.resolve(s.sessionId, 7)
    expect(mgr.findByExecIds(s.sessionId, [7])).toBeUndefined()
    expect(s.pending.has(7)).toBe(false)
  })

  it("supports multiple pending execs on one session", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    mgr.registerPending(1, s, "grep_result")
    mgr.registerPending(2, s, "mcp_result")
    expect(mgr.findByExecIds(s.sessionId, [2])).toBe(s)
    expect(mgr.pendingFor(s.sessionId, 2)?.resultField).toBe("mcp_result")
    mgr.resolve(s.sessionId, 1)
    expect(mgr.findByExecIds(s.sessionId, [2])).toBe(s)
  })

  it("claims and delivers each continuation result at most once", async () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    const writes: Uint8Array[] = []
    s.stream.write = (frame) => { writes.push(frame) }
    mgr.registerPending(7, s, "read_result")

    const claim = mgr.claim(s.sessionId, 7)
    expect("kind" in claim).toBe(false)
    expect(mgr.claim(s.sessionId, 7)).toMatchObject({ kind: "duplicate", reason: "in-flight" })
    if ("kind" in claim) throw new Error("expected continuation claim")
    expect(await mgr.deliverClaim(claim, [Uint8Array.of(1)])).toEqual({
      kind: "delivered",
      framesWritten: 1,
    })
    expect(writes).toHaveLength(1)
    expect(mgr.classify(s.sessionId, 7)).toMatchObject({ kind: "duplicate", reason: "delivered" })
  })

  it("marks a partially written result terminal instead of replaying it", async () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    let writes = 0
    s.stream.write = () => {
      writes++
      if (writes === 2) throw new Error("closed")
    }
    mgr.registerPending(8, s, "mcp_result")
    const claim = mgr.claim(s.sessionId, 8)
    if ("kind" in claim) throw new Error("expected continuation claim")

    expect(await mgr.deliverClaim(claim, [Uint8Array.of(1), Uint8Array.of(2)])).toEqual({
      kind: "terminal",
      reason: "ambiguous-partial-write",
      framesWritten: 1,
    })
    expect(mgr.classify(s.sessionId, 8)).toMatchObject({
      kind: "terminal",
      reason: "ambiguous-partial-write",
    })
  })

  it("waits for drain before calling a backpressured continuation delivered", async () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    const pendingDrains: Array<() => void> = []
    s.stream.write = () => false
    s.stream.waitForDrain = () => new Promise<void>((resolve) => { pendingDrains.push(resolve) })
    mgr.registerPending(9, s, "mcp_result")
    const claim = mgr.claim(s.sessionId, 9)
    if ("kind" in claim) throw new Error("expected continuation claim")

    let settled = false
    const delivery = mgr.deliverClaim(claim, [Uint8Array.of(1), Uint8Array.of(2)]).then((outcome) => {
      settled = true
      return outcome
    })
    const until = async (ready: () => boolean) => {
      for (let i = 0; i < 20 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 0))
      expect(ready()).toBe(true)
    }
    await until(() => pendingDrains.length === 1)
    expect(settled).toBe(false)
    expect(s.pending.get(9)?.state).toBe("claimed")
    pendingDrains[0]!()
    await until(() => pendingDrains.length === 2)
    expect(settled).toBe(false)
    pendingDrains[1]!()
    await expect(delivery).resolves.toEqual({ kind: "delivered", framesWritten: 2 })
    expect(mgr.classify(s.sessionId, 9)).toMatchObject({ kind: "duplicate", reason: "delivered" })
  })

  it("captures result boundaries at each queued write, never at enqueue or duplicate delivery", async () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    const events: string[] = []
    let drain!: () => void
    s.stream.write = bytes => { events.push(`write:${bytes[0]}`); return bytes[0] !== 0 }
    s.stream.waitForDrain = () => new Promise<void>(resolve => { drain = resolve })
    mgr.registerPending(12, s, "mcp_result")
    const claim = mgr.claim(s.sessionId, 12)
    if ("kind" in claim) throw new Error("expected continuation claim")
    const previous = writeStreamMessage(s.stream, Uint8Array.of(0), "preceding reply")
    const delivery = mgr.deliverClaim(claim, [Uint8Array.of(1), Uint8Array.of(2)], () => { events.push("boundary") })
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(events).toEqual(["write:0"])
      expect(await mgr.deliverClaim(claim, [Uint8Array.of(3)], () => { events.push("duplicate-boundary") }))
        .toMatchObject({ kind: "duplicate" })
      drain()
      await previous
      expect(await delivery).toEqual({ kind: "delivered", framesWritten: 2 })
      expect(events).toEqual(["write:0", "boundary", "write:1", "boundary", "write:2"])
    } finally {
      drain?.()
      await Promise.allSettled([previous, delivery])
      mgr.dispose()
    }
  })

  it("does not replay a continuation frame whose drain fails after the write is buffered", async () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    s.stream.write = () => false
    s.stream.waitForDrain = () => Promise.reject(new Error("stalled"))
    mgr.registerPending(10, s, "mcp_result")
    const claim = mgr.claim(s.sessionId, 10)
    if ("kind" in claim) throw new Error("expected continuation claim")

    expect(await mgr.deliverClaim(claim, [Uint8Array.of(1), Uint8Array.of(2)])).toEqual({
      kind: "terminal",
      reason: "ambiguous-partial-write",
      framesWritten: 1,
    })
    expect(mgr.classify(s.sessionId, 10)).toMatchObject({
      kind: "terminal",
      reason: "ambiguous-partial-write",
    })
    expect(mgr.claim(s.sessionId, 10)).toMatchObject({
      kind: "terminal",
      reason: "ambiguous-partial-write",
    })
  })

  it("does not deliver the same claim twice while its write waits for drain", async () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    let writes = 0
    let drain!: () => void
    s.stream.write = () => { writes++; return writes !== 1 }
    s.stream.waitForDrain = () => new Promise<void>((resolve) => { drain = resolve })
    mgr.registerPending(11, s, "mcp_result")
    const claim = mgr.claim(s.sessionId, 11)
    if ("kind" in claim) throw new Error("expected continuation claim")
    const first = mgr.deliverClaim(claim, [Uint8Array.of(1)])
    await new Promise((resolve) => setTimeout(resolve, 0))
    const duplicate = mgr.deliverClaim(claim, [Uint8Array.of(2)])
    drain()
    expect(await duplicate).toMatchObject({ kind: "duplicate", reason: "in-flight", framesWritten: 0 })
    expect(await first).toMatchObject({ kind: "delivered", framesWritten: 1 })
    expect(writes).toBe(1)
    mgr.dispose()
  })

  for (const frameCount of [1, 2]) {
    it(`keeps a closed Run terminal when drain resolves with ${frameCount} result frame(s)`, async () => {
      const mgr = new SessionManager()
      const s = fakeSession()
      const writes: Uint8Array[] = []
      let drain!: () => void
      s.stream.write = (frame) => { writes.push(frame); return writes.length !== 1 }
      s.stream.waitForDrain = () => new Promise<void>((resolve) => { drain = resolve })
      mgr.registerPending(12, s, "mcp_result")
      const claim = mgr.claim(s.sessionId, 12)
      if ("kind" in claim) throw new Error("expected continuation claim")
      const delivery = mgr.deliverClaim(claim, Array.from({ length: frameCount }, (_, i) => Uint8Array.of(i)))
      await new Promise((resolve) => setTimeout(resolve, 0))
      mgr.close(s, "hard-cap-expired")
      drain()
      expect(await delivery).toEqual({ kind: "terminal", reason: "hard-cap-expired", framesWritten: 1 })
      expect(writes).toHaveLength(1)
      expect(mgr.classify(s.sessionId, 12)).toMatchObject({ kind: "terminal", reason: "hard-cap-expired" })
      mgr.dispose()
    })
  }

  it("does not remove a replacement pending exec when an older claim finishes draining", async () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    let drain!: () => void
    s.stream.write = () => false
    s.stream.waitForDrain = () => new Promise<void>((resolve) => { drain = resolve })
    mgr.registerPending(13, s, "mcp_result")
    const claim = mgr.claim(s.sessionId, 13)
    if ("kind" in claim) throw new Error("expected continuation claim")
    const delivery = mgr.deliverClaim(claim, [Uint8Array.of(1)])
    await new Promise((resolve) => setTimeout(resolve, 0))
    mgr.registerPending(13, s, "read_result")
    drain()
    expect(await delivery).toMatchObject({ kind: "missing", framesWritten: 1 })
    expect(mgr.classify(s.sessionId, 13)).toMatchObject({ kind: "deliverable" })
    expect(mgr.pendingFor(s.sessionId, 13)?.resultField).toBe("read_result")
    mgr.dispose()
  })

  it("renews a pending-tool inactivity lease from descendant session activity", () => {
    let now = 0
    let activityAt: number | undefined
    const mgr = new SessionManager({
      now: () => now,
      activitySource: { lastActivityAt: () => activityAt },
      setTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    const s = fakeSession()
    s.openCodeSessionId = "parent"
    s.policy = { heartbeatMs: 10, semanticIdleMs: 50, hardCapMs: 100 }
    mgr.registerPending(9, s, "read_result")

    activityAt = 80
    now = 110
    mgr.sweepHardDeadlines()
    expect(s.closed).toBe(false)

    now = 181
    mgr.sweepHardDeadlines()
    expect(s.closed).toBe(true)
    expect(mgr.classify(s.sessionId, 9)).toMatchObject({
      kind: "terminal",
      reason: "hard-cap-expired",
    })
  })

  it("renews every pending while a host tool runs, up to that tool's own ceiling", () => {
    // Real-clock times: the tracker prunes records older than a day by Date.now().
    const base = Date.now()
    let now = base
    const tracker = new SessionActivityTracker()
    const mgr = new SessionManager({
      now: () => now,
      activitySource: tracker,
      setTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    const s = fakeSession()
    s.openCodeSessionId = "parent"
    s.policy = { heartbeatMs: 10, semanticIdleMs: 50, hardCapMs: 100 }
    mgr.registerPending(9, s, "read_result")
    mgr.registerPending(10, s, "shell_result")
    tracker.toolStarted("parent", "read", base)

    now = base + 500
    mgr.sweepHardDeadlines()
    expect(s.closed).toBe(false)
    expect(mgr.pendingFor(s.sessionId, 9)?.hardDeadlineAt).toBe(base + 600)
    expect(mgr.pendingFor(s.sessionId, 10)?.hardDeadlineAt).toBe(base + 600)

    tracker.toolStarted("parent", "later", base + 3 * 60 * 60 * 1_000)
    now = base + 4 * 60 * 60 * 1_000 + 1
    mgr.sweepHardDeadlines()
    expect(s.closed).toBe(false)

    now = base + 3 * 60 * 60 * 1_000 + 4 * 60 * 60 * 1_000 + 1
    mgr.sweepHardDeadlines()
    expect(s.closed).toBe(true)
    mgr.dispose()
  })

  it("never shortens a lease when a running tool is near its own ceiling", () => {
    let now = 1_000
    let activityAt: number | undefined
    let toolCapAt: number | undefined
    const mgr = new SessionManager({
      now: () => now,
      activitySource: {
        lastActivityAt: () => activityAt,
        runningToolDeadline: () => toolCapAt,
      },
      setTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    const s = fakeSession()
    s.openCodeSessionId = "parent"
    s.policy = { heartbeatMs: 10, semanticIdleMs: 50, hardCapMs: 100 }
    mgr.registerPending(9, s, "read_result")

    // Activity renewed the lease to 1_150; a tool whose ceiling is 1_060 must not cut it.
    now = 1_050
    activityAt = 1_050
    toolCapAt = 1_060
    mgr.sweepHardDeadlines()
    expect(mgr.pendingFor(s.sessionId, 9)?.hardDeadlineAt).toBe(1_150)

    now = 1_100
    mgr.sweepHardDeadlines()
    expect(s.closed).toBe(false)
    mgr.dispose()
  })

  it("holds a pending tool past the hard cap while the host waits on the user", () => {
    const start = new Date("2026-10-09T00:00:00Z").getTime()
    setSystemTime(new Date(start))
    const tracker = new SessionActivityTracker()
    const mgr = new SessionManager({
      now: () => Date.now(),
      activitySource: tracker,
      setTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    try {
      const s = fakeSession()
      s.openCodeSessionId = "parent"
      s.policy = { heartbeatMs: 10, semanticIdleMs: 50, hardCapMs: 100 }
      tracker.linkSession("child", "parent")
      mgr.registerPending(9, s, "read_result")
      tracker.openPrompt("child", "per_1")

      setSystemTime(new Date(start + 21 * 60_000))
      mgr.sweepHardDeadlines()
      expect(s.closed).toBe(false)

      tracker.closePrompt("child", "per_1")
      setSystemTime(new Date(start + 21 * 60_000 + 99))
      mgr.sweepHardDeadlines()
      expect(s.closed).toBe(false)
      setSystemTime(new Date(start + 21 * 60_000 + 100))
      mgr.sweepHardDeadlines()
      expect(s.closed).toBe(true)
    } finally {
      setSystemTime()
      mgr.dispose()
    }
  })

  it("does not return an expired session", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    mgr.registerPending(5, s, "read_result")
    ;(s as CursorSession & { expiresAt?: number }).expiresAt = Date.now() - 1 // legacy expiry; force-expire
    expect(mgr.findByExecIds(s.sessionId, [5])).toBeUndefined()
  })

  it("does not return a remotely closed session", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    mgr.registerPending(5, s, "read_result")
    s.stream.isClosed = () => true
    expect(mgr.findByExecIds(s.sessionId, [5])).toBeUndefined()
    expect(s.pending.size).toBe(0)
  })

  it("two sessions with the same execId are not conflated", () => {
    // Regression: Cursor resets exec ids per Run stream; concurrent
    // conversations must not overwrite each other in the byExecId map.
    const mgr = new SessionManager()
    const sA = fakeSession()
    const sB = fakeSession()
    mgr.registerPending(1, sA, "read_result")
    mgr.registerPending(1, sB, "mcp_result")
    expect(mgr.findByExecIds(sA.sessionId, [1])).toBe(sA)
    expect(mgr.findByExecIds(sB.sessionId, [1])).toBe(sB)
    expect(mgr.pendingFor(sA.sessionId, 1)?.resultField).toBe("read_result")
    expect(mgr.pendingFor(sB.sessionId, 1)?.resultField).toBe("mcp_result")
  })

  it("closes sessions and clears heartbeat on dispose", () => {
    const mgr = new SessionManager()
    let destroyed = false
    const s = fakeSession()
    s.stream.destroy = () => { destroyed = true }
    mgr.registerPending(1, s, "read_result")
    mgr.dispose()
    expect(destroyed).toBe(true)
  })

  it("closeUnlessPending keeps the session when execs are awaiting results", () => {
    // Live failure: OpenCode aborts doStream after tool-calls; closing then
    // caused "TOOL LOOP BROKEN" because findByExecIds could not find the session.
    const mgr = new SessionManager()
    let destroyed = false
    const s = fakeSession()
    s.stream.destroy = () => { destroyed = true }
    mgr.registerPending(0, s, "grep_result")
    expect(mgr.closeUnlessPending(s)).toBe(false)
    expect(destroyed).toBe(false)
    expect(mgr.findByExecIds(s.sessionId, [0])).toBe(s)
  })

  it("closeUnlessPending keeps the session while pumpActive even with empty pending", () => {
    // Regression: after tool results are written, pending is empty but Cursor is
    // still generating. A late cancel from the prior ReadableStream must not
    // destroy the Run stream the continuation is pumping.
    const mgr = new SessionManager()
    const s = fakeSession()
    let destroyed = false
    s.stream.destroy = () => { destroyed = true }
    s.pumpActive = true
    expect(mgr.closeUnlessPending(s)).toBe(false)
    expect(destroyed).toBe(false)
    s.pumpActive = false
    expect(mgr.closeUnlessPending(s)).toBe(true)
    expect(destroyed).toBe(true)
  })

  it("closeUnlessPending destroys when nothing is pending", () => {
    const mgr = new SessionManager()
    let destroyed = false
    const s = fakeSession()
    s.stream.destroy = () => { destroyed = true }
    expect(mgr.closeUnlessPending(s)).toBe(true)
    expect(destroyed).toBe(true)
  })

  it("after abort-style closeUnlessPending, resolve still works on continuation", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    mgr.registerPending(0, s, "grep_result")
    mgr.closeUnlessPending(s) // simulate OpenCode abort after tool-calls
    expect(mgr.findByExecIds(s.sessionId, [0])).toBe(s)
    expect(mgr.pendingFor(s.sessionId, 0)?.resultField).toBe("grep_result")
    mgr.resolve(s.sessionId, 0)
    expect(mgr.findByExecIds(s.sessionId, [0])).toBeUndefined()
    // Now a real close is allowed.
    let destroyed = false
    s.stream.destroy = () => { destroyed = true }
    expect(mgr.closeUnlessPending(s)).toBe(true)
    expect(destroyed).toBe(true)
  })

  it("refuses to supersede a prior Run that still has real pending execs", () => {
    // Mid-exec supersede throws away the conversation prefix. Fresh-turn
    // prepare must cancel+drain first; registerSession is not a last-resort kill.
    const mgr = new SessionManager()
    const a = fakeSession()
    a.openCodeSessionId = "opencode-session-1"
    let destroyed = false
    a.stream.destroy = () => { destroyed = true }
    mgr.registerPending(0, a, "grep_result")

    const b = fakeSession()
    b.openCodeSessionId = "opencode-session-1"
    mgr.registerSession(b)

    expect(a.closed).toBe(false)
    expect(destroyed).toBe(false)
    expect(mgr.findByExecIds(a.sessionId, [0])).toBe(a)
    expect(b.closed).toBe(false)
  })

  it("supersedes a stale open session with no remaining pending execs", () => {
    const mgr = new SessionManager()
    const a = fakeSession()
    a.openCodeSessionId = "opencode-session-1"
    let destroyed = false
    a.stream.destroy = () => { destroyed = true }
    mgr.registerSession(a)

    const b = fakeSession()
    b.openCodeSessionId = "opencode-session-1"
    mgr.registerSession(b)

    expect(a.closed).toBe(true)
    expect(destroyed).toBe(true)
    expect(b.closed).toBe(false)
  })

  it("settles bridged-only pendings before superseding a stale session", () => {
    const mgr = new SessionManager()
    const a = fakeSession()
    a.openCodeSessionId = "opencode-session-1"
    mgr.registerPending(900_000, a, "bridged", "todowrite", true)
    mgr.registerPending(900_001, a, "bridged", "todowrite", true)

    const b = fakeSession()
    b.openCodeSessionId = "opencode-session-1"
    mgr.registerSession(b)

    expect(a.closed).toBe(true)
    expect(a.pending.size).toBe(0)
    expect(mgr.classify(a.sessionId, 900_000)).toMatchObject({
      kind: "duplicate",
      reason: "delivered",
    })
    expect(b.closed).toBe(false)
  })

  it("settleBridgedPending leaves real exec pendings alone", () => {
    const mgr = new SessionManager()
    const a = fakeSession()
    a.openCodeSessionId = "opencode-session-1"
    mgr.registerPending(0, a, "grep_result")
    mgr.registerPending(900_000, a, "bridged", "todowrite", true)
    expect(mgr.settleBridgedPending(a)).toBe(1)
    expect(a.pending.size).toBe(1)
    expect(mgr.pendingFor(a.sessionId, 0)?.resultField).toBe("grep_result")
    expect(mgr.findOpenByOpenCodeSessionId("opencode-session-1")).toBe(a)
  })

  it("does not interrupt a still-pumping prior session on supersede", () => {
    // Regression: forcing close() on a session with a live pull() mid-await
    // (nextFrameWithSemanticDeadline) rejects that await and propagates a
    // real error to whatever still holds the ReadableStream — the opposite
    // of what superseding a truly stale session is supposed to do.
    const mgr = new SessionManager()
    const a = fakeSession()
    a.openCodeSessionId = "opencode-session-1"
    let destroyed = false
    a.stream.destroy = () => { destroyed = true }
    mgr.registerPending(0, a, "grep_result")
    a.pumpActive = true

    const b = fakeSession()
    b.openCodeSessionId = "opencode-session-1"
    mgr.registerSession(b)

    expect(a.closed).toBe(false)
    expect(destroyed).toBe(false)
    expect(mgr.findByExecIds(a.sessionId, [0])).toBe(a)
    expect(b.closed).toBe(false)
  })

  it("does not double-close an already-closed prior session on re-registration", () => {
    const mgr = new SessionManager()
    const a = fakeSession()
    a.openCodeSessionId = "opencode-session-1"
    mgr.registerSession(a)
    mgr.close(a, "ordinary-cleanup")

    const b = fakeSession()
    b.openCodeSessionId = "opencode-session-1"
    expect(() => mgr.registerSession(b)).not.toThrow()
    expect(b.closed).toBe(false)
  })

  it("does not supersede sessions across different OpenCode sessions", () => {
    const mgr = new SessionManager()
    const a = fakeSession()
    a.openCodeSessionId = "opencode-session-1"
    const b = fakeSession()
    b.openCodeSessionId = "opencode-session-2"
    mgr.registerSession(a)
    mgr.registerSession(b)
    expect(a.closed).toBe(false)
    expect(b.closed).toBe(false)
  })

  it("does not supersede sessions without an openCodeSessionId", () => {
    const mgr = new SessionManager()
    const a = fakeSession()
    const b = fakeSession()
    mgr.registerSession(a)
    mgr.registerSession(b)
    expect(a.closed).toBe(false)
    expect(b.closed).toBe(false)
  })

  it("force-closes the oldest idle session once the open-session cap is exceeded", () => {
    let now = 0
    const mgr = new SessionManager({ now: () => now, maxOpenSessions: 2 })
    const a = fakeSession()
    a.openCodeSessionId = "s1"
    now = 10
    mgr.registerSession(a)

    const b = fakeSession()
    b.openCodeSessionId = "s2"
    now = 20
    mgr.registerSession(b)

    const c = fakeSession()
    c.openCodeSessionId = "s3"
    now = 30
    mgr.registerSession(c)

    expect(a.closed).toBe(true)
    expect(b.closed).toBe(false)
    expect(c.closed).toBe(false)
  })

  it("skips pumping and held-pending sessions when choosing which one the cap evicts", () => {
    let now = 0
    const mgr = new SessionManager({ now: () => now, maxOpenSessions: 2 })
    const a = fakeSession()
    a.openCodeSessionId = "s1"
    now = 10
    mgr.registerPending(0, a, "read_result")
    a.pumpActive = true // oldest, but actively pumping — must not be evicted

    const b = fakeSession()
    b.openCodeSessionId = "s2"
    now = 20
    mgr.registerSession(b) // idle, no pending — eligible for cap eviction

    const c = fakeSession()
    c.openCodeSessionId = "s3"
    now = 30
    mgr.registerSession(c)

    expect(a.closed).toBe(false)
    expect(b.closed).toBe(true)
    expect(c.closed).toBe(false)
  })

  it("does not cap-evict a held-pending session", () => {
    let now = 0
    const mgr = new SessionManager({ now: () => now, maxOpenSessions: 2 })
    const a = fakeSession()
    a.openCodeSessionId = "s1"
    now = 10
    mgr.registerPending(0, a, "read_result")

    const b = fakeSession()
    b.openCodeSessionId = "s2"
    now = 20
    mgr.registerSession(b)

    const c = fakeSession()
    c.openCodeSessionId = "s3"
    now = 30
    mgr.registerSession(c)

    // a is held-pending (protected); b is idle → b is closed to enforce the cap.
    expect(a.closed).toBe(false)
    expect(b.closed).toBe(true)
    expect(c.closed).toBe(false)
  })

  it("replaceStream swaps frames, destroys the old stream, and keeps the pump owner", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    let oldDestroyed = false
    let unsubscribed = false
    s.stream.destroy = () => { oldDestroyed = true }
    s.stream.onTerminal = () => () => { unsubscribed = true }
    mgr.registerSession(s)
    const owner = Symbol("pump")
    mgr.beginPump(s, owner)
    s.deferredTerminalReason = "remote-clean-close"
    s.runId = "previous-run"

    const nextFrames = { next: async () => ({ done: true as const, value: undefined }) }
    const next: BidiStream = {
      write() { return true },
      end() {},
      destroy() {},
      isClosed: () => false,
      frames: () => ({ [Symbol.asyncIterator]: () => nextFrames }),
      onTerminal() { return () => {} },
    }
    mgr.replaceStream(s, next, "replacement-run")

    expect(oldDestroyed).toBe(true)
    expect(unsubscribed).toBe(true)
    expect(s.stream).toBe(next)
    expect(s.runId).toBe("replacement-run")
    expect(s.frames).toBe(nextFrames)
    expect(s.deferredTerminalReason as CursorSession["deferredTerminalReason"]).toBe(null)
    expect(mgr.isPumpOwner(s, owner)).toBe(true)
    expect(s.closed).toBe(false)
    expect(mgr.endPump(s, owner)).toBe(true)
    expect(s.closed).toBe(false)
  })

  it("replaceStream ignores the old stream's later terminal event", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    let oldListener: ((event: BidiTerminalEvent) => void) | undefined
    s.stream.onTerminal = (listener) => {
      oldListener = listener
      return () => { oldListener = undefined }
    }
    mgr.registerSession(s)
    const owner = Symbol("pump")
    mgr.beginPump(s, owner)
    const captured = oldListener

    const next: BidiStream = {
      write() { return true },
      end() {},
      destroy() {},
      isClosed: () => false,
      frames: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
      onTerminal() { return () => {} },
    }
    mgr.replaceStream(s, next)
    captured?.({ kind: "remote-error", error: new CursorProtocolError("old run eof") })
    expect(s.closed).toBe(false)
    expect(s.deferredTerminalReason).toBe(null)
    expect(mgr.isPumpOwner(s, owner)).toBe(true)
  })

  it("replaceStream throws on a closed session", () => {
    const mgr = new SessionManager()
    const s = fakeSession()
    mgr.registerSession(s)
    mgr.close(s, "ordinary-cleanup")
    expect(() => mgr.replaceStream(s, s.stream)).toThrow(/closed Cursor session/)
  })
})
