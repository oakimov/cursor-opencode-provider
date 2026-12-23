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
 * A client can start or reconnect before the server plugin registers
 * `cursor.usage` (the call then fails), so a failed read is retried with a
 * growing delay.
 */
const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000

/** The `cursor.usage` RPC client as the host's `client.rpc(definition)` returns it. */
export interface UsageClient {
  readonly get: (input: { readonly refresh?: boolean }) => Promise<unknown>
  readonly setEnabled: (input: { readonly enabled: boolean; readonly ifUnset?: boolean }) => Promise<unknown>
}

export interface UsageFeed {
  readonly state: Accessor<UsageState>
  /** The server answered once: a host without the server plugin shows nothing. */
  readonly reached: Accessor<boolean>
  /** The clock the relative times read, ticking every `USAGE_CLOCK_MS`. */
  readonly now: Accessor<number>
  /** Reads the state; `refresh` asks the server to refetch unless its data is under 30 s old. */
  readonly load: (refresh?: boolean) => void
  /** Reads anew after the event stream opened: a restarted server may have other settings. */
  readonly reconnected: () => void
  /** Takes the state a `changed` event carries. */
  readonly changed: (data: unknown) => void
  /** Turns the display on or off for every client of the server; `ifUnset` leaves an existing saved choice alone. */
  readonly setEnabled: (enabled: boolean, options?: { readonly ifUnset?: boolean }) => void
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
 * Reads now, then every `USAGE_POLL_MS`; the caller passes on the `changed`
 * event and reconnects. While the display is off the server answers without
 * fetching, and the event or a poll reports when it is on again. `onAnswer`
 * runs for every state the server reports, never for a failed call.
 */
export function createUsageFeed(client: UsageClient, onAnswer: (state: UsageState, fromSwitch: boolean) => void): UsageFeed {
  const [state, setState] = createSignal<UsageState>({ snapshot: null })
  const [reached, setReached] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  let loading = false
  let loadedAt = Number.NEGATIVE_INFINITY
  let retryDelay = FIRST_RETRY_MS
  let retry: ReturnType<typeof setTimeout> | undefined
  /** Bumped by the switch and by each change, so an answer they overtook cannot undo them. */
  let generation = 0
  /** Bumped by the switch alone. */
  let flips = 0
  let disposed = false

  const apply = (value: unknown, fromSwitch = false) => {
    const next = usageState(value)
    if (!next) return false
    setState(next)
    setReached(true)
    onAnswer(next, fromSwitch)
    return true
  }

  const clearRetry = () => {
    if (retry) clearTimeout(retry)
    retry = undefined
    retryDelay = FIRST_RETRY_MS
  }

  const answered = (value: unknown, fromSwitch = false) => {
    if (disposed || !apply(value, fromSwitch)) return false
    clearRetry()
    return true
  }

  const failed = (error: unknown) => {
    if (disposed) return
    if (reached()) setState({ ...state(), error: errorText(error) })
  }

  const scheduleRetry = () => {
    if (retry || disposed) return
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
    let settled = false
    void client.get(refresh ? { refresh: true } : {})
      .then((value) => { settled = current === generation ? answered(value) : reached() })
      .catch((error: unknown) => {
        if (current === generation) failed(error)
        else settled = reached()
      })
      .finally(() => {
        loading = false
        if (!settled) scheduleRetry()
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
    reconnected: () => {
      clearRetry()
      load()
    },
    changed: (data) => {
      if (disposed || !usageState(data)) return
      // First: applying it can send the switch, whose answer is newer.
      generation++
      apply(data)
    },
    setEnabled: (enabled, options) => {
      const current = ++generation
      const flip = ++flips
      // A later flip of the switch decides; this one's answer or failure is old.
      void client.setEnabled(options?.ifUnset ? { enabled, ifUnset: true } : { enabled })
        .then((value) => {
          if (disposed || flip !== flips) return
          if (current === generation) {
            answered(value, true)
            return
          }
          // A change is newer than this answer, which still says that the server took the switch.
          const taken = usageState(value)
          if (taken) onAnswer(taken, true)
        })
        .catch((error: unknown) => { if (flip === flips) failed(error) })
    },
    dispose: () => {
      disposed = true
      clearInterval(clock)
      clearRetry()
    },
  }
}
