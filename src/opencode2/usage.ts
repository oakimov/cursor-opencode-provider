/**
 * Serves the Cursor account's usage through the `cursor.usage` RPC.
 *
 * Every Location's setup registers its own handler and watch over the shared
 * cache (`usage-cache.ts`), so a fetch by any session, Location or process
 * reaches every client through `changed`. Like Cursor IDE, nothing refreshes
 * while no client is watching: a turn end refreshes only after a client read
 * within the last ten minutes, and only for a session on a Cursor model.
 * While the display is off (`usage-ui.ts`) it reads no login and fetches nothing.
 */

import { CursorAuthError, isRejectedCredentialError } from "../errors.js"
import { errorMessage, trace } from "../debug.js"
import { cursorApiBaseURL, cursorWebsiteURL } from "../plugin-core.js"
import { CURSOR_PROVIDER_ID } from "../shared.js"
import {
  readUsage,
  usageAccountKey,
  UsageAccountChangedError,
  isUsageAccountChanged,
  USAGE_FRESH_MS,
  USAGE_REFRESH_MS,
  watchUsage,
  watchUsageDirectory,
  type UsageState,
} from "../usage-cache.js"
import { confirmUsageTeam, fetchCursorUsage, usageTeamId } from "../usage-fetch.js"
import { setUsageUiEnabled, usageUiEnabled } from "../usage-ui.js"
import { requireCursorAccessToken } from "./integration.js"
import type { PluginContext, RpcRegistration } from "./types.js"
import { cursorUsageRpc } from "./usage-rpc.js"

const CONSUMER_WINDOW_MS = 10 * 60_000

type UsageProvider = Pick<PluginContext["provider"], "get">

/** Prefer the current provider, but a registered provider can have no selection yet. */
async function configuredTeam(provider: UsageProvider | undefined, primaryID: string): Promise<number | undefined> {
  if (!provider) return undefined
  const field = "x-cursor-team-id"
  const ids = primaryID === CURSOR_PROVIDER_ID ? [primaryID] : [primaryID, CURSOR_PROVIDER_ID]
  for (const providerID of ids) {
    try {
      const { data } = await provider.get({ providerID })
      const headers = data.headers as Record<string, string> | Pick<Headers, "get"> | undefined
      const values = typeof headers?.get === "function"
        ? [headers.get(field)].filter(value => value != null)
        : Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() === field).map(([, value]) => value)
      if (!values.length) continue
      return values.length === 1 && typeof values[0] === "string" ? usageTeamId(values[0].trim()) : undefined
    } catch {
      // A host may have only one of the two registrations.
    }
  }
  return undefined
}

/** Read per fetch, like the login's: the environment names the hosts. */
function endpoints() {
  return { apiBaseURL: cursorApiBaseURL(), websiteBaseURL: cursorWebsiteURL() }
}

export interface CursorUsageService {
  /** A session's execution ended; refreshes usage for a Cursor session while a client watches. */
  readonly executionEnded: (sessionID: string) => void
  /** The Cursor credential changed; clients receive the new account's usage. */
  readonly credentialChanged: () => void
  readonly dispose: () => Promise<void>
}

export async function registerCursorUsage(
  ctx: Pick<PluginContext, "rpc" | "integration" | "session"> & { readonly provider?: UsageProvider },
  options: { readonly now?: () => number; readonly cacheRoot?: string } = {},
  primaryID: string = CURSOR_PROVIDER_ID,
): Promise<CursorUsageService | undefined> {
  const rpc = ctx.rpc
  if (!rpc) return undefined
  const now = options.now ?? Date.now
  let disposed = false
  let lastReadAt = Number.NEGATIVE_INFINITY
  // undefined while resolving a switch, null once a read confirmed a disconnect.
  let watching: { readonly key: string; readonly stop: () => void } | null | undefined
  /** Bumped whenever the followed account changes; a read that ends after a bump is stale. */
  let generation = 0
  // Returning to A while B is still checking membership keeps A's watch
  // and generation. Remember which lookup confirmed it most recently.
  let lookup = 0
  let confirmed = 0
  // A credential lookup can span a switch before it has a token to follow.
  let connection = 0
  let registration: RpcRegistration<typeof cursorUsageRpc> | undefined
  const files = options.cacheRoot ? { cacheRoot: options.cacheRoot } : {}
  /** The display switch as clients last heard it. */
  let enabled = true
  let stopSwitch: (() => void) | undefined

  const emit = (state: UsageState) => {
    // While the display is off, usage read or stored meanwhile would turn it back on.
    if (disposed || !registration || (!enabled && !state.disabled)) return
    void registration.events.emit("changed", { ...state }).catch((error: unknown) => {
      trace(`opencode2 usage: changed event failed: ${errorMessage(error)}`)
    })
  }

  // Share a pending membership check and its result over the same freshness
  // window as the reading. Only the current subject and selection can reuse it.
  let selection: { key: string; at: number; result: Promise<number | undefined> } | undefined
  const selectTeam = (token: string, requested: number, maxAgeMs: number) => {
    const key = usageAccountKey(token, requested).key
    if (selection?.key === key && now() - selection.at < maxAgeMs) return selection.result
    selection = { key, at: now(), result: confirmUsageTeam(token, requested, cursorApiBaseURL()) }
    return selection.result
  }

  /** Replace the watch on a switch of either the account or its selected scope. */
  const follow = (token: string, teamId: number | undefined) => {
    const { key } = usageAccountKey(token, teamId)
    if (disposed || watching?.key === key) return
    unfollow()
    // A report the previous account's watch delivers after this is dropped.
    const stop: () => void = watchUsage(token, (state) => {
      if (watching?.stop === stop) emit(state)
    }, { ...files, now, teamId })
    watching = { key, stop }
  }

  const unfollow = () => {
    watching?.stop()
    watching = undefined
    generation++
  }

  const off = (): UsageState => {
    enabled = false
    return { snapshot: null, disabled: true }
  }

  /** Retry once if the host or another read changed accounts before delivery. */
  const serve = async (maxAgeMs: number, ignoreBackoff = false, restarted = false): Promise<UsageState> => {
    if (disposed) return { snapshot: null }
    stopSwitch ??= watchUsageDirectory(followSwitch, files)
    if (!(await usageUiEnabled(files))) return off()
    if (disposed) return { snapshot: null }
    enabled = true

    const order = ++lookup
    const started = connection
    const beforeLookup = generation
    const retry = () => {
      if (restarted || disposed) throw new UsageAccountChangedError()
      return serve(maxAgeMs, ignoreBackoff, true)
    }
    // The display check itself yields. Check account ownership after it, for
    // both a login error and a successful read, before returning or emitting.
    const finish = async (account: number, state: UsageState) => {
      if (disposed) return state
      if (!(await usageUiEnabled(files))) return off()
      return disposed || account === generation ? state : retry()
    }

    let token: string
    try {
      token = await requireCursorAccessToken(ctx.integration)
    } catch (error) {
      if (disposed) return { snapshot: null }
      if (beforeLookup !== generation || (order < confirmed && watching)) return retry()
      if (error instanceof CursorAuthError && error.code === "no_credential") {
        // Concurrent confirmations of the same disconnect do not supersede each other.
        if (watching !== null) {
          unfollow()
          watching = null
        }
        return finish(generation, { snapshot: null, error: "Connect Cursor to see its usage" })
      }
      return finish(generation, { snapshot: null, error: errorMessage(error) })
    }

    const requested = await configuredTeam(ctx.provider, primaryID)
    // Either lookup can outlast a hide, disposal or a newer RPC reading the
    // active credential before OpenCode delivers its switch event.
    if (disposed) return { snapshot: null }
    if (!(await usageUiEnabled(files))) return off()
    if (disposed) return { snapshot: null }
    if (started !== connection) return retry()
    let teamId: number | undefined
    if (requested !== undefined) {
      teamId = await selectTeam(token, requested, maxAgeMs)
      if (disposed) return { snapshot: null }
      if (!(await usageUiEnabled(files))) return off()
      if (disposed) return { snapshot: null }
      if (started !== connection) return retry()
    }
    if ((beforeLookup !== generation || order < confirmed) && watching?.key !== usageAccountKey(token, teamId).key) return retry()
    confirmed = Math.max(confirmed, order)
    follow(token, teamId)
    const account = generation
    // A superseded fetch must leave no failure backoff in the shared cache.
    const checkAccount = () => {
      if (account !== generation || !enabled) throw new UsageAccountChangedError()
    }
    try {
      const state = await readUsage(token, {
        teamId,
        maxAgeMs,
        ignoreBackoff,
        now,
        ...files,
        fetch: async (current) => {
          checkAccount()
          try {
            return await fetchCursorUsage(current, { ...endpoints(), now, teamId })
          } catch (error) {
            // A rejected token is renewed once, like a Run's (`callCredential`).
            if (!isRejectedCredentialError(error)) throw error
            checkAccount()
            let renewed: string
            try {
              renewed = await requireCursorAccessToken(ctx.integration, { forceRefresh: true })
            } finally {
              checkAccount()
            }
            // The active login may now be another account, whose usage is not this one's.
            if (usageAccountKey(renewed).key !== usageAccountKey(current).key) throw new UsageAccountChangedError()
            if (requested !== undefined) {
              // The expired credential may have failed the membership check as well.
              selection = undefined
              const renewedTeam = await selectTeam(renewed, requested, maxAgeMs)
              checkAccount()
              if (renewedTeam !== teamId) throw new UsageAccountChangedError()
            }
            return fetchCursorUsage(renewed, { ...endpoints(), now, teamId })
          }
        },
      })
      return finish(account, state)
    } catch (error) {
      if (disposed) {
        if (isUsageAccountChanged(error)) return { snapshot: null }
        throw error
      }
      if (account === generation && !isUsageAccountChanged(error)) throw error
      return retry()
    }
  }

  const followSwitch = async () => {
    if (await usageUiEnabled(files) === enabled) return
    // Not awaited: a fetch must not hold back the directory's other listeners.
    void serve(USAGE_REFRESH_MS)
      .then(emit)
      .catch((error: unknown) => trace(`opencode2 usage: display switch failed: ${errorMessage(error)}`))
  }

  registration = await rpc.register(cursorUsageRpc, {
    get: async (input: { readonly refresh?: boolean } | undefined) => {
      lastReadAt = now()
      const refresh = input?.refresh === true
      return serve(refresh ? USAGE_FRESH_MS : USAGE_REFRESH_MS, refresh)
    },
    setEnabled: async (input: { readonly enabled: boolean; readonly ifUnset?: boolean }) => {
      lastReadAt = now()
      const written = await setUsageUiEnabled(input.enabled, { ...files, ...(input.ifUnset ? { ifUnset: true } : {}) })
      const state = await serve(USAGE_REFRESH_MS)
      if (written) emit(state)
      return state
    },
  })

  const watched = () => !disposed && now() - lastReadAt <= CONSUMER_WINDOW_MS

  return {
    executionEnded: (sessionID) => {
      if (!watched()) return
      void ctx.session.get({ sessionID })
        .then(async (info) => {
          if (info.model?.providerID !== CURSOR_PROVIDER_ID) return
          emit(await serve(USAGE_FRESH_MS))
        })
        .catch((error: unknown) => trace(`opencode2 usage: turn-end refresh failed: ${errorMessage(error)}`))
    },
    credentialChanged: () => {
      connection++
      selection = undefined
      unfollow()
      if (!watched()) return
      void serve(USAGE_REFRESH_MS)
        .then(emit)
        .catch((error: unknown) => trace(`opencode2 usage: account refresh failed: ${errorMessage(error)}`))
    },
    dispose: async () => {
      disposed = true
      selection = undefined
      unfollow()
      stopSwitch?.()
      await registration?.dispose()
    },
  }
}
