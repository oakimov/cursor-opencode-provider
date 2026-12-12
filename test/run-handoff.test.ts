import { afterEach, describe, expect, it } from "bun:test"
import { onRunHandoff, requestRunHandoff } from "../src/run-handoff.js"

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

describe("requestRunHandoff", () => {
  it("asks every other copy, sums what they released, and counts a copy that failed as busy", async () => {
    const asked: string[] = []
    disposers.push(onRunHandoff("self", async (id) => {
      asked.push(`self:${id}`)
      return { released: 9, busy: true, unfinished: true }
    }))
    disposers.push(onRunHandoff("earlier", async (id) => {
      asked.push(`earlier:${id}`)
      return { released: 1, busy: false, unfinished: true }
    }))
    disposers.push(onRunHandoff("other-location", async () => ({ released: 2, busy: false, unfinished: false })))
    expect(await requestRunHandoff("self", "ses_a")).toEqual({ released: 3, busy: false, unfinished: true })
    expect(asked).toEqual(["earlier:ses_a"])

    disposers.push(onRunHandoff("broken", async () => { throw new Error("copy failed") }))
    expect(await requestRunHandoff("self", "ses_a")).toEqual({ released: 3, busy: true, unfinished: true })
  })

  it("lets a copy re-register, and a stale disposer leaves the newer listener in place", async () => {
    const first = onRunHandoff("copy", async () => ({ released: 1, busy: false, unfinished: false }))
    disposers.push(onRunHandoff("copy", async () => ({ released: 5, busy: false, unfinished: false })))
    first()
    expect((await requestRunHandoff("self", "ses_b")).released).toBe(5)
  })
})
