import { describe, it, expect } from "bun:test"
import { EventEmitter } from "node:events"
import http2 from "node:http2"
import type net from "node:net"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import {
  bidiRunStream,
  buildBaseHeaders,
  cacheHttp2SessionForTests,
  closeCachedHttp2SessionsForTests,
  cursorRunTerminationError,
  fetchAgentUrl,
  getSession,
  HTTP2_SESSION_MAX_AGE_MS,
  isAllowedAgentHost,
  normalizeAgentRunOrigin,
  resolveAgentOrigin,
  shouldReuseHttp2Session,
  unaryAvailableModels,
} from "../src/transport/connect.js"
import { createCursor } from "../src/index.js"
import { resetClientVersionCache } from "../src/protocol/client-version.js"
import { CursorProtocolError, CursorTransportError } from "../src/errors.js"
import { useTempHostCache } from "./host-cache.js"
import { heldTimers } from "./short-timers.js"
import { settles, waitUntil } from "./wait-until.js"

useTempHostCache()

const INSTALLER_FIXTURE = `var x="https://downloads.cursor.com/lab/2026.07.09-a3815c0/";`

function pendingFetchUntilAbort(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal
    if (!signal) return reject(new Error("missing timeout signal"))
    if (signal.aborted) return reject(signal.reason)
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
}

describe("resolveAgentOrigin", () => {
  it("requires an explicit resolved agent host", () => {
    expect(() => resolveAgentOrigin("")).toThrow("requires an allowlisted Cursor agent base URL")
  })

  it("uses the origin of an allowlisted Cursor agent host", () => {
    expect(resolveAgentOrigin("https://agentn.us.api5.cursor.sh/agent")).toBe(
      "https://agentn.us.api5.cursor.sh",
    )
  })

  it("keeps distinct allowlisted origins distinct (cache key property)", () => {
    const a = resolveAgentOrigin("https://agentn.us.api5.cursor.sh")
    const b = resolveAgentOrigin("https://agentn.eu.api5.cursor.sh")
    expect(a).not.toBe(b)
  })

  it("rejects non-agent hosts at the transport boundary", () => {
    expect(() => resolveAgentOrigin("https://alt.example:9443/agent")).toThrow(
      "requires an allowlisted Cursor agent base URL",
    )
    expect(() => resolveAgentOrigin("https://127.0.0.1:8443")).toThrow(
      "requires an allowlisted Cursor agent base URL",
    )
  })
})

describe("normalizeAgentRunOrigin", () => {
  it("accepts https origins under *.cursor.sh", () => {
    expect(normalizeAgentRunOrigin("https://agentn.us.api5.cursor.sh")).toBe(
      "https://agentn.us.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("agentn.eu.api5.cursor.sh")).toBe(
      "https://agentn.eu.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agent.api5.cursor.sh")).toBe(
      "https://agent.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agentn.api5.cursor.sh")).toBe(
      "https://agentn.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agent-gcpp-uswest.api5.cursor.sh")).toBe(
      "https://agent-gcpp-uswest.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agent-gcpp-eucentral.api5.cursor.sh")).toBe(
      "https://agent-gcpp-eucentral.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agent-gcpp-apsoutheast.api5.cursor.sh")).toBe(
      "https://agent-gcpp-apsoutheast.api5.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agentn.global.api5lat.cursor.sh")).toBe(
      "https://agentn.global.api5lat.cursor.sh",
    )
    expect(normalizeAgentRunOrigin("https://agentn.global.api5.cursor.sh")).toBe(
      "https://agentn.global.api5.cursor.sh",
    )
  })

  it("strips paths and rejects non-*.cursor.sh hosts and http", () => {
    expect(normalizeAgentRunOrigin("https://evil.example")).toBeNull()
    expect(normalizeAgentRunOrigin("http://agentn.us.api5.cursor.sh")).toBeNull()
    expect(normalizeAgentRunOrigin("https://agentn.us.api5.cursor.sh/extra?a=b#c")).toBe(
      "https://agentn.us.api5.cursor.sh",
    )
    expect(isAllowedAgentHost("agentn.us.api5.cursor.sh")).toBe(true)
    expect(isAllowedAgentHost("agent-gcpp-uswest.api5.cursor.sh")).toBe(true)
    expect(isAllowedAgentHost("evil.example")).toBe(false)
    expect(isAllowedAgentHost("cursor.sh")).toBe(false)
    expect(isAllowedAgentHost("cursor.sh.evil.com")).toBe(false)
  })
})

describe("buildBaseHeaders", () => {
  it("uses the supplied client version", () => {
    const headers = buildBaseHeaders("token", "cli-test-123")
    expect(headers["x-cursor-client-version"]).toBe("cli-test-123")
  })
})

describe("unary startup deadlines", () => {
  it("times out a stalled AvailableModels fetch with a sanitized typed error", async () => {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      return pendingFetchUntilAbort(init)
    }) as unknown as typeof fetch
    try {
      const error = await unaryAvailableModels("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      expect(error).toBeInstanceOf(CursorTransportError)
      expect(error).toMatchObject({
        code: "CURSOR_AVAILABLE_MODELS_TIMEOUT",
        origin: "transport",
        transient: true,
        replaySafe: true,
      })
      expect(error.message).not.toContain("secret-token")
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })

  it("times out stalled AvailableModels and GetServerConfig JSON body reads", async () => {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      const response = Response.json({})
      Object.defineProperty(response, "json", {
        value: () => new Promise<never>(() => {}),
      })
      return response
    }) as unknown as typeof fetch
    try {
      const availableModelsError = await unaryAvailableModels("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      const agentUrlError = await fetchAgentUrl("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      expect(availableModelsError).toMatchObject({ code: "CURSOR_AVAILABLE_MODELS_TIMEOUT" })
      expect(agentUrlError).toMatchObject({
        code: "CURSOR_AGENT_URL_TIMEOUT",
        origin: "transport",
        transient: true,
        replaySafe: true,
      })
      expect(availableModelsError.message).not.toContain("secret-token")
      expect(agentUrlError.message).not.toContain("secret-token")
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })

  it("times out a stalled GetServerConfig fetch", async () => {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      return pendingFetchUntilAbort(init)
    }) as unknown as typeof fetch
    try {
      const error = await fetchAgentUrl("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      expect(error).toBeInstanceOf(CursorTransportError)
      expect(error).toMatchObject({ code: "CURSOR_AGENT_URL_TIMEOUT" })
      expect(error.message).not.toContain("secret-token")
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })

  it("times out unary error-body reads that ignore abort", async () => {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      const response = new Response("", { status: 503 })
      Object.defineProperty(response, "text", {
        value: () => new Promise<never>(() => {}),
      })
      return response
    }) as unknown as typeof fetch
    try {
      const availableModelsError = await unaryAvailableModels("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      const agentUrlError = await fetchAgentUrl("secret-token", { timeoutMs: 10 })
        .then(() => undefined, (cause) => cause)
      expect(availableModelsError).toMatchObject({ code: "CURSOR_AVAILABLE_MODELS_TIMEOUT" })
      expect(agentUrlError).toMatchObject({ code: "CURSOR_AGENT_URL_TIMEOUT" })
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })

  it("rejects invalid unary timeout values before fetching", async () => {
    const realFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      throw new Error("unexpected fetch")
    }) as unknown as typeof fetch
    try {
      for (const request of [
        unaryAvailableModels("secret-token", { timeoutMs: 0 }),
        fetchAgentUrl("secret-token", { timeoutMs: Number.NaN }),
      ]) {
        const error = await request.then(() => undefined, (cause) => cause)
        expect(error).toBeInstanceOf(CursorProtocolError)
        expect(error).toMatchObject({ code: "CURSOR_INVALID_TIMEOUT" })
      }
      expect(calls).toBe(0)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe("Run transport lifecycle", () => {
  it("rotates an otherwise-open shared HTTP/2 session before its maximum age", () => {
    const state = { destroyed: false, closed: false }
    expect(shouldReuseHttp2Session(state, 1_000, 1_000 + HTTP2_SESSION_MAX_AGE_MS - 1)).toBe(true)
    expect(shouldReuseHttp2Session(state, 1_000, 1_000 + HTTP2_SESSION_MAX_AGE_MS)).toBe(false)
    expect(shouldReuseHttp2Session({ destroyed: true, closed: false }, 1_000, 1_001)).toBe(false)
  })

  it("uses response trailers when reporting a remotely ended Run", () => {
    const error = cursorRunTerminationError({
      responseStatus: 200,
      responseHeaders: { "grpc-status": "0" },
      responseTrailers: { "grpc-status": "14", "grpc-message": "upstream unavailable" },
    })
    expect(error.message).toContain("gRPC status 14")
    expect(error.message).toContain("upstream unavailable")
  })

  it("retains HTTP response diagnostics when a Run ends remotely", () => {
    const error = cursorRunTerminationError({
      responseStatus: 503,
      responseHeaders: { ":status": 503, "x-cursor-error": "overloaded" },
    })
    expect(error.message).toContain('"x-cursor-error":"overloaded"')
  })

  it("does not classify bare HTTP 200 EOF as successful completion", () => {
    expect(cursorRunTerminationError({ responseStatus: 200 }).message).toContain(
      "ended before turn_ended",
    )
  })

  it("reports a Run closed once Cursor ends its response, while the request side is still open", async () => {
    const origin = "https://agentn.ended-response-test.cursor.sh"
    const server = http2.createServer()
    const sessions = new Set<http2.ServerHttp2Session>()
    server.on("session", (session) => sessions.add(session))
    server.on("stream", (stream) => {
      stream.on("error", () => {})
      stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
      stream.end()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const client = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
    client.on("error", () => {})
    await new Promise<void>((resolve, reject) => {
      client.once("connect", () => resolve())
      client.once("error", reject)
    })
    const savedClientVersion = process.env.CURSOR_CLIENT_VERSION
    process.env.CURSOR_CLIENT_VERSION = "cli-ended-response-test"
    resetClientVersionCache()
    cacheHttp2SessionForTests(origin, client)
    try {
      const run = await bidiRunStream("token", { baseURL: origin })
      // A Run waiting on the host is kept when Cursor ends it, and can be asked
      // at that moment, before the stream has closed, whether it takes writes.
      const closedAtEnd = new Promise<boolean>((resolve) => run.onTerminal(() => resolve(run.isClosed())))
      try {
        for await (const _ of run.frames()) { /* Cursor sends nothing before ending */ }
      } catch { /* a bare end is not a finished turn */ }
      expect(await closedAtEnd).toBe(true)
      expect(run.isClosed()).toBe(true)
      let failure: unknown
      try {
        await run.write(Uint8Array.of(0, 0, 0, 0, 0))
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(CursorTransportError)
      run.destroy()
    } finally {
      closeCachedHttp2SessionsForTests()
      for (const session of sessions) session.destroy()
      await new Promise((resolve) => server.close(resolve))
      if (savedClientVersion === undefined) delete process.env.CURSOR_CLIENT_VERSION
      else process.env.CURSOR_CLIENT_VERSION = savedClientVersion
      resetClientVersionCache()
    }
  })

  it("advertises only the response compression it can decode", async () => {
    const origin = "https://agentn.accept-encoding-test.cursor.sh"
    const server = http2.createServer()
    const sessions = new Set<http2.ServerHttp2Session>()
    server.on("session", (session) => sessions.add(session))
    const requestHeaders = new Promise<http2.IncomingHttpHeaders>((resolve) => {
      server.on("stream", (stream, headers) => {
        stream.on("error", () => {})
        stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
        resolve(headers)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const client = http2.connect(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
    client.on("error", () => {})
    await new Promise<void>((resolve, reject) => {
      client.once("connect", () => resolve())
      client.once("error", reject)
    })
    const savedClientVersion = process.env.CURSOR_CLIENT_VERSION
    process.env.CURSOR_CLIENT_VERSION = "cli-accept-encoding-test"
    resetClientVersionCache()
    cacheHttp2SessionForTests(origin, client)
    try {
      const run = await bidiRunStream("token", { baseURL: origin })
      const headers = await requestHeaders
      run.destroy()
      expect(headers[":path"]).toBe("/agent.v1.AgentService/Run")
      expect(headers["connect-accept-encoding"]).toBe("gzip")
    } finally {
      closeCachedHttp2SessionsForTests()
      for (const session of sessions) session.destroy()
      await new Promise((resolve) => server.close(resolve))
      if (savedClientVersion === undefined) delete process.env.CURSOR_CLIENT_VERSION
      else process.env.CURSOR_CLIENT_VERSION = savedClientVersion
      resetClientVersionCache()
    }
  })
})

describe("Run reset ordering", () => {
  // Control the order in which the runtime exposes end, the reset and its cause.
  const baseURL = "https://agentn.reset-test.cursor.sh"
  function cacheStream() {
    const events = new EventEmitter()
    const stream = Object.assign(events, {
      rstCode: 0,
      writes: 0,
      write() { this.writes++; return false },
      close() { events.emit("close") },
    })
    const client = Object.assign(new EventEmitter(), {
      ref() {}, unref() {}, close() {}, destroy() {},
      ping(done: () => void) { done(); return true },
      request: () => stream,
    })
    cacheHttp2SessionForTests(baseURL, client as unknown as http2.ClientHttp2Session)
    return stream
  }

  async function open(unanswered = false) {
    const stream = cacheStream()
    if (unanswered) await getSession(baseURL) // Reuse without a ping, so a refusal can be resent.
    const run = await bidiRunStream("test", { baseURL })
    if (!unanswered) stream.emit("response", { ":status": 200 })
    const terminal = new Promise(resolve => run.onTerminal(resolve))
    return { stream, run, terminal, [Symbol.dispose]() { run.destroy(); closeCachedHttp2SessionsForTests() } }
  }

  for (const aborted of [true, false]) {
    it(`keeps CANCEL reported a turn after end (aborted=${aborted})`, async () => {
      using fixture = await open()
      using timers = heldTimers(ms => ms === 25)
      const { run, stream, terminal } = fixture
      const read = run.frames()[Symbol.asyncIterator]().next().catch(error => error)
      stream.emit("end")
      expect(run.isClosed()).toBe(true)
      await new Promise<void>(resolve => setImmediate(resolve))
      if (aborted) stream.emit("aborted")
      stream.rstCode = http2.constants.NGHTTP2_CANCEL
      stream.emit("close")
      const failure = await settles(read)
      expect(failure).toMatchObject({ code: "ERR_HTTP2_STREAM_CANCEL", rstCode: 8 })
      expect(await settles(terminal)).toEqual({ kind: "remote-error", error: failure })
    })
  }

  it("settles a failed drain if the response ends and close never comes", async () => {
    using fixture = await open()
    using timers = heldTimers(ms => ms === 25)
    const { run, stream } = fixture
    await run.write(Uint8Array.of(1))
    const drain = run.waitForDrain!().catch(error => error)
    stream.emit("end")
    timers.elapse()
    expect((await settles(drain)).message).toContain("ended before drain")
    expect(stream.listenerCount("drain")).toBe(0)
  })

  it("keeps a local stop local while waiting for close", async () => {
    using fixture = await open()
    const { run, stream, terminal } = fixture
    stream.emit("end")
    run.destroy()
    stream.emit("aborted")
    expect(await settles(terminal)).toEqual({ kind: "local-close" })
  })

  it("does not delay a completed Connect response", async () => {
    using fixture = await open()
    using timers = heldTimers(ms => ms === 25)
    const { stream, terminal } = fixture
    stream.emit("data", Uint8Array.of(2, 0, 0, 0, 2, 123, 125))
    stream.emit("end")
    expect(timers.delays).toEqual([])
    expect(await settles(terminal)).toEqual({ kind: "remote-clean-close" })
  })

  it("retains the original error and the reset even when the stream detaches", async () => {
    using fixture = await open()
    const { stream, terminal } = fixture
    const cause = new Error("cancelled")
    stream.rstCode = http2.constants.NGHTTP2_CANCEL
    stream.emit("aborted")
    stream.rstCode = 0
    stream.emit("error", cause)
    stream.emit("close")
    expect(await settles(terminal)).toMatchObject({ kind: "remote-error", error: { code: "ERR_HTTP2_STREAM_CANCEL", rstCode: 8, cause } })
  })

  it("neither infers RST 8 from abort nor labels a different reset CANCEL", async () => {
    for (const reset of [0, http2.constants.NGHTTP2_INTERNAL_ERROR]) {
      using fixture = await open()
      const { stream, terminal } = fixture
      stream.rstCode = reset
      stream.emit("aborted")
      stream.emit("close")
      expect(await settles(terminal)).toMatchObject({
        kind: "remote-error",
        error: { code: reset ? "ERR_HTTP2_STREAM_ERROR" : "ERR_HTTP2_STREAM_CANCEL", rstCode: reset || undefined },
      })
    }
  })

  it("includes a late reset in the failed drain without making it replayable", async () => {
    using fixture = await open()
    const { run, stream } = fixture
    expect(await run.write(Uint8Array.of(1))).toBe(false)
    const drain = run.waitForDrain!().catch(error => error)
    const cause = Object.assign(new Error("reset"), { code: "ERR_HTTP2_STREAM_ERROR" })
    stream.emit("error", cause)
    expect(() => run.write(Uint8Array.of(2))).toThrow()
    stream.emit("drain")
    stream.rstCode = http2.constants.NGHTTP2_INTERNAL_ERROR
    stream.emit("close")
    const failure = await settles(drain)
    expect(failure).toMatchObject({ code: cause.code, rstCode: 2, replaySafe: false })
    expect(failure.cause).toBe(cause)
  })

  it("reports a server rejection to a blocked writer even if the error arrives first", async () => {
    using fixture = await open()
    const { run, stream } = fixture
    await run.write(Uint8Array.of(1))
    const drain = run.waitForDrain!().catch(error => error)
    stream.emit("error", new Error("reset"))
    expect(() => run.write(Uint8Array.of(2))).toThrow()
    stream.emit("trailers", { "grpc-status": "14" })
    stream.emit("close")
    expect(await settles(drain)).toMatchObject({ grpcStatus: "14" })
  })

  it("settles a blocked unanswered write on local stop or read idle even without close", async () => {
    for (const stop of [true, false]) {
      using timers = heldTimers(ms => ms === 120_000)
      using fixture = await open(true)
      const { run, stream } = fixture
      await run.write(Uint8Array.of(1))
      const drain = run.waitForDrain!().catch(error => error)
      stream.emit("error", new Error("before headers"))
      await new Promise<void>(resolve => setImmediate(resolve))
      if (stop) run.destroy()
      else timers.elapse()
      const failure = await settles(drain)
      if (stop) expect(failure.name).toBe("CursorLocalCancellationError")
      else expect(failure.code).toBe("CURSOR_READ_IDLE_TIMEOUT")
      expect(stream.listenerCount("drain")).toBe(0)
    }
  })

  it("ignores a refused stream's late drain while waiting for the replacement", async () => {
    using fixture = await open(true)
    const { run, stream, terminal } = fixture
    await run.write(Uint8Array.of(1))
    let drained = false
    const drain = run.waitForDrain!().then(() => { drained = true })
    stream.rstCode = http2.constants.NGHTTP2_REFUSED_STREAM
    stream.emit("close")
    stream.emit("drain")
    const replacement = cacheStream()
    await waitUntil(() => replacement.writes === 1)
    expect(drained).toBe(false)
    replacement.emit("drain")
    await settles(drain)
    replacement.emit("aborted")
    replacement.emit("close")
    expect(await settles(terminal)).toMatchObject({ kind: "remote-error", error: { rstCode: undefined } })
  })
})

describe("explicit agent Run host overrides", () => {
  it("rejects non-*.cursor.sh hosts before opening a Run stream", async () => {
    const model = createCursor({
      name: "cursor",
      accessToken: "token",
      agentBaseURL: "https://evil.example",
    }).languageModel("cursor-test")

    await expect(
      model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      } as LanguageModelV3CallOptions),
    ).rejects.toThrow("Invalid Cursor agent base URL override")
  })

  it("surfaces GetServerConfig failure from the model call", async () => {
    const realFetch = globalThis.fetch
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      if (url.includes("GetServerConfig")) {
        throw new Error("config down")
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as unknown as typeof fetch

    try {
      const model = createCursor({
        name: "cursor",
        accessToken: "token",
        retry: { maxAttempts: 1 },
      }).languageModel("cursor-test")

      await expect(
        model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        } as LanguageModelV3CallOptions),
      ).rejects.toThrow("GetServerConfig network request failed")
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })

  it("retains unary HTTP status text and response bodies", async () => {
    const realFetch = globalThis.fetch
    const responseBody = `${"x".repeat(200)}-truncated`
    resetClientVersionCache()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("cursor.com/install")) {
        return new Response(INSTALLER_FIXTURE, { status: 200 })
      }
      if (url.includes("AvailableModels") || url.includes("GetServerConfig")) {
        return new Response(responseBody, { status: 503, statusText: "Service Unavailable" })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as unknown as typeof fetch

    try {
      const expectHttpDiagnostics = async (request: Promise<unknown>) => {
        try {
          await request
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          expect(message).toContain(`Service Unavailable - ${responseBody.slice(0, 200)}`)
          expect(message).not.toContain(responseBody.slice(200))
          return
        }
        throw new Error("expected request to fail")
      }

      await expectHttpDiagnostics(unaryAvailableModels("token"))
      await expectHttpDiagnostics(fetchAgentUrl("token"))
    } finally {
      globalThis.fetch = realFetch
      resetClientVersionCache()
    }
  })
})
