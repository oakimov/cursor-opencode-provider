import { spyOn } from "bun:test"

/**
 * Pass a wait the code sets without waiting it out. Both helpers record the
 * delays the code asked for, so a test still checks the real schedule, and
 * leave every other timer and `Date` alone. Keep one test of each behaviour in
 * real time. Use with `using`, so the timers are put back when the test ends.
 */

/**
 * A shell deadline in real time that still lets a command start and print
 * first. Test files run in parallel, and a busy machine needed over 300 ms.
 */
export const SHELL_DEADLINE_MS = 1_500

/** Timers for which `matches` holds fire after a few milliseconds: for waits nothing races. */
export function shortTimers(matches: (ms: number) => boolean): { delays: number[] } & Disposable {
  const real = globalThis.setTimeout
  const delays: number[] = []
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0, ...args: []) => {
    if (!matches(ms)) return real(run, ms, ...args)
    delays.push(ms)
    return real(run, 5, ...args)
  }) as typeof setTimeout)
  return { delays, [Symbol.dispose]: () => { spy.mockRestore() } }
}

/** Timers for which `matches` holds fire when the test calls `elapse`, unless the code cleared them: for deadlines. */
export function heldTimers(matches: (ms: number) => boolean): { delays: number[]; elapse(): void } & Disposable {
  const [realSet, realClear] = [globalThis.setTimeout, globalThis.clearTimeout]
  const delays: number[] = []
  const held = new Map<unknown, () => void>()
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0, ...args: []) => {
    if (!matches(ms)) return realSet(run, ms, ...args)
    // Keep a native handle for clearTimeout and unref, but no wall-clock callback.
    const timer = realSet(() => {}, ms)
    realClear(timer)
    delays.push(ms)
    held.set(timer, () => run(...args))
    return timer
  }) as typeof setTimeout)
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((timer) => {
    held.delete(timer)
    realClear(timer as Timer)
  }) as typeof clearTimeout)
  return {
    delays,
    elapse() {
      for (const [timer, run] of [...held]) {
        if (held.delete(timer)) run()
      }
    },
    [Symbol.dispose]: () => {
      set.mockRestore()
      clear.mockRestore()
    },
  }
}
