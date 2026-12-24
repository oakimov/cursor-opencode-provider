import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { registerCursorImageSaveTool } from "../src/opencode2/image-save-tool.js"
import type { PluginContext, ToolDefinition } from "../src/opencode2/types.js"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { canSymlinkFiles } from "./platform.js"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { getHostCacheDirOverride, opencodeProjectDir, setHostCacheDirOverride } from "../src/context/paths.js"
import { executeCursorImageSave, IMAGE_PERMISSION_DENIED_PREFIX } from "../src/image-save.js"
import { imageContentHash } from "../src/image-input.js"
import * as imageInput from "../src/image-input.js"
import {
  clearPendingCursorImages,
  discardPendingCursorImage,
  distinctImagePath,
  finishCursorImageSave,
  MAX_RETAINED_IMAGE_BYTES,
  MAX_STAGED_IMAGE_BYTES,
  pendingCursorImageCount,
  stageCursorImage,
  takePendingCursorImage,
} from "../src/image-staging.js"
import {
  attachSessionHeartbeat,
  deliverContinuationResults,
  releaseHostNoteInjectionsForTests,
  pump,
  pumpWithRecovery,
  resetTurnStateForTests,
  settleRunSavesForTests,
} from "../src/language-model.js"
import { resetToolRequestsListedSeenForTests } from "../src/parallel-step.js"
import { CURSOR_IMAGE_SAVE_TOOL } from "../src/protocol/generate-image.js"
import { decodeMessage, encodeMessage } from "../src/protocol/messages.js"
import {
  heldHistoryImageHashes,
  noteHistoryImagesSent,
  resetHeldHistoryImagesForTests,
  runHasHistoryImage,
  runHistoryImages,
} from "../src/protocol/sent-history-images.js"
import { toolsToDescriptors } from "../src/protocol/tools.js"
import { sessionManager, type Frame } from "../src/session.js"
import { CursorRunInterruptedError, recordFrameArrivalForTests } from "../src/transport/connect.js"
import { sessionFixture } from "./session-fixture.js"

const HOST_SESSION = "ses_input_image"
const PNG_A = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1)
const PNG_B = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2)

const tempDirs: string[] = []
let previousCache: string | undefined
let cacheOverridden = false

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-input-image-"))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  // Staged images are process-wide; start from none even if an earlier file left one.
  clearPendingCursorImages()
})

afterEach(async () => {
  await settleRunSavesForTests()
  sessionManager.dispose()
  clearPendingCursorImages()
  resetToolRequestsListedSeenForTests()
  resetTurnStateForTests()
  resetHeldHistoryImagesForTests()
  if (cacheOverridden) setHostCacheDirOverride(previousCache)
  cacheOverridden = false
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function frame(message: Record<string, unknown>): Frame {
  return { flags: 0, payload: encodeMessage("AgentServerMessage", message) }
}

const ended = () => frame({ interaction_update: { turn_ended: {} } })
const checkpoint = (bytes: Uint8Array) => frame({ conversation_checkpoint_update: bytes })
const completed = (call_id: string) => frame({ interaction_update: { tool_call_completed: { call_id } } })
// Cursor's copy of an image, and a generated image's write, both name no call.
const imageWrite = (id: number, data: Uint8Array, file = "/elsewhere/assets/cvs.png") => frame({
  exec_server_message: { id, write_args: { path: file, file_bytes: data } },
})
const generateImageStarted = (call_id: string) => frame({ interaction_update: { tool_call_started: {
  call_id, tool_call: { generate_image_tool_call: { args: { description: "a red fox in the snow" } } },
} } })

/**
 * A Run whose conversation holds `inputImages`, with `cursor_image_save`
 * advertised. `closeCleanly` ends its stream the way Cursor ends a finished Run;
 * after `endWithoutNotice`, the next write fails as on a stream Cursor ended
 * before the provider noticed.
 */
function imageRun(
  frames: Frame[],
  inputImages: readonly Uint8Array[] = [],
  sessionId = "input-image-run",
  workspace?: string,
) {
  if (!cacheOverridden) {
    previousCache = getHostCacheDirOverride()
    setHostCacheDirOverride(tempDir())
    cacheOverridden = true
  }
  workspace ??= tempDir()
  const writes: Uint8Array[] = []
  let closed = false
  let endedUnnoticed = false
  let terminal: ((event: { kind: "remote-clean-close" }) => void) | undefined
  const iterator: AsyncIterator<Frame> = {
    next: async () => {
      const value = frames.shift()
      return value ? { done: false, value } : { done: true, value: undefined }
    },
  }
  const tools = [{ name: CURSOR_IMAGE_SAVE_TOOL, description: "Save an image" }]
  const historyImages = runHistoryImages()
  noteHistoryImagesSent(historyImages, inputImages.map(imageContentHash), 0)
  const session = sessionFixture({
    sessionId, conversationId: "input-image-conversation", openCodeSessionId: HOST_SESSION,
    stream: {
      write(data) {
        if (endedUnnoticed) {
          closed = true
          throw new CursorRunInterruptedError("Cursor Run stream is no longer writable")
        }
        writes.push(data)
      },
      end() {}, destroy() {}, isClosed: () => closed,
      onTerminal: (listener) => {
        terminal = listener as typeof terminal
        return () => { terminal = undefined }
      },
      frames: () => ({ [Symbol.asyncIterator]: () => iterator }),
    },
    frames: iterator, pending: new Map(), displayToolCalls: new Map(),
    nextBridgedExecId: 900_000, blobs: new Map(), toolCatalog: tools,
    toolDescriptors: toolsToDescriptors(tools, "opencode"),
    requestContext: { env: { workspace_paths: [workspace] } },
    allowTools: true, pumpActive: false, heartbeat: null, historyImages,
    usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
  })
  const closeCleanly = () => {
    closed = true
    terminal?.({ kind: "remote-clean-close" })
  }
  const endWithoutNotice = () => { endedUnnoticed = true }
  // Cursor's response has ended; the transport announces it a moment later.
  const endResponse = () => { closed = true }
  return {
    session, writes, frames, workspace, closeCleanly, endWithoutNotice, endResponse,
    assets: path.join(opencodeProjectDir(workspace), "assets"),
  }
}

const writeResults = (writes: readonly Uint8Array[]) => writes
  .map((bytes) => decodeMessage<any>("AgentClientMessage", bytes).exec_client_message?.write_result)
  .filter(Boolean)

const injectedNotes = (writes: readonly Uint8Array[]) => writes
  .map((bytes) => decodeMessage<any>("AgentClientMessage", bytes).conversation_action?.inject_context_action)
  .filter(Boolean)
  .map((action) => action.user_context.user_message.text as string)

function collect() {
  const parts: LanguageModelV3StreamPart[] = []
  const controller = {
    desiredSize: 1, close() {},
    enqueue(part: LanguageModelV3StreamPart) { parts.push(part) },
    error(error: unknown) { throw error },
  } as ReadableStreamDefaultController<LanguageModelV3StreamPart>
  return { parts, controller }
}

const ids = { textId: "text", reasoningId: "reasoning" }

/** Pump to the save step, answer it with `outcome`, and return the save call. */
async function saveStep(run: ReturnType<typeof imageRun>, execId: number, outcome: "saved" | "denied" | "failed") {
  const first = collect()
  await pump(run.session, first.controller, ids)
  const save = first.parts.find((part) => part.type === "tool-call")
  expect(save).toMatchObject({ toolName: CURSOR_IMAGE_SAVE_TOOL })
  const error = outcome === "denied" ? `${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user`
    : outcome === "failed" ? "Could not save the generated image: disk full" : undefined
  const metadata = run.session.pending.get(execId)?.resultMetadata
  expect(await deliverContinuationResults(run.session, [{
    sessionId: run.session.sessionId, execId, toolCallId: save!.type === "tool-call" ? save!.toolCallId : "",
    toolName: CURSOR_IMAGE_SAVE_TOOL, output: error ?? "Saved the generated image", ...(error ? { error } : {}),
  }])).toBe(run.session)
  return metadata
}

describe("Cursor's input-image writes", () => {
  it.each(["saved", "denied", "failed"] as const)(
    "let later checkpoints resume the Run once %s, and the turn ends holding the image",
    async outcome => {
      const resume = Uint8Array.of(10, 2, 7, 7)
      const run = imageRun([imageWrite(1, PNG_A), checkpoint(resume), ended()], [PNG_A])
      const metadata = await saveStep(run, 1, outcome)
      expect(metadata).toMatchObject({ inputImage: true })
      expect(metadata?.generateImageCallId).toBeUndefined()
      expect(run.session.unacknowledgedHostResults ?? []).toEqual([])
      await pump(run.session, collect().controller, ids)

      expect(run.session.resumeCheckpoint).toEqual(resume)
      // So the next Run skips the image and Cursor does not write it again.
      expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
        .toEqual(new Set([imageContentHash(PNG_A)]))
    },
  )

  it.each(["saved", "skipped in plan mode"] as const)(
    "does not count a checkpoint from before the %s copy",
    async mode => {
      const early = Uint8Array.of(10, 2, 1, 1)
      const run = imageRun([checkpoint(early), imageWrite(1, PNG_A), ended()], [PNG_A])
      if (mode === "saved") await saveStep(run, 1, "saved")
      else run.session.hostAgent = "plan"
      await pump(run.session, collect().controller, ids)
      expect(run.session.resumeCheckpoint).toBeUndefined()
      expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, early)).toBeUndefined()
    },
  )

  it("keeps waiting for any other uncorrelated write, which no completion can acknowledge", async () => {
    const later = Uint8Array.of(10, 2, 3, 3)
    const run = imageRun([imageWrite(1, PNG_B), checkpoint(later), ended()], [PNG_A])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata?.inputImage).toBeUndefined()
    expect(run.session.unacknowledgedHostResults).toEqual([{ callId: undefined, afterFrame: expect.any(Number) }])
    await pump(run.session, collect().controller, ids)
    expect(run.session.resumeCheckpoint).toBeUndefined()
  })

  it("does not take a model's own write of matching bytes for Cursor's copy", async () => {
    const run = imageRun([frame({ exec_server_message: { id: 1, write_args: {
      path: "/elsewhere/assets/cvs.png", file_bytes: PNG_A, tool_call_id: "model-write",
    } } }), ended()], [PNG_A])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata?.inputImage).toBeUndefined()
    expect(metadata?.path).toEndWith(`${path.sep}cvs.png`)
  })

  it("saves a same-named different image beside the first and reports that path to Cursor", async () => {
    const run = imageRun([imageWrite(1, PNG_B), ended()], [PNG_B])
    fs.mkdirSync(run.assets, { recursive: true })
    fs.writeFileSync(path.join(run.assets, "cvs.png"), PNG_A)
    const hashed = path.join(run.assets, `cvs-${imageContentHash(PNG_B).slice(0, 12)}.png`)
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata?.path).toBe(hashed)
    const result = run.writes
      .map((bytes) => decodeMessage<any>("AgentClientMessage", bytes).exec_client_message?.write_result)
      .find(Boolean)
    expect(result.success).toMatchObject({ path: hashed, file_size: PNG_B.length })
    expect(fs.readFileSync(path.join(run.assets, "cvs.png"))).toEqual(Buffer.from(PNG_A))
  })
})

describe("Cursor's input-image writes, which Cursor never waits for", () => {
  it("are answered at once, and the finished save writes nothing more", async () => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    // Answered before the host runs the save, with the path Cursor will be given.
    const answers = writeResults(run.writes)
    expect(answers).toHaveLength(1)
    expect(answers[0].success).toMatchObject({ path: path.join(run.assets, "cvs.png"), lines_created: 0, file_size: PNG_A.length })
    expect(run.session.pending.get(1)).toMatchObject({ answered: true, toolName: CURSOR_IMAGE_SAVE_TOOL })
    expect(run.session.heartbeat).toBeNull()
    const save = run.session.pending.get(1)!
    const written = run.writes.length
    expect(await deliverContinuationResults(run.session, [{
      sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
      toolName: CURSOR_IMAGE_SAVE_TOOL, output: "Saved the generated image",
    }])).toBe(run.session)
    expect(save.state).toBe("delivered")
    expect(run.writes).toHaveLength(written)
    expect(run.session.unacknowledgedHostResults ?? []).toEqual([])
  })

  it.each(["saved", "denied"] as const)(
    "keep a Run Cursor ended cleanly during the save, and play its reply once the save is %s",
    async outcome => {
      const resume = Uint8Array.of(10, 2, 4, 4)
      const run = imageRun([
        imageWrite(1, PNG_A), checkpoint(resume),
        frame({ interaction_update: { text_delta: { text: "Red" } } }), ended(),
      ], [PNG_A])
      await pump(run.session, collect().controller, ids)
      run.session.policy = { ...run.session.policy, heartbeatMs: 20 }
      attachSessionHeartbeat(run.session)
      const sent = run.writes.length
      run.closeCleanly()
      expect(run.session.closed).toBe(false)
      // Nothing more is written to the ended stream, not even a heartbeat.
      expect(run.session.heartbeat).toBeNull()
      await new Promise((resolve) => setTimeout(resolve, run.session.policy.heartbeatMs + 50))
      expect(run.session.closed).toBe(false)
      expect(run.writes).toHaveLength(sent)
      const error = outcome === "denied" ? `${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user` : undefined
      expect(await deliverContinuationResults(run.session, [{
        sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
        toolName: CURSOR_IMAGE_SAVE_TOOL, output: error ?? "Saved the generated image", ...(error ? { error } : {}),
      }])).toBe(run.session)
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(reply.parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["Red"])
      expect(reply.parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
      expect(run.session.closed).toBe(true)
      // The turn ended on its own checkpoint, so the next Run skips the image.
      expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
        .toEqual(new Set([imageContentHash(PNG_A)]))
    },
  )

  it.each(["ended", "ending unnoticed"] as const)(
    "answer a later image's copy queued in a Run Cursor %s, without writing to it",
    async (state) => {
      const run = imageRun([
        imageWrite(1, PNG_A), imageWrite(2, PNG_B, "/elsewhere/assets/other.png"),
        frame({ interaction_update: { text_delta: { text: "Two" } } }), ended(),
      ], [PNG_A, PNG_B])
      await pump(run.session, collect().controller, ids)
      if (state === "ended") run.closeCleanly()
      else run.endWithoutNotice()
      expect(await deliverContinuationResults(run.session, [{
        sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
        toolName: CURSOR_IMAGE_SAVE_TOOL, output: "Saved the generated image",
      }])).toBe(run.session)
      const second = collect()
      await pump(run.session, second.controller, ids)
      expect(second.parts.find((part) => part.type === "tool-call")).toMatchObject({ toolName: CURSOR_IMAGE_SAVE_TOOL })
      expect(run.session.pending.get(2)).toMatchObject({ answered: true })
      expect(writeResults(run.writes)).toHaveLength(1)
      if (state === "ending unnoticed") return
      expect(await deliverContinuationResults(run.session, [{
        sessionId: run.session.sessionId, execId: 2, toolCallId: "cursor_input-image-run_2",
        toolName: CURSOR_IMAGE_SAVE_TOOL, output: "Saved the generated image",
      }])).toBe(run.session)
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(reply.parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["Two"])
      expect(reply.parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
    },
  )

  it("are all saved when 35 are staged before the host saves the first", async () => {
    const images = Array.from({ length: 35 }, (_, i) => Uint8Array.of(...PNG_A.subarray(0, 8), i))
    const run = imageRun([
      ...images.map((data, i) => imageWrite(i + 1, data, `/elsewhere/assets/shot-${i}.png`)),
      ended(),
    ], images)
    const saves: LanguageModelV3StreamPart[] = []
    for (let pass = 0; pass < 35 && saves.length < 35; pass++) {
      const step = collect()
      await pump(run.session, step.controller, ids)
      saves.push(...step.parts.filter((part) => part.type === "tool-call"))
    }
    expect(saves).toHaveLength(35)
    const ctx = { worktree: run.workspace, directory: run.workspace, ask: async () => {} }
    for (const save of saves) {
      if (save.type === "tool-call") await executeCursorImageSave(JSON.parse(save.input), ctx)
    }
    expect(fs.readdirSync(run.assets).sort()).toEqual(images.map((_, i) => `shot-${i}.png`).sort())
    expect(images.map((image, i) => Buffer.compare(
      fs.readFileSync(path.join(run.assets, `shot-${i}.png`)),
      Buffer.from(image),
    ))).toEqual(images.map(() => 0))
  })

  it("refuse only the new write at capacity and save it after an earlier image is discarded", async () => {
    const data = new Uint8Array(MAX_STAGED_IMAGE_BYTES)
    const held = Array.from({ length: MAX_RETAINED_IMAGE_BYTES / data.length }, (_, i) => stageCursorImage({
      path: `held-${i}.png`, mime: "image/png", data, sessionId: "ses_held",
    }))
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    const refused = collect()
    await pump(run.session, refused.controller, ids)
    expect(refused.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(writeResults(run.writes)).toMatchObject([{ error: { error: expect.stringContaining("byte budget") } }])
    expect(injectedNotes(run.writes)).toEqual([
      expect.stringContaining(`The copy of an attached image meant for ${path.join(run.assets, "cvs.png")} was not saved`),
    ])
    expect(injectedNotes(run.writes)[0]).toContain("byte budget")
    expect(fs.existsSync(run.assets)).toBe(false)

    discardPendingCursorImage(held.pop()!)
    const retry = imageRun([imageWrite(2, PNG_A), ended()], [PNG_A], "image-capacity-retry", run.workspace)
    const accepted = collect()
    await pump(retry.session, accepted.controller, ids)
    const save = accepted.parts.find(part => part.type === "tool-call")
    expect(save).toMatchObject({ toolName: CURSOR_IMAGE_SAVE_TOOL })
    if (save?.type !== "tool-call") throw new Error("missing image save")
    const permissions: string[] = []
    await executeCursorImageSave(JSON.parse(save.input), {
      worktree: retry.workspace, directory: retry.workspace,
      ask: async request => { permissions.push(request.permission) },
    })
    expect(permissions).toEqual(["external_directory", "edit"])
    expect(fs.readFileSync(path.join(retry.assets, "cvs.png"))).toEqual(Buffer.from(PNG_A))
    expect(held.map((id) => takePendingCursorImage(id)?.data)).toEqual(held.map(() => data))
  })

  const fillImageBudget = () => {
    const data = new Uint8Array(MAX_STAGED_IMAGE_BYTES)
    for (let i = 0; i < MAX_RETAINED_IMAGE_BYTES / data.length; i++) {
      stageCursorImage({ path: `held-${i}.png`, mime: "image/png", data })
    }
  }

  const unstagedTriggers = [
    ["staging refusal", () => { fillImageBudget() }],
    ["plan-mode skip", (run: ReturnType<typeof imageRun>) => { run.session.hostAgent = "plan" }],
  ] as const

  it.each(
    unstagedTriggers.flatMap(([trigger, setup]) =>
      (["ended", "ending unnoticed"] as const).map(state => [trigger, setup, state] as const),
    ),
  )("keep a %s note for the next turn (%p, %s)", async (_trigger, setup, state) => {
    const resume = Uint8Array.of(10, 2, 12, 1)
    const run = imageRun([imageWrite(1, PNG_A), checkpoint(resume), ended()], [PNG_A])
    setup(run)
    if (state === "ended") run.closeCleanly()
    else run.endWithoutNotice()
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.find(part => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
    expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
      .toEqual(new Set([imageContentHash(PNG_A)]))
    expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(writeResults(run.writes)).toEqual([])
    expect(injectedNotes(run.writes)).toEqual([])
    expect(releaseHostNoteInjectionsForTests(HOST_SESSION).undelivered).toEqual([
      expect.stringContaining(`The copy of an attached image meant for ${path.join(run.assets, "cvs.png")} was not saved`),
    ])
  })

  it("retain a staging-refusal note when its later write-result reply fails", async () => {
    fillImageBudget()
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    const write = run.session.stream.write.bind(run.session.stream)
    run.session.stream.write = data => {
      const message = decodeMessage<{ exec_client_message?: { write_result?: unknown } }>("AgentClientMessage", data)
      if (message.exec_client_message?.write_result) {
        throw new CursorRunInterruptedError("copy refusal reply failed")
      }
      return write(data)
    }
    await expect(pump(run.session, collect().controller, ids)).rejects.toThrow("copy refusal reply failed")
    expect(injectedNotes(run.writes)).toHaveLength(1)
    expect(releaseHostNoteInjectionsForTests(HOST_SESSION).inFlight).toEqual([injectedNotes(run.writes)])
    // The pumping owner closes or replaces the failed attempt.
    sessionManager.close(run.session, "remote-error")
    expect(releaseHostNoteInjectionsForTests(HOST_SESSION).undelivered).toEqual(injectedNotes(run.writes))
  })

  it.each(["notice drain", "refusal reply"] as const)(
    "plays the queued finish when Cursor ends during the skipped copy's %s",
    async phase => {
      const resume = Uint8Array.of(10, 2, 12, 2)
      const resumeFrame = checkpoint(resume)
      const run = imageRun([imageWrite(1, PNG_A), resumeFrame, ended()], [PNG_A])
      run.session.hostAgent = "plan"
      const write = run.session.stream.write.bind(run.session.stream)
      run.session.stream.write = data => {
        if (injectedNotes([data]).length) {
          const accepted = write(data)
          if (phase === "notice drain") return false
          recordFrameArrivalForTests(resumeFrame)
          run.endWithoutNotice()
          return accepted
        }
        return write(data)
      }
      run.session.stream.waitForDrain = async () => {
        recordFrameArrivalForTests(resumeFrame)
        run.endResponse()
        throw new CursorRunInterruptedError("Cursor Run stream ended before drain")
      }

      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(reply.parts.find(part => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
      expect(run.session.resumeCheckpoint).toEqual(resume)
      expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
        .toEqual(new Set([imageContentHash(PNG_A)]))
      expect(releaseHostNoteInjectionsForTests(HOST_SESSION).undelivered).toEqual(injectedNotes(run.writes))
    },
  )

  it.each(["unadvertised", "excluded from this turn"] as const)(
    "reports a passive copy refusal when the save tool is %s",
    async availability => {
      const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
      if (availability === "unadvertised") {
        run.session.toolCatalog = []
        run.session.toolDescriptors = toolsToDescriptors([], "opencode")
      } else {
        run.session.permittedToolNames = new Set(["read"])
      }
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
      expect(injectedNotes(run.writes)).toEqual([
        expect.stringContaining("The image itself is still in this conversation."),
      ])
      expect(writeResults(run.writes)).toMatchObject([{ error: { error: expect.stringContaining("cannot write binary") } }])
      expect(pendingCursorImageCount()).toBe(0)
    },
  )

  describe("on a text-only Run", () => {
    const text = (value: string) => frame({ interaction_update: { text_delta: { text: value } } })
    const textOnlyRun = (frames: Frame[]) => {
      const run = imageRun(frames, [PNG_A])
      run.session.allowTools = false
      return run
    }
    const answer = (parts: readonly LanguageModelV3StreamPart[]) =>
      parts.map(part => part.type === "text-delta" ? part.delta : "").join("")

    it("are refused without dropping the answer around them", async () => {
      const run = textOnlyRun([
        text("I can't run "), imageWrite(1, PNG_A), text("the tests in this text-only request."), ended(),
      ])
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      // Shaped like a refusal, but no tool of the model's was refused.
      expect(answer(reply.parts)).toBe("I can't run the tests in this text-only request.")
      expect(writeResults(run.writes)).toMatchObject([{ error: {} }])
      expect(pendingCursorImageCount()).toBe(0)
    })

    it("do not fail the finish Cursor queued before the refusal could be written", async () => {
      const run = textOnlyRun([text("Two stripes."), imageWrite(1, PNG_A), ended()])
      run.endWithoutNotice()
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(answer(reply.parts)).toBe("Two stripes.")
      expect(reply.parts.find(part => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
    })

    it("still report a refusal that fails on an open Run", async () => {
      const run = textOnlyRun([text("Two stripes."), imageWrite(1, PNG_A), ended()])
      run.session.stream.write = () => { throw new CursorRunInterruptedError("refusal reply failed") }
      await expect(pump(run.session, collect().controller, ids)).rejects.toThrow("refusal reply failed")
    })

    it("differ from a generated image's write, which is the model's refused tool", async () => {
      const frames = () => [
        text("Drawing it."), generateImageStarted("gen-1"), imageWrite(1, PNG_B), text("Fox in snow"), ended(),
      ]
      const run = textOnlyRun(frames())
      const reply = collect()
      await pump(run.session, reply.controller, ids)
      expect(answer(reply.parts).trim()).toBe("Fox in snow")

      const cut = textOnlyRun(frames())
      cut.endWithoutNotice()
      await expect(pump(cut.session, collect().controller, ids)).rejects.toThrow("no longer writable")
    })
  })

  it("reports interruption when the optional notice races EOF without a queued finish", async () => {
    const run = imageRun([imageWrite(1, PNG_A)], [PNG_A])
    run.session.hostAgent = "plan"
    run.endWithoutNotice()
    const reply = collect()
    await expect(pump(run.session, reply.controller, ids)).rejects.toThrow("ended before turn_ended")
    expect(reply.parts.find(part => part.type === "finish")).toBeUndefined()
  })

  it.each([
    { hostAgent: "plan" },
    { hostAgent: "build", sessionEditsDenied: true },
  ])("lets the host authorize identical image bytes for an explicit workspace path under %j", async mode => {
    const run = imageRun([], [PNG_A])
    const target = path.join(run.workspace, "explicit.png")
    run.frames.push(imageWrite(1, PNG_A, target), ended())
    Object.assign(run.session, mode)
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    const call = reply.parts.find(part => part.type === "tool-call")
    expect(call?.toolName).toBe(CURSOR_IMAGE_SAVE_TOOL)
    const permissions: { permission: string; patterns: string[] }[] = []
    await executeCursorImageSave(JSON.parse(call!.input), {
      directory: run.workspace, worktree: run.workspace,
      async ask({ permission, patterns }) { permissions.push({ permission, patterns }) },
    })
    expect(permissions).toEqual([{ permission: "edit", patterns: ["explicit.png"] }])
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
  })

  it.each(
    unstagedTriggers.flatMap(([trigger, setup]) =>
      ([PNG_A, PNG_B] as const).map(existing => [trigger, setup, existing] as const),
    ),
  )("do not claim an existing target is absent after a %s", async (_trigger, setup, existing) => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    setup(run)
    fs.mkdirSync(run.assets, { recursive: true })
    const target = path.join(run.assets, "cvs.png")
    fs.writeFileSync(target, existing)
    await pump(run.session, collect().controller, ids)
    expect(injectedNotes(run.writes)).toEqual([
      expect.stringContaining(`The copy of an attached image meant for ${target} was not saved`),
    ])
    expect(injectedNotes(run.writes)[0]).not.toContain("file does not exist")
    expect(fs.readFileSync(target)).toEqual(Buffer.from(existing))
    expect(fs.readdirSync(run.assets)).toEqual(["cvs.png"])
  })

  it("report an oversized input copy's staging failure to the model too", async () => {
    const oversized = new Uint8Array(MAX_STAGED_IMAGE_BYTES + 1)
    oversized.set(PNG_A)
    const run = imageRun([imageWrite(1, oversized), ended()], [oversized])
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(injectedNotes(run.writes)).toEqual([expect.stringContaining("above the")])
    expect(pendingCursorImageCount()).toBe(0)
  })

  it("leave a generated image's capacity refusal on its correlated write result", async () => {
    fillImageBudget()
    const run = imageRun([generateImageStarted("gen-full"), imageWrite(1, PNG_A), ended()])
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
    expect(writeResults(run.writes)).toMatchObject([{ error: { error: expect.stringContaining("byte budget") } }])
    expect(injectedNotes(run.writes)).toEqual([])
  })

  it("tell the model a declined copy is not on disk, in the running turn", async () => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    const denial = `${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user`
    expect(await deliverContinuationResults(run.session, [{
      sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
      toolName: CURSOR_IMAGE_SAVE_TOOL, output: denial, error: denial,
    }])).toBe(run.session)
    expect(injectedNotes(run.writes)).toEqual([
      `The copy of an attached image at ${path.join(run.assets, "cvs.png")} was not saved (rejected by the user), `
        + "so that file does not exist. The image itself is still in this conversation.",
    ])
  })

  it("tell the model a declined copy is not on disk on the next turn, once Cursor ended the Run", async () => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    run.closeCleanly()
    const denial = `${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user`
    expect(await deliverContinuationResults(run.session, [{
      sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
      toolName: CURSOR_IMAGE_SAVE_TOOL, output: denial, error: denial,
    }])).toBe(run.session)
    expect(injectedNotes(run.writes)).toEqual([])
    expect(releaseHostNoteInjectionsForTests(HOST_SESSION).undelivered).toEqual([
      expect.stringContaining(`${path.join(run.assets, "cvs.png")} was not saved (rejected by the user)`),
    ])
  })

  const playsReply = async (run: ReturnType<typeof imageRun>) => {
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["Red"])
    expect(reply.parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
  }
  const saved = (run: ReturnType<typeof imageRun>) => deliverContinuationResults(run.session, [{
    sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
    toolName: CURSOR_IMAGE_SAVE_TOOL, output: "Saved the generated image",
  }])

  it("deliver a save's result after Cursor ended the Run but before the end is announced", async () => {
    const run = imageRun([imageWrite(1, PNG_A), frame({ interaction_update: { text_delta: { text: "Red" } } }), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    run.endResponse()
    expect(sessionManager.classify(run.session.sessionId, 1)).toMatchObject({ kind: "deliverable" })
    expect(await saved(run)).toBe(run.session)
    run.closeCleanly()
    expect(run.session.closed).toBe(false)
    await playsReply(run)
  })

  it("keep a Run Cursor ends after the save's result was delivered and before its reply is played", async () => {
    const run = imageRun([imageWrite(1, PNG_A), frame({ interaction_update: { text_delta: { text: "Red" } } }), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    expect(await saved(run)).toBe(run.session)
    run.closeCleanly()
    expect(run.session.closed).toBe(false)
    await playsReply(run)
  })

  it("send no heartbeat to a Run whose end is not announced yet", async () => {
    const run = imageRun([imageWrite(1, PNG_A), ended()], [PNG_A])
    await pump(run.session, collect().controller, ids)
    run.session.policy = { ...run.session.policy, heartbeatMs: 20 }
    attachSessionHeartbeat(run.session)
    const sent = run.writes.length
    run.endResponse()
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(run.writes).toHaveLength(sent)
    expect(run.session.closed).toBe(false)
    run.session.heartbeatCancel?.()
  })

  it.each(["saved", "declined"] as const)(
    "tell the model where a same-named copy went when it is %s beside Cursor's path",
    async (outcome) => {
      const run = imageRun([imageWrite(1, PNG_B), ended()], [PNG_B])
      fs.mkdirSync(run.assets, { recursive: true })
      fs.writeFileSync(path.join(run.assets, "cvs.png"), PNG_A)
      await pump(run.session, collect().controller, ids)
      const requested = path.join(run.assets, "cvs.png")
      const besides = path.join(run.assets, `cvs-${imageContentHash(PNG_B).slice(0, 12)}.png`)
      const denial = `${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user`
      expect(await deliverContinuationResults(run.session, [{
        sessionId: run.session.sessionId, execId: 1, toolCallId: "cursor_input-image-run_1",
        toolName: CURSOR_IMAGE_SAVE_TOOL,
        ...(outcome === "saved" ? { output: "Saved the generated image" } : { output: denial, error: denial }),
      }])).toBe(run.session)
      expect(injectedNotes(run.writes)).toEqual([outcome === "saved"
        ? `The copy of an attached image meant for ${requested} was saved as ${besides}, because ${requested} holds a different image.`
        : `The copy of an attached image meant for ${requested} was not saved (rejected by the user); ${requested} `
          + "holds a different image. The image itself is still in this conversation."])
    },
  )

  it("keep the Run when Cursor ends it while the step that answered is still ending", () => {
    const run = imageRun([], [PNG_A])
    sessionManager.registerPending(1, run.session, "write_result", CURSOR_IMAGE_SAVE_TOOL, false, { inputImage: true }, true)
    const owner = Symbol("pump")
    sessionManager.beginPump(run.session, owner)
    run.closeCleanly()
    sessionManager.endPump(run.session, owner)
    expect(run.session.closed).toBe(false)
    expect(sessionManager.classify(run.session.sessionId, 1)).toMatchObject({ kind: "deliverable" })
  })

  it("still close a Run Cursor ended while the host owes it a result", () => {
    const run = imageRun([], [PNG_A])
    sessionManager.registerPending(1, run.session, "write_result", CURSOR_IMAGE_SAVE_TOOL, false, { inputImage: true }, true)
    sessionManager.registerPending(2, run.session, "shell_stream", "bash")
    run.closeCleanly()
    expect(run.session.closed).toBe(true)
    expect(sessionManager.classify(run.session.sessionId, 1)).toMatchObject({ kind: "terminal", reason: "remote-clean-close" })
  })

  it.each([
    ["plan host agent", { hostAgent: "plan" }, "edits outside the plan file are disabled in plan mode"],
    ["session edits denied", { hostAgent: "build", sessionEditsDenied: true }, "session permissions deny edits"],
  ] as const)(
    "skip cursor_image_save under %s, keep a checkpoint arriving while the skip note drains, and confirm the image",
    async (_label, mode, expectedReason) => {
      const early = Uint8Array.of(10, 2, 11, 1)
      const resume = Uint8Array.of(10, 2, 11, 2)
      const earlyFrame = checkpoint(early)
      const writeFrame = imageWrite(1, PNG_A)
      const resumeFrame = checkpoint(resume)
      recordFrameArrivalForTests(earlyFrame)
      recordFrameArrivalForTests(writeFrame)
      const run = imageRun([
        earlyFrame,
        writeFrame,
        resumeFrame,
        frame({ interaction_update: { text_delta: { text: "Planned" } } }),
        ended(),
      ], [PNG_A])
      Object.assign(run.session, mode)
      const write = run.session.stream.write.bind(run.session.stream)
      run.session.stream.write = data => {
        const msg = decodeMessage<{ conversation_action?: { inject_context_action?: unknown } }>("AgentClientMessage", data)
        if (msg.conversation_action?.inject_context_action) {
          write(data)
          return false
        }
        return write(data)
      }
      run.session.stream.waitForDrain = async () => { recordFrameArrivalForTests(resumeFrame) }
      const reply = collect()
      await pump(run.session, reply.controller, ids)

      expect(reply.parts.filter(part => part.type === "tool-call")).toEqual([])
      expect(reply.parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["Planned"])
      expect(reply.parts.find(part => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
      expect(pendingCursorImageCount()).toBe(0)
      expect(run.session.pending.size).toBe(0)
      expect(run.session.unacknowledgedHostResults ?? []).toEqual([])
      expect(fs.existsSync(run.assets)).toBe(false)
      expect(writeResults(run.writes)).toMatchObject([{ error: { error: expect.stringContaining(expectedReason) } }])
      expect(injectedNotes(run.writes)).toEqual([
        `The copy of an attached image meant for ${path.join(run.assets, "cvs.png")} was not saved (${expectedReason}). `
          + "The image itself is still in this conversation.",
      ])
      expect(run.session.resumeCheckpoint).toEqual(resume)
      expect(heldHistoryImageHashes(HOST_SESSION, run.session.conversationId, resume))
        .toEqual(new Set([imageContentHash(PNG_A)]))
    },
  )

  it.each([
    ["a generated image in plan mode", "plan", [generateImageStarted("gen-plan"), imageWrite(1, PNG_A), ended()]],
    ["non-history bytes in plan mode", "plan", [imageWrite(1, PNG_B), ended()]],
    ["an input image in build mode", "build", [imageWrite(1, PNG_A), ended()]],
  ] as const)("still route %s through cursor_image_save", async (_label, hostAgent, frames) => {
    const run = imageRun([...frames], [PNG_A])
    run.session.hostAgent = hostAgent
    const reply = collect()
    await pump(run.session, reply.controller, ids)
    expect(reply.parts.filter(part => part.type === "tool-call")).toMatchObject([
      { toolName: CURSOR_IMAGE_SAVE_TOOL },
    ])
    expect(injectedNotes(run.writes)).toEqual([])
  })
})

describe("a Run resumed after a cut", () => {
  const unavailable = (): Frame => ({ flags: 0x02, payload: new TextEncoder().encode(JSON.stringify({ error: { code: "unavailable" } })) })

  it("confirms the images the cut Run sent, which the resumed checkpoint holds", async () => {
    const cutAt = Uint8Array.of(10, 2, 5, 5)
    const resumedEnd = Uint8Array.of(10, 2, 6, 6)
    const cut = imageRun([checkpoint(cutAt), frame({ interaction_update: { text_delta: { text: "partial" } } }), unavailable()], [PNG_A])
    const resumed = imageRun([checkpoint(resumedEnd), ended()], [], "input-image-resumed", cut.workspace)
    const recoveries: unknown[] = []
    await pumpWithRecovery({
      initialSession: cut.session,
      controller: collect().controller,
      retryPolicy: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
      recover: async (recovery) => {
        recoveries.push(recovery)
        return resumed.session
      },
    })
    expect(recoveries).toEqual([{ kind: "resume", conversationId: cut.session.conversationId, checkpoint: cutAt }])
    expect(heldHistoryImageHashes(HOST_SESSION, resumed.session.conversationId, resumedEnd))
      .toEqual(new Set([imageContentHash(PNG_A)]))
  })

  it("carries only the images sent before the checkpoint it resumes", async () => {
    const cutAt = Uint8Array.of(10, 2, 7, 7)
    const resumedEnd = Uint8Array.of(10, 2, 8, 8)
    const cut = imageRun([checkpoint(cutAt), unavailable()], [])
    const resumed = imageRun([checkpoint(resumedEnd), ended()], [], "input-image-resumed", cut.workspace)
    await pumpWithRecovery({
      initialSession: cut.session,
      controller: collect().controller,
      retryPolicy: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
      recover: async () => resumed.session,
    })
    expect(heldHistoryImageHashes(HOST_SESSION, resumed.session.conversationId, resumedEnd)).toBeUndefined()
  })
})

describe("a generated image's write", () => {
  it.each([
    ["is acknowledged by its GenerateImage completion", true],
    ["refuses a checkpoint until its GenerateImage completes", false],
  ] as const)("%s", async (_name, completesFirst) => {
    const resume = Uint8Array.of(10, 2, 9, 9)
    const after = completesFirst ? [completed("gen-1"), checkpoint(resume)] : [checkpoint(resume), completed("gen-1")]
    const run = imageRun([generateImageStarted("gen-1"), imageWrite(1, PNG_B), ...after, ended()])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata).toMatchObject({ generateImageCallId: "gen-1" })
    expect(metadata?.inputImage).toBeUndefined()
    expect(run.session.unacknowledgedHostResults).toEqual([{ callId: "gen-1", afterFrame: expect.any(Number) }])
    await pump(run.session, collect().controller, ids)
    expect(run.session.unacknowledgedHostResults).toEqual([])
    expect(run.session.resumeCheckpoint).toEqual(completesFirst ? resume : undefined)
  })

  it("stays uncorrelated while two GenerateImage calls are open", async () => {
    const run = imageRun([generateImageStarted("gen-1"), generateImageStarted("gen-2"), imageWrite(1, PNG_B), ended()])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata?.generateImageCallId).toBeUndefined()
    expect(run.session.unacknowledgedHostResults).toEqual([{ callId: undefined, afterFrame: expect.any(Number) }])
  })

  it("is not taken for an input image that happens to match", async () => {
    const run = imageRun([generateImageStarted("gen-1"), imageWrite(1, PNG_A), ended()], [PNG_A])
    const metadata = await saveStep(run, 1, "saved")
    expect(metadata).toMatchObject({ generateImageCallId: "gen-1" })
    expect(metadata?.inputImage).toBeUndefined()
  })

  /** Pump to the next save step and return its call. */
  async function nextSave(run: ReturnType<typeof imageRun>) {
    const step = collect()
    await pump(run.session, step.controller, ids)
    const save = step.parts.find((part) => part.type === "tool-call")
    if (save?.type !== "tool-call" || save.toolName !== CURSOR_IMAGE_SAVE_TOOL) throw new Error("missing image save")
    return save
  }
  type Ask = (request: { permission: string; patterns: string[] }) => Promise<void>
  /** Run this provider's own saver for `save`, as the session's host would. */
  const realSave = (run: ReturnType<typeof imageRun>, save: { input: string }, ask: Ask = async () => {}) =>
    executeCursorImageSave(JSON.parse(save.input), { worktree: run.workspace, directory: run.workspace, ask })
  const deliver = (run: ReturnType<typeof imageRun>, execId: number, save: { toolCallId: string },
    result: { output: string; error?: string; refusal?: "permission_denied" | "rejected"; interrupted?: boolean }) =>
    deliverContinuationResults(run.session, [{
      sessionId: run.session.sessionId, execId, toolCallId: save.toolCallId, toolName: CURSOR_IMAGE_SAVE_TOOL, ...result,
    }])
  const besideName = (data: Uint8Array) => `cvs-${imageContentHash(data).slice(0, 12)}.png`

  it("hashes once across repeated permission races, including direct staging", async () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    const first = path.join(dir, besideName(PNG_B))
    const next = first.replace(/\.png$/, "-2.png")
    const destination: { path?: string } = {}
    const id = stageCursorImage({ path: target, data: PNG_B, mime: "image/png", keepExisting: true, destination })
    const hashes = spyOn(imageInput, "imageContentHash")
    try {
      await executeCursorImageSave({ image_id: id }, { worktree: dir, directory: dir, ask: async request => {
        if (request.permission !== "edit") return
        const file = path.resolve(dir, request.patterns[0]!)
        if (file !== next) fs.writeFileSync(file, PNG_A, { flag: "wx" })
      } })
      expect(hashes).toHaveBeenCalledTimes(1)
    } finally { hashes.mockRestore() }
    expect(destination.path).toBe(next)
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
    expect(fs.readFileSync(first)).toEqual(Buffer.from(PNG_A))
    expect(fs.readFileSync(next)).toEqual(Buffer.from(PNG_B))
  })

  it("continues the original suffix sequence when the staged alternative is taken during approval", async () => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_B), ended()])
    const original = path.join(run.assets, "cvs.png")
    fs.mkdirSync(run.assets, { recursive: true })
    fs.writeFileSync(original, "unrelated file of a different size")
    const save = await nextSave(run)
    const first = besideName(PNG_B)
    const next = first.replace(/\.png$/, "-2.png")
    const edits: string[] = []
    const result = await realSave(run, save, async ({ permission, patterns }) => {
      if (permission !== "edit") return
      const name = path.basename(patterns[0]!)
      edits.push(name)
      if (edits.length === 1) fs.writeFileSync(path.join(run.assets, name), PNG_A, { flag: "wx" })
    })
    await deliver(run, 1, save, result)
    expect(edits).toEqual([first, next])
    expect(fs.readFileSync(original, "utf8")).toBe("unrelated file of a different size")
    expect(fs.readFileSync(path.join(run.assets, first))).toEqual(Buffer.from(PNG_A))
    const actual = path.join(run.assets, next)
    expect(fs.readFileSync(actual)).toEqual(Buffer.from(PNG_B))
    expect(writeResults(run.writes)).toMatchObject([{ success: { path: actual, file_size: PNG_B.length } }])
  })

  it("reauthorizes a different name when an equal-size file disappears during comparison", async () => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_B), ended()])
    const save = await nextSave(run)
    const target = path.join(run.assets, "cvs.png")
    const moved = path.join(run.assets, "moved.png")
    const edits: string[] = []
    fs.mkdirSync(run.assets, { recursive: true })
    const read = fs.readFileSync
    const reads = spyOn(fs, "readFileSync")
    try {
      const result = await realSave(run, save, async ({ permission, patterns }) => {
        if (permission !== "edit") return
        edits.push(path.basename(patterns[0]!))
        if (edits.length !== 1) return
        fs.writeFileSync(target, PNG_A, { flag: "wx" })
        // Race the actual read, after the saver has checked the file size.
        reads.mockImplementationOnce(new Proxy(read, {
          apply(fn, receiver, args) {
            fs.renameSync(target, moved)
            return Reflect.apply(fn, receiver, args)
          },
        }))
      })
      await deliver(run, 1, save, result)
    } finally { reads.mockRestore() }
    expect(edits).toEqual(["cvs.png", besideName(PNG_B)])
    expect(fs.existsSync(target)).toBe(false)
    expect(read(moved)).toEqual(Buffer.from(PNG_A))
    const actual = path.join(run.assets, besideName(PNG_B))
    expect(read(actual)).toEqual(Buffer.from(PNG_B))
    expect(writeResults(run.writes)).toMatchObject([{ success: { path: actual, file_size: PNG_B.length } }])
  })

  it("stops after the original and 100 alternatives are taken during permission waits, without a success receipt", async () => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_B), ended()])
    const save = await nextSave(run)
    fs.mkdirSync(run.assets, { recursive: true })
    const edits: string[] = []
    const failure = await realSave(run, save, async ({ permission, patterns }) => {
      if (permission !== "edit") return
      const name = path.basename(patterns[0]!)
      edits.push(name)
      if (edits.length > 101) throw new Error("unexpected permission request")
      fs.writeFileSync(path.join(run.assets, name), PNG_A, { flag: "wx" })
    }).then(() => undefined, (error: Error) => error)
    expect(failure?.message).toContain("nothing was overwritten")
    expect(edits).toHaveLength(101)
    expect(edits[0]).toBe("cvs.png")
    expect(edits.at(-1)).toBe(besideName(PNG_B).replace(/\.png$/, "-100.png"))
    expect(fs.readdirSync(run.assets).sort()).toEqual([...edits].sort())
    for (const name of edits) expect(fs.readFileSync(path.join(run.assets, name))).toEqual(Buffer.from(PNG_A))
    expect(run.session.pending.get(1)?.resultMetadata?.destination).toEqual({})
    await deliver(run, 1, save, { output: failure!.message, error: failure!.message })
    const results = writeResults(run.writes)
    expect(results).toHaveLength(1)
    expect(results[0].success).toBeUndefined()
    expect(results[0].error.error).toContain("nothing was overwritten")
    expect(results[0].error.path).toBe(path.join(run.assets, besideName(PNG_B).replace(/\.png$/, "-100.png")))
  })

  it.each(["classic", "2.x"])("%s protects parallel generations without inventing a completion", async host => {
    const run = imageRun([generateImageStarted("one"), generateImageStarted("two"), imageWrite(1, PNG_A),
      imageWrite(2, PNG_B), completed("one"), completed("two"), checkpoint(Uint8Array.of(10, 2, 9, 9)), ended()])
    const actions: string[] = []
    let execute!: ToolDefinition["execute"]
    if (host === "2.x") registerCursorImageSaveTool({ add(tool) { execute = tool.execute } }, {
      session: { get: async () => ({ location: { directory: run.workspace } }) },
      permission: { assert: async ({ action }: { action: string }) => { actions.push(action) } },
    } as unknown as PluginContext)
    for (const id of [1, 2]) {
      const save = await nextSave(run)
      expect(run.session.pending.get(id)?.resultMetadata?.generateImageCallId).toBeUndefined()
      if (host === "2.x") await execute(JSON.parse(save.input), { sessionID: HOST_SESSION, id: save.toolCallId, agent: "build", messageID: "m", progress: async () => {} })
      else await realSave(run, save, async ({ permission }) => { actions.push(permission) })
      await deliver(run, id, save, { output: "done" })
    }
    await pump(run.session, collect().controller, ids)
    const paths = ["cvs.png", besideName(PNG_B)].map(file => path.join(run.assets, file))
    expect(writeResults(run.writes).map(r => r.success.path)).toEqual(paths)
    expect(paths.map(file => fs.readFileSync(file))).toEqual([Buffer.from(PNG_A), Buffer.from(PNG_B)])
    expect(run.session.resumeCheckpoint).toBeUndefined()
    // The existing file has the same length: compare only after approval,
    // then authorize the alternative path separately.
    expect(actions).toEqual(["external_directory", "edit", "external_directory", "edit", "external_directory", "edit"])
  })

  it("never answers an attachment match early during parallel generation", async () => {
    const run = imageRun([generateImageStarted("one"), generateImageStarted("two"), imageWrite(1, PNG_A), ended()], [PNG_A])
    const save = await nextSave(run)
    expect(writeResults(run.writes)).toEqual([])
    await realSave(run, save)
    await deliver(run, 1, save, { output: "done" })
    expect(run.session.unacknowledgedHostResults).toEqual([{ callId: undefined, afterFrame: expect.any(Number) }])
  })

  it("retains a moved file across 256 later saves and a shallow pending copy", async () => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_B), ended()])
    const save = await nextSave(run)
    const pending = run.session.pending.get(1)!
    pending.resultMetadata = { ...pending.resultMetadata }
    fs.mkdirSync(run.assets, { recursive: true })
    fs.writeFileSync(path.join(run.assets, "cvs.png"), PNG_A)
    await realSave(run, save)
    for (let n = 0; n < 256; n++) {
      const id = stageCursorImage({ path: path.join(run.workspace, `${n}.png`), data: PNG_A, mime: "image/png", keepExisting: true })
      await executeCursorImageSave({ image_id: id }, { worktree: run.workspace, directory: run.workspace, ask: async () => {} })
    }
    await deliver(run, 1, save, { output: "done" })
    expect(writeResults(run.writes)[0].success.path).toBe(path.join(run.assets, besideName(PNG_B)))
  })

  it("requires a real save before reporting a generated path", async () => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_A), ended()])
    const save = await nextSave(run)
    await deliver(run, 1, save, { output: "done" })
    expect(writeResults(run.writes)[0].error).toBeDefined()
  })

  it("does not read a generated target before permission", async () => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_A), ended()])
    const file = path.join(run.assets, "cvs.png")
    fs.mkdirSync(run.assets, { recursive: true })
    fs.writeFileSync(file, PNG_A)
    const reads = spyOn(fs, "readFileSync")
    try {
      const save = await nextSave(run)
      expect(reads.mock.calls.some(([target]) => target === file)).toBe(false)
      await realSave(run, save)
      await deliver(run, 1, save, { output: "done" })
      expect(writeResults(run.writes)[0].success.path).toBe(file)
      expect(fs.readFileSync(file)).toEqual(Buffer.from(PNG_A))
    } finally { reads.mockRestore() }
  })

  it.each([false, true])("cleans up only the failed creation (replaced: %p)", async replaced => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_A), ended()])
    const save = await nextSave(run)
    const target = path.join(run.assets, "cvs.png")
    const write = fs.writeFileSync
    const fault = spyOn(fs, "writeFileSync").mockImplementationOnce(fd => {
      write(fd, PNG_A.slice(0, 3))
      if (replaced) {
        fs.renameSync(target, `${target}.partial`)
        write(target, PNG_B)
      }
      throw new Error("disk full")
    })
    try { await expect(realSave(run, save)).rejects.toThrow("disk full") } finally { fault.mockRestore() }
    await deliver(run, 1, save, { output: "disk full", error: "disk full" })
    expect(writeResults(run.writes)[0].error).toBeDefined()
    if (replaced) expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_B))
    else expect(fs.existsSync(target)).toBe(false)
  })

  it("keeps two same-named generated images, each reported where it was saved", async () => {
    const run = imageRun([
      generateImageStarted("gen-1"), imageWrite(1, PNG_A), completed("gen-1"),
      generateImageStarted("gen-2"), imageWrite(2, PNG_B), completed("gen-2"), ended(),
    ])
    const first = await nextSave(run)
    await deliver(run, 1, first, { output: (await realSave(run, first)).output })
    const second = await nextSave(run)
    await deliver(run, 2, second, { output: (await realSave(run, second)).output })
    const target = path.join(run.assets, "cvs.png")
    const beside = path.join(run.assets, besideName(PNG_B))
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
    expect(fs.readFileSync(beside)).toEqual(Buffer.from(PNG_B))
    expect(writeResults(run.writes)).toMatchObject([
      { success: { path: target, file_size: PNG_A.length } },
      { success: { path: beside, file_size: PNG_B.length } },
    ])
  })

  it("saves a generated image beside a different file of its name, leaving that file alone", async () => {
    const run = imageRun([generateImageStarted("gen-1"), imageWrite(1, PNG_B), ended()])
    const target = path.join(run.assets, "cvs.png")
    fs.mkdirSync(run.assets, { recursive: true })
    fs.writeFileSync(target, PNG_A)
    const save = await nextSave(run)
    await deliver(run, 1, save, { output: (await realSave(run, save)).output })
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
    expect(writeResults(run.writes)).toMatchObject([
      { success: { path: path.join(run.assets, besideName(PNG_B)), file_size: PNG_B.length } },
    ])
  })

  it("asks again for a new name when another writer takes its name during the permission wait, and keeps the Run resumable", async () => {
    const resume = Uint8Array.of(10, 2, 9, 8)
    const run = imageRun([generateImageStarted("gen-1"), imageWrite(1, PNG_B), completed("gen-1"), checkpoint(resume), ended()])
    const target = path.join(run.assets, "cvs.png")
    const save = await nextSave(run)
    const edits: string[] = []
    await realSave(run, save, async ({ permission, patterns }) => {
      if (permission !== "edit") return
      edits.push(path.basename(patterns[0]!))
      if (edits.length === 1) {
        fs.mkdirSync(run.assets, { recursive: true })
        fs.writeFileSync(target, PNG_A)
      }
    })
    expect(edits).toEqual(["cvs.png", besideName(PNG_B)])
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
    // The host's text names no path: the reported file is the one actually written.
    await deliver(run, 1, save, { output: "done" })
    expect(writeResults(run.writes)).toMatchObject([
      { success: { path: path.join(run.assets, besideName(PNG_B)), file_size: PNG_B.length } },
    ])
    expect(fs.readFileSync(path.join(run.assets, besideName(PNG_B)))).toEqual(Buffer.from(PNG_B))
    await pump(run.session, collect().controller, ids)
    expect(run.session.unacknowledgedHostResults).toEqual([])
    expect(run.session.resumeCheckpoint).toEqual(resume)
  })

  it("writes nothing when the new name's permission is refused after another writer took the first", async () => {
    const run = imageRun([generateImageStarted("gen-1"), imageWrite(1, PNG_B), ended()])
    const target = path.join(run.assets, "cvs.png")
    const save = await nextSave(run)
    let edits = 0
    const error = await realSave(run, save, async ({ permission }) => {
      if (permission !== "edit") return
      if (++edits === 1) {
        fs.mkdirSync(run.assets, { recursive: true })
        fs.writeFileSync(target, PNG_A)
      } else {
        throw new Error("rejected by the user")
      }
    }).then(() => undefined, (failure: Error) => failure.message)
    expect(error).toBe(`${IMAGE_PERMISSION_DENIED_PREFIX} rejected by the user`)
    await deliver(run, 1, save, { output: error!, error })
    const directory = run.assets
    expect(writeResults(run.writes)).toMatchObject([{ permission_denied: {
      path: path.join(directory, besideName(PNG_B)), directory, operation: "write", error: "rejected by the user",
    } }])
    expect(writeResults(run.writes)[0].success).toBeUndefined()
    expect(fs.readdirSync(run.assets)).toEqual(["cvs.png"])
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_A))
  })

  it.each(["permission_denied", "rejected"] as const)("reports the renamed target on native %s", async refusal => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_B), ended()])
    fs.mkdirSync(run.assets, { recursive: true })
    const directory = fs.realpathSync(run.assets)
    const original = path.join(directory, "cvs.png")
    const alternative = path.join(directory, besideName(PNG_B))
    fs.writeFileSync(original, PNG_A)
    const save = await nextSave(run)
    const denied = new Error("host declined")
    const edits: string[] = []
    let execute!: ToolDefinition["execute"]
    registerCursorImageSaveTool({ add(tool) { execute = tool.execute } }, {
      session: { get: async () => ({ location: { directory: run.workspace } }) },
      permission: { assert: async ({ action, metadata }: { action: string; metadata: { filepath: string } }) => {
        if (action !== "edit") return
        edits.push(metadata.filepath)
        if (edits.length === 2) throw denied
      } },
    } as unknown as PluginContext)
    await expect(execute(JSON.parse(save.input), {
      sessionID: HOST_SESSION, id: save.toolCallId, agent: "build", messageID: "m", progress: async () => {},
    })).rejects.toBe(denied)
    expect(edits).toEqual([original, alternative])
    expect(run.session.pending.get(1)?.resultMetadata?.destination).toEqual({})
    await deliver(run, 1, save, { output: denied.message, error: denied.message, refusal })
    const results = writeResults(run.writes)
    expect(results).toHaveLength(1)
    expect(results[0].success).toBeUndefined()
    // The prompt shows the resolved file; Cursor gets the path in its own form.
    const reported = path.join(run.assets, besideName(PNG_B))
    expect(results[0][refusal]).toMatchObject(refusal === "permission_denied"
      ? { path: reported, directory: run.assets, operation: "write", error: denied.message }
      : { path: reported, reason: denied.message })
    expect(fs.readdirSync(directory)).toEqual(["cvs.png"])
    expect(fs.readFileSync(original)).toEqual(Buffer.from(PNG_A))
  })

  it.each([1, 2])("keeps the last attempted name for a delayed write failure after %i collision(s)", async collisions => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_B), ended()])
    fs.mkdirSync(run.assets, { recursive: true })
    const directory = fs.realpathSync(run.assets)
    const original = path.join(directory, "cvs.png")
    const first = path.join(directory, besideName(PNG_B))
    const last = collisions === 1 ? first : first.replace(/\.png$/, "-2.png")
    fs.writeFileSync(original, PNG_A)
    const save = await nextSave(run)
    const pending = run.session.pending.get(1)!
    pending.resultMetadata = { ...pending.resultMetadata }
    const edits: string[] = []
    const writes = spyOn(fs, "writeFileSync")
    try {
      await expect(realSave(run, save, async ({ permission, patterns }) => {
        if (permission !== "edit") return
        const target = path.resolve(fs.realpathSync(run.workspace), patterns[0]!)
        expect(pending.resultMetadata?.destination).toEqual({})
        edits.push(target)
        if (collisions === 2 && target === first) fs.writeFileSync(first, PNG_A, { flag: "wx" })
        if (target === last) writes.mockImplementationOnce(() => { throw new Error("disk full") })
      })).rejects.toThrow("disk full")
    } finally { writes.mockRestore() }
    expect(edits).toEqual(collisions === 1 ? [original, last] : [original, first, last])
    expect(pending.resultMetadata?.destination).toEqual({})
    expect(fs.readFileSync(original)).toEqual(Buffer.from(PNG_A))
    if (collisions === 2) expect(fs.readFileSync(first)).toEqual(Buffer.from(PNG_A))
    expect(fs.existsSync(last)).toBe(false)
    // A later save must not redirect this exec's failure receipt.
    const id = stageCursorImage({
      path: path.join(run.workspace, "other.png"), data: PNG_A, mime: "image/png", keepExisting: true,
      attempted: {}, destination: {},
    })
    await executeCursorImageSave({ image_id: id }, { worktree: run.workspace, directory: run.workspace, ask: null })
    await deliver(run, 1, save, { output: "disk full", error: "disk full" })
    expect(writeResults(run.writes)).toMatchObject([{ error: { path: path.join(run.assets, path.basename(last)), error: "disk full" } }])
    expect(writeResults(run.writes)[0].success).toBeUndefined()
  })

  it.each(["interrupted", "rejected", "unconfirmed"] as const)("never treats an attempted path as saved (%s)", async outcome => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_B), ended()])
    fs.mkdirSync(run.assets, { recursive: true })
    const directory = fs.realpathSync(run.assets)
    const original = path.join(directory, "cvs.png")
    const alternative = path.join(directory, besideName(PNG_B))
    fs.writeFileSync(original, PNG_A)
    const save = await nextSave(run)
    let gates = 0
    await expect(realSave(run, save, async ({ permission }) => {
      if (permission === "external_directory" && ++gates === 2) throw new Error("gate closed")
    })).rejects.toThrow("gate closed")
    expect(run.session.pending.get(1)?.resultMetadata?.destination).toEqual({})
    // As OpenCode reports them: an interrupted or rejected call is an error.
    await deliver(run, 1, save, outcome === "unconfirmed" ? { output: "done" } : {
      output: "stopped", error: "stopped", interrupted: outcome === "interrupted",
      refusal: outcome === "rejected" ? "rejected" : undefined })
    const results = writeResults(run.writes)
    expect(results).toHaveLength(1)
    expect(results[0].success).toBeUndefined()
    expect(results[0][outcome === "rejected" ? "rejected" : "error"].path).toBe(path.join(run.assets, besideName(PNG_B)))
    expect(fs.existsSync(alternative)).toBe(false)
    expect(fs.readFileSync(original)).toEqual(Buffer.from(PNG_A))
  })

  it("uses the staged path when the host refuses before the saver runs", async () => {
    const run = imageRun([generateImageStarted("one"), imageWrite(1, PNG_B), ended()])
    const save = await nextSave(run)
    await deliver(run, 1, save, { output: "denied", error: "denied", refusal: "permission_denied" })
    expect(writeResults(run.writes)).toMatchObject([{ permission_denied: {
      path: path.join(run.assets, "cvs.png"), directory: run.assets, operation: "write", error: "denied",
    } }])
  })

  it("keeps the ordinary path: a free name, one permission pair and one result", async () => {
    const run = imageRun([generateImageStarted("gen-1"), imageWrite(1, PNG_B), ended()])
    const save = await nextSave(run)
    const asked: string[] = []
    await deliver(run, 1, save, { output: (await realSave(run, save, async ({ permission }) => { asked.push(permission) })).output })
    expect(asked).toEqual(["external_directory", "edit"])
    expect(fs.readdirSync(run.assets)).toEqual(["cvs.png"])
    expect(writeResults(run.writes)).toMatchObject([{ success: { path: path.join(run.assets, "cvs.png"), file_size: PNG_B.length } }])
  })

  it("leaves an explicit image write's overwrite alone", async () => {
    const workspace = tempDir()
    const target = path.join(workspace, "explicit.png")
    fs.writeFileSync(target, PNG_A)
    const run = imageRun([frame({ exec_server_message: { id: 1, write_args: {
      path: target, file_bytes: PNG_B, tool_call_id: "model-write",
    } } }), ended()], [], "input-image-run", workspace)
    const save = await nextSave(run)
    await deliver(run, 1, save, { output: (await realSave(run, save)).output })
    expect(fs.readFileSync(target)).toEqual(Buffer.from(PNG_B))
    expect(writeResults(run.writes)).toMatchObject([{ success: { path: target, file_size: PNG_B.length } }])
  })
})

describe("distinctImagePath", () => {
  const hash = imageContentHash(PNG_B)
  const hashedName = `cvs-${hash.slice(0, 12)}.png`

  it("moves aside from a different image whose save is waiting for permission", () => {
    const target = path.join(tempDir(), "cvs.png")
    const first = stageCursorImage({ path: target, mime: "image/png", data: PNG_A })
    expect(takePendingCursorImage(first)).toBeDefined()
    expect(distinctImagePath(target, PNG_B, hash)).toBe(path.join(path.dirname(target), hashedName))
    finishCursorImageSave(first)
    expect(distinctImagePath(target, PNG_B, hash)).toBe(target)
  })

  it.each(["declined", "approved"] as const)("keeps the name reserved until a save is %s", async (outcome) => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    const first = stageCursorImage({ path: target, projectDir: dir, mime: "image/png", data: PNG_A })
    let answer: (approved: boolean) => void = () => {}
    const asked = new Promise<boolean>((resolve) => { answer = resolve })
    const save = executeCursorImageSave({ image_id: first }, {
      worktree: dir, directory: dir,
      ask: async () => { if (!await asked) throw new Error("rejected") },
    }).catch((error: unknown) => error)
    await Promise.resolve()
    expect(distinctImagePath(target, PNG_B, hash)).toBe(path.join(dir, hashedName))
    answer(outcome === "approved")
    await save
    // A declined save leaves the name free; an approved one leaves the first image there.
    expect(distinctImagePath(target, PNG_B, hash)).toBe(outcome === "approved" ? path.join(dir, hashedName) : target)
  })

  it("refuses rather than overwrite when every name beside a taken one is taken", () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    fs.writeFileSync(target, PNG_A)
    for (let n = 1; n <= 100; n++) {
      fs.writeFileSync(path.join(dir, `cvs-${hash.slice(0, 12)}${n === 1 ? "" : `-${n}`}.png`), `unrelated ${n}`)
    }
    expect(() => distinctImagePath(target, PNG_B, hash)).toThrow("nothing was overwritten")
  })

  it("checks the name beside a taken one too, and never overwrites another file there", () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    fs.writeFileSync(target, PNG_A)
    fs.writeFileSync(path.join(dir, hashedName), "an unrelated file")
    const next = path.join(dir, `cvs-${hash.slice(0, 12)}-2.png`)
    expect(distinctImagePath(target, PNG_B, hash)).toBe(next)
    fs.writeFileSync(next, PNG_B)
    expect(distinctImagePath(target, PNG_B, hash)).toBe(next)
  })

  it("keeps a free target or one already holding the same bytes", () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    expect(distinctImagePath(target, PNG_B, hash)).toBe(target)
    fs.writeFileSync(target, PNG_B)
    expect(distinctImagePath(target, PNG_B, hash)).toBe(target)
  })

  it("moves aside from other bytes on disk, a link, or a directory", () => {
    const dir = tempDir()
    const target = path.join(dir, "cvs.png")
    fs.writeFileSync(target, PNG_A)
    expect(distinctImagePath(target, PNG_B, hash)).toBe(path.join(dir, hashedName))
    fs.rmSync(target)
    if (canSymlinkFiles) {
      fs.writeFileSync(path.join(dir, "real.png"), PNG_B)
      fs.symlinkSync(path.join(dir, "real.png"), target)
      expect(distinctImagePath(target, PNG_B, hash)).toBe(path.join(dir, hashedName))
      fs.rmSync(target)
    }
    fs.mkdirSync(target)
    expect(distinctImagePath(target, PNG_B, hash)).toBe(path.join(dir, hashedName))
  })

  it.skipIf(process.getuid?.() === 0)("moves aside from a same-size file it cannot read", () => {
    const target = path.join(tempDir(), "cvs.png")
    fs.writeFileSync(target, PNG_A, { mode: 0o000 })
    expect(distinctImagePath(target, PNG_B, hash)).toBe(path.join(path.dirname(target), hashedName))
  })

  it("moves aside from a different image staged for the same name and not yet saved", () => {
    const target = path.join(tempDir(), "cvs.png")
    stageCursorImage({ path: target, mime: "image/png", data: PNG_A })
    expect(distinctImagePath(target, PNG_B, hash)).toBe(path.join(path.dirname(target), hashedName))
    expect(distinctImagePath(target, PNG_A, imageContentHash(PNG_A))).toBe(target)
  })

  it("keeps an extensionless name readable", () => {
    const target = path.join(tempDir(), "cvs")
    fs.writeFileSync(target, PNG_A)
    expect(distinctImagePath(target, PNG_B, hash)).toBe(`${target}-${hash.slice(0, 12)}`)
  })
})

describe("runHasHistoryImage", () => {
  it("finds held, checkpointed and sent images", () => {
    const run = runHistoryImages(new Set(["held"]))
    run.checkpointed.push("checkpointed")
    noteHistoryImagesSent(run, ["sent"], 0)
    expect(["held", "checkpointed", "sent", "other"].map((hash) => runHasHistoryImage(run, hash)))
      .toEqual([true, true, true, false])
  })
})
