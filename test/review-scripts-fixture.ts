import { spawnSync, type SpawnSyncReturns } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { noteProcess } from "./diagnostics.js"
import { systemPath } from "./system-path.js"

/** Shared by the tests of the shell and Python review scripts. */

export const root = path.resolve(import.meta.dir, "..")
export const SYSTEM_PATH = systemPath()
export const secret = "crsr_" + "testsecretvalue"

type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; input?: string }
type RunResult = { status: number; stdout: string; stderr: string }

function spawnOptions(options: RunOptions) {
  return {
    cwd: options.cwd ?? root,
    encoding: "utf8" as const,
    env: { ...(options.env ?? process.env), PYTHONDONTWRITEBYTECODE: "1" },
    input: options.input,
  }
}

function runResult(result: SpawnSyncReturns<string>): RunResult {
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  }
}

/** Runs a program with its own argv; shells go through `bash`. */
export function run(command: string, args: string[], options: RunOptions = {}): RunResult {
  return runResult(noteProcess([command, ...args].join(" "), spawnSync(command, args, spawnOptions(options))))
}

/**
 * Runs bash. Its arguments may be read as shell code, so paths reach a script
 * through `cwd` or `env`, never through `args`.
 */
export function bash(args: string[], options: RunOptions & { shell?: "bash" | "/bin/bash" } = {}): RunResult {
  return runResult(noteProcess(["bash", ...args].join(" "), spawnSync(options.shell ?? "bash", args, spawnOptions(options))))
}

export function without(names: string[], extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra }
  for (const name of names) delete env[name]
  return env
}

export function textEvent(text: string): string {
  return JSON.stringify({ type: "text", part: { type: "text", text } })
}

export function hostKernel(): string {
  return spawnSync("uname", ["-s"], { encoding: "utf8" }).stdout.trim()
}

export function selectedPython(): string {
  const result = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" })
  const found = (result.stdout || "").trim()
  if (result.status !== 0 || !found.startsWith("/")) throw new Error(result.stderr || "python3 is required")
  return found
}

export function writeTimeoutAdapter(file: string, python: string): void {
  fs.writeFileSync(
    file,
    `#!${python}
import os, subprocess, sys
seconds = float(sys.argv[1])
log = os.environ.get("TIMEOUT_LOG")
if log:
    with open(log, "a", encoding="utf-8") as handle:
        handle.write(" ".join(sys.argv[1:]) + "\\n")
command = sys.argv[2:]
try:
    completed = subprocess.run(command, timeout=seconds)
except subprocess.TimeoutExpired:
    raise SystemExit(124)
raise SystemExit(completed.returncode)
`,
  )
  fs.chmodSync(file, 0o755)
}

export function reply(stdout: string, code: string | number = 0): { status: number; output: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "live-reply-"))
  const stdoutPath = path.join(directory, "stdout")
  const stderrPath = path.join(directory, "stderr")
  fs.writeFileSync(stdoutPath, stdout)
  fs.writeFileSync(stderrPath, "")
  try {
    const result = run(
      "python3",
      [path.join(root, "scripts/live-reply.py"), stdoutPath, stderrPath, String(code), "cursor/composer-2.5"],
      { env: { ...process.env, CURSOR_API_KEY: secret } },
    )
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

/** An env without PATH still finds the system tools, NixOS included. */
export function bashHere(script: string, env?: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
  return bash(["-c", script], { env: env && !("PATH" in env) ? { PATH: SYSTEM_PATH, ...env } : env })
}
