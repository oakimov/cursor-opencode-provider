import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { decodeMessageSparse, encodeMessage } from "../src/protocol/messages.js"
import { encodeWorker, decodeWorker } from "../src/protocol/worker-messages.js"
import { createBridgeHandler } from "../src/worker/dispatch.js"
import { WorkerConnectError } from "../src/worker/connect-errors.js"
import { createWorkerHostApi } from "../src/opencode2/worker-host.js"
import { resolveWorkerToken } from "../src/worker/index.js"
import type { PluginContext } from "../src/opencode2/types.js"

function host(root: string): PluginContext {
  return {
    location: { directory: root },
    permission: { assert: async () => undefined },
    session: {
      hook: async () => ({ dispose: async () => undefined }),
      get: async () => ({ id: "s", location: { directory: root } }),
      create: async () => ({ id: "session-1" }),
    },
    tool: {
      transform: async () => ({ dispose: async () => undefined }),
      reload: async () => undefined,
      hook: async () => ({ dispose: async () => undefined }),
      list: async () => [],
    },
  } as unknown as PluginContext
}

describe("worker frame dispatch", () => {
  test("claims a workspace, lists it, and streams a file", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "worker-dispatch-"))
    try {
      writeFileSync(path.join(root, "note.txt"), "hello")
      const bridge = createBridgeHandler(createWorkerHostApi(host(root)), { permissionMode: "unattended" })
      const signal = new AbortController().signal
      const claim = await bridge.handle({
        id: "claim",
        service: "agent.v1.LifecycleService",
        method: "ClaimWorker",
        data: encodeWorker("ClaimWorkerRequest", { bc_id: "bc-1" }),
        bcId: "",
      }, signal)
      expect(claim.kind).toBe("unary")
      expect(bridge.claims()).toEqual(["bc-1"])

      const listed = await bridge.handle({
        id: "list",
        service: "agent.v1.ControlService",
        method: "ListDirectory",
        data: encodeWorker("ListDirectoryRequest", { path: ".", include_hidden: false }),
        bcId: "bc-1",
      }, signal)
      expect(listed.kind).toBe("unary")
      if (listed.kind !== "unary") return
      const entries = decodeWorker<{ entries: { name: string }[] }>("ListDirectoryResponse", listed.data)
      expect(entries.entries.map((entry) => entry.name)).toContain("note.txt")

      const file = await bridge.handle({
        id: "read",
        service: "agent.v1.ExecService",
        method: "ReadFile",
        data: encodeWorker("ReadFileRequest", { path: "note.txt" }),
        bcId: "bc-1",
      }, signal)
      expect(file.kind).toBe("stream")
      if (file.kind !== "stream") return
      const parts = []
      for await (const item of file.items) parts.push(decodeWorker<Record<string, unknown>>("ReadFileResponse", item))
      const chunk = parts.find((part) => part.chunk instanceof Uint8Array)?.chunk as Uint8Array
      expect(new TextDecoder().decode(chunk)).toBe("hello")
      const complete = parts.find((part) => part.complete)
      const sha = (complete?.complete as { sha256?: Uint8Array }).sha256
      expect(Buffer.from(sha!).toString("base64")).toBe(createHash("sha256").update("hello").digest("base64"))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("ListArtifacts returns a local root even when asked to skip store-backed walks", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "worker-artifacts-"))
    const bridge = createBridgeHandler(createWorkerHostApi(host(root)))
    const signal = AbortSignal.timeout(3000)
    try {
      await bridge.handle({
        id: "c/1", service: "agent.v1.LifecycleService", method: "ClaimWorker",
        bcId: "", data: Buffer.from("1a026263", "hex"),
      }, signal)
      // CLI descriptors: skip_root_walk_when_store_backed #2, root_kind #3 LOCAL=1.
      const call = (data: Uint8Array) => bridge.handle({
        id: "c/2", service: "agent.v1.ControlService", method: "ListArtifacts", bcId: "", data,
      }, signal)
      const empty = await call(Buffer.from("1001", "hex"))
      if (empty.kind !== "unary") throw new Error("expected artifact list")
      expect(Buffer.from(empty.data).toString("hex")).toBe("1801")
      const file = path.join(root, "output.txt")
      writeFileSync(file, "hello")
      const reply = await call(encodeWorker("ListArtifactsRequest", { extra_paths: [file, file, "relative"] }))
      if (reply.kind !== "unary") throw new Error("expected artifact list")
      expect(decodeWorker("ListArtifactsResponse", reply.data)).toMatchObject({
        root_kind: 1, artifacts: [{ absolute_path: file, size_bytes: "5", status: 1 }],
        path_errors: { relative: { kind: 4, code: "INVALID_PATH" } },
      })
    } finally {
      await bridge.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("an unknown method is unimplemented and a missing login does not connect", async () => {
    const bridge = createBridgeHandler(createWorkerHostApi(host(os.tmpdir())))
    await expect(bridge.handle({
      id: "nope",
      service: "agent.v1.ControlService",
      method: "NotAMethod",
      data: new Uint8Array(),
      bcId: "bc",
    }, new AbortController().signal)).rejects.toBeInstanceOf(WorkerConnectError)
    await expect(resolveWorkerToken()).rejects.toThrow(/Connect Cursor/)
  })

  test("a pool worker keeps one claim and exits when that claim is released", async () => {
    const opened: string[] = []
    const closed: string[] = []
    const bridge = createBridgeHandler({
      ping: async () => ({ ok: true, workspaceDir: "/", tools: [] }),
      claimOpen: async (input: { bcId: string }) => {
        opened.push(input.bcId)
        return { sessionID: "s", agent: "build", workspaceDir: "/" }
      },
      claimClose: async (input: { bcId: string }) => {
        closed.push(input.bcId)
        return { closed: true }
      },
      execTool: async () => ({ ok: false, kind: "tool_failure", message: "" }),
      control: async () => ({}),
      shell: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      shellOpen: async () => ({ runId: "run" }),
      shellPoll: async () => ({ chunks: [], done: true, exitCode: 0 }),
      shellCancel: async () => ({ cancelled: true }),
      readFile: async () => ({ realPath: "/", size: "0", dataBase64: "", sha256Base64: "" }),
    }, { exclusive: true })
    const signal = new AbortController().signal
    const claim = (bcId: string) => bridge.handle({
      id: `claim-${bcId}`,
      service: "agent.v1.LifecycleService",
      method: "ClaimWorker",
      data: encodeWorker("ClaimWorkerRequest", { bc_id: bcId }),
      bcId: "",
    }, signal)
    const [first, raced] = await Promise.all([claim("bc-1"), claim("bc-raced")])
    expect(first.kind).toBe("unary")
    expect(raced.kind).toBe("reject-claim")
    const other = await claim("bc-2")
    expect(other.kind).toBe("reject-claim")
    if (other.kind !== "reject-claim") return
    expect(other.reason).toBe("claimed_by_different_bc")
    expect(other.message).toBe("Worker is already claimed by a different background composer")
    expect(bridge.claims()).toEqual(["bc-1"])
    expect(opened).toEqual(["bc-1"])

    const ignored = await bridge.handle({
      id: "release-other",
      service: "agent.v1.LifecycleService",
      method: "ReleaseWorker",
      data: encodeWorker("ReleaseWorkerRequest", { bc_id: "bc-2" }),
      bcId: "",
    }, signal)
    expect(ignored.kind).toBe("unary")
    if (ignored.kind !== "unary") return
    expect(ignored.stopAfter).toBeUndefined()
    expect(closed).toEqual([])

    const released = await bridge.handle({
      id: "release",
      service: "agent.v1.LifecycleService",
      method: "ReleaseWorker",
      data: encodeWorker("ReleaseWorkerRequest", { bc_id: "bc-1" }),
      bcId: "",
    }, signal)
    expect(released.kind).toBe("unary")
    if (released.kind !== "unary") return
    expect(released.stopAfter).toBe("release")
    expect(closed).toEqual(["bc-1"])
    expect(bridge.claims()).toEqual([])

    expect((await claim("bc-3")).kind).toBe("unary")
    const reset = await bridge.handle({
      id: "reset",
      service: "agent.v1.LifecycleService",
      method: "ResetInstance",
      data: encodeWorker("Empty", {}),
      bcId: "",
    }, signal)
    expect(reset.kind).toBe("unary")
    if (reset.kind !== "unary") return
    expect(reset.stopAfter).toBe("reset")
    expect(bridge.claims()).toEqual([])
  })
})

test("controller-bound Exec emits start, output, exit and control close with the correct ids", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "worker-exec-"))
  const bridge = createBridgeHandler(createWorkerHostApi(host(root)))
  const signal = AbortSignal.timeout(3000)
  try {
    // Independent wire bytes from the Cursor CLI connect-pool-worker descriptors.
    // ClaimWorkerRequest.bc_id #3, then ExecServerMessage.id #1,
    // shell_stream_args #14 (ShellArgs.command #1), exec_id #15.
    const claim = await bridge.handle({
      id: "controller/1", service: "agent.v1.LifecycleService", method: "ClaimWorker",
      bcId: "", data: Buffer.from("1a026263", "hex"),
    }, signal)
    expect(claim.kind).toBe("unary")
    const request = {
      id: "controller/2", service: "agent.v1.ExecService", method: "Exec",
      bcId: "", data: Buffer.from("0807720b0a097072696e7466206f6b7a0165", "hex"),
    }
    await expect(bridge.handle({ ...request, bcId: "other" }, signal)).rejects.toMatchObject({ code: "permission_denied" })
    const reply = await bridge.handle(request, signal)
    if (reply.kind !== "stream") throw new Error("expected stream")
    const frames = []
    for await (const bytes of reply.items) frames.push(decodeMessageSparse("ExecStreamElement", bytes))
    expect(frames).toMatchObject([
      { exec_client_message: { id: 7, exec_id: "e", shell_stream: { start: {} } } },
      { exec_client_message: { id: 7, exec_id: "e", shell_stream: { stdout: { data: "ok" } } } },
      { exec_client_message: { id: 7, exec_id: "e", shell_stream: { exit: { code: 0 } } } },
      { exec_client_control_message: { stream_close: { id: 7 } } },
    ])
    await bridge.close()
    await expect(bridge.handle(request, signal)).rejects.toMatchObject({ code: "failed_precondition" })
  } finally {
    await bridge.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test("projects native shell status and written bytes, refusing incomplete writes before execution", async () => {
  const api = createWorkerHostApi(host(os.tmpdir()))
  let calls = 0
  api.execTool = async ({ tool }) => {
    calls++
    return { ok: true, output: tool === "shell" ? { output: "text", exitCode: 7 } : "File written" }
  }
  const bridge = createBridgeHandler(api)
  const signal = new AbortController().signal
  await bridge.handle({
    id: "c/1", service: "agent.v1.LifecycleService", method: "ClaimWorker",
    data: encodeWorker("ClaimWorkerRequest", { bc_id: "bc" }), bcId: "",
  }, signal)
  const execute = async (input: Record<string, unknown>) => {
    const reply = await bridge.handle({
      id: "c/2", service: "agent.v1.ExecService", method: "Exec",
      data: encodeMessage("ExecServerMessage", { id: 2, ...input }), bcId: "",
    }, signal)
    if (reply.kind !== "stream") throw new Error("expected exec stream")
    const results = []
    for await (const item of reply.items) results.push(decodeMessageSparse("ExecStreamElement", item))
    return results[0]?.exec_client_message
  }
  try {
    expect(await execute({ shell_args: { command: "exit 7" } })).toMatchObject({
      shell_result: { success: { exit_code: 7, stdout: "text" } },
    })
    expect(await execute({ write_args: { path: "note", file_text: "é\nx" } })).toMatchObject({
      write_result: { success: { file_size: 4, lines_created: 2 } },
    })
    const incomplete = await execute({ write_args: { path: "note", file_text: "[Partial read: It is NOT the complete file.]" } })
    expect(incomplete).toHaveProperty("write_result.error")
    expect(calls).toBe(2)
  } finally { await bridge.close() }
})

test("a cancelled claim rolls back and a worker release is distinct from controller cancellation", async () => {
  const api = createWorkerHostApi(host(os.tmpdir()))
  const opening = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const open = api.claimOpen
  const closed: string[] = []
  const close = api.claimClose
  api.claimOpen = async input => {
    opening.resolve()
    await resume.promise
    return open(input)
  }
  api.claimClose = async input => { closed.push(input.bcId); return close(input) }
  const bridge = createBridgeHandler(api)
  const stop = new AbortController()
  const call = (controller: string, method: string, bc_id?: string, signal = AbortSignal.timeout(2000)) =>
    bridge.handle({
      service: "agent.v1.LifecycleService", method, id: `${controller}/1`, bcId: "",
      data: encodeWorker(method + "Request", { bc_id }),
    }, signal)
  try {
    const first = call("a", "ClaimWorker", "old", stop.signal)
    await opening.promise
    stop.abort()
    resume.resolve()
    expect((await first).kind).toBe("reject-claim")
    expect(closed).toEqual(["old"])
    expect(bridge.claims()).toEqual([])
    await call("a", "ClaimWorker", "one")
    await call("b", "ClaimWorker", "two")
    const stale = await call("a", "ReleaseWorker", "two")
    expect(stale).not.toHaveProperty("stopAfter")
    expect(bridge.claims()).toEqual(["one", "two"])
    await bridge.cancelController("a")
    expect(bridge.claims()).toEqual(["two"])
    expect(await call("b", "ReleaseWorker")).toMatchObject({ kind: "unary", stopAfter: "release" })
    expect(bridge.claims()).toEqual([])
  } finally {
    resume.resolve()
    await bridge.close()
  }
})

test("batch diffs preserve target paths, report unfetched branches and enforce response caps", async () => {
  const api = createWorkerHostApi(host(os.tmpdir()))
  const inputs: unknown[] = []
  api.control = async input => {
    inputs.push(input.request)
    return { head_sha: "head", has_uncommitted_changes: true }
  }
  const bridge = createBridgeHandler(api)
  const signal = AbortSignal.timeout(2000)
  try {
    await bridge.handle({
      id: "c/1", service: "agent.v1.LifecycleService", method: "ClaimWorker",
      data: encodeWorker("ClaimWorkerRequest", { bc_id: "bc" }), bcId: "",
    }, signal)
    const control = (method: string, data: Record<string, unknown>) => bridge.handle({
      id: "c/2", service: "agent.v1.ControlService", method, data: encodeMessage(method + "Request", data), bcId: "",
    }, signal)
    const reply = await control("BatchGetDiff", {
      items: [{ diff_request: { target_paths: ["file"] }, fetch_branches: ["topic"] }, {}],
    })
    expect(inputs).toEqual([{ target_paths: ["file"] }])
    if (reply.kind !== "unary") throw new Error("expected diff")
    expect(decodeMessageSparse("BatchGetDiffResponse", reply.data)).toMatchObject({
      results: [
        { item_index: 0, failed_branches: ["topic"], diff: { head_sha: "head", has_uncommitted_changes: true } },
        { item_index: 1, error: { kind: 2 } },
      ],
    })
    await expect(control("GetDiff", { max_response_bytes: 1 })).rejects.toMatchObject({ code: "resource_exhausted" })
    const execDiff = async () => {
      // ExecServerMessage.id #1, git_diff_request #44 (empty GetDiffRequest).
      const response = await bridge.handle({
        id: "c/3", service: "agent.v1.ExecService", method: "Exec",
        bcId: "", data: Buffer.from("0807e20200", "hex"),
      }, signal)
      if (response.kind !== "stream") throw new Error("expected diff stream")
      const items = []
      for await (const item of response.items) items.push(decodeMessageSparse("ExecStreamElement", item))
      return items
    }
    expect(await execDiff()).toMatchObject([
      { exec_client_message: { id: 7, git_diff_response: { head_sha: "head" } } },
      { exec_client_control_message: { stream_close: { id: 7 } } },
    ])
    api.control = async () => { throw new WorkerConnectError("permission_denied", "Denied") }
    expect(await execDiff()).toMatchObject([
      { exec_client_control_message: { throw: { id: 7, error: "Denied" } } },
      { exec_client_control_message: { stream_close: { id: 7 } } },
    ])
  } finally { await bridge.close() }
})

test("bridge reloads acknowledge without callbacks and cancellation releases only the last shared controller", async () => {
  for (const exclusive of [false, true]) {
    const api = createWorkerHostApi(host(os.tmpdir()))
    const bridge = createBridgeHandler(api, { exclusive })
    const signal = AbortSignal.timeout(2000)
    const claim = (owner: string) => bridge.handle({
      id: `${owner}/1`, service: "agent.v1.LifecycleService", method: "ClaimWorker",
      bcId: "", data: encodeWorker("ClaimWorkerRequest", { bc_id: "bc" }),
    }, signal)
    const reload = (owner: string, method: string) => bridge.handle({
      id: `${owner}/2`, service: "agent.v1.ControlService", method, bcId: "", data: new Uint8Array(),
    }, signal)
    try {
      await claim("a")
      await claim("b")
      await bridge.cancelController("a")
      await expect(reload("a", "ReloadAgentSkills")).rejects.toMatchObject({ code: "failed_precondition" })
      for (const method of ["ReloadAgentSkills", "ReloadPlugins"]) {
        const reply = await reload("b", method)
        expect(reply.kind).toBe("unary")
        if (reply.kind === "unary") expect(reply.data.byteLength).toBe(0)
      }
      expect(bridge.claims()).toEqual(["bc"])
      await bridge.cancelController("b")
      expect(bridge.claims()).toEqual(exclusive ? ["bc"] : [])
      await claim("c")
      await bridge.disconnect()
      await expect(reload("c", "ReloadPlugins")).rejects.toMatchObject({ code: "failed_precondition" })
      expect(bridge.claims()).toEqual(exclusive ? ["bc"] : [])
    } finally { await bridge.close() }
  }
})
