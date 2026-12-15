import { dlopen, FFIType } from "bun:ffi"

/** Windows only: whether this process has a console window (`GetConsoleWindow` is not NULL). */
export function hasConsoleWindow(): boolean {
  const kernel32 = dlopen("kernel32.dll", { GetConsoleWindow: { args: [], returns: FFIType.ptr } })
  try {
    return Boolean(kernel32.symbols.GetConsoleWindow())
  } finally {
    kernel32.close()
  }
}
