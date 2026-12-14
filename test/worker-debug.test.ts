import { expect, test } from "bun:test"
import { existsSync, statSync } from "node:fs"
import { connect } from "node:net"
import http from "node:http"
import http2 from "node:http2"
import { dirname } from "node:path"
import { createInterface } from "node:readline"
import { encodeMessage } from "../src/protocol/messages.js"
import { encodeWorker } from "../src/protocol/worker-messages.js"
import { encodeFrame } from "../src/protocol/framing.js"
import { runBridgeClient } from "../src/worker/bridge-client.js"
import { createHttpWorkerHost } from "../src/worker/opencode-client.js"
import { parseWorkerArgs } from "../src/worker/cli.js"
import { openWorkerDebug } from "../src/worker/debug.js"
import { createBridgeHandler } from "../src/worker/dispatch.js"
import type { WorkerHostApi } from "../src/opencode2/worker-host.js"

const local = test.skipIf(process.platform === "win32")
const control = {
  id: "c/2", bcId: "bc", service: "agent.v1.ControlService", method: "Exec",
  data: encodeWorker("ExecRequest", { command: "printf", args: ["secret-output"], environment: { KEY: "sensitive" } }),
}
const exec = {
  id: "c/3", bcId: "", service: "agent.v1.ExecService", method: "Exec",
  data: encodeMessage("ExecServerMessage", { id: 5, shell_stream_args: { command: "printf test" } }),
}
function attach(socketPath: string) {
  const socket = connect(socketPath)
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
  const next = async (name: string) => {
    for (;;) {
      const row = await lines.next()
      if (row.done) throw new Error("debugger closed")
      const event = JSON.parse(row.value)
      if (event.event === name) return event
    }
  }
  return { socket, next }
}

test("worker debug requires an explicit start flag", () => {
  const flags = ["start", "--server", "http://localhost"]
  const start = (...extra: string[]) => parseWorkerArgs([...flags, ...extra], ".", { CURSOR_PROVIDER_DEBUG: "1" })
  const plain = start()
  expect(plain.command === "start" && plain.options.debug).toBeUndefined()
  expect(start("--debug")).toMatchObject({ options: { debug: "observe" } })
  expect(start("--debug-intercept")).toMatchObject({ options: { debug: "intercept" } })
  expect(() => start("--debug", "--debug-intercept")).toThrow()
  expect(() => parseWorkerArgs(["status", "--debug"])).toThrow()
})

local("private observer sees commands and output without exposing environment, credentials or payloads on stderr", async () => {
  const logs: string[] = []
  const debug = await openWorkerDebug("observe", line => logs.push(line))
  const { socket, next } = attach(debug.socketPath)
  try {
    expect(statSync(dirname(debug.socketPath)).mode & 0o777).toBe(0o700)
    expect(statSync(debug.socketPath).mode & 0o777).toBe(0o600)
    expect(await next("attached")).toMatchObject({ mode: "observe" })
    await debug.before(control, AbortSignal.timeout(2000))
    const row = await next("dispatch")
    expect(row.detail).toMatchObject({ command: "printf", args: ["secret-output"], environment: "[redacted]" })
    debug.result(control, encodeWorker("ExecResponse", { stderr_event: { data: "secret-output" } }))
    expect((await next("result")).detail.stderr_event.data).toBe("secret-output")
    expect(logs.join("")).not.toMatch(/sensitive|secret-output|printf/)
  } finally {
    socket.destroy()
    await debug.close()
  }
  expect(existsSync(dirname(debug.socketPath))).toBe(false)
})

local("both Exec services pause before host access and stale decisions cannot authorize writes", async () => {
  const debug = await openWorkerDebug("intercept", () => {})
  const calls: string[] = []
  const api: WorkerHostApi = {
    claimOpen: async () => ({ sessionID: "s", agent: "build", workspaceDir: "." }),
    claimClose: async () => ({ closed: true }),
    shellOpen: async input => { calls.push(String(input.command)); return { runId: "run" } },
    shellPoll: async () => ({ chunks: [], done: true, exitCode: 0 }),
    shellCancel: async () => ({ cancelled: true }),
    control: async input => { calls.push(input.op); return {} },
    ping: async () => { throw new Error("Unexpected ping") },
    execTool: async () => { throw new Error("Unexpected tool") },
    readFile: async () => { throw new Error("Unexpected read") },
    shell: async () => { throw new Error("Unexpected shell") },
  }
  const bridge = createBridgeHandler(api, { debug })
  const signal = AbortSignal.timeout(3500)
  const lifecycle = (method: string) => bridge.handle({
    method, service: "agent.v1.LifecycleService", id: "c/1", bcId: "",
    data: encodeWorker(method + "Request", { bc_id: "bc" }),
  }, signal)
  const write = {
    ...control, method: "WriteTextFile", data: encodeWorker("WriteTextFileRequest", { path: "note", content: "body" }),
  }
  try {
    await lifecycle("ClaimWorker")
    const first = bridge.handle(exec, signal)
    const { socket, next } = attach(debug.socketPath)
    const a = await next("paused")
    expect(a.detail.shell_stream_args.command).toBe("printf test")
    expect(a.bcId).toBe("bc")
    const second = bridge.handle(control, signal)
    const b = await next("paused")
    expect(calls).toEqual([])
    socket.write("deny " + b.ticket + "\nallow " + a.ticket + "\n")
    await expect(second).rejects.toMatchObject({ code: "permission_denied" })
    const reply = await first
    if (reply.kind !== "stream") throw new Error("missing stream")
    const frames = []
    for await (const item of reply.items) frames.push(item)
    expect(frames).toHaveLength(3)
    expect(calls).toEqual(["printf test"])
    const third = bridge.handle(write, signal)
    expect((await next("paused")).detail.path).toBe("note")
    socket.write("allow " + a.ticket + "\n")
    await next("invalid-decision")
    await bridge.cancelController("c")
    await expect(third).rejects.toMatchObject({ code: "canceled" })
    await lifecycle("ClaimWorker")
    const fourth = bridge.handle(write, signal)
    await next("paused")
    socket.destroy()
    await expect(fourth).rejects.toMatchObject({ code: "permission_denied" })
    expect(calls).toEqual(["printf test"])
  } finally {
    await bridge.close()
    await debug.close()
  }
})

local("an absent debugger times out closed and Cloud cancellation releases the ticket", async () => {
  const debug = await openWorkerDebug("intercept", () => {}, 30)
  try {
    const stop = new AbortController()
    await expect(debug.before(control, stop.signal)).rejects.toMatchObject({ code: "permission_denied" })
    const waiting = debug.before(control, stop.signal)
    stop.abort()
    await expect(waiting).rejects.toMatchObject({ code: "canceled" })
  } finally { await debug.close() }
})

local("debugger distinguishes a cold plugin retry from failure and reports bridge status and heartbeat direction", async () => {
  const events: Record<string, unknown>[] = []
  const debug = await openWorkerDebug("observe", line => events.push(JSON.parse(line)))
  const stop = new AbortController()
  let calls = 0
  const host = http.createServer((request, response) => {
    request.resume()
    if (++calls === 1) {
      response.writeHead(400).end(JSON.stringify({ type: "rpc.unavailable" }))
      return
    }
    response.end(JSON.stringify({ output: { ok: true, workspaceDir: "." } }))
  })
  const peer = http2.createServer()
  peer.on("stream", stream => {
    stream.on("error", () => undefined)
    stream.on("data", () => stop.abort())
    stream.respond({ ":status": 200 })
    stream.write(encodeFrame(0, encodeWorker("Frame", { id: "heartbeat", kind: 2 })))
  })
  const listen = async (server: http.Server | http2.Http2Server) => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const addr = server.address()
    if (!addr || typeof addr === "string") throw new Error("Missing test listener")
    return `http://127.0.0.1:${addr.port}`
  }
  try {
    const client = createHttpWorkerHost({ server: await listen(host), directory: ".", debug, authorization: "test-secret" })
    await client.ping()
    expect(events.filter(e => e.event === "host-retry")).toMatchObject([
      { method: "ping", code: "rpc.unavailable", retry: 1, delayMs: 100 },
    ])
    expect(events.some(e => e.event === "host-error")).toBe(false)
    expect(events.some(e => e.event === "host-reply")).toBe(true)
    await runBridgeClient({
      debug, heartbeatMs: 25, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2500)]),
      registration: {
        endpoint: await listen(peer), token: "test-secret", workspace: ".", workerId: "test", displayName: "test",
        idleTimeoutSec: 0, ghostMode: false, labels: [], repositoryUrls: [], env: {},
      },
      handle: async () => { throw new Error("Unexpected request") },
    })
    expect(events.some(e => e.event === "bridge-http" && e.status === 200)).toBe(true)
    expect(events.filter(e => e.event === "heartbeat").map(e => e.direction).slice(0, 2)).toEqual(["in", "out"])
    expect(JSON.stringify(events)).not.toContain("test-secret")
  } finally {
    stop.abort()
    await Promise.all([host, peer].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await debug.close()
  }
})
