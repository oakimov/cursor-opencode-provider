import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import protobuf from "protobufjs"
import {
  checkpointSummaryText,
  compactionCode,
  compactionReason,
  CursorSummarizeError,
  CursorUnusableSummaryError,
  isDegenerateSummary,
  MIN_SUMMARY_CHARS,
  pumpSummarizeRun,
  setMinSummaryCharsForTests,
} from "../src/compaction-run.js"
import { CursorLocalCancellationError, CursorProviderError, CursorServerError } from "../src/errors.js"
import { buildRunRequest, MAX_PREPENDED_HISTORY_PARTS, seedHistoryParts } from "../src/protocol/request.js"
import { getConversationBlob, resetConversationBlobsForTests, setConversationBlob } from "../src/protocol/blob-store.js"
import type { BidiStream } from "../src/transport/connect.js"

// Wire bytes are written by hand from Cursor CLI's agent.proto field numbers,
// not with the provider's encoder: AgentServerMessage{interaction_update=1,
// exec_server_message=2, conversation_checkpoint_update=3, kv_server_message=4};
// InteractionUpdate{summary=9{summary=1}, summary_started=10,
// summary_completed=11{hook_message=1, failed=2, fallback=3}, turn_ended=14}; KvServerMessage{id=1,
// get_blob_args=2{blob_id=1}, set_blob_args=3{blob_id=1, blob_data=2}};
// ExecServerMessage{id=1, request_context_args=10};
// ConversationStateStructure{summary=6 (blob id)}; ConversationSummary{summary=1}.

type Field = { no: number; value: Uint8Array | string | number }
function message(fields: Field[]): Uint8Array {
  const writer = protobuf.Writer.create()
  for (const field of fields) {
    if (typeof field.value === "number") writer.uint32((field.no << 3) | 0).uint32(field.value)
    else if (typeof field.value === "string") writer.uint32((field.no << 3) | 2).string(field.value)
    else writer.uint32((field.no << 3) | 2).bytes(field.value)
  }
  return writer.finish()
}
const empty = new Uint8Array(0)
const update = (no: number, value: Uint8Array = empty) => message([{ no: 1, value: message([{ no, value }]) }])
const frame = (payload: Uint8Array) => ({ flags: 0, payload })

/** Reads top-level fields of a protobuf message: field number → list of raw values. */
function read(bytes: Uint8Array): Map<number, Array<Uint8Array | number>> {
  const reader = protobuf.Reader.create(bytes)
  const out = new Map<number, Array<Uint8Array | number>>()
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const no = tag >>> 3
    const value = (tag & 7) === 2 ? reader.bytes() : reader.uint32()
    out.set(no, [...(out.get(no) ?? []), value])
  }
  return out
}
const sub = (bytes: Uint8Array, ...path: number[]) =>
  path.reduce<Uint8Array | undefined>((at, no) => at && (read(at).get(no)?.[0] as Uint8Array | undefined), bytes)

function fakeStream(frames: Array<{ flags: number; payload: Uint8Array }>) {
  const writes: Uint8Array[] = []
  let destroyed = false
  const stream = {
    write(message: Uint8Array) { writes.push(message); return true },
    end() {},
    destroy() { destroyed = true },
    isClosed: () => destroyed,
    onTerminal: () => () => {},
    frames: () => ({ async *[Symbol.asyncIterator]() { for (const f of frames) yield f } }),
  } as unknown as BidiStream
  return { stream, writes, destroyed: () => destroyed }
}

const deps = {
  endStreamError: (payload: string) => new CursorProviderError(`end-stream ${payload}`, {
    origin: "server", transient: false, replaySafe: false,
  }),
}

// Most fixtures use short placeholder summaries; "unusable summaries" restores the floor.
beforeEach(() => setMinSummaryCharsForTests(1))
afterEach(() => {
  setMinSummaryCharsForTests()
  resetConversationBlobsForTests()
})

describe("unusable summaries", () => {
  beforeEach(() => setMinSummaryCharsForTests())
  const REAL = "## Objective\n- Build the parser and its tests.\n\n## Progress\n- parser.ts handles numbers, strings and lists; " +
    "`make test` passes.\n\n## Next\n- Report error positions."
  const run = (frames: Array<{ flags: number; payload: Uint8Array }>) => pumpSummarizeRun(fakeStream(frames).stream, {
    conversationId: "c", blobs: { conversationId: "c" }, requestContext: {}, heartbeatMs: 60_000,
  }, deps)
  const text = (value: string) => frame(update(9, message([{ no: 1, value }])))

  it("treats marker tokens and text too short to carry a conversation as degenerate", () => {
    for (const each of ["", "  \n", "[toxicity=0]<bos>", "<|endoftext|>", "<s></s><eos>", "OK.", "x".repeat(MIN_SUMMARY_CHARS - 1)]) {
      expect(isDegenerateSummary(each)).toBe(true)
    }
    expect(isDegenerateSummary(`[toxicity=0]<bos>${"x".repeat(MIN_SUMMARY_CHARS - 1)}<eos>`)).toBe(true)
    expect(REAL.length).toBeGreaterThanOrEqual(MIN_SUMMARY_CHARS)
    expect(isDegenerateSummary(REAL)).toBe(false)
    expect(isDegenerateSummary(`<bos>${REAL}<eos>`)).toBe(false)
  })

  it("rejects the summary text Cursor sent in issue #208 as unusable", async () => {
    const failure = await run([frame(update(10)), frame(update(11)), text("[toxicity=0]<bos>"), frame(update(14))]).catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(CursorUnusableSummaryError)
    expect((failure as Error).message).toContain("[toxicity=0]<bos>")
  })

  it("rejects a summary Cursor reports as failed, whatever its text", async () => {
    // summary_completed=11{failed=2: true}
    await expect(run([text(REAL), frame(update(11, message([{ no: 2, value: 1 }]))), frame(update(14))]))
      .rejects.toBeInstanceOf(CursorUnusableSummaryError)
    // fallback=3 alone is not a failure.
    expect((await run([text(REAL), frame(update(11, message([{ no: 3, value: 1 }]))), frame(update(14))])).summary).toBe(REAL)
  })

  it("rejects a degenerate checkpoint summary even when the update text is usable", async () => {
    const blobId = Uint8Array.from({ length: 32 }, (_, i) => 200 - i)
    setConversationBlob("c", blobId, message([{ no: 1, value: "<bos>" }]))
    const checkpoint = message([{ no: 6, value: blobId }])
    await expect(run([text(REAL), frame(message([{ no: 3, value: checkpoint }])), frame(update(14))]))
      .rejects.toThrow("checkpoint summary is not usable")
  })

  it("an empty summary is unusable too", async () => {
    await expect(run([frame(update(14))])).rejects.toBeInstanceOf(CursorUnusableSummaryError)
  })
})

describe("summarize_action Run", () => {
  it("returns the SummaryUpdate text, stores the checkpoint and answers request_context_args", async () => {
    const blobId = Uint8Array.from({ length: 32 }, (_, i) => i + 1)
    const checkpoint = message([{ no: 6, value: blobId }])
    const { stream, writes, destroyed } = fakeStream([
      frame(message([{ no: 2, value: message([{ no: 1, value: 7 }, { no: 10, value: empty }]) }])),
      frame(update(10)),
      frame(message([{ no: 4, value: message([{ no: 1, value: 3 }, { no: 3, value: message([
        { no: 1, value: blobId }, { no: 2, value: message([{ no: 1, value: "Summary:\n1. Primary Request" }]) },
      ]) }]) }])),
      frame(update(11)),
      frame(update(9, message([{ no: 1, value: "Summary:\n1. Primary Request" }]))),
      frame(message([{ no: 3, value: checkpoint }])),
      frame(update(14)),
    ])
    const seen: Uint8Array[] = []
    const result = await pumpSummarizeRun(stream, {
      conversationId: "conv-live",
      blobs: { conversationId: "conv-live" },
      requestContext: { rules: [] },
      onCheckpoint: (bytes) => seen.push(bytes),
      heartbeatMs: 60_000,
    }, deps)

    expect(result.summary).toBe("Summary:\n1. Primary Request")
    expect(result.source).toBe("update")
    expect(seen).toEqual([checkpoint])
    expect(getConversationBlob("conv-live", blobId)).toBeDefined()
    // exec_client_message(2){id=1: 7, request_context_result=10{success=1}}
    const execReply = writes.map((w) => read(w).get(2)?.[0] as Uint8Array | undefined).find(Boolean)!
    expect(read(execReply).get(1)?.[0]).toBe(7)
    expect(sub(execReply, 10, 1)).toBeDefined()
    // kv_client_message(3){id=1: 3, set_blob_result=3}
    const kvReply = writes.map((w) => read(w).get(3)?.[0] as Uint8Array | undefined).find(Boolean)!
    expect(read(kvReply).get(1)?.[0]).toBe(3)
    expect(read(kvReply).has(3)).toBe(true)
    expect(destroyed()).toBe(true)
  })

  it("reads the summary from the checkpoint's summary blob when no SummaryUpdate arrives", async () => {
    const blobId = Uint8Array.from({ length: 32 }, (_, i) => 100 + i)
    setConversationBlob("conv-live", blobId, message([{ no: 1, value: "From the checkpoint" }]))
    const checkpoint = message([{ no: 6, value: blobId }])
    const { stream } = fakeStream([frame(message([{ no: 3, value: checkpoint }])), frame(update(14))])
    const result = await pumpSummarizeRun(stream, {
      conversationId: "conv-live", blobs: { conversationId: "conv-live" }, requestContext: {}, heartbeatMs: 60_000,
    }, deps)
    expect(result).toMatchObject({ summary: "From the checkpoint", source: "checkpoint" })
    expect(checkpointSummaryText(checkpoint, (id) => getConversationBlob("conv-live", id))).toBe("From the checkpoint")
  })

  it("fails without a summary, before turn_ended, and on a Connect end-stream", async () => {
    const run = (frames: Array<{ flags: number; payload: Uint8Array }>) => pumpSummarizeRun(fakeStream(frames).stream, {
      conversationId: "c", blobs: { conversationId: "c" }, requestContext: {}, heartbeatMs: 60_000,
    }, deps)
    await expect(run([frame(update(14))])).rejects.toBeInstanceOf(CursorSummarizeError)
    await expect(run([frame(update(9, message([{ no: 1, value: "partial" }])))])).rejects.toBeInstanceOf(CursorSummarizeError)
    const endStream = { flags: 0x02, payload: new TextEncoder().encode(JSON.stringify({ error: { code: "resource_exhausted" } })) }
    await expect(run([endStream])).rejects.toThrow("end-stream")
  })

  it("cancels the Run instead of answering a tool exec", async () => {
    // exec_server_message{id=1: 4, read_args=7{path=1}}
    const { stream, writes } = fakeStream([
      frame(message([{ no: 2, value: message([{ no: 1, value: 4 }, { no: 7, value: message([{ no: 1, value: "a.txt" }]) }]) }])),
    ])
    await expect(pumpSummarizeRun(stream, {
      conversationId: "c", blobs: { conversationId: "c" }, requestContext: {}, heartbeatMs: 60_000,
    }, deps)).rejects.toThrow("read_args")
    // conversation_action(4){cancel_action=3}
    expect(writes.some((w) => sub(w, 4, 3) !== undefined)).toBe(true)
    expect(writes.some((w) => read(w).has(2))).toBe(false)
  })

  it("serves blobs the conversation holds", async () => {
    const liveBlob = Uint8Array.from({ length: 32 }, () => 9)
    setConversationBlob("conv-live", liveBlob, Uint8Array.of(1, 2, 3))
    const { stream, writes } = fakeStream([
      frame(message([{ no: 4, value: message([{ no: 1, value: 5 }, { no: 2, value: message([{ no: 1, value: liveBlob }]) }]) }])),
      frame(update(9, message([{ no: 1, value: "live summary" }]))),
      frame(update(14)),
    ])
    const result = await pumpSummarizeRun(stream, {
      conversationId: "conv-live", blobs: { conversationId: "conv-live" }, requestContext: {}, heartbeatMs: 60_000,
    }, deps)
    expect(result.summary).toBe("live summary")
    // kv_client_message(3){get_blob_result=2{blob_data=1}}
    const kvReply = writes.map((w) => read(w).get(3)?.[0] as Uint8Array | undefined).find(Boolean)!
    expect(sub(kvReply, 2, 1)).toEqual(Uint8Array.of(1, 2, 3))
  })

  it("a host stop sends cancel_action and ends as a local cancellation", async () => {
    const abort = new AbortController()
    abort.abort()
    const { stream, writes } = fakeStream([frame(update(10))])
    await expect(pumpSummarizeRun(stream, {
      conversationId: "c", blobs: { conversationId: "c" }, requestContext: {}, heartbeatMs: 60_000, signal: abort.signal,
    }, deps)).rejects.toBeInstanceOf(CursorLocalCancellationError)
    await Bun.sleep(0)
    expect(writes.some((w) => sub(w, 4, 3) !== undefined)).toBe(true)
  })
})

describe("summarize_action Run edges", () => {
  const input = (extra: Record<string, unknown> = {}) => ({
    conversationId: "c", blobs: { conversationId: "c" }, requestContext: { rules: [] }, heartbeatMs: 60_000, ...extra,
  })

  it("reads no summary from a malformed checkpoint", () => {
    expect(checkpointSummaryText(Uint8Array.of(0x0a, 0xff), () => undefined)).toBeUndefined()
    expect(checkpointSummaryText(undefined, () => undefined)).toBeUndefined()
  })

  it("tells a blank stored summary from a checkpoint without one", () => {
    const blobId = Uint8Array.from({ length: 32 }, (_, i) => 50 + i)
    const checkpoint = message([{ no: 6, value: blobId }])
    // An empty ConversationSummary encodes to zero bytes.
    expect(checkpointSummaryText(checkpoint, () => new Uint8Array(0))).toBe("")
    expect(checkpointSummaryText(checkpoint, () => message([{ no: 1, value: " \n" }]))).toBe(" \n")
    expect(checkpointSummaryText(checkpoint, () => undefined)).toBeUndefined()
    expect(checkpointSummaryText(message([{ no: 5, value: message([{ no: 1, value: 3 }]) }]), () => new Uint8Array(0))).toBeUndefined()
  })

  for (const [label, stored] of [["empty", new Uint8Array(0)], ["whitespace", message([{ no: 1, value: " \n" }])]] as const) {
    it(`rejects a checkpoint whose stored summary is ${label}, even with usable update text`, async () => {
      const blobId = Uint8Array.from({ length: 32 }, (_, i) => 150 + i)
      setConversationBlob("c", blobId, stored)
      const checkpoint = message([{ no: 6, value: blobId }])
      const { stream } = fakeStream([
        frame(update(9, message([{ no: 1, value: "Summary:\n1. Primary Request" }]))),
        frame(message([{ no: 3, value: checkpoint }])),
        frame(update(14)),
      ])
      await expect(pumpSummarizeRun(stream, input(), deps)).rejects.toThrow("checkpoint summary is not usable")
    })
  }

  it("sends client heartbeats while the Run is open", async () => {
    const writes: Uint8Array[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const stream = {
      write(message: Uint8Array) { writes.push(message); return true },
      end() {}, destroy() {}, isClosed: () => false, onTerminal: () => () => {},
      frames: () => ({ async *[Symbol.asyncIterator]() {
        await gate
        yield frame(update(9, message([{ no: 1, value: "S" }])))
        yield frame(update(14))
      } }),
    } as unknown as BidiStream
    const run = pumpSummarizeRun(stream, input({ heartbeatMs: 1 }), deps)
    await Bun.sleep(20)
    release()
    expect((await run).summary).toBe("S")
    // client_heartbeat(7)
    expect(writes.some((w) => read(w).has(7))).toBe(true)
  })

  it("answers a request-context probe while draining after a Stop", async () => {
    const abort = new AbortController()
    abort.abort()
    const { stream, writes } = fakeStream([
      frame(message([{ no: 2, value: message([{ no: 1, value: 6 }, { no: 10, value: empty }]) }])),
      frame(update(14)),
    ])
    await expect(pumpSummarizeRun(stream, input({ signal: abort.signal }), deps)).rejects.toBeInstanceOf(CursorLocalCancellationError)
    const execReply = writes.map((w) => read(w).get(2)?.[0] as Uint8Array | undefined).find(Boolean)!
    expect(read(execReply).get(1)?.[0]).toBe(6)
  })

  it("leaves a transport failure during a Stop for the summarize caller to cancel", async () => {
    const abort = new AbortController()
    abort.abort()
    const broken = new Error("summary stream failed")
    const stream = {
      write() { return true }, end() {}, destroy() {}, isClosed: () => false, onTerminal: () => () => {},
      frames: () => ({ async *[Symbol.asyncIterator]() { throw broken } }),
    } as unknown as BidiStream
    await expect(pumpSummarizeRun(stream, input({ signal: abort.signal }), deps)).rejects.toBe(broken)
  })

  it("closes a cancelled Run that Cursor keeps open past the grace", async () => {
    const abort = new AbortController()
    const writes: Uint8Array[] = []
    let destroyed = false
    let sent = 0
    const limit = 2_000
    const stream = {
      write(bytes: Uint8Array) { writes.push(bytes); return true },
      end() {}, destroy() { destroyed = true }, isClosed: () => destroyed, onTerminal: () => () => {},
      // Cursor keeps streaming (summary_started over and over) and does not end
      // the Run; the bound only keeps a regression from hanging the suite.
      frames: () => ({ async *[Symbol.asyncIterator]() {
        while (!destroyed && sent < limit) {
          sent++
          yield frame(update(10))
          await Bun.sleep(1)
        }
      } }),
    } as unknown as BidiStream
    const run = pumpSummarizeRun(stream, input({ signal: abort.signal, cancelGraceMs: 20 }), deps)
    await Bun.sleep(5)
    abort.abort()
    await expect(run).rejects.toBeInstanceOf(CursorLocalCancellationError)
    expect(destroyed).toBe(true)
    // The grace closed the stream, not the end of the fake's frames.
    expect(sent).toBeLessThan(limit / 4)
    // conversation_action(4){cancel_action=3}
    expect(writes.some((w) => sub(w, 4, 3) !== undefined)).toBe(true)
  })

  it("cancels the Run on an interaction query", async () => {
    // interaction_query(7)
    const { stream, writes } = fakeStream([frame(message([{ no: 7, value: message([{ no: 1, value: 1 }]) }]))])
    await expect(pumpSummarizeRun(stream, input(), deps)).rejects.toThrow("interaction query")
    expect(writes.some((w) => sub(w, 4, 3) !== undefined)).toBe(true)
  })

  it("an import turn needs only its checkpoint; its reply is ignored", async () => {
    const checkpoint = message([{ no: 5, value: message([{ no: 1, value: 3 }]) }])
    const ok = fakeStream([frame(update(1, message([{ no: 1, value: "OK" }]))), frame(message([{ no: 3, value: checkpoint }])), frame(update(14))])
    const turn = await pumpSummarizeRun(ok.stream, input({ expect: "turn" }), deps)
    expect(turn.summary).toBe("")
    expect(Array.from(turn.checkpoint!)).toEqual(Array.from(checkpoint))
    const none = fakeStream([frame(update(14))])
    await expect(pumpSummarizeRun(none.stream, input({ expect: "turn" }), deps)).rejects.toThrow("no checkpoint")
  })
})

describe("compaction refusal codes", () => {
  const serverError = (message: string, code: string) => new CursorServerError(message, {
    transient: false, retryable: false, replaySafe: true, code,
  })

  it("names an Anthropic policy block with its fixed label", () => {
    const refusal = serverError(
      "Cursor API error (code=invalid_argument): Request blocked by Anthropic under policy review",
      "invalid_argument",
    )
    expect(compactionCode(refusal)).toBe("anthropic-policy")
    expect(compactionReason(compactionCode(refusal))).toBe(
      " (invalid_argument). Request blocked by Anthropic under its usage policy.")
  })

  it("finds the refusal through a host-shaped wrapper", () => {
    const refusal = serverError(
      "Cursor API error (code=invalid_argument): Request blocked by Anthropic detail",
      "invalid_argument",
    )
    expect(compactionCode(new Error("host wrapper", { cause: refusal }))).toBe("anthropic-policy")
  })

  it("passes other recognized codes through as themselves", () => {
    expect(compactionReason(compactionCode(serverError("denied", "permission_denied")))).toBe(" (permission_denied)")
    expect(compactionReason(compactionCode(serverError("failed", "failed_precondition")))).toBe(" (failed_precondition)")
    expect(compactionReason(compactionCode(serverError("range", "out_of_range")))).toBe(" (out_of_range)")
    const login = new CursorServerError("Cursor authentication failed (gRPC unauthenticated); reauthenticate with Cursor",
      { transient: false, code: "unauthenticated", replaySafe: true })
    expect(compactionReason(compactionCode(login))).toBe(" (unauthenticated)")
  })

  it("needs the refusal title, not just the code", () => {
    const other = serverError("Cursor API error (code=invalid_argument): something else", "invalid_argument")
    expect(compactionCode(other)).toBe("invalid_argument")
  })

  it("drops unrecognized failures and untrusted labels", () => {
    const unknown = new CursorServerError("Cursor API error (code=internal): boom",
      { transient: true, replaySafe: true, code: "internal" })
    expect(compactionCode(unknown)).toBeUndefined()
    expect(compactionReason(compactionCode(unknown))).toBe("")
    expect(compactionCode(new Error("plain"))).toBeUndefined()
    expect(compactionReason("invalid_argument; rm -rf /")).toBe("")
    expect(compactionReason(undefined)).toBe("")
  })
})

describe("summarize and history placement on the wire", () => {
  it("summarize Runs carry an empty summarize_action, the checkpoint and no request context", () => {
    const state = message([{ no: 5, value: message([{ no: 1, value: 10 }]) }])
    const bytes = buildRunRequest({
      text: ".", modelId: "default", conversationId: "conv-1", conversationState: state, action: "summarize",
      requestContext: { rules: [] },
    })
    const runRequest = sub(bytes, 1)!
    const action = sub(runRequest, 2)!
    expect([...read(action).keys()]).toEqual([4])
    expect(sub(action, 4)).toEqual(empty)
    expect(sub(runRequest, 1)).toEqual(state)
    expect(new TextDecoder().decode(sub(runRequest, 5))).toBe("conv-1")
  })

  it("a seed goes in at most 5 prepended user turns, split at message boundaries; the live text is only the request", () => {
    const history = Array.from({ length: 12 }, (_, i) => ({
      role: (i % 2 ? "assistant" : "user") as "user" | "assistant",
      content: `message ${i} ${"x".repeat(100 * (i + 1))}`,
    }))
    const bytes = buildRunRequest({ text: "the request", modelId: "default", conversationId: "c", history })
    const userMessageAction = sub(bytes, 1, 2, 1)!
    const live = sub(userMessageAction, 1)!
    expect(new TextDecoder().decode(sub(live, 1))).toBe("the request")
    const prepended = (read(userMessageAction).get(4) ?? []) as Uint8Array[]
    expect(prepended).toHaveLength(MAX_PREPENDED_HISTORY_PARTS)
    const texts = prepended.map((part) => new TextDecoder().decode(sub(part, 1)))
    const ids = prepended.map((part) => new TextDecoder().decode(sub(part, 2)))
    expect(new Set(ids).size).toBe(ids.length)
    texts.forEach((text, i) => expect(text.startsWith(`[Earlier conversation, part ${i + 1} of 5]\n<conversation_history>\n`)).toBe(true))
    const all = texts.join("\n")
    history.forEach((entry) => expect(all.split(entry.content).length - 1).toBe(1))
  })

  it("fewer messages than parts give one part per message", () => {
    const parts = seedHistoryParts([{ role: "user", content: "a" }, { role: "assistant", content: "b </assistant> c" }])
    expect(parts).toEqual([
      "[Earlier conversation, part 1 of 2]\n<conversation_history>\n<user>\na\n</user>\n</conversation_history>",
      "[Earlier conversation, part 2 of 2]\n<conversation_history>\n<assistant>\nb <\\/assistant> c\n</assistant>\n</conversation_history>",
    ])
  })

  it("a checkpointed Run prepends nothing", () => {
    const bytes = buildRunRequest({
      text: "next", modelId: "default", conversationId: "c", conversationState: Uint8Array.of(0x2a, 0),
      history: [{ role: "user", content: "old" }],
    })
    expect(read(sub(bytes, 1, 2, 1)!).has(4)).toBe(false)
  })
})
