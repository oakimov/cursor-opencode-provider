/**
 * Whether clients show Cursor usage: one switch for every TUI and desktop
 * window, held by the server because both read it there (a desktop plugin has
 * no access to the environment).
 *
 * `CURSOR_USAGE_UI` sets it (`0` off, `1` or unset on). `/cursor-usage` flips
 * it for every session, Location and process through
 * `<host cache>/cursor-usage/ui.json`. The file names the variable's value it
 * was written under and counts only while that is unchanged, so setting the
 * variable always takes effect.
 */

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { opencodeGlobalCacheDir } from "./context/paths.js"
import { USAGE_CACHE_DIR } from "./shared.js"

export const CURSOR_USAGE_UI_ENV = "CURSOR_USAGE_UI"

const CHOICE_VERSION = 1

export interface UsageUiOptions {
  readonly cacheRoot?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

/** The variable's trimmed value; empty is the same as unset. */
function variable(options: UsageUiOptions): string {
  return (options.env ?? process.env)[CURSOR_USAGE_UI_ENV]?.trim().toLowerCase() ?? ""
}

function choiceFile(options: UsageUiOptions): string {
  return path.join(options.cacheRoot ?? opencodeGlobalCacheDir(), USAGE_CACHE_DIR, "ui.json")
}

/** The saved choice, whatever the variable's value it was made under. */
async function readUsageUiChoice(
  options: UsageUiOptions,
): Promise<{ readonly enabled: boolean; readonly variable: unknown } | undefined> {
  try {
    const choice = JSON.parse(await readFile(choiceFile(options), "utf8")) as Record<string, unknown> | null
    if (choice?.version === CHOICE_VERSION && typeof choice.enabled === "boolean") {
      return { enabled: choice.enabled, variable: choice.variable }
    }
  } catch {
    // Never toggled, or unreadable: the variable decides.
  }
  return undefined
}

export async function usageUiEnabled(options: UsageUiOptions = {}): Promise<boolean> {
  const saved = await readUsageUiChoice(options)
  const value = variable(options)
  if (saved?.variable === value) return saved.enabled
  return value !== "0" && value !== "false"
}

/**
 * Saves the choice; false when `ifUnset` found one saved before. That includes
 * one the variable has since overruled, or the caller would overrule it in turn.
 */
export async function setUsageUiEnabled(
  enabled: boolean,
  options: UsageUiOptions & { readonly ifUnset?: boolean } = {},
): Promise<boolean> {
  if (options.ifUnset && (await readUsageUiChoice(options)) !== undefined) return false
  const file = choiceFile(options)
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = path.join(path.dirname(file), `.ui.json.${process.pid}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify({ version: CHOICE_VERSION, enabled, variable: variable(options) }), { mode: 0o600, flag: "wx" })
    await rename(temporary, file)
    return true
  } finally {
    await unlink(temporary).catch(() => {})
  }
}
