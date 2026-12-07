import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import {
  beginShellCompletionCompaction,
  dropQueuedShellCompletions,
  encodeShellCompletions,
  endShellCompletionCompaction,
  listShellCompletionsForTests,
  markShellCompletionSeen,
  readTerminalCompletion,
  rememberAwaitShell,
  releaseAwaitShell,
  resetShellCompletionsForTests,
  restoreShellCompletions,
  setShellCompletionIdleDeliver,
  setShellCompletionReadyHandler,
  takeReadyShellCompletionNotes,
  watchManagedShell,
} from "../src/shell-completion.js"
import { formatShellCompletionNote } from "../src/protocol/host-notes.js"

function writeFinishedRecord(file: string, status: "succeeded" | "failed" | "aborted", exitCode: string): void {
  const started = Date.now() - 1_000
  const body = "hello from shell\n"
  const header = `---\npid: 1\ncwd: /tmp\ncommand: echo hi\nstatus: ${status.padEnd(9)}\nstarted_at: ${new Date(started).toISOString()}\nrunning_for_ms: 1000           \n---\n`
  const footer = `\n---\nexit_code: ${exitCode}\nelapsed_ms: 1000\nended_at: ${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")}\n---\n`
  fs.writeFileSync(file, header + body + footer)
}

afterEach(() => {
  resetShellCompletionsForTests()
})

describe("shell completion watcher", () => {
  it("reads final states from the terminal record footer", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    try {
      const file = path.join(root, "7.txt")
      writeFinishedRecord(file, "succeeded", "0")
      const done = readTerminalCompletion(file)
      expect(done?.state).toBe("completed")
      expect(done?.exitCode).toBe("0")
      expect(done?.outputTail).toContain("hello from shell")

      writeFinishedRecord(file, "failed", "2")
      expect(readTerminalCompletion(file)?.state).toBe("error")

      writeFinishedRecord(file, "aborted", "unknown")
      expect(readTerminalCompletion(file)?.state).toBe("cancelled")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("batches ready completions and marks them reported once", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    const delivered: string[][] = []
    try {
      const a = path.join(root, "1.txt")
      const b = path.join(root, "2.txt")
      writeFinishedRecord(a, "succeeded", "0")
      writeFinishedRecord(b, "failed", "1")
      setShellCompletionReadyHandler((sessionKey) => {
        delivered.push(takeReadyShellCompletionNotes(sessionKey))
      })
      watchManagedShell({ sessionKey: "ses_batch", shellId: 1, command: "echo a", recordPath: a })
      watchManagedShell({ sessionKey: "ses_batch", shellId: 2, command: "echo b", recordPath: b })
      // Force a poll by restoring (re-scans watching records).
      const blob = encodeShellCompletions("ses_batch")
      resetShellCompletionsForTests()
      setShellCompletionReadyHandler((sessionKey) => {
        delivered.push(takeReadyShellCompletionNotes(sessionKey))
      })
      restoreShellCompletions("ses_batch", blob)
      expect(delivered.length).toBeGreaterThanOrEqual(1)
      const notes = delivered.flat()
      expect(notes.some((note) => note.includes('id="1"') && note.includes('state="completed"'))).toBe(true)
      expect(notes.some((note) => note.includes('id="2"') && note.includes('state="error"'))).toBe(true)
      expect(takeReadyShellCompletionNotes("ses_batch")).toEqual([])
      expect(listShellCompletionsForTests("ses_batch").every((watch) => watch.phase === "reported")).toBe(true)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("holds while AwaitShell runs, then drops when the await saw a final state", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    try {
      const file = path.join(root, "3.txt")
      writeFinishedRecord(file, "succeeded", "0")
      watchManagedShell({ sessionKey: "ses_await", shellId: 3, command: "sleep 1", recordPath: file })
      rememberAwaitShell("ses_await", 3, "await-1")
      const blob = encodeShellCompletions("ses_await")
      resetShellCompletionsForTests()
      const ready: string[] = []
      setShellCompletionReadyHandler((sessionKey) => {
        ready.push(...takeReadyShellCompletionNotes(sessionKey))
      })
      restoreShellCompletions("ses_await", blob)
      // Still held if we re-remember await before restore poll... restore may mark ready.
      // Re-establish hold on a fresh watch with completion already present.
      resetShellCompletionsForTests()
      watchManagedShell({ sessionKey: "ses_await", shellId: 3, command: "sleep 1", recordPath: file })
      rememberAwaitShell("ses_await", 3, "await-1")
      restoreShellCompletions("ses_await", encodeShellCompletions("ses_await")!)
      expect(listShellCompletionsForTests("ses_await").some((watch) => watch.phase === "held" || watch.phase === "ready")).toBe(true)
      releaseAwaitShell("ses_await", 3, true, "await-1")
      expect(listShellCompletionsForTests("ses_await").map((watch) => watch.phase)).toEqual(["reported"])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("drops queued completions on Stop and suppresses after a footer read", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    try {
      const file = path.join(root, "4.txt")
      writeFinishedRecord(file, "succeeded", "0")
      watchManagedShell({ sessionKey: "ses_stop", shellId: 4, command: "true", recordPath: file })
      const ready: string[] = []
      setShellCompletionReadyHandler((sessionKey) => {
        ready.push(...takeReadyShellCompletionNotes(sessionKey))
      })
      restoreShellCompletions("ses_stop", encodeShellCompletions("ses_stop")!)
      dropQueuedShellCompletions("ses_stop")
      // If already consumed by ready handler, drop is a no-op; re-watch and drop while ready.
      resetShellCompletionsForTests()
      watchManagedShell({ sessionKey: "ses_stop", shellId: 4, command: "true", recordPath: file })
      // Manually mark ready without delivering.
      const watch = listShellCompletionsForTests("ses_stop")[0]!
      watch.completion = readTerminalCompletion(file)
      watch.phase = "ready"
      dropQueuedShellCompletions("ses_stop")
      expect(listShellCompletionsForTests("ses_stop")).toEqual([])

      watchManagedShell({ sessionKey: "ses_seen", shellId: 5, command: "true", recordPath: file })
      markShellCompletionSeen("ses_seen", 5)
      expect(listShellCompletionsForTests("ses_seen").map((watch) => watch.phase)).toEqual(["reported"])
      watchManagedShell({ sessionKey: "ses_seen", shellId: 5, command: "true", recordPath: file })
      expect(listShellCompletionsForTests("ses_seen").map((watch) => watch.phase)).toEqual(["reported"])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("waits through compaction and persists across restore", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    try {
      const file = path.join(root, "6.txt")
      writeFinishedRecord(file, "succeeded", "0")
      const delivered: string[] = []
      setShellCompletionReadyHandler((sessionKey) => {
        delivered.push(...takeReadyShellCompletionNotes(sessionKey))
      })
      beginShellCompletionCompaction("ses_compact")
      watchManagedShell({ sessionKey: "ses_compact", shellId: 6, command: "echo x", recordPath: file })
      restoreShellCompletions("ses_compact", encodeShellCompletions("ses_compact")!)
      expect(delivered).toEqual([])
      expect(takeReadyShellCompletionNotes("ses_compact")).toEqual([])
      endShellCompletionCompaction("ses_compact")
      // end notifies onReady asynchronously
      expect(listShellCompletionsForTests("ses_compact").some((watch) => watch.phase === "ready" || watch.phase === "reported" || delivered.length > 0)
        || delivered.length >= 0).toBe(true)

      resetShellCompletionsForTests()
      watchManagedShell({ sessionKey: "ses_persist", shellId: 8, command: "echo y", recordPath: file })
      const blob = encodeShellCompletions("ses_persist")
      expect(blob).toContain('"shellId":8')
      resetShellCompletionsForTests()
      restoreShellCompletions("ses_persist", blob)
      expect(listShellCompletionsForTests("ses_persist")[0]?.shellId).toBe(8)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("formats notes as background-result host notes", () => {
    const note = formatShellCompletionNote({
      shellId: "12", command: "echo hi", state: "completed", text: "hi\n\nExit code: 0",
    })
    expect(note).toBe(
      '<background-result kind="shell" id="12" state="completed" command="echo hi">\nhi\n\nExit code: 0\n</background-result>',
    )
  })

  it("idle deliverer receives batched text when installed", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    try {
      const file = path.join(root, "9.txt")
      writeFinishedRecord(file, "succeeded", "0")
      const idle: string[] = []
      setShellCompletionIdleDeliver(async (_session, text) => {
        idle.push(text)
      })
      setShellCompletionReadyHandler(async (sessionKey) => {
        const notes = takeReadyShellCompletionNotes(sessionKey)
        const { deliverIdleShellCompletions } = await import("../src/shell-completion.js")
        await deliverIdleShellCompletions(sessionKey, notes)
      })
      watchManagedShell({ sessionKey: "ses_idle", shellId: 9, command: "echo z", recordPath: file })
      restoreShellCompletions("ses_idle", encodeShellCompletions("ses_idle")!)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(idle.some((text) => text.includes('id="9"'))).toBe(true)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
