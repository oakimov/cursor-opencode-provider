import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { modelsToConfig } from "../src/model-config.js"
import {
  parseCursorContextLimit,
  type ModelInfo,
  type ModelVariant,
} from "../src/models.js"
import { modelsToCatalogModelMap } from "../src/opencode2/catalog.js"
import {
  costForPrompt,
  CURSOR_UNPRICED_MODEL_IDS,
} from "../src/pricing.js"
import { CURSOR_UNPRICED_MODEL_REASONS } from "../src/pricing-data.js"
import {
  anyDualWindowImageReaderId,
  anyTieredLongFastId,
  committedContext,
  committedContexts,
  committedCosts,
  contextSuffix,
  imageReaderIds,
  longCatalogEntry,
  openCode2Cost,
  tierThreshold,
} from "./committed-metadata.js"

/**
 * Recorded AvailableModels catalog (this account, 2026-11-19). The provider
 * publishes one OpenCode entry per context tier and, where Cursor publishes a
 * distinct Fast mode, per speed. Effort and thinking variants stay on that
 * entry and share its rate. GPT-5 entries stay in this catalog. Their prices
 * are the retained last-known rates when the current docs omit them. Tests
 * must not fetch Cursor.
 */
const catalog = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures/selectable-catalog.json"), "utf8"),
) as ModelInfo[]

describe("selectable catalog pricing", () => {
  const config = modelsToConfig(catalog)
  const catalog2 = modelsToCatalogModelMap(catalog)
  const wireIds = catalog.map((model) => model.id)
  const wireIdFor = (id: string): string | undefined => {
    const base = wireIds
      .filter((wireId) => id === wireId || id.startsWith(`${wireId}-`))
      .sort((left, right) => right.length - left.length)[0]
    if (!base) return undefined
    return base
  }
  const expectedFor = (id: string) => {
    const modelId = wireIdFor(id)
    if (!modelId) throw new Error(`no catalog model for ${id}`)
    const wireId = id.endsWith("-fast") ? `${modelId}-fast` : modelId
    return { modelId, wireId, cost: committedCosts[wireId] }
  }

  it("prices both windows of a dual-window image-reading model from the committed table", () => {
    const id = anyDualWindowImageReaderId()
    const context = committedContext(id)
    expect(committedCosts[id], id).toBeDefined()
    const baseWindow = contextSuffix(context.maxContext!)
    const maxWindow = contextSuffix(context.maxContextForMaxMode!)
    const models: ModelInfo[] = [{
      id, displayName: id, supportsMaxMode: true, supportsNonMaxMode: true,
      maxContext: context.maxContext, maxContextForMaxMode: context.maxContextForMaxMode,
      variants: [baseWindow, maxWindow].map(window => ({
        key: window, displayName: window, isMaxMode: window === maxWindow,
        isDefaultNonMax: window === baseWindow, isDefaultMax: window === maxWindow,
        parameterValues: [{ id: "context", value: window }],
      })),
    }]
    const config = modelsToConfig(models)
    const entries = modelsToCatalogModelMap(models)
    const keys = [id, longCatalogEntry(id)]
    expect(Object.keys(config).sort()).toEqual([...keys].sort())
    for (const key of keys) {
      expect(config[key].attachment).toBe(true)
      expect(config[key].modalities.input).toContain("image")
      expect(entries[key]?.capabilities.input).toContain("image")
      expect(config[key].cost, key).toEqual(committedCosts[id])
      expect(entries[key]?.cost, key).toEqual(openCode2Cost(id))
    }
  })

  it("prices every selectable entry", () => {
    expect(CURSOR_UNPRICED_MODEL_IDS).toEqual(["default"])
    expect(CURSOR_UNPRICED_MODEL_REASONS).toHaveProperty("default")
    expect(Object.keys(config).sort()).toEqual(Object.keys(catalog2).sort())
    const uncovered: string[] = []
    for (const id of Object.keys(config)) {
      if (id === "default") {
        expect(config[id].cost).toBeUndefined()
        expect(catalog2[id]?.cost).toEqual([])
        continue
      }
      const { wireId, cost } = expectedFor(id)
      if (!cost) {
        uncovered.push(id)
        continue
      }
      expect(config[id].cost, id).toEqual(cost)
      expect(catalog2[id]?.cost, id).toEqual(openCode2Cost(wireId))
    }
    expect(uncovered).toEqual([])
  })

  it("publishes probed image input and committed rates on both hosts", () => {
    const imageReaders = imageReaderIds()
    let imageEntries = 0
    for (const id of Object.keys(config)) {
      if (id === "default") {
        expect(config[id].cost).toBeUndefined()
        expect(catalog2[id]?.cost).toEqual([])
        continue
      }
      const { modelId, wireId, cost } = expectedFor(id)
      expect(catalog2[id]?.modelID, id).toBe(modelId)
      expect(cost, id).toBeDefined()
      expect(config[id].cost, id).toEqual(cost)
      expect(catalog2[id]?.cost, id).toEqual(openCode2Cost(wireId))
      const readsImages = imageReaders.includes(modelId)
      expect(config[id].attachment === true, id).toBe(readsImages)
      expect(config[id].modalities.input.includes("image"), id).toBe(readsImages)
      expect(catalog2[id]?.capabilities.input.includes("image"), id).toBe(readsImages)
      if (readsImages) imageEntries++
    }
    expect(imageEntries).toBeGreaterThan(0)
  })

  it("keeps effort and thinking variants on the entry price, and splits Fast", () => {
    const keepsFastOff = (id: string) => {
      const entry = config[id]
      if (!entry) throw new Error(`no config entry for ${id}`)
      return Object.values(entry.variants ?? {}).every((variant) =>
        !(variant as { cursorVariantParameters?: { id: string; value: string }[] }).cursorVariantParameters
          ?.some((parameter) => parameter.id === "fast" && parameter.value === "true"),
      )
    }
    for (const id of Object.keys(config)) {
      if (id === "default") continue
      const { wireId, cost } = expectedFor(id)
      expect(cost, id).toBeDefined()
      expect(config[id].cost, id).toEqual(cost)
      expect(catalog2[id]?.cost, id).toEqual(openCode2Cost(wireId))
    }
    for (const id of Object.keys(config)) {
      if (id === "default" || !id.endsWith("-fast")) continue
      const base = id.slice(0, -"-fast".length)
      expect(config[base], base).toBeDefined()
      expect(keepsFastOff(base), base).toBe(true)
      const variants = Object.values(config[id].variants ?? {})
      expect(variants.length, id).toBeGreaterThan(0)
      for (const variant of variants) {
        expect(
          (variant as { cursorVariantParameters?: { id: string; value: string }[] }).cursorVariantParameters
            ?.some((parameter) => parameter.id === "fast" && parameter.value === "true"),
          id,
        ).toBe(true)
      }
    }
    for (const id of Object.keys(config)) {
      if (id === "default" || id.endsWith("-fast") || !config[`${id}-fast`]) continue
      expect(Object.keys(config[id].variants ?? {}).length, id).toBeGreaterThan(0)
      expect(Object.keys(config[`${id}-fast`].variants ?? {}).length, id).toBeGreaterThan(0)
      expect(keepsFastOff(id), id).toBe(true)
    }
    for (const model of catalog) {
      const context = committedContexts[model.id]
      if (!context?.maxContextForMaxMode || context.maxContextForMaxMode === context.maxContext) continue
      const variants = model.variants ?? []
      const contextOf = (variant: ModelVariant) =>
        parseCursorContextLimit(variant.parameterValues?.find((parameter) => parameter.id === "context")?.value)
      const atMax = variants.filter((variant) => contextOf(variant) === context.maxContextForMaxMode)
      const fastAtMax = atMax.filter((variant) =>
        variant.parameterValues?.some((parameter) => parameter.id === "fast" && parameter.value === "true"))
      const long = longCatalogEntry(model.id)
      expect(Boolean(config[long]), long).toBe(atMax.length > 0)
      const longFast = longCatalogEntry(model.id, true)
      const hasFast = Object.hasOwn(committedCosts, `${model.id}-fast`)
        || Object.hasOwn(CURSOR_UNPRICED_MODEL_REASONS as Record<string, string>, `${model.id}-fast`)
      expect(Boolean(config[longFast]), longFast).toBe(hasFast && fastAtMax.length > 0)
      if (!atMax.length) continue
      const cost = committedCosts[model.id]
      if (!cost) throw new Error(`committed metadata has no cost for ${model.id}`)
      expect(config[long].cost, long).toEqual(cost)
      expect(config[long].limit.context, long).toBe(context.maxContextForMaxMode)
      expect(catalog2[long]?.cost, long).toEqual(openCode2Cost(model.id))
      const upper = catalog2[long]?.cost?.[1]
      const longRate = cost.context_over_200k ?? cost.tiers?.[0]
      if (longRate) {
        expect(upper?.tier, long).toEqual({ type: "context", size: tierThreshold(model.id) })
        expect([upper?.input, upper?.output], long).toEqual([longRate.input, longRate.output])
        expect(upper?.cache, long).toEqual({
          read: longRate.cache_read ?? 0,
          write: longRate.cache_write ?? 0,
        })
      } else {
        expect(upper, long).toBeUndefined()
      }
      if (config[longFast]) {
        const longFastCost = committedCosts[`${model.id}-fast`]
        if (!longFastCost) throw new Error(`committed metadata has no Fast cost for ${model.id}`)
        expect(config[longFast].cost, longFast).toEqual(longFastCost)
        expect(catalog2[longFast]?.cost, longFast).toEqual(openCode2Cost(`${model.id}-fast`))
      }
    }
  })

  it("publishes a committed model's standard and Fast tiers on both hosts", () => {
    const id = anyTieredLongFastId()
    const context = committedContext(id)
    const baseWindow = contextSuffix(context.maxContext!)
    const maxWindow = contextSuffix(context.maxContextForMaxMode!)
    const threshold = tierThreshold(id)
    const model: ModelInfo = {
      id,
      displayName: id,
      variants: [baseWindow, maxWindow].flatMap((window) => [false, true].map((fast) => ({
        key: id,
        displayName: `${window}${fast ? " Fast" : ""}`,
        isMaxMode: window === maxWindow,
        isDefaultNonMax: window === baseWindow && !fast,
        isDefaultMax: window === maxWindow && !fast,
        parameterValues: [{ id: "context", value: window }, { id: "fast", value: String(fast) }],
      }))),
    }
    const classic = modelsToConfig([model])
    const next = modelsToCatalogModelMap([model])
    for (const [entry, cost] of [
      [longCatalogEntry(id), committedCosts[id]],
      [longCatalogEntry(id, true), committedCosts[`${id}-fast`]],
    ] as const) {
      if (!cost) throw new Error(`committed metadata has no cost for ${entry}`)
      const lower = [cost.input, cost.output, cost.cache_read, cost.cache_write]
      const longRate = cost.context_over_200k ?? cost.tiers![0]!
      expect(classic[entry].limit.context).toBe(context.maxContextForMaxMode)
      expect(classic[entry].cost, entry).toEqual(cost)
      const below = costForPrompt(classic[entry].cost!, threshold)
      expect([below.input, below.output, below.cache_read, below.cache_write]).toEqual(lower)
      const above = costForPrompt(classic[entry].cost!, threshold + 1)
      expect([above.input, above.output, above.cache_read, above.cache_write]).toEqual([
        longRate.input,
        longRate.output,
        longRate.cache_read,
        longRate.cache_write,
      ])
      expect(next[entry]).toMatchObject({ modelID: id, limit: { context: context.maxContextForMaxMode } })
      expect(next[entry]?.cost).toEqual(openCode2Cost(entry.endsWith("-fast") ? `${id}-fast` : id))
    }
  })
})
