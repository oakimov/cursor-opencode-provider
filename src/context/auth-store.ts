import { randomUUID } from "node:crypto"
import { readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { replaceFileIf } from "../fs-replace.js"
import { resolveDebugLevel } from "../debug.js"
import { hostGlobalDataDir } from "./paths.js"

/** Mirrors OpenCode / SDK OAuth + API auth used for Cursor. `wellknown` is not wired yet. */
export type StoredAuth =
  | {
      type: "oauth"
      access: string
      refresh: string
      expires: number
      accountId?: string
      enterpriseUrl?: string
    }
  | {
      type: "api"
      key: string
      metadata?: Record<string, string>
    }

function debugAuthStore(message: string): void {
  if (resolveDebugLevel() === 0) return
  console.debug(`[cursor-opencode-provider] auth-store: ${message}`)
}

/**
 * Read a provider's credentials from OpenCode's `auth.json` (XDG data dir).
 *
 * Honors `OPENCODE_AUTH_CONTENT` when set — same injection hook OpenCode core
 * uses in tests / embedded runs (not an SDK export).
 */
export async function readStoredAuth(providerId: string): Promise<StoredAuth | undefined> {
  if (process.env.OPENCODE_AUTH_CONTENT) {
    try {
      const data = JSON.parse(process.env.OPENCODE_AUTH_CONTENT) as Record<string, unknown>
      return asStoredAuth(data[providerId])
    } catch {
      debugAuthStore("OPENCODE_AUTH_CONTENT is not valid JSON")
      return undefined
    }
  }

  const filePath = path.join(hostGlobalDataDir(), "auth.json")
  try {
    const raw = await readFile(filePath, "utf-8")
    try {
      const data = JSON.parse(raw) as Record<string, unknown>
      return asStoredAuth(data[providerId])
    } catch {
      debugAuthStore("auth.json is not valid JSON")
      return undefined
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== "ENOENT") {
      debugAuthStore(`failed to read auth.json (${code ?? "unknown"})`)
    }
    return undefined
  }
}

function sameStoredAuth(latest: StoredAuth | undefined, started: StoredAuth): boolean {
  if (!latest) return false
  if (latest.type === "oauth" && started.type === "oauth") {
    return latest.access === started.access && latest.refresh === started.refresh
  }
  if (latest.type === "api" && started.type === "api") return latest.key === started.key
  return false
}

/**
 * Replace one provider entry only when the file still holds `started`.
 * A re-login or another process's renewal wins. Injected
 * `OPENCODE_AUTH_CONTENT` is not a file and is left unchanged.
 */
export async function writeStoredAuthIfUnchanged(
  providerId: string,
  started: StoredAuth,
  next: StoredAuth,
): Promise<boolean> {
  if (process.env.OPENCODE_AUTH_CONTENT) return false
  const filePath = path.join(hostGlobalDataDir(), "auth.json")
  let raw: string
  try {
    raw = await readFile(filePath, "utf8")
  } catch {
    return false
  }
  let data: Record<string, unknown>
  try {
    data = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return false
  }
  if (!data || Array.isArray(data) || !sameStoredAuth(asStoredAuth(data[providerId]), started)) return false
  data[providerId] = next
  const tmp = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600, flag: "wx" })
    // A rename replaces every provider, so compare the entire snapshot.
    return await replaceFileIf(tmp, filePath, async () => await readFile(filePath, "utf8").catch(() => undefined) === raw)
  } finally {
    await rm(tmp, { force: true })
  }
}

export function asStoredAuth(value: unknown): StoredAuth | undefined {
  if (!value || typeof value !== "object") return undefined
  const v = value as Record<string, unknown>
  if (
    v.type === "oauth" &&
    typeof v.access === "string" &&
    typeof v.refresh === "string" &&
    typeof v.expires === "number"
  ) {
    return value as StoredAuth
  }
  if (v.type === "api" && typeof v.key === "string") {
    return value as StoredAuth
  }
  // wellknown is intentionally rejected until resolveAccessToken supports it
  return undefined
}
