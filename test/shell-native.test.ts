import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import {
  nativeShellView,
  nativeShellNumber,
  recordNativeShellExit,
  refreshNativeTerminalIfMapped,
  registerNativeBackgroundedShell,
  resetNativeShellViews,
  restoreNativeShellView,
} from "../src/shell-native.js"
import {
  dropQueuedShellCompletions,
  filterHostBackgroundResultNotes,
  markShellCompletionSeen,
  rememberAwaitShell,
  releaseAwaitShell,
  resetShellCompletionsForTests,
  trackNativeShellNotice,
  takeReadyShellCompletionNotes,
} from "../src/shell-completion.js"
import {
  captureCursorShellResult,
  consumeCursorShellResult,
  registerCursorShellCall,
  resetCursorShellCalls,
} from "../src/shell-timeout.js"

afterEach(() => {
  resetNativeShellViews()
  resetShellCompletionsForTests()
  resetCursorShellCalls()
})

describe("shell-native synthetic terminal view", () => {
  it("writes a Cursor-shaped terminals/<id>.txt over the native output file", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-native-"))
    try {
      const outputFile = path.join(root, "host-out.txt")
      fs.writeFileSync(outputFile, "line1\nline2\n")
      const terminals = path.join(root, "terminals")
      fs.mkdirSync(terminals)
      registerNativeBackgroundedShell({
        sessionKey: "session-a",
        hostShellId: "sh_abcdef",
        outputFile,
        command: "sleep 1",
        workingDirectory: root,
        pid: process.pid,
        terminalsRoot: terminals,
      })
      const record = path.join(terminals, `${nativeShellNumber("sh_abcdef")}.txt`)
      expect(fs.existsSync(record)).toBe(true)
      const text = fs.readFileSync(record, "utf8")
      expect(text).toContain("pid:")
      expect(text).toContain("command:")
      expect(text).toContain("status: running")
      expect(text).toContain("line1\nline2\n")
      expect(nativeShellView(record)?.outputFile).toBe(outputFile)

      expect(refreshNativeTerminalIfMapped(record, "session-b")).toBe("foreign")
      expect(refreshNativeTerminalIfMapped(record, "session-a")).toBe("owned")
      expect(fs.readFileSync(record, "utf8")).toContain("line1")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("restores the exact handle and writes the actual nonzero exit from the host", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-native-"))
    try {
      const outputFile = path.join(root, "done.txt")
      fs.writeFileSync(outputFile, "done\n")
      const view = registerNativeBackgroundedShell({
        sessionKey: "session-a",
        hostShellId: "sh_019abc",
        outputFile,
        command: "exit 7",
        workingDirectory: root,
        pid: 0xffff_fffe,
        terminalsRoot: root,
      })!
      expect(fs.readFileSync(view.recordPath, "utf8")).not.toContain("exit_code:")
      resetNativeShellViews()
      expect(refreshNativeTerminalIfMapped(view.recordPath, "session-b")).toBe("foreign")
      recordNativeShellExit(view.hostShellId, "exited", 7)
      restoreNativeShellView(view)
      expect(refreshNativeTerminalIfMapped(view.recordPath, "session-a")).toBe("owned")
      const text = fs.readFileSync(view.recordPath, "utf8")
      expect(text).toContain("status: failed")
      expect(text).toContain("exit_code: 7")
      expect(text).toContain("ended_at:")
      expect(nativeShellNumber("sh_019abc")).not.toBe(nativeShellNumber("sh_019xyz"))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("native soft-bg capture + notice filter", () => {
  it("registers a synthetic view and tracks the host notice for #150", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-native-"))
    try {
      const outputFile = path.join(root, "shell-9.txt")
      fs.writeFileSync(outputFile, "partial\n")
      const terminals = path.join(root, "terminals")
      fs.mkdirSync(terminals)
      const id = "cursor_native_soft_bg"
      registerCursorShellCall(id, {
        shell_stream: true,
        command: "sleep 99",
        working_directory: root,
        timeout_ms: 1000,
        timeout_behavior: 2,
        hard_timeout_ms: 60_000,
        native_opencode2: true,
        terminals_folder: terminals,
        session_key: "ses_native",
      })
      const raw = [
        "Command moved to the background (shell ID: sh_019aa).",
        "The command did not finish within its timeout of 1 seconds and was moved to the background.",
        "PID: 12345",
        `Output is streaming to: ${outputFile}`,
      ].join("\n")
      captureCursorShellResult(id, raw, {
        exit: 0,
        status: "running",
        shellID: "sh_019aa",
        pid: 12345,
        fullOutputPath: outputFile,
      })
      const { outcome } = consumeCursorShellResult(id, raw)
      expect(outcome?.kind).toBe("backgrounded")
      if (outcome?.kind === "backgrounded") {
        expect(outcome.shellId).toBe(nativeShellNumber("sh_019aa"))
        expect(outcome.pid).toBe(12345)
      }
      expect(fs.existsSync(path.join(terminals, `${nativeShellNumber("sh_019aa")}.txt`))).toBe(true)

      const note = '<background-result kind="shell" id="sh_019aa" state="completed" command="sleep 99">\nok\n</background-result>'
      expect(filterHostBackgroundResultNotes("ses_native", [note])).toEqual([note])
      expect(filterHostBackgroundResultNotes("ses_native", [note])).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("suppresses a host notice after AwaitShell saw the final state", () => {
    trackNativeShellNotice({
      sessionKey: "ses_await",
      shellId: 11,
      command: "sleep 1",
      hostShellId: "shl_11",
    })
    rememberAwaitShell("ses_await", 11)
    const note = '<background-result kind="shell" id="shl_11" state="completed" command="sleep 1">\ndone\n</background-result>'
    expect(filterHostBackgroundResultNotes("ses_await", [note])).toEqual([])
    releaseAwaitShell("ses_await", 11, true)
    expect(filterHostBackgroundResultNotes("ses_await", [note])).toEqual([])
  })

  it("holds the exact host notice through parallel waits and releases it after both time out", () => {
    trackNativeShellNotice({ sessionKey: "session", shellId: 11, command: "sleep 1", hostShellId: "sh_11a" })
    rememberAwaitShell("session", 11, "first")
    rememberAwaitShell("session", 11, "second")
    const note = '<background-result kind="shell" id="sh_11a" state="completed" command="sleep 1">\ndone\n</background-result>'
    const other = note.replace("sh_11a", "sh_11b")
    const subagent = note.replace('kind="shell"', 'kind="subagent"')
    expect(filterHostBackgroundResultNotes("session", [note, other, subagent])).toEqual([other, subagent])
    releaseAwaitShell("session", 11, false, "first")
    expect(takeReadyShellCompletionNotes("session")).toEqual([])
    releaseAwaitShell("session", 11, false, "second")
    expect(takeReadyShellCompletionNotes("session")).toEqual([note])
    expect(filterHostBackgroundResultNotes("session", [note])).toEqual([])
  })

  it("suppresses host notices after Stop", () => {
    trackNativeShellNotice({
      sessionKey: "ses_stop",
      shellId: 3,
      command: "sleep 1",
      hostShellId: "shl_3",
    })
    rememberAwaitShell("ses_stop", 3)
    const note = '<background-result kind="shell" id="shl_3" state="completed" command="sleep 1">\nx\n</background-result>'
    expect(filterHostBackgroundResultNotes("ses_stop", [note])).toEqual([])
    dropQueuedShellCompletions("ses_stop")
    expect(filterHostBackgroundResultNotes("ses_stop", [note])).toEqual([])
  })

  it("markShellCompletionSeen permanently suppresses the host notice", () => {
    trackNativeShellNotice({
      sessionKey: "ses_seen",
      shellId: 5,
      command: "echo",
      hostShellId: "shl_5",
    })
    markShellCompletionSeen("ses_seen", 5)
    const note = '<background-result kind="shell" id="shl_5" state="completed" command="echo">\nhi\n</background-result>'
    expect(filterHostBackgroundResultNotes("ses_seen", [note])).toEqual([])
  })
})
