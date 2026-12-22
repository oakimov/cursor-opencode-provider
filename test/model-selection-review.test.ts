import { describe, expect, it } from "bun:test"
import {
  CURSOR_VARIANT_PARAMETERS_KEY,
  CURSOR_WIRE_MODEL_ID_KEY,
  mapAvailableModelsResponse,
  normalizeModelCache,
  resolveVariantMaxMode,
  resolveVariantParameters,
  type ModelInfo,
  type ModelVariant,
} from "../src/models.js"
import { modelsToConfig } from "../src/model-config.js"
import { getCursorModelCost, wireModelIdForPricing } from "../src/pricing.js"
import { modelsToCatalogModelMap, shortVariantAliases } from "../src/opencode2/catalog.js"

function variant(context: string, effort: string, fast = false): ModelVariant {
  return {
    key: `${context}-${effort}-${fast}`,
    displayName: `${context} ${effort} ${fast}`,
    isDefaultNonMax: context === "256k" && effort === "high" && fast,
    isDefaultMax: context !== "256k" && effort === "high" && fast,
    isMaxMode: context !== "256k",
    parameterValues: [
      { id: "context", value: context },
      { id: "reasoning_effort", value: effort },
      { id: "fast", value: String(fast) },
    ],
  }
}

describe("adversarial model selection", () => {
  it.each(["__proto__", "constructor", "toString"])(
    "preserves accepted metadata through selectable catalog keys (%s)",
    (key) => {
      const high = [{ id: "effort", value: "high" }]
      const models = mapAvailableModelsResponse({ models: [{ name: key, clientDisplayName: "Review fixture", variants: [
        { displayName: "Low", isDefaultNonMaxConfig: true, parameterValues: [{ id: "effort", value: "low" }] },
        { displayName: key, parameterValues: high },
      ] }] })
      const classic = modelsToConfig(models)
      const modern = modelsToCatalogModelMap(models)
      const id = `${key}-cursor`
      const label = key === "__proto__" ? `${key} Variant` : key
      expect(Object.hasOwn(classic, key)).toBe(false)
      expect(Object.hasOwn(modern, key)).toBe(false)
      expect(classic[id].options[CURSOR_WIRE_MODEL_ID_KEY]).toBe(key)
      expect(modern[id]?.modelID).toBe(key)
      expect(classic[id].variants[label][CURSOR_VARIANT_PARAMETERS_KEY]).toEqual(high)
      expect(modern[id]?.variants.find((choice) => choice.id === label)?.settings?.[CURSOR_VARIANT_PARAMETERS_KEY])
        .toEqual(high)
    },
  )

  it("escapes a prototype model id without colliding with an advertised id", () => {
    const catalog = modelsToConfig([
      { id: "__proto__", variants: [] }, { id: "__proto__-cursor", variants: [] },
    ])
    expect(Object.keys(catalog)).toEqual(["__proto__-cursor-2", "__proto__-cursor"])
    expect(catalog["__proto__-cursor-2"].options[CURSOR_WIRE_MODEL_ID_KEY]).toBe("__proto__")
  })

  it("keeps the catalog's declared context tier bare even with a smaller tier", () => {
    const models = mapAvailableModelsResponse({ models: [{ name: "tiered", variants: [
      { ...variant("128k", "low"), isMaxMode: false, displayName: "Small Low" },
      { ...variant("256k", "high"), isDefaultNonMaxConfig: true, displayName: "High" },
      { ...variant("500k", "high"), displayName: "High 500k" },
    ] }] })
    const classic = modelsToConfig(models).tiered
    const modern = modelsToCatalogModelMap(models).tiered!
    expect(modern.limit.context).toBe(256_000)
    expect(modern.variants.map(({ id }) => id)).toEqual(Object.keys(classic.variants))
    expect(Object.fromEntries(shortVariantAliases(modern.variants, modern.limit.context))).toEqual({
      "low-128k": "Small Low", high: "High", "high-500k": "High 500k",
    })
  })

  it("counts explicit and implicit base context variants together for alias ambiguity", () => {
    const explicit = variant("256k", "high").parameterValues
    const implicit = explicit.filter(({ id }) => id !== "context")
    const models = mapAvailableModelsResponse({ models: [{ name: "tiered", variants: [
      { displayName: "Implicit High", parameterValues: implicit },
      { displayName: "Explicit High", parameterValues: explicit, isDefaultNonMaxConfig: true },
      { ...variant("500k", "high"), displayName: "High 500k" },
    ] }] })
    const { variants: choices, limit } = modelsToCatalogModelMap(models).tiered!
    const settings = Object.fromEntries(choices.map(({ id, settings }) => [id, settings?.[CURSOR_VARIANT_PARAMETERS_KEY]]))
    expect(settings).toEqual({
      "Implicit High": implicit,
      "Explicit High": explicit,
      "High 500k": variant("500k", "high").parameterValues,
    })
    expect(Object.fromEntries(shortVariantAliases(choices, limit.context))).toEqual({ "high-500k": "High 500k" })
  })

  it("does not infer an effort alias from conflicting parameters in either order", () => {
    const tuple = [{ id: "effort", value: "high" }, { id: "reasoning_effort", value: "low" }]
    for (const parameterValues of [tuple, [...tuple].reverse()]) {
      const models = mapAvailableModelsResponse({ models: [{ name: "efforts", variants: [
        { displayName: "Conflicting", parameterValues },
        { displayName: "Extra High", parameterValues: [{ id: "reasoning", value: "extra-high" }] },
      ] }] })
      const { variants: choices, limit } = modelsToCatalogModelMap(models).efforts!
      expect(choices.map(({ id }) => id).sort()).toEqual(["Conflicting", "Extra High"])
      const aliases = shortVariantAliases(choices, limit.context)
      expect(Object.fromEntries(aliases)).toEqual({ xhigh: "Extra High" })
      expect(choices.find(({ id }) => id === aliases.get("xhigh"))?.settings?.[CURSOR_VARIANT_PARAMETERS_KEY])
        .toEqual([{ id: "reasoning", value: "extra-high" }])
    }
  })

  it.each(["claude-opus-5-6", "claude-sonnet-5-6"])("offers image input for both %s context windows", name => {
    const models = mapAvailableModelsResponse({ models: [{
      name, supportsImages: false, maxContext: 300000, maxContextForMaxMode: 1000000,
      variants: [{ ...variant("300k", "high"), isMaxMode: false, isDefaultNonMax: true }, variant("1m", "xhigh")],
    }] })
    const classic = modelsToConfig(models)
    const modern = modelsToCatalogModelMap(models)
    for (const id of [name, name + "-1m"]) {
      expect(classic[id].attachment).toBe(true)
      expect(classic[id].modalities.input).toContain("image")
      expect(modern[id]?.capabilities.input).toContain("image")
      expect(modern[id]?.modelID).toBe(name)
    }
  })

  it("advertises recorded image input for every context/Fast entry on both hosts despite a false live flag", () => {
    const [model] = mapAvailableModelsResponse({ models: [{
      name: "grok-4.7", supportsImages: false,
      variants: ["256k", "500k"].flatMap((context) =>
        [false, true].map((fast) => variant(context, "high", fast)),
      ),
    }] })
    const classic = modelsToConfig([model!])
    const modern = modelsToCatalogModelMap([model!])
    const ids = ["grok-4.7", "grok-4.7-fast", "grok-4.7-500k", "grok-4.7-500k-fast"]
    expect(ids.map(id => ({
      id,
      attachment: classic[id].attachment,
      classicInput: classic[id].modalities.input,
      modernInput: modern[id]?.capabilities.input ?? null,
      modelID: modern[id]?.modelID ?? null,
    }))).toEqual(ids.map(id => ({
      id,
      attachment: true,
      classicInput: ["text", "image"],
      modernInput: ["text", "image"],
      modelID: "grok-4.7",
    })))
  })

  it("derives context limits from marked tiers when default flags are absent", () => {
    const [model] = mapAvailableModelsResponse({ models: [{ name: "tiered", variants: [
      variant("500k", "low"), variant("256k", "low"),
    ] }] })
    expect(model?.maxContext).toBe(256_000)
    expect(model?.maxContextForMaxMode).toBe(500_000)
  })

  it("skips contextless variants when deriving tier limits", () => {
    const contextless = { ...variant("256k", "low"), parameterValues: [] }
    const [model] = mapAvailableModelsResponse({ models: [{ name: "tiered", variants: [
      contextless, variant("500k", "low"), variant("256k", "low"),
    ] }] })
    expect(model?.maxContext).toBe(256_000)
  })

  it("materializes the 500k max tier with matching limits, defaults and pricing", () => {
    const model: ModelInfo = {
      id: "grok-4.7", maxContext: 256_000, maxContextForMaxMode: 500_000,
      variants: ["256k", "500k"].flatMap((context) =>
        ["low", "high"].flatMap((effort) => [false, true].map((fast) => variant(context, effort, fast))),
      ),
    }
    const config = modelsToConfig([model])
    expect(config["grok-4.7"].limit.context).toBe(256_000)
    expect(config["grok-4.7-500k"].limit.context).toBe(500_000)
    expect(config["grok-4.7-500k-fast"].limit.context).toBe(500_000)
    expect(config["grok-4.7-500k"].options[CURSOR_VARIANT_PARAMETERS_KEY])
      .toEqual(variant("500k", "high").parameterValues)
    expect(Object.values(config["grok-4.7"].variants)).toHaveLength(4)
    expect(Object.values(config["grok-4.7-500k"].variants)).toHaveLength(2)
    expect(config["grok-4.7-500k"].cost).toEqual(getCursorModelCost("grok-4.7"))
    const catalog2 = modelsToCatalogModelMap([model])
    expect(catalog2["grok-4.7-500k"]).toMatchObject({
      modelID: "grok-4.7", limit: { context: 500_000 },
      settings: { [CURSOR_VARIANT_PARAMETERS_KEY]: variant("500k", "high").parameterValues },
    })
    expect(catalog2["grok-4.7-500k-fast"]?.cost).toHaveLength(2)
    expect(wireModelIdForPricing("grok-4.7-500k-fast")).toEqual({
      baseId: "grok-4.7-fast", longContextEntry: true,
    })
    expect(getCursorModelCost("grok-4.7-500k-2-fast")).toEqual(getCursorModelCost("grok-4.7-fast"))
    const colliding = modelsToConfig([model, { id: "grok-4.7-500k", variants: [] },
      { id: "grok-4.7-500k-fast", variants: [] }])
    expect(colliding["grok-4.7-500k-2"].limit.context).toBe(500_000)
    expect(colliding["grok-4.7-500k-2-fast"].limit.context).toBe(500_000)
  })

  it("retains saved 500k variant ids on base and Fast entries in both host catalogs", () => {
    const slow = { ...variant("500k", "high"), displayName: "Grok 4.7 High 500k" }
    const fast = { ...variant("500k", "high", true), displayName: "Grok 4.7 High Fast 500k Fast" }
    const model: ModelInfo = {
      id: "grok-4.7", displayName: "Grok 4.7", maxContext: 256_000, maxContextForMaxMode: 500_000,
      variants: [
        { ...variant("256k", "high"), displayName: "Grok 4.7 High" },
        { ...variant("256k", "high", true), displayName: "Grok 4.7 High Fast" },
        slow,
        fast,
      ],
    }
    const classic = modelsToConfig([model])
    const modern = modelsToCatalogModelMap([model])
    // Variant keys are the delta after the model name; Fast entries also drop Fast.
    const savedEntries = [
      ["grok-4.7", slow, "High 500k"],
      ["grok-4.7-fast", fast, "High 500k"],
    ] as const
    expect(savedEntries.map(([id, saved, key]) => {
      const originalParams = saved.parameterValues
      const picked = classic[id].variants[key]?.[CURSOR_VARIANT_PARAMETERS_KEY]
      return {
        id,
        picked,
        modern: modern[id]?.variants.find(v => v.id === key)?.settings ?? null,
        resolved: resolveVariantParameters(model, { picked }),
        maxMode: resolveVariantMaxMode(originalParams, { model, picked: originalParams }),
        context: classic[id].limit.context,
        originalParams,
      }
    })).toEqual(savedEntries.map(([id, saved]) => ({
      id,
      picked: saved.parameterValues,
      modern: { [CURSOR_VARIANT_PARAMETERS_KEY]: saved.parameterValues },
      resolved: saved.parameterValues,
      maxMode: true,
      context: 256_000,
      originalParams: saved.parameterValues,
    })))
    expect(classic["grok-4.7-500k"].limit.context).toBe(500_000)
    expect(classic["grok-4.7-500k-fast"].limit.context).toBe(500_000)
    // Dedicated tier entries drop their own tier (and Fast) tokens too.
    expect(Object.keys(classic["grok-4.7-500k"].variants)).toEqual(["High"])
    expect(Object.keys(classic["grok-4.7-500k-fast"].variants)).toEqual(["High"])
    expect(classic["grok-4.7-fast"].options[CURSOR_VARIANT_PARAMETERS_KEY])
      .toEqual(variant("256k", "high", true).parameterValues)
  })

  it("keeps the old Fast entry when its only variants moved to a max tier", () => {
    const fast = {
      ...variant("500k", "high", true),
      displayName: "Grok 4.7 High Fast",
    }
    const model: ModelInfo = {
      id: "grok-4.7", displayName: "Grok 4.7", maxContext: 256_000,
      variants: [{ ...variant("256k", "high"), displayName: "Grok 4.7 High" }, fast],
    }
    const config = modelsToConfig([model])
    expect(config["grok-4.7-fast"].variants.High?.[CURSOR_VARIANT_PARAMETERS_KEY])
      .toEqual(fast.parameterValues)
    expect(config["grok-4.7-fast"].options[CURSOR_VARIANT_PARAMETERS_KEY]).toEqual(fast.parameterValues)
    expect(config["grok-4.7-500k-fast"].limit.context).toBe(500_000)
    expect(modelsToCatalogModelMap([model])["grok-4.7-fast"]?.variants[0]?.id).toBe("High")
  })

  it("preserves pre-split collision labels without adding 1M variants to the base picker", () => {
    const max = { ...variant("500k", "high"), displayName: "Shared" }
    const base = { ...variant("256k", "high"), displayName: "Shared", isDefaultNonMax: true }
    const long = { ...variant("1m", "high"), displayName: "Long" }
    const model: ModelInfo = { id: "tiered", maxContext: 256_000, variants: [max, base, long] }
    const config = modelsToConfig([model])
    expect(config.tiered.variants.Shared[CURSOR_VARIANT_PARAMETERS_KEY]).toEqual(max.parameterValues)
    expect(config.tiered.variants["Shared 256k"][CURSOR_VARIANT_PARAMETERS_KEY]).toEqual(base.parameterValues)
    expect(config.tiered.variants.Long).toBeUndefined()
    expect(config["tiered-500k"].variants.Shared[CURSOR_VARIANT_PARAMETERS_KEY]).toEqual(max.parameterValues)
    expect(resolveVariantParameters(model)).toEqual(base.parameterValues)
  })

  it("keeps an intrinsic marked context on its original model id", () => {
    const model: ModelInfo = { id: "intrinsic", maxContext: 500_000,
      variants: [variant("500k", "high")] }
    const catalog = modelsToConfig([model])
    expect(Object.keys(catalog)).toEqual(["intrinsic"])
    expect(catalog.intrinsic.limit.context).toBe(500_000)
  })

  it("uses each advertised context limit when there are multiple max tiers", () => {
    const model: ModelInfo = { id: "multi-tier", maxContext: 256_000, maxContextForMaxMode: 500_000,
      variants: [variant("256k", "high"), variant("500k", "high"), variant("1m", "high")] }
    const catalog = modelsToConfig([model])
    expect(catalog["multi-tier-1m"].limit.context).toBe(1_000_000)
    expect(catalog["multi-tier-500k"].limit.context).toBe(500_000)
  })

  it("keeps effort-only selection in the base tier even when max is listed first", () => {
    const base = variant("256k", "high")
    const model: ModelInfo = { id: "tiered", variants: [variant("500k", "high"), base] }
    const params = resolveVariantParameters(model, { reasoningEffort: "high" })
    expect(params).toEqual(base.parameterValues)
    expect(resolveVariantMaxMode(params, { model })).toBe(false)
  })

  it("selects a Fast-only max tier before applying the non-Fast preference", () => {
    const max = variant("500k", "high", true)
    const model: ModelInfo = { id: "tiered", variants: [variant("256k", "low"), max] }
    for (const reasoningEffort of [undefined, "high"]) {
      const params = resolveVariantParameters(model, { maxMode: true, reasoningEffort })
      expect(params).toEqual(max.parameterValues)
      expect(resolveVariantMaxMode(params, { model, maxMode: true })).toBe(true)
    }
  })

  it("runs every variant in max mode when Cursor reports no non-max support", () => {
    // Cursor CLI: requiresMaxMode = supportsNonMaxMode === false || variant.isMaxMode.
    const unmarked = (effort: string, isDefaultNonMaxConfig = false) => ({
      parameterValues: [{ id: "reasoning_effort", value: effort }], isDefaultNonMaxConfig,
    })
    const [model] = mapAvailableModelsResponse({ models: [{ name: "max-only", supportsNonMaxMode: false,
      variants: [unmarked("low"), unmarked("high", true)] }] })
    expect(model?.supportsNonMaxMode).toBe(false)
    expect(normalizeModelCache({ models: [model], fetchedAt: 1 })?.models[0]?.supportsNonMaxMode).toBe(false)
    const picked = [{ id: "reasoning_effort", value: "low" }]
    expect(resolveVariantMaxMode(resolveVariantParameters(model, { picked }), { model, picked })).toBe(true)
    expect(resolveVariantMaxMode(resolveVariantParameters(model), { model })).toBe(true)
    const [plain] = mapAvailableModelsResponse({ models: [{ name: "plain", supportsNonMaxMode: true,
      variants: [unmarked("low")] }] })
    expect(resolveVariantMaxMode(resolveVariantParameters(plain), { model: plain })).toBe(false)
    expect(() => mapAvailableModelsResponse({ models: [{ name: "bad", supportsNonMaxMode: "no" }] }))
      .toThrow(/supportsNonMaxMode for bad/)
  })

  it("retains the declared max effort in a max tier that lacks the declared context", () => {
    const tiered = (context: string, effort: string, fast: boolean): ModelVariant => ({
      ...variant(context, effort, fast), isDefaultNonMax: false,
      isDefaultMax: context === "1m" && effort === "high" && fast,
    })
    const model: ModelInfo = { id: "multi-tier", maxContext: 256_000, maxContextForMaxMode: 1_000_000,
      variants: ["256k", "500k", "1m"].flatMap((context) =>
        ["low", "high"].flatMap((effort) => [false, true].map((fast) => tiered(context, effort, fast)))) }
    const catalog = modelsToConfig([model])
    expect(catalog["multi-tier-500k"].options[CURSOR_VARIANT_PARAMETERS_KEY])
      .toEqual(variant("500k", "high").parameterValues)
    // No separate Fast pricing, so the 1m entry holds the declared Fast default.
    expect(catalog["multi-tier-1m"].options[CURSOR_VARIANT_PARAMETERS_KEY])
      .toEqual(variant("1m", "high", true).parameterValues)
  })

  it("refuses an effort that exists only in max mode instead of running the default", () => {
    const base = { ...variant("256k", "low"), isDefaultNonMax: true }
    const model: ModelInfo = { id: "tiered", variants: [variant("500k", "high"), base] }
    expect(() => resolveVariantParameters(model, { reasoningEffort: "high" }))
      .toThrow('reasoning effort "high" is not offered; pick a variant')
    expect(resolveVariantParameters(model, { reasoningEffort: "high", maxMode: true }))
      .toEqual(variant("500k", "high").parameterValues)
  })
})
