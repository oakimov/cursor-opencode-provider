/**
 * Work for the end of every test. `test/preload.ts` runs it after the test's
 * own hooks. Bun runs those hooks for a test that timed out and lets its body
 * keep running, so this is where process-wide state that a body holds is put
 * back before the next test starts.
 */
const work = new Set<() => void>()

export function atTestEnd(run: () => void): void {
  work.add(run)
}

export function runTestEnd(): void {
  for (const run of work) run()
}

/**
 * Work for the end of the run, before `test/preload.ts` checks TMPDIR: what a
 * timed-out test left behind is removed here when its own cleanup never ends.
 */
const runEnd = new Set<() => Promise<void>>()

export function atRunEnd(run: () => Promise<void>): void {
  runEnd.add(run)
}

export async function runRunEnd(): Promise<void> {
  for (const run of runEnd) await run()
}
