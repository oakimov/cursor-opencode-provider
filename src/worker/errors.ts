// Cursor CLI connect-pool-worker.js serializes the numeric Connect code
// in Frame.error. The HTTP trailer and the local host RPC use names.
const FRAME_CODES = new Map<string, number>([
  ["canceled", 1], ["unknown", 2], ["invalid_argument", 3], ["deadline_exceeded", 4],
  ["not_found", 5], ["already_exists", 6], ["permission_denied", 7], ["resource_exhausted", 8],
  ["failed_precondition", 9], ["aborted", 10], ["out_of_range", 11], ["unimplemented", 12],
  ["internal", 13], ["unavailable", 14], ["data_loss", 15], ["unauthenticated", 16],
])

export class WorkerConnectError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "WorkerConnectError"
    this.code = code
  }
}

export function connectErrorPayload(error: unknown): string {
  if (!(error instanceof WorkerConnectError)) return String(error)
  const code = FRAME_CODES.get(error.code) ?? FRAME_CODES.get("unknown")
  return JSON.stringify({ kind: "connect_error", code, message: error.message })
}

export function claimRejectionPayload(reason: string, message = reason, legacyMarker?: string): string {
  return JSON.stringify({
    kind: "bridge_error",
    code: FRAME_CODES.get("failed_precondition"),
    message,
    detail: { kind: "claim_worker_rejection", reason },
    ...(legacyMarker ? { legacyMarker } : {}),
  })
}
