/**
 * Host-owned primary-agent synchronization for Cursor SwitchMode.
 *
 * The language model stays host-neutral: it records a canonical Cursor mode
 * (`plan`, `spec`, `agent`, ...). A host entrypoint may install this structural
 * callback when its public API can select the corresponding primary agent.
 * OpenCode 2.0 uses it to select its vendor-maintained `plan` / `build` agents
 * and continues the turn via `session.synthetic` (OpenCode 2 `switchAgent`
 * only publishes the agent and would otherwise idle).
 * On OpenCode 1.x hosts, advertised `plan_enter` / `plan_exit` tools stay
 * authoritative; without `plan_enter`, the classic entrypoint selects the
 * `plan` agent the 1.x way, with a synthetic user message for that agent.
 */

import { errorMessage, trace } from "./debug.js"
import {
  HOST_PLAN_AGENT,
  hostAgentForCursorMode,
  isHostPlanAgent,
  type HostPrimaryAgent,
} from "./protocol/cursor-mode.js"

export type HostAgentModeSwitchInput = {
  sessionID: string
  targetModeID: string
  /** Concrete Cursor Run that owns the switch. */
  cursorSessionID?: string
  /** Host primary agent the owning Run executed under, when the host reported it. */
  hostAgent?: string
}

/** A queued switch with the host primary agent its Cursor mode selects. */
export type HostAgentModeSwitchRequest = HostAgentModeSwitchInput & { agent: HostPrimaryAgent }

export type HostAgentModeSwitchFn = (
  input: HostAgentModeSwitchRequest,
) => void | Promise<void>

type PendingHostAgentModeSwitch = HostAgentModeSwitchRequest & {
  attempts: number
}

export type HostAgentModeSwitchOptions = {
  /** The switch also starts the host turn that continues the conversation. */
  resumesTurn?: boolean
  /** Selects the agent without starting a turn, for a turn the host continues itself. */
  select?: HostAgentModeSwitchFn
  /** Queue-time filter: a request the switch would not apply stays provider-owned. */
  accepts?: (input: HostAgentModeSwitchRequest) => boolean
}

type HostAgentModeSwitchRegistration = { fn: HostAgentModeSwitchFn; options: HostAgentModeSwitchOptions }
/**
 * Live switches, newest last. A host may set the plugin up more than once in
 * one process (one setup per location instance, re-setup on plugin reload) and
 * dispose an older setup after a newer one installed its switch.
 */
const registrations: HostAgentModeSwitchRegistration[] = []
function activeSwitch(): HostAgentModeSwitchRegistration | undefined {
  return registrations[registrations.length - 1]
}
const pending = new Map<string, PendingHostAgentModeSwitch>()
const applying = new Map<string, PendingHostAgentModeSwitch>()
const MAX_PENDING_HOST_AGENT_SWITCHES = 256

/** Synthetic user text that carries an OpenCode 1.x primary-agent switch. */
export function hostAgentSwitchPromptText(agent: HostPrimaryAgent): string {
  return isHostPlanAgent(agent)
    ? "Plan mode is now active. Continue planning the request above under the plan-mode " +
        "instructions, and do not implement anything until the plan is approved."
    : "Plan mode has ended. Continue with the approved work."
}

/**
 * OpenCode 1.x shape of the switch: a 1.x session runs each turn under the
 * agent of its latest user message, which is how the host's own plan_enter /
 * plan_exit change agents.
 *
 * It accepts only a real transition of a session running one of the host's
 * own primary agents: entering an existing `plan` agent from another primary
 * agent, or leaving the observed `plan` agent. Subagent and hidden internal
 * sessions (title, summary, compaction, task children) never get a user turn
 * injected.
 */
export function createPromptHostAgentModeSwitch(
  prompt: (input: { sessionID: string; agent: HostPrimaryAgent; text: string }) => Promise<unknown>,
  primaryAgents: () => ReadonlySet<string> | undefined,
): { apply: HostAgentModeSwitchFn; accepts: (input: HostAgentModeSwitchRequest) => boolean } {
  return {
    accepts: ({ agent, hostAgent }) => {
      const agents = primaryAgents()
      const current = hostAgent?.trim()
      if (!agents || !current || !agents.has(current)) return false
      return isHostPlanAgent(agent)
        ? !isHostPlanAgent(current) && agents.has(HOST_PLAN_AGENT)
        : isHostPlanAgent(current)
    },
    apply: async ({ sessionID, agent }) => {
      await prompt({ sessionID, agent, text: hostAgentSwitchPromptText(agent) })
    },
  }
}

/**
 * Install this host's native switch; it is used until a newer one is
 * installed. The returned disposer removes only this switch, so disposing an
 * older setup never removes a newer setup's switch. `undefined` removes all.
 */
export function setHostAgentModeSwitch(
  fn: HostAgentModeSwitchFn | undefined,
  options: HostAgentModeSwitchOptions = {},
): () => void {
  if (!fn) {
    registrations.length = 0
    pending.clear()
    return () => {}
  }
  const registration = { fn, options }
  registrations.push(registration)
  return () => {
    const index = registrations.lastIndexOf(registration)
    if (index >= 0) registrations.splice(index, 1)
    if (registrations.length === 0) pending.clear()
  }
}

/**
 * How this host applies a Cursor mode switch to its primary agents: `resumes`
 * when the switch also starts the next host turn, `next-turn` when the user's
 * next message runs under the new agent, undefined without a native switch.
 */
export function hostAgentModeSwitchKind(): "resumes" | "next-turn" | undefined {
  const active = activeSwitch()
  if (!active) return undefined
  return active.options.resumesTurn === true ? "resumes" : "next-turn"
}

/**
 * Queue only when this host installed a native primary-agent switch that
 * accepts the request. A read-only mode selects no primary agent.
 */
export function queueHostAgentModeSwitch(input: HostAgentModeSwitchInput): boolean {
  const sessionID = input.sessionID.trim()
  const targetModeID = input.targetModeID.trim()
  const agent = hostAgentForCursorMode(targetModeID)
  const active = activeSwitch()
  if (!active || !sessionID || !agent) return false
  if (active.options.accepts && !active.options.accepts({ ...input, sessionID, targetModeID, agent })) return false
  const hostAgent = input.hostAgent?.trim()
  pending.set(sessionID, {
    sessionID,
    targetModeID,
    agent,
    ...(input.cursorSessionID ? { cursorSessionID: input.cursorSessionID } : {}),
    ...(hostAgent ? { hostAgent } : {}),
    attempts: 0,
  })
  while (pending.size > MAX_PENDING_HOST_AGENT_SWITCHES) {
    const oldest = pending.keys().next().value as string | undefined
    if (!oldest) break
    pending.delete(oldest)
  }
  trace(
    `host-agent-mode: pending sessionID=${sessionID} ` +
      `cursorSessionID=${input.cursorSessionID ?? ""} target=${targetModeID}`,
  )
  return true
}

/**
 * True while this Run owns a switch that starts a replacement host turn.
 * Both entering plan and approving its execution must end the old Run first.
 * A request without an owner (a failed apply waiting for a later terminal
 * boundary) belongs to no Run: the next Run must do its work before applying it.
 */
export function isHostAgentHandoffPending(sessionID: string | undefined, cursorSessionID: string): boolean {
  if (activeSwitch()?.options.resumesTurn !== true) return false
  const key = sessionID?.trim()
  const state = key ? pending.get(key) : undefined
  return !!state?.cursorSessionID && state.cursorSessionID === cursorSessionID
}

/**
 * True while an approved switch into the host `plan` agent waits for its Run to
 * end and will itself start the plan-agent turn that continues the work.
 */
export function isHostPlanEntryPending(sessionID: string | undefined): boolean {
  if (activeSwitch()?.options.resumesTurn !== true) return false
  const key = sessionID?.trim()
  return !!key && isHostPlanAgent(pending.get(key)?.agent)
}

export function cancelHostAgentModeSwitch(sessionID: string | undefined): void {
  const key = sessionID?.trim()
  if (key) pending.delete(key)
}

/**
 * Apply the switch only after its Cursor Run is terminal and owns no pending
 * execs. This avoids changing the host's permission/catalog state underneath a
 * held Run that still needs to finish or receive a tool result.
 */
export async function flushHostAgentModeSwitch(
  sessionID: string | undefined,
  options: {
    cursorSessionID?: string
    terminal?: boolean
    pumpActive?: boolean
    pendingExecs?: number
  } = {},
): Promise<boolean> {
  const key = sessionID?.trim()
  if (!key) return false
  const state = pending.get(key)
  const apply = activeSwitch()?.fn
  if (!state || !apply || applying.has(key)) return false
  if (options.terminal !== true || options.pumpActive || (options.pendingExecs ?? 0) > 0) {
    return false
  }
  if (
    state.cursorSessionID
    && options.cursorSessionID
    && state.cursorSessionID !== options.cursorSessionID
  ) {
    // A newer Run reached its terminal boundary, so the owner was superseded
    // before its native-agent switch could be applied. Never let that stale
    // request mutate a later turn, and do not retain it indefinitely.
    pending.delete(key)
    trace(
      `host-agent-mode: discarded stale Run sessionID=${key} ` +
        `owner=${state.cursorSessionID} terminal=${options.cursorSessionID}`,
    )
    return false
  }
  return applySwitch(key, state, apply)
}

/**
 * The owning Run ended inside a host compaction, and the host continues the
 * turn itself afterwards. Select the agent now where the host can do that alone
 * (OpenCode 2 reads the session's agent again after compacting). OpenCode 1.x
 * changes agents with a user message and continues under the old one, so there
 * the switch waits until the continued turn ends, as after a failed apply.
 */
export async function handOverHostAgentModeSwitch(sessionID: string | undefined, cursorSessionID: string): Promise<void> {
  const key = sessionID?.trim()
  const state = key ? pending.get(key) : undefined
  if (!key || !state || state.cursorSessionID !== cursorSessionID || applying.has(key)) return
  delete state.cursorSessionID
  const select = activeSwitch()?.options.select
  if (select) await applySwitch(key, state, select)
}

async function applySwitch(key: string, state: PendingHostAgentModeSwitch, apply: HostAgentModeSwitchFn): Promise<boolean> {
  state.attempts += 1
  applying.set(key, state)
  try {
    await apply(state)
    // A request queued during the callback belongs to a later transition.
    if (pending.get(key) === state) pending.delete(key)
    trace(`host-agent-mode: switched sessionID=${key} target=${state.targetModeID}`)
    return true
  } catch (error) {
    // Keep the request pending so a later explicit provider turn can retry at
    // its own terminal boundary. The provider-owned mode reminder remains the
    // behavioral fallback until the native host switch succeeds.
    if (pending.get(key) === state) delete state.cursorSessionID
    trace(
      `host-agent-mode: FAILED sessionID=${key} target=${state.targetModeID} ` +
        `attempts=${state.attempts} err=${errorMessage(error)}`,
    )
    return false
  } finally {
    if (applying.get(key) === state) applying.delete(key)
  }
}

export function resetHostAgentModeSwitchForTests(): void {
  registrations.length = 0
  pending.clear()
  applying.clear()
}
