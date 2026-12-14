import { createHash, randomUUID } from "node:crypto"
import { execFile, spawn, type ChildProcess } from "node:child_process"
import { constants } from "node:fs"
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { missingRequiredToolArguments } from "../protocol/tools.js"
import { buildRequestContext } from "../context/build.js"
import { WorkerConnectError } from "../worker/errors.js"
import type { PluginContext, ToolDefinition } from "./types.js"
import { cursorWorkerHostRpc } from "./worker-host-rpc.js"

type HostContext = Pick<PluginContext, "rpc" | "permission" | "location" | "session" | "tool" | "skill">

export type PermissionRule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

export type ClaimOpenInput = {
  bcId: string
  displayName?: string
  agent?: string
  permissionMode?: "unattended" | "interactive"
  permissions?: PermissionRule[]
  /** Extra roots the claim may read and edit without external_directory. */
  folders?: string[]
  /** Repository URLs from the claim. Kept on the claim; this worker does not clone them. */
  repoUrls?: string[]
}

type Claim = {
  bcId: string
  sessionID: string
  agent: string
  folders: string[]
  env: Record<string, string>
  repoUrls: string[]
  lifetime: AbortController
}

export type ShellChunk = { stream: "stdout" | "stderr"; data: string }

type ShellRun = {
  bcId: string
  chunks: ShellChunk[]
  pending: number
  done: boolean
  exitCode: number
  finished: Promise<void>
  stop: () => void
  child: ChildProcess
  timer: ReturnType<typeof setTimeout>
}

const MAX_UNARY_BYTES = 8 * 1024 * 1024

export async function registerCursorWorkerHost(
  ctx: HostContext,
): Promise<{ dispose: () => Promise<void>; api: WorkerHostApi } | undefined> {
  if (!ctx.rpc) return undefined
  const api = createWorkerHostApi(ctx)
  // OpenCode masks thrown exceptions as rpc.internal. Preserve typed failures
  // across the HTTP boundary without exposing arbitrary host exceptions.
  const reply = async (result: Promise<unknown>) => result.catch((error: unknown) => {
    if (error instanceof WorkerConnectError) return { workerError: { code: error.code, message: error.message } }
    throw error
  })
  const registration = await ctx.rpc.register(cursorWorkerHostRpc, {
    ping: async () => reply(api.ping()),
    claimOpen: async (input) => reply(api.claimOpen(input as ClaimOpenInput)),
    claimClose: async (input) => reply(api.claimClose(input as { bcId: string })),
    execTool: async (input, context) => reply(api.execTool(input as ExecToolInput, context.signal)),
    control: async (input) => reply(api.control(input as ControlInput)),
    shell: async (input, context) => reply(api.shell(input as ShellInput, context.signal)),
    shellOpen: async (input, context) => reply(api.shellOpen(input as ShellInput, context.signal)),
    shellPoll: async (input) => reply(api.shellPoll(input as { bcId: string; runId: string })),
    shellCancel: async (input) => reply(api.shellCancel(input as { bcId: string; runId: string })),
    readFile: async (input, context) => reply(api.readFile(input as ReadFileInput, context.signal)),
  })
  return {
    api,
    async dispose() {
      try { await registration.dispose() } finally { await api.dispose() }
    },
  }
}

export type WorkerHostApi = {
  ping: () => Promise<{ ok: true; workspaceDir: string; tools: string[] }>
  claimOpen: (input: ClaimOpenInput) => Promise<{ sessionID: string; agent: string; workspaceDir: string }>
  claimClose: (input: { bcId: string; archive?: boolean }) => Promise<{ closed: boolean }>
  execTool: (input: ExecToolInput, signal?: AbortSignal) => Promise<ToolResult>
  control: (input: ControlInput) => Promise<Record<string, unknown>>
  shell: (input: ShellInput, signal?: AbortSignal) => Promise<{ stdout: string; stderr: string; exitCode: number }>
  shellOpen: (input: ShellInput, signal?: AbortSignal) => Promise<{ runId: string }>
  shellPoll: (input: { bcId: string; runId: string }) => Promise<{ chunks: ShellChunk[]; done: boolean; exitCode?: number }>
  shellCancel: (input: { bcId: string; runId: string }) => Promise<{ cancelled: boolean }>
  readFile: (input: ReadFileInput, signal?: AbortSignal) => Promise<{
    realPath: string
    size: string
    dataBase64: string
    sha256Base64: string
  }>
}

export type ExecToolInput = {
  bcId: string
  requestId: string
  tool: string
  input: Record<string, unknown>
}

export type ToolResult =
  | { ok: true; output: unknown; content?: unknown; metadata?: Record<string, unknown> }
  | { ok: false; kind: "permission_denied" | "not_found" | "tool_failure" | "unavailable"; message: string }

export type ControlInput = {
  bcId: string
  op: string
  [key: string]: unknown
}

export type ShellInput = {
  bcId: string
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
  /** A shell command string. Control exec passes argv with this false. */
  shell?: boolean
}

export type ReadFileInput = {
  bcId: string
  path: string
  offset?: string
  length?: string
  maxBytes?: string
}

const SHELL_PAUSE_AT = 1_000_000
const MAX_SHELL_RUNS = 32

export function createWorkerHostApi(ctx: HostContext): WorkerHostApi & { dispose(): Promise<void> } {
  let disposed = false
  const claims = new Map<string, Claim>()
  const runs = new Map<string, ShellRun>()
  const workspace = () => ctx.location?.directory ? path.resolve(ctx.location.directory) : process.cwd()

  const claimOf = (bcId: string): Claim => {
    const claim = claims.get(bcId)
    if (!claim) throw new WorkerConnectError("failed_precondition", `Worker claim ${bcId} is not open`)
    return claim
  }

  return {
    async dispose() {
      disposed = true
      await Promise.all([...claims.keys()].map((bcId) => this.claimClose({ bcId, archive: true })))
    },
    async ping() {
      const tools = await listTools(ctx)
      return { ok: true, workspaceDir: workspace(), tools: tools.map((tool) => tool.name) }
    },
    async claimOpen(input) {
      if (disposed || !input.bcId || !ctx.session.create || !ctx.location?.directory || !ctx.permission?.assert) {
        throw new WorkerConnectError("failed_precondition", "Worker requires a claim, workspace, session and permission service")
      }
      const folders = await Promise.all(claimFolders(workspace(), input.folders).map((folder) => realpath(folder)))
      const repoUrls = (input.repoUrls ?? []).filter((url) => url.length > 0)
      const existing = claims.get(input.bcId)
      if (existing) {
        for (const folder of folders) {
          if (!existing.folders.includes(folder)) existing.folders.push(folder)
        }
        for (const url of repoUrls) {
          if (!existing.repoUrls.includes(url)) existing.repoUrls.push(url)
        }
        return { sessionID: existing.sessionID, agent: existing.agent, workspaceDir: workspace() }
      }
      const agent = input.agent ?? "build"
      const permissions = input.permissionMode === "interactive" ? input.permissions : (input.permissions ?? unattendedRules())
      const created = await ctx.session.create({
        title: `Cursor Cloud Agent Worker (${input.bcId})`,
        agent,
        metadata: { cursorWorker: true, bcId: input.bcId },
        permissions,
      })
      if (disposed || claims.has(input.bcId)) {
        await ctx.session.update?.({ sessionID: created.id, archived: true })
        throw new WorkerConnectError("failed_precondition", "Worker claim superseded")
      }
      const claim: Claim = {
        bcId: input.bcId,
        sessionID: created.id,
        agent,
        folders,
        lifetime: new AbortController(),
        env: {},
        repoUrls,
      }
      claims.set(input.bcId, claim)
      return { sessionID: claim.sessionID, agent, workspaceDir: workspace() }
    },
    async claimClose(input) {
      const claim = claims.get(input.bcId)
      if (!claim) return { closed: false }
      claims.delete(input.bcId)
      claim.lifetime.abort()
      await stopClaimRuns(runs, input.bcId)
      if (input.archive && ctx.session.update) {
        await ctx.session.update({ sessionID: claim.sessionID, archived: true })
      }
      return { closed: true }
    },
    async execTool(input, signal) {
      const claim = claimOf(input.bcId)
      const tool = (await listTools(ctx)).find((entry) => entry.name === input.tool)
      if (!tool) return { ok: false, kind: "unavailable", message: `Tool ${input.tool} is not registered` }
      try {
        if (claimOf(input.bcId) !== claim) throw new WorkerConnectError("canceled", "Claim closed")
        const missing = missingRequiredToolArguments(describeTool(tool), input.input)
        if (missing.length) return { ok: false, kind: "tool_failure", message: `Missing arguments: ${missing.join(", ")}` }
        signal?.throwIfAborted()
        const result = await tool.execute(input.input, {
          signal: signal ? AbortSignal.any([signal, claim.lifetime.signal]) : claim.lifetime.signal,
          sessionID: claim.sessionID,
          agent: claim.agent,
          messageID: input.requestId,
          id: input.requestId,
          progress: async () => undefined,
        })
        const record = result && typeof result === "object" ? result as Record<string, unknown> : undefined
        return {
          ok: true,
          output: (record && "output" in record ? record.output : result) ?? null,
          ...(record?.content !== undefined ? { content: record.content } : {}),
          ...(record?.metadata && typeof record.metadata === "object" ? { metadata: record.metadata as Record<string, unknown> } : {}),
        }
      } catch (error) {
        return toolFailure(error)
      }
    },
    async control(input) {
      const claim = claimOf(input.bcId)
      const root = workspace()
      switch (input.op) {
        case "listArtifacts":
          return listArtifacts(ctx, claim, root, Array.isArray(input.extraPaths) ? input.extraPaths.map(String) : [])
        case "listDirectory":
          return { entries: await listDirectory(ctx, claim, root, String(input.path ?? ""), input.includeHidden === true) }
        case "readTextFile": {
          const file = await resolveFile(ctx, claim, root, String(input.path ?? ""), "read")
          return { content: (await readBounded(file)).toString("utf8") }
        }
        case "writeTextFile": {
          const file = await resolveFile(ctx, claim, root, String(input.path ?? ""), "edit", true)
          await writeAuthorized(file, String(input.content ?? ""))
          return {}
        }
        case "readBinaryFile": {
          const file = await resolveFile(ctx, claim, root, String(input.path ?? ""), "read")
          const bytes = await readBounded(file)
          return { contentBase64: Buffer.from(bytes).toString("base64") }
        }
        case "writeBinaryFile": {
          const file = await resolveFile(ctx, claim, root, String(input.path ?? ""), "edit", true)
          await writeAuthorized(file, Buffer.from(String(input.contentBase64 ?? ""), "base64"))
          return {}
        }
        case "toolDescriptors":
          return { tools: (await listTools(ctx)).map(describeTool) }
        case "requestContext":
          await assertAction(ctx, claim, "read", [root])
          return {
            requestContext: await buildRequestContext({
              workspaceRoot: root,
              tools: (await listTools(ctx)).map(describeTool),
              conversationId: claim.bcId,
            }),
          }
        case "getDiff":
        case "workspaceHash": {
          const cwd = await resolveFile(ctx, claim, root, String(input.cwd || "."), "read", false, true)
          const run = async (args: string[]) => {
            await assertAction(ctx, claim, "shell", [JSON.stringify(["git", "-C", cwd, ...args])])
            claim.lifetime.signal.throwIfAborted()
            return git(cwd, args, claim.lifetime.signal)
          }
          if (input.op === "getDiff") return gitDiff(run, input)
          return { hash: await workspaceHash(run, String(input.baseRef || "HEAD"), async (name) => {
            const file = path.resolve(cwd, name)
            if ((await lstat(file)).isSymbolicLink()) return Buffer.from(await readlink(file))
            return readBounded(await resolveFile(ctx, claim, cwd, name, "read"))
          }) }
        }
        case "addWorkspaceFolder": {
          // A remote request cannot promote an arbitrary directory to a trusted root.
          await resolveFile(ctx, claim, root, String(input.path ?? ""), "read", false, true)
          return { added: true, always_apply_rule_paths: [] }
        }
        case "updateEnv": {
          const next = (input.env && typeof input.env === "object") ? input.env as Record<string, string> : {}
          const removed = input.replace === true ? Object.keys(claim.env).filter((key) => !Object.hasOwn(next, key)).length : 0
          claim.env = input.replace === true ? { ...next } : { ...claim.env, ...next }
          return { applied: Object.keys(next).length, removed }
        }
        case "reloadSkills":
        case "reloadPlugins":
          // Cursor's bridge control server has no reload callbacks. Both
          // methods return an empty response without editing host config.
          return {}
        case "loadMcp":
        case "unloadMcp":
          throw new WorkerConnectError("unimplemented", "The OpenCode worker cannot modify the server plugin or MCP configuration")
        case "mcpTokens":
          return { refresh_tokens: {} }
        case "resourceUsage":
          return resourceUsage(root)
        default:
          throw new WorkerConnectError("unimplemented", `Control operation ${input.op} is not implemented`)
      }
    },
    async shell(input, signal) {
      const opened = await openShell(ctx, runs, claimOf, workspace, input, signal)
      let stdout = ""
      let stderr = ""
      while (!signal?.aborted) {
        const page = takeShell(runs, input.bcId, opened.runId)
        for (const chunk of page.chunks) {
          if (chunk.stream === "stderr") stderr += chunk.data
          else stdout += chunk.data
        }
        if (page.done) return { stdout, stderr, exitCode: page.exitCode ?? 1 }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await cancelShell(runs, input.bcId, opened.runId)
      throw new WorkerConnectError("canceled", "Command canceled")
    },
    shellOpen(input, signal) {
      return openShell(ctx, runs, claimOf, workspace, input, signal)
    },
    async shellPoll(input) {
      return takeShell(runs, input.bcId, input.runId)
    },
    async shellCancel(input) {
      return { cancelled: await cancelShell(runs, input.bcId, input.runId) }
    },
    async readFile(input, signal) {
      const claim = claimOf(input.bcId)
      const file = await resolveFile(ctx, claim, workspace(), input.path, "read")
      const stat = await regularFile(file)
      const offset = BigInt(input.offset || "0")
      const length = BigInt(input.length || "0")
      const maxBytes = BigInt(input.maxBytes || "0")
      if (offset < 0n || offset > BigInt(Number.MAX_SAFE_INTEGER) || length < 0n || maxBytes < 0n) {
        throw new WorkerConnectError("invalid_argument", "Invalid file range")
      }
      const available = BigInt(stat.size) - offset
      let count = length > 0n && length < available ? length : available
      if (maxBytes > 0n && count > maxBytes) count = maxBytes
      if (count < 0n) count = 0n
      if (count > BigInt(MAX_UNARY_BYTES)) {
        throw new WorkerConnectError("resource_exhausted", "Read exceeds the unary byte cap")
      }
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const buffer = Buffer.alloc(Number(count))
        let received = 0
        while (received < buffer.length) {
          if (signal?.aborted || claim.lifetime.signal.aborted) throw new WorkerConnectError("canceled", "Read canceled")
          const { bytesRead } = await handle.read(buffer, received, buffer.length - received, Number(offset) + received)
          if (!bytesRead) throw new WorkerConnectError("aborted", "File changed during read")
          received += bytesRead
        }
        return {
          realPath: file,
          size: String(stat.size),
          dataBase64: buffer.toString("base64"),
          sha256Base64: createHash("sha256").update(buffer).digest("base64"),
        }
      } finally {
        await handle.close()
      }
    },
  }
}

function unattendedRules(): PermissionRule[] {
  return [
    // OpenCode session permissions use the last matching rule.
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "edit", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*", effect: "deny" },
  ]
}

// Native tool.list() returns Effect codecs, not portable JSON schemas.
// Project the supported OpenCode 2.x input shapes for exec #36.
const string = { type: "string" }
const integer = { type: "integer", minimum: 0 }
const workerSchemas: Record<string, { required: string[]; properties: Record<string, unknown> }> = {
  read: { required: ["path"], properties: { path: string, offset: integer, limit: integer } },
  write: { required: ["path", "content"], properties: { path: string, content: string } },
  edit: { required: ["path", "oldString", "newString"], properties: { path: string, oldString: string, newString: string, replaceAll: { type: "boolean" } } },
  grep: { required: ["pattern"], properties: { pattern: string, path: string, include: string } },
  glob: { required: ["pattern"], properties: { pattern: string, path: string } },
  shell: { required: ["command"], properties: { command: string, workdir: string, timeout: integer } },
}

function describeTool(tool: ToolDefinition) {
  return { name: tool.name, description: tool.description, inputSchema: { type: "object", ...workerSchemas[tool.name] } }
}

async function listTools(ctx: HostContext): Promise<readonly ToolDefinition[]> {
  const listed = ctx.tool.list ? await ctx.tool.list() : []
  // ToolEditor also lists namespaced tools with duplicate short names.
  // Limit direct calls to the native tools whose contracts we can project.
  return listed.filter((tool) => !tool.options?.namespace && Object.hasOwn(workerSchemas, tool.name))
}

// Cursor's local artifact manager returns metadata even before any upload.
// A store-only skip flag never skips a local root. Never follow directory links.
async function listArtifacts(ctx: HostContext, claim: Claim, root: string, extraPaths: string[]) {
  const local = path.resolve(process.env.CURSOR_EXEC_DAEMON_DATA_DIR || "/opt/cursor", "artifacts")
  const artifacts = new Map<string, Record<string, unknown>>()
  const errors = new Map<string, { kind: number; code: string; message: string }>()
  const record = (file: string, stat: { size: number; mtimeMs: number }) => {
    artifacts.set(file, {
      absolute_path: file, size_bytes: String(stat.size),
      updated_at_unix_ms: String(Math.trunc(stat.mtimeMs)), status: 1, // NOT_STARTED
    })
  }
  async function walk(dir: string): Promise<void> {
    const checked = await resolveFile(ctx, claim, root, dir, "read", false, true)
    for (const entry of await readdir(checked, { withFileTypes: true })) {
      claim.lifetime.signal.throwIfAborted()
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(file)
      else if (entry.isFile() && file !== path.join(local, ".cursor", "exec-daemon-artifacts.json")) {
        const target = await resolveFile(ctx, claim, root, file, "read")
        record(file, await regularFile(target))
      }
    }
  }
  // An unconfigured external artifact tree is outside this worker's claim.
  const dir = await realpath(local).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (dir && pathInside(dir, claim.folders) && (await lstat(local)).isDirectory()) await walk(local)

  for (const raw of new Set(extraPaths)) {
    claim.lifetime.signal.throwIfAborted()
    const file = path.normalize(raw).replace(/[/\\]+$/, "")
    if (!file || !path.isAbsolute(raw) || raw.startsWith("//") || raw.includes("\0")) {
      errors.set(raw, { kind: 4, code: "INVALID_PATH", message: "Invalid artifact path" })
      continue
    }
    if (artifacts.has(file) || errors.has(file)) continue
    try {
      const target = await resolveFile(ctx, claim, root, file, "read")
      const stat = await lstat(target)
      if (!stat.isFile() || (await lstat(file)).isSymbolicLink()) {
        errors.set(file, { kind: 3, code: "NOT_A_FILE", message: "Path is not a file" })
      } else record(file, stat)
    } catch (error) {
      claim.lifetime.signal.throwIfAborted()
      const code = (error as NodeJS.ErrnoException).code
      if (code === "not_found" || code === "ENOENT") errors.set(file, { kind: 1, code: "ENOENT", message: "Path not found" })
      else if (code === "permission_denied" || code === "EACCES" || code === "EPERM") {
        errors.set(file, { kind: 2, code: "EACCES", message: "Permission denied" })
      } else if (code === "ENOTDIR" || code === "EISDIR") {
        errors.set(file, { kind: 3, code, message: "Path is not a file" })
      } else errors.set(file, { kind: 5, code: "UNKNOWN", message: "Cannot inspect artifact" })
    }
  }
  return { artifacts: [...artifacts.values()], path_errors: Object.fromEntries(errors), root_kind: 1 } // LOCAL
}

async function listDirectory(
  ctx: HostContext,
  claim: Claim,
  root: string,
  requested: string,
  includeHidden: boolean,
): Promise<Record<string, unknown>[]> {
  const dir = await resolveFile(ctx, claim, root, requested || ".", "read", false, true)
  const names = await readdir(dir)
  const entries: Record<string, unknown>[] = []
  for (const name of names) {
    if (!includeHidden && name.startsWith(".")) continue
    const full = path.join(dir, name)
    try {
      const stat = await lstat(full)
      const type = stat.isSymbolicLink() ? 3 : stat.isDirectory() ? 2 : 1
      entries.push({
        name,
        path: full,
        type,
        size_bytes: String(stat.size),
        modified_at_unix_ms: String(Math.trunc(stat.mtimeMs)),
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  entries.sort((left, right) => {
    const leftDir = left.type === 2
    const rightDir = right.type === 2
    if (leftDir !== rightDir) return leftDir ? -1 : 1
    return String(left.name).localeCompare(String(right.name))
  })
  return entries
}

async function regularFile(file: string) {
  const stat = await lstat(file)
  if (!stat.isFile()) throw new WorkerConnectError("invalid_argument", "Expected a regular file")
  return stat
}

async function readBounded(file: string): Promise<Buffer> {
  const stat = await regularFile(file)
  if (stat.size > MAX_UNARY_BYTES) throw new WorkerConnectError("resource_exhausted", "File exceeds the unary byte cap")
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const data = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      if (!bytesRead) return data.subarray(0, offset)
      offset += bytesRead
    }
    throw new WorkerConnectError("aborted", "File changed during read")
  } finally { await handle.close() }
}

async function writeAuthorized(file: string, content: string | Buffer): Promise<void> {
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1) throw new WorkerConnectError("permission_denied", "Expected an unshared file")
    await handle.truncate(0)
    await handle.writeFile(content)
  } finally { await handle.close() }
}

async function resolveFile(
  ctx: HostContext,
  claim: Claim,
  root: string,
  requested: string,
  action: string,
  create = false,
  directory = false,
): Promise<string> {
  const rootReal = await realpath(root)
  const target = path.resolve(rootReal, requested)
  let resolved = target
  try {
    resolved = await realpath(target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "ENOENT" || !create) {
      if (code === "ENOENT") throw new WorkerConnectError("not_found", `Path not found: ${requested}`)
      throw error
    }
    // ControlService writes like fs.writeFile. Only the leaf may be new.
    // ENOENT on a dangling link must never turn it into a creatable file.
    const leaf = await lstat(target).catch((failure: NodeJS.ErrnoException) => {
      if (failure.code !== "ENOENT") throw failure
      return undefined
    })
    if (leaf?.isSymbolicLink()) throw new WorkerConnectError("permission_denied", "Cannot create through a dangling link")
    const parent = await realpath(path.dirname(target)).catch((failure: NodeJS.ErrnoException) => {
      if (failure.code === "ENOENT") throw new WorkerConnectError("not_found", "Directory not found")
      throw failure
    })
    resolved = path.join(parent, path.basename(target))
  }
  const inside = pathInside(resolved, claim.folders.length > 0 ? claim.folders : [rootReal])
  if (!inside) await assertAction(ctx, claim, "external_directory", [resolved])
  await assertAction(ctx, claim, action, [resolved])
  claim.lifetime.signal.throwIfAborted()
  if (create) {
    if (await realpath(path.dirname(resolved)) !== path.dirname(resolved)) {
      throw new WorkerConnectError("permission_denied", "Directory changed after approval")
    }
  } else if (await realpath(resolved) !== resolved) {
    throw new WorkerConnectError("permission_denied", "Path changed after approval")
  }
  if (directory) {
    const stat = await lstat(resolved).catch(() => undefined)
    if (stat && !stat.isDirectory()) throw new WorkerConnectError("invalid_argument", `Not a directory: ${requested}`)
  }
  return resolved
}

async function assertAction(ctx: HostContext, claim: Claim, action: string, resources: string[]): Promise<void> {
  if (!ctx.permission?.assert) {
    throw new WorkerConnectError("permission_denied", "This host did not provide permission.assert")
  }
  try {
    await ctx.permission.assert({
      sessionID: claim.sessionID,
      agent: claim.agent,
      action,
      resources,
      save: resources,
      source: { type: "tool", messageID: claim.sessionID, id: action },
    })
  } catch (error) {
    if (isDenied(error)) {
      throw new WorkerConnectError("permission_denied", error instanceof Error ? error.message : "Permission denied")
    }
    throw error
  }
}

function isDenied(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const record = error as { name?: string; _tag?: string; message?: string }
  const label = `${record.name ?? ""} ${record._tag ?? ""} ${record.message ?? ""}`
  return /declin|permission/i.test(label)
}

function toolFailure(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error)
  if (isDenied(error)) return { ok: false, kind: "permission_denied", message }
  if (/not found/i.test(message)) return { ok: false, kind: "not_found", message }
  return { ok: false, kind: "tool_failure", message }
}

function claimFolders(primary: string, extra: string[] | undefined): string[] {
  const folders = [primary]
  for (const folder of extra ?? []) {
    const resolved = path.resolve(folder)
    if (!folders.includes(resolved)) folders.push(resolved)
  }
  return folders
}

function pathInside(resolved: string, roots: string[]): boolean {
  return roots.some((root) => {
    const relative = path.relative(root, resolved)
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
  })
}

function shellKey(bcId: string, runId: string): string {
  return `${bcId}\0${runId}`
}

async function stopClaimRuns(runs: Map<string, ShellRun>, bcId: string): Promise<void> {
  await Promise.all([...runs.values()].filter((run) => run.bcId === bcId).map(async (run) => {
    run.stop()
    await run.finished
  }))
  for (const [key, run] of runs) if (run.bcId === bcId && run.done) runs.delete(key)
}

async function cancelShell(runs: Map<string, ShellRun>, bcId: string, runId: string): Promise<boolean> {
  const key = shellKey(bcId, runId)
  const run = runs.get(key)
  if (!run) return false
  run.stop()
  await run.finished
  runs.delete(key)
  return true
}

function takeShell(runs: Map<string, ShellRun>, bcId: string, runId: string): { chunks: ShellChunk[]; done: boolean; exitCode?: number } {
  const key = shellKey(bcId, runId)
  const run = runs.get(key)
  if (!run) throw new WorkerConnectError("not_found", "Shell run is not open")
  const chunks = run.chunks.splice(0, run.chunks.length)
  run.pending = Math.max(0, run.pending - chunks.reduce((sum, chunk) => sum + chunk.data.length, 0))
  if (run.pending < SHELL_PAUSE_AT) {
    run.child.stdout?.resume()
    run.child.stderr?.resume()
  }
  if (run.done) runs.delete(key)
  return { chunks, done: run.done, ...(run.done ? { exitCode: run.exitCode } : {}) }
}

async function openShell(
  ctx: HostContext,
  runs: Map<string, ShellRun>,
  claimOf: (bcId: string) => Claim,
  workspace: () => string,
  input: ShellInput,
  signal?: AbortSignal,
): Promise<{ runId: string }> {
  if (!input.command) throw new WorkerConnectError("invalid_argument", "Shell command is empty")
  if (runs.size >= MAX_SHELL_RUNS) throw new WorkerConnectError("resource_exhausted", "Too many shell runs")
  const claim = claimOf(input.bcId)
  const root = workspace()
  const cwd = input.cwd ? await resolveFile(ctx, claim, root, input.cwd, "shell", false, true) : root
  const command = input.shell || !input.args?.length ? input.command : JSON.stringify([input.command, ...input.args])
  await assertAction(ctx, claim, "shell", [command])
  if (signal?.aborted || claimOf(input.bcId) !== claim) throw new WorkerConnectError("canceled", "Command canceled")
  if (runs.size >= MAX_SHELL_RUNS) throw new WorkerConnectError("resource_exhausted", "Too many shell runs")
  const env = { ...process.env, ...claim.env, ...input.env }
  for (const key of ["CURSOR_API_KEY", "OPENCODE_AUTH_CONTENT", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_TOKEN"]) {
    delete env[key]
  }
  const detached = process.platform !== "win32"
  const child = input.shell
    ? spawn(input.command, { shell: true, cwd, env, detached, stdio: ["ignore", "pipe", "pipe"] })
    : spawn(input.command, input.args ?? [], { cwd, env, detached, stdio: ["ignore", "pipe", "pipe"] })
  const runId = randomUUID()
  let resolve!: () => void
  const finished = new Promise<void>((done) => { resolve = done })
  const killGroup = () => {
    if (!child.pid || run.done) return
    try {
      if (detached) process.kill(-child.pid, "SIGKILL")
      else child.kill("SIGKILL")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    }
  }
  let stopping = false
  const stop = () => {
    stopping = true
    killGroup()
    child.stdout?.resume()
    child.stderr?.resume()
  }
  const run: ShellRun = {
    finished,
    stop,
    bcId: input.bcId,
    chunks: [],
    pending: 0,
    done: false,
    exitCode: 1,
    child,
    timer: setTimeout(stop, input.timeoutMs ?? 120_000),
  }
  run.timer.unref()
  const push = (stream: ShellChunk["stream"], data: string) => {
    if (!data) return
    run.chunks.push({ stream, data })
    run.pending += data.length
    if (!stopping && run.pending >= SHELL_PAUSE_AT) {
      child.stdout?.pause()
      child.stderr?.pause()
    }
  }
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (data: string) => push("stdout", data))
  child.stderr?.on("data", (data: string) => push("stderr", data))
  child.once("error", (error: Error) => push("stderr", error.message))
  // Waiting for pipe EOF first deadlocks if the leader leaves a descendant
  // holding stdout. These commands have no independent background owner.
  child.once("exit", killGroup)
  child.once("close", (code) => {
    clearTimeout(run.timer)
    signal?.removeEventListener("abort", stop)
    run.exitCode = typeof code === "number" ? code : 1
    run.done = true
    resolve()
  })
  signal?.addEventListener("abort", stop, { once: true })
  runs.set(shellKey(input.bcId, runId), run)
  return { runId }
}

type Git = (args: string[]) => Promise<string>

function git(root: string, args: string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["--literal-pathspecs", "-C", root, ...args], { signal, timeout: 15_000, maxBuffer: MAX_UNARY_BYTES }, (error, stdout) => {
      if (error) reject(new WorkerConnectError("failed_precondition", "Worker Git operation failed"))
      else resolve(String(stdout))
    })
  })
}

async function revision(run: Git, ref: string): Promise<string> {
  return (await run(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim()
}

async function gitDiff(run: Git, input: ControlInput): Promise<Record<string, unknown>> {
  const request = input.request as Record<string, unknown> | undefined
  if (request?.compute_patch_id || request?.submodule_recurse_depth || request?.output_format === 4 || request?.max_untracked_files) {
    throw new WorkerConnectError("unimplemented", "Unsupported worker diff options")
  }
  const context = Number(request?.unified_context_lines ?? 3)
  if (!Number.isSafeInteger(context) || context < 0) throw new WorkerConnectError("invalid_argument", "Invalid context size")
  const head = await revision(run, String(request?.ref || "HEAD"))
  let base = request?.base_ref ? await revision(run, String(request.base_ref)) : head
  if (request?.merge_base) base = (await run(["merge-base", base, head])).trim()
  const paths = Array.isArray(request?.target_paths) ? request.target_paths.map(String) : []
  const text = await run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--numstat", "-z", "--patch",
    `--unified=${context}`, base, ...(request?.committed_only ? [head] : []), "--", ...paths])
  const [stats, patch] = text.split("\0\0")
  const patches = patch?.split(/^diff --git /m).slice(1) ?? []
  const rows = stats ? stats.split("\0") : []
  if (rows.length !== patches.length) throw new WorkerConnectError("internal", "Invalid Git diff output")
  const diffs = rows.map((row, index) => {
    const [added, removed, ...name] = row.split("\t")
    const file = name.join("\t")
    const [header, ...hunks] = patches[index]!.split(/^@@ /m)
    const chunks = request?.output_format === 1 || request?.output_format === 2 ? [] : hunks.map((hunk) => {
      const [content, ...lines] = hunk.replace(/\n$/, "").split("\n")
      const match = /^-(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(content!)
      if (!match) throw new WorkerConnectError("internal", "Invalid Git hunk")
      return { content: `@@ ${content}`, lines, old_start: Number(match[1]), old_lines: Number(match[2] ?? 1),
        new_start: Number(match[3]), new_lines: Number(match[4] ?? 1) }
    })
    return { from: /^new file mode /m.test(header!) ? "/dev/null" : file,
      to: /^deleted file mode /m.test(header!) ? "/dev/null" : file, chunks,
      added: Number(added) || 0, removed: Number(removed) || 0 }
  })
  const status = await run(["status", "--porcelain", "--", ...paths])
  return { diff: { diffs, diff_type: request?.base_ref ? 2 : 1 }, head_sha: head, has_uncommitted_changes: !!status }
}

async function workspaceHash(run: Git, baseRef: string, read: (name: string) => Promise<Buffer>): Promise<string> {
  const base = await revision(run, baseRef)
  const hash = createHash("sha256").update(base)
  hash.update(await run(["diff", "--no-ext-diff", "--no-textconv", "--binary", base, "--"]))
  hash.update(await run(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--binary", base, "--"]))
  const names = await run(["ls-files", "--others", "--exclude-standard", "-z"])
  hash.update(names)
  for (const file of names.split("\0").filter(Boolean)) hash.update(createHash("sha256").update(await read(file)).digest())
  return hash.digest("hex")
}

function resourceUsage(root: string): Record<string, unknown> {
  const total = os.totalmem()
  const free = os.freemem()
  const used = total - free
  const cores = Math.max(1, os.cpus().length)
  const pressure = total > 0 && used / total > 0.9 ? 2 : 1
  const sample = {
    sampled_at_ms: String(Date.now()),
    memory_used_bytes: String(used),
    memory_available_bytes: String(free),
    cpu_used_mcores: Math.round((os.loadavg()[0] ?? 0) * 1000),
    disk_used_bytes: "0",
    pressure,
  }
  return {
    limits: {
      scope: 3,
      memory_limit_bytes: String(total),
      cpu_limit_mcores: cores * 1000,
      disk_limit_bytes: "0",
      workspace_path: root,
    },
    current: sample,
    history: [],
    next_cursor: "",
  }
}
