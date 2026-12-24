import { expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { directoryLinkType, probeFileSymlinks } from "./platform.js"

test.each(["EPERM", "EACCES", "EIO"])("file symlink probe cleans up after %s", code => {
  const error = Object.assign(new Error("symlink failed"), { code })
  const symlink = spyOn(fs, "symlinkSync").mockImplementation(() => { throw error })
  try {
    if (code === "EIO") expect(probeFileSymlinks).toThrow(error)
    else expect(probeFileSymlinks()).toBe(false)
    const target = String(symlink.mock.calls[0]![0])
    expect(fs.existsSync(path.dirname(target))).toBe(false)
  } finally { symlink.mockRestore() }
})

test("directory links resolve without the Windows file symlink privilege", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-directory-"))
  try {
    const target = path.join(root, "target")
    const link = path.join(root, "link")
    fs.mkdirSync(target)
    if (process.platform === "win32") expect(directoryLinkType).toBe("junction")
    fs.symlinkSync(target, link, directoryLinkType)
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(target))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
