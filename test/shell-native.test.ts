import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { posixOnly } from "./platform.js"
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
  encodeShellCompletions,
  filterHostBackgroundResultNotes,
  markShellCompletionSeen,
  quietShellNotice,
  rememberAwaitShell,
  releaseAwaitShell,
  resetShellCompletionsForTests,
  restoreShellCompletions,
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
      trackNativeShellNotice({ sessionKey: view.sessionKey, shellId: view.shellId, command: view.command, view })
      trackNativeShellNotice({
        sessionKey: view.sessionKey, shellId: view.shellId, command: view.command, hostShellId: view.hostShellId, view,
      })
      const saved = encodeShellCompletions(view.sessionKey)
      resetShellCompletionsForTests()
      resetNativeShellViews()
      expect(refreshNativeTerminalIfMapped(view.recordPath, "session-b")).toBe("foreign")
      recordNativeShellExit(view.hostShellId, "exited", 7)
      restoreShellCompletions(view.sessionKey, saved)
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

  it("keeps a reserved terminal intact and reuses the replacement for the same host job", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-native-"))
    try {
      const job = {
        sessionKey: "collision",
        hostShellId: "sh_collision",
        outputFile: path.join(root, "output"),
        command: "true",
        workingDirectory: root,
        terminalsRoot: root,
      }
      const existing = path.join(root, `${nativeShellNumber(job.hostShellId)}.txt`)
      fs.writeFileSync(existing, "another shell's output")
      const view = registerNativeBackgroundedShell(job)!
      expect(view.recordPath).not.toBe(existing)
      expect(registerNativeBackgroundedShell(job)).toBe(view)
      expect(fs.readFileSync(existing, "utf8")).toBe("another shell's output")
      expect(fs.readFileSync(view.recordPath, "utf8")).toContain("[Host shell output unavailable]")
      expect(refreshNativeTerminalIfMapped(path.join(root, "missing", "123.txt"), job.sessionKey)).toBeUndefined()
      expect(registerNativeBackgroundedShell({ ...job, terminalsRoot: path.join(root, "missing") })).toBeUndefined()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("native terminal record failures", () => {
  function withJob(run: (job: Parameters<typeof registerNativeBackgroundedShell>[0] & { terminalsRoot: string }) => void): void {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-native-"))
    try {
      const outputFile = path.join(root, "output")
      fs.writeFileSync(outputFile, "partial\n")
      const terminalsRoot = path.join(root, "terminals")
      fs.mkdirSync(terminalsRoot)
      run({ sessionKey: "failures", hostShellId: "sh_failures", outputFile, command: "true", workingDirectory: root, terminalsRoot })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  it("records a host timeout as failed with an unknown exit code", () => withJob((job) => {
    const view = registerNativeBackgroundedShell(job)!
    recordNativeShellExit(job.hostShellId, "timeout", undefined)
    const text = fs.readFileSync(view.recordPath, "utf8")
    expect(text).toContain("status: failed")
    expect(text).toContain("partial\n\n---\nexit_code: unknown\n")
  }))

  it("keeps running views past the limit and drops the shells that finished first", () => withJob((job) => {
    const register = (index: number) => registerNativeBackgroundedShell({ ...job, hostShellId: `sh_${index}` })!
    const views = Array.from({ length: 512 }, (_, index) => register(index))
    const extra = register(512)
    for (const view of [views[0]!, views[511]!, extra]) {
      expect(refreshNativeTerminalIfMapped(view.recordPath, job.sessionKey)).toBe("owned")
    }
    const clock = spyOn(Date, "now")
    try {
      clock.mockReturnValue(extra.startedAt + 1_000)
      recordNativeShellExit("sh_7", "exited", 0)
      clock.mockReturnValue(extra.startedAt + 2_000)
      recordNativeShellExit("sh_3", "exited", 0)
    } finally {
      clock.mockRestore()
    }
    restoreNativeShellView(register(513))
    expect(nativeShellView(views[7]!.recordPath)).toBeUndefined()
    expect(nativeShellView(views[3]!.recordPath)).toBeUndefined()
    expect(nativeShellView(views[0]!.recordPath)).toBe(views[0]!)
    expect(refreshNativeTerminalIfMapped(views[0]!.recordPath, job.sessionKey)).toBe("owned")
    recordNativeShellExit("sh_5", "exited", 0)
    expect(nativeShellView(register(514).recordPath)).toBeDefined()
    expect(nativeShellView(views[5]!.recordPath)).toBeUndefined()
  }), 30_000)

  it("says how much of a large log the record leaves out and starts on a whole line", () => withJob((job) => {
    const limit = 8 * 1024 * 1024
    const lines = Buffer.from("0123456789abcde\n".repeat(limit / 16))
    fs.writeFileSync(job.outputFile, lines)
    const view = registerNativeBackgroundedShell(job)!
    const read = () => fs.readFileSync(view.recordPath, "latin1")
    expect(read()).not.toContain("omitted")

    // Eight bytes more cut the first kept line, so that line is dropped whole.
    fs.writeFileSync(job.outputFile, Buffer.concat([Buffer.from("partial\n"), lines, Buffer.from("tail\n")]))
    refreshNativeTerminalIfMapped(view.recordPath, job.sessionKey)
    const omitted = Number(/\noutput_omitted_bytes: (\d+)\n---\n/.exec(read())?.[1])
    expect(omitted).toBe(8 + 16)
    expect(read()).toContain(
      `---\n[Earlier output omitted: the first ${omitted} bytes are only in ${job.outputFile}]\n0123456789abcde\n`)
    expect(read().endsWith("0123456789abcde\ntail\n")).toBe(true)

    // A line too long to drop stays, cut.
    fs.writeFileSync(job.outputFile, `${"x".repeat(limit + 10)}\n`)
    refreshNativeTerminalIfMapped(view.recordPath, job.sessionKey)
    expect(read()).toContain("output_omitted_bytes: 11\n")
    expect(read().endsWith("x\n")).toBe(true)
  }))

  describe("after the OpenCode server that ran the job stopped", () => {
    const note = '<background-result kind="shell" id="sh_failures" state="completed" command="true">\ndone\n</background-result>'
    async function withProcess(run: (pid: number, stop: () => Promise<void>) => Promise<void>): Promise<void> {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" })
      const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()))
      const stop = async () => { child.kill("SIGKILL"); await exited }
      try { await run(child.pid!, stop) } finally { await stop() }
    }
    /** The next server's copy of the session, and its record as a read shows it. */
    function restart(job: { sessionKey: string }, change: (view: Record<string, any>) => void = () => {}): () => string {
      const saved = JSON.parse(encodeShellCompletions(job.sessionKey)!)
      change(saved.watches[0].view)
      resetNativeShellViews()
      resetShellCompletionsForTests()
      restoreShellCompletions(job.sessionKey, JSON.stringify(saved))
      const { recordPath } = saved.watches[0].view
      return () => {
        expect(refreshNativeTerminalIfMapped(recordPath, job.sessionKey)).toBe("owned")
        return fs.readFileSync(recordPath, "utf8")
      }
    }
    async function withTracked(run: (job: { sessionKey: string; hostShellId: string }, shellId: number, pid: number, stop: () => Promise<void>) => Promise<void>) {
      await withProcess((pid, stop) => new Promise<void>((resolve, reject) => {
        const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-lost-"))
        fs.writeFileSync(path.join(root, "output"), "partial\n")
        const job = { sessionKey: "failures", hostShellId: "sh_failures", outputFile: path.join(root, "output"), command: "true", workingDirectory: root, terminalsRoot: root, pid }
        const view = registerNativeBackgroundedShell(job)!
        trackNativeShellNotice({ sessionKey: job.sessionKey, shellId: view.shellId, command: view.command, hostShellId: job.hostShellId, view })
        run(job, view.shellId, pid, stop).then(resolve, reject).finally(() => fs.rmSync(root, { recursive: true, force: true }))
      }))
    }

    it("ends the record of a job that died with it, and still takes a later host result", () => withTracked(async (job, shellId, _pid, stop) => {
      // The job printed its last output when it started, 5 s before the restart.
      let started = 0
      const read = restart(job, (view) => {
        view.startedAt -= 5_000
        started = view.startedAt
        fs.utimesSync(view.outputFile, started / 1_000, started / 1_000)
      })
      expect(read()).toContain("status: running")
      await stop()
      const lost = read()
      expect(lost).toContain("status: aborted")
      const seen = /It was last seen running at (\S+) and was gone by (\S+)\.\]/.exec(lost)!
      expect(lost).toContain(`partial\n\n[The OpenCode server stopped before the command finished; its exit status is unknown. ${seen[0]}\n\n---\nexit_code: unknown\n`)
      const [lastSeen, goneBy] = [Date.parse(seen[1]!), Date.parse(seen[2]!)]
      // The read that found it running counts; the silent output alone said 0 ms.
      expect(lastSeen - started).toBeGreaterThanOrEqual(5_000)
      expect(goneBy).toBeGreaterThanOrEqual(lastSeen)
      expect(Number(/elapsed_ms: (\d+)/.exec(lost)![1])).toBe(lastSeen - started)
      expect(lost).toContain(`ended_at: ${seen[1]}\n`)
      // Later reads keep the same times.
      expect(read()).toBe(lost)
      markShellCompletionSeen(job.sessionKey, shellId)
      recordNativeShellExit(job.hostShellId, "exited", 0)
      expect(read()).toContain("status: succeeded")
      expect(filterHostBackgroundResultNotes(job.sessionKey, [note])).toEqual([note])
    }))

    it("leaves a job's end to the host while the server that started it runs", () => withTracked(async (job, _shellId, _pid, stop) => {
      await stop()
      const { view } = JSON.parse(encodeShellCompletions(job.sessionKey)!).watches[0]
      refreshNativeTerminalIfMapped(view.recordPath, job.sessionKey)
      expect(fs.readFileSync(view.recordPath, "utf8")).toContain("status: running")
    }))

    // PID reuse is detected through `ps -o etime`; Windows trusts the PID (`pidReusedSince`).
    it.skipIf(posixOnly)("does not take another process with the job's PID for the job", () => withTracked(async (job) => {
      // The process is seconds old; the job started an hour ago.
      expect(restart(job, (view) => { view.startedAt -= 3_600_000 })()).toContain("status: aborted")
    }))

    it("does not judge a PID that was never a process on this machine", () => withTracked(async (job, _shellId, _pid, stop) => {
      await stop()
      expect(restart(job, (view) => { delete view.localPid })()).toContain("status: running")
    }))
  })

  it("registers no view when the terminal record cannot be created", () => withJob((job) => {
    const open = spyOn(fs, "openSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    })
    try {
      expect(registerNativeBackgroundedShell(job)).toBeUndefined()
      expect(open).toHaveBeenCalledTimes(1)
    } finally {
      open.mockRestore()
    }
    expect(nativeShellView(path.join(job.terminalsRoot, `${nativeShellNumber(job.hostShellId)}.txt`))).toBeUndefined()
    expect(fs.readdirSync(job.terminalsRoot)).toEqual([])
  }))

  it("keeps the last complete record and no temporary file when a refresh fails", () => withJob((job) => {
    const view = registerNativeBackgroundedShell(job)!
    const before = fs.readFileSync(view.recordPath, "utf8")
    const rename = spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("EIO: i/o error, rename") })
    try {
      recordNativeShellExit(job.hostShellId, "exited", 0)
    } finally {
      rename.mockRestore()
    }
    expect(fs.readFileSync(view.recordPath, "utf8")).toBe(before)
    expect(fs.readdirSync(job.terminalsRoot)).toEqual([path.basename(view.recordPath)])
    expect(refreshNativeTerminalIfMapped(view.recordPath, job.sessionKey)).toBe("owned")
    expect(fs.readFileSync(view.recordPath, "utf8")).toContain("exit_code: 0")
  }))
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

  it("tracks a direct MCP shell call with background:true so AwaitShell finds its numeric id", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-mcp-bg-"))
    try {
      const outputFile = path.join(root, "sh_mcp01.out")
      fs.writeFileSync(outputFile, "1\n")
      const terminals = path.join(root, "terminals")
      fs.mkdirSync(terminals)
      const id = "cursor_mcp_bg"
      registerCursorShellCall(id, {
        mcp_shell: true,
        command: "sleep 9",
        working_directory: root,
        terminals_folder: terminals,
        session_key: "ses_mcp_bg",
      })
      const raw = [
        "Command moved to the background (shell ID: sh_mcp01).",
        "PID: 4321",
        `Output is streaming to: ${outputFile}`,
      ].join("\n")
      const shown = captureCursorShellResult(id, raw, {
        status: "running",
        shellID: "sh_mcp01",
        pid: 4321,
        fullOutputPath: outputFile,
      })
      const { outcome } = consumeCursorShellResult(id, raw)
      expect(outcome?.kind).toBe("backgrounded")
      const shellId = nativeShellNumber("sh_mcp01")
      if (outcome?.kind === "backgrounded") expect(outcome.shellId).toBe(shellId)
      expect(fs.existsSync(path.join(terminals, `${shellId}.txt`))).toBe(true)
      expect(shown).toContain("sh_mcp01")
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
    rememberAwaitShell("ses_stop", 3, "pending-wait", "run-1")
    const note = '<background-result kind="shell" id="shl_3" state="completed" command="sleep 1">\nx\n</background-result>'
    expect(filterHostBackgroundResultNotes("ses_stop", [note])).toEqual([])
    dropQueuedShellCompletions("ses_stop")
    expect(filterHostBackgroundResultNotes("ses_stop", [note])).toEqual([])
  })

  it("drops the notice for a native job already final at Stop while leaving a running job to the host", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "cursor-shell-native-"))
    try {
      const sessionKey = "stop_before_notice"
      const watched = ["sh_final", "sh_running"].map((hostShellId) => {
        const view = registerNativeBackgroundedShell({
          sessionKey, hostShellId, outputFile: path.join(root, hostShellId), command: "true",
          workingDirectory: root, terminalsRoot: root,
        })!
        trackNativeShellNotice({ sessionKey, shellId: view.shellId, command: view.command, hostShellId, view })
        return view
      })
      const [finished] = watched
      recordNativeShellExit(finished!.hostShellId, "killed", undefined)
      expect(fs.readFileSync(finished!.recordPath, "utf8")).toContain("status: aborted")
      expect(fs.readFileSync(finished!.recordPath, "utf8")).toContain("exit_code: unknown")
      dropQueuedShellCompletions(sessionKey)
      const notes = watched.map(({ hostShellId }) =>
        `<background-result kind="shell" id="${hostShellId}" state="cancelled" command="true">\nStopped\n</background-result>`)
      expect(filterHostBackgroundResultNotes(sessionKey, notes)).toEqual([notes[1]])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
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
    const saved = encodeShellCompletions("ses_seen")
    resetShellCompletionsForTests()
    expect(quietShellNotice("ses_seen", note)).toBeUndefined()
    restoreShellCompletions("ses_seen", saved)
    expect(quietShellNotice("ses_seen", note)).toBe("drop")
  })

  it("does not call a delivered notice settled, even when the model then reads the record", () => {
    trackNativeShellNotice({ sessionKey: "ses_delivered", shellId: 6, command: "echo", hostShellId: "shl_6" })
    const note = '<background-result kind="shell" id="shl_6" state="completed" command="echo">\nhi\n</background-result>'
    expect(filterHostBackgroundResultNotes("ses_delivered", [note])).toEqual([note])
    markShellCompletionSeen("ses_delivered", 6)
    expect(quietShellNotice("ses_delivered", note)).toBeUndefined()
  })
})
