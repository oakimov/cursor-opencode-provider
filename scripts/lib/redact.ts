// Strips credentials from text that is saved or printed as diagnostics. The
// patterns are shared with keep_output.py.
import patterns from "./secret-patterns.json" with { type: "json" }

export const REDACTED = "[redacted]"

const tokens = patterns.tokens.map((source) => new RegExp(source, "g"))
const keyStart = new RegExp(patterns.keyStart)
const keyBody = new RegExp(patterns.keyBody)
const keyEnd = new RegExp(patterns.keyEnd)
const secretName = new RegExp(patterns.environmentNames, "i")

const XML = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" } as const

/**
 * Values of variables named like a credential, longest first, one per line of a
 * multi-line value, also as JSON and XML write them.
 */
function secretValues(environment: Record<string, string | undefined>): string[] {
  const values = new Set<string>()
  for (const [name, value] of Object.entries(environment)) {
    if (!value || !secretName.test(name)) continue
    for (const part of [value, ...value.split(/\r?\n|\\n/)]) {
      const text = part.trim()
      if (text.length < patterns.environmentMinimum) continue
      for (const form of [text, JSON.stringify(text).slice(1, -1), text.replace(/[&<>"']/g, (mark) => XML[mark as keyof typeof XML])]) values.add(form)
    }
  }
  return [...values].sort((a, b) => b.length - a.length)
}

/**
 * Returns a function that strips credentials from one line at a time. It
 * remembers a private key that has started, so the key's later lines go too.
 */
export function lineRedactor(environment: Record<string, string | undefined> = process.env): (line: string) => string {
  const values = secretValues(environment)
  let inKey = false
  return (line) => {
    if (inKey) {
      if (keyBody.test(line)) return REDACTED
      inKey = false
      line = line.replace(keyEnd, REDACTED)
    }
    for (const value of values) line = line.replaceAll(value, REDACTED)
    for (const token of tokens) line = line.replace(token, REDACTED)
    if (keyStart.test(line)) {
      inKey = true
      line = line.replace(keyStart, REDACTED)
    }
    return line
  }
}

/** Strips credentials from a whole text. */
export function redactor(environment: Record<string, string | undefined> = process.env): (text: string) => string {
  const known = { ...environment }
  return (text) => {
    const line = lineRedactor(known)
    return text.split("\n").map(line).join("\n")
  }
}
