import { describe, expect, it } from "bun:test"
import { hookPrompt, isBackgroundCompaction, modelRequestSettings, summarizeThroughModel } from "../src/opencode2/compaction-hook.js"

// The 2.x hook's messages are `@opencode/ai` Messages: parts `text`, `reasoning`,
// `tool-call{id,name,input}`, `tool-result{id,name,result{type,value}}` (upstream
// `packages/ai/src/schema/messages.ts`).
describe("hookPrompt", () => {
  it("maps every tool-result value type, and keeps mid-conversation system text", () => {
    const result = (id: string, value: unknown) => ({ type: "tool-result", id, name: "read", result: value })
    const prompt = hookPrompt([{ type: "text", text: "S1" }, "S2"], [
      { role: "system", content: [{ type: "text", text: "Operator update" }, { type: "effort" }] },
      { role: "system", content: [{ type: "effort" }] },
      { role: "assistant", content: [{ type: "reasoning", text: "think" }, { type: "media" }, { type: "text", text: "" }] },
      { role: "assistant", content: [{ type: "compaction", text: "x" }] },
      { role: "user", content: [{ type: "media" }] },
      { role: "tool", content: [
        result("a", { type: "error", value: "denied" }),
        result("b", { type: "content", value: [{ type: "text", text: "line 1" }, { type: "media" }, { type: "text", text: "line 2" }] }),
        result("c", { type: "json", value: { ok: true } }),
        result("d", { type: "json" }),
        result("e", "plain"),
        result("f", undefined),
        { type: "tool-result", name: "no-id" },
      ] },
      { role: "unknown", content: [] },
      "not a message",
    ])
    expect(prompt).toEqual([
      { role: "system", content: "S1\n\nS2" },
      { role: "system", content: "Operator update" },
      { role: "assistant", content: [{ type: "reasoning", text: "think" }] },
      { role: "tool", content: [
        { type: "tool-result", toolCallId: "a", toolName: "read", output: { type: "error-text", value: "denied" } },
        { type: "tool-result", toolCallId: "b", toolName: "read", output: { type: "text", value: "line 1\nline 2" } },
        { type: "tool-result", toolCallId: "c", toolName: "read", output: { type: "json", value: { ok: true } } },
        { type: "tool-result", toolCallId: "d", toolName: "read", output: { type: "json", value: null } },
        { type: "tool-result", toolCallId: "e", toolName: "read", output: { type: "text", value: "plain" } },
        { type: "tool-result", toolCallId: "f", toolName: "read", output: { type: "text", value: "" } },
      ] },
    ] as never)
    expect(hookPrompt(undefined, undefined)).toEqual([])
  })
})

describe("isBackgroundCompaction", () => {
  const measured = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, type: "assistant", model: { providerID: "cursor" }, tokens: { input: 10, cache: { read: 0, write: 0 } }, ...extra })

  it("is undefined without a measured Cursor response to compare", () => {
    expect(isBackgroundCompaction([], undefined, "cursor")).toBeUndefined()
    expect(isBackgroundCompaction([], [
      measured("a", { error: { type: "x" } }),
      measured("b", { model: { providerID: "openai" } }),
      { id: "c", type: "assistant", model: { providerID: "cursor" }, tokens: { input: 0 } },
      { id: "d", type: "assistant", model: { providerID: "cursor" } },
    ], "cursor")).toBeUndefined()
  })

  it("is background when the latest measured Cursor response is missing from the hook's messages", () => {
    expect(isBackgroundCompaction([{ id: "u1" }], [{ id: "u1" }, measured("a1")], "cursor")).toBe(true)
    expect(isBackgroundCompaction([{ id: "u1" }, { id: "a1" }], [{ id: "u1" }, measured("a1")], "cursor")).toBe(false)
  })
})

describe("modelRequestSettings", () => {
  // Upstream 2.4.2 `model-resolver.ts` `withVariant` and `aisdk.ts` `requestSettings`.
  const model = {
    settings: { cursorWireModelId: "claude-opus-5-5", apiKey: "k", baseURL: "https://x" },
    variants: [
      { id: "fast-high", settings: { reasoningEffort: "high", cursorParameters: [{ id: "fast", value: "true" }], cache: { x: 1 } } },
      { id: "low" },
    ],
  }

  it("puts the variant's settings over the model's, without cache or provider construction settings", () => {
    expect(modelRequestSettings(model, "fast-high")).toEqual({
      cursorWireModelId: "claude-opus-5-5",
      reasoningEffort: "high",
      cursorParameters: [{ id: "fast", value: "true" }],
    })
  })

  it("keeps the model's settings for the default, an unknown or a settings-less variant, and no model", () => {
    for (const variant of [undefined, "default", "missing", "low"]) {
      expect(modelRequestSettings(model, variant)).toEqual({ cursorWireModelId: "claude-opus-5-5" })
    }
    expect(modelRequestSettings(undefined, "fast-high")).toEqual({})
  })
})

describe("summarizeThroughModel", () => {
  const model = (parts: unknown[]) => ({
    doStream: async () => ({
      stream: new ReadableStream({ start(controller) { for (const part of parts) controller.enqueue(part); controller.close() } }),
    }),
  }) as never

  it("throws on an error part and on an empty summary", async () => {
    await expect(summarizeThroughModel(model([{ type: "error", error: new Error("boom") }]), {} as never)).rejects.toThrow("boom")
    await expect(summarizeThroughModel(model([{ type: "error", error: "raw" }]), {} as never)).rejects.toThrow("raw")
    await expect(summarizeThroughModel(model([{ type: "text-delta", delta: "  " }]), {} as never)).rejects.toThrow("no summary")
  })

  it("returns the streamed text", async () => {
    expect(await summarizeThroughModel(model([{ type: "text-delta", delta: "S" }, { type: "finish", providerMetadata: {} }]), {} as never))
      .toEqual({ summary: "S" })
  })
})
