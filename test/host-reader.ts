/**
 * Reads a provider stream as OpenCode does: an `error` part fails the step
 * with its error, on 1.x (upstream `packages/opencode/src/session/llm/ai-sdk.ts`)
 * and on 2.x (upstream `packages/core/src/aisdk.ts`, `streamPartEvents`).
 */
export function hostReader<Part extends { type: string }>(stream: ReadableStream<Part>) {
  const reader = stream.getReader()
  return {
    async read() {
      const result = await reader.read()
      if (!result.done && result.value.type === "error") throw (result.value as { error?: unknown }).error
      return result
    },
    cancel: (reason?: unknown) => reader.cancel(reason),
    releaseLock: () => reader.releaseLock(),
  }
}
