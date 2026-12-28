import { getMessageTypes } from "../src/protocol/messages.js"
import { inspectConversationBlobGraph, setConversationBlob, clearConversationBlobs } from "../src/protocol/blob-store.js"
import { extractCursorPromptImages, imageContentHash } from "../src/image-input.js"
import { describe, expect, it } from "bun:test"
import { readFileSync, realpathSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { withTempHostCache } from "./host-cache.js"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { attachmentLimits, USER_ATTACHMENTS } from "../src/attachment-limits.js"
import { MEDIA_REJECTION_PREFIX, MAX_INLINE_VIDEO_BYTES, VIDEO_OPTION, nativeAccess, nativeSelection,
  parseNativeMedia, readPdfPart, readVideoPart, restoreSelectedVideos } from "../src/native-media.js"
import { encodedVideoHashes, videoReceipt } from "../src/protocol/video-receipt.js"
import protobuf from "protobufjs"
import { modelsToCatalogModelMap } from "../src/opencode2/catalog.js"
import { selectTurnVideos } from "../src/opencode2/native-video.js"
import { admitAttachments, includeAttachments } from "../src/opencode2/attachment-input.js"
import type { PluginContext, SessionContext, SessionPrompt } from "../src/opencode2/types.js"
import { collectReachableConversationBlobIds } from "../src/protocol/blob-reachability.js"
import { readAllFields } from "../src/protocol/struct.js"
import { buildRunRequest } from "../src/protocol/request.js"

const fixture = JSON.parse(readFileSync(new URL("./fixtures/grok-build-media.vendor.json", import.meta.url), "utf8"))
const vector = (key: string) => Buffer.from(fixture[key], "hex")
const pdf = Buffer.from("%PDF-1.4\n%%EOF\n")
const mp4 = vector("mp4Shape")
const videoModel = "gemini-3.1-pro"
const pdfModel = "gpt-6.3-astra"
const config = parseNativeMedia({ pdfModels: [pdfModel, videoModel], videoModels: [videoModel],
  originalImages: true })!
const access = nativeAccess(config, videoModel)
const video = { type: "file", filename: "a.mp4", data: mp4, mediaType: "video/mp4" } as const
const document = { type: "file", filename: "../a.pdf", data: pdf, mediaType: "application/pdf" } as const
const field = (wire: Uint8Array, ...tags: number[]) => tags.reduce((bytes, tag) => {
  const value = readAllFields(bytes).find(f => f.fn === tag && f.wt === 2)?.bytes
  if (!value) throw new Error(`Missing length-delimited field ${tag}`)
  return value
}, wire)

const event = (messages: SessionContext["messages"]): SessionContext => ({
  model: { providerID: "cursor", id: videoModel }, system: [], sessionID: "s", agent: "build", messages, tools: {},
})

describe("native attachments", () => {
  it("matches the independent field numbers, names, scalar types and lists", () => {
    const scalars: Record<string, string> = { 1: "double", 2: "float", 8: "bool", 9: "string", 12: "bytes", 13: "uint32" }
    for (const declaration of fixture.definitions as string[]) {
      const [message, ...fields] = declaration.split("|")
      const type = getMessageTypes().lookupType(message!)
      for (const clause of fields) {
        const [id, name, kind] = clause.split(" ")
        const actual = type.fieldsById[Number(id)]!
        expect(actual.name).toBe(name)
        expect(actual.repeated).toBe(kind!.endsWith("*"))
        if (!kind!.startsWith("#")) expect(actual.type).toBe(scalars[kind!.replace(/[?*]$/, "")])
      }
    }
  })

  it("keeps WebM bytes and validates the per-video sampling hint", () => {
    const data = Buffer.from("1a45dfa3874282847765626d", "hex")
    const file = { ...video, mediaType: "video/webm", data }
    const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [file] }]
    const select = (fps?: unknown) => nativeSelection(prompt, access, attachmentLimits(), fps).videos[0]!
    expect(select().data).toEqual(data)
    expect(select().fps).toBeUndefined()
    for (const fps of [0.25, 2, 20]) expect(select(fps).fps).toBe(fps)
    for (const fps of [0, 21, NaN, "2"]) expect(() => select(fps)).toThrow("videoFps")
    expect(() => nativeSelection(prompt, nativeAccess(config, pdfModel))).toThrow()
    expect(() => nativeSelection([{ role: "user", content: [document] }], nativeAccess(undefined, pdfModel))).toThrow()
  })

  it("retains a retry and drops only a proven local rejection before a new user message", async () => {
    const metadata = { [USER_ATTACHMENTS]: { session: "s", message: "before", rejection: "bad video" } }
    const before = { id: "before", role: "user", metadata, content: [] }
    const next = { id: "next", role: "user", content: [] }
    const ctx = (error: string) => ({ session: { context: async () => [
      { type: "user", id: "before" }, { type: "idle", outcome: "failed", error },
      { type: "user", id: "next" },
    ] } }) as unknown as PluginContext
    const call = (e: SessionContext, error: string) => includeAttachments(ctx(error), e, config, videoModel, attachmentLimits())
    await expect(call(event([before]), MEDIA_REJECTION_PREFIX)).rejects.toThrow("bad video")
    await expect(call(event([before, next]), "offline")).rejects.toThrow("bad video")
    const fresh = event([before, next])
    await call(fresh, MEDIA_REJECTION_PREFIX + "bad video")
    expect(fresh.messages).toEqual([next])
  })

  it("requires explicit wire patterns and applies them equally to every model family", () => {
    const models = [{ id: videoModel, variants: [] }]
    expect(modelsToCatalogModelMap(models)[videoModel]?.capabilities.input).toEqual(["text", "image"])
    expect(modelsToCatalogModelMap(models, config)[videoModel]?.capabilities.input).toEqual(["text", "image", "video", "pdf"])
    expect(parseNativeMedia(undefined)).toBeUndefined()
    expect(parseNativeMedia(false)).toBeUndefined()
    expect(parseNativeMedia({ videoModels: ["*", "bad**"] })).toBeUndefined()
    const other = parseNativeMedia({ videoModels: ["configured-*"] })
    const model = { id: "configured-video", variants: [] }
    expect(modelsToCatalogModelMap([model], other)[model.id]?.capabilities.input).toContain("video")
    expect(nativeAccess(other, model.id).video).toBe(true)
    expect(nativeAccess(other, videoModel).video).toBe(false)
    expect(nativeAccess(config, pdfModel)).toEqual({ pdf: true, video: false })
    expect(nativeAccess(config, videoModel)).toEqual({ pdf: true, video: true })
  })

  it("checks the encoded video bytes, FPS and the exact returned user turn", () => {
    const clip = { filename: "v.mp4", mimeType: "video/mp4" as const, data: Buffer.from("original"), fps: 2 }
    const clips = [clip, { ...clip, data: Buffer.from("second") }]
    const request = buildRunRequest({ modelId: "gemini-4-neon", text: "look", conversationId: "c", messageId: "m",
      selection: { videos: clips, documents: [], bytes: 14 } })
    const hashes = encodedVideoHashes(request, clips)
    expect(hashes).toHaveLength(2)
    expect(encodedVideoHashes(request, [clips[1]!, clip])).toEqual([])
    expect(encodedVideoHashes(request, [{ ...clip, fps: 3 }, clips[1]!])).toEqual([])
    expect(encodedVideoHashes(request, [clip])).toEqual([])
    const field = (id: number, bytes: Uint8Array | string) =>
      protobuf.Writer.create().uint32(id * 8 + 2).bytes(Buffer.from(bytes)).finish()
    const cat = Buffer.concat
    const checkpoint = field(8, "turn")
    const blobs = new Map<string, Uint8Array>([
      ["turn", field(1, field(1, "user"))],
      ["user", cat([field(2, "m"), field(3, cat([field(23, field(1, "video")), field(23, field(8, "second"))]))])],
      ["video", clip.data],
    ])
    const get = (id: Uint8Array) => blobs.get(Buffer.from(id).toString())
    expect(videoReceipt(checkpoint, "m", hashes, get)).toBe(true)
    expect(videoReceipt(checkpoint, "other", hashes, get)).toBe(false)
    expect(videoReceipt(checkpoint, "m", hashes.slice().reverse(), get)).toBe(false)
    expect(videoReceipt(cat([checkpoint, field(8, "other")]), "m", hashes, get)).toBe(false)
    const own = new Map(["note", "steer"].map(id => [id, imageContentHash(Buffer.from("text-" + id))]))
    const later = (id: string) => {
      blobs.set(id, field(1, field(1, "message-" + id)))
      blobs.set("message-" + id, cat([field(1, "text-" + id), field(2, id)]))
      return field(8, id)
    }
    const followed = cat([checkpoint, later("note"), later("steer")])
    expect(videoReceipt(followed, "m", hashes, get, own)).toBe(true)
    expect(videoReceipt(followed, "m", hashes, get)).toBe(false)
    expect(videoReceipt(cat([checkpoint, later("other"), later("steer")]), "m", hashes, get, own)).toBe(false)
    expect(videoReceipt(cat([followed, later("steer")]), "m", hashes, get, own)).toBe(false)
    expect(videoReceipt(cat([followed, field(8, "missing")]), "m", hashes, get, own)).toBe(false)
    // ConversationTurnStructure.turn selects either agent (#1) or shell (#2).
    // AgentConversationTurnStructure.user_message_id (#10) is optional.
    const agent = (id: string) => field(1, cat([field(1, "message-steer"), field(10, id)]))
    const shell = field(2, field(1, "command"))
    const checkSteer = (turn: Uint8Array) => {
      blobs.set("steer", turn)
      return videoReceipt(followed, "m", hashes, get, own)
    }
    expect(checkSteer(cat([agent("steer"), shell]))).toBe(false)
    expect(checkSteer(cat([shell, agent("steer")]))).toBe(false)
    expect(checkSteer(shell)).toBe(false)
    expect(checkSteer(field(1, Uint8Array.of(0xff)))).toBe(false)
    expect(checkSteer(field(1, cat([field(1, "message-steer"), field(1, "message-steer")])))).toBe(false)
    expect(checkSteer(field(1, cat([field(1, "message-steer"), field(10, "steer"), field(10, "steer")])))).toBe(false)
    expect(checkSteer(agent("foreign"))).toBe(false)
    expect(checkSteer(agent("steer"))).toBe(true)
    const note = blobs.get("message-note")!
    for (const invalid of [field(2, "note"), cat([field(1, "changed"), field(2, "note")]),
      cat([note, field(1, "text-note")]), cat([note, field(3, field(23, field(8, "another video")))])]) {
      blobs.set("message-note", invalid)
      expect(videoReceipt(followed, "m", hashes, get, own)).toBe(false)
    }
    // The recorded steer flag and timestamps (#24–26) are metadata.
    blobs.set("message-note", cat([note, Buffer.from("c00101c80101d00102", "hex")]))
    expect(videoReceipt(followed, "m", hashes, get, own)).toBe(true)
    blobs.set("video", Buffer.from("changed"))
    expect(videoReceipt(followed, "m", hashes, get, own)).toBe(false)
    expect(videoReceipt(checkpoint, "m", hashes, get)).toBe(false)
    blobs.delete("video")
    expect(videoReceipt(checkpoint, "m", hashes, get)).toBe(false)
  })

  it("verifies inline blob data and never confirms a superseded video oneof", () => {
    const field = (tag: number, data: Uint8Array | string) =>
      protobuf.Writer.create().uint32(tag * 8 + 2).bytes(Buffer.from(data)).finish()
    const clips = nativeSelection([{ role: "user", content: [video] }], access)
    const hashes = encodedVideoHashes(buildRunRequest({ text: "look", selection: clips,
      conversationId: "c", modelId: videoModel }), clips.videos)
    const receipt = (payload: Uint8Array) => {
      const user = Buffer.concat([field(2, "message"), field(3, field(23, payload))])
      const blobs = new Map([["t", field(1, field(1, "u"))], ["u", user], ["v", mp4]])
      return videoReceipt(field(8, "t"), "message", hashes, id => blobs.get(Buffer.from(id).toString()))
    }
    expect(receipt(field(1, mp4))).toBe(true)
    expect(receipt(field(9, field(1, "v")))).toBe(true)
    expect(receipt(field(9, field(2, mp4)))).toBe(false)
    expect(receipt(field(9, Buffer.concat([field(1, "v"), field(2, mp4), field(2, "changed")])))).toBe(false)
    expect(receipt(Buffer.concat([field(8, mp4), field(8, "changed")]))).toBe(false)
    expect(receipt(Buffer.concat([field(8, mp4), field(11, field(1, "url"))]))).toBe(false)
    expect(receipt(field(9, Buffer.concat([field(1, "v"), field(2, "changed")])))).toBe(false)
    expect(receipt(field(9, Buffer.concat([field(1, "new"), field(2, mp4)])))).toBe(true)
  })

  it("keeps original mixed bytes, independent filenames and identities in the current user action", () => {
    const selection = nativeSelection([
      { role: "user", content: [document] }, { role: "assistant", content: [{ type: "text", text: "past" }] },
      { role: "user", content: [document] }, { role: "system", content: "note" },
      { role: "user", content: [video] },
    ], access)
    expect(selection.bytes).toBe(pdf.length + mp4.length)
    const input = { modelId: videoModel, conversationId: "c", text: "inspect", selection,
      images: [{ filename: "i.png", mimeType: "image/png", data: Uint8Array.of(1, 2) }] }
    const selected = field(buildRunRequest(input), 1, 2, 1, 1, 3)
    expect(readAllFields(selected).map(f => f.fn).sort((a, b) => a - b)).toEqual([1, 23, 25])
    expect(Buffer.from(field(selected, 1, 8)).toString("hex")).toBe("0102")
    expect(Buffer.from(field(selected, 25, 8))).toEqual(pdf)
    expect(Buffer.from(field(selected, 25, 3)).toString()).toBe("a.pdf")
    expect(Buffer.from(field(selected, 25, 4)).toString()).toBe("application/pdf")
    expect(Buffer.from(field(selected, 23, 8))).toEqual(mp4)
    expect(Buffer.from(field(selected, 23, 10)).toString()).toBe("a.mp4")
    expect(Buffer.from(field(selected, 23, 7)).toString()).toBe("video/mp4")
    expect(readAllFields(field(selected, 23)).some(f => f.fn === 12 && f.varint !== 0)).toBe(false)
    expect(field(selected, 23, 2)).not.toEqual(field(selected, 25, 2))
    for (const action of ["resume", "summarize"] as const) {
      const wire = Buffer.from(buildRunRequest({ ...input, action }))
      expect(wire.includes(pdf) || wire.includes(mp4)).toBe(false)
    }
  })

  it("follows both attachment reference forms out of the checkpoint", () => {
    const blobs = new Map([["t", Buffer.from("0a030a0175", "hex")], ["u", vector("videoBlobAndDocumentBlob")],
      ["d", pdf], ["v", mp4]])
    const refs = collectReachableConversationBlobIds(Buffer.from("420174", "hex"), key => blobs.get(Buffer.from(key).toString()))
    expect([...refs].sort()).toEqual(["64", "74", "75", "76"])
  })

  it("checks read permission before stat and reports missing files and invalid URIs in context", () =>
    withTempHostCache(async cache => {
      const directory = realpathSync.native(cache)
      const calls: string[] = []
      let denied = true
      const host = { location: { directory },
        permission: { assert: async ({ action }: { action: string }) => {
          calls.push(action)
          if (denied) throw new Error("read denied")
        } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const file = pathToFileURL(path.join(directory, "missing.png")).href
      const opts = { ...config, originalImages: true }
      const limits = attachmentLimits()
      const admit = async (uri: string) => {
        const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
          prompt: { text: "inspect", files: [{ uri }] } }
        await admitAttachments(host, prompt, opts, () => ({ wire: videoModel, limits }))
        expect(prompt.prompt.files).toEqual([])
        expect(prompt.delivery).toBe("queue")
        expect(JSON.stringify(prompt.metadata)).not.toContain("missing.png")
        const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: [] }])
        await expect(includeAttachments(host, turn, opts, videoModel, limits)).rejects.toThrow(MEDIA_REJECTION_PREFIX)
      }
      await expect(admit(file)).rejects.toThrow("read denied")
      denied = false
      await admit(file)
      await admit(file.replace("missing", "invalid%2Fmissing"))
      expect(calls).toEqual(["read", "read"])
    }))

  it("preserves queued images in user order, including intentional repeats", async () => {
    const user = (n: number) => ({ role: "user", content: [
      { type: "file", mediaType: "image/png", data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, n]) },
    ] })
    const last = user(2)
    const sent = await extractCursorPromptImages([user(1), user(1), last], last, { liveBatchStart: 0 })
    expect(sent.images.map(image => image.data.at(-1))).toEqual([1, 1, 2])
  })

  it.each(["claude-opus-5-6", "future-provider-model"])("forwards three Desktop PNGs for %s", wire =>
    withTempHostCache(async cache => {
      const directory = realpathSync.native(cache)
      const id = wire + "-1m"
      const opts = { ...config, originalImages: true }
      const limits = attachmentLimits()
      const images = [1, 2, 3].map(n => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, n]))
      const attachments = images.map((bytes, i) => {
        const name = i + ".png"
        const file = path.join(directory, name)
        writeFileSync(file, bytes)
        return { path: file, name, mime: "image/png" }
      })
      const actions: string[] = []
      const host = { location: { directory },
        permission: { assert: async ({ action }: { action: string }) => { actions.push(action) } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id } }) },
      } as unknown as PluginContext
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "queue",
        prompt: { text: attachments.map(a => "Attached file: `" + a.path + "`").join("\n") },
        metadata: { model: { providerID: "cursor", modelID: id, variant: "xhigh" }, attachments } }
      await admitAttachments(host, prompt, opts, () => ({ wire, limits }))
      const active = event([{ role: "user", id: "m", metadata: prompt.metadata,
        content: [{ type: "text", text: prompt.prompt.text }] }])
      active.model.id = id
      await includeAttachments(host, active, opts, wire, limits)
      expect(actions).toEqual(Array(6).fill("read"))
      selectTurnVideos(active, wire, limits, false, false)
      const lowered = restoreSelectedVideos({ prompt: active.messages,
        providerOptions: { cursor: JSON.parse(JSON.stringify(active.options)) } }, wire, opts)
      const first = lowered.prompt[0]
      if (first?.role !== "user") throw new Error("Expected user message")
      expect(first.content.filter(p => p.type === "file")).toEqual(images.map((bytes, i) =>
        ({ type: "file", mediaType: "image/png", filename: i + ".png", data: bytes.toString("base64") })))
      const sent = await extractCursorPromptImages(lowered.prompt, first)
      const request = buildRunRequest({ modelId: wire, conversationId: "s", text: "inspect", images: sent.images })
      const selection = field(request, 1, 2, 1, 1, 3)
      expect(readAllFields(selection).filter(f => f.fn === 1).map(f => Buffer.from(field(f.bytes!, 8)))).toEqual(images)
    }))

  it("rechecks queued image opt-in and reports a removed file as a local rejection", () =>
    withTempHostCache(async cache => {
      const directory = realpathSync.native(cache)
      const file = path.join(directory, "selected.png")
      writeFileSync(file, Buffer.from("89504e470d0a1a0a", "hex"))
      const host = { location: { directory }, permission: { assert: async () => {} },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const request: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "queue",
        prompt: { text: "inspect", files: [{ uri: pathToFileURL(file).href }] } }
      await admitAttachments(host, request, config, () => ({ wire: videoModel, limits: attachmentLimits() }))
      const turn = () => event([{ role: "user", id: "m", metadata: request.metadata, content: [] }])
      await expect(includeAttachments(host, turn(), { ...config, originalImages: false }, videoModel, attachmentLimits()))
        .rejects.toThrow(MEDIA_REJECTION_PREFIX)
      await expect(includeAttachments(host, turn(), undefined, undefined)).rejects.toThrow("before delivery")
      await expect(includeAttachments(host, turn(), config, undefined)).rejects.toThrow("before delivery")
      unlinkSync(file)
      await expect(includeAttachments(host, turn(), config, videoModel, attachmentLimits())).rejects.toThrow(MEDIA_REJECTION_PREFIX)
    }))

  it("accepts a symlinked workspace root without following a nested link outside it", () =>
    withTempHostCache(async cache => {
      const actual = realpathSync.native(cache)
      const directory = path.join(actual, "alias")
      symlinkSync(actual, directory, "junction")
      const file = path.join(directory, "selected.png")
      writeFileSync(file, Buffer.from("89504e470d0a1a0a", "hex"))
      const host = { location: { directory }, permission: { assert: async () => {} },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const admit = async (target: string) => {
        const request: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "queue",
          prompt: { text: "inspect", files: [{ uri: pathToFileURL(target).href }] } }
        await admitAttachments(host, request, config, () => ({ wire: videoModel, limits: attachmentLimits() }))
        const turn = event([{ role: "user", id: "m", metadata: request.metadata, content: [] }])
        await includeAttachments(host, turn, config, videoModel, attachmentLimits())
        return turn.messages[0]?.content
      }
      expect(await admit(file)).toMatchObject([{ filename: "selected.png" }])
      symlinkSync(path.dirname(actual), path.join(directory, "outside"), "junction")
      await expect(admit(path.join(directory, "outside", path.basename(actual), "selected.png"))).rejects.toThrow(MEDIA_REJECTION_PREFIX)
    }))

  it("checks the exact host resource for an external file and leaves a rejected batch intact", () =>
    withTempHostCache(async cache => {
      const root = realpathSync.native(cache)
      const name = process.platform === "win32" ? "image.png" : "one\\two.png"
      const file = path.join(root, name)
      writeFileSync(file, Buffer.from("89504e470d0a1a0a", "hex"))
      const resources: string[] = []
      const host = { location: { directory: path.join(root, "project") },
        permission: { assert: async (input: { resources: string[] }) => { resources.push(...input.resources) } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const request: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "queue",
        prompt: { text: "inspect", files: [{ uri: pathToFileURL(file).href }] } }
      await admitAttachments(host, request, config, () => ({ wire: videoModel, limits: attachmentLimits() }))
      const first = { role: "user", id: "m", metadata: request.metadata, content: [] }
      const second = { role: "user", id: "n", metadata: {
        [USER_ATTACHMENTS]: { session: "s", message: "n", rejection: "too large" },
      }, content: [] }
      const batch = event([first, second])
      await expect(includeAttachments(host, batch, config, videoModel, attachmentLimits())).rejects.toThrow("too large")
      const permit = [path.join(root, "*"), file].map(value => value.split(path.sep).join("/"))
      expect(resources).toEqual([...permit, ...permit])
      expect(first.content).toEqual([])
      const retry = event([first])
      await includeAttachments(host, retry, config, videoModel, attachmentLimits())
      expect(retry.messages[0]?.content).toHaveLength(1)
    }))

  it("leaves a queued turn untouched when external access is revoked before delivery", () =>
    withTempHostCache(async cache => {
      const directory = realpathSync.native(cache)
      const file = path.join(directory, "external.png")
      writeFileSync(file, Buffer.from("89504e470d0a1a0a", "hex"))
      const actions: string[] = []
      let revoked = false
      const host = { location: { directory: path.join(directory, "workspace") },
        permission: { assert: async ({ action }: { action: string }) => {
          actions.push(action)
          if (revoked) throw new Error("External access revoked")
        } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
        prompt: { text: "inspect", files: [{ uri: pathToFileURL(file).href }] } }
      const limits = attachmentLimits()
      await admitAttachments(host, prompt, config, () => ({ wire: videoModel, limits }))
      expect(prompt.delivery).toBe("queue")
      revoked = true
      const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: [{ type: "text", text: "inspect" }] }])
      await expect(includeAttachments(host, turn, config, videoModel, limits)).rejects.toThrow("External access revoked")
      expect(actions).toEqual(["external_directory", "read", "external_directory"])
      expect(turn.messages[0]?.content).toEqual([{ type: "text", text: "inspect" }])
      expect(turn.options).toBeUndefined()
    }))

  it.each([true, false])("authorizes the desktop clip twice and forwards it once (explicit model: %p)", explicit =>
    withTempHostCache(async cache => {
      const directory = realpathSync.native(cache)
      const file = path.join(directory, "clip.mp4")
      writeFileSync(file, mp4)
      const actions: string[] = []
      const host = { location: { directory },
        permission: { assert: async ({ action }: { action: string }) => { actions.push(action) } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
        prompt: { text: "Attached file: `" + file + "`", files: [{ uri: pathToFileURL(file).href }] },
        metadata: { ...(explicit ? { model: { providerID: "cursor", modelID: videoModel } } : {}),
          attachments: [{ path: file, name: "clip.mp4", mime: "application/octet-stream" }] } }
      const limits = attachmentLimits()
      const wrong = { ...prompt, metadata: { ...prompt.metadata, model: { providerID: "other", modelID: videoModel } },
        prompt: { text: prompt.prompt.text } }
      await admitAttachments(host, wrong, config, () => ({ wire: videoModel, limits }))
      expect(wrong.delivery).toBe("steer")
      expect(actions).toEqual([])
      await admitAttachments(host, prompt, config, () => ({ wire: videoModel, limits }))
      expect(prompt.delivery).toBe("queue")
      expect(prompt.prompt.files).toEqual([])
      const turn = () => event([{ role: "user", id: "m", metadata: prompt.metadata,
        content: [{ type: "text", text: "inspect\n" + prompt.prompt.text }] }])
      const active = turn()
      await includeAttachments(host, active, config, videoModel, limits)
      expect(actions).toEqual(["read", "read"])
      expect(active.messages[0].content[0].text).toBe("inspect\n[Original video attached inline]")
      expect(prompt.prompt.text).toContain(file)
      selectTurnVideos(active, videoModel, limits, true, true)
      const lowered = restoreSelectedVideos({ prompt: active.messages, providerOptions: { cursor: JSON.parse(JSON.stringify(active.options)) } }, videoModel, config)
      const selected = nativeSelection(lowered.prompt, access)
      expect(selected.videos).toHaveLength(1)
      expect(Buffer.from(selected.videos[0]!.data)).toEqual(mp4)
      writeFileSync(file, "changed")
      await expect(includeAttachments(host, turn(), config, videoModel, limits)).rejects.toThrow("changed")
    }))

  it("rejects explicit desktop paths and data URIs before a host can drop unsupported media", async () => {
    const host = { session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: pdfModel } }) } } as unknown as PluginContext
    for (const ext of ["mp4", "mov", "wav", "mkv", "heic"]) {
      const file = path.resolve("clip." + ext)
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
        prompt: { text: "Attached file: `" + file + "`", files: [] },
        metadata: { model: { providerID: "cursor", modelID: pdfModel }, attachments: [{ path: file, name: path.basename(file) }] } }
      const limits = attachmentLimits()
      const target = () => ({ wire: pdfModel, limits })
      const prose = { ...prompt, metadata: {} }
      await admitAttachments(host, prose, config, target)
      expect(prose.delivery).toBe("steer")
      const mention = { ...prompt, metadata: { ...prompt.metadata, attachments: [{ path: file, name: path.basename(file), mentions: [{}] }] } }
      await admitAttachments(host, mention, config, target)
      expect(mention.delivery).toBe("steer")
      await admitAttachments(host, prompt, config, target)
      expect(prompt.delivery).toBe("queue")
      const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: [{ type: "text", text: prompt.prompt.text }] }])
      await expect(includeAttachments(host, turn, config, pdfModel, limits)).rejects.toThrow(MEDIA_REJECTION_PREFIX)
    }
    const audio: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
      prompt: { text: "listen", files: [{ uri: "data:audio/wav;base64,AQID" }] } }
    await admitAttachments(host, audio, config, () => ({ wire: pdfModel, limits: attachmentLimits() }))
    expect(audio.prompt.files).toEqual([])
    expect(audio.metadata?.[USER_ATTACHMENTS]).toMatchObject({ rejection: expect.stringContaining("audio") })
  })

  it("admits labeled composer files and inline data while leaving @ references to the host", () =>
    withTempHostCache(async cache => {
      const directory = realpathSync.native(cache)
      const file = path.join(directory, "clip.mp4")
      writeFileSync(file, mp4)
      const reads: string[] = []
      const host = { location: { directory },
        permission: { assert: async ({ resources }: { resources: string[] }) => { reads.push(...resources) } },
        session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) },
      } as unknown as PluginContext
      const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])
      const text = "[Video 1] [Image 1] [PDF 1] @ref.png"
      const mention = (label: string) => ({ text: label, start: text.indexOf(label), end: text.indexOf(label) + label.length })
      const ref = { uri: pathToFileURL(path.join(directory, "ref.png")).href, mention: mention("@ref.png") }
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer", prompt: { text, files: [
        { uri: pathToFileURL(file).href, mention: mention("[Video 1]") },
        { uri: "data:image/png;base64," + image.toString("base64"), mention: mention("[Image 1]") },
        { uri: "data:application/pdf;base64," + pdf.toString("base64"), mention: mention("[PDF 1]") },
        ref,
      ] } }
      await admitAttachments(host, prompt, config, () => ({ wire: videoModel, limits: attachmentLimits() }))
      expect(prompt.prompt.files).toEqual([ref])
      expect(prompt.delivery).toBe("queue")
      const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: text }])
      await includeAttachments(host, turn, config, videoModel)
      expect(reads).toEqual(["clip.mp4", "clip.mp4"])
      expect(turn.messages[0]?.content).toEqual([{ type: "text", text }, ...[mp4, image, pdf].map(data =>
        expect.objectContaining({ media: expect.objectContaining({ source: { type: "bytes", data } }) }))])
    }))

  it("captures Desktop @filename inline bytes only with original images enabled", async () => {
    const host = { session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) } } as unknown as PluginContext
    const bytes = Buffer.from("89504e470d0a1a0a01", "hex")
    const file = { uri: "data:image/png;base64," + bytes.toString("base64"), name: "shot.png",
      mention: { start: 0, end: 9, text: "@shot.png" } }
    const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
      prompt: { text: "@shot.png inspect", files: [file] } }
    const resolve = () => ({ wire: videoModel, limits: attachmentLimits() })
    await admitAttachments(host, prompt, { ...config, originalImages: false }, resolve)
    expect(prompt.prompt.files).toEqual([file])
    expect(prompt.delivery).toBe("steer")
    await admitAttachments(host, prompt, config, resolve)
    expect(prompt.prompt.files).toEqual([])
    expect(prompt.delivery).toBe("queue")
    const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: prompt.prompt.text }])
    await includeAttachments(host, turn, config, videoModel)
    expect(turn.messages[0]?.content).toEqual([
      { type: "text", text: prompt.prompt.text },
      { type: "media", filename: "shot.png", media: { mediaType: "image/png", source: { type: "bytes", data: bytes } } },
    ])
  })

  it("preserves data URL order around a host-managed image without reading a path", async () => {
    const host = { session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) } } as unknown as PluginContext
    const opts = { ...config, originalImages: false }
    const image = { uri: "data:image/jpeg;base64,/9j/" }
    const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
      prompt: { text: "compare", files: [
        { uri: "data:application/pdf;base64," + pdf.toString("base64"), name: "doc.pdf" },
        image,
        { uri: "data:video/mp4;base64," + mp4.toString("base64"), name: "movie.mp4" },
      ] } }
    await admitAttachments(host, prompt, opts, () => ({ wire: videoModel, limits: attachmentLimits() }))
    expect(prompt.prompt.files).toEqual([image])
    expect(prompt.delivery).toBe("queue")
    const original = { type: "media", filename: "photo.jpg", media: { mediaType: "image/jpeg",
      source: { type: "base64", data: "/9j/" } } }
    const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: [original] }])
    await includeAttachments(host, turn, opts, videoModel, attachmentLimits())
    expect(turn.messages[0]?.content).toEqual([
      expect.objectContaining({ filename: "doc.pdf", media: { mediaType: "application/pdf", source: { type: "bytes", data: pdf } } }),
      original,
      expect.objectContaining({ filename: "movie.mp4", media: { mediaType: "video/mp4", source: { type: "bytes", data: mp4 } } }),
    ])
  })

  it("enforces the absolute byte ceiling on stored descriptors before allocating or reading", async () => {
    const limits = { ...attachmentLimits(), maxAttachmentBytes: 60_000_000 }
    const source = { name: "test.pdf", mime: "application/pdf", size: limits.maxAttachmentBytes, base64: "AQID" }
    const turn = event([{ role: "user", id: "m", content: [], metadata: {
      [USER_ATTACHMENTS]: { session: "s", message: "m", wire: videoModel, sources: [source] },
    } }])
    const host = { session: {} } as unknown as PluginContext
    await expect(includeAttachments(host, turn, config, videoModel, limits)).rejects.toThrow("Invalid attachment size")
  })

  it("checks the declared image format, encoding and budget before sending inline bytes", async () => {
    const host = { session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) } } as unknown as PluginContext
    const send = async (mime: string, data: string, maxAttachmentBytes = 100) => {
      const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
        prompt: { text: "identify", files: [{ uri: "data:image/" + mime + ";base64," + data }] } }
      const limits = { ...attachmentLimits(), maxAttachmentBytes }
      await admitAttachments(host, prompt, config, () => ({ wire: videoModel, limits }))
      const turn = event([{ role: "user", id: "m", metadata: prompt.metadata, content: [] }])
      await includeAttachments(host, turn, config, videoModel, limits)
      return turn.messages[0]?.content
    }
    for (const [mime, hex] of [["jpeg", "ffd8ff"], ["gif", "474946383961"], ["webp", "524946460000000057454250"]] as const) {
      const data = Buffer.from(hex, "hex")
      expect(await send(mime, data.toString("base64"))).toMatchObject([
        { media: { mediaType: "image/" + mime, source: { type: "bytes", data } } },
      ])
    }
    await expect(send("png", "AQID")).rejects.toThrow("format")
    await expect(send("jpeg", "/9j/", 2)).rejects.toThrow("available")
    await expect(send("jpeg", "/9j/!")).rejects.toThrow("encoding")
  })

  it("leaves non-media files to the host and rejects relative Desktop references", async () => {
    const host = { session: { get: async () => ({ id: "s", model: { providerID: "cursor", id: videoModel } }) } } as unknown as PluginContext
    const resolve = () => ({ wire: videoModel, limits: attachmentLimits() })
    const files = [
      { uri: "data:text/plain;base64,YQ==" },
      { uri: pathToFileURL(path.resolve("notes.txt")).href },
      { uri: pathToFileURL(path.resolve("notes.txt")).href.replace("notes", "invalid%2Fnotes") },
    ]
    const prompt: SessionPrompt = { sessionID: "s", messageID: "m", delivery: "steer",
      prompt: { text: "Attached file: `a.mp4`", files: [...files] } }
    await admitAttachments(host, prompt, config, resolve)
    expect(prompt.delivery).toBe("steer")
    expect(prompt.metadata).toBeUndefined()
    prompt.metadata = { attachments: [{ path: "a.mp4", name: "a.mp4" }] }
    await admitAttachments(host, prompt, config, resolve)
    expect(prompt.prompt.files).toEqual(files)
    expect(prompt.metadata[USER_ATTACHMENTS]).toMatchObject({ rejection: expect.stringContaining("regular local file") })
  })

  it("checks extended MP4 box sizes without rewriting them", () => {
    const extended = Buffer.concat([mp4.subarray(0, 28), Buffer.from("000000016d646174000000000000001441424344", "hex")])
    expect(readVideoPart({ ...video, data: extended }, 100).data).toEqual(extended)
    extended.writeBigUInt64BE(21n, 36)
    expect(() => readVideoPart({ ...video, data: extended }, 100)).toThrow("container")
  })

  it("restores ordered original files after metadata-free ai-sdk lowering, scoped to the same request", () => {
    const part = { type: "media", filename: "a.mp4", media: { mediaType: video.mediaType,
      source: { type: "base64", data: mp4.toString("base64") } } }
    const original = [{ role: "user", content: [{ type: "text", text: "when?" }, part] }]
    const e = event(original)
    selectTurnVideos(e, videoModel)
    expect(original[0]!.content[1]).toBe(part)
    expect(JSON.stringify(e.messages)).not.toContain(mp4.toString("base64"))
    const input = { prompt: e.messages, providerOptions: { cursor: JSON.parse(JSON.stringify(e.options)) } }
    const result = restoreSelectedVideos(input, videoModel, config)
    expect(result.providerOptions?.cursor?.[VIDEO_OPTION]).toBeUndefined()
    expect(result.prompt[0]?.content[1]).toMatchObject({ type: "file", mediaType: video.mediaType })
    expect(Buffer.from(nativeSelection(result.prompt, access).videos[0]!.data)).toEqual(mp4)
    expect(() => restoreSelectedVideos(input, pdfModel, config)).toThrow()
    expect(() => restoreSelectedVideos({ prompt: e.messages }, videoModel, config)).toThrow("dropped")
    expect(() => restoreSelectedVideos({ ...input, prompt: [] }, videoModel, config)).toThrow()
    const changed = structuredClone(input)
    changed.providerOptions.cursor[VIDEO_OPTION].files[0].slot = "unrelated"
    expect(() => restoreSelectedVideos(changed, videoModel, config)).toThrow("changed")
    expect(() => selectTurnVideos(event(original), videoModel,
      { ...attachmentLimits(), maxAttachmentBytes: mp4.length - 1 })).toThrow("shared limit")
    const other = event(original)
    other.model.providerID = "elsewhere"
    selectTurnVideos(other, videoModel)
    expect(other.messages).toBe(original)
    expect(other.options).toBeUndefined()
  })

  it("never fetches URLs, converts containers or adopts detached tool PDFs as fresh attachments", () => {
    for (const data of [new URL("https://example.invalid/a.pdf"), "file:///a.pdf", mp4, "AA===="]) {
      expect(() => readPdfPart({ ...document, data }, 100)).toThrow()
    }
    expect(() => readPdfPart(document, pdf.length - 1)).toThrow()
    expect(() => readVideoPart({ ...video, data: mp4.subarray(0, -1) }, MAX_INLINE_VIDEO_BYTES)).toThrow()
    expect(() => readVideoPart({ ...video, data: new Uint8Array(MAX_INLINE_VIDEO_BYTES + 1) }, Infinity)).toThrow()
    expect(() => nativeSelection([{ role: "user", content: Array(6).fill(video) }], access)).toThrow()
    const caption: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [
      { type: "text", text: "Attached media from tool result:" }, document,
    ] }]
    expect(nativeSelection(caption, access).bytes).toBe(0)
  })

  it("detects inline video independently of missing blobs without flagging stored paths, PDFs or malformed users", () => {
    const conversation = "video-history-fixture"
    const checkpoint = Buffer.from("420174", "hex")
    const stats = (wire: string) => {
      setConversationBlob(conversation, Buffer.from("t"), Buffer.from("0a030a0175", "hex"))
      setConversationBlob(conversation, Buffer.from("u"), Buffer.from(wire, "hex"))
      return inspectConversationBlobGraph(conversation, checkpoint)
    }
    try {
      // UserMessage #3 > selected_videos #23 > blob_id #1; field 12 is materialize_to_filesystem.
      expect(stats("1a06ba01030a0176").inlineVideo).toBe(true)
      // A missing unrelated todo blob must not hide a known inline clip.
      const missing = Buffer.concat([Buffer.from([0x1a, 32]), Buffer.alloc(32, 0xff)])
      for (const fields of [[missing, checkpoint], [checkpoint, missing]]) {
        expect(inspectConversationBlobGraph(conversation, Buffer.concat(fields)))
          .toMatchObject({ complete: false, inlineVideo: true })
      }
      expect(stats("1a08ba01050a01766000").inlineVideo).toBe(true)
      expect(stats("1a08ba01050a01766001").inlineVideo).toBeUndefined()
      expect(stats("1a06ca01030a0176").inlineVideo).toBeUndefined()
      expect(stats("1a06ba01031a0176").inlineVideo).toBeUndefined()
      const partial = stats("1a06ba01030a0176ff")
      expect(partial.complete).toBe(false)
      expect(partial.inlineVideo).toBeUndefined()
    } finally { clearConversationBlobs(conversation) }
  })

})
