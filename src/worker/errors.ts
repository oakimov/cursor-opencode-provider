/** Connect status names the bridge puts in a Frame error payload. */
export class WorkerConnectError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "WorkerConnectError"
    this.code = code
  }
}

export function connectErrorPayload(error: unknown): string {
  const code = error instanceof WorkerConnectError ? error.code : "internal"
  const message = error instanceof Error ? error.message : String(error)
  return JSON.stringify({ kind: "connect_error", code, message })
}

export function claimRejectionPayload(reason: string, message = reason, legacyMarker?: string): string {
  return JSON.stringify({
    kind: "bridge_error",
    code: "failed_precondition",
    message,
    detail: { kind: "claim_worker_rejection", reason },
    ...(legacyMarker ? { legacyMarker } : {}),
  })
}
