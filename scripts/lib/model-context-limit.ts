import { readFileSync } from "node:fs"
import { modelInfoToConfig } from "../../src/model-config.ts"
import { normalizeModelCache, type ModelInfo } from "../../src/models.ts"

// OpenCode subtracts the compaction buffer from this model's limit.context.
// That is the provider's advertised window, including the Auto fallback, not
// a checkpoint left by a different model in the same debug log.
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

const id = wireId(modelArg)
if (!id) process.exit(1)

let info: ModelInfo = { id, variants: [] }
if (cachePath) {
  try {
    const cache = normalizeModelCache(JSON.parse(readFileSync(cachePath, "utf8")))
    const found = cache?.models.find((model) => model.id === id)
    if (found) info = found
  } catch {
    // A missing catalog still uses the same static fallback the provider publishes.
  }
}

const limit = (modelInfoToConfig(info) as { limit?: { context?: unknown } }).limit?.context
if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) process.exit(1)
process.stdout.write(String(Math.trunc(limit)))
