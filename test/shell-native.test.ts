import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import {
  getNativeShellView,
  refreshNativeTerminalIfMapped,
  registerNativeBackgroundedShell,
  resetNativeShellViews,
  syncNativeTerminalView,
} from "../src/shell-native.js"
import {
  dropQueuedShellCompletions,
  filterHostBackgroundResultNotes,
  markShellCompletionSeen,
  rememberAwaitShell,
  releaseAwaitShell,
  resetShellCompletionsForTests,
  trackNativeShellNotice,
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
      registerNativeBackgroundedShell({
        shellId: 42,
        outputFile,
        command: "sleep 1",
        workingDirectory: root,
        pid: process.pid,
        terminalsRoot: terminals,
      })
      const record = path.join(terminals, "42.txt")
      expect(fs.existsSync(record)).toBe(true)
      const text = fs.readFileSync(record, "utf8")
      expect(text).toContain("pid:")
      expect(text).toContain("command:")
      expect(text).toContain("status: running")
      expect(text).toContain("line1\nline2\n")
      expect(getNativeShellView(42)?.outputFile).toBe(outputFile)

      refreshNativeTerminalIfMapped(record)
      expect(fs.readFileSync(record, "utf8")).toContain("line1")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("refreshes the footer when the process is gone", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-native-"))
    try {
      const outputFile = path.join(root, "done.txt")
      fs.writeFileSync(outputFile, "done\n")
      const terminals = path.join(root, "terminals")
      const view = {
        shellId: 7,
        outputFile,
        command: "true",
        workingDirectory: root,
        pid: 0xffff_fffe,
        startedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      }
      const record = syncNativeTerminalView(view, terminals)
      const text = fs.readFileSync(record, "utf8")
      expect(text).toContain("status: succeeded")
      expect(text).toContain("exit_code: 0")
      expect(text).toContain("ended_at:")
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
        "Command moved to the background (shell ID: shl_9).",
        "The command did not finish within its timeout of 1 seconds and was moved to the background.",
        "PID: 12345",
        `Output is streaming to: ${outputFile}`,
      ].join("\n")
      captureCursorShellResult(id, raw, {
        exit: 0,
        status: "running",
        shellID: "shl_9",
        pid: 12345,
        fullOutputPath: outputFile,
      })
      const { outcome } = consumeCursorShellResult(id, raw)
      expect(outcome?.kind).toBe("backgrounded")
      if (outcome?.kind === "backgrounded") {
        expect(outcome.shellId).toBe(9)
        expect(outcome.pid).toBe(12345)
      }
      expect(fs.existsSync(path.join(terminals, "9.txt"))).toBe(true)

      const note = '<background-result kind="shell" id="shl_9" state="completed" command="sleep 99">\nok\n</background-result>'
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

  it("suppresses host notices after Stop", () => {
    trackNativeShellNotice({
      sessionKey: "ses_stop",
      shellId: 3,
      command: "sleep 1",
      hostShellId: "shl_3",
    })
    dropQueuedShellCompletions("ses_stop")
    const note = '<background-result kind="shell" id="shl_3" state="completed" command="sleep 1">\nx\n</background-result>'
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
