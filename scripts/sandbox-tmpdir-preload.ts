// macOS sandbox only: send /tmp paths to the private temp directory.
import fs from "node:fs"
import os from "node:os"

if (process.env.CURSOR_ISOLATE_SANDBOX === "1") {
  const logical = (file: string) => file.replace(/^\/private(?=\/tmp(\/|$))/, "")
  // With TMPDIR under /tmp, the sandbox's own directories are there too.
  const own = [os.tmpdir(), process.cwd(), process.env.HOME, ...(process.env.PATH ?? "").split(":")]
    .filter((dir): dir is string => !!dir).map(logical)
  const redirect = (input: unknown): unknown => {
    if (typeof input !== "string") return input
    const file = logical(input)
    if (file !== "/tmp" && !file.startsWith("/tmp/")) return input
    if (own.some((dir) => file === dir || file.startsWith(`${dir}/`))) return input
    return os.tmpdir() + file.slice("/tmp".length)
  }

  const wrapFirst = (fn: (...args: any[]) => unknown) => {
    const wrapped = function (this: unknown, first: unknown, ...rest: unknown[]) {
      return fn.call(this, redirect(first), ...rest)
    }
    Object.assign(wrapped, fn)
    return wrapped
  }

  for (const name of [
    "mkdtempSync", "mkdirSync", "openSync", "writeFileSync", "readFileSync",
    "rmSync", "rmdirSync", "statSync", "lstatSync", "realpathSync", "accessSync",
    "chmodSync", "unlinkSync", "readdirSync", "existsSync", "appendFileSync",
  ] as const) {
    const original = fs[name]
    if (typeof original === "function") fs[name] = wrapFirst(original) as typeof original
  }

}
