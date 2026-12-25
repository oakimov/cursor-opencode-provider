#!/usr/bin/env bun
/**
 * Runs the test suite the fast way, and keeps what explains a failure.
 *
 *   bun run test [bun test arguments and file filters]
 *
 * Files run in parallel, slowest first by the times in test/timings.json. Three
 * workers share two CPU cores, because many files mostly wait; `--parallel=N`
 * sets another count. A test without its own limit gets 20 s instead of Bun's
 * 5 s, which a loaded machine can exceed. Refresh the times with
 * `bun run test:timings`.
 *
 * A failed, cancelled or stuck run leaves a directory in test-results/ (or in
 * $CURSOR_TEST_RESULTS) and prints its report:
 *
 *   report.txt   each failure with its error, output, notes and rerun command
 *   output.log   the complete output
 *   junit.xml    every test's result and duration
 *   run.json     commit, versions, machine load, file times against recorded ones
 *   files/       what each test file did, and the files it left in TMPDIR
 *
 * Credentials are stripped from all of it. A passing run leaves nothing, unless
 * $CURSOR_TEST_KEEP is 1.
 *
 * This file depends only on scripts/lib, so the review harness can run its own
 * trusted copy against another checkout: the current directory is the subject.
 */
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { lineRedactor, redactor } from "./lib/redact.js"

const TIMINGS = "test/timings.json"
const TEST_LIMIT_MS = 20_000
const KEEP_RUNS = 10
const SAMPLE_MS = 2_000
/** A suite that takes minutes and has run this long is stuck. */
const LIMIT_MINUTES = Number(process.env.CURSOR_TEST_LIMIT_MINUTES) || 20
/** How long output may stay open after `bun test` ended. */
const OUTPUT_GRACE_MS = 5_000
/** File times come from a coarser clock: up to one 4 ms kernel tick behind, and saved without its fraction. */
const FILE_CLOCK_LAG_MS = 5
const OUTPUT_LIMIT = 64 * 1024 * 1024
const PRINT_LIMIT = 48 * 1024

export interface Failure {
  file: string
  line?: string
  /** Describe blocks and test name, joined the way `-t` matches them. */
  name: string
  type: string
  detail: string
  ms: number
}

export interface Event {
  at: number
  event: string
  test?: string
  [key: string]: unknown
}

/** One test file's log: `test/diagnostics.ts` writes it. */
export interface FileLog {
  file: string
  pid: number
  events: Event[]
}

interface Sample {
  at: number
  cpu: number
  freeMb: number
}

const now = () => performance.timeOrigin + performance.now()
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`

function decode(text: string): string {
  return text.replace(/&(lt|gt|quot|apos|amp|#(\d+)|#x([0-9a-fA-F]+));/g, (_, name: string, dec?: string, hex?: string) =>
    dec ? String.fromCodePoint(Number(dec))
      : hex ? String.fromCodePoint(Number.parseInt(hex, 16))
        : ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name]!)
}

function attributes(tag: string): Record<string, string> {
  return Object.fromEntries([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, name, value]) => [name, decode(value!)]))
}

/** A test file as test/timings.json and the file logs name it; Bun prints `\\` on Windows. */
const fileName = (file: string) => file.replaceAll("\\", "/")

/** The failures and per-file times in Bun's JUnit report. */
export function readJunit(xml: string): { failures: Failure[]; files: Map<string, number>; tests: number } {
  const failures: Failure[] = []
  const files = new Map<string, number>()
  const suites: Record<string, string>[] = []
  let tests = 0
  const tag = /<(\/?)(testsuite|testcase)\b((?:"[^"]*"|[^">])*?)(\/?)>/g
  for (let match = tag.exec(xml); match; match = tag.exec(xml)) {
    const [, closing, element, rest, empty] = match
    if (closing) {
      if (element === "testsuite") suites.pop()
      continue
    }
    const found = attributes(rest!)
    if (element === "testsuite") {
      // The outer suite of a file is the file itself; the inner ones are describe blocks.
      if (suites.length === 0) files.set(fileName(found.file ?? found.name ?? ""), Number(found.time) * 1000)
      if (!empty) suites.push(found)
      continue
    }
    tests++
    if (empty) continue
    const end = xml.indexOf("</testcase>", tag.lastIndex)
    const body = xml.slice(tag.lastIndex, end < 0 ? undefined : end)
    if (end >= 0) tag.lastIndex = end + "</testcase>".length
    const failure = /<(?:failure|error)\b((?:"[^"]*"|[^">])*?)(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/.exec(body)
    if (!failure) continue
    const about = attributes(failure[1]!)
    failures.push({
      file: fileName(found.file ?? suites[0]?.file ?? ""),
      line: found.line,
      name: [...suites.slice(1).map((suite) => suite.name ?? ""), found.name ?? ""].join(" "),
      type: about.type ?? "Error",
      detail: decode(failure[2] ?? "").trim() || (about.message ?? ""),
      ms: Number(found.time) * 1000,
    })
  }
  return { failures, files, tests }
}

/**
 * What Bun printed for one failed test: its file's lines between the previous
 * result and its own. Bun repeats a file's name whenever another file's output
 * came in between, so the lines are collected per file. In GitHub Actions a file
 * is a `::group::`, and an `::error` line repeats the failure. A printed line can
 * belong to a neighbouring test: test/diagnostics.ts records whose it was.
 */
export function outputOf(log: string, file: string, name: string): string {
  const plain = (text: string) => text.replaceAll(" > ", " ")
  const header = /^(?:::group::)?(\S.*\.(?:test|spec|fixture)\.[cm]?[jt]sx?):$/
  const since = new Map<string, string[]>()
  let current = ""
  for (const line of log.split("\n")) {
    const started = header.exec(line)
    if (started) {
      current = fileName(started[1]!)
      continue
    }
    if (/^::(?:endgroup::|error )/.test(line)) continue
    const lines = since.get(current) ?? []
    since.set(current, lines)
    lines.push(line)
    const result = /^\((pass|fail|skip|todo)\) (.*?)(?: \[[\d.]+m?s\])?$/.exec(line)
    if (!result) continue
    if (result[1] === "fail" && current === file && plain(result[2]!) === plain(name)) return lines.join("\n").trim()
    since.delete(current)
  }
  return ""
}

export function readFileLogs(directory: string): FileLog[] {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory).filter((name) => name.endsWith(".jsonl")).map((name) => {
    const events = fs.readFileSync(path.join(directory, name), "utf8").split("\n").flatMap((line): Event[] => {
      try {
        return line ? [JSON.parse(line) as Event] : []
      } catch {
        return [] // The process was killed while it wrote this line.
      }
    })
    const about = events.find((event) => event.event === "file")
    return { file: String(about?.file ?? name), pid: Number(about?.pid), events }
  })
}

/** Tests that started and never ended: what ran when the run was cut or a worker died. */
export function unfinished(logs: FileLog[]): { file: string; test: string; at: number }[] {
  return logs.flatMap((log) => {
    const last = log.events.filter((event) => event.event === "start" || event.event === "end").at(-1)
    return last?.event === "start" ? [{ file: log.file, test: last.test ?? "", at: last.at }] : []
  })
}

function indent(text: string): string {
  return text.split("\n").map((line) => line && `    ${line}`).join("\n")
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  const half = Math.floor(limit / 2)
  return `${text.slice(0, half)}\n[${text.length - 2 * half} characters left out; the saved files have them]\n${text.slice(-half)}`
}

const shellWord = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

export interface Run {
  command: string
  reason: string
  exitCode: number | null
  signal: string | null
  startedAt: number
  ms: number
  failures: Failure[]
  logs: FileLog[]
  output: string
  samples: Sample[]
  fileTimes: Map<string, number>
  recorded: Record<string, number>
  tests: number
  /** What killed test processes left in their TMPDIR, by test file. */
  abandoned: Map<string, string[]>
}

/** Everything known about one failure, for someone who was not there. */
function describeFailure(run: Run, failure: Failure, index: number): string {
  const log = run.logs.find((candidate) => candidate.file === failure.file)
  const mine = (event: Event) => event.test === failure.name
  const start = log?.events.find((event) => event.event === "start" && mine(event))
  const end = log?.events.find((event) => event.event === "end" && mine(event))
  const place = failure.line ? `${failure.file}:${failure.line}` : failure.file
  // Not a test: an import error, or the preload's checks after the file's last test.
  const wholeFile = /^\((?:unnamed|unhandled error|worker crashed)\)$/.test(failure.name)
  const parts = [
    `${index}. ${place} - ${failure.name}`,
    `   ${failure.type} after ${seconds(failure.ms)}`,
    `   Rerun: bun test ./${failure.file}${wholeFile ? "" : ` -t ${shellWord(`^${failure.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)}`}`,
  ]
  const recorded = run.recorded[failure.file]
  const took = run.fileTimes.get(failure.file)
  if (took !== undefined) {
    parts.push(`   The file took ${seconds(took)}${recorded === undefined ? "; no recorded time" : `; recorded time ${seconds(recorded)}`}.`)
  }
  if (log) {
    const earlier = run.logs.filter((other) => other.pid === log.pid && other !== log && other.events[0]!.at < log.events[0]!.at)
      .sort((a, b) => a.events[0]!.at - b.events[0]!.at)
    parts.push(`   Worker process ${log.pid}${earlier.length ? `, which had run ${earlier.length} file(s), last ${earlier.slice(-3).map((other) => other.file).join(", ")}` : ", as its first file"}.`)
    const before = log.events.filter((event) => event.event === "end" && (!start || event.at < start.at)).slice(-3)
    if (before.length) parts.push(`   Tests just before it in the file: ${before.map((event) => event.test).join(" | ")}`)
  } else {
    parts.push(`   No diagnostics were recorded for this file; recorded: ${run.logs.map((other) => other.file).slice(0, 10).join(", ") || "none"}`)
  }
  if (failure.name === "(worker crashed)" && log) {
    parts.push(`   Test it was running: ${unfinished([log])[0]?.test ?? "none"}`)
  }
  if (start) {
    const until = end?.at ?? start.at + Math.max(failure.ms, 1)
    const during = run.samples.filter((sample) => sample.at >= start.at - SAMPLE_MS && sample.at <= until + SAMPLE_MS)
    if (during.length) {
      parts.push(`   Machine meanwhile: CPU ${Math.round(Math.max(...during.map((sample) => sample.cpu)))}% at most, ${Math.min(...during.map((sample) => sample.freeMb))} MB free at least.`)
    }
    const beside = run.logs.filter((other) => other !== log).flatMap((other) => {
      const running = other.events.filter((event) => event.event === "start" && event.at <= until).at(-1)
      const ended = running && other.events.find((event) => event.event === "end" && event.at >= running.at)
      return running && (!ended || ended.at >= start.at) ? [`${other.file} (${running.test})`] : []
    })
    if (beside.length) parts.push(`   Running beside it: ${beside.join(" | ")}`)
  }
  parts.push("", "   Error:", indent(clip(failure.detail, 8_000)))
  const printed = (log?.events ?? []).filter((event) => event.event === "printed" && mine(event)).map((event) => String(event.text))
  if (printed.length) parts.push("", "   Printed by the test:", indent(clip(printed.join("\n"), 12_000)))
  const output = outputOf(run.output, failure.file, failure.name)
  if (output) parts.push("", "   Output of the run at that point:", indent(clip(output, 12_000)))
  for (const event of log?.events ?? []) {
    if (event.event === "note" && mine(event)) {
      parts.push("", `   Note, ${String(event.label)}:`, indent(clip(String(event.detail), 8_000)))
    }
    if (event.event === "slow" && mine(event)) {
      const { processes, handles, tmp } = event as unknown as { processes: string[]; handles: string[]; tmp: { path: string; size: number }[] }
      parts.push("", "   When it ended, still running:", indent(processes.join("\n") || "(nothing)"),
        `   Open handles: ${handles.join(", ") || "none"}`,
        `   In TMPDIR: ${tmp.map((entry) => `${entry.path} (${entry.size})`).join(", ") || "nothing"}`)
    }
    if (event.event === "left" && wholeFile) {
      const { entries, saved, savedIn, processes } = event as unknown as {
        entries: { path: string; type: string; size: number; modified: string }[]
        saved: string[]
        savedIn: string
        processes: string[]
      }
      parts.push("", "   Left in TMPDIR:", indent(entries.map((entry) => `${entry.modified} ${entry.type} ${entry.size} ${entry.path}`).join("\n")),
        `   ${saved.length} of them saved in files/${savedIn}/.`, "   Still running:", indent(processes.join("\n") || "(nothing)"))
      // The test that was running when an entry was last changed probably wrote it.
      for (const entry of entries.slice(0, 5)) {
        const at = Date.parse(entry.modified)
        const starts = log!.events.filter((candidate) => candidate.event === "start" && candidate.at <= at + FILE_CLOCK_LAG_MS)
        const running = starts.filter((candidate, index) => candidate.at > at || (starts[index + 1]?.at ?? Infinity) > at)
        if (running.length) parts.push(`   ${entry.path} last changed during: ${running.map((candidate) => candidate.test).join(" or ")}`)
      }
    }
  }
  return parts.join("\n")
}

export function report(run: Run): string {
  const cut = run.reason !== "failed"
  const parts = [
    `${run.failures.length} failure(s) in ${run.tests} tests; the run ${run.reason} after ${seconds(run.ms)} (exit ${run.exitCode ?? "none"}${run.signal ? `, ${run.signal}` : ""}).`,
    `Command: ${run.command}`,
  ]
  for (const [index, failure] of run.failures.entries()) parts.push("", describeFailure(run, failure, index + 1))
  const running = unfinished(run.logs)
  if (running.length) {
    parts.push("", cut ? "Running when the run was cut:" : "Started and never ended (its process died, or the file stopped):")
    for (const { file, test, at } of running) {
      parts.push(`  ${file} - ${test} (for ${seconds(run.startedAt + run.ms - at)})`)
      for (const event of run.logs.find((log) => log.file === file)!.events) {
        if (event.event === "note" && event.test === test) parts.push(`   Note, ${String(event.label)}:`, indent(clip(String(event.detail), 8_000)))
      }
    }
  }
  for (const [file, entries] of run.abandoned) {
    parts.push("", `Removed from the TMPDIR of ${file}, whose process was killed:`, indent(entries.join("\n") || "(empty)"))
  }
  if (run.failures.length === 0) {
    parts.push("", "No test reported a failure. The end of the output:", indent(run.output.trimEnd().split("\n").slice(-60).join("\n")))
  }
  const slower = [...run.fileTimes].filter(([file, ms]) => run.recorded[file] !== undefined && ms > 2_000 && ms > 2 * run.recorded[file]!)
    .sort(([, a], [, b]) => b - a).slice(0, 10)
  if (slower.length) {
    parts.push("", "Files that took over twice their recorded time:",
      ...slower.map(([file, ms]) => `  ${file}: ${seconds(ms)}, recorded ${seconds(run.recorded[file]!)}`))
  }
  return `${parts.join("\n")}\n`
}

/** Processes this run started, as `pid parent ... command` rows. */
function descendants(root: number): { pid: number; row: string }[] {
  const listing = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)\" }"], { encoding: "utf8", timeout: 20_000, windowsHide: true })
    : spawnSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,etime=,args="], { encoding: "utf8", timeout: 5_000 })
  const rows = (listing.stdout ?? "").split("\n").map((row) => row.trim()).filter(Boolean).map((row) => {
    const [pid, parent] = row.split(/\s+/).map(Number)
    return { pid: pid!, parent: parent!, row: row.slice(0, 400) }
  })
  const owned = new Set([root])
  for (let grew = true; grew;) {
    grew = false
    for (const { pid, parent } of rows) {
      if (owned.has(parent) && !owned.has(pid)) {
        owned.add(pid)
        grew = true
      }
    }
  }
  return rows.filter(({ pid }) => owned.has(pid))
}

/**
 * Removes the TMPDIR of each test process that was killed before it could, and
 * says what was in it. test/preload.ts makes these directories; a path that
 * does not look like one of them is left alone.
 */
export function removeAbandoned(logs: FileLog[]): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const log of logs) {
    const tmp = log.events.find((event) => event.event === "file")?.tmp
    if (typeof tmp !== "string" || path.dirname(tmp) !== path.resolve(os.tmpdir()) || !path.basename(tmp).startsWith("cursor-test-") || !fs.existsSync(tmp)) continue
    const real = path.join(tmp, "real")
    let entries: string[] = []
    try {
      entries = (fs.readdirSync(real, { recursive: true }) as string[]).sort().slice(0, 50)
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch (error) {
      entries.push(`(not removed: ${error instanceof Error ? error.message : String(error)})`)
    }
    found.set(log.file, entries)
  }
  return found
}

function stop(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // Already gone.
    }
  }
}

function version(command: string, args = ["--version"]): string | null {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 5_000, windowsHide: true })
  return result.status === 0 ? `${result.stdout}${result.stderr}`.trim().split("\n")[0]! : null
}

/** Names of the settings that can change a result, never their values. */
function settingNames(): string[] {
  return Object.keys(process.env).filter((name) => /^(CURSOR|OPENCODE|XDG|BUN|NODE|REVIEW)_|^(TMPDIR|SHELL|ZDOTDIR|LANG|LC_ALL|TZ)$/.test(name)).sort()
}

function environment(): Record<string, unknown> {
  const cpus = os.cpus()
  const status = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8", timeout: 10_000, windowsHide: true })
  return {
    commit: version("git", ["rev-parse", "HEAD"]),
    changedFiles: status.status === 0 ? status.stdout.split("\n").filter(Boolean).slice(0, 100) : null,
    system: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpu: `${cpus.length} x ${cpus[0]?.model ?? "unknown"}`,
    memoryMb: Math.round(os.totalmem() / 1048576),
    versions: {
      bun: Bun.version,
      node: version("node"),
      python3: version(process.platform === "win32" ? "python" : "python3"),
      git: version("git"),
      bash: version("bash"),
      zsh: version("zsh"),
    },
    settingsPresent: settingNames(),
    ci: process.env.GITHUB_ACTIONS ? {
      run: process.env.GITHUB_RUN_ID,
      attempt: process.env.GITHUB_RUN_ATTEMPT,
      job: process.env.GITHUB_JOB,
      image: `${process.env.ImageOS ?? "unknown"} ${process.env.ImageVersion ?? ""}`.trim(),
    } : null,
  }
}

function cpuTimes(): { idle: number; total: number } {
  let idle = 0
  let total = 0
  for (const { times } of os.cpus()) {
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { idle, total }
}

function recordedTimes(): Record<string, number> {
  try {
    return (JSON.parse(fs.readFileSync(TIMINGS, "utf8")) as { files: Record<string, number> }).files
  } catch {
    return {}
  }
}

/** Arguments `bun test` gets. The caller's own come last and win. */
export function testArguments(extra: string[], junit: string, cores = os.availableParallelism()): string[] {
  const has = (name: string) => extra.some((argument) => argument === name || argument.startsWith(`${name}=`))
  return [
    "test",
    ...(has("--parallel") ? [] : [`--parallel=${Math.max(2, Math.ceil(cores * 1.5))}`]),
    ...(has("--timeout") ? [] : [`--timeout=${TEST_LIMIT_MS}`]),
    ...(has("--timings") ? [] : [`--timings=${TIMINGS}`]),
    "--reporter=junit",
    `--reporter-outfile=${junit}`,
    ...extra,
  ]
}

/**
 * Passes on the whole lines of one stream, without credentials and colours. A
 * read can end inside a credential, so each stream has its own unfinished line:
 * joined with the other stream's text, neither half would be recognized.
 */
export function cleanLines(save: (text: string) => void, environment?: Record<string, string | undefined>) {
  const strip = lineRedactor(environment)
  let partial = ""
  const write = (text: string) => {
    const lines = (partial + text).split("\n")
    partial = lines.pop()!
    // Colours help a terminal, not a saved log.
    if (lines.length) save(lines.map((line) => `${strip(line.replace(/\u001b\[[\d;]*[A-Za-z]/g, "").replace(/\r$/, ""))}\n`).join(""))
  }
  return { write, end: () => { if (partial) write("\n") } }
}

async function main(extra: string[]): Promise<number> {
  const results = path.resolve(process.env.CURSOR_TEST_RESULTS || "test-results")
  const directory = path.join(results, `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`)
  const files = path.join(directory, "files")
  fs.mkdirSync(files, { recursive: true })
  // Bun writes it with whatever the tests printed: never where CI would upload it.
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), "test-junit-"))
  const rawJunit = path.join(raw, "junit.xml")
  const args = testArguments(extra, rawJunit)
  const redact = redactor()
  const startedAt = now()

  const child = spawn(process.execPath, args, { env: { ...process.env, CURSOR_TEST_DIAGNOSTICS: files }, stdio: ["inherit", "pipe", "pipe"], windowsHide: true })

  const kept = fs.openSync(path.join(directory, "output.log"), "w")
  const chunks: string[] = []
  let size = 0
  const save = (clean: string): void => {
    if (size > OUTPUT_LIMIT) return
    size += clean.length
    if (size > OUTPUT_LIMIT) clean += `[output after the first ${OUTPUT_LIMIT / 1048576} MiB was not saved]\n`
    chunks.push(clean)
    fs.writeSync(kept, clean)
  }
  const streams = [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const
  const ends = streams.map(([stream, target]) => {
    const lines = cleanLines(save)
    stream.setEncoding("utf8")
    stream.on("data", (text: string) => {
      target.write(text)
      lines.write(text)
    })
    return lines.end
  })

  const samples: Sample[] = []
  let last = cpuTimes()
  const sampler = setInterval(() => {
    const next = cpuTimes()
    const total = next.total - last.total
    samples.push({
      at: now(),
      cpu: total > 0 ? 100 * (1 - (next.idle - last.idle) / total) : 0,
      freeMb: Math.round(os.freemem() / 1048576),
    })
    last = next
  }, SAMPLE_MS)

  let reason = "failed"
  let stuck: string[] = []
  const cut = (why: string) => {
    if (reason !== "failed") return
    reason = why
    const running = descendants(child.pid!)
    stuck = running.map(({ row }) => redact(row))
    stop([child.pid!, ...running.map(({ pid }) => pid)])
  }
  const limit = setTimeout(() => cut(`was stopped at its ${LIMIT_MINUTES}-minute limit`), LIMIT_MINUTES * 60_000)
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  for (const signal of signals) process.on(signal, () => cut(`was cancelled by ${signal}`))

  const [exitCode, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code, by) => resolve([code, by]))
    // A process a test left behind can hold the output open; the run is over.
    child.once("exit", (code, by) => setTimeout(() => resolve([code, by]), OUTPUT_GRACE_MS).unref())
  })
  child.stdout.destroy()
  child.stderr.destroy()
  clearInterval(sampler)
  clearTimeout(limit)
  for (const end of ends) end()
  fs.closeSync(kept)
  const ms = now() - startedAt
  const xml = fs.existsSync(rawJunit) ? redact(fs.readFileSync(rawJunit, "utf8")) : ""
  fs.rmSync(raw, { recursive: true, force: true })
  const logs = readFileLogs(files)
  const abandoned = removeAbandoned(logs)

  if (exitCode === 0 && reason === "failed" && process.env.CURSOR_TEST_KEEP !== "1") {
    fs.rmSync(directory, { recursive: true, force: true })
    // Only an empty one: it can hold earlier runs, or belong to the caller.
    try {
      fs.rmdirSync(results)
    } catch {
      // Not empty.
    }
    return 0
  }

  if (xml) fs.writeFileSync(path.join(directory, "junit.xml"), xml)
  const { failures, files: fileTimes, tests } = readJunit(xml)
  const run: Run = {
    command: ["bun", ...args.map((argument) => argument.replace(rawJunit, "junit.xml"))].join(" "),
    reason: exitCode === 0 && reason === "failed" ? "passed" : reason,
    exitCode, signal, startedAt, ms, failures, fileTimes, tests, samples,
    logs, abandoned,
    output: chunks.join(""),
    recorded: recordedTimes(),
  }
  let text = redact(report(run))
  if (stuck.length) text += `\nProcesses when it was cut:\n${indent(stuck.join("\n"))}\n`
  fs.writeFileSync(path.join(directory, "report.txt"), text)
  fs.writeFileSync(path.join(directory, "run.json"), `${redact(JSON.stringify({
    command: run.command, reason: run.reason, exitCode, signal, started: new Date(startedAt).toISOString(), ms: Math.round(ms),
    ...environment(),
    fileTimes: Object.fromEntries([...fileTimes].sort(([, a], [, b]) => b - a)
      .map(([file, took]) => [file, { ms: Math.round(took), recorded: run.recorded[file] ?? null }])),
    samples: samples.map((sample) => ({ at: Math.round(sample.at - startedAt), cpu: Math.round(sample.cpu), freeMb: sample.freeMb })),
  }, null, 2))}\n`)

  if (run.reason !== "passed") {
    const shown = clip(text, PRINT_LIMIT)
    process.stdout.write(`\nTEST_REPORT_BEGIN\n${shown}TEST_REPORT_END\n`)
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Test failures\n\n\`\`\`\`text\n${shown}\n\`\`\`\`\n`)
    }
  }
  console.log(`Test diagnostics kept in ${directory}`)
  for (const old of fs.readdirSync(results).filter((name) => /^run-\d{4}-/.test(name)).sort().slice(0, -KEEP_RUNS)) {
    fs.rmSync(path.join(results, old), { recursive: true, force: true })
  }
  if (run.reason === "passed") return 0
  return exitCode || 1
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
