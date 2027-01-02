import { releaseRunAwaitShellCalls } from "./shell-completion.js"
import type { BidiStream, BidiTerminalEvent } from "./transport/connect.js"
import { trace } from "./debug.js"
import { releaseUnstartedTerminal } from "./terminal-runner.js"
import { CursorProtocolError, type CursorProviderError } from "./errors.js"
import { StreamWriteDrainError, writeStreamMessage } from "./stream-write.js"
import { RUNNING_TOOL_CAP_MS, sessionActivity, type SessionActivitySource } from "./activity.js"
import { rememberLostRunCalls } from "./lost-run-calls.js"
import { processShared } from "./process-shared.js"

/**
 * Open Runs of every copy of this package in the process, by OpenCode session
 * id (OpenCode 2 loads one module graph per Location). A copy that does not own
 * a session's Run sees here that one is open, so it never summarizes that
 * conversation in place beside it. Plain data: Run session ids only.
 */
const openRunsBySession = processShared("open-runs-by-session.v1", () => new Map<string, Set<string>>())
import type {
  HostSubagentCatalog,
  HostToolDialect,
  OpencodeToolDef,
  ParsedExecRequest,
  ToolAliasRegistry,
} from "./protocol/tools.js"
import type { CursorConversationTokenDetails } from "./protocol/token-details.js"
import type { RunHistoryImages } from "./protocol/sent-history-images.js"
import type { ChildTasks } from "./child-task.js"
import type { ParallelStepState } from "./parallel-step.js"
import type { StepOrderState } from "./step-order.js"
import type { OpenCodeModelCost } from "./pricing.js"
import type { RunCostEstimate } from "./billing.js"
import type { ReplaySafetyState, RunInjection } from "./replay-safety.js"

export type Frame = { flags: number; payload: Uint8Array }

export type CursorContinuationOptions = {
  /** A Run that owes the host nothing fails after this long without any inbound frame. */
  semanticIdleMs?: number
  /** @deprecated Use semanticIdleMs. Kept as a strict alias for compatibility. */
  softHealthMs?: number
  /** Pending-tool inactivity window, renewed by OpenCode session progress. */
  hardCapMs?: number
  heartbeatMs?: number
}

export type CursorContinuationPolicy = {
  semanticIdleMs: number
  hardCapMs: number
  heartbeatMs: number
}

export const DEFAULT_CONTINUATION_POLICY: Readonly<CursorContinuationPolicy> = {
  // Cursor CLI aborts an active attempt after 30 s without an inbound frame.
  semanticIdleMs: 30_000,
  hardCapMs: 600_000,
  heartbeatMs: 5_000,
}

const MAX_TIMER_MS = 2_147_483_647
const DEFAULT_TOMBSTONE_TTL_MS = 15 * 60_000
const DEFAULT_TOMBSTONE_LIMIT = 1_024
// Well below Cursor's server-side concurrent-Run ceiling per HTTP/2 connection,
// so a caller that keeps abandoning Runs instead of delivering continuations
// gets corrected here instead of piling up open streams until Cursor's server
// force-closes the whole shared connection.
const DEFAULT_MAX_OPEN_SESSIONS = 24

function positiveInteger(name: string, value: unknown, fallback: number): number {
  const resolved = value === undefined ? fallback : value
  if (
    typeof resolved !== "number" ||
    !Number.isSafeInteger(resolved) ||
    resolved <= 0 ||
    resolved > MAX_TIMER_MS
  ) {
    throw new CursorProtocolError(
      `Cursor continuation ${name} must be a positive integer no greater than ${MAX_TIMER_MS}`,
    )
  }
  return resolved
}

export function resolveContinuationPolicy(
  options: CursorContinuationOptions | undefined,
): CursorContinuationPolicy {
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw new CursorProtocolError("Cursor continuation options must be an object")
  }
  for (const key of Object.keys(options ?? {})) {
    if (!["heartbeatMs", "semanticIdleMs", "softHealthMs", "hardCapMs"].includes(key)) {
      throw new CursorProtocolError(`Unknown Cursor continuation option: ${key}`)
    }
  }
  // Read the deprecated alias once, without the deprecated typed accessor.
  const legacySemanticIdleMs = (options as { softHealthMs?: unknown } | undefined)?.softHealthMs
  if (
    options?.semanticIdleMs !== undefined &&
    legacySemanticIdleMs !== undefined &&
    options.semanticIdleMs !== legacySemanticIdleMs
  ) {
    throw new CursorProtocolError(
      "Cursor continuation semanticIdleMs and deprecated softHealthMs must match when both are set",
    )
  }
  const heartbeatMs = positiveInteger(
    "heartbeatMs",
    options?.heartbeatMs,
    DEFAULT_CONTINUATION_POLICY.heartbeatMs,
  )
  const semanticIdleMs = positiveInteger(
    "semanticIdleMs",
    options?.semanticIdleMs ?? legacySemanticIdleMs,
    DEFAULT_CONTINUATION_POLICY.semanticIdleMs,
  )
  const hardCapMs = positiveInteger(
    "hardCapMs",
    options?.hardCapMs,
    DEFAULT_CONTINUATION_POLICY.hardCapMs,
  )
  if (heartbeatMs >= semanticIdleMs) {
    throw new CursorProtocolError("Cursor continuation heartbeatMs must be less than semanticIdleMs")
  }
  if (semanticIdleMs > hardCapMs) {
    throw new CursorProtocolError("Cursor continuation semanticIdleMs must be no greater than hardCapMs")
  }
  return { heartbeatMs, semanticIdleMs, hardCapMs }
}

export type PendingExecState = "pending" | "claimed" | "delivered"

/**
 * A held-open Run stream. Cursor drives the agentic loop server-side and
 * expects tool results on the SAME bidi stream. opencode, by contrast, owns
 * its tool loop: it calls `doStream`, gets a tool-call, executes it, then calls
 * `doStream` again with the result. We bridge the two by keeping the Run stream
 * (and its single frames iterator) alive in a session across `doStream` calls,
 * keyed by the exec ids we are waiting results for.
 */
export type PendingExec = {
  /** ExecClientMessage result field to reply with (matches the request variant). */
  resultField: string
  state: PendingExecState
  registeredAt: number
  hardDeadlineAt: number
  /**
   * Resolved opencode tool name (read/write/grep/…). Used on continuation so
   * mcp_result can unwrap read envelopes even if the prompt omits toolName.
   */
  toolName?: string
  /** Original request fields required by a typed result message. */
  resultMetadata?: Record<string, unknown>
  /**
   * True when this pending entry was synthesized from a Cursor display-only
   * tool_call_* frame (no ExecServerMessage). Continuation must not write an
   * exec result back to Cursor — just clear pending and keep pumping.
   */
  bridged?: boolean
  /**
   * Cursor withdrew the exec (`ExecServerControlMessage.abort`). As in Cursor
   * CLI, nothing is written back for it, but the host's late result still
   * finds this Run so the turn goes on.
   */
  aborted?: boolean
  /**
   * Cursor already has this exec's reply (it never waits for a copy of an input
   * image). The host step still runs; its result writes nothing back.
   */
  answered?: boolean
}

export type ContinuationTerminalReason =
  | "host-interrupted"
  | "hard-cap-expired"
  | "remote-clean-close"
  | "remote-error"
  | "result-write-failed"
  | "ambiguous-partial-write"
  | "heartbeat-write-failed"
  | "reply-write-failed"
  | "process-disposed"
  | "superseded-by-new-run"
  | "open-session-cap-exceeded"

export type SessionCloseReason =
  | ContinuationTerminalReason
  | "ordinary-cleanup"
  | "turn-ended"
  | "initial-write-failed"

/**
 * Reasons that lose a Run while the host still runs its calls. In the others
 * the turn ended or never opened, the host stopped it, a newer Run took over
 * after settling it, or this process is going away with its tools.
 */
const LOST_RUN_REASONS: ReadonlySet<SessionCloseReason> = new Set([
  "hard-cap-expired",
  "remote-clean-close",
  "remote-error",
  "result-write-failed",
  "ambiguous-partial-write",
  "heartbeat-write-failed",
  "reply-write-failed",
])

export type ContinuationClaim = {
  session: CursorSession
  execId: number
  pending: PendingExec
}

export type ContinuationClassification =
  | { kind: "deliverable"; session: CursorSession; pending: PendingExec }
  | { kind: "duplicate"; reason: "in-flight" | "delivered" }
  | { kind: "terminal"; reason: ContinuationTerminalReason }
  | { kind: "missing"; reason: "missing-process-local-state" }

export type DeliveryOutcome =
  | { kind: "delivered"; framesWritten: number }
  | { kind: "duplicate"; reason: "in-flight" | "delivered"; framesWritten: number }
  | { kind: "terminal"; reason: ContinuationTerminalReason; framesWritten: number }
  | { kind: "missing"; reason: "missing-process-local-state"; framesWritten: number }

export type CursorSession = {
  /**
   * Media can change token occupancy without proportional character growth.
   * The first measured checkpoint that arrives after this frame, with every
   * delivered result acknowledged, admits its reading as a new baseline.
   */
  occupancyMediaAfterFrame?: number
  /**
   * Stable per-Run-stream id (distinct from Cursor's own conversation_id).
   * Tags toolCallIds so two concurrent Run streams with overlapping exec ids
   * (Cursor resets them per stream) can't cross-deliver results.
   */
  sessionId: string
  /** AgentRunRequest.run_id, for context injections bound to this Run. */
  runId?: string
  /** Bound to the user action, whose id survives resume Runs. */
  videoTurn?: { messageId: string; hashes: readonly string[]; followupHashes?: Map<string, string> }
  /**
   * Cursor conversation_id for this Run — used to store/echo
   * conversation_checkpoint_update (CLI parity).
  */
  conversationId: string
  /** Cache root owning this conversation's durable restart state. */
  cacheDir?: string
  /** Latest eligible checkpoint emitted by this Run attempt. */
  resumeCheckpoint?: Uint8Array
  /** History images `resumeCheckpoint` holds: the Run's own and those sent before it arrived. */
  resumeCheckpointImages?: string[]
  /** Cursor has the reply (input copy or completed plan operation). The next pump drains its queued frames. */
  answeredContinuation?: boolean
  /**
   * This Run sent a user message or tool result after its last checkpoint:
   * recovery must not resume earlier state that lacks the delivered input.
   */
  checkpointRevoked?: boolean
  /** Only a delivered host result, rather than an unrepresented follow-up, revoked it. */
  checkpointRevokedByHostResult?: boolean
  /** A delivered host result still needs a checkpoint, even if a follow-up also revoked it. */
  checkpointMissingToolResults?: boolean
  /** Ignore queued checkpoints received before the latest message/result delivery. */
  resumeCheckpointAfterFrame?: number
  /** Results sent locally but not yet acknowledged by a matching server completion. */
  unacknowledgedHostResults?: Array<{ callId?: string; afterFrame: number }>
  /** Stateful replay barriers survive host tool-step boundaries on this Run. */
  replaySafety?: ReplaySafetyState
  /** Steers and host notes this Run injected whose echo has not arrived yet. */
  injections?: RunInjection[]
  /** A delivered plan result refused execution; terminate this Run without continuing. */
  planReviewDeclined?: boolean
  /** Delivered CreatePlan write outcome, separate from approval to implement. */
  planWrite?: { saved: true } | { saved: false; reason?: string }
  /** Execs delivered by the host, promoted only on a terminal finish. */
  deliveredExecIds?: Set<number>
  /** Fingerprints of host notes already handled beside this Run's tool results. */
  continuationNoteHashes?: Set<string>
  /**
   * CreatePlan follow-up after a successful host plan write: emit the review
   * tool, or acknowledge without asking, before reading further Cursor frames.
   */
  queuedCreatePlanAction?: {
    kind: "review" | "ack" | "hold"
    interactionId: number
    createPlanToolCallId?: string
    bridgeKind: string
    planUri: string
    planPath: string
    markdown?: string
    planReview?: string
    toolName?: "plan_exit" | "question"
    questionInput?: unknown
    createPlanQuestion?: string
    receiptHostCallId?: string
  }
  /** History images this Run's checkpoints hold or may hold; absent for a Run outside an OpenCode session. */
  historyImages?: RunHistoryImages
  /** Last checkpoint-derived context snapshot, independent of retry eligibility. */
  tokenDetails?: CursorConversationTokenDetails
  /** True only after this Run receives a checkpoint containing token details. */
  tokenDetailsFresh?: boolean
  /** Cost reporting for this Run's steps (`src/billing.ts`). */
  billing: RunCostEstimate & {
    /** Ledger key: the OpenCode session, or this Run for an ephemeral one. */
    key: string
    /** Catalog cost entry; absent for a model Cursor publishes no rate for. */
    cost?: OpenCodeModelCost
    /** Context the previous billed step already sent: read from cache on the next one. */
    prefixTokens: number
  }
  /**
   * Run-lifetime cache evidence. Cursor exposes only aggregate cache counters at
   * TurnEnded, so retain the inputs and protocol activity needed to explain
   * whether a low ratio came from a cold/rebased prefix, context growth, or a
   * multi-step agent Run.
   */
  cacheDiagnostics?: {
    sessionKey?: string
    conversationId: string
    conversationGroupId?: string
    modelId?: string
    priorTokenDetails?: CursorConversationTokenDetails
    startedWithCheckpoint: boolean
    /** Why a Run started without a checkpoint: a reset reason, `ephemeral`, or `no-checkpoint`. */
    coldReason?: string
    requestContextReused: boolean
    requestContextHash: string
    systemPromptHash?: string
    checkpointUpdates: number
    tokenDetailUpdates: number
    pumpPasses: number
    stepStarts: number
    stepCompletes: number
    displayToolCalls: number
    execRequests: number
    createPlanInTurn?: boolean
    switchModeInTurn?: boolean
  }
  /**
   * Non-mutating `session.generate` Run (OpenCode 2 `warming` / `/btw`):
   * may read from the sticky conversation's checkpoint and blobs for prompt-cache
   * continuity, but must never overwrite its stored checkpoint or blob store.
   */
  readOnlyConversation?: boolean
  /** An isolated title, summary or reduced-catalog helper. Replacements keep its isolation. */
  sideRun?: boolean
  /** OpenCode session whose own or descendant activity renews tool leases. */
  openCodeSessionId?: string
  /** OpenCode session whose Stop cancels this Run, also for a helper isolated from it. */
  stoppedWithSessionId?: string
  /** Host primary agent whose prompt/permissions this Run was seeded with. */
  hostAgent?: string
  /** The session's last `edit` rule on `*` was deny when this request started. */
  sessionEditsDenied?: boolean
  /** The host could not provide current session permissions for this request. */
  sessionPermissionsUnavailable?: boolean
  /** Stable host-system + provider-guidance identity for restart validation. */
  stableSystemPromptHash?: string
  /** Fresh turn resumed from a stored checkpoint; a blob miss may reseed it. */
  checkpointRebaseEligible?: boolean
  /** Completed compaction must rebase once before resuming a normal agent. */
  postCompactionRebase?: boolean
  /**
   * Epoch-held host catalog for this OpenCode session. Refreshed on every
   * `doStream` (including held-Run continuation) so exec #36 and permission
   * can see tools that connected after Run open. Also the lifecycle-turn fallback.
   */
  toolCatalog?: OpencodeToolDef[]
  /** Configured MCP server ids used to split flattened host tool names. */
  knownMcpServers?: string[]
  /** The Run's plugin/plugins config entries, replayed on held-Run overlay growth. */
  configuredPlugins?: { plugin?: unknown[]; plugins?: unknown[] }
  stream: BidiStream
  frames: AsyncIterator<Frame>
  /** An iterator read retained across an idle-guard timeout. */
  pendingFrameRead?: Promise<IteratorResult<Frame>>
  /**
   * One-slot pushback for a terminal update that must start the next pump pass
   * after the host settles emitted tools. Timed-out reads use pendingFrameRead.
   */
  pushbackFrame?: Frame
  /**
   * Frames the held-Run reader took while the host ran tools and the next pump
   * must see, in arrival order. They follow `pushbackFrame` and precede any
   * unread frame.
   */
  heldFrames?: Frame[]
  /**
   * In-progress parallel tool-call step (field 27 hold). Cleared when the step
   * finishes; added to priorParallelStepCallIds for late-completion filtering.
   */
  parallelStep?: ParallelStepState
  /** Resolved call ids from prior steps of this Run — ignore late completions. */
  priorParallelStepCallIds?: Set<string>
  /** Model-order holds for a step that changes a file (`src/step-order.ts`). */
  stepOrder?: StepOrderState<Frame, ParsedExecRequest>
  pending: Map<number, PendingExec>
  /**
   * Cursor display tool calls (tool_call_started) awaiting either an exec or a
   * tool_call_completed. Keyed by call_id. Cleared when exec handles the call
   * or when we bridge the completed display call into an OpenCode tool-call.
   */
  displayToolCalls: Map<string, Record<string, unknown>>
  /**
   * Last full todo snapshot successfully mirrored into OpenCode `todowrite`.
   * Used to apply Cursor `merge: true` display updates that omit the final
   * completed list so host todos still receive a replace-all snapshot.
   */
  mirroredTodos?: Array<Record<string, unknown>>
  /**
   * CreatePlan display calls whose plan was deferred to the host plan agent.
   * Their completed display carries no recorded plan, so it is not mirrored.
   */
  deferredCreatePlanCalls?: Set<string>
  /**
   * Legacy edit calls whose authoritative exec path is still in progress.
   * Cursor implements these as read -> whole-file write; retaining the path
   * lets the pump expose the final mutation to OpenCode as a targeted edit.
   */
  editToolCalls?: Map<string, { path: string; completeRead?: boolean }>
  /** Monotonic synthetic exec ids for bridged (display-only) OpenCode tool calls. */
  nextBridgedExecId: number
  /** Keep the saved payload available between host tool steps and for read-only Runs. */
  conversationLease?: Disposable
  /** KV blob store: blob_id (hex) → data, for Cursor's out-of-band payload channel. */
  blobs: Map<string, Uint8Array>
  /** McpToolDefinition list advertised this turn — echoed into the request_context reply. */
  toolDescriptors: Array<Record<string, unknown>>
  /** Cursor-facing web alias → exact executable host tool for this Run. */
  toolAliases?: ToolAliasRegistry
  /** OpenCode 1.x `filePath`/`bash` vs 2.x `path`/`shell`, from advertised schemas. */
  hostToolDialect?: HostToolDialect
  /** Spawnable host agents extracted from this turn's Task/Actor definition. */
  subagentCatalog?: HostSubagentCatalog
  /** Reads this session's background children; OpenCode 2 only. */
  childTasks?: ChildTasks
  /** Cursor's open waits for a background child by exec id; calling one ends its wait as Cursor's abort does. */
  childWaits?: Map<number, () => void>
  /** Resume the current frame read's idle timer after the last child reply drains. */
  resumeAfterChildWait?: () => void
  /** Full RequestContext for exec #10 replies. */
  requestContext: Record<string, unknown>
  /**
   * False when OpenCode passed no tools (compaction/summary) or toolChoice "none".
   * Cursor may still fire native Grep/etc.; we must refuse those on the Run
   * stream instead of emitting tool-call parts OpenCode will reject.
   */
  allowTools: boolean
  /**
   * Host-enabled tool names for *this* Run (what actually arrived). May be a
   * subset of the epoch advertisement when plan denies edit — advertise fully
   * for cache stability, but refuse exec outside this set.
   */
  permittedToolNames?: ReadonlySet<string>
  /**
   * Best-effort held-Run activity counters used only for diagnostics. Displayed
   * AI SDK usage comes from checkpoint occupancy (tool steps) and TurnEnded
   * (stop); this estimate is never sent to OpenCode.
   */
  usageEstimate: {
    inputTokens: number
    outputTokens: number
    cacheRead: number
    cacheWrite: number
    reasoningTokens: number
  }
  /**
   * True while a doStream pull() is actively reading this session's frames.
   * Prevents a late cancel/abort from a prior ReadableStream from destroying
   * the Run connection after tool results were delivered (pending cleared) but
   * Cursor is still generating.
  */
  pumpActive: boolean
  /** The active pull owner; stale cancel callbacks cannot affect a newer pump. */
  pumpOwner: symbol | null
  heartbeat: ReturnType<typeof setInterval> | null
  heartbeatCancel: (() => void) | null
  hardDeadlineTimer: ReturnType<typeof setTimeout> | null
  semanticDeadlineCancel: (() => void) | null
  terminalUnsubscribe: (() => void) | null
  deferredTerminalReason: "remote-clean-close" | "remote-error" | null
  policy: CursorContinuationPolicy
  createdAt: number
  /** When the host's model call that opened this Run started; it may open the Run after a stop. */
  requestedAt?: number
  lastInboundAt: number
  lastHeartbeatWriteAt: number
  semanticDeadlineAt: number
  closeError: CursorProviderError | null
  closed: boolean
  /** The host stopped the turn (OpenCode 2 interrupt); the Run is being cancelled and must not be continued. */
  hostInterrupted?: string
  reopenWithUserMessage?: (text: string, signal?: AbortSignal) => Promise<void>
  /** Send the current Run's request again on a new stream, which goes uncompressed once Cursor refused gzip. */
  resendRunRequest?: (signal?: AbortSignal) => Promise<void>
}

export function stoppedWith(session: CursorSession): string | undefined {
  return session.stoppedWithSessionId ?? session.openCodeSessionId
}

type Tombstone = {
  reason: ContinuationTerminalReason | "delivered"
  expiresAt: number
  settled?: SettledToolTurn
}

type SettledToolTurn = {
  hostSessionId: string
  conversationId: string
  notice: string
  noteHashes: Set<string>
}

type SessionManagerOptions = {
  now?: () => number
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
  activitySource?: SessionActivitySource
  tombstoneTtlMs?: number
  tombstoneLimit?: number
  maxOpenSessions?: number
}

export class SessionManager {
  /** A claimed result has one writer even while that writer awaits drain. */
  private readonly delivering = new WeakSet<PendingExec>()
  // Composite key `${sessionId}:${execId}` → owning session. Composite keying
  // means two Run streams that both register an execId of 1 (Cursor resets
  // counters per stream) coexist instead of overwriting each other.
  private byExecId = new Map<string, CursorSession>()
  private sessions = new Set<CursorSession>()
  // Most recently registered open session per OpenCode session id. A second
  // registration for the same id means the caller started a fresh Run instead
  // of continuing the held-open one — the prior entry is stale and superseded.
  private byOpenCodeSessionId = new Map<string, CursorSession>()
  private tombstones = new Map<string, Tombstone>()
  /**
   * Helper Runs that asked for a host tool. Bounded by count and not by age: a
   * host tool may run for hours, and its result must not reach the parent.
   */
  private sideRunIds = new Set<string>()
  /** Early-row tool call id → the exec that bound it. Bounded like the tombstones. */
  private toolCallRoutes = new Map<string, { sessionId: string; execId: number }>()
  private readonly now: () => number
  private readonly setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly activitySource: SessionActivitySource
  private readonly tombstoneTtlMs: number
  private readonly tombstoneLimit: number
  private readonly maxOpenSessions: number

  constructor(options: SessionManagerOptions = {}) {
    this.now = options.now ?? Date.now
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer))
    this.activitySource = options.activitySource ?? sessionActivity
    this.tombstoneTtlMs = positiveInteger(
      "tombstoneTtlMs",
      options.tombstoneTtlMs,
      DEFAULT_TOMBSTONE_TTL_MS,
    )
    this.tombstoneLimit = positiveInteger(
      "tombstoneLimit",
      options.tombstoneLimit,
      DEFAULT_TOMBSTONE_LIMIT,
    )
    this.maxOpenSessions = positiveInteger(
      "maxOpenSessions",
      options.maxOpenSessions,
      DEFAULT_MAX_OPEN_SESSIONS,
    )
  }

  registerSession(session: CursorSession): void {
    if (session.closed) throw new CursorProtocolError("Cannot register a closed Cursor session")
    if (this.sessions.has(session)) return
    session.closed ??= false
    session.closeError ??= null
    session.pumpOwner ??= null
    session.heartbeatCancel ??= null
    session.hardDeadlineTimer ??= null
    session.semanticDeadlineCancel ??= null
    session.terminalUnsubscribe ??= null
    session.deferredTerminalReason ??= null
    session.policy ??= { ...DEFAULT_CONTINUATION_POLICY }
    session.createdAt ??= this.now()
    session.lastInboundAt ??= this.now()
    session.lastHeartbeatWriteAt ??= this.now()
    session.semanticDeadlineAt ??= this.now() + session.policy.semanticIdleMs
    this.sessions.add(session)
    if (session.openCodeSessionId) {
      const prior = this.byOpenCodeSessionId.get(session.openCodeSessionId)
      if (prior && prior !== session && !prior.closed) {
        if (this.isPumping(prior)) {
          // A live pull() is mid-await on this stream (nextFrameWithSemanticDeadline
          // or the raw frame iterator). Forcing close() here would reject that await
          // and propagate a real error to whatever still holds the ReadableStream —
          // exactly the kind of self-inflicted failure this cap is meant to prevent.
          // Let it finish or expire on its own (hard deadline / heartbeat failure).
          trace(
            `sessionManager.registerSession: openCodeSessionId=${session.openCodeSessionId} ` +
              `has a still-pumping prior session ${prior.sessionId} (pending=${prior.pending.size}) ` +
              `— leaving it to finish or expire naturally instead of interrupting it`,
          )
        } else {
          // Display-only bridged pendings do not need a Cursor exec write — settle
          // them first so a todowrite-only prior can still be superseded cleanly.
          const settled = this.settleBridgedPending(prior)
          if (settled > 0) {
            trace(
              `sessionManager.registerSession: settled ${settled} bridged pending on prior ` +
                `session ${prior.sessionId} before supersede`,
            )
          }
          if (prior.pending.size > 0) {
            // Real execs still outstanding — preparePriorSessionForFreshTurn should
            // have cancelled + drained. Do not mid-exec supersede.
            trace(
              `sessionManager.registerSession: openCodeSessionId=${session.openCodeSessionId} ` +
                `has prior session ${prior.sessionId} with ${prior.pending.size} still-pending ` +
                `exec(s) — refusing supersede; leaving held Run for cancel/drain/continuation`,
            )
          } else {
            trace(
              `sessionManager.registerSession: superseding stale session ${prior.sessionId} ` +
                `(openCodeSessionId=${session.openCodeSessionId}, pending=${prior.pending.size}) ` +
                `with new session ${session.sessionId}`,
            )
            this.close(prior, "superseded-by-new-run")
          }
        }
      }
      this.byOpenCodeSessionId.set(session.openCodeSessionId, session)
      const runs = openRunsBySession.get(session.openCodeSessionId) ?? new Set<string>()
      runs.add(session.sessionId)
      openRunsBySession.set(session.openCodeSessionId, runs)
    }
    this.enforceOpenSessionCap(session)
    this.subscribeTerminal(session)
  }

  /** Whether another copy of this package holds an open Run for this OpenCode session. */
  hasOpenRunElsewhere(openCodeSessionId: string | undefined): boolean {
    if (!openCodeSessionId) return false
    const mine = new Set([...this.sessions].map((session) => session.sessionId))
    return [...openRunsBySession.get(openCodeSessionId) ?? []].some((id) => !mine.has(id))
  }

  /** Live open Run for this OpenCode session id, if any. */
  findOpenByOpenCodeSessionId(openCodeSessionId: string | undefined): CursorSession | undefined {
    if (!openCodeSessionId) return undefined
    const session = this.byOpenCodeSessionId.get(openCodeSessionId)
    return session && !session.closed ? session : undefined
  }

  isActivelyPumping(session: CursorSession): boolean {
    return this.isPumping(session)
  }

  /** Every open Run a Stop of this OpenCode session cancels, including one a newer Run did not supersede. */
  openSessionsStoppedWith(openCodeSessionId: string | undefined): CursorSession[] {
    return [...this.sessions].filter((session) =>
      !session.closed && (openCodeSessionId === undefined || stoppedWith(session) === openCodeSessionId))
  }

  /**
   * Forget every result the host still owed this Run, without writing any: the
   * host stopped the turn, and the Run is about to be cancelled.
   *
   * @returns number of pendings dropped
   */
  abandonPending(session: CursorSession): number {
    if (session.closed) return 0
    const dropped = session.pending.size
    for (const [execId, pending] of session.pending) {
      const directory = pending.resultMetadata?.managed_job_directory
      if (typeof directory === "string") releaseUnstartedTerminal(directory)
      const key = this.key(session.sessionId, execId)
      this.byExecId.delete(key)
      this.putTombstone(key, "host-interrupted", session)
    }
    session.pending.clear()
    session.deliveredExecIds = undefined
    this.scheduleHardDeadline(session)
    return dropped
  }

  /**
   * A held exec is about to be dispatched again (`src/step-order.ts`): drop
   * the entry that kept it owed while it waited, without a tombstone, so its
   * dispatch can register it afresh. False when that entry is gone (Stop, a
   * fresh turn's cancel, Cursor's abort) and the exec must not run.
   */
  forgetHeldExec(session: CursorSession, execId: number, pending: unknown): boolean {
    const current = session.pending.get(execId)
    if (session.closed || current === undefined || current !== pending || current.state !== "pending" || current.aborted) {
      return false
    }
    session.pending.delete(execId)
    this.byExecId.delete(this.key(session.sessionId, execId))
    // Its dispatch is the next frame read; an idle deadline from the wait must not precede it.
    if (session.pending.size === 0) this.recordSemanticProgress(session)
    this.scheduleHardDeadline(session)
    return true
  }

  /** Cursor withdrew this exec; returns false when it is not one the host still owes. */
  markExecAborted(session: CursorSession, execId: number): boolean {
    const pending = session.pending.get(execId)
    if (session.closed || !pending || pending.bridged || pending.aborted || pending.answered || pending.state !== "pending") return false
    pending.aborted = true
    return true
  }

  /**
   * Clear pendings that do not require a Cursor exec write: display-only bridged
   * ones, execs Cursor aborted and ones it already has the reply for. Used when the host starts a fresh user turn
   * instead of returning the result (e.g. human `continue` while a todowrite
   * mirror is outstanding).
   *
   * @returns number of pendings settled
   */
  settleBridgedPending(session: CursorSession): number {
    if (session.closed) return 0
    let settled = 0
    for (const [execId, pending] of [...session.pending.entries()]) {
      if (!pending.bridged && !pending.aborted && !pending.answered) continue
      if (pending.state === "claimed") continue
      const key = this.key(session.sessionId, execId)
      this.putTombstone(key, "delivered", session)
      session.pending.delete(execId)
      this.byExecId.delete(key)
      settled++
    }
    if (settled > 0) {
      if (session.pending.size === 0) this.recordSemanticProgress(session)
      this.scheduleHardDeadline(session)
    }
    return settled
  }

  private isPumping(session: CursorSession): boolean {
    return session.pumpOwner != null || session.pumpActive
  }

  /**
   * Force-close the oldest idle open session(s) once registration exceeds the
   * cap. Never closes a session with a live pull() mid-await, or one still
   * holding pending execs (continuation / fresh-turn cancel+drain owns those).
   * An unclosable backlog of genuinely active sessions just means the cap
   * can't be enforced until one finishes.
   */
  private enforceOpenSessionCap(justRegistered: CursorSession): void {
    while (this.sessions.size > this.maxOpenSessions) {
      let oldest: CursorSession | undefined
      for (const candidate of this.sessions) {
        if (candidate === justRegistered || this.isPumping(candidate)) continue
        // Held-open Runs with pending tools must not be cap-evicted — that is
        // mid-exec supersede by another name and throws away the prefix. An
        // exec Cursor aborted no longer waits on the host, so it does not hold.
        if ([...candidate.pending.values()].some((pending) => !pending.aborted)) continue
        if (!oldest || candidate.createdAt < oldest.createdAt) oldest = candidate
      }
      if (!oldest) {
        trace(
          `sessionManager.registerSession: open session cap exceeded ` +
            `(${this.sessions.size} > ${this.maxOpenSessions}) but no idle session is ` +
            `available to close — all remaining sessions are pumping or held-pending`,
        )
        return
      }
      trace(
        `sessionManager.registerSession: open session cap exceeded ` +
          `(${this.sessions.size} > ${this.maxOpenSessions}), force-closing oldest idle session ` +
          `${oldest.sessionId} (openCodeSessionId=${oldest.openCodeSessionId ?? "-"}, ` +
          `ageMs=${this.now() - oldest.createdAt}, pending=${oldest.pending.size})`,
      )
      this.close(oldest, "open-session-cap-exceeded")
    }
  }

  recordSemanticProgress(session: CursorSession, at?: number): void {
    if (session.closed) return
    const now = at ?? this.now()
    session.lastInboundAt = now
    session.semanticDeadlineAt = now + session.policy.semanticIdleMs
  }

  recordHeartbeatWrite(session: CursorSession): void {
    if (!session.closed) session.lastHeartbeatWriteAt = this.now()
  }

  /** Register that `session` is awaiting a result for `execId`. */
  registerPending(
    execId: number,
    session: CursorSession,
    resultField: string,
    toolName?: string,
    bridged = false,
    resultMetadata?: Record<string, unknown>,
    answered = false,
  ): void {
    this.registerSession(session)
    if (session.closed) throw new CursorProtocolError("Cannot register a pending exec on a closed Cursor session")
    const now = this.now()
    const key = this.key(session.sessionId, execId)
    this.tombstones.delete(key)
    session.pending.set(execId, {
      resultField,
      toolName,
      bridged,
      resultMetadata,
      ...(answered ? { answered } : {}),
      state: "pending",
      registeredAt: now,
      hardDeadlineAt: now + session.policy.hardCapMs,
    })
    this.byExecId.set(key, session)
    this.scheduleHardDeadline(session)
  }

  /** The pending exec info for an id on a specific session, if still awaiting it. */
  pendingFor(sessionId: string, execId: number): PendingExec | undefined {
    return this.byExecId.get(this.key(sessionId, execId))?.pending.get(execId)
  }

  classify(sessionId: string, execId: number): ContinuationClassification {
    const key = this.key(sessionId, execId)
    const session = this.byExecId.get(key)
    if (session) {
      const pending = session.pending.get(execId)
      const legacyExpiresAt = (session as CursorSession & { expiresAt?: number }).expiresAt
      if (
        !pending ||
        session.closed ||
        // Cursor never waits for an answered step, so its result writes nothing
        // and needs no live stream, also before the end has been announced.
        (session.stream.isClosed() && !pending.answered) ||
        (typeof legacyExpiresAt === "number" && this.now() >= legacyExpiresAt)
      ) {
        this.byExecId.delete(key)
        if (!session.closed) this.close(session, "remote-clean-close")
      } else if (this.hardDeadlineExpired(session, pending)) {
        this.close(session, "hard-cap-expired")
      } else if (pending.state === "pending") {
        return { kind: "deliverable", session, pending }
      } else if (pending.state === "claimed") {
        return { kind: "duplicate", reason: "in-flight" }
      } else {
        return { kind: "duplicate", reason: "delivered" }
      }
    }

    const tombstone = this.getTombstone(key)
    if (!tombstone) return { kind: "missing", reason: "missing-process-local-state" }
    if (tombstone.reason === "delivered") return { kind: "duplicate", reason: "delivered" }
    return { kind: "terminal", reason: tombstone.reason }
  }

  claim(sessionId: string, execId: number): ContinuationClaim | ContinuationClassification {
    const classification = this.classify(sessionId, execId)
    if (classification.kind !== "deliverable") return classification
    classification.pending.state = "claimed"
    return {
      session: classification.session,
      execId,
      pending: classification.pending,
    }
  }

  async deliverClaim(
    claim: ContinuationClaim,
    frames: readonly Uint8Array[],
    /** Called at each actual serialized write, before write() and its drain. */
    beforeWrite?: () => void,
    /** A completed host phase queued the interaction's next phase instead of its final reply. */
    options?: { replyDeferred: boolean },
  ): Promise<DeliveryOutcome> {
    const { session, execId, pending } = claim
    const key = this.key(session.sessionId, execId)
    const unavailable = (framesWritten: number): DeliveryOutcome | undefined => {
      if (
        !session.closed &&
        this.byExecId.get(key) === session &&
        session.pending.get(execId) === pending
      ) return undefined
      const current = this.classify(session.sessionId, execId)
      if (current.kind === "duplicate" || current.kind === "terminal") return { ...current, framesWritten }
      return { kind: "missing", reason: "missing-process-local-state", framesWritten }
    }
    const invalid = unavailable(0)
    if (invalid) return invalid
    if (pending.state !== "claimed" || this.delivering.has(pending)) {
      return {
        kind: "duplicate",
        reason: pending.state === "delivered" ? "delivered" : "in-flight",
        framesWritten: 0,
      }
    }
    if (this.hardDeadlineExpired(session, pending)) {
      this.close(session, "hard-cap-expired")
      return { kind: "terminal", reason: "hard-cap-expired", framesWritten: 0 }
    }
    this.delivering.add(pending)

    let framesWritten = 0
    try {
      if (!pending.bridged && !pending.aborted && !pending.answered && frames.length === 0 && !options?.replyDeferred) {
        throw new CursorProtocolError("No result frames were produced")
      }
      for (const frame of frames) {
        try {
          await writeStreamMessage(session.stream, frame, "continuation result", beforeWrite ? () => {
            beforeWrite()
            return true
          } : undefined)
        } catch (error) {
          // write() returned false before the drain failed: the bytes are buffered.
          if (error instanceof StreamWriteDrainError) framesWritten++
          throw error
        }
        framesWritten++
        // The Run can close or replace this pending exec while drain is awaited.
        // Never send its remaining frames or apply approval/state to that owner.
        const invalid = unavailable(framesWritten)
        if (invalid) return invalid
      }
    } catch {
      const invalid = unavailable(framesWritten)
      if (invalid) return invalid
      const reason: ContinuationTerminalReason =
        framesWritten === 0 ? "result-write-failed" : "ambiguous-partial-write"
      this.close(session, reason)
      return { kind: "terminal", reason, framesWritten }
    }

    pending.state = "delivered"
    if (pending.answered) session.answeredContinuation = true
    this.putTombstone(key, "delivered", session)
    ;(session.deliveredExecIds ??= new Set()).add(execId)
    session.pending.delete(execId)
    this.byExecId.delete(key)
    if (session.pending.size === 0) this.recordSemanticProgress(session)
    this.scheduleHardDeadline(session)
    return { kind: "delivered", framesWritten }
  }

  /** Only a terminal Cursor finish proves a locally delivered result is settled. */
  settleTurn(session: CursorSession, notice: string): void {
    const hostSessionId = session.openCodeSessionId
    if (!hostSessionId || session.pending.size !== 0 || !session.deliveredExecIds?.size) return
    const settled = {
      hostSessionId,
      conversationId: session.conversationId,
      notice,
      noteHashes: session.continuationNoteHashes ?? new Set<string>(),
    }
    for (const execId of session.deliveredExecIds) {
      const key = this.key(session.sessionId, execId)
      if (this.getTombstone(key)?.reason === "delivered") {
        this.putTombstone(key, "delivered", session, settled)
      }
    }
    session.deliveredExecIds = undefined
  }

  settledResult(
    hostSessionId: string | undefined,
    result: { sessionId: string; execId: number },
  ): SettledToolTurn | undefined {
    const settled = this.getTombstone(this.key(result.sessionId, result.execId))?.settled
    return settled && settled.hostSessionId === hostSessionId ? settled : undefined
  }

  /** A delayed result must rebuild the helper that requested it, even after its stream closed. */
  wasSideRun(result: { sessionId: string }): boolean {
    return this.sideRunIds.has(result.sessionId)
  }

  /** Find the live session awaiting one of the given exec ids. */
  findByExecIds(sessionId: string, execIds: number[]): CursorSession | undefined {
    for (const id of execIds) {
      const classification = this.classify(sessionId, id)
      if (classification.kind === "deliverable") return classification.session
    }
    return undefined
  }

  /** Mark an exec id as resolved (its result has been delivered). */
  resolve(sessionId: string, execId: number): void {
    const k = this.key(sessionId, execId)
    const s = this.byExecId.get(k)
    if (s) {
      s.pending.delete(execId)
      this.putTombstone(k, "delivered", s)
      this.scheduleHardDeadline(s)
    }
    this.byExecId.delete(k)
  }

  beginPump(session: CursorSession, owner: symbol): void {
    this.registerSession(session)
    if (session.pumpOwner && session.pumpOwner !== owner) {
      throw new CursorProtocolError("Cursor session already has an active pump")
    }
    session.pumpOwner = owner
    session.pumpActive = true
    session.answeredContinuation = undefined
  }

  isPumpOwner(session: CursorSession, owner: symbol): boolean {
    return !session.closed && session.pumpOwner === owner
  }

  endPump(session: CursorSession, owner: symbol): boolean {
    if (session.pumpOwner !== owner) return false
    session.pumpOwner = null
    session.pumpActive = false
    const deferred = session.deferredTerminalReason
    session.deferredTerminalReason = null
    if (deferred === "remote-clean-close" && this.holdsOnlyAnsweredWork(session)) {
      this.holdAfterCleanClose(session)
      return true
    }
    // A Run the host stopped is closed by its cancel, after it has read what Cursor sent last.
    if (deferred && !session.hostInterrupted) this.close(session, deferred)
    return true
  }

  /**
   * Cursor can close the Run cleanly while the host finishes an input copy
   * or clears a plan receipt after replying. Keep its final frames for the
   * next pump so the host need not rebuild the Run and repeat the work.
   */
  private holdsOnlyAnsweredWork(session: CursorSession): boolean {
    if (session.hostInterrupted) return false
    // Delivered, with the pump that plays Cursor's queued frames still to come.
    if (session.pending.size === 0) return !!session.answeredContinuation
    return [...session.pending.values()].every((pending) => pending.answered)
  }

  private holdAfterCleanClose(session: CursorSession): void {
    session.deferredTerminalReason = "remote-clean-close"
    // Nothing can be written to an ended stream; a heartbeat would fail and close the Run.
    if (session.heartbeatCancel) session.heartbeatCancel()
    else if (session.heartbeat) clearInterval(session.heartbeat)
    session.heartbeat = null
    trace(`sessionManager: Run closed cleanly while the host finishes answered steps; keeping it for the queued frames ` +
      `pending=${session.pending.size} queued=${session.heldFrames?.length ?? 0} sessionId=${session.sessionId}`)
  }



  /**
   * Swap the live bidi Run while a pump is still pulling frames.
   * Callers must cancel the session heartbeat and wait for the old stream's
   * write chain before this, so an in-flight heartbeat cannot close the session.
   */
  replaceStream(session: CursorSession, next: BidiStream, runId?: string): void {
    if (session.closed) throw new CursorProtocolError("Cannot replace stream on a closed Cursor session")
    session.heartbeatCancel?.()
    session.terminalUnsubscribe?.()
    session.terminalUnsubscribe = null
    session.deferredTerminalReason = null
    const old = session.stream
    session.stream = next
    // Preserve session totals but give the replacement Run its own estimates.
    session.billing.estimatedUsd = 0
    session.billing.estimatedOutputTokens = 0
    session.billing.estimatedReasoningTokens = 0
    delete session.billing.ledgerEpoch
    if (runId !== undefined) session.runId = runId
    session.frames = next.frames()[Symbol.asyncIterator]()
    session.pendingFrameRead = undefined
    session.pushbackFrame = undefined
    session.heldFrames = undefined
    session.parallelStep = undefined
    session.priorParallelStepCallIds = undefined
    session.stepOrder = undefined
    this.subscribeTerminal(session)
    try { old.destroy() } catch { /* already closed */ }
  }

  private subscribeTerminal(session: CursorSession): void {
    const boundStream = session.stream
    const unsubscribe = boundStream.onTerminal?.(
      (event) => {
        if (session.stream !== boundStream) return
        this.onStreamTerminal(session, event)
      },
    ) ?? (() => {})
    if (session.closed) unsubscribe()
    else session.terminalUnsubscribe = unsubscribe
  }

  private key(sessionId: string, execId: number): string {
    return `${sessionId}:${execId}`
  }

  close(
    session: CursorSession,
    reason: SessionCloseReason = "ordinary-cleanup",
    error?: CursorProviderError,
  ): void {
    if (session.closed) return
    session.closed = true
    for (const abort of session.childWaits?.values() ?? []) abort()
    session.childWaits?.clear()
    releaseRunAwaitShellCalls(session.sessionId)
    session.closeError = error ?? session.closeError ?? null
    trace(`sessionManager.close: reason=${reason} pendingCount=${session.pending.size} blobs=${session.blobs.size}`)
    if (session.heartbeatCancel) session.heartbeatCancel()
    else if (session.heartbeat) clearInterval(session.heartbeat)
    session.heartbeat = null
    session.heartbeatCancel = null
    if (session.hardDeadlineTimer) this.clearTimer(session.hardDeadlineTimer)
    session.hardDeadlineTimer = null
    session.semanticDeadlineCancel?.()
    session.semanticDeadlineCancel = null
    session.terminalUnsubscribe?.()
    session.terminalUnsubscribe = null
    session.deferredTerminalReason = null
    if (session.openCodeSessionId && !session.readOnlyConversation && LOST_RUN_REASONS.has(reason)) {
      // Calls Cursor still waited for. The host runs them on, so their results miss every checkpoint.
      const owed = [...session.pending].filter(([, pending]) => !pending.bridged && !pending.answered && !pending.aborted)
      rememberLostRunCalls(session.openCodeSessionId, session.conversationId,
        owed.map(([id]) => this.key(session.sessionId, id)))
    }
    for (const [id, pending] of session.pending) {
      const directory = pending.resultMetadata?.managed_job_directory
      if (typeof directory === "string") releaseUnstartedTerminal(directory)
      const key = this.key(session.sessionId, id)
      this.byExecId.delete(key)
      if (this.isTerminalReason(reason)) this.putTombstone(key, reason, session)
    }
    session.pending.clear()
    session.deliveredExecIds = undefined
    session.pendingFrameRead = undefined
    session.pushbackFrame = undefined
    session.heldFrames = undefined
    session.parallelStep = undefined
    session.priorParallelStepCallIds = undefined
    session.stepOrder = undefined
    session.pumpOwner = null
    session.pumpActive = false
    session.displayToolCalls?.clear()
    session.mirroredTodos = undefined
    session.blobs?.clear()
    session.conversationLease?.[Symbol.dispose]()
    session.conversationLease = undefined
    this.sessions.delete(session)
    if (session.openCodeSessionId) {
      const runs = openRunsBySession.get(session.openCodeSessionId)
      runs?.delete(session.sessionId)
      if (runs && runs.size === 0) openRunsBySession.delete(session.openCodeSessionId)
    }
    if (
      session.openCodeSessionId &&
      this.byOpenCodeSessionId.get(session.openCodeSessionId) === session
    ) {
      this.byOpenCodeSessionId.delete(session.openCodeSessionId)
    }
    try { session.stream.destroy() } catch { /* already closed */ }
  }

  /**
   * Close only if nothing is awaiting a tool result AND no pull() is actively
   * pumping this session. OpenCode aborts each doStream after finishReason
   * "tool-calls"; that abort must NOT tear down the Cursor Run stream.
   * Equally, a late cancel from the previous ReadableStream must not destroy
   * the session once the continuation has cleared pending and resumed pumping.
   * Returns true if the session was closed.
   */
  closeUnlessPending(session: CursorSession): boolean {
    if (session.closed) return true
    const pumpActive = this.isPumping(session)
    if (session.pending.size > 0 || pumpActive) {
      trace(
        `sessionManager.closeUnlessPending: KEEP open pendingCount=${session.pending.size} pumpActive=${pumpActive}`,
      )
      return false
    }
    this.close(session, "ordinary-cleanup")
    return true
  }

  dispose(): void {
    for (const session of [...this.sessions]) this.close(session, "process-disposed")
    this.byExecId.clear()
    this.toolCallRoutes.clear()
  }

  sweepHardDeadlines(): void {
    for (const session of [...this.sessions]) {
      if (
        !session.closed &&
        [...session.pending.values()].some((pending) => this.hardDeadlineExpired(session, pending))
      ) {
        this.close(session, "hard-cap-expired")
      }
    }
  }

  private onStreamTerminal(session: CursorSession, event: BidiTerminalEvent): void {
    if (event.kind === "local-close" || session.closed) return
    const reason = event.kind === "remote-error" ? "remote-error" : "remote-clean-close"
    if (event.kind === "remote-error") session.closeError = event.error
    if (reason === "remote-clean-close" && session.pumpOwner === null && this.holdsOnlyAnsweredWork(session)) {
      this.holdAfterCleanClose(session)
      return
    }
    if (session.pumpOwner !== null || session.hostInterrupted) {
      session.deferredTerminalReason = reason
      return
    }
    this.close(session, reason, event.kind === "remote-error" ? event.error : undefined)
  }

  /**
   * The host tool-call id a continuation will send for this exec, when it is
   * not `cursor_<session>_<execId>` (an early row bound to the real exec).
   * The route outlives its Run, like a tombstone, so a result that arrives
   * after the Run closed still names its exec and rebuilds from host history.
   */
  bindToolCall(toolCallId: string, sessionId: string, execId: number): void {
    this.toolCallRoutes.delete(toolCallId)
    this.toolCallRoutes.set(toolCallId, { sessionId, execId })
    while (this.toolCallRoutes.size > this.tombstoneLimit) {
      const oldest = this.toolCallRoutes.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.toolCallRoutes.delete(oldest)
    }
  }

  toolCallExec(toolCallId: string): { sessionId: string; execId: number } | undefined {
    return this.toolCallRoutes.get(toolCallId)
  }

  /**
   * Leases only grow. Session activity renews from its own time; a running
   * host tool renews from now, but never past that tool's own ceiling. The
   * ceiling limits the tool's extension, not the lease activity already gave.
   */
  private refreshHardDeadline(session: CursorSession, pending: PendingExec): number {
    if (!session.openCodeSessionId) return pending.hardDeadlineAt
    const now = this.now()
    const toolCapAt = this.activitySource.runningToolDeadline?.(
      session.openCodeSessionId,
      now,
      RUNNING_TOOL_CAP_MS,
    )
    const activityAt = this.activitySource.lastActivityAt(session.openCodeSessionId)
    if (activityAt !== undefined && activityAt > pending.registeredAt) {
      const renewedDeadline = activityAt + session.policy.hardCapMs
      if (renewedDeadline > pending.hardDeadlineAt) {
        pending.hardDeadlineAt = renewedDeadline
        trace("continuation lease renewed from OpenCode session activity")
      }
    }
    if (toolCapAt !== undefined) {
      const renewedDeadline = Math.min(now + session.policy.hardCapMs, toolCapAt)
      if (renewedDeadline > pending.hardDeadlineAt) {
        pending.hardDeadlineAt = renewedDeadline
        trace("continuation lease renewed while a host tool is running")
      }
    }
    return pending.hardDeadlineAt
  }

  private hardDeadlineExpired(session: CursorSession, pending: PendingExec): boolean {
    return this.now() >= this.refreshHardDeadline(session, pending)
  }

  private scheduleHardDeadline(session: CursorSession): void {
    if (session.hardDeadlineTimer) this.clearTimer(session.hardDeadlineTimer)
    session.hardDeadlineTimer = null
    if (session.closed || session.pending.size === 0) return
    const earliest = Math.min(
      ...[...session.pending.values()].map((pending) => this.refreshHardDeadline(session, pending)),
    )
    const delayMs = Math.max(0, earliest - this.now())
    const timer = this.setTimer(() => {
      session.hardDeadlineTimer = null
      if (session.closed) return
      if (
        [...session.pending.values()].some((pending) => this.hardDeadlineExpired(session, pending))
      ) {
        this.close(session, "hard-cap-expired")
      } else {
        this.scheduleHardDeadline(session)
      }
    }, delayMs)
    session.hardDeadlineTimer = timer
    const unref = (timer as unknown as { unref?: () => void }).unref
    if (typeof unref === "function") unref.call(timer)
  }

  private getTombstone(key: string): Tombstone | undefined {
    const tombstone = this.tombstones.get(key)
    if (!tombstone) return undefined
    if (this.now() >= tombstone.expiresAt) {
      this.tombstones.delete(key)
      return undefined
    }
    return tombstone
  }

  private putTombstone(
    key: string,
    reason: ContinuationTerminalReason | "delivered",
    session: CursorSession,
    settled?: Tombstone["settled"],
  ): void {
    if (session.sideRun) {
      this.sideRunIds.delete(session.sessionId)
      this.sideRunIds.add(session.sessionId)
      while (this.sideRunIds.size > this.tombstoneLimit) {
        this.sideRunIds.delete(this.sideRunIds.values().next().value!)
      }
    }
    this.tombstones.delete(key)
    this.tombstones.set(key, {
      reason,
      settled,
      expiresAt: this.now() + this.tombstoneTtlMs,
    })
    while (this.tombstones.size > this.tombstoneLimit) {
      const oldest = this.tombstones.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.tombstones.delete(oldest)
    }
  }

  private isTerminalReason(reason: SessionCloseReason): reason is ContinuationTerminalReason {
    return !["ordinary-cleanup", "turn-ended", "initial-write-failed"].includes(reason)
  }
}

/**
 * Read one frame, retaining ownership of the iterator read when a timeout
 * wins. Every reader uses this function so a continuation cannot overtake a
 * late frame (or discard its EOF/error).
 */
export function readSessionFrame(session: CursorSession): Promise<IteratorResult<Frame>>
export function readSessionFrame(
  session: CursorSession,
  timeoutMs: number,
): Promise<IteratorResult<Frame> | { done: true; timedOut: true }>
export async function readSessionFrame(
  session: CursorSession,
  timeoutMs?: number,
): Promise<IteratorResult<Frame> | { done: true; timedOut: true }> {
  if (session.pushbackFrame) {
    const value = session.pushbackFrame
    session.pushbackFrame = undefined
    return { done: false, value }
  }
  const held = session.heldFrames?.shift()
  if (held) return { done: false, value: held }
  const pending = session.pendingFrameRead ??= session.frames.next()
  // A timed-out read can reject while no pump is consuming it. Preserve the
  // rejection for the next reader without an unhandled detached promise.
  void pending.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = timeoutMs === undefined ? await pending : await Promise.race([
      pending,
      new Promise<{ done: true; timedOut: true }>(resolve => {
        timer = setTimeout(() => resolve({ done: true, timedOut: true }), timeoutMs)
        timer.unref?.()
      }),
    ])
    if (!("timedOut" in result) && session.pendingFrameRead === pending) {
      session.pendingFrameRead = undefined
    }
    return result
  } catch (error) {
    if (session.pendingFrameRead === pending) session.pendingFrameRead = undefined
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export const sessionManager = new SessionManager()

function installProcessCleanup(): void {
  const dispose = () => {
    try {
      sessionManager.dispose()
    } catch {
      /* ignore */
    }
  }
  process.once("exit", dispose)
  process.once("beforeExit", dispose)
}

installProcessCleanup()
