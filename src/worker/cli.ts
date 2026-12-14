#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import path from "node:path"
import { liveWorkerStatus, startCursorWorker, stopCursorWorker } from "./index.js"
import { resolvePoolMode } from "./pool.js"

const USAGE = `Usage:
  cursor-opencode-worker start --dir <workspace> --server <url> [--name <display-name>] [--debug | --debug-intercept]
  cursor-opencode-worker status --dir <workspace> [--json]
  cursor-opencode-worker stop --dir <workspace>

  --name <display-name>  Worker name shown in Cursor's My Machines
  --agent <agent>        OpenCode agent for claimed sessions`

export type WorkerCommand =
  | { command: "start"; options: StartFlags }
  | { command: "stop"; workspace: string }
  | { command: "status"; workspace: string; json: boolean }

export type StartFlags = {
  workspace: string
  server: string
  endpoint?: string
  name?: string
  workerId?: string
  idleTimeoutSec?: number
  debug?: "observe" | "intercept"
  ghostMode: boolean
  labels: Array<{ key: string; value: string }>
  permissionMode: "unattended" | "interactive"
  permissionsFile?: string
  agent?: string
  serverAuthorization?: string
  pool?: string
  apiKey?: string
  authTokenFile?: string
  workspaces: string[]
}

export function parseWorkerArgs(
  argv: readonly string[],
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): WorkerCommand {
  const [command, ...rest] = argv
  if (command !== "start" && command !== "stop" && command !== "status") {
    throw new Error(USAGE)
  }
  const flags = readFlags(rest)
  if ((flags.has("debug") || flags.has("debug-intercept")) && command !== "start") {
    throw new Error("Debug flags require start")
  }
  if (flags.has("debug") && flags.has("debug-intercept")) throw new Error("Choose --debug or --debug-intercept")
  const workspace = path.resolve(cwd, flags.get("dir") ?? ".")
  if (command === "status") return { command, workspace, json: flags.has("json") }
  if (command === "stop") return { command, workspace }
  const server = flags.get("server")
  if (!server) throw new Error("start requires --server <opencode-url>")
  const mode = flags.get("permission-mode") ?? "unattended"
  if (mode !== "unattended" && mode !== "interactive") {
    throw new Error("--permission-mode must be unattended or interactive")
  }
  const workspaces = [workspace]
  for (const dir of flags.getAll("worker-dir") ?? []) {
    const resolved = path.resolve(cwd, dir)
    if (!workspaces.includes(resolved)) workspaces.push(resolved)
  }
  const pool = resolvePoolMode({
    poolFlag: flags.has("pool") || flags.has("single-use"),
    poolValue: flags.get("pool"),
    singleUse: flags.has("single-use"),
    poolName: flags.get("pool-name") ?? (env.CURSOR_WORKER_POOL_NAME || undefined),
    labels: (flags.getAll("label") ?? []).map(parseLabel),
  })
  const apiKey = flags.get("api-key") ?? (env.CURSOR_API_KEY || undefined)
  return {
    command: "start",
    options: {
      workspace,
      server,
      endpoint: flags.get("endpoint") ?? (env.CURSOR_API_ENDPOINT || undefined),
      name: flags.get("name"),
      workerId: flags.get("worker-id"),
      idleTimeoutSec: flags.has("idle-timeout") ? Number(flags.get("idle-timeout")) : undefined,
      debug: flags.has("debug-intercept") ? "intercept" : flags.has("debug") ? "observe" : undefined,
      ghostMode: flags.has("ghost-mode"),
      labels: pool.labels,
      permissionMode: mode,
      permissionsFile: flags.get("permissions-file"),
      agent: flags.get("agent"),
      serverAuthorization: flags.get("server-auth") ?? (env.OPENCODE_SERVER_PASSWORD
        ? `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`
        : undefined),
      pool: pool.pool,
      apiKey,
      authTokenFile: flags.get("auth-token-file"),
      workspaces,
    },
  }
}

function parseLabel(value: string): { key: string; value: string } {
  const index = value.indexOf("=")
  if (index <= 0) throw new Error(`--label must be key=value, got ${value}`)
  return { key: value.slice(0, index), value: value.slice(index + 1) }
}

function readFlags(argv: readonly string[]): Map<string, string> & { getAll: (name: string) => string[] | undefined; has: (name: string) => boolean } {
  const values = new Map<string, string>()
  const all = new Map<string, string[]>()
  const present = new Set<string>()
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (!token.startsWith("--")) throw new Error("Unexpected positional argument")
    const name = token.slice(2)
    const optional = ["pool", "single-use", "ghost-mode", "json", "debug", "debug-intercept"]
    if (!optional.includes(name) && !["dir", "server", "endpoint", "name", "worker-id", "idle-timeout", "worker-dir",
      "label", "permission-mode", "permissions-file", "agent", "server-auth", "pool-name", "api-key", "auth-token-file"].includes(name)) {
      throw new Error("Unknown worker flag")
    }
    if (!optional.includes(name) && (!argv[index + 1] || argv[index + 1]!.startsWith("--"))) {
      throw new Error(`--${name} requires a value`)
    }
    present.add(name)
    const next = argv[index + 1]
    if (!["single-use", "ghost-mode", "json", "debug", "debug-intercept"].includes(name) && next !== undefined && !next.startsWith("--")) {
      values.set(name, next)
      const list = all.get(name) ?? []
      list.push(next)
      all.set(name, list)
      index += 1
    }
  }
  return Object.assign(values, {
    getAll: (name: string) => all.get(name),
    has: (name: string) => present.has(name),
  })
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv[0] === "--help" || (argv[0] === "start" && argv[1] === "--help")) {
    console.log(USAGE)
    return
  }
  const parsed = parseWorkerArgs(argv)
  if (parsed.command === "status") {
    const status = liveWorkerStatus(parsed.workspace)
    if (!status) {
      console.log("stopped")
      return
    }
    console.log(parsed.json ? JSON.stringify(status) : `pid ${status.pid} connected ${status.connected} claims ${status.claimed.length}`)
    return
  }
  if (parsed.command === "stop") {
    const result = await stopCursorWorker(parsed.workspace)
    console.log(result === "stopping" ? "stopping" : "stopped")
    return
  }
  const stop = new AbortController()
  process.once("SIGINT", () => stop.abort())
  process.once("SIGTERM", () => stop.abort())
  const permissions = parsed.options.permissionsFile
    ? JSON.parse(await (await import("node:fs/promises")).readFile(parsed.options.permissionsFile, "utf8"))
    : undefined
  await startCursorWorker({
    workspace: parsed.options.workspace,
    server: parsed.options.server,
    endpoint: parsed.options.endpoint,
    name: parsed.options.name,
    workerId: parsed.options.workerId,
    idleTimeoutSec: parsed.options.idleTimeoutSec,
    debug: parsed.options.debug,
    ghostMode: parsed.options.ghostMode,
    labels: parsed.options.labels,
    serverAuthorization: parsed.options.serverAuthorization,
    permissionMode: parsed.options.permissionMode,
    agent: parsed.options.agent,
    permissions,
    pool: parsed.options.pool,
    apiKey: parsed.options.apiKey,
    authTokenFile: parsed.options.authTokenFile,
    workspaces: parsed.options.workspaces,
    signal: stop.signal,
  })
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(message)
    process.exitCode = 1
  })
}
