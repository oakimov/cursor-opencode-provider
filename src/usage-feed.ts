/**
 * The usage state the OpenCode 2.x TUI shows, read from the server plugin's
 * `cursor.usage` RPC. Reactive through the host's own `solid-js`; the server's
 * shared cache keeps every client on one fetch.
 */

import { createSignal, type Accessor } from "solid-js"
import type { UsageState } from "./usage-cache.js"

/** The server refreshes a watched snapshot after five minutes (`USAGE_REFRESH_MS`). */
export const USAGE_POLL_MS = 5 * 60_000
/** Relative reset times and the pace move with the clock. */
export const USAGE_CLOCK_MS = 30_000
/**
 * A client can start before the server plugin registers `cursor.usage` (the
 * call then fails), so first answers are retried with a growing delay.
 */
const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000

/** The `cursor.usage` RPC client as the host's `client.rpc(definition)` returns it. */
export interface UsageClient {
  readonly get: (input: { readonly refresh?: boolean }) => Promise<unknown>
  readonly setEnabled: (input: { readonly enabled: boolean }) => Promise<unknown>
  readonly events: {
    readonly on: (name: "changed", handler: (event: { readonly data?: unknown }) => void) => () => void
  }
}

export interface UsageFeed {
  readonly state: Accessor<UsageState>
  /** The server answered once: a host without the server plugin shows nothing. */
  readonly reached: Accessor<boolean>
  /** The clock the relative times read, ticking every `USAGE_CLOCK_MS`. */
  readonly now: Accessor<number>
  /** Reads the state; `refresh` asks the server to refetch unless its data is under 30 s old. */
  readonly load: (refresh?: boolean) => void
  /** Turns the display on or off for every client of the server; resolves `true` when applied. */
  readonly setEnabled: (enabled: boolean) => Promise<boolean>
  readonly dispose: () => void
}

function usageState(value: unknown): UsageState | undefined {
  if (!value || typeof value !== "object" || !("snapshot" in value)) return undefined
  return value as UsageState
}

/** The client rejects with an `Error` or a plain `{ type, message }` RPC failure. */
function errorText(error: unknown): string {
  const message = (error as { readonly message?: unknown } | null)?.message
  return typeof message === "string" ? message : String(error)
}

/**
 * Reads now, then every `USAGE_POLL_MS`, and follows the `changed` event once
 * the RPC answered (before the server registers it, the client's event stream
 * can end for good). While the display is off the server answers without
 * fetching, and the event or a poll reports when it is on again. `onReached`
 * runs once, after the first answer.
 */
export function createUsageFeed(client: UsageClient, onReached: () => void): UsageFeed {
  const [state, setState] = createSignal<UsageState>({ snapshot: null })
  const [reached, setReached] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  let loading = false
  let loadedAt = Number.NEGATIVE_INFINITY
  let retryDelay = FIRST_RETRY_MS
  let retry: ReturnType<typeof setTimeout> | undefined
  /** Bumped by the switch, so a read it overtook cannot undo it. */
  let generation = 0
  let unsubscribe: (() => void) | undefined
  let disposed = false

  const apply = (value: unknown) => {
    const next = usageState(value)
    if (!next) return false
    setState(next)
    setReached(true)
    return true
  }

  const answered = (value: unknown) => {
    if (disposed || !apply(value)) return false
    retryDelay = FIRST_RETRY_MS
    if (!unsubscribe) {
      unsubscribe = client.events.on("changed", (event) => { apply(event.data) })
      onReached()
    }
    return true
  }

  const failed = (error: unknown) => {
    if (disposed) return
    if (reached()) setState({ ...state(), error: errorText(error) })
  }

  const scheduleRetry = () => {
    if (retry || disposed || reached()) return
    retry = setTimeout(() => {
      retry = undefined
      load()
    }, retryDelay)
    ;(retry as unknown as { unref?: () => void }).unref?.()
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS)
  }

  const load = (refresh = false) => {
    if (loading || disposed) return
    loading = true
    loadedAt = Date.now()
    const current = generation
    void client.get(refresh ? { refresh: true } : {})
      .then((value) => { if (current === generation) answered(value) })
      .catch(failed)
      .finally(() => {
        loading = false
        scheduleRetry()
      })
  }

  const clock = setInterval(() => {
    setNow(Date.now())
    if (Date.now() - loadedAt >= USAGE_POLL_MS) load()
  }, USAGE_CLOCK_MS)
  ;(clock as unknown as { unref?: () => void }).unref?.()

  load()

  return {
    state,
    reached,
    now,
    load,
    setEnabled: (enabled) => {
      const current = ++generation
      return client.setEnabled({ enabled }).then(
        (value) => current === generation && answered(value),
        (error) => {
          if (current === generation) failed(error)
          return false
        },
      )
    },
    dispose: () => {
      disposed = true
      clearInterval(clock)
      if (retry) clearTimeout(retry)
      unsubscribe?.()
    },
  }
}
