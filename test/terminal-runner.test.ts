import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createManagedTerminal, releaseUnstartedTerminal, type ManagedTerminal } from "../src/terminal-runner.js"
import { runtimeExecMessages, runtimeLayout } from "../src/runtime-files.js"
import { decodeMessageSparse } from "../src/protocol/messages.js"
import { listProcesses } from "../scripts/lib/processes.js"
import { stopProcessesUsing } from "./process-cleanup.js"
import { SHELL_DEADLINE_MS } from "./short-timers.js"
import { posixOnly } from "./platform.js"
import { CURSOR_TIMEOUT_BACKGROUND, captureCursorShellResult, consumeCursorShellResult, registerCursorShellCall, resetCursorShellCalls } from "../src/shell-timeout.js"
import { waitUntil } from "./wait-until.js"

let root: string
const jobs: ManagedTerminal[] = []
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-terminal-test-")); runtimeLayout(root, true) })
afterEach(async () => {
  // A cleanup that outlives its hook timeout must not remove the next test's root.
  const dir = root
  for (const job of jobs.splice(0)) {
    if (fs.existsSync(path.join(job.directory, "done"))) continue
    let supervisor: number
    try { supervisor = Number(fs.readFileSync(path.join(job.directory, "ready"), "utf8")) } catch { continue /* never started: no record will finish */ }
    try { process.kill(supervisor, "SIGTERM") } catch { continue /* already stopped */ }
    await waitDone(job).catch(() => {})
  }
  // A launcher that had not written `ready` yet, or a collector finishing after
  // `done`, still writes into the job directory: removing the root first lets
  // it recreate the files.
  const jobsDir = path.join(dir, "terminals", ".jobs")
  if (fs.existsSync(jobsDir) && fs.readdirSync(jobsDir, { withFileTypes: true }).some(entry => entry.isDirectory())) {
    await stopProcessesUsing(dir)
  }
  resetCursorShellCalls()
  fs.rmSync(dir, { recursive: true, force: true })
})

function job(command: string, overrides: Record<string, unknown> = {}) {
  const terminal = createManagedTerminal({ command, workingDirectory: root, timeoutMs: 2000, timeoutBehavior: CURSOR_TIMEOUT_BACKGROUND, ...overrides }, root)
  jobs.push(terminal)
  return terminal
}
async function launch(terminal: ManagedTerminal, shell = "/bin/sh", env = process.env) {
  const proc = Bun.spawn([shell, "-c", terminal.command], { env, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code }
}
/**
 * Run the launcher as the leader of its own process group, as both OpenCode majors run a shell
 * command, so a test can signal that group the way the host does.
 */
function launchAsGroupLeader(terminal: ManagedTerminal, shell = "/bin/sh", env = process.env) {
  const child = spawn(shell, ["-c", terminal.command], { detached: true, stdio: ["ignore", "pipe", "pipe"], env })
  let stdout = ""
  child.stdout!.on("data", (chunk: Buffer) => { stdout += chunk.toString() })
  child.stderr!.resume()
  const exited = new Promise<{ stdout: string; code: number | null }>((resolve) => {
    child.on("close", (code) => resolve({ stdout, code }))
  })
  return { pid: child.pid!, exited, output: () => stdout }
}
/** Signal a process group, which may already be empty. */
function signalGroup(pgid: number, signal: NodeJS.Signals) {
  try { process.kill(-pgid, signal) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH" && (error as NodeJS.ErrnoException).code !== "EPERM") throw error
  }
}
const processesFor = (terminal: ManagedTerminal) =>
  listProcesses().filter(entry => entry.command.includes(terminal.directory)).map(entry => `${entry.pid} ${entry.command}`)
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
function trackSupervisorNap(terminal: ManagedTerminal) {
  const runner = path.join(terminal.directory, "runner.sh")
  const script = fs.readFileSync(runner, "utf8")
  const anchor = 'napper=$!\n'
  expect(script.split(anchor)).toHaveLength(2)
  fs.writeFileSync(runner, script.replace(anchor, `${anchor}  [ "$1" = 0.1 ] || printf '%s\\n' "$napper" >"$job/test-nap"\n`))
  return async () => {
    const file = path.join(terminal.directory, "test-nap")
    await waitUntil(() => fs.existsSync(file) && fs.statSync(file).size > 0)
    return Number(fs.readFileSync(file, "utf8"))
  }
}
async function waitDone(terminal: ManagedTerminal) {
  await waitUntil(() => fs.existsSync(path.join(terminal.directory, "done"))).catch((error: Error) => {
    throw new Error(`terminal did not finish: ${fs.readFileSync(path.join(terminal.directory, "launcher.log"), "utf8")}`, { cause: error })
  })
  return fs.readFileSync(terminal.file, "utf8")
}

describe.skipIf(posixOnly)("managed terminal supervisor", () => {
  it("reaps a deadline sleep when TERM arrives before its PID assignment", async () => {
    const terminal = job("true", { timeoutMs: 30_000 })
    // Force the signal into the actual generated deadline's fork/assignment
    // gap. The extra shell targets its real parent, including under dash.
    terminal.command = terminal.command.replace('sleep "$1" &',
      'sleep "$1" &\n    printf "%s\\n" "$!" >"$cursor_job/timer-child-$1"\n    sh -c \'kill -TERM "$PPID"\'\n')
      .replace('cursor_timer=$!', 'cursor_timer=$!\n  while [ ! -f "$cursor_job/timer-child-$1" ]; do sleep 0.01; done')
    const timerPids: number[] = []
    try {
      await launch(terminal)
      for (const seconds of [10, 30]) {
        const file = path.join(terminal.directory, `timer-child-${seconds}`)
        expect(fs.existsSync(file)).toBe(true)
        timerPids.push(Number(fs.readFileSync(file, "utf8")))
      }
      await waitUntil(() => timerPids.every(pid => !alive(pid)), 5000)
    } finally {
      for (const pid of timerPids) if (alive(pid)) process.kill(pid, "SIGKILL")
    }
  })

  it("stops deadline sleeps at once even when TERM cannot reach them", async () => {
    // A TERM that reaches a just-forked sleep before it execs is swallowed by
    // the trap it inherited, exactly as if the sleep ignored TERM.
    const bin = fs.mkdtempSync(path.join(root, "bin-"))
    fs.writeFileSync(path.join(bin, "sleep"), [
      "#!/bin/sh",
      "trap '' TERM",
      `case "$1" in 10|30|60) printf '%s\\n' "$$" >${JSON.stringify(root)}/deadline-"$1".pid ;; esac`,
      `exec ${JSON.stringify(Bun.which("sleep"))} "$@"`,
      "",
    ].join("\n"), { mode: 0o755 })
    const terminal = job("while [ ! -s deadline-30.pid ] || [ ! -s deadline-60.pid ]; do sleep 0.01; done", { timeoutMs: 30_000, hardTimeoutMs: 60_000 })
    const runner = path.join(terminal.directory, "runner.sh")
    const script = fs.readFileSync(runner, "utf8")
    const ready = `printf '%s\\n' "$supervisor" >"$job/ready"`
    expect(script.split(ready)).toHaveLength(2)
    fs.writeFileSync(runner, script.replace(ready, `while [ ! -s deadline-10.pid ]; do sleep 0.01; done\n${ready}`))
    const deadlines = () => [10, 30, 60].flatMap(seconds => {
      const file = path.join(root, `deadline-${seconds}.pid`)
      return fs.existsSync(file) ? [Number(fs.readFileSync(file, "utf8"))].filter(pid => pid > 1) : []
    })
    try {
      const started = Date.now()
      const launched = await launch(terminal, "/bin/sh", { ...process.env, PATH: `${bin}:${process.env.PATH}` })
      expect(launched.stdout).toBe("\n__CURSOR_SHELL_EXIT__0\n")
      expect(Date.now() - started).toBeLessThan(5000)
      expect(await waitDone(terminal)).toContain("exit_code: 0")
      const pids = deadlines()
      expect(pids).toHaveLength(3)
      await waitUntil(() => pids.every(pid => !alive(pid)), 5000)
    } finally {
      for (const pid of deadlines()) if (alive(pid)) process.kill(pid, "SIGKILL")
    }
  }, 15_000)

  it("releases an unstarted job even when its terminal record or index is already missing", () => {
    for (const missing of ["record", "index", "both"] as const) {
      const terminal = createManagedTerminal({ command: "true", workingDirectory: root, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true }, root)
      const index = path.join(root, "terminals", ".jobs", `${terminal.shellId}.json`)
      if (missing !== "index") fs.unlinkSync(terminal.file)
      if (missing !== "record") fs.unlinkSync(index)
      releaseUnstartedTerminal(terminal.directory)
      expect(fs.existsSync(terminal.file)).toBe(false)
      expect(fs.existsSync(index)).toBe(false)
      expect(fs.existsSync(terminal.directory)).toBe(false)
      releaseUnstartedTerminal(terminal.directory)
    }
  })

  it.each(["cancel", "timeout"])("uses setsid without bash for prompt %s cancellation", async kind => {
    if (!Bun.which("setsid")) return
    const bin = path.join(root, "bin")
    fs.mkdirSync(bin)
    for (const name of ["sh", "setsid", "date", "mkdir", "rmdir", "mkfifo", "nohup", "cat", "wc", "sleep", "tr", "rm", "tail", "head"]) {
      const executable = Bun.which(name)
      if (executable) fs.symlinkSync(executable, path.join(bin, name))
    }
    const terminal = job("sleep 30 & echo $! > child.pid; wait", {
      backgroundSpawn: true, shellPath: "/bin/sh", ...(kind === "timeout" ? { hardTimeoutMs: SHELL_DEADLINE_MS } : {}),
    })
    const launched = await launch(terminal, "/bin/sh", { ...process.env, PATH: bin })
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
    await waitUntil(() => fs.existsSync(path.join(root, "child.pid")))
    if (kind === "cancel") process.kill(supervisor, "SIGTERM")
    await waitUntil(() => fs.existsSync(path.join(terminal.directory, "done")))
    expect(await waitDone(terminal)).toContain("status: aborted")
    expect(alive(Number(fs.readFileSync(path.join(root, "child.pid"), "utf8")))).toBe(false)
  }, 15_000)

  it("retries a terminal id when reserving the file collides", () => {
    const openSync = fs.openSync
    let collided = false
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      const target = String(args[0])
      if (!collided && target.includes(`${path.sep}terminals${path.sep}`) && target.endsWith(".txt")) {
        collided = true
        const error = new Error("exists") as NodeJS.ErrnoException
        error.code = "EEXIST"
        throw error
      }
      return openSync(...args)
    }) as typeof fs.openSync
    try {
      const terminal = createManagedTerminal({ command: "true", workingDirectory: root, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true }, root)
      releaseUnstartedTerminal(terminal.directory)
      expect(collided).toBe(true)
      expect(fs.existsSync(terminal.file)).toBe(false)
    } finally { fs.openSync = openSync }
  })

  it("removes the reservation when terminal setup fails", () => {
    const writeFileSync = fs.writeFileSync
    fs.writeFileSync = ((file, data, options) => {
      if (String(file).endsWith(`${path.sep}owner.json`)) throw new Error("owner failed")
      return writeFileSync(file, data, options)
    }) as typeof fs.writeFileSync
    try {
      expect(() => createManagedTerminal({ command: "true", workingDirectory: root, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true }, root)).toThrow("owner failed")
    } finally { fs.writeFileSync = writeFileSync }
    expect(fs.readdirSync(path.join(root, "terminals")).filter(file => file.endsWith(".txt"))).toHaveLength(0)
    expect(fs.readdirSync(path.join(root, "terminals", ".jobs"))).toHaveLength(0)
  })

  it("reaps the hard-timeout sleep when the watchdog shell is signaled", async () => {
    const seconds = 47
    const terminal = createManagedTerminal({
      command: "true", workingDirectory: root, timeoutMs: 0, timeoutBehavior: 0,
      backgroundSpawn: true, hardTimeoutMs: seconds * 1000,
    }, root)
    const runner = fs.readFileSync(path.join(terminal.directory, "runner.sh"), "utf8")
    const open = runner.indexOf('(\n    cursor_nap=""')
    const close = runner.indexOf("watchdog=$!", open)
    expect(open).toBeGreaterThan(-1)
    const block = runner.slice(open, close)
    const before = new Set(listProcesses().filter(entry => entry.command.includes(`sleep ${seconds}`)).map(entry => entry.pid))
    const proc = Bun.spawn(["/bin/sh", "-c", [
      `job=${JSON.stringify(terminal.directory)}`,
      "hard_seconds=47",
      "supervisor=1",
      "exec 4>/dev/null",
      block,
      "watchdog=$!",
      "sleep 0.3",
      'kill -TERM "$watchdog" 2>/dev/null || true',
      'wait "$watchdog" 2>/dev/null || true',
    ].join("\n")], { stdout: "pipe", stderr: "pipe" })
    const stderr = await new Response(proc.stderr).text()
    expect(await proc.exited).toBe(0)
    expect(stderr).toBe("")
    const leaked = () => listProcesses().filter(entry => entry.command.includes(`sleep ${seconds}`) && !before.has(entry.pid))
    await waitUntil(() => leaked().length === 0, 5000)
    expect(fs.existsSync(path.join(terminal.directory, "timedout"))).toBe(false)
    releaseUnstartedTerminal(terminal.directory)
  })

  // A helper forked moments before the supervisor stops it can receive that
  // TERM before resetting the supervisor's trap, which discards it.
  it.each([
    ["header updater", "(\n  while ", "(\n  trap '' TERM\n  while "],
    ["hard-timeout watchdog", '(\n    cursor_nap=""', "(\n    trap '' TERM; sleep 1\n    cursor_nap=\"\""],
  ])("finishes the record when the %s misses its stop signal", async (_name, start, missed) => {
    const terminal = job("true", { timeoutMs: 5000, hardTimeoutMs: 30_000 })
    const runner = path.join(terminal.directory, "runner.sh")
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(start)).toHaveLength(2)
    fs.writeFileSync(runner, script.replace(start, missed))
    expect((await launch(terminal)).stdout).toBe("\n__CURSOR_SHELL_EXIT__0\n")
    expect(await waitDone(terminal)).toContain("exit_code: 0")
  }, 15_000)
  it("leaves an explicitly detached daemon alive after an ordinary Shell exits", async () => {
    const terminal = job("nohup sleep 30 >daemon.log 2>&1 & echo $! > daemon.pid; printf started")
    let daemon = 0
    try {
      expect((await launch(terminal)).stdout).toContain("started")
      daemon = Number(fs.readFileSync(path.join(root, "daemon.pid"), "utf8"))
      await waitDone(terminal)
      await Bun.sleep(3500)
      expect(alive(daemon)).toBe(true)
      await waitUntil(() => processesFor(terminal).length === 0)
    } finally { if (daemon && alive(daemon)) process.kill(daemon, "SIGKILL") }
  }, 15_000)

  it.each(["bash", "zsh"])("runs shell-specific syntax in the selected %s payload shell", async name => {
    const shellPath = Bun.which(name)
    if (!shellPath) return
    const command = name === "bash" ? 'items=(one two); printf "%s" "${items[1]}"' : 'items=(one two); print -r -- ${items[2]}'
    const terminal = job(command, { shellPath })
    expect((await launch(terminal)).stdout).toContain("two")
    expect(await waitDone(terminal)).toContain("exit_code: 0")
  })

  it("keeps aborted output readable when the collector and supervisor are terminated together", async () => {
    const terminal = job("printf preserved; sleep 30", { backgroundSpawn: true })
    const launched = await launch(terminal)
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
    await waitUntil(() => fs.readFileSync(terminal.file, "utf8").includes("---\npreserved"))
    const collector = processesFor(terminal).find(line => line.includes("collector.cjs"))
    expect(collector).toBeDefined()
    process.kill(Number(collector!.trim().split(/\s+/)[0]), "SIGTERM")
    process.kill(supervisor, "SIGTERM")
    expect(await waitDone(terminal)).toContain("exit_code: 143")
    const frames = await runtimeExecMessages({ id: 2, read_args: { path: terminal.file } }, { env: { project_folder: root } }, true)
    const read = decodeMessageSparse<any>("AgentClientMessage", frames![0]!).exec_client_message.read_result.success
    expect(read.content).toContain("preserved")
    expect(read.content).toContain("status: aborted")
  }, 15_000)

  it("does not infer storage failure from a collector exiting 1 during native cancellation", async () => {
    const terminal = job("printf preserved; sleep 30", { backgroundSpawn: true })
    // A native runtime can report teardown as a low nonzero exit. Exercise
    // that real exit without introducing an I/O error or printing metadata.
    fs.writeFileSync(path.join(terminal.directory, "collector.cjs"), `
const fs = require("node:fs")
const [, terminal] = process.argv.slice(2)
process.on("SIGTERM", () => process.exit(1))
const fd = fs.openSync(terminal, "a")
process.stdin.on("data", chunk => fs.writeSync(fd, chunk))
`)
    const launched = await launch(terminal)
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
    await waitUntil(() => fs.readFileSync(terminal.file, "utf8").includes("---\npreserved"))
    const collector = processesFor(terminal).find(line => line.includes("collector.cjs"))
    expect(collector).toBeDefined()
    process.kill(Number(collector!.trim().split(/\s+/)[0]), "SIGTERM")
    process.kill(supervisor, "SIGTERM")
    const record = await waitDone(terminal)
    expect(record).toContain("exit_code: 143")
    expect(record).toContain("preserved")
    expect(record).not.toContain("output_storage_failed: true")
  }, 15_000)

  it("reports lost output when the collector dies while the command still runs", async () => {
    const terminal = job("printf before; sleep 1; printf %s%s af ter", { backgroundSpawn: true })
    await launch(terminal)
    await waitUntil(() => fs.readFileSync(terminal.file, "utf8").includes("---\nbefore"))
    const collector = processesFor(terminal).find(line => line.includes("collector.cjs"))
    expect(collector).toBeDefined()
    process.kill(Number(collector!.trim().split(/\s+/)[0]), "SIGKILL")
    const record = await waitDone(terminal)
    expect(record).toContain("output_storage_failed: true")
    expect(record).not.toContain("after")
  }, 15_000)

  it.each(["/bin/sh", "/bin/bash", "/bin/zsh"])("preserves a nonzero foreground-window exit under %s", async shell => {
    if (!fs.existsSync(shell)) return
    const terminal = job("printf done; exit 7")
    const launched = await launch(terminal, shell)
    expect(launched.stdout).toBe("done\n__CURSOR_SHELL_EXIT__7\n")
    expect(launched.code).toBe(7)
    const record = await waitDone(terminal)
    expect(record).toContain('status: failed')
    expect(record).toContain('exit_code: 7')
    expect(record).toContain('cwd: ' + JSON.stringify(root))
    expect(record).toContain('command: "printf done; exit 7"')
  })

  it.each([
    ["true", 0],
    ["false", 1],
    ["cursor-no-such-command-xyz", 127],
  ] as const)("exits the launcher with the status of %s so the host records it", async (command, code) => {
    const terminal = job(command)
    const launched = await launch(terminal)
    expect(launched.code).toBe(code)
    expect(launched.stdout).toEndWith(`\n__CURSOR_SHELL_EXIT__${code}\n`)
    const id = `cursor_exit_${code}`
    registerCursorShellCall(id, { shell_stream: true, command, working_directory: root, timeout_ms: 2000, timeout_behavior: CURSOR_TIMEOUT_BACKGROUND })
    const clean = captureCursorShellResult(id, launched.stdout, { exit: launched.code })
    expect(clean).not.toContain("__CURSOR_SHELL_EXIT__")
    if (code === 127) expect(clean).toContain("cursor-no-such-command-xyz")
    expect(consumeCursorShellResult(id, clean).outcome).toEqual({ kind: "exit", code })
    expect(await waitDone(terminal)).toContain(`exit_code: ${code}`)
  })

  const publish = `printf '%s\\n' "$code" >"$job/done"`
  const invalid = "done\nTerminal record has no valid exit status\n\n__CURSOR_SHELL_EXIT__1\n"
  it.each([
    ["filled late", `: >"$job/done"; sleep 1; ${publish}`, "done\n__CURSOR_SHELL_EXIT__7\n", 7],
    ["malformed", `printf 'lost\\n' >"$job/done"`, invalid, 1],
    ["out of range", `printf '256\\n' >"$job/done"`, invalid, 1],
    ["overflow", `printf '999999999999999999999999\\n' >"$job/done"`, invalid, 1],
    ["never filled", `: >"$job/done"; exit 0`, invalid, 1],
  ] as const)("reads a %s exit status only once it is complete and valid", async (_, replacement, stdout, code) => {
    const terminal = job("printf done; exit 7")
    const runner = path.join(terminal.directory, "runner.sh")
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(publish)).toHaveLength(2)
    fs.writeFileSync(runner, script.replace(publish, replacement))
    expect(await launch(terminal)).toMatchObject({ stdout, code })
  }, 15_000)

  it("initializes explicit background records before returning a distinct shell id and pid", async () => {
    const terminal = job("sleep 0.5; printf later", { backgroundSpawn: true })
    const launched = await launch(terminal)
    const marker = /__CURSOR_BACKGROUND_SHELL__(\d+):(\d+):/.exec(launched.stdout)!
    expect(Number(marker[1])).toBe(terminal.shellId)
    expect(Number(marker[2])).toBeGreaterThan(0)
    expect(fs.readFileSync(terminal.file, "utf8")).toContain("status: running")
    const record = await waitDone(terminal)
    expect(record).toContain("later")
    expect(record).toContain("exit_code: 0")
    registerCursorShellCall("cursor_bg", { background_shell_spawn: true, command: "sleep 0.5; printf later", working_directory: root })
    const clean = captureCursorShellResult("cursor_bg", launched.stdout)
    expect(consumeCursorShellResult("cursor_bg", clean).outcome).toMatchObject({ kind: "backgrounded", shellId: terminal.shellId, pid: Number(marker[2]) })
  })

  it("reports a spawn that finished before the launcher looked as a running handle, not an exit", async () => {
    const terminal = job("printf quick", { backgroundSpawn: true })
    const launched = await launch(terminal)
    expect(launched.code).toBe(0)
    expect(launched.stdout).toMatch(new RegExp(`__CURSOR_BACKGROUND_SHELL__${terminal.shellId}:\\d+:`))
    expect(launched.stdout).not.toContain("__CURSOR_SHELL_EXIT__")
    registerCursorShellCall("cursor_quick", { background_shell_spawn: true, command: "printf quick", working_directory: root })
    captureCursorShellResult("cursor_quick", launched.stdout)
    expect(consumeCursorShellResult("cursor_quick", launched.stdout).outcome).toMatchObject({ kind: "backgrounded", shellId: terminal.shellId })
    expect(await waitDone(terminal)).toContain("quick")
  })

  it("ends the soft-background window on its own clock, not a poll count", async () => {
    const terminal = job("sleep 5", { timeoutMs: 1500 })
    const started = Date.now()
    const launched = await launch(terminal)
    const elapsed = Date.now() - started
    expect(launched.stdout).toContain("__CURSOR_SHELL_BACKGROUND__")
    expect(elapsed).toBeGreaterThanOrEqual(1500)
    // `cursor_deadline` is one sleep; under CPU starvation that sleep overruns
    // well past the 1 s slack a 2500 ms ceiling left (seen at 2576–4515 ms).
    expect(elapsed).toBeLessThan(8000)
  }, 15_000)

  it("keeps a finalized record footer out of output before the done marker is published", async () => {
    const terminal = job("printf before", { timeoutMs: 300 })
    const runner = path.join(terminal.directory, "runner.sh")
    const original = fs.readFileSync(runner, "utf8")
    const marker = `printf '%s\\n' "$code" >"$job/done"`
    expect(original).toContain(marker)
    // Publish readiness only after the complete footer, and keep done absent
    // until the launcher has sampled that record. Polls impose no race timing.
    fs.writeFileSync(runner, original.replace(marker, [
      ': >"$job/test-footer-ready"',
      'while [ ! -f "$job/test-output-sampled" ]; do sleep 0.01; done',
      marker,
    ].join("\n")))
    const sample = '  cursor_output=$(( $(wc -c <"$cursor_terminal") - cursor_header ))'
    expect(terminal.command.split(sample)).toHaveLength(3)
    terminal.command = terminal.command.replaceAll(sample, [
      '  while [ ! -f "$cursor_job/test-footer-ready" ]; do sleep 0.01; done',
      '  if [ -f "$cursor_job/done" ]; then exit 1; fi',
      sample,
      `  printf '%s\\n' "$cursor_output" >"$cursor_job/test-output-sampled"`,
    ].join("\n"))
    const launched = await launch(terminal)
    expect(launched.code).toBe(0)
    // Prove the sampled size includes footer bytes, so an unfixed launcher
    // cannot pass merely because it reached the file before finalization.
    const sampledBytes = Number(fs.readFileSync(path.join(terminal.directory, "test-output-sampled"), "utf8"))
    const outputBytes = Number(fs.readFileSync(path.join(terminal.directory, "output-bytes"), "utf8"))
    expect(sampledBytes).toBeGreaterThan(outputBytes)
    expect(launched.stdout).toMatch(/^before\n__CURSOR_SHELL_BACKGROUND__/)
    expect(launched.stdout).not.toContain("exit_code:")
    expect(launched.stdout).not.toContain("ended_at:")
    expect(await waitDone(terminal)).toContain("exit_code: 0")
  })

  it("keeps output written after a soft handoff out of its result when the command finishes during the launcher's read", async () => {
    const sampled = path.join(root, "test-output-sampled")
    const terminal = job(`printf before; while [ ! -f '${sampled}' ]; do sleep 0.01; done; printf late`, { timeoutMs: 300 })
    const sample = '  cursor_output=$(( $(wc -c <"$cursor_terminal") - cursor_header ))'
    expect(terminal.command.split(sample)).toHaveLength(3)
    // The launcher samples only once the collector has stored "before", the
    // command writes "late" only after that sample, and the launcher reads the
    // final output bound only after the supervisor has published it. Polls
    // impose no race timing.
    terminal.command = terminal.command.replaceAll(sample, [
      `  while [ $(( $(wc -c <"$cursor_terminal") - cursor_header )) -lt ${"before".length} ]; do sleep 0.01; done`,
      sample,
      `  printf '%s\\n' "$cursor_output" >'${sampled}'`,
      // Opening output-bytes creates it before printf writes the bound. done
      // is published afterward, so it proves the bound is ready to read.
      '  while [ ! -f "$cursor_job/done" ]; do sleep 0.01; done',
    ].join("\n"))
    const launched = await launch(terminal)
    expect(launched.code).toBe(0)
    // Prove the bound grew past the sample, so an unfixed launcher cannot pass
    // merely because the command finished before the sample.
    expect(Number(fs.readFileSync(sampled, "utf8"))).toBe("before".length)
    expect(Number(fs.readFileSync(path.join(terminal.directory, "output-bytes"), "utf8"))).toBe("beforelate".length)
    expect(launched.stdout).toMatch(/^before\n__CURSOR_SHELL_BACKGROUND__/)
    expect(launched.stdout).not.toContain("late")
    expect(await waitDone(terminal)).toContain("exit_code: 0")
  })

  it("reports a hard timeout as a timeout when its command is still being stopped at the window's end", async () => {
    const windowMs = SHELL_DEADLINE_MS + 700
    const terminal = job("printf before; trap '' TERM; exec sleep 30", { timeoutMs: windowMs, hardTimeoutMs: SHELL_DEADLINE_MS })
    const started = Date.now()
    const { stdout, code } = await launch(terminal)
    expect(stdout).toBe(`before\n__CURSOR_SHELL_TIMEOUT__${SHELL_DEADLINE_MS}\n`)
    expect(code).toBe(124)
    // TERM grace plus drain fit the settle bound, so the result comes from the
    // finished record rather than the still-stopping path.
    expect(fs.existsSync(path.join(terminal.directory, "settle-expired"))).toBe(false)
    expect(Date.now() - started).toBeLessThan(12_000)
    registerCursorShellCall("cursor_stubborn", { shell_stream: true, command: "stubborn", working_directory: root, timeout_ms: windowMs, timeout_behavior: CURSOR_TIMEOUT_BACKGROUND, hard_timeout_ms: SHELL_DEADLINE_MS })
    captureCursorShellResult("cursor_stubborn", stdout)
    expect(consumeCursorShellResult("cursor_stubborn", stdout).outcome).toEqual({ kind: "timeout", timeoutMs: SHELL_DEADLINE_MS })
    expect(await waitDone(terminal)).toContain("status: aborted")
  }, 20_000)

  it("reports a timeout when the supervisor dies after the hard deadline", async () => {
    const terminal = job("trap '' TERM; exec sleep 30", { timeoutMs: 10_000, hardTimeoutMs: SHELL_DEADLINE_MS })
    const launched = launch(terminal)
    await waitUntil(() => fs.existsSync(path.join(terminal.directory, "timedout")))
    process.kill(Number(fs.readFileSync(path.join(terminal.directory, "ready"), "utf8")), "SIGKILL")
    expect(await launched).toMatchObject({ stdout: `\n__CURSOR_SHELL_TIMEOUT__${SHELL_DEADLINE_MS}\n`, code: 124 })
    jobs.pop()
  }, 15_000)

  it.each(["sh", "dash"])("keeps the group shell's job notices out of a signalled command's output when sh is %s", async name => {
    const groupShell = Bun.which(name)
    const payloadShell = Bun.which("bash")
    if (!groupShell || !payloadShell) return
    const bin = fs.mkdtempSync(path.join(root, "bin-"))
    fs.symlinkSync(groupShell, path.join(bin, "sh"))
    const terminal = job("printf before; kill -TERM $$", { shellPath: payloadShell })
    const launched = await launch(terminal, "/bin/sh", { ...process.env, PATH: `${bin}:${process.env.PATH}` })
    expect(launched.stdout).toBe("before\n__CURSOR_SHELL_EXIT__143\n")
    expect(launched.code).toBe(143)
    expect(fs.readFileSync(terminal.file, "utf8")).not.toContain("Terminated")
  })

  it("waits for the record of a command that stops promptly at its hard timeout", async () => {
    const terminal = job("printf before; exec sleep 30", { timeoutMs: 6000, hardTimeoutMs: SHELL_DEADLINE_MS })
    const started = Date.now()
    expect((await launch(terminal)).stdout).toBe(`before\n__CURSOR_SHELL_TIMEOUT__${SHELL_DEADLINE_MS}\n`)
    // Before the three-second grace of a command that does not stop.
    expect(Date.now() - started).toBeLessThan(SHELL_DEADLINE_MS + 2900)
    expect(await waitDone(terminal)).toContain("exit_code: 143")
  })

  it("waits for a long-running command without forking a sleep many times per second", async () => {
    const terminal = job("sleep 4", { backgroundSpawn: true })
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec((await launch(terminal)).stdout)![1])
    const naps = new Set<string>()
    const end = Date.now() + 2000
    while (Date.now() < end) {
      for (const entry of listProcesses()) {
        if (entry.ppid === supervisor && entry.command.split(" ")[0]!.endsWith("sleep")) naps.add(String(entry.pid))
      }
      await Bun.sleep(20)
    }
    expect(naps.size).toBeLessThanOrEqual(4)
    expect(await waitDone(terminal)).toContain("exit_code: 0")
  }, 15_000)

  it("runs no program while a command runs when bash 4.2+ supervises it", async () => {
    const bash = Bun.which("bash")
    if (!bash) return
    const version = Bun.spawnSync([bash, "-c", "echo $(( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] ))"]).stdout.toString()
    if (Number(version) < 402) return
    // Every program the supervisor runs by name logs itself first.
    const bin = fs.mkdtempSync(path.join(root, "bin-"))
    const log = path.join(root, "programs.log")
    for (const name of ["sleep", "date", "cat", "wc", "tr", "rm", "mkfifo", "setsid", "head", "tail", "ps"]) {
      const real = Bun.which(name)
      if (real) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >>${JSON.stringify(log)}\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 })
    }
    const terminal = job(`${JSON.stringify(Bun.which("sleep"))} 6`, { backgroundSpawn: true })
    const readNap = trackSupervisorNap(terminal)
    await launch(terminal, "/bin/sh", { ...process.env, PATH: `${bin}:${process.env.PATH}` })
    const programs = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
    // Wait for the first idle nap without requiring an external sleep. The
    // payload's own start reads its command in a background child, which can
    // run after that nap under load; it is not the supervisor's.
    await readNap()
    await waitUntil(() => programs().some((line) => /^cat .*\/command\.sh$/.test(line)))
    const settled = programs().length
    await Bun.sleep(3000)
    expect(programs().slice(settled)).toEqual([])
    const record = fs.readFileSync(terminal.file, "utf8")
    expect(Number(/running_for_ms: (\d+)/.exec(record)![1])).toBeGreaterThanOrEqual(2000)
    expect(await waitDone(terminal)).toContain("exit_code: 0")
  }, 20_000)

  it("wakes the supervisor's nap but leaves a PID it no longer owns alone", async () => {
    if (!fs.existsSync("/proc/self/stat")) return
    const terminal = createManagedTerminal({ command: "true", workingDirectory: root, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true }, root)
    const runner = fs.readFileSync(path.join(terminal.directory, "runner.sh"), "utf8")
    const isChild = /\nis_supervisor_child\(\) \{\n[\s\S]*?\n\}\n/.exec(runner)![0]
    const wake = /\nwake\(\) \{\n[\s\S]*?\n\}\n/.exec(runner)![0]
    const stranger = Bun.spawn(["sleep", "30"])
    try {
      const proc = Bun.spawn(["/bin/sh", "-c", [
        "supervisor=$$", isChild, wake,
        `napper=${stranger.pid}; wake`,
        `sh -c 'printf "%s\\n" "nap ) worker" >/proc/self/comm; : >"$1"; kill -STOP "$$"' sh ${JSON.stringify(path.join(root, "nap-ready"))} & napper=$!`,
        `while [ ! -f ${JSON.stringify(path.join(root, "nap-ready"))} ]; do sleep 0.01; done`,
        'wake; sleep 0.1; if kill -0 "$napper" 2>/dev/null; then kill -KILL "$napper"; wait "$napper"; echo unwoken; else wait "$napper"; echo "own=$?"; fi',
      ].join("\n")], { stdout: "pipe", stderr: "pipe" })
      expect((await new Response(proc.stdout).text()).trim()).toBe("own=137")
      expect(await proc.exited).toBe(0)
      expect(alive(stranger.pid)).toBe(true)
    } finally {
      stranger.kill("SIGKILL")
      releaseUnstartedTerminal(terminal.directory)
    }
  })

  // The payload waits for the injected gap and the gap ends only after the
  // supervisor has handled the payload's exit signal.
  it.each([
    ["before the nap checks the command again", 'napper=$!\n', (gap: string) => `napper=$!\n  ${gap}\n`],
    ["after that check", 'if "$2"; then wait "$napper"', (gap: string) => `if "$2"; then ${gap}; wait "$napper"`],
  ])("finishes a command that exits just %s, before the long nap's wait", async (_name, anchor, gapped) => {
    const terminal = job("while [ ! -f test-nap-gap ]; do sleep 0.01; done", { backgroundSpawn: true })
    const runner = path.join(terminal.directory, "runner.sh")
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(anchor)).toHaveLength(2)
    const signal = "trap wake USR1"
    expect(script.split(signal)).toHaveLength(2)
    const held = script.replace(signal, `trap 'wake; if [ -f "$job/command-exit" ]; then : >"$job/test-notified"; fi' USR1`)
      .replace(anchor, gapped('[ "$1" = 0.1 ] || { : >"$workdir/test-nap-gap"; while [ ! -f "$job/test-notified" ]; do sleep 0.01; done; }'))
    fs.writeFileSync(runner, held)
    const started = Date.now()
    await launch(terminal)
    expect(await waitDone(terminal)).toContain("exit_code: 0")
    expect(Date.now() - started).toBeLessThan(6000)
  }, 15_000)

  it("soft-hands off to the same terminal and captures descendant output without losing the exit code", async () => {
    const terminal = job("(sleep 0.5; printf tail) & printf front; exit 3", { timeoutMs: 100 })
    expect((await launch(terminal)).stdout).toContain("__CURSOR_SHELL_BACKGROUND__")
    const record = await waitDone(terminal)
    expect(record).toContain("fronttail")
    expect(record).toContain("exit_code: 3")
  })

  it("stops the compound command and descendants on a hard timeout", async () => {
    const terminal = job("sleep 30 & echo $! > child.pid; wait", { hardTimeoutMs: SHELL_DEADLINE_MS })
    const launched = await launch(terminal)
    expect(launched.stdout).toContain(`__CURSOR_SHELL_TIMEOUT__${SHELL_DEADLINE_MS}`)
    const record = await waitDone(terminal)
    expect(record).toContain("status: aborted")
    const child = Number(fs.readFileSync(path.join(root, "child.pid"), "utf8"))
    expect(() => process.kill(child, 0)).toThrow()
  })

  it("finalizes cancellation by supervisor pid", async () => {
    const terminal = job("sleep 30", { backgroundSpawn: true })
    const launched = await launch(terminal)
    const pid = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
    process.kill(pid, "SIGTERM")
    const record = await waitDone(terminal)
    expect(record).toContain("status: aborted")
    expect(record).toContain("exit_code: 143")
  })

  it("retains live jobs when provider wrapper state is released", async () => {
    const terminal = job("sleep 0.5; printf survived", { backgroundSpawn: true })
    await launch(terminal)
    releaseUnstartedTerminal(terminal.directory)
    resetCursorShellCalls()
    expect(await waitDone(terminal)).toContain("survived")
  })

  it("keeps a job whose reservation is released after its command started but before it is ready", async () => {
    const terminal = job("printf started; sleep 0.2; printf finished", { backgroundSpawn: true })
    const runner = path.join(terminal.directory, "runner.sh")
    const original = fs.readFileSync(runner, "utf8")
    // Hold the supervisor between starting the command and reporting ready.
    const held = original.replace(`printf '%s\\n' "$supervisor" >"$job/ready"`,
      `while [ ! -f "$job/go" ]; do sleep 0.01; done\nprintf '%s\\n' "$supervisor" >"$job/ready"`)
    expect(held).not.toBe(original)
    fs.writeFileSync(runner, held)
    const launched = launch(terminal)
    await waitUntil(() => fs.existsSync(path.join(terminal.directory, "group-ready")))
    releaseUnstartedTerminal(terminal.directory)
    expect(fs.existsSync(terminal.file)).toBe(true)
    fs.writeFileSync(path.join(terminal.directory, "go"), "")
    expect((await launched).stdout).toContain("__CURSOR_BACKGROUND_SHELL__")
    const record = await waitDone(terminal)
    expect(record).toContain("startedfinished")
    expect(record).toContain("status: succeeded")
  })

  it("runs nothing from a reservation released before its launcher started", async () => {
    const terminal = job("touch should-not-exist", { backgroundSpawn: true })
    jobs.pop()
    releaseUnstartedTerminal(terminal.directory)
    expect(fs.existsSync(terminal.directory)).toBe(false)
    const launched = await launch(terminal)
    expect(launched.code).toBe(1)
    expect(launched.stdout).toBe("Background terminal was released before it started\n\n__CURSOR_SHELL_EXIT__1\n")
    expect(fs.existsSync(path.join(root, "should-not-exist"))).toBe(false)
    expect(fs.existsSync(terminal.file)).toBe(false)
  })

  it("hands its reservation back when the launcher cannot write the command", async () => {
    const terminal = job("touch should-not-exist", { backgroundSpawn: true })
    jobs.pop()
    fs.mkdirSync(path.join(terminal.directory, "command.sh"))
    const launched = await launch(terminal)
    expect(launched.code).toBe(1)
    expect(fs.existsSync(path.join(root, "should-not-exist"))).toBe(false)
    releaseUnstartedTerminal(terminal.directory)
    expect(fs.existsSync(terminal.directory)).toBe(false)
    expect(fs.existsSync(terminal.file)).toBe(false)
  })

  it("does not report a background success when initialization fails", async () => {
    const terminal = job("touch should-not-exist", { backgroundSpawn: true, workingDirectory: path.join(root, "missing") })
    const launched = await launch(terminal)
    expect(launched.code).toBe(1)
    expect(launched.stdout).not.toContain("__CURSOR_BACKGROUND_SHELL__")
    expect(fs.existsSync(path.join(root, "should-not-exist"))).toBe(false)
    jobs.pop()
    releaseUnstartedTerminal(terminal.directory)
    expect(fs.existsSync(terminal.file)).toBe(false)
  })

  it("shows output in the record while the command is still running", async () => {
    // The header repeats the command, so the expected output is computed.
    const terminal = job("printf 'listening on %s\\n' 3000; sleep 3", { backgroundSpawn: true })
    await launch(terminal)
    await waitUntil(() => fs.readFileSync(terminal.file, "utf8").includes("listening on 3000"), 2000)
    expect(fs.readFileSync(terminal.file, "utf8")).toContain("status: running")
  })

  it("hands off a command that printed nothing in its window without a head error", async () => {
    const terminal = job("sleep 3", { timeoutMs: 500 })
    const { stdout, stderr, code } = await launch(terminal)
    expect(stdout).toMatch(/^\n__CURSOR_SHELL_BACKGROUND__\d+:\d+:/)
    expect(stderr).toBe("")
    expect(code).toBe(0)
  })

  it("returns the foreground window's output with a soft handoff", async () => {
    const terminal = job("printf 'front\\n'; sleep 5", { timeoutMs: SHELL_DEADLINE_MS })
    const { stdout } = await launch(terminal)
    expect(stdout).toMatch(/front\n\n__CURSOR_SHELL_BACKGROUND__\d+:\d+:/)
    registerCursorShellCall("cursor_soft", { shell_stream: true, command: "printf front", working_directory: root, timeout_ms: SHELL_DEADLINE_MS, timeout_behavior: CURSOR_TIMEOUT_BACKGROUND })
    const clean = captureCursorShellResult("cursor_soft", stdout)
    expect(clean).toBe(`front\nStill running in the background (shell ${terminal.shellId}, pid ${/:(\d+):/.exec(stdout)![1]}) after ${SHELL_DEADLINE_MS}ms. Output: ${terminal.file}\n`)
  })

  it("stops the command group and its watchdog when the supervisor is killed, and reports the record as aborted", async () => {
    const terminal = job("sleep 30 & echo $! > child.pid; wait", { backgroundSpawn: true, hardTimeoutMs: 86_400_000 })
    const readNap = trackSupervisorNap(terminal)
    const launched = await launch(terminal)
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
    await waitUntil(() => fs.existsSync(path.join(root, "child.pid")))
    const child = Number(fs.readFileSync(path.join(root, "child.pid"), "utf8"))
    let deadline: number | undefined
    await waitUntil(() => {
      const entries = listProcesses()
      const helpers = new Set(entries.filter(entry => entry.ppid === supervisor).map(entry => entry.pid))
      deadline = entries.find(entry => helpers.has(entry.ppid) && /sleep 86400$/.test(entry.command))?.pid
      return deadline !== undefined
    })
    const nap = await readNap()
    try {
      expect(listProcesses().some(entry => entry.pid === nap && entry.ppid === supervisor)).toBe(true)
      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => !alive(nap) && !alive(child) && !alive(deadline!))
      await waitUntil(() => processesFor(terminal).length === 0)
    } finally {
      for (const pid of [nap, child, deadline!]) if (alive(pid)) process.kill(pid, "SIGKILL")
    }
    const stale = new Date(Date.now() - 60_000)
    fs.utimesSync(terminal.file, stale, stale)
    const frames = await runtimeExecMessages({ id: 1, read_args: { path: terminal.file } }, { env: { project_folder: root } }, true)
    const read = decodeMessageSparse<any>("AgentClientMessage", frames![0]!).exec_client_message.read_result.success
    expect(read.content).toContain("status: aborted")
    expect(read.content).toContain("exit_code: unknown")
    jobs.pop()
  }, 15_000)

  it.each(["before the group forks", "before the group starts the payload"] as const)(
    "releases all startup pipes when the supervisor is killed %s",
    async (stage) => {
      const terminal = job("touch should-not-run", { backgroundSpawn: true })
      const beforeFork = stage === "before the group forks"
      const script = path.join(terminal.directory, beforeFork ? "runner.sh" : "group.sh")
      const source = fs.readFileSync(script, "utf8")
      const gate = beforeFork ? 'collector=$!' : "trap ':' TERM INT HUP"
      expect(source.split(gate)).toHaveLength(2)
      fs.writeFileSync(script, source.replace(gate, gate + '\n: >"$job/test-held"\n'
        + 'while [ ! -f "$job/test-release" ]; do sleep 0.01; done'))
      const launcher = launchAsGroupLeader(terminal)
      try {
        await waitUntil(() => fs.existsSync(path.join(terminal.directory, "test-held")))
        expect(processesFor(terminal).some(line => line.includes("collector.cjs"))).toBe(true)
        const supervisor = Number(/\npid: (\d+)\n/.exec(fs.readFileSync(terminal.file, "utf8"))?.[1])
        expect(supervisor).toBeGreaterThan(1)
        process.kill(supervisor, "SIGKILL")
        await waitUntil(() => !alive(supervisor))
        fs.writeFileSync(path.join(terminal.directory, "test-release"), "")
        const result = await launcher.exited
        expect(result.stdout).not.toContain("__CURSOR_BACKGROUND_SHELL__")
        expect(result.code).toBe(1)
        await waitUntil(() => processesFor(terminal).length === 0, 3000)
        expect(fs.existsSync(path.join(root, "should-not-run"))).toBe(false)
        const stale = new Date(Date.now() - 60_000)
        fs.utimesSync(terminal.file, stale, stale)
        const frames = await runtimeExecMessages({ id: 1, read_args: { path: terminal.file } }, { env: { project_folder: root } }, true)
        const reply = decodeMessageSparse<{ exec_client_message: { read_result: { success: { content: string } } } }>(
          "AgentClientMessage", frames![0]!,
        )
        const resultRead = reply.exec_client_message.read_result.success
        expect(resultRead.content).toContain("status: aborted")
        expect(resultRead.content).toContain("exit_code: unknown")
      } finally {
        fs.writeFileSync(path.join(terminal.directory, "test-release"), "")
        signalGroup(launcher.pid, "SIGKILL")
        await launcher.exited
      }
    }, 20_000)

  it("finalizes a lost group leader promptly and stops its surviving payload", async () => {
    const terminal = job('printf "%s\\n" "$$" > payload.pid; exec sleep 30', { backgroundSpawn: true })
    const readNap = trackSupervisorNap(terminal)
    const launched = await launch(terminal)
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
    const leader = listProcesses().find(entry => entry.ppid === supervisor && entry.command.includes(`${terminal.directory}/group.sh`))
    expect(leader).toBeDefined()
    const payloadFile = path.join(root, "payload.pid")
    await waitUntil(() => fs.existsSync(payloadFile) && fs.statSync(payloadFile).size > 0)
    const payload = Number(fs.readFileSync(payloadFile, "utf8"))
    try {
      await readNap()
      process.kill(leader!.pid, "SIGKILL")
      expect(await waitDone(terminal)).toContain("exit_code: 137")
      await waitUntil(() => !alive(payload), 5000)
    } finally {
      if (alive(payload)) process.kill(payload, "SIGKILL")
    }
  }, 20_000)

  it.each([["", 0], [", killed as soon as it reports a start", 1]] as const)("stops a killed supervisor's collector while a detached descendant holds the output open%s", async (_when, delay) => {
    const terminal = job("bash -c 'set -m; sleep 30 & echo $! > daemon.pid'; sleep 30", { backgroundSpawn: true })
    // A busy machine can stop the supervisor just before it starts the helper that outlives it.
    const runner = path.join(terminal.directory, "runner.sh")
    const helper = 'if [ "$aborted" = 0 ]; then\n  (\n  while'
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(helper)).toHaveLength(2)
    if (delay) fs.writeFileSync(runner, script.replace(helper, `sleep ${delay}\n${helper}`))
    const launched = await launch(terminal)
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
    await waitUntil(() => fs.existsSync(path.join(root, "daemon.pid")))
    const daemon = Number(fs.readFileSync(path.join(root, "daemon.pid"), "utf8"))
    try {
      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => processesFor(terminal).length === 0, 12_000)
      // Deliberately detached work outlives its record, as on normal completion.
      expect(alive(daemon)).toBe(true)
    } finally {
      if (alive(daemon)) process.kill(daemon, "SIGKILL")
    }
    jobs.pop()
  }, 20_000)

  it("stops collector, watchdog, and command group before releasing a failed start when the supervisor is killed while the helper is delayed", async () => {
    const watchdogSeconds = 53
    const beforeWatchdog = new Set(listProcesses().filter(entry => entry.command.includes(`sleep ${watchdogSeconds}`)).map(entry => entry.pid))
    const terminal = job("bash -c 'set -m; sleep 30 & echo $! > daemon.pid'; sleep 30", {
      backgroundSpawn: true,
      hardTimeoutMs: watchdogSeconds * 1000,
    })
    const runner = path.join(terminal.directory, "runner.sh")
    const helper = 'if [ "$aborted" = 0 ]; then\n  (\n  while'
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(helper)).toHaveLength(2)
    const delayFile = path.join(root, "delay.pid")
    fs.writeFileSync(
      runner,
      script.replace(helper, `sleep 5 4>&- 7>&- & printf '%s\\n' "$!" >${JSON.stringify(delayFile)}; wait "$!"\n${helper}`),
    )
    const launcher = launchAsGroupLeader(terminal)
    let daemon = 0
    let delayPid = 0
    const leakedWatchdogs = () => listProcesses().filter(entry => entry.command.includes(`sleep ${watchdogSeconds}`) && !beforeWatchdog.has(entry.pid))
    try {
      await waitUntil(() =>
        fs.existsSync(path.join(terminal.directory, "group-ready"))
        && fs.existsSync(path.join(root, "daemon.pid"))
        && fs.existsSync(delayFile)
        && leakedWatchdogs().length > 0
      )
      expect(fs.existsSync(path.join(terminal.directory, "ready"))).toBe(false)
      expect(processesFor(terminal).some(line => line.includes("collector.cjs"))).toBe(true)
      const supervisor = Number(/\npid: (\d+)\n/.exec(fs.readFileSync(terminal.file, "utf8"))?.[1])
      expect(supervisor).toBeGreaterThan(1)
      daemon = Number(fs.readFileSync(path.join(root, "daemon.pid"), "utf8"))
      expect(daemon).toBeGreaterThan(1)
      delayPid = Number(fs.readFileSync(delayFile, "utf8"))

      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => !alive(supervisor))

      // Releasing while failed-start teardown is still stopping the command group
      // must not remove the job directory out from under a live process.
      if (processesFor(terminal).length > 0) {
        releaseUnstartedTerminal(terminal.directory)
        expect(fs.existsSync(terminal.directory)).toBe(true)
      }

      const result = await launcher.exited
      expect(result.code).toBe(1)
      expect(result.stdout).not.toContain("__CURSOR_BACKGROUND_SHELL__")
      expect(result.stdout).toContain("Background terminal failed to initialize")

      // Nothing from the failed start may still be alive when the launcher hands back `claimed`
      // and exits, so releasing the unstarted directory never deletes it under a live process.
      expect(processesFor(terminal)).toEqual([])
      expect(leakedWatchdogs()).toEqual([])

      releaseUnstartedTerminal(terminal.directory)
      expect(fs.existsSync(terminal.directory)).toBe(false)
      expect(fs.existsSync(terminal.file)).toBe(false)
      expect(processesFor(terminal)).toEqual([])
      expect(alive(daemon)).toBe(true)
    } finally {
      if (delayPid && alive(delayPid)) process.kill(delayPid, "SIGKILL")
      if (daemon && alive(daemon)) process.kill(daemon, "SIGKILL")
      for (const entry of leakedWatchdogs()) if (alive(entry.pid)) process.kill(entry.pid, "SIGKILL")
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it("stops collector and watchdog on abrupt supervisor death even if the helper never started and the launcher already exited", async () => {
    const watchdogSeconds = 54
    const beforeWatchdog = new Set(listProcesses().filter(entry => entry.command.includes(`sleep ${watchdogSeconds}`)).map(entry => entry.pid))
    const terminal = job("bash -c 'set -m; sleep 30 & echo $! > daemon.pid'; sleep 30", {
      backgroundSpawn: true,
      hardTimeoutMs: watchdogSeconds * 1000,
    })
    const runner = path.join(terminal.directory, "runner.sh")
    const helper = 'if [ "$aborted" = 0 ]; then\n  (\n  while'
    const readyBlock = 'if [ "$group_started" = 1 ]; then\n  printf \'%s\\n\' "$supervisor" >"$job/ready"\nfi'
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(helper)).toHaveLength(2)
    expect(script.split(readyBlock)).toHaveLength(2)
    const delayFile = path.join(root, "delay.pid")
    // Simulate the base ordering where `ready` is reported before the delayed cleanup helper starts,
    // so the launcher exits 0 and is gone when the supervisor is killed.
    fs.writeFileSync(
      runner,
      script.replace(readyBlock, "").replace(
        helper,
        `${readyBlock}\nsleep 5 4>&- 7>&- & printf '%s\\n' "$!" >${JSON.stringify(delayFile)}; wait "$!"\n${helper}`,
      ),
    )
    const launched = await launch(terminal)
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
    let daemon = 0
    let delayPid = 0
    const leakedWatchdogs = () => listProcesses().filter(entry => entry.command.includes(`sleep ${watchdogSeconds}`) && !beforeWatchdog.has(entry.pid))
    try {
      await waitUntil(() => fs.existsSync(path.join(root, "daemon.pid")) && fs.existsSync(delayFile) && leakedWatchdogs().length > 0)
      daemon = Number(fs.readFileSync(path.join(root, "daemon.pid"), "utf8"))
      delayPid = Number(fs.readFileSync(delayFile, "utf8"))
      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => processesFor(terminal).length === 0 && leakedWatchdogs().length === 0, 12_000)
      expect(alive(daemon)).toBe(true)
    } finally {
      if (delayPid && alive(delayPid)) process.kill(delayPid, "SIGKILL")
      if (daemon && alive(daemon)) process.kill(daemon, "SIGKILL")
      for (const entry of leakedWatchdogs()) if (alive(entry.pid)) process.kill(entry.pid, "SIGKILL")
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it.each([
    ["before supervisor writes watchdog.pid", false, 55],
    ["when watchdog.pid is absent", true, 56],
  ] as const)("stops watchdog before releasing a failed start %s", async (_label, removePid, watchdogSeconds) => {
    const beforeWatchdog = new Set(listProcesses().filter(entry => entry.command.includes(`sleep ${watchdogSeconds}`)).map(entry => entry.pid))
    const terminal = job("sleep 30", { backgroundSpawn: true, hardTimeoutMs: watchdogSeconds * 1000 })
    const runner = path.join(terminal.directory, "runner.sh")
    const anchor = "watchdog=$!"
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(anchor)).toHaveLength(2)
    const delayFile = path.join(root, `watchdog-delay-${watchdogSeconds}.pid`)
    fs.writeFileSync(
      runner,
      script.replace(anchor, `${anchor}\n  sleep 5 4>&- 7>&- & printf '%s\\n' "$!" >${JSON.stringify(delayFile)}; wait "$!"`),
    )
    const launcher = launchAsGroupLeader(terminal)
    let delayPid = 0
    const leakedWatchdogs = () => listProcesses().filter(entry => entry.command.includes(`sleep ${watchdogSeconds}`) && !beforeWatchdog.has(entry.pid))
    try {
      await waitUntil(() => fs.existsSync(delayFile) && leakedWatchdogs().length > 0)
      if (removePid) fs.rmSync(path.join(terminal.directory, "watchdog.pid"), { force: true })
      const supervisor = Number(/\npid: (\d+)\n/.exec(fs.readFileSync(terminal.file, "utf8"))?.[1])
      expect(supervisor).toBeGreaterThan(1)
      delayPid = Number(fs.readFileSync(delayFile, "utf8"))

      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => !alive(supervisor))

      const result = await launcher.exited
      expect(result.code).toBe(1)
      expect(processesFor(terminal)).toEqual([])
      expect(leakedWatchdogs()).toEqual([])

      releaseUnstartedTerminal(terminal.directory)
      expect(fs.existsSync(terminal.directory)).toBe(false)
      expect(fs.existsSync(terminal.file)).toBe(false)
    } finally {
      if (delayPid && alive(delayPid)) process.kill(delayPid, "SIGKILL")
      for (const entry of leakedWatchdogs()) if (alive(entry.pid)) process.kill(entry.pid, "SIGKILL")
      signalGroup(launcher.pid, "SIGKILL")
      await launcher.exited.catch(() => {})
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it("stops collector before releasing a failed start when supervisor dies before collector.pid is written", async () => {
    const terminal = job("sleep 30", { backgroundSpawn: true })
    const runner = path.join(terminal.directory, "runner.sh")
    const anchor = "collector=$!"
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(anchor)).toHaveLength(2)
    const delayFile = path.join(root, "collector-delay.pid")
    fs.writeFileSync(
      runner,
      script.replace(anchor, `${anchor}\nsleep 5 4>&- 7>&- & printf '%s\\n' "$!" >${JSON.stringify(delayFile)}; wait "$!"`),
    )
    const collectorPath = path.join(terminal.directory, "collector.cjs")
    const collectorSource = fs.readFileSync(collectorPath, "utf8")
    fs.writeFileSync(
      collectorPath,
      `require("node:fs").writeFileSync(process.argv[2] + "/test-collector-up", String(process.pid));\n`
      + `setTimeout(() => {\n${collectorSource}\n}, 30000);\n`,
      { mode: 0o600 },
    )
    const launcher = launchAsGroupLeader(terminal)
    let delayPid = 0
    let collectorPid = 0
    try {
      const upFile = path.join(terminal.directory, "test-collector-up")
      await waitUntil(() => fs.existsSync(delayFile) && fs.existsSync(upFile) && fs.statSync(upFile).size > 0)
      collectorPid = Number(fs.readFileSync(upFile, "utf8"))
      expect(collectorPid).toBeGreaterThan(1)
      expect(alive(collectorPid)).toBe(true)
      expect(fs.existsSync(path.join(terminal.directory, "collector.pid"))).toBe(false)
      const supervisor = Number(/\npid: (\d+)\n/.exec(fs.readFileSync(terminal.file, "utf8"))?.[1])
      expect(supervisor).toBeGreaterThan(1)
      delayPid = Number(fs.readFileSync(delayFile, "utf8"))

      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => !alive(supervisor))

      const result = await launcher.exited
      expect(result.code).toBe(1)
      expect(alive(collectorPid)).toBe(false)
      expect(processesFor(terminal)).toEqual([])

      releaseUnstartedTerminal(terminal.directory)
      expect(fs.existsSync(terminal.directory)).toBe(false)
      expect(fs.existsSync(terminal.file)).toBe(false)
    } finally {
      if (delayPid && alive(delayPid)) process.kill(delayPid, "SIGKILL")
      if (collectorPid && alive(collectorPid)) process.kill(collectorPid, "SIGKILL")
      signalGroup(launcher.pid, "SIGKILL")
      await launcher.exited.catch(() => {})
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it("stops group.sh before releasing a failed start when supervisor dies before group.pid is written", async () => {
    const terminal = job("touch should-not-run", { backgroundSpawn: true })
    const runner = path.join(terminal.directory, "runner.sh")
    const anchor = "command_pid=$!"
    const runnerScript = fs.readFileSync(runner, "utf8")
    expect(runnerScript.split(anchor)).toHaveLength(2)
    const delayFile = path.join(root, "group-delay.pid")
    fs.writeFileSync(
      runner,
      runnerScript.replace(anchor, `${anchor}\nsleep 5 4>&- 7>&- & printf '%s\\n' "$!" >${JSON.stringify(delayFile)}; wait "$!"`),
    )
    const groupPath = path.join(terminal.directory, "group.sh")
    const groupAnchor = "trap ':' TERM INT HUP"
    const groupScript = fs.readFileSync(groupPath, "utf8")
    expect(groupScript.split(groupAnchor)).toHaveLength(2)
    fs.writeFileSync(
      groupPath,
      groupScript.replace(groupAnchor, `${groupAnchor}\n: >"$job/test-group-up"\nwhile [ ! -f "$job/test-group-go" ]; do sleep 0.05; done`),
    )
    const launcher = launchAsGroupLeader(terminal)
    let delayPid = 0
    try {
      await waitUntil(() => fs.existsSync(delayFile) && fs.existsSync(path.join(terminal.directory, "test-group-up")))
      expect(fs.existsSync(path.join(terminal.directory, "group.pid"))).toBe(false)
      expect(processesFor(terminal).some(line => line.includes("group.sh"))).toBe(true)
      const supervisor = Number(/\npid: (\d+)\n/.exec(fs.readFileSync(terminal.file, "utf8"))?.[1])
      expect(supervisor).toBeGreaterThan(1)
      delayPid = Number(fs.readFileSync(delayFile, "utf8"))

      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => !alive(supervisor))

      const result = await launcher.exited
      expect(result.code).toBe(1)
      expect(processesFor(terminal)).toEqual([])
      expect(fs.existsSync(path.join(root, "should-not-run"))).toBe(false)

      releaseUnstartedTerminal(terminal.directory)
      expect(fs.existsSync(terminal.directory)).toBe(false)
      expect(fs.existsSync(terminal.file)).toBe(false)
    } finally {
      if (delayPid && alive(delayPid)) process.kill(delayPid, "SIGKILL")
      signalGroup(launcher.pid, "SIGKILL")
      await launcher.exited.catch(() => {})
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it("stops updater before releasing a failed start when supervisor dies before updater.pid is written", async () => {
    const terminal = job("sleep 30", { backgroundSpawn: true })
    const runner = path.join(terminal.directory, "runner.sh")
    const updaterAnchor = "(\n  while "
    const pidAnchor = "updater=$!"
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(updaterAnchor)).toHaveLength(2)
    expect(script.split(pidAnchor)).toHaveLength(2)
    const delayFile = path.join(root, "updater-delay.pid")
    fs.writeFileSync(
      runner,
      script
        .replace(updaterAnchor, `(\n  : >"$job/test-updater-up"\n  while [ ! -f "$job/test-updater-go" ]; do sleep 0.05; done\n  while `)
        .replace(pidAnchor, `${pidAnchor}\n  sleep 5 4>&- 7>&- & printf '%s\\n' "$!" >${JSON.stringify(delayFile)}; wait "$!"`),
    )
    const launcher = launchAsGroupLeader(terminal)
    let delayPid = 0
    try {
      await waitUntil(() => fs.existsSync(delayFile) && fs.existsSync(path.join(terminal.directory, "test-updater-up")))
      expect(fs.existsSync(path.join(terminal.directory, "updater.pid"))).toBe(false)
      const supervisor = Number(/\npid: (\d+)\n/.exec(fs.readFileSync(terminal.file, "utf8"))?.[1])
      expect(supervisor).toBeGreaterThan(1)
      delayPid = Number(fs.readFileSync(delayFile, "utf8"))

      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => !alive(supervisor))

      const result = await launcher.exited
      expect(result.code).toBe(1)
      expect(processesFor(terminal)).toEqual([])

      releaseUnstartedTerminal(terminal.directory)
      expect(fs.existsSync(terminal.directory)).toBe(false)
      expect(fs.existsSync(terminal.file)).toBe(false)
    } finally {
      if (delayPid && alive(delayPid)) process.kill(delayPid, "SIGKILL")
      signalGroup(launcher.pid, "SIGKILL")
      await launcher.exited.catch(() => {})
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it("stops handoff watcher before releasing a failed start when supervisor dies before handoff.pid is written", async () => {
    const terminal = job("touch should-not-run", { backgroundSpawn: true })
    const runner = path.join(terminal.directory, "runner.sh")
    const watcherAnchor = 'read -r handoff && [ "$handoff" = detached ] && exit 0'
    const pidAnchor = "handoff_watcher=$!"
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(watcherAnchor)).toHaveLength(2)
    expect(script.split(pidAnchor)).toHaveLength(2)
    const delayFile = path.join(root, "handoff-delay.pid")
    fs.writeFileSync(
      runner,
      script
        .replace(watcherAnchor, `: >"$job/test-handoff-up"\n  while [ ! -f "$job/test-handoff-go" ]; do sleep 0.05; done\n  ${watcherAnchor}`)
        .replace(pidAnchor, `${pidAnchor}\nprintf '%s\\n' "$supervisor" >"$job/test-supervisor.pid"\nsleep 5 4>&- 7>&- & printf '%s\\n' "$!" >${JSON.stringify(delayFile)}; wait "$!"`),
    )
    const launcher = launchAsGroupLeader(terminal)
    let delayPid = 0
    try {
      const supFile = path.join(terminal.directory, "test-supervisor.pid")
      await waitUntil(() => fs.existsSync(delayFile) && fs.existsSync(supFile) && fs.existsSync(path.join(terminal.directory, "test-handoff-up")))
      expect(fs.existsSync(path.join(terminal.directory, "handoff.pid"))).toBe(false)
      const supervisor = Number(fs.readFileSync(supFile, "utf8"))
      expect(supervisor).toBeGreaterThan(1)
      delayPid = Number(fs.readFileSync(delayFile, "utf8"))

      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => !alive(supervisor))

      const result = await launcher.exited
      expect(result.code).toBe(1)
      expect(processesFor(terminal)).toEqual([])
      expect(fs.existsSync(path.join(root, "should-not-run"))).toBe(false)

      releaseUnstartedTerminal(terminal.directory)
      expect(fs.existsSync(terminal.directory)).toBe(false)
      expect(fs.existsSync(terminal.file)).toBe(false)
    } finally {
      if (delayPid && alive(delayPid)) process.kill(delayPid, "SIGKILL")
      signalGroup(launcher.pid, "SIGKILL")
      await launcher.exited.catch(() => {})
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it("stops collector and watchdog on abrupt supervisor death when their pid files are missing", async () => {
    const watchdogSeconds = 57
    const beforeWatchdog = new Set(listProcesses().filter(entry => entry.command.includes(`sleep ${watchdogSeconds}`)).map(entry => entry.pid))
    const terminal = job("bash -c 'set -m; sleep 30 & echo $! > daemon.pid'; sleep 30", {
      backgroundSpawn: true,
      hardTimeoutMs: watchdogSeconds * 1000,
    })
    const runner = path.join(terminal.directory, "runner.sh")
    const helper = 'if [ "$aborted" = 0 ]; then\n  (\n  while'
    const readyBlock = 'if [ "$group_started" = 1 ]; then\n  printf \'%s\\n\' "$supervisor" >"$job/ready"\nfi'
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(helper)).toHaveLength(2)
    expect(script.split(readyBlock)).toHaveLength(2)
    const delayFile = path.join(root, "lifeline-delay.pid")
    fs.writeFileSync(
      runner,
      script.replace(readyBlock, "").replace(
        helper,
        `${readyBlock}\nsleep 5 4>&- 7>&- & printf '%s\\n' "$!" >${JSON.stringify(delayFile)}; wait "$!"\n${helper}`,
      ),
    )
    const launched = await launch(terminal)
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
    let daemon = 0
    let delayPid = 0
    const leakedWatchdogs = () => listProcesses().filter(entry => entry.command.includes(`sleep ${watchdogSeconds}`) && !beforeWatchdog.has(entry.pid))
    try {
      await waitUntil(() => fs.existsSync(path.join(root, "daemon.pid")) && fs.existsSync(delayFile) && leakedWatchdogs().length > 0)
      fs.rmSync(path.join(terminal.directory, "watchdog.pid"), { force: true })
      fs.rmSync(path.join(terminal.directory, "collector.pid"), { force: true })
      daemon = Number(fs.readFileSync(path.join(root, "daemon.pid"), "utf8"))
      delayPid = Number(fs.readFileSync(delayFile, "utf8"))
      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => processesFor(terminal).length === 0 && leakedWatchdogs().length === 0, 8_000)
      expect(alive(daemon)).toBe(true)
    } finally {
      if (delayPid && alive(delayPid)) process.kill(delayPid, "SIGKILL")
      if (daemon && alive(daemon)) process.kill(daemon, "SIGKILL")
      for (const entry of leakedWatchdogs()) if (alive(entry.pid)) process.kill(entry.pid, "SIGKILL")
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it.skipIf(process.platform !== "linux")("finds helpers whose cache path has non-ASCII characters under LC_ALL=C", async () => {
    const cache = path.join(root, "cache-é")
    const watchdogSeconds = 57
    const beforeWatchdog = new Set(listProcesses().filter(entry => entry.command.includes(`sleep ${watchdogSeconds}`)).map(entry => entry.pid))
    const terminal = createManagedTerminal({
      command: "bash -c 'set -m; sleep 30 & echo $! > daemon.pid'; sleep 30",
      workingDirectory: cache,
      timeoutMs: 2000,
      timeoutBehavior: CURSOR_TIMEOUT_BACKGROUND,
      backgroundSpawn: true,
      hardTimeoutMs: watchdogSeconds * 1000,
    }, cache)
    jobs.push(terminal)
    expect(terminal.directory).toContain("cache-é")
    const runner = path.join(terminal.directory, "runner.sh")
    const helper = 'if [ "$aborted" = 0 ]; then\n  (\n  while'
    const readyBlock = 'if [ "$group_started" = 1 ]; then\n  printf \'%s\\n\' "$supervisor" >"$job/ready"\nfi'
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(helper)).toHaveLength(2)
    expect(script.split(readyBlock)).toHaveLength(2)
    const delayFile = path.join(cache, "lifeline-delay.pid")
    fs.writeFileSync(
      runner,
      script.replace(readyBlock, "").replace(
        helper,
        `${readyBlock}\nsleep 5 4>&- 7>&- & printf '%s\\n' "$!" >${JSON.stringify(delayFile)}; wait "$!"\n${helper}`,
      ),
    )
    const launched = await launch(terminal, "/bin/sh", { ...process.env, LC_ALL: "C", LANG: "C" })
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
    let daemon = 0
    let delayPid = 0
    const leakedWatchdogs = () => listProcesses().filter(entry => entry.command.includes(`sleep ${watchdogSeconds}`) && !beforeWatchdog.has(entry.pid))
    try {
      await waitUntil(() => fs.existsSync(path.join(cache, "daemon.pid")) && fs.existsSync(delayFile) && leakedWatchdogs().length > 0)
      fs.rmSync(path.join(terminal.directory, "watchdog.pid"), { force: true })
      fs.rmSync(path.join(terminal.directory, "collector.pid"), { force: true })
      daemon = Number(fs.readFileSync(path.join(cache, "daemon.pid"), "utf8"))
      delayPid = Number(fs.readFileSync(delayFile, "utf8"))
      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => processesFor(terminal).length === 0 && leakedWatchdogs().length === 0, 8_000)
      expect(alive(daemon)).toBe(true)
    } finally {
      if (delayPid && alive(delayPid)) process.kill(delayPid, "SIGKILL")
      if (daemon && alive(daemon)) process.kill(daemon, "SIGKILL")
      for (const entry of leakedWatchdogs()) if (alive(entry.pid)) process.kill(entry.pid, "SIGKILL")
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it.skipIf(process.platform !== "linux")("stops abrupt supervisor-death helpers without spawning tr per /proc process", async () => {
    const realTr = Bun.which("tr")
    expect(realTr).toBeTruthy()
    const bin = path.join(root, "tr-shim")
    fs.mkdirSync(bin)
    const trLog = path.join(root, "tr-calls.log")
    fs.writeFileSync(path.join(bin, "tr"), `#!/bin/sh\nprintf '1\\n' >>${JSON.stringify(trLog)}\nexec ${JSON.stringify(realTr!)} "$@"\n`, { mode: 0o700 })
    const fillers = Array.from({ length: 20 }, () => Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" }))
    try {
      const terminal = job("sleep 30", { backgroundSpawn: true })
      const launched = await launch(terminal, "/bin/sh", { ...process.env, PATH: `${bin}:${process.env.PATH}` })
      const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec(launched.stdout)![1])
      fs.rmSync(path.join(terminal.directory, "collector.pid"), { force: true })
      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => processesFor(terminal).length === 0, 8_000)
      const calls = fs.existsSync(trLog) ? fs.readFileSync(trLog, "utf8").trim().split("\n").filter(Boolean).length : 0
      // find_ours uses one ps scan, so the 6 group.sh passes do not spawn tr
      // per /proc entry (>= 120 calls with 20 fillers). Only the direct
      // is_ours PID checks invoke tr.
      expect(calls).toBeLessThan(40)
    } finally {
      for (const filler of fillers) {
        try { filler.kill("SIGKILL") } catch {}
        await filler.exited.catch(() => {})
      }
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it("keeps a failed start claimed when the process scan fails", async () => {
    const realPs = Bun.which("ps")
    expect(realPs).toBeTruthy()
    const bin = path.join(root, "ps-shim")
    fs.mkdirSync(bin)
    fs.writeFileSync(
      path.join(bin, "ps"),
      `#!/bin/sh\ncase " $* " in\n  *" -A -ww -o pid=,stat=,command= "*) exit 1 ;;\nesac\nexec ${JSON.stringify(realPs!)} "$@"\n`,
      { mode: 0o700 },
    )
    const terminal = job("sleep 30", { backgroundSpawn: true, hardTimeoutMs: 58_000 })
    const runner = path.join(terminal.directory, "runner.sh")
    const anchor = "watchdog=$!"
    const script = fs.readFileSync(runner, "utf8")
    expect(script.split(anchor)).toHaveLength(2)
    const delayFile = path.join(root, "scan-fail-delay.pid")
    fs.writeFileSync(
      runner,
      script.replace(anchor, `${anchor}\n  sleep 5 4>&- 7>&- & printf '%s\\n' "$!" >${JSON.stringify(delayFile)}; wait "$!"`),
    )
    const launcher = launchAsGroupLeader(terminal, "/bin/sh", { ...process.env, PATH: `${bin}:${process.env.PATH}` })
    let delayPid = 0
    try {
      await waitUntil(() => fs.existsSync(delayFile) && fs.existsSync(terminal.file))
      const supervisor = Number(/\npid: (\d+)\n/.exec(fs.readFileSync(terminal.file, "utf8"))?.[1])
      expect(supervisor).toBeGreaterThan(1)
      delayPid = Number(fs.readFileSync(delayFile, "utf8"))
      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => !alive(supervisor))
      const result = await launcher.exited
      expect(result.code).toBe(1)
      expect(fs.existsSync(path.join(terminal.directory, "claimed"))).toBe(true)
      expect(fs.existsSync(terminal.directory)).toBe(true)
      releaseUnstartedTerminal(terminal.directory)
      expect(fs.existsSync(terminal.directory)).toBe(true)
    } finally {
      if (delayPid && alive(delayPid)) process.kill(delayPid, "SIGKILL")
      signalGroup(launcher.pid, "SIGKILL")
      await launcher.exited.catch(() => {})
      await stopProcessesUsing(root)
    }
    jobs.pop()
  }, 20_000)

  it("stops a killed supervisor's helpers when the idle pipe never reports its end", async () => {
    const terminal = job("sleep 30", { backgroundSpawn: true })
    const readNap = trackSupervisorNap(terminal)
    const supervisor = Number(/__CURSOR_BACKGROUND_SHELL__\d+:(\d+):/.exec((await launch(terminal)).stdout)![1])
    const nap = await readNap()
    const idle = path.join(terminal.directory, "idle")
    // Without bash 4.2 the helpers sleep and have no idle pipe. Another writer
    // withholds its end of file, like the wake-up macOS sometimes misses.
    const writer = fs.existsSync(idle) ? fs.openSync(idle, fs.constants.O_RDWR) : undefined
    try {
      process.kill(supervisor, "SIGKILL")
      await waitUntil(() => !alive(nap) && processesFor(terminal).length === 0, 12_000)
    } finally {
      if (writer !== undefined) fs.closeSync(writer)
      if (alive(nap)) process.kill(nap, "SIGKILL")
    }
    jobs.pop()
  }, 20_000)

  it("reads a completed record whose job directory was swept before its index", async () => {
    const terminal = job("printf swept", { backgroundSpawn: true })
    await launch(terminal)
    await waitDone(terminal)
    fs.rmSync(terminal.directory, { recursive: true, force: true })
    expect(fs.existsSync(path.join(root, "terminals", ".jobs", `${terminal.shellId}.json`))).toBe(true)
    const frames = await runtimeExecMessages({ id: 1, read_args: { path: terminal.file } }, { env: { project_folder: root } }, true)
    const read = decodeMessageSparse<any>("AgentClientMessage", frames![0]!).exec_client_message.read_result.success
    expect(read.content).toContain("---\nswept\n---\nexit_code: 0\n")
    jobs.pop()
  })

  it("updates the record header in place instead of rewriting the output", async () => {
    const terminal = job("printf payload; sleep 2.5", { backgroundSpawn: true })
    await launch(terminal)
    await waitUntil(() => fs.readFileSync(terminal.file, "utf8").includes("---\npayload"), 4000)
    const before = fs.statSync(terminal.file)
    const header = fs.readFileSync(terminal.file, "utf8").indexOf("---\npayload")
    await Bun.sleep(1500)
    const after = fs.statSync(terminal.file)
    expect(after.ino).toBe(before.ino)
    expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs)
    expect(fs.readFileSync(terminal.file, "utf8").indexOf("---\npayload")).toBe(header)
    const record = await waitDone(terminal)
    expect(record).toMatch(/status: succeeded\nstarted_at: [^\n]+\nrunning_for_ms: \d+ *\n---\npayload\n---\nexit_code: 0\n/)
  }, 10_000)

  it("embeds the command verbatim in the launcher, materialized only when the launcher runs", async () => {
    const command = "printf 'it'\\''s visible\\n'\nprintf second"
    const terminal = job(command, { backgroundSpawn: true })
    expect(terminal.command).toContain("\n" + command + "\n")
    expect(fs.existsSync(path.join(terminal.directory, "command.sh"))).toBe(false)
    await launch(terminal)
    expect(await waitDone(terminal)).toContain("it's visible\nsecond")
  }, 15_000)

  it("gives the command group a grace period between TERM and KILL", async () => {
    // Write before sleeping: `done` can appear while the trap is still in its
    // one-second sleep, and the default 5s budget is tight under full-suite load
    // (hard timeout + three-second TERM→KILL grace).
    const terminal = job("trap 'echo graceful > graceful.txt; sleep 1; exit 0' TERM; sleep 30 & wait", { hardTimeoutMs: SHELL_DEADLINE_MS })
    expect((await launch(terminal)).stdout).toContain(`__CURSOR_SHELL_TIMEOUT__${SHELL_DEADLINE_MS}`)
    await waitDone(terminal)
    expect(fs.readFileSync(path.join(root, "graceful.txt"), "utf8")).toBe("graceful\n")
  }, 15_000)

  it("caps stored output at 8 MiB without blocking the command", async () => {
    const terminal = job("head -c 9437184 /dev/zero | tr '\\000' x; printf done > finished.txt", { backgroundSpawn: true })
    await launch(terminal)
    const record = await waitDone(terminal)
    expect(fs.readFileSync(path.join(root, "finished.txt"), "utf8")).toBe("done")
    expect(record).toContain("[Partial output: terminal output reached the 8 MiB storage limit]")
    expect(record).toContain("exit_code: 0")
    expect(Math.max(...record.match(/x+/g)!.map(run => run.length))).toBe(8 * 1024 * 1024)
  }, 20_000)

  it("never overshoots the storage budget while draining a fast binary producer", async () => {
    const terminal = job("head -c 134217728 /dev/zero; printf finished > finished.txt", { backgroundSpawn: true })
    await launch(terminal)
    let peak = 0
    await waitUntil(() => {
      peak = Math.max(peak, fs.statSync(terminal.file).size)
      return fs.existsSync(path.join(terminal.directory, "done"))
    })
    const record = await waitDone(terminal)
    expect(peak).toBeLessThan(8 * 1024 * 1024 + 4096)
    expect(record).toContain("exit_code: 0")
    expect(fs.readFileSync(path.join(root, "finished.txt"), "utf8")).toBe("finished")
  }, 20_000)
})

// OpenCode 2.3.0's process daemon keeps an exited command's process group reserved and SIGKILLs it
// once 25 later commands have exited (#191). Both majors TERM that group on Stop or their timeout.
describe.skipIf(posixOnly)("managed terminal and the launcher's process group", () => {
  // One five-second job per shell, side by side: waiting is all they do.
  it.each(["spawn", "soft handoff"])(
    "keeps a %s job running to its real exit when the host kills the exited launcher's group under every shell",
    async (kind) => {
      const shells = ["/bin/sh", "/bin/dash", "/bin/bash", "/bin/zsh"].filter(shell => fs.existsSync(shell))
      expect(shells).toContain("/bin/sh")
      await Promise.all(shells.map(shell => survivesGroupKill(kind, shell)))
    }, 20_000)

  async function survivesGroupKill(kind: string, shell: string) {
      // Soft window must beat the command even when `cursor_deadline`'s sleep
      // overruns under load: a 200 ms window vs sleep 1 finished first (EXIT
      // instead of BACKGROUND). Match the other soft-handoff cases (500 ms / 3–5 s).
      const terminal = job(
        "printf front; sleep 5; printf finished",
        kind === "spawn" ? { backgroundSpawn: true } : { timeoutMs: 500 },
      )
      const launcher = launchAsGroupLeader(terminal, shell)
      const { stdout, code } = await launcher.exited
      expect(code, shell).toBe(0)
      expect(stdout, shell).toContain(kind === "spawn" ? "__CURSOR_BACKGROUND_SHELL__" : "__CURSOR_SHELL_BACKGROUND__")
      signalGroup(launcher.pid, "SIGKILL")
      const record = await waitDone(terminal)
      expect(record, shell).toContain("frontfinished")
      expect(record, shell).toContain("status: succeeded")
      expect(record, shell).toContain("exit_code: 0")
      await waitUntil(() => processesFor(terminal).length === 0)
  }

  // The supervisor, its helpers and the command group. A launcher killed alone leaves its own
  // deadline timer, a subshell carrying the launcher's text, in its group until the timer elapses.
  const jobProcesses = (terminal: ManagedTerminal) =>
    processesFor(terminal).filter(line => !line.includes("cursor_job="))

  it.each([
    ["TERMs the launcher's group", (pid: number): void => { signalGroup(pid, "SIGTERM") }],
    ["KILLs the launcher's group", (pid: number): void => { signalGroup(pid, "SIGKILL") }],
    ["TERMs the launcher alone", (pid: number): void => { process.kill(pid, "SIGTERM") }],
    ["KILLs the launcher alone", (pid: number): void => { process.kill(pid, "SIGKILL") }],
  ] as const)("stops the command when the host %s during the foreground window", async (_name, stop) => {
    const terminal = job("sleep 30 & echo $! > child.pid; wait", { timeoutMs: 10_000 })
    const launcher = launchAsGroupLeader(terminal)
    try {
      await waitUntil(() => fs.existsSync(path.join(root, "child.pid")))
      stop(launcher.pid)
      await launcher.exited
      const record = await waitDone(terminal)
      expect(record).toContain("status: aborted")
      expect(record).toContain("exit_code: 143")
      await waitUntil(() => !alive(Number(fs.readFileSync(path.join(root, "child.pid"), "utf8"))))
      await waitUntil(() => jobProcesses(terminal).length === 0)
    } finally { signalGroup(launcher.pid, "SIGKILL") }
  }, 15_000)

  it("stops a command whose launcher is killed before the job is ready", async () => {
    const terminal = job("sleep 30 & echo $! > child.pid; wait", { backgroundSpawn: true })
    const runner = path.join(terminal.directory, "runner.sh")
    const original = fs.readFileSync(runner, "utf8")
    // Hold the supervisor after the command started, until it is cancelled.
    const held = original.replace(`printf '%s\\n' "$supervisor" >"$job/ready"`,
      `while [ "$aborted" = 0 ]; do sleep 0.01; done\nprintf '%s\\n' "$supervisor" >"$job/ready"`)
    expect(held).not.toBe(original)
    fs.writeFileSync(runner, held)
    const launcher = launchAsGroupLeader(terminal)
    try {
      await waitUntil(() => fs.existsSync(path.join(root, "child.pid")))
      // KILL cannot be trapped: only the handoff pipe's end tells the supervisor.
      process.kill(launcher.pid, "SIGKILL")
      await launcher.exited
      const record = await waitDone(terminal)
      expect(record).toContain("status: aborted")
      await waitUntil(() => !alive(Number(fs.readFileSync(path.join(root, "child.pid"), "utf8"))))
      await waitUntil(() => jobProcesses(terminal).length === 0)
    } finally { signalGroup(launcher.pid, "SIGKILL") }
  }, 15_000)

  it("records cancellation before the command group starts", async () => {
    const terminal = job("touch should-not-run", { backgroundSpawn: true })
    const runner = path.join(terminal.directory, "runner.sh")
    const original = fs.readFileSync(runner, "utf8")
    const initialized = '>"$job/header-bytes" || fail \'Could not initialize terminal record\''
    const held = original.replace(initialized,
      initialized + '\ntouch "$job/test-before-launch"\nwhile [ "$aborted" = 0 ]; do sleep 0.01; done')
    expect(held).not.toBe(original)
    fs.writeFileSync(runner, held)
    const launcher = launchAsGroupLeader(terminal)
    try {
      await waitUntil(() => fs.existsSync(path.join(terminal.directory, "test-before-launch")))
      signalGroup(launcher.pid, "SIGKILL")
      await launcher.exited
      const record = await waitDone(terminal)
      expect(record).toContain("status: aborted")
      expect(record).toContain("exit_code: 143")
      expect(fs.existsSync(path.join(root, "should-not-run"))).toBe(false)
      await waitUntil(() => processesFor(terminal).length === 0)
    } finally { signalGroup(launcher.pid, "SIGKILL") }
  }, 15_000)

  it("leaves nothing of the job in the launcher's process group", async () => {
    const terminal = job("sleep 1", { backgroundSpawn: true })
    const launcher = launchAsGroupLeader(terminal)
    await launcher.exited
    const members = listProcesses().filter(entry => entry.command.includes(terminal.directory))
    expect(members.length).toBeGreaterThan(0)
    const groups = (await Promise.all(members.map(async entry => {
      const ps = Bun.spawn(["ps", "-o", "pgid=", "-p", String(entry.pid)], { stdout: "pipe", stderr: "ignore" })
      return Number((await new Response(ps.stdout).text()).trim())
    }))).filter(group => group > 0)
    expect(groups).not.toContain(launcher.pid)
    expect(await waitDone(terminal)).toContain("exit_code: 0")
  }, 15_000)
})
