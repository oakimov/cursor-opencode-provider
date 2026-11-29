import { readFileSync } from "node:fs"
import { modelInfoToConfig, modelsToConfig } from "../../src/model-config.ts"
import { normalizeModelCache, type ModelInfo } from "../../src/models.ts"

// OpenCode subtracts the compaction buffer from this model's limit.context.
// That is the catalog entry OpenCode advertises for the model that runs the
// turn, including a generated long-context id, not a checkpoint left by a
// different model in the same debug log.
const modelArg = process.argv[2] ?? ""
const cachePath = process.argv[3] ?? ""

function wireId(value: string): string {
  let bare = value.trim()
  const slash = bare.indexOf("/")
  if (slash >= 0) bare = bare.slice(slash + 1)
  const hash = bare.indexOf("#")
  if (hash >= 0) bare = bare.slice(0, hash)
  const at = bare.indexOf("@")
  if (at >= 0) bare = bare.slice(0, at)
  return bare
}

function contextLimit(config: { limit?: { context?: unknown } } | undefined): number | undefined {
  const limit = config?.limit?.context
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return undefined
  return Math.trunc(limit)
}

const id = wireId(modelArg)
if (!id) process.exit(1)

let limit: number | undefined
if (cachePath) {
  try {
    const cache = normalizeModelCache(JSON.parse(readFileSync(cachePath, "utf8")))
    if (cache) {
      // modelsToConfig emits ids such as "<id>-1m" that are not raw cache rows.
      const catalog = modelsToConfig(cache.models) as Record<string, { limit?: { context?: unknown } }>
      limit = contextLimit(catalog[id])
      if (limit === undefined) {
        const found = cache.models.find((model) => model.id === id)
        limit = contextLimit(modelInfoToConfig(found ?? { id, variants: [] }))
      }
    }
  } catch {
    // A missing catalog still uses the same static fallback the provider publishes.
  }
}

limit ??= contextLimit(modelInfoToConfig({ id, variants: [] } satisfies ModelInfo))
if (limit === undefined) process.exit(1)
process.stdout.write(String(limit))
