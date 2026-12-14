import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { WorkerConnectError } from "../src/worker/connect-errors.js"
import { createWorkerHostApi } from "../src/opencode2/worker-host.js"
import type { PluginContext } from "../src/opencode2/types.js"

function host(root: string, deny = false): PluginContext {
  return {
    location: { directory: root },
    permission: {
      assert: async (input: { action: string }) => {
        if (deny || input.action === "external_directory") {
          const error = new Error("Permission.DeclinedError")
          error.name = "Permission.DeclinedError"
          throw error
        }
      },
    },
    session: {
      hook: async () => ({ dispose: async () => undefined }),
      get: async () => ({ id: "s", location: { directory: root } }),
      create: async () => ({ id: "session-1" }),
    },
    tool: {
      transform: async () => ({ dispose: async () => undefined }),
      reload: async () => undefined,
      hook: async () => ({ dispose: async () => undefined }),
      list: async () => [{
        name: "read",
        description: "read",
        input: {},
        execute: async (input: { path: string }) => {
          if (deny) {
            const error = new Error("Permission.DeclinedError")
            error.name = "Permission.DeclinedError"
            throw error
          }
          return { output: `read ${input.path}` }
        },
      }],
    },
  } as unknown as PluginContext
}

describe("cursor.worker.host", () => {
  test("reads a workspace file and refuses a symlink that leaves it", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "worker-host-"))
    try {
      writeFileSync(path.join(root, "note.txt"), "hello")
      symlinkSync("/etc/passwd", path.join(root, "escape"))
      const api = createWorkerHostApi(host(root))
      await api.claimOpen({ bcId: "bc", permissionMode: "unattended" })
      const listed = await api.control({ bcId: "bc", op: "listDirectory", path: "." })
      expect(JSON.stringify(listed.entries)).toContain("note.txt")
      const text = await api.control({ bcId: "bc", op: "readTextFile", path: "note.txt" })
      expect(text.content).toBe("hello")
      await expect(api.control({ bcId: "bc", op: "readTextFile", path: "escape" })).rejects.toBeInstanceOf(WorkerConnectError)
      const tool = await api.execTool({ bcId: "bc", requestId: "1", tool: "read", input: { path: "note.txt" } })
      expect(tool.ok).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a denied permission becomes permission_denied", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "worker-deny-"))
    mkdirSync(root, { recursive: true })
    try {
      const api = createWorkerHostApi(host(root, true))
      await api.claimOpen({ bcId: "bc" })
      const tool = await api.execTool({ bcId: "bc", requestId: "1", tool: "read", input: { path: "note.txt" } })
      expect(tool.ok).toBe(false)
      if (!tool.ok) expect(tool.kind).toBe("permission_denied")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("an extra claim folder is readable and shell output arrives before the process exits", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "worker-host-"))
    const extra = mkdtempSync(path.join(os.tmpdir(), "worker-extra-"))
    try {
      writeFileSync(path.join(extra, "outside.txt"), "from-extra")
      const api = createWorkerHostApi(host(root))
      await api.claimOpen({ bcId: "bc", folders: [extra], repoUrls: ["https://example.com/repo.git"] })
      const text = await api.control({ bcId: "bc", op: "readTextFile", path: path.join(extra, "outside.txt") })
      expect(text.content).toBe("from-extra")
      const binary = path.join(extra, "artifact")
      const contentBase64 = Buffer.alloc(148250, 43).toString("base64")
      await api.control({ bcId: "bc", op: "writeBinaryFile", path: binary, contentBase64 })
      expect(await api.control({ bcId: "bc", op: "readBinaryFile", path: binary })).toEqual({ contentBase64 })
      await api.control({ bcId: "bc", op: "writeTextFile", path: path.join(extra, "manifest"), content: "entry" })
      expect(readFileSync(path.join(extra, "manifest"), "utf8")).toBe("entry")
      const opened = await api.shellOpen({
        bcId: "bc",
        command: process.execPath,
        args: ["-e", "process.stdout.write('hi')"],
        shell: false,
        timeoutMs: 5_000,
      })
      let stdout = ""
      let done = false
      for (let attempt = 0; attempt < 50 && !done; attempt += 1) {
        const page = await api.shellPoll({ bcId: "bc", runId: opened.runId })
        stdout += page.chunks.filter((chunk) => chunk.stream === "stdout").map((chunk) => chunk.data).join("")
        done = page.done
        if (!done) await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(stdout).toBe("hi")
      expect(done).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(extra, { recursive: true, force: true })
    }
  })
})

test("unattended rules follow OpenCode last-match order, and remote folders cannot expand access", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "worker-rules-"))
  const outside = mkdtempSync(path.join(os.tmpdir(), "worker-other-"))
  try {
    const ctx = host(root)
    const api = createWorkerHostApi({
      ...ctx,
      session: {
        ...ctx.session,
        async create({ permissions }) {
          const rule = (action: string) => [...(permissions ?? [])].reverse().find((entry) => [action, "*"].includes(entry.action))?.effect
          for (const action of ["read", "edit", "grep", "glob", "shell"]) expect(rule(action)).toBe("allow")
          expect(rule("external_directory")).toBe("deny")
          expect(rule("other")).toBe("deny")
          return { id: "session" }
        },
      },
    })
    await api.claimOpen({ bcId: "bc" })
    await expect(api.control({ bcId: "bc", op: "addWorkspaceFolder", path: outside })).rejects.toMatchObject({ code: "permission_denied" })
    const target = path.join(outside, "missing")
    symlinkSync(target, path.join(root, "dangling"))
    await expect(api.control({ bcId: "bc", op: "writeTextFile", path: "dangling", content: "x" })).rejects.toMatchObject({ code: "permission_denied" })
    expect(existsSync(target)).toBe(false)
    for (const op of ["writeTextFile", "writeBinaryFile"]) {
      await expect(api.control({ bcId: "bc", op, path: "nested/dir/note", content: "x" })).rejects.toMatchObject({ code: "not_found" })
    }
    expect(existsSync(path.join(root, "nested"))).toBe(false)
    mkdirSync(path.join(root, "nested/dir"), { recursive: true })
    await api.control({ bcId: "bc", op: "writeTextFile", path: "nested/dir/note", content: "x" })
    expect(readFileSync(path.join(root, "nested/dir/note"), "utf8")).toBe("x")
    await api.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test("closing a claim during permission prevents late command launch", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "worker-late-"))
  const ctx = host(root)
  const ready = Promise.withResolvers<void>()
  const permission = Promise.withResolvers<void>()
  const api = createWorkerHostApi({ ...ctx, permission: { assert: async () => { ready.resolve(); await permission.promise } } })
  try {
    await api.claimOpen({ bcId: "bc" })
    const opening = api.shellOpen({ bcId: "bc", command: "touch late", shell: true })
    await ready.promise
    await api.claimClose({ bcId: "bc" })
    permission.resolve()
    await expect(opening).rejects.toBeInstanceOf(WorkerConnectError)
    expect(existsSync(path.join(root, "late"))).toBe(false)
  } finally {
    permission.resolve()
    await api.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test("cancellation reaps the command group and releases polling slots", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "worker-stop-"))
  const api = createWorkerHostApi(host(root))
  const pids: number[] = []
  try {
    await api.claimOpen({ bcId: "bc" })
    for (const action of ["cancel", "dispose"]) {
      const { runId } = await api.shellOpen({
        bcId: "bc", command: "trap '' TERM; sleep 20 & echo $!; wait", shell: true, timeoutMs: 3000,
      })
      const key = { bcId: "bc", runId }
      let pid = 0
      for (let i = 0; i < 100 && !pid; i++) {
        const page = await api.shellPoll(key)
        expect(page).not.toHaveProperty("exitCode")
        pid = Number(page.chunks[0]?.data)
        if (!pid) await Bun.sleep(10)
      }
      expect(pid).toBeGreaterThan(1)
      pids.push(pid)
      process.kill(pid, 0)
      if (action === "cancel") expect(await api.shellCancel(key)).toEqual({ cancelled: true })
      else await api.dispose()
      await expect(api.shellPoll(key)).rejects.toMatchObject({ code: "not_found" })
      for (let i = 0; i < 100; i++) {
        try { process.kill(pid, 0) } catch { break }
        await Bun.sleep(10)
      }
      expect(() => process.kill(pid, 0)).toThrow()
      pids.pop()
    }
  } finally {
    for (const pid of pids) try { process.kill(pid, "SIGKILL") } catch { /* exited */ }
    await api.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test("artifact discovery skips links and state, reporting failures per extra path", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "worker-artifacts-"))
  const outside = mkdtempSync(path.join(os.tmpdir(), "worker-other-"))
  const old = process.env.CURSOR_EXEC_DAEMON_DATA_DIR
  process.env.CURSOR_EXEC_DAEMON_DATA_DIR = root
  const api = createWorkerHostApi(host(root))
  try {
    await api.claimOpen({ bcId: "bc" })
    const dir = path.join(root, "artifacts")
    mkdirSync(path.join(dir, ".cursor"), { recursive: true })
    writeFileSync(path.join(dir, ".cursor", "exec-daemon-artifacts.json"), "{}")
    writeFileSync(path.join(dir, "note"), "ok")
    writeFileSync(path.join(outside, "private"), "outside")
    symlinkSync(outside, path.join(dir, "link"))
    const missing = path.join(root, "missing")
    const denied = path.join(dir, "link", "private")
    const list = await api.control({ bcId: "bc", op: "listArtifacts", extraPaths: [missing, denied, dir] })
    expect(list.artifacts).toHaveLength(1)
    expect(list.artifacts).toMatchObject([{ absolute_path: path.join(dir, "note"), size_bytes: "2", status: 1 }])
    expect(list.path_errors).toMatchObject({
      [missing]: { kind: 1, code: "ENOENT" },
      [denied]: { kind: 2, code: "EACCES" },
      [dir]: { kind: 3, code: "NOT_A_FILE" },
    })
  } finally {
    if (old === undefined) delete process.env.CURSOR_EXEC_DAEMON_DATA_DIR
    else process.env.CURSOR_EXEC_DAEMON_DATA_DIR = old
    await api.dispose()
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test("Git controls preserve permission and repository failures", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "worker-git-"))
  try {
    for (const deny of [true, false]) {
      const api = createWorkerHostApi(host(root, deny))
      try {
        await api.claimOpen({ bcId: "bc" })
        for (const op of ["getDiff", "workspaceHash"]) {
          await expect(api.control({ bcId: "bc", op })).rejects.toMatchObject({
            code: deny ? "permission_denied" : "failed_precondition",
          })
        }
      } finally { await api.dispose() }
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
