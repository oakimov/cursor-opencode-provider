/**
 * Lookups against the committed catalog tables. Tests that need a priced,
 * Fast, image-reading, or measured-context model take one from here so a
 * later generate:pricing or generate:images run does not leave a hardcoded
 * id or rate behind.
 */
import { CURSOR_IMAGE_INPUT } from "../src/image-input-data.js"
import { CURSOR_EFFECTIVE_CONTEXT } from "../src/effective-context-data.js"
import { estimateTokens } from "../src/language-model.js"
import {
  hasCursorFastPricing,
  type OpenCode2ModelCost,
  type OpenCodeModelCost,
} from "../src/pricing.js"
import {
  CURSOR_MODEL_CONTEXTS,
  CURSOR_MODEL_COSTS,
} from "../src/pricing-data.js"

export const committedCosts = CURSOR_MODEL_COSTS as Record<string, OpenCodeModelCost>
export const committedContexts = CURSOR_MODEL_CONTEXTS as Record<string, {
  maxContext?: number
  maxContextForMaxMode?: number
}>

const costIds = () => Object.keys(committedCosts)
const contextIds = () => Object.keys(committedContexts)
const imageIds = () => Object.keys(CURSOR_IMAGE_INPUT as Record<string, boolean>)

function requireId(id: string | undefined, what: string): string {
  if (!id) throw new Error(`committed metadata has no ${what}`)
  return id
}

export function committedCost(id: string): OpenCodeModelCost {
  const cost = committedCosts[id]
  if (!cost) throw new Error(`committed metadata has no cost for ${id}`)
  return cost
}

export function committedContext(id: string) {
  const context = committedContexts[id]
  if (!context) throw new Error(`committed metadata has no context for ${id}`)
  return context
}

export function anyCommittedId(): string {
  return requireId(costIds()[0], "priced model")
}

export function anyCommittedContextId(): string {
  return requireId(contextIds().find((id) => committedContexts[id]?.maxContext), "context window")
}

export function anyFlatId(): string {
  return requireId(costIds().find((id) => {
    const cost = committedCosts[id]!
    return !cost.tiers?.length && !cost.context_over_200k
  }), "flat-rate model")
}

export function anyTieredId(): string {
  return requireId(costIds().find((id) => committedCosts[id]?.tiers?.length), "tiered model")
}

export function anyLongRateId(): string {
  return requireId(costIds().find((id) => {
    const cost = committedCosts[id]
    return Boolean(cost?.tiers?.length || cost?.context_over_200k)
  }), "model with long-context rates")
}

export function anyDualWindowId(): string {
  return requireId(contextIds().find((id) => {
    const context = committedContexts[id]
    return Boolean(context?.maxContext && context.maxContextForMaxMode
      && context.maxContextForMaxMode !== context.maxContext && committedCosts[id])
  }), "dual-window model")
}

export function anyLongContextId(): string {
  return requireId(contextIds().find((id) => {
    const context = committedContexts[id]
    return Boolean(context?.maxContext && context.maxContextForMaxMode === 1_000_000
      && context.maxContext !== 1_000_000 && committedCosts[id])
  }), "1M max-mode model")
}

export function anyFastPair(): { base: string; fast: string } {
  const base = requireId(costIds().find((id) => !id.endsWith("-fast") && hasCursorFastPricing(id)
    && committedCosts[`${id}-fast`]), "Fast pair")
  return { base, fast: `${base}-fast` }
}

/** `1m`, `500k`, `272k` — the same token `model-config.ts` puts on a tier entry. */
export function contextSuffix(context: number): string {
  return context % 1_000_000 === 0 ? `${context / 1_000_000}m` : `${context / 1_000}k`
}

export function dualWindowSuffix(id: string): string {
  const context = committedContext(id)
  const max = context.maxContextForMaxMode
  if (!max || max === context.maxContext) throw new Error(`${id} has no distinct max-mode window`)
  return max === 1_000_000 ? "1m" : contextSuffix(max)
}

export function longCatalogEntry(id: string, fast = false): string {
  return `${id}-${dualWindowSuffix(id)}${fast ? "-fast" : ""}`
}

/**
 * A Fast-priced model with fixed 256k and 500k windows. Its max variants stay on
 * the base picker, which 1M ones leave, whatever windows the tables record.
 */
export function fastPairWith500k() {
  const { base, fast } = anyFastPair()
  return {
    base,
    fast,
    long: `${base}-500k`,
    longFast: `${base}-500k-fast`,
    context: { maxContext: 256_000, maxContextForMaxMode: 500_000 },
  }
}

export function anyTieredLongFastId(): string {
  return requireId(costIds().find((id) => {
    if (id.endsWith("-fast")) return false
    const window = committedContexts[id]
    return Boolean(
      committedCosts[id]?.tiers?.length
      && committedCosts[`${id}-fast`]?.tiers?.length
      && window?.maxContext
      && window.maxContextForMaxMode
      && window.maxContextForMaxMode !== window.maxContext,
    )
  }), "tiered long-context Fast model")
}

export function anyNoFastId(): string {
  return requireId(costIds().find((id) => !id.endsWith("-fast") && !hasCursorFastPricing(id)), "model without Fast pricing")
}

export function imageReaderIds(): string[] {
  return imageIds().filter((id) => {
    return (CURSOR_IMAGE_INPUT as Record<string, boolean>)[id] === true && Boolean(committedCosts[id])
  })
}

export function anyImageReaderId(): string {
  return requireId(imageReaderIds()[0], "image-reading model")
}

export function dualWindowImageReaderIds(): string[] {
  return imageReaderIds().filter((id) => {
    const context = committedContexts[id]
    return Boolean(context?.maxContext && context.maxContextForMaxMode
      && context.maxContextForMaxMode !== context.maxContext)
  })
}

export function anyDualWindowImageReaderId(): string {
  return requireId(dualWindowImageReaderIds()[0], "dual-window image-reading model")
}

export function anySecondDualWindowImageReaderId(): string {
  return requireId(dualWindowImageReaderIds()[1], "second dual-window image-reading model")
}

export function anySecondImageReaderId(): string {
  return requireId(imageReaderIds()[1], "second image-reading model")
}

export function anyImageFastPair(): { base: string; fast: string } {
  const base = requireId(imageReaderIds().find((id) => !id.endsWith("-fast") && hasCursorFastPricing(id)),
    "image-reading Fast pair")
  return { base, fast: `${base}-fast` }
}

export function anyMeasuredId(): string {
  return requireId(Object.keys(CURSOR_EFFECTIVE_CONTEXT)[0], "measured-context route")
}

export function anyUnmeasuredId(): string {
  return requireId(costIds().find((id) => !Object.hasOwn(CURSOR_EFFECTIVE_CONTEXT, id)), "unmeasured route")
}

/** 80% of the measured limit, computed here so a wrong budget in the provider does not resize the fixtures with it. */
export function measuredBudget(id = anyMeasuredId()): number {
  const limit = CURSOR_EFFECTIVE_CONTEXT[id]
  if (limit === undefined) throw new Error(`${id} has no measured context limit`)
  return Math.floor((limit * 8) / 10)
}

export function charsForTokens(tokens: number): number {
  return Math.max(0, tokens) * 4
}

export function measuredOverflowChars(id = anyMeasuredId()): number {
  return charsForTokens(measuredBudget(id) + 1)
}

export function measuredFiller(id = anyMeasuredId()): string {
  return "x".repeat(measuredOverflowChars(id))
}

export function measuredOverflowSystem(id = anyMeasuredId()): string {
  return `Additional context. ${"x".repeat(measuredOverflowChars(id))}`
}

export function measuredFitChars(id = anyMeasuredId()): number {
  return charsForTokens(Math.max(1, Math.floor(measuredBudget(id) / 4)))
}

/** Pads that fit a measured route when the system prompt is counted once, and overflow when it is counted twice. */
export function measuredPromptPads(id = anyMeasuredId()): {
  id: string
  budget: number
  systemChars: number
  historyChars: number
} {
  const budget = measuredBudget(id)
  const fitChars = charsForTokens(budget)
  // A rebase seed counts the host system text, provider tool guidance, and the
  // live user message. 240 chars left that guidance out and overflowed the route.
  const overhead = 12_000
  let systemChars = Math.max(4_000, Math.floor(fitChars / 3))
  let historyChars = fitChars - systemChars - overhead
  while (historyChars > 1_000 && estimateTokens(systemChars + historyChars + overhead) > budget) {
    historyChars -= 4
  }
  while (estimateTokens(systemChars * 2 + historyChars + overhead) <= budget) {
    systemChars += 4
    historyChars = Math.max(1_000, historyChars - 4)
  }
  if (estimateTokens(systemChars + historyChars + overhead) > budget) {
    throw new Error(`cannot pad a once-counted system prompt under ${id}'s measured budget`)
  }
  if (estimateTokens(systemChars * 2 + historyChars + overhead) <= budget) {
    throw new Error(`cannot pad a twice-counted system prompt over ${id}'s measured budget`)
  }
  return { id, budget, systemChars, historyChars }
}

export function anyPricedWithCacheWrite(): string {
  return requireId(costIds().find((id) => committedCosts[id]?.cache_write !== undefined), "model with cache-write pricing")
}

export function anyPricedWithoutCacheWrite(): string {
  return requireId(costIds().find((id) => committedCosts[id] && committedCosts[id]!.cache_write === undefined),
    "model without cache-write pricing")
}

/** Independent conversion of a raw committed cost row, without calling the provider. */
export function openCode2Cost(id: string): OpenCode2ModelCost[] {
  const cost = committedCosts[id]
  if (!cost) throw new Error(`committed metadata has no cost for ${id}`)
  const tiers = [
    ...(cost.tiers ?? []).map((tier) => ({
      size: tier.tier.size,
      input: tier.input,
      output: tier.output,
      cache_read: tier.cache_read,
      cache_write: tier.cache_write,
    })),
    ...(cost.context_over_200k ? [{
      size: 200_000,
      input: cost.context_over_200k.input,
      output: cost.context_over_200k.output,
      cache_read: cost.context_over_200k.cache_read,
      cache_write: cost.context_over_200k.cache_write,
    }] : []),
  ].sort((left, right) => left.size - right.size)
  return [
    {
      input: cost.input,
      output: cost.output,
      cache: { read: cost.cache_read ?? 0, write: cost.cache_write ?? 0 },
    },
    ...tiers.map((tier) => ({
      tier: { type: "context" as const, size: tier.size },
      input: tier.input,
      output: tier.output,
      cache: { read: tier.cache_read ?? 0, write: tier.cache_write ?? 0 },
    })),
  ]
}

export function tierThreshold(id: string): number {
  const cost = committedCost(id)
  const size = cost.tiers?.[0]?.tier.size ?? (cost.context_over_200k ? 200_000 : undefined)
  if (!size) throw new Error(`${id} has no long-context threshold`)
  return size
}
