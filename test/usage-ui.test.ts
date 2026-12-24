import { afterEach, describe, expect, it, spyOn } from "bun:test"
import * as files from "node:fs/promises"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { USAGE_CACHE_DIR } from "../src/shared.js"
import { setUsageUiEnabled, usageUiEnabled } from "../src/usage-ui.js"
import { onPlatform } from "./platform.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function root(): Promise<string> {
  const value = await mkdtemp(path.join(os.tmpdir(), "cursor-usage-ui-"))
  roots.push(value)
  return value
}

const env = (value?: string) => value === undefined ? {} : { CURSOR_USAGE_UI: value }

describe("CURSOR_USAGE_UI", () => {
  it("is on unless the variable is 0", async () => {
    const cacheRoot = await root()
    const enabled = (value?: string) => usageUiEnabled({ cacheRoot, env: env(value) })
    for (const value of [undefined, "", "1", "true"]) expect([value, await enabled(value)]).toEqual([value, true])
    for (const value of ["0", " 0 ", "false", "FALSE"]) expect([value, await enabled(value)]).toEqual([value, false])
  })

  it("is flipped by a saved choice either way", async () => {
    const cacheRoot = await root()
    await setUsageUiEnabled(false, { cacheRoot, env: env() })
    expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(false)
    await setUsageUiEnabled(true, { cacheRoot, env: env("0") })
    expect(await usageUiEnabled({ cacheRoot, env: env("0") })).toBe(true)
    expect(await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).toEqual(["ui.json"])
  })

  it("forgets the choice once the variable changes, so setting it always takes effect", async () => {
    const cacheRoot = await root()
    await setUsageUiEnabled(false, { cacheRoot, env: env() })
    expect(await usageUiEnabled({ cacheRoot, env: env("1") })).toBe(true)
    await setUsageUiEnabled(true, { cacheRoot, env: env("1") })
    expect(await usageUiEnabled({ cacheRoot, env: env("0") })).toBe(false)
  })

  it("falls back to the variable for a file it cannot use", async () => {
    const cacheRoot = await root()
    await mkdir(path.join(cacheRoot, USAGE_CACHE_DIR))
    for (const content of ["", "null", "{}", '{"version":2,"variable":"","enabled":false}', '{"version":1,"variable":"","enabled":"no"}']) {
      await writeFile(path.join(cacheRoot, USAGE_CACHE_DIR, "ui.json"), content)
      expect([content, await usageUiEnabled({ cacheRoot, env: env() })]).toEqual([content, true])
    }
  })

  it("ifUnset writes when no choice is saved and preserves an explicit choice", async () => {
    const cacheRoot = await root()
    expect(await setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset: true })).toBe(true)
    expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(false)
    expect(await setUsageUiEnabled(true, { cacheRoot, env: env() })).toBe(true)
    expect(await setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset: true })).toBe(false)
    expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(true)
  })

  it("ifUnset leaves a changed variable in charge once any choice was saved", async () => {
    const cacheRoot = await root()
    await setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset: true })
    expect(await setUsageUiEnabled(false, { cacheRoot, env: env("1"), ifUnset: true })).toBe(false)
    expect(await usageUiEnabled({ cacheRoot, env: env("1") })).toBe(true)
  })

  it("ifUnset never replaces a choice saved at the same time", async () => {
    for (const content of [undefined, "", '{"version":2}']) {
      for (const showFirst of [true, false]) {
        const cacheRoot = await root()
        if (content !== undefined) {
          await mkdir(path.join(cacheRoot, USAGE_CACHE_DIR))
          await writeFile(path.join(cacheRoot, USAGE_CACHE_DIR, "ui.json"), content)
        }
        const show = () => setUsageUiEnabled(true, { cacheRoot, env: env() })
        const hide = () => setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset: true })
        await Promise.all(showFirst ? [show(), hide()] : [hide(), show()])
        expect([content, showFirst, await usageUiEnabled({ cacheRoot, env: env() })]).toEqual([content, showFirst, true])
        expect(await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))).toEqual(["ui.json"])
      }
    }
  })

  it.each([true, false])("waits on Windows while another client reads the saved choice (ifUnset %p)", async (ifUnset) => {
    const cacheRoot = await root()
    const { rename } = files
    const busy = spyOn(files, "rename").mockImplementationOnce(async () => {
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" })
    }).mockImplementation(rename)
    try {
      expect(await onPlatform("win32", () => setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset }))).toBe(true)
      expect(busy).toHaveBeenCalledTimes(2)
    } finally { busy.mockRestore() }
    expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(false)
  })

  it("ifUnset yields to a choice another process or package copy saves at the same time", async () => {
    const module = path.join(import.meta.dir, "../src/usage-ui.ts")
    /** Repeats the pair of saves on its own roots; a signal file starts both sides together. */
    const run = (roots: readonly string[], enabled: boolean, ifUnset: boolean) => Bun.spawn([process.execPath, "-e", `
      const { existsSync, writeFileSync } = await import("node:fs")
      const { setUsageUiEnabled } = await import(${JSON.stringify(module)})
      const deadline = Date.now() + 15_000
      for (const cacheRoot of ${JSON.stringify(roots)}) {
        writeFileSync(cacheRoot + "/ready-${enabled}", "")
        while (!existsSync(cacheRoot + "/ready-${!enabled}")) if (Date.now() > deadline) process.exit(1)
        await setUsageUiEnabled(${enabled}, { cacheRoot, env: {}, ifUnset: ${ifUnset} })
      }`,
    ], { stdin: "ignore", stdout: "ignore", stderr: "inherit" }).exited
    const copies = await Promise.all(["a", "b"].map((copy) => import(`../src/usage-ui.ts?copy=${copy}`))) as (typeof import("../src/usage-ui.js"))[]
    for (const content of [undefined, "", '{"version":2}']) {
      const prepared = async () => {
        const cacheRoot = await root()
        await mkdir(path.join(cacheRoot, USAGE_CACHE_DIR))
        if (content !== undefined) await writeFile(path.join(cacheRoot, USAGE_CACHE_DIR, "ui.json"), content)
        return cacheRoot
      }
      const lost: string[] = []
      const shared = await Promise.all(Array.from({ length: 40 }, prepared))
      expect(await Promise.all([run(shared, false, true), run(shared, true, false)])).toEqual([0, 0])
      for (const cacheRoot of shared) {
        if (!await usageUiEnabled({ cacheRoot, env: env() })) lost.push("process")
        const entries = await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))
        if (entries.includes("ui-initial.json")) lost.push("process-initial")
        await writeFile(path.join(cacheRoot, USAGE_CACHE_DIR, "ui.json"), "")
        if (!await usageUiEnabled({ cacheRoot, env: env() })) lost.push("process-damaged")
      }
      for (let round = 0; round < 40; round++) {
        const cacheRoot = await prepared()
        const saves = [
          () => copies[0]!.setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset: true }),
          () => copies[1]!.setUsageUiEnabled(true, { cacheRoot, env: env() }),
        ]
        await Promise.all((round % 2 ? saves : saves.reverse()).map((save) => save()))
        if (!await usageUiEnabled({ cacheRoot, env: env() })) lost.push("copy")
        const entries = await readdir(path.join(cacheRoot, USAGE_CACHE_DIR))
        if (entries.includes("ui-initial.json")) lost.push("copy-initial")
        await writeFile(path.join(cacheRoot, USAGE_CACHE_DIR, "ui.json"), "")
        if (!await usageUiEnabled({ cacheRoot, env: env() })) lost.push("copy-damaged")
      }
      expect([content, lost]).toEqual([content, []])
    }
  }, 30_000)

  it("saves after a save that failed", async () => {
    const cacheRoot = await root()
    await writeFile(path.join(cacheRoot, USAGE_CACHE_DIR), "not a directory")
    for (const ifUnset of [true, false]) {
      await expect(setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset })).rejects.toThrow()
    }
    await rm(path.join(cacheRoot, USAGE_CACHE_DIR))
    expect(await setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset: true })).toBe(true)
  })

  it("ifUnset saves beside a file it cannot use, which it leaves alone", async () => {
    for (const content of ["", '{"version":2,"variable":"","enabled":true}', '{"version":1,"variable":"","enabled":"no"}']) {
      const cacheRoot = await root()
      const file = path.join(cacheRoot, USAGE_CACHE_DIR, "ui.json")
      await mkdir(path.dirname(file))
      await writeFile(file, content)
      expect([content, await setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset: true })]).toEqual([content, true])
      expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(false)
      expect(await readFile(file, "utf8")).toBe(content)
      expect(await setUsageUiEnabled(true, { cacheRoot, env: env(), ifUnset: true })).toBe(false)
      expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(false)
    }
  })

  it("an explicit choice counts over an initial one written after it, and outlives it", async () => {
    const cacheRoot = await root()
    const directory = path.join(cacheRoot, USAGE_CACHE_DIR)
    await setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset: true })
    const initial = await readFile(path.join(directory, "ui-initial.json"), "utf8")
    await setUsageUiEnabled(true, { cacheRoot, env: env() })
    expect(await readdir(directory)).toEqual(["ui.json"])
    // An `ifUnset` save in another process that found no choice yet, and writes only now.
    await writeFile(path.join(directory, "ui-initial.json"), initial)
    expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(true)
    expect(await usageUiEnabled({ cacheRoot, env: env("0") })).toBe(false)
    // The next explicit choice removes it, so a file damaged later leaves the variable in charge.
    await setUsageUiEnabled(true, { cacheRoot, env: env() })
    await writeFile(path.join(directory, "ui.json"), "")
    expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(true)
  })

  it("keeps the last of several quick flips", async () => {
    const cacheRoot = await root()
    for (const last of [true, false]) {
      await Promise.all(Array.from({ length: 9 }, (_, index) => setUsageUiEnabled(index % 2 === 0 ? last : !last, { cacheRoot, env: env() })))
      expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(last)
    }
  })
})
