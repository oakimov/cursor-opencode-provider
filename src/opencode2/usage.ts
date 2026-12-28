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
import { fetchCursorUsage } from "../usage-fetch.js"
import { setUsageUiEnabled, usageUiEnabled } from "../usage-ui.js"
import { requireCursorAccessToken } from "./integration.js"
import type { PluginContext, RpcRegistration } from "./types.js"
import { cursorUsageRpc } from "./usage-rpc.js"

const CONSUMER_WINDOW_MS = 10 * 60_000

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
  ctx: Pick<PluginContext, "rpc" | "integration" | "session">,
  options: { readonly now?: () => number; readonly cacheRoot?: string } = {},
): Promise<CursorUsageService | undefined> {
  const rpc = ctx.rpc
  if (!rpc) return undefined
  const now = options.now ?? Date.now
  let disposed = false
  let lastReadAt = Number.NEGATIVE_INFINITY
  let watching: { readonly key: string; readonly stop: () => void } | undefined
  /** Bumped whenever the followed account changes; a read that ends after a bump is stale. */
  let generation = 0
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

  /** Follows the active account: one watch, replaced when the token's account changes. */
  const follow = (token: string) => {
    const { key } = usageAccountKey(token)
    if (disposed || watching?.key === key) return
    unfollow()
    // A report the previous account's watch delivers after this is dropped.
    const stop: () => void = watchUsage(token, (state) => {
      if (watching?.stop === stop) emit(state)
    }, { ...files, now })
    watching = { key, stop }
  }

  const unfollow = () => {
    watching?.stop()
    watching = undefined
    generation++
  }

  /**
   * The active account's usage. A read the login switch overtook (its fetch's
   * renewal found another account, or another read followed one meanwhile) is
   * read again for the current account; `restarted`: once already.
   */
  const read = async (maxAgeMs: number, ignoreBackoff = false, restarted = false): Promise<UsageState> => {
    const started = connection
    const retry = () => {
      if (restarted || disposed) throw new UsageAccountChangedError()
      return read(maxAgeMs, ignoreBackoff, true)
    }
    let token: string
    try {
      token = await requireCursorAccessToken(ctx.integration)
    } catch (error) {
      if (started !== connection) return retry()
      if (error instanceof CursorAuthError && error.code === "no_credential") {
        // No account: another process's writes to the last one's usage are not news.
        unfollow()
        return { snapshot: null, error: "Connect Cursor to see its usage" }
      }
      return { snapshot: null, error: errorMessage(error) }
    }
    if (started !== connection) return retry()
    follow(token)
    const account = generation
    let state: UsageState
    try {
      state = await readUsage(token, {
        maxAgeMs,
        ignoreBackoff,
        now,
        ...files,
        fetch: async (current) => {
          try {
            return await fetchCursorUsage(current, { ...endpoints(), now })
          } catch (error) {
            // A rejected token is renewed once, like a Run's (`callCredential`).
            if (!isRejectedCredentialError(error)) throw error
            const renewed = await requireCursorAccessToken(ctx.integration, { forceRefresh: true })
            // The active login may now be another account, whose usage is not this one's.
            if (usageAccountKey(renewed).key !== usageAccountKey(current).key) throw new UsageAccountChangedError()
            return fetchCursorUsage(renewed, { ...endpoints(), now })
          }
        },
      })
    } catch (error) {
      if (!isUsageAccountChanged(error)) throw error
      return retry()
    }
    // A disposed service reads nothing more; nobody receives its answer.
    if (generation === account || disposed) return state
    return retry()
  }

  const off = (): UsageState => {
    enabled = false
    return { snapshot: null, disabled: true }
  }

  /** The usage clients get: `disabled` while the display is off. */
  const serve = async (maxAgeMs: number, ignoreBackoff = false): Promise<UsageState> => {
    // Another Location or process can turn the display off or on.
    if (!disposed) stopSwitch ??= watchUsageDirectory(followSwitch, files)
    if (!(await usageUiEnabled(files))) return off()
    enabled = true
    const state = await read(maxAgeMs, ignoreBackoff)
    return await usageUiEnabled(files) ? state : off()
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
      unfollow()
      if (!watched()) return
      void serve(USAGE_REFRESH_MS)
        .then(emit)
        .catch((error: unknown) => trace(`opencode2 usage: account refresh failed: ${errorMessage(error)}`))
    },
    dispose: async () => {
      disposed = true
      unfollow()
      stopSwitch?.()
      await registration?.dispose()
    },
  }
}
