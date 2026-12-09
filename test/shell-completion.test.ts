import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  acknowledgeClassicShellNotes,
  beginShellCompletionCompaction,
  dropQueuedShellCompletions,
  encodeShellCompletions,
  endShellCompletionCompaction,
  isQuietClassicNote,
  listShellCompletionsForTests,
  markShellCompletionSeen,
  readTerminalCompletion,
  rememberAwaitShell,
  releaseAwaitShellCall,
  resetShellCompletionsForTests,
  restoreShellCompletions,
  restoreClassicShellWatches,
  setShellCompletionIdleDeliver,
  setShellCompletionReadyHandler,
  shellIdFromWaitArgs,
  takeReadyShellCompletionNotes,
  watchManagedShell,
} from "../src/shell-completion.js"
import { prepareCursorShellArgs, registerCursorShellCall, releaseCursorShellEnv } from "../src/shell-timeout.js"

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

      const hardTimeout = fs.readFileSync(file, "utf8")
        .replace("command: echo hi", `command: "${"x".repeat(12_000)}"`)
        .replace("exit_code: unknown", "exit_code: 143")
        .replace(/---\n$/, "termination: timeout\n---\n")
      fs.writeFileSync(file, hardTimeout)
      expect(readTerminalCompletion(file)).toMatchObject({
        state: "error", exitCode: "143", outputTail: expect.stringContaining("Reason: hard timeout"),
      })
      const largeOutput = fs.readFileSync(file, "utf8").replace("hello from shell", `prefix\n${"x".repeat(5_000)}\nlast line`)
      fs.writeFileSync(file, largeOutput)
      const bounded = readTerminalCompletion(file)
      expect(bounded?.outputTail).toStartWith("…\n")
      expect(bounded?.outputTail).toContain("last line")
      expect(bounded?.outputTail).not.toContain("prefix")
      expect(readTerminalCompletion(path.join(root, "missing.txt"))).toBeUndefined()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([false, true])("holds the completion until the matching AwaitShell call ends (saw final=%s)", async sawFinal => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    try {
      const file = path.join(root, "3.txt")
      writeFinishedRecord(file, "succeeded", "0")
      const ready: string[] = []
      setShellCompletionReadyHandler(key => ready.push(...takeReadyShellCompletionNotes(key)))
      watchManagedShell({ sessionKey: "ses_await", shellId: 3, command: "sleep 1", recordPath: file })
      rememberAwaitShell("ses_await", 3, "await-1", "run-1")
      restoreShellCompletions("ses_await", encodeShellCompletions("ses_await"))
      releaseAwaitShellCall("run-2", "await-1", 3)
      expect(listShellCompletionsForTests("ses_await").map((watch) => watch.phase)).toEqual(["held"])
      expect(takeReadyShellCompletionNotes("ses_await")).toEqual([])
      releaseAwaitShellCall("run-1", "await-1", sawFinal ? 3 : undefined)
      await Promise.resolve()
      expect(listShellCompletionsForTests("ses_await").map((watch) => watch.phase)).toEqual(["reported"])
      if (sawFinal) expect(ready).toEqual([])
      else expect(ready).toEqual([expect.stringContaining('id="3" state="completed"')])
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
      restoreShellCompletions("ses_stop", encodeShellCompletions("ses_stop"))
      expect(listShellCompletionsForTests("ses_stop").map((watch) => watch.phase)).toEqual(["ready"])
      dropQueuedShellCompletions("ses_stop")
      expect(takeReadyShellCompletionNotes("ses_stop")).toEqual([])

      markShellCompletionSeen("ses_seen", 5)
      watchManagedShell({ sessionKey: "ses_seen", shellId: 5, command: "true", recordPath: file })
      expect(listShellCompletionsForTests("ses_seen").map((watch) => watch.phase)).toEqual(["reported"])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    ["the session's own kill", "kill 4242", "ses_kill", "143", true],
    ["its pkill", "pkill -f vite || true", "ses_kill", "137", true],
    ["another session's kill", "kill 4242", "ses_other", "143", false],
    ["a call that kills nothing", "npm run skills", "ses_kill", "143", false],
    ["its own failure during a kill", "kill 4242", "ses_kill", "1", false],
  ])("a finished job needs no turn of its own only after %s", (_, command, caller, exit, quiet) => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    try {
      const file = path.join(root, "4.txt")
      registerCursorShellCall("cursor_kill", { shell_stream: true, command, session_key: caller })
      prepareCursorShellArgs("cursor_kill", { command })
      writeFinishedRecord(file, "failed", exit)
      releaseCursorShellEnv("cursor_kill")
      watchManagedShell({ sessionKey: "ses_kill", shellId: 4, command: "serve", recordPath: file })
      restoreShellCompletions("ses_kill", encodeShellCompletions("ses_kill"))
      const [note] = takeReadyShellCompletionNotes("ses_kill")
      expect(isQuietClassicNote("ses_kill", note!)).toBe(quiet)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps a ready notice until the last overlapping compaction ends", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    try {
      const file = path.join(root, "6.txt")
      writeFinishedRecord(file, "succeeded", "0")
      const delivered: string[] = []
      setShellCompletionReadyHandler((sessionKey) => {
        delivered.push(...takeReadyShellCompletionNotes(sessionKey))
      })
      beginShellCompletionCompaction("ses_compact")
      beginShellCompletionCompaction("ses_compact")
      watchManagedShell({ sessionKey: "ses_compact", shellId: 6, command: "echo x", recordPath: file })
      restoreShellCompletions("ses_compact", encodeShellCompletions("ses_compact")!)
      expect(delivered).toEqual([])
      expect(takeReadyShellCompletionNotes("ses_compact")).toEqual([])
      endShellCompletionCompaction("ses_compact")
      await Promise.resolve()
      expect(delivered).toEqual([])
      endShellCompletionCompaction("ses_compact")
      await Promise.resolve()
      expect(delivered).toHaveLength(1)
      expect(delivered[0]).toContain('id="6"')
      expect(takeReadyShellCompletionNotes("ses_compact")).toEqual([])

    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("restores finished classic jobs in one idle batch without opening a conversation snapshot", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-restart-"))
    try {
      for (const shellId of [1, 2]) {
        const recordPath = path.join(root, `${shellId}.txt`)
        watchManagedShell({ sessionKey: "idle", shellId, recordPath, command: "true", classicCacheDir: root })
        writeFinishedRecord(recordPath, shellId === 1 ? "succeeded" : "failed", shellId === 1 ? "0" : "2")
      }
      resetShellCompletionsForTests()
      setShellCompletionIdleDeliver(async () => {})
      const batches: string[][] = []
      setShellCompletionReadyHandler((sessionKey) => batches.push(takeReadyShellCompletionNotes(sessionKey)))
      await restoreClassicShellWatches(root)
      expect(batches).toHaveLength(1)
      expect(batches[0]).toHaveLength(2)
      expect(batches[0]).toEqual(expect.arrayContaining([
        expect.stringContaining('id="1" state="completed"'),
        expect.stringContaining('id="2" state="error"'),
      ]))
      resetShellCompletionsForTests()
      setShellCompletionIdleDeliver(async () => {})
      setShellCompletionReadyHandler((sessionKey) => batches.push(takeReadyShellCompletionNotes(sessionKey)))
      await restoreClassicShellWatches(root)
      expect(batches).toHaveLength(2)
      expect([...batches[1]!].sort()).toEqual([...batches[0]!].sort())
      acknowledgeClassicShellNotes("idle", batches[1]!)
      resetShellCompletionsForTests()
      setShellCompletionIdleDeliver(async () => {})
      setShellCompletionReadyHandler((sessionKey) => batches.push(takeReadyShellCompletionNotes(sessionKey)))
      await restoreClassicShellWatches(root)
      expect(batches).toHaveLength(2)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
  it("stops a classic watcher after the last idle deliverer is disposed", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-disposal-"))
    try {
      const file = path.join(root, "1.txt")
      const closeFirst = setShellCompletionIdleDeliver(async () => {})
      const closeLast = setShellCompletionIdleDeliver(async () => {})
      watchManagedShell({ sessionKey: "disposed", shellId: 1, recordPath: file, command: "true", classicCacheDir: root })
      const blob = encodeShellCompletions("disposed")
      const batches: string[][] = []
      setShellCompletionReadyHandler((sessionKey) => batches.push(takeReadyShellCompletionNotes(sessionKey)))
      closeFirst()
      closeLast()
      writeFinishedRecord(file, "succeeded", "0")
      restoreShellCompletions("disposed", blob)
      expect(batches).toEqual([])
      const closeReplacement = setShellCompletionIdleDeliver(async () => {})
      restoreShellCompletions("disposed", blob)
      expect(batches).toHaveLength(1)
      closeReplacement()
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it("a polling tick forgets absent records and finds a finished job", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    const ready = Promise.withResolvers<string[]>()
    const timeout = setTimeout(() => ready.reject(new Error("No shell notice after two polling intervals")), 3_000)
    try {
      const file = path.join(root, "9.txt")
      writeFinishedRecord(file, "succeeded", "0")
      setShellCompletionReadyHandler(key => ready.resolve(takeReadyShellCompletionNotes(key)))
      watchManagedShell({ sessionKey: "ses_poll", shellId: 10, command: "true", recordPath: path.join(root, "10.txt") })
      watchManagedShell({ sessionKey: "ses_poll", shellId: 9, command: "true", recordPath: file })
      expect(await ready.promise).toEqual([expect.stringContaining('id="9" state="completed"')])
      expect(listShellCompletionsForTests("ses_poll").map(watch => watch.shellId)).toEqual([9])
    } finally {
      clearTimeout(timeout)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("still delivers a completion when the classic watch index cannot be written", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-index-"))
    try {
      const notDirectory = path.join(root, "cache")
      fs.writeFileSync(notDirectory, "")
      const recordPath = path.join(root, "1.txt")
      writeFinishedRecord(recordPath, "succeeded", "0")
      setShellCompletionIdleDeliver(async () => {})
      watchManagedShell({ sessionKey: "ses_unsaved", shellId: 1, command: "true", recordPath, classicCacheDir: notDirectory })
      restoreShellCompletions("ses_unsaved", encodeShellCompletions("ses_unsaved"))
      expect(takeReadyShellCompletionNotes("ses_unsaved")).toEqual([expect.stringContaining('id="1" state="completed"')])
      expect(fs.readdirSync(root).sort()).toEqual(["1.txt", "cache"])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("treats a record that cannot be read as still running and closes it", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-completion-"))
    try {
      const file = path.join(root, "1.txt")
      writeFinishedRecord(file, "succeeded", "0")
      const close = spyOn(fs, "closeSync")
      const read = spyOn(fs, "readSync").mockImplementationOnce(() => { throw new Error("EIO: i/o error, read") })
      try {
        expect(readTerminalCompletion(file)).toBeUndefined()
        expect(close).toHaveBeenCalledTimes(1)
      } finally {
        read.mockRestore()
        close.mockRestore()
      }
      expect(readTerminalCompletion(file)?.state).toBe("completed")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("forgets only reported shells, oldest first, when it tracks too many", () => {
    watchManagedShell({ sessionKey: "ses_trim", shellId: 1, command: "sleep 60", recordPath: "/nonexistent/1.txt" })
    for (let shellId = 2; shellId <= 514; shellId++) markShellCompletionSeen("ses_trim", shellId)
    const kept = listShellCompletionsForTests("ses_trim")
    expect(kept).toHaveLength(512)
    expect(kept.slice(0, 2).map(({ shellId, phase }) => [shellId, phase])).toEqual([[1, "watching"], [4, "reported"]])
  })

  it("ignores malformed wait arguments and snapshot data", () => {
    expect(shellIdFromWaitArgs("{invalid-json")).toBeUndefined()
    restoreShellCompletions("ses_malformed", "{invalid-json")
    expect(listShellCompletionsForTests("ses_malformed")).toEqual([])
  })

  it("removes expired classic watch indexes without losing a valid watch next to a malformed one", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-index-"))
    try {
      const sessionKey = "ses_index"
      const indexFile = (id: number) => path.join(root, "shell-notices",
        `${createHash("sha256").update(`${sessionKey}:${id}`).digest("hex")}.json`)
      for (const shellId of [1, 2, 3]) {
        const recordPath = path.join(root, `${shellId}.txt`)
        watchManagedShell({ sessionKey, shellId, command: "true", recordPath, classicCacheDir: root })
        writeFinishedRecord(recordPath, "succeeded", "0")
      }
      const expired = new Date(Date.now() - 8 * 24 * 60 * 60_000)
      fs.utimesSync(indexFile(1), expired, expired)
      fs.writeFileSync(indexFile(2), "{invalid-json")
      resetShellCompletionsForTests()
      setShellCompletionIdleDeliver(async () => {})
      await restoreClassicShellWatches(root)
      expect(fs.existsSync(indexFile(1))).toBe(false)
      expect(takeReadyShellCompletionNotes(sessionKey)).toEqual([expect.stringContaining('id="3" state="completed"')])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
