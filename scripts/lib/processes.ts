// Lists the machine's processes and stops chosen ones. The test runner, its
// diagnostics and the tests' own cleanup share it.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"

export interface ProcessEntry {
  pid: number
  ppid: number
  /** The process group; 0 on Windows, which has none. */
  pgid: number
  /** The command line, never the environment. */
  command: string
  /** For a person: pid, parent, group, state, age and command. */
  row: string
}

const hasProcfs = () => fs.existsSync("/proc/self/stat")

function entry(pid: number, ppid: number, pgid: number, state: string, age: string, command: string): ProcessEntry {
  return { pid, ppid, pgid, command, row: `${pid} ${ppid} ${pgid} ${state} ${age} ${command.replace(/\s*\n\s*/g, " ").slice(0, 400)}` }
}

/** Linux: minimal images have no `ps`. */
function fromProcfs(): ProcessEntry[] {
  return fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8")
      // The program's name can hold a parenthesis and spaces too.
      const [state, ppid, pgid, ...more] = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      // Its start in ticks since boot; every Linux system counts 100 a second here.
      const age = Math.max(0, Math.round(os.uptime() - Number(more[16]) / 100))
      const command = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll("\0", " ").trim()
      return [entry(Number(name), Number(ppid), Number(pgid), state!, `${age}s`, command || stat.slice(stat.indexOf("("), stat.lastIndexOf(")") + 1))]
    } catch {
      return [] // It ended meanwhile.
    }
  })
}

/** A busy macOS can kill `ps`, so it gets a few tries. */
function ps(args: string[]): string[] {
  let failure = ""
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = spawnSync("ps", args, { encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024 * 1024 })
    if (result.status === 0) return result.stdout.split("\n").filter((line) => line.trim() && Number.parseInt(line, 10) !== result.pid)
    failure = `ps ended with ${result.error?.message ?? result.signal ?? result.status}: ${result.stderr ?? ""}`
    Bun.sleepSync(25)
  }
  throw new Error(`Cannot list the processes: ${failure}`)
}

function fromPs(): ProcessEntry[] {
  return ps(["-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,etime=,command="]).flatMap((line) => {
    const [, pid, ppid, pgid, state, age, command] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line) ?? []
    return pid ? [entry(Number(pid), Number(ppid), Number(pgid), state!, age!, command!)] : []
  })
}

/** As JSON: a command line can hold line breaks. */
function fromWindows(): ProcessEntry[] {
  const result = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,Name | ConvertTo-Json -Compress"],
  { encoding: "utf8", timeout: 20_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  if (result.status !== 0) throw new Error(`Cannot list the processes: ${result.error?.message ?? result.stderr}`)
  const found = JSON.parse(result.stdout) as { ProcessId: number; ParentProcessId: number; CommandLine: string | null; Name: string | null }[]
  return found.filter(({ ProcessId }) => ProcessId !== result.pid)
    .map((one) => entry(one.ProcessId, one.ParentProcessId, 0, "-", "-", one.CommandLine ?? one.Name ?? ""))
}

/** Every process that still runs. Throws when the system does not say. */
export function listProcesses(): ProcessEntry[] {
  const all = process.platform === "win32" ? fromWindows() : hasProcfs() ? fromProcfs() : fromPs()
  // One that ended and waits for its parent to notice does nothing any more.
  return all.filter(({ row }) => !/^\d+ \d+ \d+ [ZX]/.test(row))
}

/** `roots` with everything they started, parents first. */
export function withDescendants(roots: ProcessEntry[], all: ProcessEntry[]): ProcessEntry[] {
  const found = new Set(roots)
  for (const parent of found) {
    for (const one of all) if (one.ppid === parent.pid) found.add(one)
  }
  return [...found]
}

/**
 * The processes that name one of `names` in their command line and, on Linux,
 * in their environment, working directory or open files. macOS and Windows do
 * not show those of another process.
 */
export function usersOf(names: string[], all: ProcessEntry[]): ProcessEntry[] {
  if (names.length === 0) return []
  const named = (text: string) => names.some((name) => text.includes(name))
  const procfs = hasProcfs()
  const read = (find: () => string[]) => {
    try {
      return find()
    } catch {
      return [] // It ended, or belongs to someone else.
    }
  }
  const link = (file: string) => read(() => [fs.readlinkSync(file)])
  return all.filter(({ pid, command }) => named(command) || (procfs && (
    read(() => [fs.readFileSync(`/proc/${pid}/environ`, "utf8")]).some(named)
    || link(`/proc/${pid}/cwd`).some(named)
    || read(() => fs.readdirSync(`/proc/${pid}/fd`)).some((fd) => link(`/proc/${pid}/fd/${fd}`).some(named)))))
}

/**
 * Stops what `find` finds until it finds nothing, because a process can start
 * another before it is stopped. `left` is what still runs at the limit.
 */
export async function stopProcesses(find: () => ProcessEntry[], limitMs: number): Promise<{ stopped: ProcessEntry[]; left: ProcessEntry[] }> {
  const stopped = new Map<number, ProcessEntry>()
  const end = Date.now() + limitMs
  for (;;) {
    const found = find()
    if (found.length === 0 || (stopped.size > 0 && Date.now() >= end)) return { stopped: [...stopped.values()], left: found }
    for (const one of found) {
      stopped.set(one.pid, one)
      try {
        process.kill(one.pid, "SIGKILL")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
