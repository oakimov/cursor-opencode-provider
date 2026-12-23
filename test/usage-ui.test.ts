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
