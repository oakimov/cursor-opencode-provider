import { WorkerConnectError } from "./connect-errors.js"
import http2 from "node:http2"
import { resolveHttpsProxyUrl, openProxiedTlsSocket, type ProxyEnv } from "../transport/https-proxy.js"

export type { ProxyEnv }
import { encodeFrame, encodeGzipFrame, decodeFramePayload, FLAG_END_STREAM, type Frame } from "../protocol/framing.js"

/** Cursor's Connect client gzips frames at or above this size. */
export const CONNECT_GZIP_MIN_BYTES = 1024

export async function encodeConnectFrame(payload: Uint8Array): Promise<Uint8Array> {
  if (payload.length >= CONNECT_GZIP_MIN_BYTES) return encodeGzipFrame(payload)
  return encodeFrame(0, payload)
}

const SESSION_OPTIONS = {
  maxFrameSize: 16_777_215,
  initialWindowSize: 1_048_576,
  maxHeaderListSize: 65_536,
  maxSessionMemory: 256,
} as const

export type BridgeTarget = {
  origin: string
  authority: string
}

/** `api2.cursor.sh` connects to the direct ALB and keeps the public authority. */
export function bridgeTarget(endpoint: string): BridgeTarget {
  const url = new URL(endpoint)
  if (url.username || url.password || (url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new WorkerConnectError("invalid_argument", "Worker connections require HTTPS or local loopback HTTP")
  }
  if (url.hostname === "api2.cursor.sh") {
    const direct = new URL(url.href)
    direct.hostname = "api2direct.cursor.sh"
    return { origin: direct.origin, authority: url.host }
  }
  return { origin: url.origin, authority: url.host }
}

export type ConnectEnd = {
  error?: { code?: string; message?: string }
}

export type BridgeBytes = {
  write: (payload: Uint8Array) => Promise<void>
  read: () => AsyncGenerator<Uint8Array, ConnectEnd | undefined>
  close: () => void
  readonly closed: Promise<void>
}

export async function openBridgeStream(input: {
  endpoint: string
  headers: Record<string, string>
  env?: ProxyEnv
  signal?: AbortSignal
  onResponse?: (status: number) => void
}): Promise<BridgeBytes> {
  const target = bridgeTarget(input.endpoint)
  const session = await connectSession(target.origin, input.env ?? process.env, input.signal)
  let stream: http2.ClientHttp2Stream
  try {
    input.signal?.throwIfAborted()
    stream = session.request({
      ":method": "POST",
      ":path": "/agent.v1.PrivateWorkerBridgeExternalService/Connect",
      ":authority": target.authority,
      "content-type": "application/connect+proto",
      "connect-protocol-version": "1",
      "connect-content-encoding": "gzip",
      "connect-accept-encoding": "gzip",
      "user-agent": "connect-es/1.6.1",
      ...input.headers,
    })
  } catch (error) {
    session.destroy()
    throw error
  }

  let chain: Promise<void> = Promise.resolve()
  const write = (payload: Uint8Array): Promise<void> => {
    chain = chain.then(async () => {
      const frame = await encodeConnectFrame(payload)
      await new Promise<void>((resolve, reject) => {
        if (closed || stream.destroyed || stream.closed) return reject(new Error("Bridge closed"))
        let written = false
        let drained = false
        const finish = (error?: Error | null) => {
          if (!error && !(written && drained)) return
          stream.off("close", onClose)
          stream.off("drain", onDrain)
          if (error) reject(error)
          else resolve()
        }
        const onClose = () => finish(new Error("Bridge closed during write"))
        const onDrain = () => { drained = true; finish() }
        stream.once("close", onClose)
        drained = stream.write(frame, (error) => { written = true; finish(error) })
        if (!drained) stream.once("drain", onDrain)
        finish()
      })
    })
    return chain
  }

  let closed = false
  const done = new Promise<void>((resolve) => {
    stream.once("close", () => {
      closed = true
      ended = true
      deliver(undefined)
      session.destroy()
      resolve()
    })
  })
  const close = () => {
    if (closed) return
    ended = true
    deliver(undefined)
    stream.close(http2.constants.NGHTTP2_CANCEL)
    session.destroy()
  }

  const pending: Uint8Array[] = []
  let waiter: ((frame: Frame | undefined) => void) | undefined
  let failure: Error | undefined
  let trailer: ConnectEnd | undefined
  let ended = false
  const chunks: Uint8Array[] = []
  const deliver = (frame: Frame | undefined) => {
    const next = waiter
    waiter = undefined
    if (next) next(frame)
    else if (frame) pending.push(frame.payload)
  }
  const push = (buf: Uint8Array) => {
    let offset = 0
    const merged = concat(chunks, buf)
    chunks.length = 0
    while (offset + 5 <= merged.length) {
      const flags = merged[offset]!
      const len = ((merged[offset + 1]! << 24) | (merged[offset + 2]! << 16) | (merged[offset + 3]! << 8) | merged[offset + 4]!) >>> 0
      if (len > 64 * 1024 * 1024) throw new Error("Bridge frame too large")
      if (offset + 5 + len > merged.length) {
        chunks.push(merged.subarray(offset))
        return
      }
      const payload = merged.subarray(offset + 5, offset + 5 + len)
      offset += 5 + len
      if (flags & FLAG_END_STREAM) {
        trailer = parseEnd(decodeFramePayload({ flags, payload }))
        ended = true
        deliver(undefined)
        return
      }
      deliver({ flags, payload: decodeFramePayload({ flags, payload }) })
    }
    if (offset < merged.length) chunks.push(merged.subarray(offset))
  }
  stream.once("response", (headers) => {
    const status = Number(headers[":status"])
    input.onResponse?.(status)
    if (status === 200) return
    const code = status === 401 ? "unauthenticated" : status === 403 ? "permission_denied"
      : status === 404 || status === 501 ? "unimplemented" : "unavailable"
    failure = new WorkerConnectError(code, `Bridge returned HTTP ${status}`)
    close()
  })
  stream.on("data", (chunk: Buffer) => {
    if (ended) return
    try { push(chunk) } catch (error) {
      failure = error instanceof Error ? error : new Error("Invalid bridge frame")
      close()
    }
  })
  stream.once("error", (error: Error) => {
    failure ??= error
    ended = true
    deliver(undefined)
  })
  stream.once("end", () => {
    ended = true
    deliver(undefined)
  })

  async function* read(): AsyncGenerator<Uint8Array, ConnectEnd | undefined> {
    while (!failure) {
      if (pending.length > 0) {
        yield pending.shift()!
        continue
      }
      if (ended) break
      const next = await new Promise<Frame | undefined>((resolve) => { waiter = resolve })
      if (!next) break
      yield next.payload
    }
    if (failure) throw failure
    return trailer
  }

  return { write, read, close, closed: done }
}

function parseEnd(payload: Uint8Array): ConnectEnd {
  if (payload.length === 0) return {}
  try {
    return JSON.parse(new TextDecoder().decode(payload)) as ConnectEnd
  } catch {
    return { error: { code: "unknown", message: "Unreadable Connect trailer" } }
  }
}

function concat(chunks: Uint8Array[], extra: Uint8Array): Uint8Array {
  const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0) + extra.length
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  out.set(extra, offset)
  return out
}

function connectSession(origin: string, env: ProxyEnv, signal?: AbortSignal): Promise<http2.ClientHttp2Session> {
  return new Promise((resolve, reject) => {
    let session: http2.ClientHttp2Session | undefined
    const abort = () => fail(new Error("Bridge connect aborted"))
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", abort)
      session?.destroy()
      reject(error)
    }
    const url = new URL(origin)
    const port = url.port ? Number(url.port) : (url.protocol === "http:" ? 80 : 443)
    const proxy = url.protocol === "https:" ? resolveHttpsProxyUrl(url.hostname, env, port) : undefined
    const finish = (connection: http2.ClientHttp2Session) => {
      session = connection
      if (settled) return connection.destroy()
      session.once("close", () => fail(new Error("Bridge closed before connect")))
      session.once("connect", () => {
        if (settled) return
        settled = true
        signal?.removeEventListener("abort", abort)
        resolve(connection)
      })
      session.once("error", (error) => fail(error instanceof Error ? error : new Error(String(error))))
    }
    if (signal?.aborted) {
      fail(new Error("Bridge connect aborted"))
      return
    }
    signal?.addEventListener("abort", abort, { once: true })
    if (!proxy) {
      finish(http2.connect(origin, SESSION_OPTIONS))
      return
    }
    void openProxiedTlsSocket({
      proxy,
      targetHost: url.hostname,
      targetPort: port,
      signal,
    }).then((socket) => {
      finish(http2.connect(origin, { ...SESSION_OPTIONS, createConnection: () => socket }))
    }).catch((error: unknown) => fail(error instanceof Error ? error : new Error(String(error))))
  })
}
