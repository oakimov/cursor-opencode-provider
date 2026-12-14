/**
 * All provider children use `windowsHide` and their own stdio. Only an
 * explicit worker shell request starts a command interpreter.
 *
 * On Windows a console program started by a process without a console (the
 * OpenCode 2.x background service) gets a new, visible console window unless
 * it is created hidden. Both runtimes create it with `CREATE_NO_WINDOW` only
 * when `windowsHide` is set and no stdio handle is inherited, so a child here
 * never inherits one. A shell would be a second console process, and the
 * `*Sync` calls copy a child's stderr into the host's unless stdio is given.
 * `test/architecture.test.ts` keeps `node:child_process` out of every other
 * source module.
 */
import { execFile, spawn, spawnSync } from "node:child_process"

/**
 * Stdout of `file` run with `args`. Rejects with the `execFile` error when the
 * command cannot start, exits nonzero or is killed at `timeoutMs` (`killed`).
 */
export function runFile(
  file: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs: number; readonly signal?: AbortSignal; readonly maxBuffer?: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd, encoding: "utf8", timeout: options.timeoutMs, windowsHide: true,
        signal: options.signal,
        ...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
      },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      },
    )
  })
}

/** Stdout of `file` run with `args` when it exits 0; `undefined` when it cannot start, fails or times out. */
export function runFileSync(
  file: string, args: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv,
): string | undefined {
  const { status, stdout } = spawnSync(file, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  return status === 0 ? stdout : undefined
}

/** Stream an authorized worker command. Only explicit shell requests select
 * an interpreter. Direct commands keep every argument literal. */
export function spawnWorkerCommand(
  command: string, args: readonly string[], shell: boolean,
  options: { cwd: string; env: NodeJS.ProcessEnv; detached: boolean },
) {
  const hidden = { ...options, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] }
  if (!shell) return spawn(command, args, hidden)
  if (process.platform !== "win32") return spawn("/bin/sh", ["-c", command], hidden)
  return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
    ...hidden, windowsVerbatimArguments: true,
  })
}
