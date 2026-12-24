import { afterEach, describe, expect, it, spyOn } from "bun:test"
import fs from "node:fs"
import * as files from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { replaceFile, replaceFileSync } from "../src/fs-replace.js"
import { onPlatform } from "./platform.js"

const roots: string[] = []
const failure = (code: string) => Object.assign(new Error(`${code}: rename`), { code })

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

/** Both forms behind one signature, with `rename` failing as scripted before it goes through. */
const forms = [
  {
    name: "replaceFile",
    replace: (source: string, target: string) => replaceFile(source, target),
    script(errors: Error[]) {
      const { rename } = files
      return spyOn(files, "rename").mockImplementation(async (from, to) => {
        const error = errors.shift()
        if (error) throw error
        await rename(from, to)
      })
    },
  },
  {
    name: "replaceFileSync",
    replace: async (source: string, target: string) => replaceFileSync(source, target),
    script(errors: Error[]) {
      const { renameSync } = fs
      return spyOn(fs, "renameSync").mockImplementation((from, to) => {
        const error = errors.shift()
        if (error) throw error
        renameSync(from, to)
      })
    },
  },
]

describe.each(forms)("$name", ({ replace, script }) => {
  function pair() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-fs-replace-"))
    roots.push(root)
    const source = path.join(root, "new")
    const target = path.join(root, "file")
    fs.writeFileSync(source, "newer")
    fs.writeFileSync(target, "older")
    return { source, target }
  }

  it.each(["EPERM", "EACCES", "EBUSY"])("waits on Windows while a reader holds the target (%s)", async (code) => {
    const { source, target } = pair()
    const rename = script([failure(code), failure(code)])
    try {
      await onPlatform("win32", () => replace(source, target))
      expect(rename).toHaveBeenCalledTimes(3)
    } finally { rename.mockRestore() }
    expect(fs.readFileSync(target, "utf8")).toBe("newer")
    expect(fs.existsSync(source)).toBe(false)
  })

  it("stops waiting on Windows with the system's own error and leaves the target", async () => {
    const { source, target } = pair()
    const errors = Array.from({ length: 100 }, () => failure("EPERM"))
    const last = errors.at(-1)!
    const rename = script(errors)
    const started = performance.now()
    try {
      await expect(onPlatform("win32", () => replace(source, target))).rejects.toMatchObject({ code: "EPERM" })
      expect(performance.now() - started).toBeLessThan(5_000)
      expect(rename.mock.calls.length).toBeGreaterThan(3)
      expect(errors).toContain(last)
    } finally { rename.mockRestore() }
    expect(fs.readFileSync(target, "utf8")).toBe("older")
  })

  it.each([
    ["linux", "EPERM"],
    ["darwin", "EBUSY"],
    ["win32", "ENOENT"],
  ] as const)("does not retry an error that waiting cannot clear (%s %s)", async (platform, code) => {
    const { source, target } = pair()
    const error = failure(code)
    const rename = script([error])
    try {
      await expect(onPlatform(platform, () => replace(source, target))).rejects.toBe(error)
      expect(rename).toHaveBeenCalledTimes(1)
    } finally { rename.mockRestore() }
  })

  it("does not retry a failure that carries no code", async () => {
    const { source, target } = pair()
    const error = new Error("no code")
    const rename = script([error])
    try {
      await expect(onPlatform("win32", () => replace(source, target))).rejects.toBe(error)
      expect(rename).toHaveBeenCalledTimes(1)
    } finally { rename.mockRestore() }
  })
})

it("replaces a file that a reader closes only later, by the running system's own rules", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-fs-replace-"))
  roots.push(root)
  const source = path.join(root, "new")
  const target = path.join(root, "file")
  fs.writeFileSync(source, "newer")
  fs.writeFileSync(target, "older")
  const reader = await files.open(target, "r")
  const released = Bun.sleep(50).then(() => reader.close())
  try {
    await replaceFile(source, target)
  } finally { await released }
  expect(fs.readFileSync(target, "utf8")).toBe("newer")
})
