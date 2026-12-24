import { spyOn } from "bun:test"
import * as files from "node:fs/promises"
import path from "node:path"

/**
 * Windows' rule for replacing an open file, on any system: `rename` onto a path
 * that a handle from `open` still has open fails with EPERM. `held` counts those
 * handles for a path, and `refused` the renames the rule turned down.
 */
export function refuseReplacingOpenFiles() {
  const { open, rename } = files
  const opened: { target: string, handle: files.FileHandle }[] = []
  const held = (target: string) =>
    opened.filter((entry) => entry.target === path.resolve(target) && entry.handle.fd !== -1).length
  const refused: string[] = []
  const opens = spyOn(files, "open").mockImplementation((async (...args: Parameters<typeof files.open>) => {
    const handle = await open(...args)
    opened.push({ target: path.resolve(String(args[0])), handle })
    return handle
  }) as typeof files.open)
  const renames = spyOn(files, "rename").mockImplementation(async (from, to) => {
    if (held(String(to)) > 0) {
      refused.push(String(to))
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" })
    }
    await rename(from, to)
  })
  return {
    held,
    refused,
    restore() {
      opens.mockRestore()
      renames.mockRestore()
    },
  }
}
