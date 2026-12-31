import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test"
import http2 from "node:http2"
import net from "node:net"
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import protobuf from "protobufjs"
import { createCursor } from "../src/index.js"
import { getContextEpoch, resetContextEpochsForTests } from "../src/context/epoch.js"
import { getFrozenRequestContext, resetFrozenRequestContextsForTests } from "../src/context/frozen.js"
import { getHostCacheDirOverride } from "../src/context/paths.js"
import { imageContentHash } from "../src/image-input.js"
import { clearPendingCursorImages, pendingCursorImageCount } from "../src/image-staging.js"
import {
  resetTurnStateForTests,
  settleRunSavesForTests,
} from "../src/language-model.js"
import { peekLostRequest, rememberLostRequest, resetLostRequestsForTests } from "../src/lost-request.js"
import { getConversationBlob, resetConversationBlobsForTests, setConversationBlob } from "../src/protocol/blob-store.js"
import * as limits from "../src/attachment-limits.js"
import type { NativeMediaOptions } from "../src/native-media.js"
import { getCheckpoint, resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import {
  boundConversationId,
  hasConversationBinding,
  resetConversationBindingsForTests,
} from "../src/protocol/conversation-bind.js"
import {
  getPersistedConversation,
  resetConversationPersistenceForTests,
} from "../src/protocol/conversation-persistence.js"
import { resetSnapshotGenerationsForTests } from "../src/protocol/conversation-state.js"
import { decodeFramePayload } from "../src/protocol/framing.js"
import { CURSOR_IMAGE_SAVE_TOOL } from "../src/protocol/generate-image.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import {
  heldHistoryImageHashes,
  resetHeldHistoryImagesForTests,
} from "../src/protocol/sent-history-images.js"
import { getTurnProvenance, resetTurnProvenanceForTests } from "../src/protocol/turn-provenance.js"
import { sessionManager } from "../src/session.js"
import { announceHostSteer, earlySteerRecords, recordEarlySteer, resetHostSteersForTests } from "../src/host-steer.js"
import {
  CURSOR_COMPACTION_OPTION,
  CURSOR_SESSION_GENERATE_OPTION,
} from "../src/shared.js"
import { cacheHttp2SessionForTests, closeCachedHttp2SessionsForTests } from "../src/transport/connect.js"
import { heldTimers } from "./short-timers.js"
import { useTempHostCache } from "./host-cache.js"
import {
  anyCommittedId,
  anyPricedWithCacheWrite,
  anyPricedWithoutCacheWrite,
} from "./committed-metadata.js"

const VIDEO_MODEL = "gemini-video"
const TEXT_MODEL = "text-only-model"

const ORIGIN = "https://agentn.session-generate-test.cursor.sh"
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const

// Exact default keep-alive prompt from OpenCode v2.6.6 `packages/core/src/plugin/warming.ts:16`.
const WARMING_PROMPT =
  "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK"

const PNG_BYTES = Uint8Array.of(
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
  0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
  0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
)

type CapturedRun = {
  index: number
  conversationId: string
  checkpoint: Uint8Array | undefined
  requestContextBytes: Uint8Array
  messageId: string
  videos: number
  images: number
  userText: string
  prependedHistory: string[]
  clientMessages: Array<Record<string, unknown>>
}

type RunHandler = (
  run: CapturedRun,
  stream: http2.ServerHttp2Stream,
  waitClientMessage: () => Promise<Record<string, unknown>>,
) => Promise<void> | void

let server: http2.Http2Server
let client: http2.ClientHttp2Session
let runs: CapturedRun[] = []
let handler: RunHandler = () => {}
const savedProxy: Record<string, string | undefined> = {}

function connectFrame(payload: Uint8Array, flags = 0): Buffer {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

function serverFrame(message: Record<string, unknown>): Buffer {
  return connectFrame(encodeMessage("AgentServerMessage", message))
}

function endStreamError(code: string, message: string): Buffer {
  return connectFrame(
    new TextEncoder().encode(JSON.stringify({ error: { code, message } })),
    0x02,
  )
}

/** Build a valid checkpoint protobuf carrying `token_details` (field #5) and optional reachable blob ref (field #3). */
function makeCheckpoint(usedTokens: number, maxTokens: number, tag: string, blobRef?: Uint8Array): Uint8Array {
  const details = protobuf.Writer.create()
    .uint32(8).uint32(usedTokens)
    .uint32(16).uint32(maxTokens)
    .finish()
  const writer = protobuf.Writer.create()
    .uint32(42).bytes(details)
    .uint32(10).bytes(new TextEncoder().encode(tag))
  if (blobRef) writer.uint32(26).bytes(blobRef)
  return writer.finish()
}

function makeBlobHash(seed: number): Uint8Array {
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) out[i] = ((seed + i * 7) % 200) + 1
  out[0] = 0xff // ensure non-ASCII so isBlobIdHash() is true
  return out
}

beforeAll(async () => {
  for (const key of PROXY_KEYS) {
    savedProxy[key] = process.env[key]
    delete process.env[key]
  }
  server = http2.createServer()
  server.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
    stream.on("error", () => {})
    let pending = Buffer.alloc(0)
    let captured: CapturedRun | undefined
    const queued: Array<Record<string, unknown>> = []
    const waiters: Array<(msg: Record<string, unknown>) => void> = []
    const waitClientMessage = (): Promise<Record<string, unknown>> => {
      const next = queued.shift()
      if (next) return Promise.resolve(next)
      return new Promise((resolve) => waiters.push(resolve))
    }
    const pushClientMessage = (msg: Record<string, unknown>) => {
      captured?.clientMessages.push(msg)
      const waiter = waiters.shift()
      if (waiter) waiter(msg)
      else queued.push(msg)
    }

    stream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const message = decodeMessage<Record<string, unknown>>(
          "AgentClientMessage",
          decodeFramePayload({ flags: pending[0]!, payload: pending.subarray(5, 5 + length) }),
        )
        pending = pending.subarray(5 + length)
        if (message.run_request && !captured) {
          const rr = message.run_request as Record<string, unknown>
          const state = rr.conversation_state as Uint8Array | undefined
          const action = rr.action as Record<string, unknown> | undefined
          const userAction = action?.user_message_action as Record<string, unknown> | undefined
          const userMsg = userAction?.user_message as Record<string, unknown> | undefined
          const rc = (userAction?.request_context ?? {}) as Record<string, unknown>
          const prepended = Array.isArray(userAction?.prepend_user_messages)
            ? (userAction.prepend_user_messages as Array<Record<string, unknown>>).map((m) => String(m?.text ?? ""))
            : []
          const selected = (userMsg?.selected_context as Record<string, unknown> | undefined)
          const selectedImages = Array.isArray(selected?.selected_images) ? selected.selected_images : []
          captured = {
            index: runs.length + 1,
            conversationId: String(rr.conversation_id ?? ""),
            checkpoint: state && state.length > 0 ? Uint8Array.from(state) : undefined,
            requestContextBytes: encodeMessage("RequestContext", rc),
            messageId: String(userMsg?.message_id ?? ""),
            videos: Array.isArray(selected?.selected_videos) ? selected.selected_videos.length : 0,
            images: selectedImages.length,
            userText: String(userMsg?.text ?? ""),
            prependedHistory: prepended,
            clientMessages: [],
          }
          runs.push(captured)
          void Promise.resolve(handler(captured, stream, waitClientMessage)).catch(() => {})
        } else {
          pushClientMessage(message)
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address() as net.AddressInfo
  client = http2.connect(`http://127.0.0.1:${address.port}`)
  await new Promise<void>((resolve, reject) => {
    client.once("connect", () => resolve())
    client.once("error", reject)
  })
})

afterAll(async () => {
  closeCachedHttp2SessionsForTests()
  client?.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const key of PROXY_KEYS) {
    if (savedProxy[key] === undefined) delete process.env[key]
    else process.env[key] = savedProxy[key]
  }
})

useTempHostCache()

beforeEach(() => {
  runs = []
  handler = () => {}
})

afterEach(async () => {
  await settleRunSavesForTests()
  sessionManager.dispose()
  clearPendingCursorImages()
  resetTurnStateForTests()
  resetConversationPersistenceForTests()
  resetSnapshotGenerationsForTests()
  resetConversationBindingsForTests()
  resetCheckpointsForTests()
  resetConversationBlobsForTests()
  resetFrozenRequestContextsForTests()
  resetContextEpochsForTests()
  resetTurnProvenanceForTests()
  resetHeldHistoryImagesForTests()
  resetLostRequestsForTests()
  resetHostSteersForTests()
})

const STANDARD_TOOLS: LanguageModelV3FunctionTool[] = [
  { type: "function", name: "shell", description: "Run shell", inputSchema: { type: "object" } },
  { type: "function", name: "read", description: "Read file", inputSchema: { type: "object" } },
  { type: "function", name: CURSOR_IMAGE_SAVE_TOOL, description: "Save image", inputSchema: { type: "object" } },
]

const userMsg = (text: string): LanguageModelV3Prompt[number] => ({
  role: "user",
  content: [{ type: "text", text }],
})

const userWithImage = (text: string, data: Uint8Array): LanguageModelV3Prompt[number] => ({
  role: "user",
  content: [
    { type: "text", text },
    { type: "file", mediaType: "image/png", data },
  ],
})

const assistantMsg = (text: string): LanguageModelV3Prompt[number] => ({
  role: "assistant",
  content: [{ type: "text", text }],
})

async function runModel(
  sessionID: string,
  prompt: LanguageModelV3Prompt,
  opts?: {
    generate?: boolean
    tools?: LanguageModelV3FunctionTool[]
    modelId?: string
    abortSignal?: AbortSignal
    nativeMedia?: NativeMediaOptions
  },
): Promise<{ parts: LanguageModelV3StreamPart[]; text: string; finish?: Extract<LanguageModelV3StreamPart, { type: "finish" }> }> {
  const cacheDir = getHostCacheDirOverride()!
  cacheHttp2SessionForTests(ORIGIN, client)
  const model = createCursor({
    name: "cursor",
    accessToken: "example-token",
    agentBaseURL: ORIGIN,
    cacheDir,
    workspaceRoot: cacheDir,
    retry: { baseDelayMs: 1, maxDelayMs: 5 },
    ...(opts?.nativeMedia ? { nativeMedia: opts.nativeMedia } : {}),
  }).languageModel(opts?.modelId ?? anyCommittedId())
  const { stream } = await model.doStream({
    prompt,
    headers: { "x-opencode-session-id": sessionID },
    tools: opts?.tools ?? STANDARD_TOOLS,
    ...(opts?.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    providerOptions: {
      cursor: {
        [CURSOR_COMPACTION_OPTION]: false,
        ...(opts?.generate ? { [CURSOR_SESSION_GENERATE_OPTION]: true } : {}),
      },
    },
  } as LanguageModelV3CallOptions)
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  while (true) {
    const next = await reader.read()
    if (next.done) break
    parts.push(next.value)
  }
  const text = parts
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => p.type === "text-delta")
    .map((p) => p.delta)
    .join("")
  const finish = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "finish" }> => p.type === "finish")
  return { parts, text, finish }
}

describe("OpenCode 2 session.generate (warming / /btw) non-mutating Runs", () => {
  it("returns an idle checkpoint and its KV bytes to a read-only Run and the next ordinary turn", async () => {
    using idle = heldTimers(ms => ms === 900_000)
    const key = "idle-warm"
    const hash = makeBlobHash(77)
    const checkpoint = makeCheckpoint(48, 256, "idle", hash)
    const bytes = Uint8Array.of(19, 20, 21)
    const replies: unknown[] = []
    handler = async (run, stream, waitClient) => {
      // A timer that survived setup could take the bytes before this get.
      idle.elapse()
      const args = run.index === 1
        ? { set_blob_args: { blob_id: hash, blob_data: bytes } }
        : { get_blob_args: { blob_id: hash } }
      stream.write(serverFrame({ kv_server_message: { id: 8, ...args } }))
      const reply = await waitClient()
      if (run.index > 1) replies.push(reply.kv_client_message)
      stream.write(serverFrame({ conversation_checkpoint_update: checkpoint }))
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
      stream.end(serverFrame({ interaction_update: { turn_ended: { input_tokens: 48, output_tokens: 1 } } }))
    }
    await runModel(key, [userMsg("first")])
    const first = runs[0]!
    for (const generate of [true, false]) {
      expect(getConversationBlob(first.conversationId, hash)).toEqual(bytes)
      idle.elapse()
      expect(getCheckpoint(first.conversationId)).toBeUndefined()
      expect(getConversationBlob(first.conversationId, hash)).toBeUndefined()
      const result = await runModel(key, [userMsg("first"), assistantMsg("OK"), userMsg("again")], { generate })
      expect(result.text).toBe("OK")
      const run = runs.at(-1)!
      expect(run.conversationId).toBe(first.conversationId)
      expect(run.checkpoint).toEqual(checkpoint)
      expect(run.requestContextBytes).toEqual(first.requestContextBytes)
      expect(replies.at(-1)).toMatchObject({ id: 8, get_blob_result: { blob_data: bytes } })
    }
    expect(replies).toHaveLength(2)
  })

  it("text-only session: warming pings resume Turn 1's checkpoint warmly without overwriting checkpoint, blobs, or provenance", async () => {
    const sessionID = "ses_warm_text"
    const blob1 = makeBlobHash(1)
    const blobPing = makeBlobHash(2)
    const p1 = makeCheckpoint(20_466, 1_000_000, "p1", blob1)
    const pPing1 = makeCheckpoint(20_706, 1_000_000, "p-ping-1")
    const pPing2 = makeCheckpoint(20_706, 1_000_000, "p-ping-2")
    const p2 = makeCheckpoint(21_000, 1_000_000, "p2")
    let ping1GetBlobFound: Uint8Array | undefined

    handler = async (run, stream, waitClient) => {
      if (run.index === 1) {
        stream.write(serverFrame({
          kv_server_message: { id: 1, set_blob_args: { blob_id: blob1, blob_data: new TextEncoder().encode("turn1-blob") } },
        }))
        await waitClient()
        stream.write(serverFrame({ conversation_checkpoint_update: p1 }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "4" } } }))
        stream.write(serverFrame({
          interaction_update: {
            turn_ended: { input_tokens: 20_466, output_tokens: 4, cache_read: 9_767, cache_write: 10_695 },
          },
        }))
        stream.end()
      } else if (run.index === 2) {
        // Ping 1 reads Turn 1's blob and writes its own ephemeral blob + checkpoint.
        stream.write(serverFrame({ kv_server_message: { id: 1, get_blob_args: { blob_id: blob1 } } }))
        const reply = await waitClient()
        ping1GetBlobFound = ((reply.kv_client_message as Record<string, unknown>)
          ?.get_blob_result as Record<string, unknown>)?.blob_data as Uint8Array
        stream.write(serverFrame({
          kv_server_message: { id: 2, set_blob_args: { blob_id: blobPing, blob_data: new TextEncoder().encode("ping-blob") } },
        }))
        await waitClient()
        stream.write(serverFrame({ conversation_checkpoint_update: pPing1 }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
        stream.write(serverFrame({
          interaction_update: {
            turn_ended: { input_tokens: 20_706, output_tokens: 4, cache_read: 20_462, cache_write: 240 },
          },
        }))
        stream.end()
      } else if (run.index === 3) {
        stream.write(serverFrame({ conversation_checkpoint_update: pPing2 }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
        stream.write(serverFrame({
          interaction_update: {
            turn_ended: { input_tokens: 20_706, output_tokens: 4, cache_read: 20_462, cache_write: 240 },
          },
        }))
        stream.end()
      } else {
        stream.write(serverFrame({ conversation_checkpoint_update: p2 }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "done" } } }))
        stream.write(serverFrame({
          interaction_update: {
            turn_ended: { input_tokens: 21_000, output_tokens: 4, cache_read: 20_466, cache_write: 534 },
          },
        }))
        stream.end()
      }
    }

    // Turn 1
    const t1 = await runModel(sessionID, [userMsg("Count to 4")])
    expect(t1.text).toBe("4")
    const convId = runs[0]!.conversationId
    expect(Buffer.compare(getCheckpoint(convId)!, p1)).toBe(0)
    expect(getTurnProvenance(sessionID)?.text).toBe("4")

    // Ping 1 — resumes P1 warmly, reads B1, does NOT overwrite P1, B1, or provenance.
    const ping1 = await runModel(
      sessionID,
      [userMsg("Count to 4"), assistantMsg("4"), userMsg(WARMING_PROMPT)],
      { generate: true },
    )
    expect(ping1.text).toBe("OK")
    expect(runs[1]!.conversationId).toBe(convId)
    expect(Buffer.compare(runs[1]!.checkpoint!, p1)).toBe(0)
    expect(Buffer.compare(runs[1]!.requestContextBytes, runs[0]!.requestContextBytes)).toBe(0)
    expect(new TextDecoder().decode(ping1GetBlobFound)).toBe("turn1-blob")
    // Warming cache-hit check (`warming.ts:125`): cacheRead >= cacheWrite.
    expect(ping1.finish?.usage.inputTokens.cacheRead).toBeGreaterThan(
      ping1.finish?.usage.inputTokens.cacheWrite ?? 0,
    )
    // Session state is completely untouched.
    expect(Buffer.compare(getCheckpoint(convId)!, p1)).toBe(0)
    expect(getConversationBlob(convId, blobPing)).toBeUndefined()
    expect(getTurnProvenance(sessionID)?.text).toBe("4")
    await settleRunSavesForTests()
    const persistedAfterPing = await getPersistedConversation(getHostCacheDirOverride()!, sessionID)
    expect(Buffer.compare(persistedAfterPing!.checkpoint!, p1)).toBe(0)

    // Ping 2 — STILL resumes Turn 1's P1 without `foreign-history` reset.
    const ping2 = await runModel(
      sessionID,
      [userMsg("Count to 4"), assistantMsg("4"), userMsg(WARMING_PROMPT)],
      { generate: true },
    )
    expect(ping2.text).toBe("OK")
    expect(runs[2]!.conversationId).toBe(convId)
    expect(Buffer.compare(runs[2]!.checkpoint!, p1)).toBe(0)
    expect(Buffer.compare(runs[2]!.requestContextBytes, runs[0]!.requestContextBytes)).toBe(0)

    // Turn 2 — STILL resumes Turn 1's P1 warmly (no reset!) and advances state to P2.
    const t2 = await runModel(
      sessionID,
      [userMsg("Count to 4"), assistantMsg("4"), userMsg("Reply with exactly: done.")],
    )
    expect(t2.text).toBe("done")
    expect(runs[3]!.conversationId).toBe(convId)
    expect(Buffer.compare(runs[3]!.checkpoint!, p1)).toBe(0)
    expect(Buffer.compare(getCheckpoint(convId)!, p2)).toBe(0)
    expect(getTurnProvenance(sessionID)?.text).toBe("done")
  })

  const videoOptions = { modelId: VIDEO_MODEL, nativeMedia: { videoModels: ["gemini-*"] } }
  const webm = Buffer.from("1a45dfa3874282847765626d", "hex")
  const clip: LanguageModelV3Prompt[number] = { role: "user", content: [
    { type: "text", text: "Describe the clip" },
    { type: "file", mediaType: "video/webm", data: webm },
  ] }

  const field = (tag: number, data: Uint8Array | string) =>
    protobuf.Writer.create().uint32(tag * 8 + 2).bytes(Buffer.from(data)).finish()

  const steerCases = ["own", "foreign", "changed", "attachment"]
  it.each(steerCases)("checks a video receipt after reconnect (steer %s)", async kind => {
    const sessionID = "ses_video_steer"
    const checkpoint = Buffer.concat([makeCheckpoint(100, 1000, "partial"), field(8, "clip"), field(8, "steer")])
    handler = async (run, stream, waitClient) => {
      if (run.index === 1) {
        if (!announceHostSteer({ sessionID, inboxID: "follow", text: "Which color?" })) {
          stream.end(endStreamError("invalid_argument", "steer was not accepted"))
          return
        }
        const { conversation_action } = await waitClient() as {
          conversation_action: { inject_context_action: {
            injection_id: string
            user_context: { user_message: { message_id: string; text: string } }
          } }
        }
        const { injection_id, user_context: { user_message } } = conversation_action.inject_context_action
        const save = (id: string, value: Uint8Array) => setConversationBlob(run.conversationId, Buffer.from(id), value)
        save("clip", field(1, field(1, "user")))
        save("user", Buffer.concat([field(2, run.messageId), field(3, field(23, field(8, webm)))]))
        save("steer", field(1, field(1, "follow")))
        save("follow", Buffer.concat([
          field(1, kind === "changed" ? "Different question" : user_message.text),
          field(2, kind === "foreign" ? "foreign" : user_message.message_id),
          ...(kind === "attachment" ? [field(3, field(23, field(8, "replacement")))] : []),
        ]))
        stream.write(serverFrame({ interaction_update: { context_injection_state: {
          injection_id, state: { delivered: { step: 1 } },
        } } }))
        stream.write(serverFrame({ conversation_checkpoint_update: checkpoint }))
        stream.end(endStreamError("unavailable", "drop"))
        return
      }
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "Blue." } } }))
      stream.end(serverFrame({ interaction_update: { turn_ended: { input_tokens: 110, output_tokens: 3 } } }))
    }
    const result = await runModel(sessionID, [clip], videoOptions)
    expect(runs.map(run => run.videos)).toEqual([1, 0])
    expect(runs[1]?.checkpoint).toEqual(checkpoint)
    expect(result.text).toContain("Blue.")
    expect(result.text.includes("unverified")).toBe(kind !== "own")
  })

  it.each([true, false])("preserves video text, tools policy and original receipt on resume (receipt %p)", async confirmed => {
    const checkpoint = Buffer.concat([makeCheckpoint(100, 1000, "partial"), field(8, "turn")])
    handler = (run, stream) => {
      if (run.index === 1) {
        setConversationBlob(run.conversationId, Buffer.from("turn"), field(1, field(1, "user")))
        setConversationBlob(run.conversationId, Buffer.from("user"), Buffer.concat([
          field(2, run.messageId), field(3, field(23, field(8, confirmed ? webm : Buffer.from("other")))),
        ]))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "First frame. " } } }))
        stream.write(serverFrame({ conversation_checkpoint_update: checkpoint }))
        stream.end(endStreamError("unavailable", "drop"))
        return
      }
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "Last frame." } } }))
      stream.end(serverFrame({ interaction_update: { turn_ended: { input_tokens: 110, output_tokens: 3 } } }))
    }
    const result = await runModel("ses_video_resume", [clip], videoOptions)
    expect(runs.map(run => run.videos)).toEqual([1, 0])
    expect(runs[1]?.checkpoint).toEqual(checkpoint)
    expect(result.text).toContain("First frame. Last frame.")
    expect(result.text.includes("unverified")).toBe(!confirmed)
  })

  it.each([
    { kind: "video", resumed: ["Blue.", " Yellow."], extra: "" },
    { kind: "plain", resumed: ["Blu", "e. Yellow."], extra: "" },
    { kind: "suffix", resumed: ["Blu", "e. Yellow. More."], extra: " More." },
    { kind: "divergent", resumed: ["Blue.", " Green."], extra: "Blue. Green." },
    { kind: "partial", resumed: ["Blue."], extra: "Blue." },
    { kind: "continuation", resumed: ["Already complete."], extra: "Already complete." },
    { kind: "repeat within resume", resumed: ["Blue. Yellow.", "Blue. Yellow."], extra: "Blue. Yellow." },
  ])("handles a re-chunked answer after checkpoint EOF ($kind)", async ({ kind, resumed, extra }) => {
    const checkpoint = makeCheckpoint(100, 1000, "partial")
    handler = (run, stream) => {
      for (const text of run.index === 1 ? ["Blue. Yel", "low."] : resumed) {
        stream.write(serverFrame({ interaction_update: { text_delta: { text } } }))
      }
      if (run.index === 1) {
        stream.end(serverFrame({ conversation_checkpoint_update: checkpoint }))
        return
      }
      stream.end(serverFrame({ interaction_update: { turn_ended: { input_tokens: 110, output_tokens: 3 } } }))
    }
    const video = kind === "video"
    const id = "ses_replayed_answer"
    const result = await runModel(id, video ? [clip] : [userMsg("Colors?")], videoOptions)
    expect(runs.map(run => run.videos)).toEqual([video ? 1 : 0, 0])
    expect(runs[1]?.checkpoint).toEqual(checkpoint)
    expect(result.finish?.finishReason.unified).toBe("stop")
    expect(result.text).toBe("Blue. Yellow." + extra +
      (video ? "\n\nCursor did not confirm the original video in this turn. Treat this analysis as unverified." : ""))
    expect(getTurnProvenance(id)?.text).toBe(result.text.replace(/\s/g, ""))
  })

  it.each(["plain", "video"])("keeps a single %s answer when a prefix replay disconnects again", async kind => {
    const checkpoint = makeCheckpoint(100, 1000, "partial")
    const video = kind === "video"
    handler = (run, stream) => {
      const send = (text: string) => stream.write(serverFrame({ interaction_update: { text_delta: { text } } }))
      if (run.index === 1) {
        send("Blue. Yellow.")
        stream.end(serverFrame({ conversation_checkpoint_update: checkpoint }))
      } else if (run.index === 2) {
        send("Bl")
        send("ue.")
        if (video) stream.end(endStreamError("unavailable", "drop"))
        else stream.end()
      } else {
        send("Blue. Y")
        send("ellow. Green.")
        stream.end(serverFrame({ interaction_update: { turn_ended: { input_tokens: 110, output_tokens: 4 } } }))
      }
    }
    const id = "ses_interrupted_replay"
    const result = await runModel(id, video ? [clip] : [userMsg("Colors?")], videoOptions)
    expect(runs.map(run => run.videos)).toEqual([video ? 1 : 0, 0, 0])
    expect(runs.slice(1).map(run => run.checkpoint)).toEqual([checkpoint, checkpoint])
    expect(result.finish?.finishReason.unified).toBe("stop")
    expect(result.text).toBe("Blue. Yellow. Green." +
      (video ? "\n\nCursor did not confirm the original video in this turn. Treat this analysis as unverified." : ""))
    expect(getTurnProvenance(id)?.text).toBe(result.text.replace(/\s/g, ""))
  })

  it("refuses a shell after video resume and allows tools again on a plain follow-up", async () => {
    handler = async (run, stream, waitClientMessage) => {
      if (run.index === 1) {
        stream.write(serverFrame({ conversation_checkpoint_update: makeCheckpoint(100, 1000, "partial") }))
        stream.end(endStreamError("unavailable", "drop"))
        return
      }
      stream.write(serverFrame({
        exec_server_message: { id: 1, shell_args: { command: "echo hello", tool_call_id: "call-test" } },
      }))
      if (run.index === 2) await waitClientMessage()
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "Done." } } }))
      stream.write(serverFrame({ interaction_update: { turn_ended: { input_tokens: 110, output_tokens: 3 } } }))
    }
    const answer = await runModel("ses_video_tools", [clip], videoOptions)
    expect(answer.parts.some(p => p.type === "tool-call")).toBe(false)
    expect(answer.text).toContain("unverified")
    expect(runs[1]?.clientMessages.some(m => m.exec_client_message)).toBe(true)
    const next = await runModel("ses_video_tools", [userMsg("Describe the clip"), assistantMsg(answer.text), userMsg("Now use tools")], videoOptions)
    expect(next.parts.some(p => p.type === "tool-call")).toBe(true)
  })

  it("keeps tool results on a video handoff, retries a failed handoff and adopts only its new checkpoint", async () => {
    const id = "ses_video_handoff"
    const original = Buffer.concat([makeCheckpoint(200, 1000, "video"), Buffer.from("420174", "hex")])
    const replacement = makeCheckpoint(300, 1000, "replacement")
    handler = (run, stream) => {
      if (run.index === 2) {
        stream.end(endStreamError("permission_denied", "refused"))
        return
      }
      stream.write(serverFrame({ conversation_checkpoint_update: run.index === 1 ? original : replacement }))
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
      stream.end(serverFrame({ interaction_update: { turn_ended: { input_tokens: 120, output_tokens: 3 } } }))
    }
    const history: LanguageModelV3Prompt = [
      userMsg("Read the number"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "cursor_prev", toolName: "read", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "cursor_prev", toolName: "read",
        output: { type: "text", value: "read-number-739" } }] },
      assistantMsg("Done"), userMsg("Describe the clip"),
    ]
    await runModel(id, history, videoOptions)
    const conversation = runs[0]!.conversationId
    setConversationBlob(conversation, Buffer.from("t"), Buffer.from("0a030a0175", "hex"))
    setConversationBlob(conversation, Buffer.from("u"), Buffer.from("1a06ba01030a0176", "hex"))
    const prompt = [...history, assistantMsg("OK"), userMsg("What was the number?")]
    const target = { modelId: TEXT_MODEL, nativeMedia: videoOptions.nativeMedia }
    expect((await runModel(id, prompt, target)).parts.some(p => p.type === "error")).toBe(true)
    expect(getCheckpoint(conversation)).toEqual(original)
    expect((await runModel(id, prompt, target)).text).toBe("OK")
    for (const run of runs.slice(1)) {
      expect(run.conversationId).toBe(conversation)
      expect(run.checkpoint).toBeUndefined()
      expect(run.userText).toContain("earlier video")
      expect(run.prependedHistory.join(" ")).toContain("read-number-739")
    }
    await runModel(id, [...prompt, assistantMsg("OK"), userMsg("Again")], target)
    expect(runs[3]?.checkpoint).toEqual(replacement)
  })

  it("checks the complete encoded media request before opening a Run", async () => {
    const small = { ...limits.attachmentLimits(), maxRequestBytes: webm.length + 1 }
    const budget = spyOn(limits, "attachmentLimits").mockReturnValue(small)
    try {
      await expect(runModel("ses_media_size", [clip], videoOptions)).rejects.toMatchObject({
        message: expect.stringContaining("Cursor attachment rejected: The encoded request"),
        responseBody: expect.stringContaining("Cursor attachment rejected: The encoded request"),
        statusCode: 400, isRetryable: false,
      })
      expect(runs).toHaveLength(0)
    } finally { budget.mockRestore() }
  })

  it.each([true, false])("reuses the video checkpoint for a progress continuation only when supported (handoff %p)", async handoff => {
    const id = "ses_video_progress"
    const original = Buffer.concat([makeCheckpoint(200, 1000, "video"), Buffer.from("420174", "hex")])
    handler = (run, stream) => {
      if (run.index === 1) stream.write(serverFrame({ conversation_checkpoint_update: original }))
      const text = run.index === 2 ? "Checking the history" : "Done."
      stream.write(serverFrame({ interaction_update: { text_delta: { text } } }))
      stream.end(serverFrame({ interaction_update: { turn_ended: { input_tokens: 120, output_tokens: 3 } } }))
    }
    const prior = process.env.CURSOR_PROGRESS_CONTINUATION
    process.env.CURSOR_PROGRESS_CONTINUATION = "1"
    try {
      const originalAnswer = await runModel(id, [clip], videoOptions)
      const conversation = runs[0]!.conversationId
      setConversationBlob(conversation, Buffer.from("t"), Buffer.from("0a030a0175", "hex"))
      setConversationBlob(conversation, Buffer.from("u"), Buffer.from("1a06ba01030a0176", "hex"))
      const answer = await runModel(id, [
        userMsg("Describe the clip"), assistantMsg(originalAnswer.text), userMsg("Explain the ending"),
      ], handoff ? undefined : videoOptions)
      expect(answer.text).toContain("Done.")
      expect(runs).toHaveLength(3)
      if (handoff) {
        expect(runs[2]?.checkpoint).toBeUndefined()
        expect(runs[2]?.prependedHistory.join(" ")).toContain("Explain the ending")
      } else {
        expect(runs[2]?.checkpoint).toEqual(original)
        expect(runs[2]?.prependedHistory).toEqual([])
      }
      expect(runs[2]?.userText).toContain("Continue the same turn")
    } finally {
      if (prior === undefined) delete process.env.CURSOR_PROGRESS_CONTINUATION
      else process.env.CURSOR_PROGRESS_CONTINUATION = prior
    }
  })

  it("keeps an inline-video checkpoint away from a generate call on a model without video", async () => {
    const sessionID = "ses_warm_video"
    // Field 8 reaches blob "t" -> blob "u", a user message holding one selected video.
    const p1 = Buffer.concat([makeCheckpoint(20_466, 1_000_000, "video-p1"), Buffer.from("420174", "hex")])
    const nativeMedia = { videoModels: ["gemini-*"] }

    handler = (run, stream) => {
      if (run.index === 1) stream.write(serverFrame({ conversation_checkpoint_update: p1 }))
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
      stream.write(serverFrame({ interaction_update: { turn_ended: { input_tokens: 10, output_tokens: 1 } } }))
      stream.end()
    }

    await runModel(sessionID, [userMsg("Describe the clip")], { modelId: VIDEO_MODEL, nativeMedia })
    const convId = runs[0]!.conversationId
    setConversationBlob(convId, Buffer.from("t"), Buffer.from("0a030a0175", "hex"))
    setConversationBlob(convId, Buffer.from("u"), Buffer.from("1a06ba01030a0176", "hex"))
    const ping: LanguageModelV3Prompt = [userMsg("Describe the clip"), assistantMsg("OK"), userMsg(WARMING_PROMPT)]

    await runModel(sessionID, ping, { generate: true, modelId: VIDEO_MODEL, nativeMedia })
    expect(runs[1]!.conversationId).toBe(convId)
    expect(Buffer.compare(runs[1]!.checkpoint!, p1)).toBe(0)

    await runModel(sessionID, ping, { generate: true, modelId: TEXT_MODEL, nativeMedia })
    expect(runs[2]!.conversationId).not.toBe(convId)
    expect(runs[2]!.checkpoint).toBeUndefined()
    expect(runs[2]!.prependedHistory.join("\n")).toContain("Describe the clip")
    await runModel(sessionID, ping, { generate: true, modelId: TEXT_MODEL })
    expect(runs[3]!.checkpoint).toBeUndefined()
    expect(Buffer.compare(getCheckpoint(convId)!, p1)).toBe(0)
  })

  it("image session: pings skip previously sent history image and emit zero cursor_image_save; Turn 2 resumes warmly", async () => {
    const sessionID = "ses_warm_image"
    const p1 = makeCheckpoint(20_466, 1_000_000, "img-p1")
    const pPing = makeCheckpoint(20_706, 1_000_000, "img-ping")
    const p2 = makeCheckpoint(21_000, 1_000_000, "img-p2")

    handler = (run, stream) => {
      if (run.index === 1) {
        stream.write(serverFrame({ conversation_checkpoint_update: p1 }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "4" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 20_466, output_tokens: 4, cache_read: 9_000, cache_write: 11_466 } },
        }))
      } else if (run.index === 2 || run.index === 3) {
        stream.write(serverFrame({ conversation_checkpoint_update: pPing }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 20_706, output_tokens: 4, cache_read: 20_462, cache_write: 240 } },
        }))
      } else {
        stream.write(serverFrame({ conversation_checkpoint_update: p2 }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "done" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 21_000, output_tokens: 4, cache_read: 20_466, cache_write: 534 } },
        }))
      }
      stream.end()
    }

    // Turn 1 with attached PNG
    const t1 = await runModel(sessionID, [userWithImage("How many stripes?", PNG_BYTES)])
    expect(t1.text).toBe("4")
    expect(runs[0]!.images).toBe(1)
    const convId = runs[0]!.conversationId
    const expectedHash = imageContentHash(PNG_BYTES)
    expect(heldHistoryImageHashes(sessionID, convId, p1)?.has(expectedHash)).toBe(true)

    // Ping 1 and Ping 2 — both skip the history image and emit zero tool calls.
    for (const i of [1, 2]) {
      const ping = await runModel(
        sessionID,
        [userWithImage("How many stripes?", PNG_BYTES), assistantMsg("4"), userMsg(WARMING_PROMPT)],
        { generate: true },
      )
      expect(ping.text).toBe("OK")
      expect(ping.parts.some((p) => p.type === "tool-call")).toBe(false)
      expect(runs[i]!.conversationId).toBe(convId)
      expect(Buffer.compare(runs[i]!.checkpoint!, p1)).toBe(0)
      expect(runs[i]!.images).toBe(0)
    }

    // Turn 2 (text-only) — resumes Turn 1's checkpoint with zero reset and zero images.
    const t2 = await runModel(
      sessionID,
      [userWithImage("How many stripes?", PNG_BYTES), assistantMsg("4"), userMsg("Reply with exactly: done.")],
    )
    expect(t2.text).toBe("done")
    expect(t2.parts.some((p) => p.type === "tool-call")).toBe(false)
    expect(runs[3]!.conversationId).toBe(convId)
    expect(Buffer.compare(runs[3]!.checkpoint!, p1)).toBe(0)
    expect(runs[3]!.images).toBe(0)
    expect(pendingCursorImageCount()).toBe(0)
  })

  it("isolates a concurrent generate call while a held Run is open without draining, cancelling, or consuming session state", async () => {
    const sessionID = "ses_held_generate"
    const pHeld = makeCheckpoint(5_000, 1_000_000, "held-p")
    let heldStream: http2.ServerHttp2Stream | undefined

    handler = async (run, stream, waitClient) => {
      if (run.index === 1) {
        heldStream = stream
        stream.write(serverFrame({ conversation_checkpoint_update: pHeld }))
        stream.write(serverFrame({
          exec_server_message: { id: 1, shell_args: { command: "sleep 30", tool_call_id: "call-shell" } },
        }))
        // Wait for the real continuation result after the concurrent generate finishes.
        const continuation = await waitClient()
        expect((continuation.exec_client_message as Record<string, unknown>)?.id).toBe(1)
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "shell finished" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 6_000, output_tokens: 10, cache_read: 5_000, cache_write: 1_000 } },
        }))
        stream.end()
      } else {
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "side answer" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 2_000, output_tokens: 5, cache_read: 0, cache_write: 2_000 } },
        }))
        stream.end()
      }
    }

    // Start Turn 1, which pauses on a held shell tool call.
    const step1 = await runModel(sessionID, [userMsg("Run sleep")])
    const toolCall = step1.parts.find(
      (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call",
    )
    expect(toolCall).toBeDefined()
    const heldSession = sessionManager.findOpenByOpenCodeSessionId(sessionID)
    expect(heldSession).toBeDefined()
    expect(heldSession!.pending.size).toBe(1)

    // Record a lost-request entry to confirm generate never drops it.
    rememberLostRequest({
      sessionKey: sessionID,
      conversationId: heldSession!.conversationId,
      checkpoint: pHeld,
      text: "queued request",
    })

    // Run `/btw`-style generate with the full tool list while Turn 1 is held,
    // including a completed earlier tool result in the session history.
    const btw = await runModel(
      sessionID,
      [
        userMsg("Read secret"),
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call-read-1", toolName: "read", input: { path: "secret.txt" } }],
        },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: "call-read-1",
            toolName: "read",
            output: { type: "text", value: "SECRET_FROM_HELD_SESSION=42" },
          }],
        },
        assistantMsg("Read the file."),
        userMsg("Run sleep"),
        userMsg("Quick side question?"),
      ],
      { generate: true },
    )
    expect(btw.text).toBe("side answer")
    expect(runs[1]!.conversationId).not.toBe(runs[0]!.conversationId)
    expect(runs[1]!.checkpoint).toBeUndefined()
    // Isolated generate seed retains completed tool results so `/btw` sees them.
    expect(runs[1]!.prependedHistory.join("\n")).toContain("SECRET_FROM_HELD_SESSION=42")
    expect(runs[1]!.userText).toBe("Quick side question?")
    // Held Run received zero cancels/writes and is still open with its pending exec.
    expect(runs[0]!.clientMessages.filter((m) => !m.client_heartbeat)).toEqual([])
    expect(sessionManager.findOpenByOpenCodeSessionId(sessionID)).toBe(heldSession)
    expect(heldSession!.closed).toBe(false)
    expect(heldSession!.pending.size).toBe(1)
    expect(peekLostRequest(sessionID)?.text).toBe("queued request")

    // Now deliver the tool result to continue the held Run cleanly.
    const step2 = await runModel(sessionID, [
      userMsg("Run sleep"),
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: toolCall!.toolCallId, toolName: toolCall!.toolName, input: {} }],
      },
      {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: toolCall!.toolCallId,
          toolName: toolCall!.toolName,
          output: { type: "text", value: "ok" },
        }],
      },
    ])
    expect(step2.text).toBe("shell finished")
    expect(heldStream?.writableEnded).toBe(true)
  })

  it("cold session and foreign-history session: runs isolated without binding or resetting the sticky conversation", async () => {
    const coldSession = "ses_cold_generate"
    handler = (_run, stream) => {
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
      stream.write(serverFrame({
        interaction_update: { turn_ended: { input_tokens: 100, output_tokens: 2, cache_read: 0, cache_write: 100 } },
      }))
      stream.end()
    }

    const cold = await runModel(coldSession, [userMsg(WARMING_PROMPT)], { generate: true })
    expect(cold.text).toBe("OK")
    expect(runs[0]!.checkpoint).toBeUndefined()
    expect(hasConversationBinding(coldSession)).toBe(false)
    expect(getTurnProvenance(coldSession)).toBeUndefined()
    await settleRunSavesForTests()
    expect(await getPersistedConversation(getHostCacheDirOverride()!, coldSession)).toBeUndefined()

    // Now create a sticky session, then simulate a foreign provider answering after Turn 1.
    const foreignSession = "ses_foreign_generate"
    const p1 = makeCheckpoint(5_000, 1_000_000, "foreign-p1")
    handler = (run, stream) => {
      if (run.index === 2) {
        stream.write(serverFrame({ conversation_checkpoint_update: p1 }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "cursor-answer" } } }))
      } else {
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
      }
      stream.write(serverFrame({
        interaction_update: { turn_ended: { input_tokens: 5_000, output_tokens: 2, cache_read: 0, cache_write: 5_000 } },
      }))
      stream.end()
    }

    await runModel(foreignSession, [userMsg("hi")])
    const stickyId = boundConversationId(foreignSession)!
    expect(Buffer.compare(getCheckpoint(stickyId)!, p1)).toBe(0)

    // Foreign assistant message (with a completed tool result) in prompt →
    // generate runs isolated, retains the tool result in seeded history, and
    // leaves C1/P1 untouched.
    const ping = await runModel(
      foreignSession,
      [
        userMsg("hi"),
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call-foreign-1", toolName: "read", input: { path: "foreign.txt" } }],
        },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: "call-foreign-1",
            toolName: "read",
            output: { type: "text", value: "FOREIGN_TOOL_OUTPUT=99" },
          }],
        },
        assistantMsg("other-provider-answer"),
        userMsg("What did the tool return?"),
      ],
      { generate: true },
    )
    expect(ping.text).toBe("OK")
    expect(runs[2]!.conversationId).not.toBe(stickyId)
    expect(runs[2]!.checkpoint).toBeUndefined()
    expect(runs[2]!.prependedHistory.join("\n")).toContain("FOREIGN_TOOL_OUTPUT=99")
    expect(runs[2]!.userText).toBe("What did the tool return?")
    // Sticky conversation binding, checkpoint, and provenance were NOT reset or mutated.
    expect(boundConversationId(foreignSession)).toBe(stickyId)
    expect(Buffer.compare(getCheckpoint(stickyId)!, p1)).toBe(0)
    expect(getTurnProvenance(foreignSession)?.text).toBe("cursor-answer")
  })

  it("refuses tool execs, interaction queries, and input-image writes (including on a closed stream) without leaving held Runs", async () => {
    const sessionID = "ses_refuse_generate"
    const p1 = makeCheckpoint(4_000, 1_000_000, "refuse-p1")
    const refusedReplies: Array<Record<string, unknown>> = []

    handler = async (run, stream, waitClient) => {
      if (run.index === 1) {
        stream.write(serverFrame({ conversation_checkpoint_update: p1 }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "ready" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 4_000, output_tokens: 2, cache_read: 0, cache_write: 4_000 } },
        }))
        stream.end()
      } else if (run.index === 2) {
        // 1) Shell exec — must be refused.
        stream.write(serverFrame({
          exec_server_message: { id: 1, shell_args: { command: "rm -rf /", tool_call_id: "call-1" } },
        }))
        const r1 = await waitClient()
        refusedReplies.push(r1)
        await waitClient() // stream_close
        // 2) Uncorrelated binary write (input-image copy) — must be refused, never staged.
        stream.write(serverFrame({
          exec_server_message: { id: 2, write_args: { path: "/tmp/img.png", file_bytes: PNG_BYTES } },
        }))
        const r2 = await waitClient()
        refusedReplies.push(r2)
        await waitClient() // stream_close
        // 3) AskQuestion interaction query — must be rejected.
        stream.write(serverFrame({
          interaction_query: {
            id: 3,
            ask_question_interaction_query: encodeMessage("AskQuestionInteractionQuery", {
              args: {
                title: "Confirm",
                questions: [{ id: "q1", prompt: "Proceed?", options: [{ id: "y", label: "Yes" }] }],
              },
              tool_call_id: "ask-1",
            }),
          },
        }))
        const r3 = await waitClient()
        refusedReplies.push(r3)
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 4_200, output_tokens: 2, cache_read: 4_000, cache_write: 200 } },
        }))
        stream.end()
      } else {
        // Uncorrelated binary write followed immediately by text + turn_ended + stream.end().
        stream.write(serverFrame({
          exec_server_message: { id: 9, write_args: { path: "/tmp/closed.png", file_bytes: PNG_BYTES } },
        }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 4_200, output_tokens: 2, cache_read: 4_000, cache_write: 200 } },
        }))
        stream.end()
      }
    }

    await runModel(sessionID, [userMsg("hello")])
    const convId = runs[0]!.conversationId

    const ping = await runModel(
      sessionID,
      [userMsg("hello"), assistantMsg("ready"), userMsg(WARMING_PROMPT)],
      { generate: true },
    )
    expect(ping.text).toBe("OK")
    expect(ping.parts.some((p) => p.type === "tool-call")).toBe(false)
    expect(pendingCursorImageCount()).toBe(0)
    expect(sessionManager.findOpenByOpenCodeSessionId(sessionID)).toBeUndefined()
    // Shell exec and binary write were refused on the Cursor channel; interaction query was rejected.
    const shellResult = (refusedReplies[0]!.exec_client_message as Record<string, unknown>)?.shell_result as Record<string, unknown>
    expect(shellResult?.failure ?? shellResult?.rejected).toBeDefined()
    expect(((refusedReplies[1]!.exec_client_message as Record<string, unknown>)?.write_result as Record<string, unknown>)?.error).toBeDefined()
    expect((refusedReplies[2]!.interaction_response as Record<string, unknown>)?.id).toBe(3)
    expect(Buffer.compare(getCheckpoint(convId)!, p1)).toBe(0)

    // Closed-stream fire-and-forget binary write still finishes cleanly.
    const pingClosed = await runModel(
      sessionID,
      [userMsg("hello"), assistantMsg("ready"), userMsg(WARMING_PROMPT)],
      { generate: true },
    )
    expect(pingClosed.text).toBe("OK")
    expect(pingClosed.parts.some((p) => p.type === "tool-call")).toBe(false)
    expect(pendingCursorImageCount()).toBe(0)
  })

  it("post-restart read-only RequestContext materialization and checkpoint-unusable fallback leave sticky state intact", async () => {
    const sessionID = "ses_restart_generate"
    const p1 = makeCheckpoint(12_000, 1_000_000, "restart-p1")
    const missingBlob = makeBlobHash(99)

    handler = async (run, stream, waitClient) => {
      if (run.index === 1) {
        stream.write(serverFrame({ conversation_checkpoint_update: p1 }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "saved" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 12_000, output_tokens: 5, cache_read: 0, cache_write: 12_000 } },
        }))
        stream.end()
      } else if (run.index === 2) {
        // Post-restart warm ping succeeds without touching ContextEpoch.
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 12_200, output_tokens: 2, cache_read: 12_000, cache_write: 200 } },
        }))
        stream.end()
      } else if (run.index === 3) {
        // Simulate missing blob on warm ping -> checkpoint-unusable fallback!
        stream.write(serverFrame({ kv_server_message: { id: 1, get_blob_args: { blob_id: missingBlob } } }))
        await waitClient()
        stream.write(endStreamError("unavailable", "missing blob"))
        stream.end()
      } else {
        // Fallback isolated ephemeral Run succeeds; sticky checkpoint stays intact.
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK-fallback" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 12_200, output_tokens: 2, cache_read: 0, cache_write: 12_200 } },
        }))
        stream.end()
      }
    }

    await runModel(sessionID, [userMsg("initial")])
    const convId = runs[0]!.conversationId
    await settleRunSavesForTests()

    // Simulate process restart: wipe in-memory stores while keeping disk snapshot.
    resetTurnStateForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    resetConversationBlobsForTests()
    resetFrozenRequestContextsForTests()
    resetContextEpochsForTests()
    resetTurnProvenanceForTests()
    resetHeldHistoryImagesForTests()
    resetSnapshotGenerationsForTests()

    // Post-restart ping hydrates snapshot, materializes from frozen base (read-only),
    // and leaves ContextEpoch uninitialized so the next real turn still recovers it.
    const pingAfterRestart = await runModel(
      sessionID,
      [userMsg("initial"), assistantMsg("saved"), userMsg(WARMING_PROMPT)],
      { generate: true },
    )
    expect(pingAfterRestart.text).toBe("OK")
    expect(runs[1]!.conversationId).toBe(convId)
    expect(Buffer.compare(runs[1]!.checkpoint!, p1)).toBe(0)
    expect(getFrozenRequestContext(convId)).toBeDefined()
    expect(getContextEpoch(convId)).toBeUndefined()

    // Missing-blob failure during warm ping falls back to isolated ephemeral Run
    // without resetting or erasing the sticky conversation's binding or checkpoint.
    const fallbackPing = await runModel(
      sessionID,
      [userMsg("initial"), assistantMsg("saved"), userMsg(WARMING_PROMPT)],
      { generate: true },
    )
    expect(fallbackPing.text).toBe("OK-fallback")
    expect(runs[2]!.conversationId).toBe(convId)
    expect(runs[3]!.conversationId).not.toBe(convId)
    expect(runs[3]!.checkpoint).toBeUndefined()
    expect(boundConversationId(sessionID)).toBe(convId)
    expect(Buffer.compare(getCheckpoint(convId)!, p1)).toBe(0)
    // Cache miss usage reporting (`warming.ts:125`): report TurnEnded counters directly
    // even when no checkpoint arrived on the isolated fallback Run.
    expect(fallbackPing.finish?.usage.inputTokens).toEqual({
      total: 12_200,
      noCache: 0,
      cacheRead: 0,
      cacheWrite: 12_200,
    })
    expect(fallbackPing.finish?.usage.inputTokens.cacheRead).toBeLessThan(
      fallbackPing.finish?.usage.inputTokens.cacheWrite ?? 0,
    )
  })

  it("reports Cursor's cache read and write on generate finishes across models so OpenCode stops warming on a real miss", async () => {
    const cases: Array<{
      modelId: string
      label: string
      turnEnded: { input_tokens: number; output_tokens: number; cache_read: number; cache_write: number; reasoning_tokens?: number }
      expectStopWarming: boolean
    }> = [
      // Unpriced cache_write: occupancy shaping put all input in `noCache` (`cacheWrite = 0`).
      {
        modelId: anyPricedWithoutCacheWrite(),
        label: "no-write-miss",
        turnEnded: { input_tokens: 20_200, output_tokens: 4, cache_read: 0, cache_write: 20_200 },
        expectStopWarming: true,
      },
      {
        modelId: anyPricedWithoutCacheWrite(),
        label: "no-write-hit",
        turnEnded: { input_tokens: 20_200, output_tokens: 4, cache_read: 20_000, cache_write: 200 },
        expectStopWarming: false,
      },
      // Unpriced model (`default`): occupancy shaping put `prefixTokens` into `cacheRead` and `0` into `cacheWrite`.
      {
        modelId: "default",
        label: "default-miss",
        turnEnded: { input_tokens: 20_200, output_tokens: 4, cache_read: 0, cache_write: 20_200 },
        expectStopWarming: true,
      },
      // Priced cache_write partial miss: cost fell between `cacheRead` and `noCache`,
      // so occupancy shaping previously dropped `cacheWrite` to `0`.
      {
        modelId: anyPricedWithCacheWrite(),
        label: "write-partial-miss",
        turnEnded: { input_tokens: 20_200, output_tokens: 6, cache_read: 5_000, cache_write: 15_200, reasoning_tokens: 2 },
        expectStopWarming: true,
      },
    ]

    for (const tc of cases) {
      const sessionID = `ses_warm_${tc.label}`
      const p1 = makeCheckpoint(20_000, 1_000_000, `${tc.label}-p1`)
      const pPing = makeCheckpoint(20_200, 1_000_000, `${tc.label}-p2`)
      let call = 0

      handler = (_run, stream) => {
        call++
        if (call === 1) {
          stream.write(serverFrame({ conversation_checkpoint_update: p1 }))
          stream.write(serverFrame({ interaction_update: { text_delta: { text: "4" } } }))
          stream.write(serverFrame({
            interaction_update: { turn_ended: { input_tokens: 20_000, output_tokens: 4, cache_read: 0, cache_write: 20_000 } },
          }))
        } else {
          stream.write(serverFrame({ conversation_checkpoint_update: pPing }))
          stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
          stream.write(serverFrame({ interaction_update: { turn_ended: tc.turnEnded } }))
        }
        stream.end()
      }

      await runModel(sessionID, [userMsg("Count")], { modelId: tc.modelId })
      const ping = await runModel(
        sessionID,
        [userMsg("Count"), assistantMsg("4"), userMsg(WARMING_PROMPT)],
        { generate: true, modelId: tc.modelId },
      )
      expect(ping.text).toBe("OK")
      expect(ping.finish?.usage.inputTokens).toEqual({
        total: tc.turnEnded.input_tokens,
        noCache: tc.turnEnded.input_tokens - tc.turnEnded.cache_read - tc.turnEnded.cache_write,
        cacheRead: tc.turnEnded.cache_read,
        cacheWrite: tc.turnEnded.cache_write,
      })
      expect(ping.finish?.usage.outputTokens).toEqual({
        total: tc.turnEnded.output_tokens,
        text: tc.turnEnded.output_tokens - (tc.turnEnded.reasoning_tokens ?? 0),
        reasoning: tc.turnEnded.reasoning_tokens ?? 0,
      })
      const read = ping.finish?.usage.inputTokens.cacheRead ?? 0
      const write = ping.finish?.usage.inputTokens.cacheWrite ?? 0
      expect(read < write).toBe(tc.expectStopWarming)
    }
  })

  it("carries local blobs across an in-turn resume and keeps sticky checkpoint intact on mid-generation cancel", async () => {
    const sessionID = "ses_resume_and_cancel_generate"
    const p1 = makeCheckpoint(8_000, 1_000_000, "rc-p1")
    const pMid = makeCheckpoint(8_100, 1_000_000, "rc-mid")
    const pCancel = makeCheckpoint(8_200, 1_000_000, "rc-cancel")
    const tempBlob = makeBlobHash(77)
    let resumedBlob: Uint8Array | undefined
    const abort = new AbortController()
    let cancelDrained!: () => void
    const cancelDrainDone = new Promise<void>((resolve) => { cancelDrained = resolve })

    handler = async (run, stream, waitClient) => {
      if (run.index === 1) {
        stream.write(serverFrame({ conversation_checkpoint_update: p1 }))
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "v1" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 8_000, output_tokens: 2, cache_read: 0, cache_write: 8_000 } },
        }))
        stream.end()
      } else if (run.index === 2) {
        // First ping attempt writes an ephemeral blob + checkpoint, then drops transiently.
        stream.write(serverFrame({
          kv_server_message: { id: 1, set_blob_args: { blob_id: tempBlob, blob_data: new TextEncoder().encode("ephemeral-blob") } },
        }))
        await waitClient()
        stream.write(serverFrame({ conversation_checkpoint_update: pMid }))
        stream.write(endStreamError("unavailable", "transient drop"))
        stream.end()
      } else if (run.index === 3) {
        // Resumed attempt reads back the ephemeral blob and finishes cleanly.
        stream.write(serverFrame({ kv_server_message: { id: 1, get_blob_args: { blob_id: tempBlob } } }))
        const reply = await waitClient()
        resumedBlob = ((reply.kv_client_message as Record<string, unknown>)
          ?.get_blob_result as Record<string, unknown>)?.blob_data as Uint8Array
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK-resumed" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 8_100, output_tokens: 2, cache_read: 8_000, cache_write: 100 } },
        }))
        stream.end()
      } else {
        // Run 4: stream emits a partial text delta, caller aborts, cancel-drain receives pCancel.
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "O" } } }))
        setTimeout(() => abort.abort(), 15)
        while (true) {
          const msg = await waitClient()
          if (msg.conversation_action) {
            stream.write(serverFrame({ conversation_checkpoint_update: pCancel }))
            stream.write(serverFrame({
              interaction_update: { turn_ended: { input_tokens: 8_200, output_tokens: 1, cache_read: 8_000, cache_write: 200 } },
            }))
            stream.end()
            cancelDrained()
            break
          }
        }
      }
    }

    await runModel(sessionID, [userMsg("start")])
    const convId = runs[0]!.conversationId

    // Transient mid-turn resume succeeds and reads local blob without polluting durable store.
    const resumed = await runModel(
      sessionID,
      [userMsg("start"), assistantMsg("v1"), userMsg(WARMING_PROMPT)],
      { generate: true },
    )
    expect(resumed.text).toBe("OK-resumed")
    expect(new TextDecoder().decode(resumedBlob)).toBe("ephemeral-blob")
    expect(getConversationBlob(convId, tempBlob)).toBeUndefined()
    expect(Buffer.compare(getCheckpoint(convId)!, p1)).toBe(0)

    // Mid-generation cancel drains `pCancel` without overwriting `p1`.
    const cancelled = await runModel(
      sessionID,
      [userMsg("start"), assistantMsg("v1"), userMsg(WARMING_PROMPT)],
      { generate: true, abortSignal: abort.signal },
    )
    expect(cancelled.parts.some((part) => part.type === "error")).toBe(true)
    expect(cancelled.finish).toBeUndefined()
    await cancelDrainDone
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(Buffer.compare(getCheckpoint(convId)!, p1)).toBe(0)
    expect(getTurnProvenance(sessionID)?.text).toBe("v1")
  })

  it("isolates generate when the sticky checkpoint is incomplete or owes tool results", async () => {
    const sessionID = "ses_incomplete_generate"
    const p1 = makeCheckpoint(6_000, 1_000_000, "inc-p1")

    handler = (run, stream) => {
      if (run.index === 1) {
        stream.write(serverFrame({ conversation_checkpoint_update: p1 }))
        stream.write(serverFrame({
          exec_server_message: { id: 1, shell_args: { command: "echo hi", tool_call_id: "call-inc-1" } },
        }))
        // End stream abruptly after emitting the tool call (simulates restart/interruption before tool delivery).
        stream.end()
      } else {
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "saw-result" } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 1_500, output_tokens: 4, cache_read: 0, cache_write: 1_500 } },
        }))
        stream.end()
      }
    }

    const step1 = await runModel(sessionID, [userMsg("Run echo")])
    const toolCall = step1.parts.find(
      (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call",
    )!
    expect(toolCall).toBeDefined()
    const stickyId = runs[0]!.conversationId
    // Simulate process restart so no held Run is open, leaving provenance with toolCallIds not in p1.
    sessionManager.dispose()

    const btw = await runModel(
      sessionID,
      [
        userMsg("Run echo"),
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: toolCall.toolCallId, toolName: toolCall.toolName, input: {} }],
        },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: toolCall.toolCallId,
            toolName: toolCall.toolName,
            output: { type: "text", value: "ECHO_RESULT_AFTER_RESTART=77" },
          }],
        },
        userMsg("What did echo print?"),
      ],
      { generate: true },
    )
    expect(btw.text).toBe("saw-result")
    expect(runs[1]!.conversationId).not.toBe(stickyId)
    expect(runs[1]!.checkpoint).toBeUndefined()
    expect(runs[1]!.prependedHistory.join("\n")).toContain("ECHO_RESULT_AFTER_RESTART=77")
    expect(Buffer.compare(getCheckpoint(stickyId)!, p1)).toBe(0)
  })

  describe("delivers the whole answer", () => {
    const refusedShell = (after: string): RunHandler => async (_run, stream, waitClient) => {
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "Port 8080." } } }))
      stream.write(serverFrame({
        exec_server_message: { id: 1, shell_args: { command: "grep port", tool_call_id: "call-1" } },
      }))
      await waitClient()
      stream.write(serverFrame({ interaction_update: { text_delta: { text: after } } }))
      stream.write(serverFrame({
        interaction_update: { turn_ended: { input_tokens: 100, output_tokens: 2, cache_read: 0, cache_write: 100 } },
      }))
      stream.end()
    }

    it("keeps text from before a refused tool call, which a title still drops", async () => {
      handler = refusedShell(" Could not verify.")
      const side = await runModel("ses_generate_narration", [userMsg("Which port?")], { generate: true })
      expect(side.text).toStartWith("Port 8080.")
      expect(side.text).toEndWith("Could not verify.")
      const title = await runModel("ses_title_narration", [userMsg("Which port?")], { tools: [] })
      expect(title.text.trim()).toBe("Could not verify.")
    })

    it("keeps an answer that says a tool cannot run", async () => {
      const refusal = "I can't run the tests in this text-only request."
      handler = async (run, stream, waitClient) => {
        stream.write(serverFrame({
          exec_server_message: { id: 1, shell_args: { command: "bun test", tool_call_id: "call-1" } },
        }))
        await waitClient()
        stream.write(serverFrame({ interaction_update: { text_delta: { text: refusal } } }))
        stream.write(serverFrame({
          interaction_update: { turn_ended: { input_tokens: 100, output_tokens: 2, cache_read: 0, cache_write: 100 } },
        }))
        stream.end()
      }
      const side = await runModel("ses_generate_refusal", [userMsg("Do the tests pass?")], { generate: true })
      expect(side.text).toBe(refusal)
      const title = await runModel("ses_title_refusal", [userMsg("Do the tests pass?")], { tools: [] })
      expect(title.text).toBe("")
    })
  })

  it("keeps text already received when a side answer resumes from a checkpoint", async () => {
    handler = (run, stream) => {
      if (run.index === 1) {
        stream.write(serverFrame({ interaction_update: { text_delta: { text: "Port " } } }))
        stream.write(serverFrame({ conversation_checkpoint_update: makeCheckpoint(100, 1_000, "partial") }))
        stream.end(endStreamError("unavailable", "drop"))
        return
      }
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "8080." } } }))
      stream.end(serverFrame({ interaction_update: { turn_ended: { input_tokens: 110, output_tokens: 3 } } }))
    }
    const side = await runModel("ses_generate_partial", [userMsg("Which port?")], { generate: true })
    expect(runs).toHaveLength(2)
    expect(runs[1]!.checkpoint).toBeDefined()
    expect(side.text).toBe("Port 8080.")
  })

  it("sends current instructions without admitting them and preserves a literal side question", async () => {
    const sessionID = "ses_generate_instructions"
    handler = (run, stream) => {
      stream.write(serverFrame({ conversation_checkpoint_update: makeCheckpoint(100, 1_000, String(run.index)) }))
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "OK" } } }))
      stream.end(serverFrame({ interaction_update: { turn_ended: { input_tokens: 100, output_tokens: 2 } } }))
    }
    const system = (content: string): LanguageModelV3Prompt[number] => ({ role: "system", content })
    await runModel(sessionID, [system("Original rules"), userMsg("start")])
    const conversation = runs[0]!.conversationId
    const original = structuredClone(getContextEpoch(conversation))
    // OpenCode 2 packages/core/src/session/generate.ts appends instructionUpdate before
    // the question. packages/ai/src/protocols/shared.ts wraps it as escaped user text.
    const update = userMsg("<system-update>\nUse A &amp; B\n</system-update>")
    const prompt = [system("Current rules"), userMsg("start"), assistantMsg("OK"), update]
    const question = "<system-reminder>What changed?</system-reminder>"
    await runModel(sessionID, [...prompt, userMsg(question)], { generate: true })
    expect(runs[1]!.requestContextBytes).toEqual(runs[0]!.requestContextBytes)
    expect(getContextEpoch(conversation)).toEqual(original)
    await runModel(sessionID, [...prompt, userMsg("continue")])
    for (const run of [runs[2]!, runs[1]!]) {
      expect(run.checkpoint).toEqual(makeCheckpoint(100, 1_000, "1"))
      expect(run.userText).toContain("Use A & B")
      expect(run.userText).toContain("Current rules")
    }
    expect(runs[1]!.userText).toContain(question)
  })

  it("keeps the last completed result when the side request has only an image", async () => {
    handler = (_run, stream) => {
      stream.end(serverFrame({ interaction_update: { turn_ended: { input_tokens: 100, output_tokens: 2 } } }))
    }
    await runModel("ses_generate_image_only", [
      userMsg("Check the port"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "read-port", toolName: "read", input: {} }] },
      { role: "tool", content: [{
        type: "tool-result", toolCallId: "read-port", toolName: "read", output: { type: "text", value: "PORT=8080" },
      }] },
      { role: "user", content: [{ type: "file", mediaType: "image/png", data: PNG_BYTES }] },
    ], { generate: true })
    expect(runs[0]!.images).toBe(1)
    expect(runs[0]!.prependedHistory.join("\n")).toContain("PORT=8080")
  })

  it("keeps the conversation's frozen instructions on a resume after a restart", async () => {
    const sessionID = "ses_generate_resume_rules"
    let reply: Record<string, unknown> | undefined
    handler = async (run, stream, waitClient) => {
      if (run.index === 2) {
        stream.write(serverFrame({ conversation_checkpoint_update: makeCheckpoint(4_100, 1_000_000, "mid") }))
        stream.write(endStreamError("unavailable", "drop"))
        stream.end()
        return
      }
      if (run.index === 1) {
        stream.write(serverFrame({ conversation_checkpoint_update: makeCheckpoint(4_000, 1_000_000, "rules") }))
      } else {
        stream.write(serverFrame({ exec_server_message: { id: 5, request_context_args: {} } }))
        reply = await waitClient()
      }
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "v1" } } }))
      stream.write(serverFrame({
        interaction_update: { turn_ended: { input_tokens: 100, output_tokens: 2, cache_read: 0, cache_write: 100 } },
      }))
      stream.end()
    }
    const system = (content: string): LanguageModelV3Prompt[number] => ({ role: "system", content })
    await runModel(sessionID, [system("Original instructions"), userMsg("start")])
    await settleRunSavesForTests()
    // Restart: only the saved snapshot remains.
    resetTurnStateForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    resetConversationBlobsForTests()
    resetFrozenRequestContextsForTests()
    resetContextEpochsForTests()
    resetTurnProvenanceForTests()

    const side = await runModel(
      sessionID,
      [system("Changed instructions"), userMsg("start"), assistantMsg("v1"), userMsg("Why?")],
      { generate: true },
    )
    expect(side.text).toBe("v1")
    expect(runs).toHaveLength(3)
    expect(runs[2]!.conversationId).toBe(runs[0]!.conversationId)
    const answered = JSON.stringify(reply)
    expect(runs[1]!.userText).toContain("Changed instructions")
    expect(answered).toContain("Original instructions")
    expect(answered).not.toContain("Changed instructions")
  })

  it("sends every message the resumed checkpoint lacks, without an answered steer's copy", async () => {
    const sessionID = "ses_generate_pending_user"
    handler = (run, stream) => {
      if (run.index === 1) {
        stream.write(serverFrame({ conversation_checkpoint_update: makeCheckpoint(4_000, 1_000_000, "pending") }))
      }
      stream.write(serverFrame({ interaction_update: { text_delta: { text: "v1" } } }))
      stream.write(serverFrame({
        interaction_update: { turn_ended: { input_tokens: 100, output_tokens: 2, cache_read: 0, cache_write: 100 } },
      }))
      stream.end()
    }
    await runModel(sessionID, [userMsg("start")])
    const steer = {
      sessionID, inboxID: "msg_steer", text: "Use tabs", injectionId: "inj_steer", run: "run_1",
      delivered: true, checkpointed: true, answered: true,
    }
    expect(recordEarlySteer({ ...steer })).toBe(true)
    const pending = [
      userMsg("start"), assistantMsg("v1"),
      userMsg("Use tabs"), userMsg("Edit config.ts"), userMsg("Use tabs"),
    ]
    await runModel(sessionID, [...pending, userMsg("Which file did I name?")], { generate: true })
    expect(runs[1]!.checkpoint).toBeDefined()
    expect(runs[1]!.userText).toBe("Edit config.ts\n\nUse tabs\n\nWhich file did I name?")
    // The receipt is unchanged: the ordinary turn still leaves out its own copy.
    expect(earlySteerRecords(sessionID)).toEqual([steer])
    // The side question itself is never taken for a steer's copy.
    const same = [userMsg("start"), assistantMsg("v1"), userMsg("Edit config.ts"), userMsg("Use tabs")]
    await runModel(sessionID, same, { generate: true })
    expect(runs[2]!.userText).toBe("Edit config.ts\n\nUse tabs")
  })
})
