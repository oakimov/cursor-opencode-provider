import { describe, expect, it, setSystemTime, spyOn } from "bun:test"
import { settles, waitUntil } from "./wait-until.js"

const failureOf = (promise: Promise<unknown>) => promise.then(() => undefined, (error: Error) => error)

describe("waiting for what a test expects", () => {
  it("names the condition and the line that waited for it", async () => {
    const seen: string[] = []
    const error = await failureOf(waitUntil(() => seen.length === 2, 20))
    expect(error?.message).toBe("Still waiting after 20 ms for () => seen.length === 2")
    expect(error?.stack?.split("\n")[1]).toContain("wait-until.test.ts")
    const stuck = await failureOf(settles(new Promise(() => {}), 20))
    expect(stuck?.message).toBe("Still waiting after 20 ms for a promise to settle")
    expect(stuck?.stack?.split("\n")[1]).toContain("wait-until.test.ts")
  })

  it("passes on a condition's own failure, and a promise's value or failure", async () => {
    expect((await failureOf(waitUntil(() => { throw new Error("no such file") })))?.message).toBe("no such file")
    expect(await settles(Promise.resolve("done"))).toBe("done")
    expect((await failureOf(settles(Promise.reject(new Error("refused")))))?.message).toBe("refused")
  })

  it("still waits, and still gives up, while a test holds the timers and the clock", async () => {
    const timers = spyOn(globalThis, "setTimeout").mockImplementation((() => 0) as unknown as typeof setTimeout)
    setSystemTime(0)
    try {
      let asked = 0
      await waitUntil(async () => ++asked === 3)
      expect((await failureOf(waitUntil(() => false, 20)))?.message).toStartWith("Still waiting")
      expect((await failureOf(settles(new Promise(() => {}), 20)))?.message).toStartWith("Still waiting")
    } finally {
      setSystemTime()
      timers.mockRestore()
    }
  })
})
