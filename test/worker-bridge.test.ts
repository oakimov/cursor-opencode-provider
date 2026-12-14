import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import http2 from "node:http2"
import path from "node:path"
import { FRAME_KIND_REQUEST, FRAME_KIND_RESPONSE, decodeWorker, encodeWorker } from "../src/protocol/worker-messages.js"
import { registrationHeaders, runBridgeClient } from "../src/worker/bridge-client.js"
import { EXIT_RELEASED_BY_BRIDGE } from "../src/protocol/worker-messages.js"
import { FLAG_GZIP, decodeFramePayload, encodeFrame } from "../src/protocol/framing.js"
import { parseWorkerArgs } from "../src/worker/cli.js"
import { liveWorkerStatus, stopCursorWorker } from "../src/worker/index.js"
import { writeWorkerStatus } from "../src/worker/identity.js"
import { CONNECT_GZIP_MIN_BYTES, encodeConnectFrame } from "../src/worker/transport.js"
import { withTempHostCache } from "./host-cache.js"

describe("worker bridge client", () => {
  test("answers a ping on a local Connect stream and stops on abort", async () => {
    const server = http2.createServer()
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("no port")
    const endpoint = `http://127.0.0.1:${address.port}`
    const frames: Uint8Array[] = []
    const stop = new AbortController()
    server.on("stream", (stream) => {
      const chunks: Uint8Array[] = []
      stream.on("data", (chunk: Buffer) => {
        chunks.push(chunk)
        const merged = Buffer.concat(chunks)
        chunks.length = 0
        let offset = 0
        while (offset + 5 <= merged.length) {
          const len = merged.readUInt32BE(offset + 1)
          if (offset + 5 + len > merged.length) {
            chunks.push(merged.subarray(offset))
            return
          }
          const payload = merged.subarray(offset + 5, offset + 5 + len)
          offset += 5 + len
          frames.push(payload)
          const decoded = decodeWorker<Record<string, unknown>>("Frame", payload)
          if (decoded.id === "ping-1") stop.abort()
        }
        if (offset < merged.length) chunks.push(merged.subarray(offset))
      })
      stream.write(encodeFrame(0, encodeWorker("Frame", {
        id: "heartbeat",
        kind: FRAME_KIND_RESPONSE,
      })))
      stream.write(encodeFrame(0, encodeWorker("Frame", {
        id: "ping-1",
        method: "/agent.v1.ControlService/Ping",
        kind: FRAME_KIND_REQUEST,
        data: encodeWorker("Empty", {}),
      })))
    })
    const run = runBridgeClient({
      registration: {
        endpoint,
        token: "test-token",
        workspace: "/work",
        workerId: "worker-1",
        displayName: "test",
        idleTimeoutSec: 0,
        ghostMode: false,
        labels: [],
        repositoryUrls: [],
        env: {},
      },
      heartbeatMs: 60_000,
      silenceMs: 5_000,
      connectTimeoutMs: 1_000,
      signal: stop.signal,
      handle: async (request) => {
        expect(request.method).toBe("Ping")
        return { kind: "unary", data: encodeWorker("Empty", {}) }
      },
    })
    const timer = setTimeout(() => stop.abort(), 3_000)
    try {
      await expect(run).resolves.toBeUndefined()
    } finally {
      clearTimeout(timer)
      stop.abort()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    const replies = frames.map((frame) => decodeWorker<Record<string, unknown>>("Frame", frame))
    expect(replies.some((frame) => frame.id === "ping-1" && frame.kind === FRAME_KIND_RESPONSE)).toBe(true)
    expect(JSON.stringify(replies)).not.toContain("test-token")
  })

  test("answers a pool release before the bridge says goodbye", async () => {
    const server = http2.createServer()
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("no port")
    const frames: Uint8Array[] = []
    const stop = new AbortController()
    server.on("stream", (stream) => {
      const chunks: Uint8Array[] = []
      stream.on("data", (chunk: Buffer) => {
        chunks.push(chunk)
        const merged = Buffer.concat(chunks)
        chunks.length = 0
        let offset = 0
        while (offset + 5 <= merged.length) {
          const len = merged.readUInt32BE(offset + 1)
          if (offset + 5 + len > merged.length) {
            chunks.push(merged.subarray(offset))
            return
          }
          frames.push(merged.subarray(offset + 5, offset + 5 + len))
          offset += 5 + len
        }
        if (offset < merged.length) chunks.push(merged.subarray(offset))
      })
      stream.write(encodeFrame(0, encodeWorker("Frame", {
        id: "heartbeat",
        kind: FRAME_KIND_RESPONSE,
      })))
      stream.write(encodeFrame(0, encodeWorker("Frame", {
        id: "release-1",
        method: "/agent.v1.LifecycleService/ReleaseWorker",
        kind: FRAME_KIND_REQUEST,
        data: encodeWorker("Empty", {}),
      })))
    })
    const run = runBridgeClient({
      registration: {
        endpoint: `http://127.0.0.1:${address.port}`,
        token: "test-token",
        workspace: "/work",
        workerId: "worker-1",
        displayName: "test",
        idleTimeoutSec: 0,
        ghostMode: false,
        labels: [{ key: "pool", value: "default" }],
        repositoryUrls: [],
        sharedAssignment: false,
        env: {},
      },
      heartbeatMs: 60_000,
      silenceMs: 5_000,
      connectTimeoutMs: 1_000,
      signal: stop.signal,
      handle: async (request) => {
        expect(request.method).toBe("ReleaseWorker")
        return { kind: "unary", data: encodeWorker("Empty", {}), stopAfter: "release" }
      },
    })
    const timer = setTimeout(() => stop.abort(), 3_000)
    try {
      await expect(run).resolves.toBeUndefined()
    } finally {
      clearTimeout(timer)
      stop.abort()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    const replies = frames.map((frame) => decodeWorker<Record<string, unknown>>("Frame", frame))
    expect(replies.some((frame) => frame.id === "release-1" && frame.kind === FRAME_KIND_RESPONSE)).toBe(true)
    const goodbye = replies.find((frame) => frame.id === "bridge-lifecycle/goodbye")
    expect((goodbye?.goodbye as { exit_reason?: number } | undefined)?.exit_reason).toBe(EXIT_RELEASED_BY_BRIDGE)
    expect(JSON.stringify(replies)).not.toContain("test-token")
  })

  test("parses the operator command without keeping a secret flag in status shape", () => {
    const parsed = parseWorkerArgs([
      "start",
      "--dir",
      "repo",
      "--server",
      "http://127.0.0.1:9",
      "--label",
      "env=dev",
      "--permission-mode",
      "interactive",
    ], "/work", {})
    expect(parsed.command).toBe("start")
    if (parsed.command !== "start") return
    expect(parsed.options.server).toBe("http://127.0.0.1:9")
    expect(parsed.options.labels).toEqual([{ key: "env", value: "dev" }])
    expect(parsed.options.permissionMode).toBe("interactive")
    expect(parsed.options.pool).toBeUndefined()
  })

  test("pool flags name the pool and keep a personal login out of the command", () => {
    const named = parseWorkerArgs([
      "start", "--dir", "repo", "--server", "http://127.0.0.1:9", "--pool", "build", "--label", "env=dev",
    ], "/work", {})
    if (named.command !== "start") throw new Error("expected start")
    expect(named.options.pool).toBe("build")
    expect(named.options.labels).toEqual([{ key: "pool", value: "build" }, { key: "env", value: "dev" }])

    const fromEnv = parseWorkerArgs([
      "start", "--dir", "repo", "--server", "http://127.0.0.1:9", "--pool",
    ], "/work", { CURSOR_WORKER_POOL_NAME: "from-env", CURSOR_API_KEY: "key-1" })
    if (fromEnv.command !== "start") throw new Error("expected start")
    expect(fromEnv.options.pool).toBe("from-env")
    expect(fromEnv.options.apiKey).toBe("key-1")

    const single = parseWorkerArgs([
      "start", "--dir", "repo", "--server", "http://127.0.0.1:9", "--single-use",
    ], "/work", {})
    if (single.command !== "start") throw new Error("expected start")
    expect(single.options.pool).toBe("default")

    expect(() => parseWorkerArgs([
      "start", "--dir", "repo", "--server", "http://127.0.0.1:9", "--pool-name", "build",
    ], "/work", {})).toThrow(/requires --pool/)
    expect(() => parseWorkerArgs([
      "start", "--dir", "repo", "--server", "http://127.0.0.1:9", "--pool", "other", "--pool-name", "mine",
    ], "/work", {})).toThrow(/disagree/)
  })

  test("pool registration omits shared assignment and repeats the held claim", async () => {
    const headers = await registrationHeaders({
      endpoint: "http://127.0.0.1:9",
      token: "test-token",
      workspace: "/work",
      workerId: "worker-1",
      displayName: "test",
      idleTimeoutSec: 3600,
      ghostMode: false,
      labels: [{ key: "pool", value: "build" }],
      repositoryUrls: [],
      sharedAssignment: false,
      claimedBcId: "bc-9",
    })
    expect(headers["x-shared-assignment-allowed"]).toBeUndefined()
    expect(headers["x-worker-claimed-bc-id"]).toBe("bc-9")
    expect(JSON.parse(headers["x-worker-labels"] ?? "")).toEqual([{ key: "pool", value: "build" }])
    const shared = await registrationHeaders({
      endpoint: "http://127.0.0.1:9",
      token: "test-token",
      workspace: "/work",
      workerId: "worker-1",
      displayName: "test",
      idleTimeoutSec: 3600,
      ghostMode: false,
      labels: [],
      repositoryUrls: [],
    })
    expect(shared["x-shared-assignment-allowed"]).toBe("true")
    expect(shared["x-worker-claimed-bc-id"]).toBeUndefined()
    expect(shared["x-working-directory-count"]).toBe("1")
    const counted = await registrationHeaders({
      endpoint: "http://127.0.0.1:9",
      token: "test-token",
      workspace: "/work",
      workerId: "worker-1",
      displayName: "test",
      idleTimeoutSec: 3600,
      ghostMode: false,
      labels: [],
      repositoryUrls: [],
      workspaceCount: 2,
    })
    expect(counted["x-working-directory-count"]).toBe("2")
  })

  test("frames of 1 KiB or more are gzipped", async () => {
    const small = await encodeConnectFrame(new Uint8Array(10))
    expect(small[0]).toBe(0)
    const payload = new Uint8Array(CONNECT_GZIP_MIN_BYTES).fill(1)
    const big = await encodeConnectFrame(payload)
    expect(big[0]! & FLAG_GZIP).toBe(FLAG_GZIP)
    expect(decodeFramePayload({ flags: big[0]!, payload: big.subarray(5) })).toEqual(payload)
  })

  test("status forgets a dead process and stop waits for it to exit", async () => {
    await withTempHostCache(async () => {
      const workspace = path.resolve("/work-status")
      writeWorkerStatus({
        pid: 2_147_483_647,
        workspace,
        server: "http://127.0.0.1:9",
        endpointHost: "127.0.0.1",
        connected: false,
        claimed: [],
        startedAt: 0,
      })
      expect(liveWorkerStatus(workspace)).toBeUndefined()
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" })
      writeWorkerStatus({
        pid: child.pid ?? 0,
        workspace,
        server: "http://127.0.0.1:9",
        endpointHost: "127.0.0.1",
        connected: true,
        claimed: [],
        startedAt: 0,
      })
      expect(await stopCursorWorker(workspace)).toBe("stopped")
      expect(liveWorkerStatus(workspace)).toBeUndefined()
    })
  })

  test("the endpoint can come from the environment and extra directories are kept", () => {
    const parsed = parseWorkerArgs([
      "start", "--dir", "/work", "--server", "http://127.0.0.1:9", "--worker-dir", "/other", "--worker-dir", "/work",
    ], "/work", { CURSOR_API_ENDPOINT: "http://127.0.0.1:8" })
    if (parsed.command !== "start") throw new Error("expected start")
    expect(parsed.options.endpoint).toBe("http://127.0.0.1:8")
    expect(parsed.options.workspaces).toEqual([path.resolve("/work"), path.resolve("/other")])
    const override = parseWorkerArgs([
      "start", "--dir", "/work", "--server", "http://127.0.0.1:9", "--endpoint", "http://127.0.0.1:7",
    ], "/work", { CURSOR_API_ENDPOINT: "http://127.0.0.1:8" })
    if (override.command !== "start") throw new Error("expected start")
    expect(override.options.endpoint).toBe("http://127.0.0.1:7")
  })

  test("stores a stable worker id without the access token", async () => {
    await withTempHostCache(async () => {
      const { workerIdFor, writeWorkerStatus, readWorkerStatus } = await import("../src/worker/identity.js")
      const first = workerIdFor({ workspace: "/work", name: "box" })
      const second = workerIdFor({ workspace: "/work", name: "box" })
      expect(second).toBe(first)
      expect(first).not.toContain("token")
      writeWorkerStatus({
        pid: 1,
        workspace: "/work",
        server: "http://127.0.0.1:9",
        endpointHost: "127.0.0.1:9",
        connected: false,
        claimed: [],
        startedAt: 1,
      })
      const status = JSON.stringify(readWorkerStatus("/work"))
      expect(status).not.toContain("Bearer")
      expect(status).not.toContain("crsr_")
      expect(status).not.toContain("checksum")
    })
  })
})

test("status isolates sibling workspaces, strips server secrets and rejects recycled PIDs", async () => {
  await withTempHostCache(async () => {
    const { readWorkerStatus } = await import("../src/worker/identity.js")
    const workspace = path.resolve("shared-directory", "one")
    const sibling = path.resolve("shared-directory", "two")
    const status = {
      pid: process.pid, workspace, server: "https://example.invalid/?access=private",
      endpointHost: "example.invalid", connected: true, claimed: [], startedAt: 123,
    }
    writeWorkerStatus(status)
    expect(liveWorkerStatus(sibling)).toBeUndefined()
    expect(readWorkerStatus(workspace)?.server).toBe("https://example.invalid")
    expect(() => writeWorkerStatus(status, undefined, true)).toThrow()
    writeWorkerStatus({ ...status, processStart: "previous process" })
    expect(liveWorkerStatus(workspace)).toBeUndefined()
    expect(readWorkerStatus(workspace)).toBeUndefined()
  })
})

test("a bridge HTTP auth rejection refreshes once and sends gzip headers on reconnect", async () => {
  const server = http2.createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("no port")
  const seen: string[] = []
  const stop = new AbortController()
  let refreshed = 0
  server.on("stream", (stream, headers) => {
    seen.push([headers.authorization, headers["connect-content-encoding"], headers["connect-accept-encoding"]].join(" "))
    stream.on("error", () => undefined)
    if (seen.length === 1) {
      stream.respond({ ":status": 401 })
      stream.end()
    } else stop.abort()
  })
  try {
    await runBridgeClient({
      registration: {
        endpoint: `http://127.0.0.1:${address.port}`, token: "first", workspace: "/work", workerId: "test",
        displayName: "test", idleTimeoutSec: 0, ghostMode: false, labels: [], repositoryUrls: [], env: {},
      },
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
      refreshToken: async () => { refreshed++; return "second" },
      handle: async () => { throw new Error("Unexpected request") },
    })
    expect(refreshed).toBe(1)
    expect(seen).toEqual(["Bearer first gzip gzip", "Bearer second gzip gzip"])
  } finally {
    stop.abort()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test("pre-aborted worker never opens a connection", async () => {
  let opened = false
  await runBridgeClient({
    registration: {
      endpoint: "http://127.0.0.1:9", token: "test", workspace: "/work", workerId: "test",
      displayName: "test", idleTimeoutSec: 0, ghostMode: false, labels: [], repositoryUrls: [],
    },
    signal: AbortSignal.abort(),
    open: async () => { opened = true; throw new Error("unexpected connection") },
    handle: async () => { throw new Error("Unexpected request") },
  })
  expect(opened).toBe(false)
})

test("controller cancellation retires the binding before a repeated id reaches the new owner", async () => {
  const stop = new AbortController()
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const replies: string[] = []
  const actions: string[] = []
  const request = encodeWorker("Frame", { id: "c/1", kind: FRAME_KIND_REQUEST, method: "/agent.v1.ControlService/Exec" })
  const cancel = encodeWorker("Frame", { id: "c", kind: FRAME_KIND_RESPONSE, method: "/bridge.internal/CancelController" })
  await runBridgeClient({
    registration: {
      endpoint: "http://127.0.0.1:9", token: "test", workspace: ".", workerId: "test",
      displayName: "test", idleTimeoutSec: 0, ghostMode: false, labels: [], repositoryUrls: [],
    },
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2500)]),
    open: async () => ({
      async *read() {
        yield request
        yield cancel
        yield request
        first.resolve()
        await second.promise
        return undefined
      },
      async write(bytes) {
        const frame = decodeWorker<{ id: string; data?: Uint8Array }>("Frame", bytes)
        if (frame.id === "c/1") {
          replies.push(Buffer.from(frame.data!).toString())
          second.resolve()
          stop.abort()
        }
      },
      close: () => second.resolve(),
      closed: Promise.resolve(),
    }),
    onCancelController: async id => { actions.push("cancel " + id) },
    onDisconnect: async () => { actions.push("disconnect") },
    handle: async () => {
      const initial = actions.length === 0
      actions.push(initial ? "old" : "new")
      if (initial) await first.promise
      return { kind: "unary", data: Buffer.from(initial ? "old" : "new") }
    },
  })
  expect(actions).toEqual(["old", "cancel c", "new", "disconnect"])
  expect(replies).toEqual(["new"])
})
