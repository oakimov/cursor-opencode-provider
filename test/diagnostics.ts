import { expect } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { format } from "node:util"
import { listProcesses, withDescendants } from "../scripts/lib/processes.js"
import { redactor } from "../scripts/lib/redact.js"

/**
 * What a test file did, saved while it runs, so a failure can be explained
 * after TMPDIR is gone. `bun run test` (`scripts/run-tests.ts`) names a
 * directory outside TMPDIR, reads these logs when the run fails and removes
 * them when it passes. A plain `bun test` names none and nothing is written.
 *
 * Each test file writes one JSON line per event, at once, so the log also
 * shows which test was running when its process was killed. Credentials are
 * stripped before a line is written.
 */
export const DIAGNOSTICS_ENV = "CURSOR_TEST_DIAGNOSTICS"

const directory = process.env[DIAGNOSTICS_ENV]
// A `bun test` that a test starts must not write into this run's logs.
delete process.env[DIAGNOSTICS_ENV]

// Kept from before any test replaces them.
const { appendFileSync, mkdirSync, writeFileSync, readFileSync, readdirSync, lstatSync } = fs
const longPath = fs.realpathSync.native
const redact = redactor()
const stem = `${process.pid}-${Math.round(performance.now() * 1000)}`

/** A test at least this long has its processes and temp files saved. */
const SLOW_MS = 4_500
const NOTE_LIMIT = 16 * 1024
const COPY_LIMIT = 256 * 1024
const ENTRY_LIMIT = 200
const PRINT_LIMIT = 200

let current: { name: string; startedAt: number; printed: number } | undefined

const now = () => performance.timeOrigin + performance.now()

function write(event: string, detail: Record<string, unknown>): void {
  if (!directory) return
  try {
    const line = JSON.stringify({ at: now(), event, ...detail }, (_, value) => typeof value === "string" ? redact(value) : value)
    appendFileSync(path.join(directory, `${stem}.jsonl`), `${line}\n`)
  } catch {
    // Diagnostics never change a test's result.
  }
}

/** The end of a long text says more about a failure than its start; keep both. */
function shorten(text: string): string {
  if (text.length <= NOTE_LIMIT) return text
  const half = NOTE_LIMIT / 2
  return `${text.slice(0, half)}\n[${text.length - NOTE_LIMIT} characters left out here]\n${text.slice(-half)}`
}

/**
 * Save something that explains the running test should it fail, such as what a
 * child process printed. It appears in the failure report under `label`.
 */
export function note(label: string, detail: unknown): void {
  if (!directory) return
  const text = typeof detail === "string" ? detail : JSON.stringify(detail, null, 2) ?? String(detail)
  write("note", { test: current?.name, label, detail: shorten(redact(text)) })
}

/** Save how a child process ended. Returns the result, so a call can be wrapped in place. */
export function noteProcess<T extends {
  status?: number | null
  signal?: string | null
  error?: Error
  stdout?: unknown
  stderr?: unknown
}>(command: string, result: T): T {
  if (directory) {
    const safe = redact(command)
    note(`process: ${safe.length > 400 ? `${safe.slice(0, 400)}…` : safe}`, [
      `status=${result.status ?? "none"} signal=${result.signal ?? "none"}${result.error ? ` error=${result.error.message}` : ""}`,
      `stdout:\n${String(result.stdout ?? "")}`,
      `stderr:\n${String(result.stderr ?? "")}`,
    ].join("\n"))
  }
  return result
}

/** The processes this test file started and that still run. Listing them takes Windows too long. */
function processes(): string[] {
  if (process.platform === "win32") return []
  try {
    const all = listProcesses()
    return withDescendants(all.filter(({ pid }) => pid === process.pid), all).map(({ row }) => row)
  } catch {
    return []
  }
}

interface Entry {
  path: string
  type: string
  size: number
  modified: string
  modifiedMs: number
}

/** Every entry under `root`, up to a limit, without following links. */
function entries(root: string, names?: string[]): Entry[] {
  const found: Entry[] = []
  const visit = (relative: string) => {
    if (found.length >= ENTRY_LIMIT) return
    try {
      const stat = lstatSync(path.join(root, relative))
      const type = stat.isDirectory() ? "directory" : stat.isSymbolicLink() ? "link" : stat.isFile() ? "file" : "other"
      found.push({ path: relative, type, size: stat.size, modified: stat.mtime.toISOString(), modifiedMs: stat.mtimeMs })
      if (type === "directory") for (const name of readdirSync(path.join(root, relative)).sort()) visit(path.join(relative, name))
    } catch {
      // Gone or unreadable: the rest still helps.
    }
  }
  try {
    for (const name of names ?? readdirSync(root).sort()) visit(name)
  } catch {
    // The root itself is gone.
  }
  return found
}

/** Save the leftover entries themselves: a listing says what, the content says who. */
export function saveLeftovers(root: string, names: string[]): void {
  if (!directory) return
  const left = entries(root, names)
  const saved: string[] = []
  for (const entry of left) {
    // Archive paths are visible too. Omit a sensitive path so two redacted
    // names cannot overwrite each other.
    if (entry.type !== "file" || entry.size > COPY_LIMIT || redact(entry.path) !== entry.path) continue
    try {
      const bytes = readFileSync(path.join(root, entry.path))
      if (bytes.includes(0)) continue
      const target = path.join(directory, `${stem}-left`, entry.path)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, redact(bytes.toString("utf8")))
      saved.push(entry.path)
    } catch {
      // As above.
    }
  }
  write("left", { entries: left, saved, savedIn: `${stem}-left`, processes: processes() })
}

/**
 * When this log was last written, by the clock that dates files. That clock can
 * be milliseconds behind or ahead of the one that dates events, so only this
 * tells which test was running when a file changed.
 */
function fileClock(): number | undefined {
  try {
    return lstatSync(path.join(directory!, `${stem}.jsonl`)).mtimeMs
  } catch {
    return undefined
  }
}

export function testStarted(): void {
  if (!directory) return
  const state = (expect as unknown as { getState?: () => { currentTestName?: string } }).getState?.()
  current = { name: state?.currentTestName ?? "(unnamed)", startedAt: performance.now(), printed: 0 }
  write("start", { test: current.name, fileClock: fileClock() })
}

export function testEnded(tmp: string): void {
  if (!directory || !current) return
  const ms = performance.now() - current.startedAt
  if (ms >= SLOW_MS) {
    write("slow", {
      test: current.name,
      ms,
      processes: processes(),
      handles: (process as unknown as { getActiveResourcesInfo?: () => string[] }).getActiveResourcesInfo?.() ?? [],
      tmp: entries(tmp),
    })
  }
  write("end", { test: current.name, ms })
  current = undefined
}

/**
 * Save what the code prints with the test that ran. Bun's parallel output can
 * show a line under a neighbouring test. Output of `process.stdout` and of
 * child processes is only in output.log.
 */
function recordConsole(): void {
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    const print = console[method]
    console[method] = (...args: unknown[]) => {
      if (current && current.printed++ < PRINT_LIMIT) {
        let text: string
        try {
          text = shorten(redact(format(...args)))
        } catch {
          text = "(an argument could not be formatted)"
        }
        write("printed", { test: current.name, text })
      }
      print.apply(console, args)
    }
  }
}

/**
 * A file as the runner names it. On Windows one of the two paths can use short
 * names (`C:\\Users\\RUNNER~1`) and the other long ones; `native` expands them.
 */
export function projectPath(directory: string, file: string): string {
  const resolved = (name: string) => {
    try {
      return longPath(name)
    } catch {
      return name
    }
  }
  return path.relative(resolved(directory), resolved(file)).split(path.sep).join("/")
}

/** `tmp` is this process's own TMPDIR root, which the runner removes if the process is killed. */
export function fileStarted(tmp: string): void {
  if (directory) recordConsole()
  write("file", { file: projectPath(process.cwd(), Bun.main), pid: process.pid, tmp })
}

export function fileEnded(): void {
  write("file-end", {})
}
