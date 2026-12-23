import { afterEach, describe, expect, it } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { USAGE_CACHE_DIR } from "../src/shared.js"
import { setUsageUiEnabled, usageUiEnabled } from "../src/usage-ui.js"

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

  it("ifUnset yields to a choice another process saves", async () => {
    const module = path.join(import.meta.dir, "../src/usage-ui.ts")
    const save = (cacheRoot: string, enabled: boolean, ifUnset: boolean) => Bun.spawn([process.execPath, "-e",
      `const { setUsageUiEnabled } = await import(${JSON.stringify(module)}); await setUsageUiEnabled(${enabled}, ${JSON.stringify({ cacheRoot, env: {}, ifUnset })})`,
    ], { stdin: "ignore", stdout: "ignore", stderr: "inherit" }).exited
    await Promise.all(Array.from({ length: 4 }, async () => {
      const cacheRoot = await root()
      expect(await Promise.all([save(cacheRoot, false, true), save(cacheRoot, true, false)])).toEqual([0, 0])
      expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(true)
    }))
  })

  it("saves after a save that failed", async () => {
    const cacheRoot = await root()
    await writeFile(path.join(cacheRoot, USAGE_CACHE_DIR), "not a directory")
    for (const ifUnset of [true, false]) {
      await expect(setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset })).rejects.toThrow()
    }
    await rm(path.join(cacheRoot, USAGE_CACHE_DIR))
    expect(await setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset: true })).toBe(true)
  })

  it("ifUnset replaces a file it cannot use", async () => {
    const cacheRoot = await root()
    await mkdir(path.join(cacheRoot, USAGE_CACHE_DIR))
    for (const content of ["", '{"version":2,"variable":"","enabled":true}', '{"version":1,"variable":"","enabled":"no"}']) {
      await writeFile(path.join(cacheRoot, USAGE_CACHE_DIR, "ui.json"), content)
      expect([content, await setUsageUiEnabled(false, { cacheRoot, env: env(), ifUnset: true })]).toEqual([content, true])
      expect(await usageUiEnabled({ cacheRoot, env: env() })).toBe(false)
    }
  })
})
