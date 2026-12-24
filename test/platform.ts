import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * Directory junctions work even when Windows denies symlink creation.
 * Only fixtures that require a file symlink need to check the privilege.
 */
export const directoryLinkType = process.platform === "win32" ? "junction" : "dir"

export function probeFileSymlinks(): boolean {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-link-"))
  try {
    const target = path.join(root, "file")
    fs.writeFileSync(target, "")
    try {
      fs.symlinkSync(target, path.join(root, "link"))
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EPERM" || code === "EACCES") return false
      throw error
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

export const canSymlinkFiles = process.platform !== "win32" || probeFileSymlinks()

/**
 * True on Windows, where a test of a POSIX-only feature is skipped:
 * `test.skipIf(posixOnly)(...)`. These features have no Windows form by
 * design: the bash/sh review, eval and live harness scripts and the python3
 * fixtures they drive (signals, process groups, FIFOs, `fcntl`), POSIX shell
 * wrappers, `ps`-based PID-reuse detection (`pidReusedSince` trusts the PID on
 * Windows), and managed background terminals (`createManagedTerminal` refuses
 * win32; OpenCode 2 on Windows runs commands in its native shell). A test that
 * only assumed POSIX paths, binaries or permission bits is made portable
 * instead of skipped.
 */
export const posixOnly = process.platform === "win32"

/**
 * Whether files carry POSIX permission bits. Windows reports `0o666` (or
 * `0o444` read-only) for every file, so `mode & 0o777` assertions hold only
 * where this is true; the rest of such a test still runs on Windows.
 */
export const posixModes = process.platform !== "win32"

/** Characters Windows refuses in a file name: `<>:"|?*` and control characters. */
const WINDOWS_FORBIDDEN_NAME = /[<>:"|?*\u0000-\u001f]/

/**
 * Whether this platform's file system can hold `name`. Use it to drop only the
 * parameter cases Windows cannot create; POSIX keeps every case.
 */
export function canCreateFileName(name: string): boolean {
  return process.platform !== "win32" || !WINDOWS_FORBIDDEN_NAME.test(name)
}

/**
 * Run `body` with `process.platform` reading `platform`, so the Windows
 * decisions in `src/` are tested on every system. Only the name changes: file
 * system calls keep the real system's behavior, so emulate what Windows does
 * differently (see `test/windows-files.ts`).
 */
export async function onPlatform<T>(platform: NodeJS.Platform, body: () => T | Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...original, value: platform })
  try {
    return await body()
  } finally {
    Object.defineProperty(process, "platform", original)
  }
}
