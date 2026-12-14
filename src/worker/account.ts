import { readFile } from "node:fs/promises"
import { isExchangeableApiKey } from "../auth.js"
import { resolveApiKeyToken } from "../auth-renewal.js"
import { buildBaseHeaders } from "../transport/connect.js"
import { resolveClientVersion } from "../protocol/client-version.js"
import { WorkerConnectError } from "./connect-errors.js"
import { classifyWorkerAccount, type WorkerAccountKind } from "./pool.js"

const CHECK_TIMEOUT_MS = 10_000

export async function readAuthTokenFile(file: string): Promise<string> {
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch {
    throw new WorkerConnectError("unauthenticated", "Could not read the worker auth token file")
  }
  const token = text.trim()
  if (!token) throw new WorkerConnectError("unauthenticated", "The worker auth token file is empty")
  if (isExchangeableApiKey(token)) throw new WorkerConnectError("invalid_argument", "Use --api-key for a raw API key")
  return token
}

/**
 * Exchanges a pool API key, or reads a claim session token. The OpenCode
 * login is not a pool credential. The raw key is not included in errors.
 */
export async function resolvePoolCredential(input: {
  endpoint: string
  apiKey?: string
  authTokenFile?: string
  force?: boolean
}): Promise<{ accessToken: string; apiKey?: string; reload?: () => Promise<string> }> {
  if (input.authTokenFile) {
    const file = input.authTokenFile
    const accessToken = await readAuthTokenFile(file)
    return { accessToken, reload: () => readAuthTokenFile(file) }
  }
  const apiKey = input.apiKey?.trim()
  if (!apiKey) {
    throw new WorkerConnectError(
      "unauthenticated",
      "Pool workers (--pool) require a service account API key (--api-key or CURSOR_API_KEY) or --auth-token-file. A personal OpenCode login cannot start a pool worker.",
    )
  }
  if (!isExchangeableApiKey(apiKey)) return { accessToken: apiKey, apiKey }
  try {
    const exchanged = await resolveApiKeyToken(apiKey, { baseUrl: input.endpoint, force: input.force })
    return { accessToken: exchanged.accessToken, apiKey }
  } catch {
    throw new WorkerConnectError("unauthenticated", "Could not exchange the API key")
  }
}

export async function inspectWorkerAccount(input: {
  endpoint: string
  accessToken: string
  apiKey?: string
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>
}): Promise<WorkerAccountKind> {
  const fetchImpl = input.fetchImpl ?? ((url, init) => fetch(url, init))
  const origin = new URL(input.endpoint).origin
  let keyType: string | undefined
  if (input.apiKey) {
    const live = await postJson(fetchImpl, `${origin}/api/v1/api-keys/liveness`, {
      "content-type": "application/json",
    }, { key: input.apiKey })
    keyType = stringField(live, "key_type") ?? stringField(live, "keyType")
    if (
      keyType !== undefined
      && keyType !== "user_api_key"
      && keyType !== "team_api_key"
      && keyType !== "organization_api_key"
    ) keyType = undefined
  }
  const version = await resolveClientVersion()
  const me = await postJson(
    fetchImpl,
    `${origin}/aiserver.v1.DashboardService/GetMe`,
    {
      ...buildBaseHeaders(input.accessToken, version),
      "content-type": "application/json",
      accept: "application/json",
    },
    {},
  )
  return classifyWorkerAccount({
    authId: stringField(me, "authId") ?? stringField(me, "auth_id"),
    keyType,
    accessToken: input.accessToken,
  })
}

async function postJson(
  fetchImpl: (input: string, init: RequestInit) => Promise<Response>,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<unknown> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    })
  } catch {
    throw new WorkerConnectError("unavailable", "Could not validate the worker account")
  }
  if (response.status >= 300 && response.status < 400) {
    throw new WorkerConnectError("unavailable", "Could not validate the worker account")
  }
  if (!response.ok) {
    throw new WorkerConnectError("unauthenticated", `Could not validate the worker account (HTTP ${response.status})`)
  }
  try {
    return await response.json()
  } catch {
    throw new WorkerConnectError("unavailable", "Could not validate the worker account")
  }
}

function stringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === "string" && field.length > 0 ? field : undefined
}
