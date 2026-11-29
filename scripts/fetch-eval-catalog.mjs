// Slim AvailableModels identity for the compaction eval.
// Writes JSON to stdout: name, serverModelName, idAliases, legacySlugs.
// Does not print the access token or the API key.
import { exchangeApiKey } from "../src/auth.ts"
import { unaryAvailableModels } from "../src/transport/connect.ts"

const key = process.env.CURSOR_API_KEY ?? ""

function redact(text) {
  return key ? text.split(key).join("[REDACTED]") : text
}

if (!key) {
  console.error("catalog fetch failed")
  process.exit(2)
}

try {
  const pair = await exchangeApiKey(key)
  const raw = await unaryAvailableModels(pair.accessToken)
  const models = Array.isArray(raw.models) ? raw.models : []
  const slim = []
  for (const model of models) {
    if (!model || typeof model !== "object" || typeof model.name !== "string" || model.name.length === 0) continue
    const entry = { name: model.name }
    if (typeof model.serverModelName === "string" && model.serverModelName.length > 0) {
      entry.serverModelName = model.serverModelName
    }
    for (const field of ["idAliases", "legacySlugs"]) {
      const values = model[field]
      if (!Array.isArray(values)) continue
      entry[field] = values.filter((item) => typeof item === "string")
    }
    slim.push(entry)
  }
  if (slim.length === 0) {
    console.error("catalog fetch failed")
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(slim))
} catch (error) {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  console.error(redact(message).slice(0, 200))
  process.exit(1)
}
