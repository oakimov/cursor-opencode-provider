import protobuf from "protobufjs"

/**
 * Bridge, lifecycle, and ControlService messages for the local Cloud Agent worker.
 *
 * Field numbers match the decompiled Cursor CLI descriptors
 * (`Frame`, `WorkerHealth`, `WorkerGoodbye`, `ClaimWorkerRequest`, ControlService
 * file/exec/resource messages). ExecService tool payloads stay on the interactive
 * schema in `messages.ts` (`ExecServerMessage`, `ExecStreamElement`, `GetDiff*`).
 */

type FieldDef = {
  id: number
  name: string
  type: string
  repeated?: boolean
  map?: string
}
type OneofDef = { name: string; fields: string[] }

function addType(
  root: protobuf.Root,
  name: string,
  fields: FieldDef[],
  oneofs?: OneofDef[],
): protobuf.Type {
  const type = new protobuf.Type(name)
  for (const field of fields) {
    if (field.map) {
      type.add(new protobuf.MapField(field.name, field.id, field.map, field.type))
    } else {
      type.add(new protobuf.Field(field.name, field.id, field.type, field.repeated ? "repeated" : undefined))
    }
  }
  for (const oneof of oneofs ?? []) type.add(new protobuf.OneOf(oneof.name, oneof.fields))
  root.add(type)
  return type
}

function createWorkerTypes(): protobuf.Root {
  const root = new protobuf.Root()

  addType(root, "WorkerHealth", [
    { id: 1, name: "window_closed_at_ms", type: "int64" },
    { id: 2, name: "event_loop_delay_p99_ms", type: "double" },
    { id: 3, name: "event_loop_delay_max_ms", type: "double" },
    { id: 4, name: "host_cpu_busy_ratio", type: "double" },
    { id: 5, name: "load_avg_1m", type: "double" },
    { id: 6, name: "cpu_count", type: "uint32" },
    { id: 7, name: "memory_used_ratio", type: "double" },
    { id: 8, name: "inflight_requests", type: "uint32" },
    { id: 9, name: "process_uptime_ms", type: "int64" },
  ])
  addType(root, "WorkerGoodbye", [
    { id: 1, name: "exit_reason", type: "uint32" },
  ])
  addType(root, "Frame", [
    { id: 1, name: "id", type: "string" },
    { id: 2, name: "method", type: "string" },
    { id: 3, name: "data", type: "bytes" },
    { id: 4, name: "kind", type: "uint32" },
    { id: 5, name: "error", type: "string" },
    { id: 6, name: "bc_id", type: "string" },
    { id: 7, name: "worker_health", type: "WorkerHealth" },
    { id: 8, name: "goodbye", type: "WorkerGoodbye" },
    { id: 9, name: "request_headers", type: "string", map: "string" },
  ])

  addType(root, "Empty", [])
  addType(root, "AgentStoreSelf", [])
  addType(root, "AgentStoreMount", [])
  addType(root, "AgentStoreClaimConfig", [
    { id: 1, name: "self", type: "AgentStoreSelf" },
    { id: 2, name: "mounts", type: "AgentStoreMount", repeated: true },
    { id: 3, name: "store_backed_artifacts_enabled", type: "bool" },
    { id: 4, name: "user_store_skills_enabled", type: "bool" },
  ])
  addType(root, "ClaimWorkerRepo", [
    { id: 1, name: "repo_url", type: "string" },
    { id: 2, name: "ref", type: "string" },
    { id: 3, name: "primary", type: "bool" },
  ])
  addType(root, "ClaimWorkerRequest", [
    { id: 1, name: "http_mcp_config_json", type: "string" },
    { id: 2, name: "mcp_config_json", type: "string" },
    { id: 3, name: "bc_id", type: "string" },
    { id: 4, name: "agent_store_claim_config", type: "AgentStoreClaimConfig" },
    { id: 5, name: "user_email", type: "string" },
    { id: 6, name: "repo_urls", type: "string", repeated: true },
    { id: 7, name: "repos", type: "ClaimWorkerRepo", repeated: true },
    { id: 8, name: "machine_resources_enabled", type: "bool" },
    { id: 9, name: "windows_shell_routing_disabled", type: "bool" },
    { id: 10, name: "surface", type: "string" },
    { id: 11, name: "owner_principal", type: "string" },
  ])
  addType(root, "ReleaseWorkerRequest", [
    { id: 1, name: "bc_id", type: "string" },
  ])
  addType(root, "DisabledSessionResponse", [
    { id: 1, name: "accepted", type: "bool" },
    { id: 2, name: "unavailable_reason", type: "string" },
  ])

  addType(root, "MachineCapabilityList", [
    { id: 1, name: "tokens", type: "string", repeated: true },
  ])
  addType(root, "GetCapabilitiesResponse", [
    { id: 1, name: "computer_use_supported", type: "bool" },
    { id: 2, name: "install_plugin_artifact_supported", type: "bool" },
    { id: 3, name: "computer_use_key_stroke_supported", type: "bool" },
    { id: 4, name: "computer_use_native_x11_driver_supported", type: "bool" },
    { id: 5, name: "batch_refresh_github_access_tokens_supported", type: "bool" },
    { id: 6, name: "machine_capabilities", type: "MachineCapabilityList" },
  ])

  addType(root, "StdoutEvent", [{ id: 1, name: "data", type: "string" }])
  addType(root, "StderrEvent", [{ id: 1, name: "data", type: "string" }])
  addType(root, "ExitEvent", [{ id: 1, name: "exit_code", type: "int32" }])
  addType(
    root,
    "ExecResponse",
    [
      { id: 1, name: "stdout_event", type: "StdoutEvent" },
      { id: 2, name: "stderr_event", type: "StderrEvent" },
      { id: 3, name: "exit_event", type: "ExitEvent" },
    ],
    [{ name: "event", fields: ["stdout_event", "stderr_event", "exit_event"] }],
  )
  addType(root, "ExecRequest", [
    { id: 1, name: "command", type: "string" },
    { id: 2, name: "cwd", type: "string" },
    { id: 3, name: "args", type: "string", repeated: true },
    { id: 4, name: "environment", type: "string", map: "string" },
  ])

  addType(root, "DirectoryEntry", [
    { id: 1, name: "name", type: "string" },
    { id: 2, name: "path", type: "string" },
    { id: 3, name: "type", type: "uint32" },
    { id: 4, name: "size_bytes", type: "uint64" },
    { id: 5, name: "modified_at_unix_ms", type: "int64" },
  ])
  addType(root, "ListArtifactsRequest", [
    { id: 1, name: "extra_paths", type: "string", repeated: true },
    { id: 2, name: "skip_root_walk_when_store_backed", type: "bool" },
  ])
  addType(root, "ArtifactUploadMetadata", [
    { id: 1, name: "absolute_path", type: "string" },
    { id: 2, name: "size_bytes", type: "uint64" },
    { id: 3, name: "updated_at_unix_ms", type: "int64" },
    { id: 4, name: "status", type: "uint32" },
  ])
  addType(root, "ArtifactPathError", [
    { id: 1, name: "kind", type: "uint32" },
    { id: 2, name: "code", type: "string" },
    { id: 3, name: "message", type: "string" },
  ])
  addType(root, "ListArtifactsResponse", [
    { id: 1, name: "artifacts", type: "ArtifactUploadMetadata", repeated: true },
    { id: 2, name: "path_errors", type: "ArtifactPathError", map: "string" },
    { id: 3, name: "root_kind", type: "uint32" },
    { id: 4, name: "root_walk_skipped", type: "bool" },
  ])
  addType(root, "ListDirectoryRequest", [
    { id: 1, name: "path", type: "string" },
    { id: 2, name: "include_hidden", type: "bool" },
  ])
  addType(root, "ListDirectoryResponse", [
    { id: 1, name: "entries", type: "DirectoryEntry", repeated: true },
  ])
  addType(root, "ReadTextFileRequest", [{ id: 1, name: "path", type: "string" }])
  addType(root, "ReadTextFileResponse", [{ id: 1, name: "content", type: "string" }])
  addType(root, "WriteTextFileRequest", [
    { id: 1, name: "path", type: "string" },
    { id: 2, name: "content", type: "string" },
  ])
  addType(root, "WriteTextFileResponse", [])
  addType(root, "ReadBinaryFileRequest", [{ id: 1, name: "path", type: "string" }])
  addType(root, "ReadBinaryFileResponse", [{ id: 1, name: "content", type: "bytes" }])
  addType(root, "WriteBinaryFileRequest", [
    { id: 1, name: "path", type: "string" },
    { id: 2, name: "content", type: "bytes" },
  ])
  addType(root, "WriteBinaryFileResponse", [])
  addType(root, "ExportFileRequest", [
    { id: 1, name: "path", type: "string" },
    { id: 2, name: "workspace_root_path", type: "string" },
  ])
  addType(root, "ExportFileMetadata", [{ id: 1, name: "total_bytes", type: "uint64" }])
  addType(
    root,
    "ExportFileResponse",
    [
      { id: 1, name: "content_chunk", type: "bytes" },
      { id: 2, name: "metadata", type: "ExportFileMetadata" },
    ],
    [{ name: "payload", fields: ["content_chunk", "metadata"] }],
  )

  addType(root, "ReadFileRequest", [
    { id: 1, name: "path", type: "string" },
    { id: 2, name: "max_bytes", type: "uint64" },
    { id: 3, name: "offset", type: "uint64" },
    { id: 4, name: "length", type: "uint64" },
  ])
  addType(root, "ReadFileHeader", [
    { id: 1, name: "size", type: "uint64" },
    { id: 2, name: "real_path", type: "string" },
  ])
  addType(root, "ReadFileComplete", [
    { id: 1, name: "size", type: "uint64" },
    { id: 2, name: "sha256", type: "bytes" },
  ])
  addType(
    root,
    "ReadFileResponse",
    [
      { id: 1, name: "header", type: "ReadFileHeader" },
      { id: 2, name: "chunk", type: "bytes" },
      { id: 3, name: "complete", type: "ReadFileComplete" },
    ],
    [{ name: "payload", fields: ["header", "chunk", "complete"] }],
  )

  addType(root, "GetWorkspaceChangesHashRequest", [
    { id: 1, name: "root_path", type: "string" },
    { id: 2, name: "base_ref", type: "string" },
  ])
  addType(root, "GetWorkspaceChangesHashResponse", [
    { id: 1, name: "hash", type: "string" },
  ])
  addType(root, "AddWorkspaceFolderRequest", [{ id: 1, name: "path", type: "string" }])
  addType(root, "AddWorkspaceFolderResponse", [
    { id: 1, name: "added", type: "bool" },
    { id: 2, name: "always_apply_rule_paths", type: "string", repeated: true },
  ])
  addType(root, "ReloadPluginsRequest", [
    { id: 1, name: "reload_targets", type: "string", repeated: true },
  ])
  addType(root, "ReloadPluginsResponse", [])
  addType(root, "ReloadAgentSkillsRequest", [])
  addType(root, "ReloadAgentSkillsResponse", [])
  addType(root, "LoadMcpServersRequest", [
    { id: 1, name: "mcp_config_json", type: "string" },
    { id: 2, name: "remove_missing", type: "bool" },
    { id: 3, name: "link_shared_payment_token_log_redaction", type: "bool" },
  ])
  addType(root, "LoadMcpServersResponse", [
    { id: 1, name: "loaded_server_names", type: "string", repeated: true },
  ])
  addType(root, "UnloadMcpServersRequest", [
    { id: 1, name: "server_names", type: "string", repeated: true },
  ])
  addType(root, "UnloadMcpServersResponse", [
    { id: 1, name: "unloaded_server_names", type: "string", repeated: true },
  ])
  addType(root, "RunScopedOverlay", [
    { id: 1, name: "run_id", type: "string" },
    { id: 2, name: "release", type: "bool" },
    { id: 3, name: "holder", type: "string" },
  ])
  addType(root, "UpdateEnvironmentVariablesRequest", [
    { id: 1, name: "env", type: "string", map: "string" },
    { id: 2, name: "replace", type: "bool" },
    { id: 3, name: "restore_previous_values", type: "bool" },
    { id: 4, name: "run_scoped_overlay", type: "RunScopedOverlay" },
  ])
  addType(root, "UpdateEnvironmentVariablesResponse", [
    { id: 1, name: "applied", type: "uint32" },
    { id: 2, name: "removed", type: "uint32" },
  ])
  addType(root, "GetMcpRefreshTokensRequest", [])
  addType(root, "GetMcpRefreshTokensResponse", [
    { id: 1, name: "refresh_tokens", type: "string", map: "string" },
  ])

  addType(root, "ResourceLimits", [
    { id: 1, name: "scope", type: "uint32" },
    { id: 2, name: "memory_limit_bytes", type: "uint64" },
    { id: 3, name: "cpu_limit_mcores", type: "uint32" },
    { id: 4, name: "disk_limit_bytes", type: "uint64" },
    { id: 5, name: "workspace_path", type: "string" },
    { id: 6, name: "display_label", type: "string" },
  ])
  addType(root, "ResourceSample", [
    { id: 1, name: "sampled_at_ms", type: "int64" },
    { id: 2, name: "memory_used_bytes", type: "uint64" },
    { id: 3, name: "memory_available_bytes", type: "uint64" },
    { id: 4, name: "cpu_used_mcores", type: "uint32" },
    { id: 5, name: "disk_used_bytes", type: "uint64" },
    { id: 6, name: "pressure", type: "uint32" },
  ])
  addType(root, "GetResourceUsageRequest", [
    { id: 1, name: "cursor", type: "string" },
    { id: 2, name: "omit_history", type: "bool" },
  ])
  addType(root, "GetResourceUsageResponse", [
    { id: 1, name: "limits", type: "ResourceLimits" },
    { id: 2, name: "current", type: "ResourceSample" },
    { id: 3, name: "history", type: "ResourceSample", repeated: true },
    { id: 4, name: "next_cursor", type: "string" },
  ])

  return root
}

let root: protobuf.Root | undefined

export function getWorkerTypes(): protobuf.Root {
  root ??= createWorkerTypes()
  return root
}

export function encodeWorker(typeName: string, message: Record<string, unknown>): Uint8Array {
  const type = getWorkerTypes().lookupType(typeName)
  // Callers pass int64/uint64 as decimal strings (the same form decode returns).
  // verify rejects those strings; fromObject turns them into Longs first.
  const converted = type.fromObject(message)
  const err = type.verify(converted)
  if (err) throw new Error(`Invalid message for ${typeName}: ${err}`)
  return type.encode(converted).finish()
}

export function decodeWorker<T = Record<string, unknown>>(typeName: string, data: Uint8Array): T {
  const type = getWorkerTypes().lookupType(typeName)
  return type.toObject(type.decode(data), {
    defaults: false,
    longs: String,
    bytes: Uint8Array,
    oneofs: true,
  }) as T
}

export const FRAME_KIND_REQUEST = 1
export const FRAME_KIND_RESPONSE = 2
export const FRAME_KIND_ERROR = 3

export const EXIT_UNSPECIFIED = 0
export const EXIT_USER_SIGNAL = 1
export const EXIT_RELEASED_BY_BRIDGE = 2
export const EXIT_CLAIM_MISMATCH = 3
export const EXIT_COMPUTER_USE_DISPLAY_EXITED = 4
export const EXIT_CLAIM_RESET = 5

export const ENTRY_FILE = 1
export const ENTRY_DIRECTORY = 2
export const ENTRY_SYMLINK = 3

export const RESOURCE_SCOPE_HOST = 3
export const RESOURCE_PRESSURE_NONE = 1
export const RESOURCE_PRESSURE_HIGH = 2

export const DIFF_FAILED = 2

export function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (typeof value === "string") return new TextEncoder().encode(value)
  return new Uint8Array()
}

export function asUint(value: unknown): bigint {
  if (typeof value === "bigint") return value
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.trunc(value))
  if (typeof value === "string" && value.length > 0) {
    try { return BigInt(value) } catch { return 0n }
  }
  return 0n
}
