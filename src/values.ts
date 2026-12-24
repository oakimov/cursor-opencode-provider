/** Structural wire values, including objects with a prototype. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

export function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : ""
}
