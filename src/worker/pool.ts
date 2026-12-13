import { decodeJwtPayload } from "../auth.js"

/** Rejection reason the bridge expects when a pool worker already serves another agent. */
export const CLAIM_MISMATCH_REASON = "claimed_by_different_bc"
export const CLAIM_MISMATCH_MESSAGE = "Worker is already claimed by a different background composer"
export const CLAIM_MISMATCH_LEGACY = "worker_claimed_by_different_bc"

const DEFAULT_POOL = "default"

export type WorkerAccountKind = "personal" | "team-level" | "delegated-service-account"

export function classifyWorkerAccount(input: {
  authId?: string
  keyType?: string
  accessToken?: string
}): WorkerAccountKind {
  const serviceAccount = input.authId?.startsWith("service-account:") === true
  if (serviceAccount && delegatedUser(input.accessToken)) return "delegated-service-account"
  if (
    serviceAccount
    || input.keyType === "team_api_key"
    || input.keyType === "organization_api_key"
  ) return "team-level"
  return "personal"
}

/**
 * My Machines accepts a personal credential. Pool workers accept a team-level
 * service account, and refuse a personal login or a delegated service-account token.
 */
export function workerAccountRefusal(sharedAssignment: boolean, kind: WorkerAccountKind): string | undefined {
  if (sharedAssignment) {
    if (kind !== "team-level") return undefined
    return "A worker started without --pool is a personal My Machines worker. Team service account, team admin, and organization API keys cannot start it. Add --pool to join a pool with a service account API key."
  }
  if (kind === "personal") {
    return "Pool workers (--pool) require a service account API key. Personal user API keys and a personal login cannot start pool workers. Omit --pool to run a My Machines worker."
  }
  if (kind === "delegated-service-account") {
    return "Delegated service-account tokens cannot start pool workers (--pool)."
  }
  return undefined
}

export function resolvePoolMode(input: {
  poolFlag: boolean
  poolValue?: string
  singleUse: boolean
  poolName?: string
  labels: ReadonlyArray<{ key: string; value: string }>
}): { pool?: string; labels: Array<{ key: string; value: string }> } {
  const enabled = input.singleUse || input.poolFlag
  const named = trimName(input.poolName, "--pool-name")
  const poolValue = trimName(input.poolValue, "--pool")
  if (!enabled) {
    if (named) throw new Error("--pool-name requires --pool or --single-use")
    return { labels: [...input.labels] }
  }
  if (poolValue && named && poolValue !== named && poolValue !== DEFAULT_POOL) {
    throw new Error(`--pool (${poolValue}) and --pool-name (${named}) disagree`)
  }
  const name = named ?? poolValue ?? DEFAULT_POOL
  return { pool: name, labels: withPoolLabel(input.labels, name) }
}

export function withPoolLabel(
  labels: ReadonlyArray<{ key: string; value: string }>,
  name: string,
): Array<{ key: string; value: string }> {
  return [{ key: "pool", value: name }, ...labels.filter((label) => label.key !== "pool")]
}

function trimName(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`${flag} cannot be empty`)
  return trimmed
}

function delegatedUser(token: string | undefined): boolean {
  if (!token) return false
  const payload = decodeJwtPayload(token)
  const id = payload?.delegatedUserAuthId
  return typeof id === "string" && id.length > 0
}
