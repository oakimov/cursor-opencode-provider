import { describe, expect, test } from "bun:test"
import {
  ENTRY_DIRECTORY,
  FRAME_KIND_REQUEST,
  decodeWorker,
  encodeWorker,
} from "../src/protocol/worker-messages.js"
import { claimRejectionPayload, connectErrorPayload, WorkerConnectError } from "../src/worker/connect-errors.js"
import { bridgeTarget } from "../src/worker/transport.js"

describe("worker wire messages", () => {
  test("frame and claim round-trip the verified fields", () => {
    const frame = encodeWorker("Frame", {
      id: "req-1",
      method: "/agent.v1.ControlService/Ping",
      kind: FRAME_KIND_REQUEST,
      bc_id: "bc",
      request_headers: { "x-request-id": "abc" },
      worker_health: { cpu_count: 4, inflight_requests: 1, load_avg_1m: 0.5 },
    })
    const decoded = decodeWorker<Record<string, unknown>>("Frame", frame)
    expect(decoded.id).toBe("req-1")
    expect(decoded.method).toBe("/agent.v1.ControlService/Ping")
    expect(decoded.kind).toBe(FRAME_KIND_REQUEST)
    expect(decoded.bc_id).toBe("bc")
    expect(decoded.request_headers).toEqual({ "x-request-id": "abc" })

    const claim = encodeWorker("ClaimWorkerRequest", {
      bc_id: "bc-9",
      repo_urls: ["https://example.com/repo.git"],
      repos: [{ repo_url: "https://example.com/repo.git", ref: "main", primary: true }],
    })
    const claimDecoded = decodeWorker<Record<string, unknown>>("ClaimWorkerRequest", claim)
    expect(claimDecoded.bc_id).toBe("bc-9")
    expect(claimDecoded.repo_urls).toEqual(["https://example.com/repo.git"])
  })

  test("directory entries keep type and size", () => {
    const encoded = encodeWorker("ListDirectoryResponse", {
      entries: [{ name: "src", path: "/work/src", type: ENTRY_DIRECTORY, size_bytes: "12", modified_at_unix_ms: "10" }],
    })
    const decoded = decodeWorker<{ entries: Record<string, unknown>[] }>("ListDirectoryResponse", encoded)
    expect(decoded.entries[0]?.type).toBe(ENTRY_DIRECTORY)
    expect(decoded.entries[0]?.size_bytes).toBe("12")
  })

  test("api2.cursor.sh uses the direct host and public authority", () => {
    expect(bridgeTarget("https://api2.cursor.sh")).toEqual({
      origin: "https://api2direct.cursor.sh",
      authority: "api2.cursor.sh",
    })
    expect(bridgeTarget("http://127.0.0.1:9").origin).toBe("http://127.0.0.1:9")
  })
})

test("decodes independent Cursor CLI bridge, claim, range and batch descriptors", async () => {
  // connect-pool-worker.js, Frame.$, ClaimWorkerRequest.$ and ReadFileRequest.$.
  // Frame #1 id, #3 payload (#3 bc_id), #4 REQUEST, #6 bc_id, #7 health (#6 cpu_count).
  const frame = decodeWorker<{ id: string; data: Uint8Array }>("Frame", Buffer.from("0a03632f311a041a0262632001320262633a023004", "hex"))
  expect(frame).toMatchObject({ id: "c/1", kind: 1, bc_id: "bc", worker_health: { cpu_count: 4 } })
  expect(decodeWorker<Record<string, unknown>>("ClaimWorkerRequest", frame.data)).toEqual({ bc_id: "bc" })
  expect(decodeWorker<Record<string, unknown>>("ReadFileRequest", Buffer.from("0a0161100918042002", "hex"))).toEqual({
    path: "a", max_bytes: "9", offset: "4", length: "2",
  })
  // BatchGetDiffRequest.items #1, item.diff_request #1, max_files_with_contents #15, max_content_bytes #16.
  const { decodeMessageSparse } = await import("../src/protocol/messages.js")
  expect(decodeMessageSparse<Record<string, unknown>>("BatchGetDiffRequest", Buffer.from("0a070a057802800120", "hex"))).toEqual({
    items: [{ diff_request: { max_files_with_contents: 2, max_content_bytes: 32 } }],
  })
  expect(decodeMessageSparse<Record<string, unknown>>("ExecServerMessage", Buffer.from("ca030161d00301d80301", "hex"))).toEqual({
    machine_id: "a", record_agent_view: true, refuse_unread_changes: true,
  })
  expect(() => bridgeTarget("http://example.invalid")).toThrow(/HTTPS/)
})

test("Frame.error uses Cursor CLI numeric Connect codes and a distinct claim rejection envelope", () => {
  // Independent qxe serializer and Ht numeric enum in connect-pool-worker.js.
  for (const [name, code] of [["not_found", 5], ["permission_denied", 7], ["unimplemented", 12]] as const) {
    const error = new WorkerConnectError(name, "message")
    expect(JSON.parse(connectErrorPayload(error))).toEqual({ kind: "connect_error", code, message: "message" })
    expect(error.code).toBe(name)
  }
  expect(connectErrorPayload(new Error("failure"))).toBe("Error: failure")
  expect(JSON.parse(claimRejectionPayload("reason", "message", "marker"))).toEqual({
    kind: "bridge_error", code: 9, message: "message",
    detail: { kind: "claim_worker_rejection", reason: "reason" }, legacyMarker: "marker",
  })
})
