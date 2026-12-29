import { acknowledgeHostHistoryRewrite, awaitHostHistoryRewrite, resetHostHistoryRewritesForTests } from "../src/host-history-rewrite.js"
import { describe, expect, test, beforeEach, afterEach, setSystemTime, spyOn } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { APICallError } from "@ai-sdk/provider"
import plugin from "../src/plugin-opencode2.js"
import { earlyRowToolCallId } from "../src/early-tool-rows.js"
import type { SessionModelResolve } from "../src/opencode2/types.js"
import { CursorPlugin } from "../src/plugin.js"
import { sessionActivity } from "../src/activity.js"
import { notifyHostInterrupt, onHostInterrupt } from "../src/host-interrupt.js"
import { hydrateConversationState, persistConversationState } from "../src/protocol/conversation-state.js"
import { getPersistedConversation, resetConversationPersistenceForTests, setConversationPersistenceHookForTests } from "../src/protocol/conversation-persistence.js"
import { resetConversationBindingsForTests, restoreConversationBinding } from "../src/protocol/conversation-bind.js"
import { resetCheckpointsForTests, setCheckpoint } from "../src/protocol/checkpoint.js"
import { sessionManager } from "../src/session.js"
import { sessionFixture } from "./session-fixture.js"
import { settleRunSavesForTests } from "../src/language-model.js"
import { applyCursorProviderInventory, CURSOR_AISDK_PACKAGE, modelConfigEntryToInfo, shortVariantAliases } from "../src/opencode2/catalog.js"
import {
  accessTokenFromCredential,
  applyCursorIntegration,
  refreshOAuth,
  requireCursorAccessToken,
} from "../src/opencode2/integration.js"
import { resetAuthRenewalState } from "../src/auth-renewal.js"
import { decodeJwtExpiryMs } from "../src/auth.js"
import { CursorAuthError } from "../src/errors.js"
import { clearCompactionSessions, isCompactionSession, markCompactionSession } from "../src/compaction-marker.js"
import {
  clearSessionDirectories,
  getSessionDirectory,
  markSessionDirectory,
  opencodeDirectoryHeader,
  resolveSessionWorkspaceRoot,
} from "../src/session-directory.js"
import {
  flushHostAgentModeSwitch,
  handOverHostAgentModeSwitch,
  isHostPlanEntryPending,
  queueHostAgentModeSwitch,
  resetHostAgentModeSwitchForTests,
} from "../src/host-agent-mode.js"
import { consumeCursorShellResult, cursorShellEnvForCall, CURSOR_TIMEOUT_BACKGROUND, CURSOR_TIMEOUT_CANCEL, registerCursorShellCall, resetCursorShellCalls } from "../src/shell-timeout.js"
import { createManagedTerminal } from "../src/terminal-runner.js"
import { listenForHostSteers, matchEarlySteers, recordEarlySteer, resetHostSteersForTests } from "../src/host-steer.js"
import { nativeShellView, registerNativeBackgroundedShell, resetNativeShellViews } from "../src/shell-native.js"
import { toolResultFailure } from "../src/opencode2/tool-results.js"
import { discardPendingCursorImage, stageCursorImage } from "../src/image-staging.js"
import { hostPlansDir, opencode2PlanDir, opencodeProjectDir, setHostCacheDirOverride, setNativePlansDir } from "../src/context/paths.js"
import { openChildTranscript } from "../src/runtime-files.js"
import { hostSkillFiles, resetHostSkillFilesForTests } from "../src/context/skills.js"
import { readCache, writeCache } from "../src/models.js"
import { resetClientVersionCache } from "../src/protocol/client-version.js"
import { MODEL_CACHE_SCHEMA_VERSION, MODEL_CACHE_TTL_MS } from "../src/shared.js"
import {
  getActiveCursorMode,
  resetActiveCursorModesForTests,
  setActiveCursorMode,
} from "../src/protocol/switch-mode.js"
import type {
  IntegrationDraft,
  IntegrationMethodRegistration,
  ModelInfo2,
  ProviderEditor,
  ProviderInfo,
  PermissionAssertInput,
} from "../src/opencode2/types.js"
import type { ModelInfo } from "../src/models.js"
import { withTempHostCache } from "./host-cache.js"
import { heldTimers } from "./short-timers.js"
import { settles, waitUntil } from "./wait-until.js"

const DAY_S = 86_400

const setupCleanups: Array<() => Promise<void> | void> = []

/** This plugin's setup always returns its cleanup; fail loudly if it stops doing so. */
async function setupPlugin(ctx: Parameters<typeof plugin.setup>[0], implementation = plugin): Promise<() => Promise<void>> {
  const cleanup = await implementation.setup(ctx)
  if (typeof cleanup !== "function") throw new Error("OpenCode 2.0 plugin setup returned no cleanup")
  let settled = false
  const once = async () => {
    if (settled) return
    settled = true
    await cleanup()
  }
  setupCleanups.push(once)
  return once
}

/** Cursor browser-login session JWT: 60-day life, issue time in `time`. */
function sessionJwt(issuedAgoSec: number): string {
  const issued = Math.floor(Date.now() / 1000) - issuedAgoSec
  const payload = Buffer.from(JSON.stringify({
    type: "session",
    time: String(issued),
    exp: issued + 60 * DAY_S,
    randomness: Math.random().toString(36),
  })).toString("base64url")
  return `h.${payload}.s`
}

function jwtExpiringIn(seconds: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds, n: Math.random() }))
    .toString("base64url")
  return `h.${payload}.s`
}

/** Run `body` with `fetch` answered by `respond`. */
async function withFetch<T>(respond: (url: string) => Response | Promise<Response>, body: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => respond(String(input))) as unknown as typeof fetch
  try {
    return await body()
  } finally {
    globalThis.fetch = realFetch
  }
}

// ── Fake provider editor ──

function fakeProviderEditor() {
  const providers = new Map<string, ProviderInfo>()
  const models = new Map<string, ModelInfo2>()
  const editor: ProviderEditor = {
    add(input) {
      providers.set(input.info.id, { ...input.info })
      for (const key of [...models.keys()]) {
        if (key.startsWith(`${input.info.id}/`)) models.delete(key)
      }
      for (const model of input.models) {
        models.set(`${input.info.id}/${model.id}`, { ...model, providerID: input.info.id })
      }
    },
  }
  return { editor, providers, models }
}

/** Host-shaped editor: extra methods exist, but publishing must go through `add`. */
function fakeHostProviderEditor() {
  const inner = fakeProviderEditor()
  const calls: string[] = []
  const unused = (name: string) => {
    calls.push(name)
    throw new Error(`${name} is not how this plugin publishes the Cursor inventory`)
  }
  const editor = {
    list: () => unused("list"),
    get: () => unused("get"),
    add(input: { info: ProviderInfo; models: readonly ModelInfo2[] }) {
      calls.push("add")
      inner.editor.add(input)
    },
    update: () => unused("update"),
    remove: () => unused("remove"),
    models: {
      set: () => unused("models.set"),
      update: () => unused("models.update"),
      remove: () => unused("models.remove"),
    },
  }
  return { editor, providers: inner.providers, models: inner.models, calls }
}

const baseModel: ModelInfo = {
  id: "claude-4.5-sonnet",
  displayName: "Sonnet 4.5",
  supportsAgent: true,
  supportsThinking: false,
  maxContext: 200_000,
  variants: [],
}

describe("opencode2 provider inventory", () => {
  test("skips registration while the inventory is empty", () => {
    const { editor, providers, models } = fakeProviderEditor()
    applyCursorProviderInventory(editor, [])
    expect(providers.size).toBe(0)
    expect(models.size).toBe(0)
  })

  test("the opt-in provider and legacy catalog share one connection and wire model", () => {
    const connection = { type: "credential" as const, id: "saved", label: "Existing login" }
    const published: Parameters<ProviderEditor["add"]>[0][] = []
    const wires = applyCursorProviderInventory({ add: input => { published.push(input) } }, [baseModel], connection,
      undefined, "grokbuild")
    expect(published.map(item => item.info)).toMatchObject([
      { id: "grokbuild", name: "Grok Build", integrationID: "cursor", package: CURSOR_AISDK_PACKAGE },
      { id: "cursor", name: "Grok Build (legacy)", canonical: "grokbuild", integrationID: "cursor", package: CURSOR_AISDK_PACKAGE },
    ])
    for (const { info, models, sourceConnection } of published) {
      expect(sourceConnection).toBe(connection)
      expect(models[0]).toMatchObject({
        providerID: info.id, id: baseModel.id, modelID: baseModel.id,
        status: info.id === "cursor" ? "deprecated" : "active",
      })
    }
    expect(wires.get(baseModel.id)).toBe(baseModel.id)
  })

  test("registers the cursor provider on the aisdk path with an integration link", () => {
    const { editor, providers } = fakeProviderEditor()
    applyCursorProviderInventory(editor, [baseModel])

    const provider = providers.get("cursor")
    expect(provider).toBeDefined()
    expect(provider!.name).toBe("Grok Build")
    expect(providers.size).toBe(1)
    expect(provider!.package).toBe(CURSOR_AISDK_PACKAGE)
    // `aisdk:` is what selects the hook-driven path we supply the SDK through.
    expect(provider!.package.startsWith("aisdk:")).toBe(true)
    expect(provider!.integrationID).toBe("cursor")
    expect(provider!.activation).toBe("enabled")
  })

  test("maps a model into the 2.0 shape", () => {
    const { editor, models } = fakeProviderEditor()
    applyCursorProviderInventory(editor, [baseModel])

    const model = models.get("cursor/claude-4.5-sonnet")
    expect(model).toBeDefined()
    expect(model!.name).toBe("Sonnet 4.5")
    expect(model!.modelID).toBe("claude-4.5-sonnet")
    expect(model!.capabilities.tools).toBe(true)
    // No live image probe recorded this id, so it is text-only.
    expect(model!.capabilities.input).toEqual(["text"])
    expect(model!.capabilities.output).toEqual(["text"])
    expect(model!.limit.context).toBe(200_000)
    expect(model!.enabled).toBe(true)
    // Test fixture uses a legacy id that is not in the current pricing table.
    expect(model!.cost).toEqual([])
    expect(model!.family).toBe("claude-sonnet")
  })

  test("preserves non-empty family metadata and omits absent or blank metadata", () => {
    expect(modelConfigEntryToInfo("example", { family: "  custom-family  " }).family).toBe("custom-family")
    for (const family of [undefined, "", "   "]) {
      expect(modelConfigEntryToInfo("example", { family })).not.toHaveProperty("family")
    }
  })

  test("publishes canonical families for wire ids with context and speed suffixes", () => {
    const { editor, models } = fakeProviderEditor()
    const entries = [
      ["gpt-5.4-1m", "gpt"],
      ["claude-sonnet-4-1m", "claude-sonnet"],
      ["grok-4.7-fast", "grok"],
      ["kimi-k2.7-code", "kimi-k2"],
    ] as const
    applyCursorProviderInventory(editor, entries.map(([id]) => ({ id, variants: [] })))
    for (const [id, family] of entries) {
      expect(models.get(`cursor/${id}`)).toMatchObject({ id, modelID: id, family })
    }
  })

  test("attaches published Cursor token rates to catalog cost tiers", () => {
    const { editor, models } = fakeProviderEditor()
    applyCursorProviderInventory(editor, [
      {
        ...baseModel,
        id: "claude-sonnet-4-5",
        displayName: "Sonnet 4.5",
      },
    ])

    const model = models.get("cursor/claude-sonnet-4-5")
    expect(model!.cost).toEqual([
      {
        input: 3,
        output: 15,
        cache: { read: 0.3, write: 3.75 },
      },
    ])
  })

  test("long-context entries keep a distinct id but address the same wire model", () => {
    const { editor, models } = fakeProviderEditor()
    applyCursorProviderInventory(editor, [
      {
        ...baseModel,
        maxContextForMaxMode: 1_000_000,
        variants: [
          {
            key: "base",
            displayName: "Sonnet 4.5",
            parameterValues: [],
            isDefaultNonMax: true,
            isDefaultMax: false,
          },
          {
            key: "max",
            displayName: "Sonnet 4.5 1M",
            parameterValues: [{ id: "context", value: "1000000" }],
            isDefaultNonMax: false,
            isDefaultMax: true,
          },
        ],
      },
    ])

    const long = models.get("cursor/claude-4.5-sonnet-1m")
    expect(long).toBeDefined()
    // Synthetic OpenCode id, real Cursor id on the wire.
    expect(long!.id).toBe("claude-4.5-sonnet-1m")
    expect(long!.modelID).toBe("claude-4.5-sonnet")
    expect(long!.limit.context).toBe(1_000_000)
    expect(long!.family).toBe("claude-sonnet")
  })

  test("Fast entries keep a distinct id but address the same wire model", () => {
    const { editor, models } = fakeProviderEditor()
    applyCursorProviderInventory(editor, [
      {
        id: "composer-2.5",
        displayName: "Composer 2.5",
        supportsAgent: true,
        variants: [
          {
            key: "slow",
            displayName: "Composer 2.5",
            parameterValues: [{ id: "fast", value: "false" }],
            isDefaultNonMax: true,
            isDefaultMax: false,
          },
          {
            key: "fast",
            displayName: "Composer 2.5 Fast",
            parameterValues: [{ id: "fast", value: "true" }],
            isDefaultNonMax: false,
            isDefaultMax: true,
          },
        ],
      },
    ])

    const fast = models.get("cursor/composer-2.5-fast")
    expect(fast).toBeDefined()
    expect(fast!.id).toBe("composer-2.5-fast")
    expect(fast!.modelID).toBe("composer-2.5")
    expect(fast!.name).toBe("Composer 2.5 Fast")
    expect(fast!.family).toBe("composer")
    expect(fast!.cost).toEqual([
      {
        input: 3,
        output: 15,
        cache: { read: 0.5, write: 0 },
      },
    ])
  })

  test("variants become an array carrying their parameters in settings", () => {
    const { editor, models } = fakeProviderEditor()
    applyCursorProviderInventory(editor, [
      {
        ...baseModel,
        variants: [
          {
            key: "thinking",
            displayName: "Sonnet 4.5 Thinking",
            parameterValues: [{ id: "thinking", value: "true" }],
            isDefaultNonMax: true,
            isDefaultMax: false,
          },
        ],
      },
    ])

    const model = models.get("cursor/claude-4.5-sonnet")!
    expect(Array.isArray(model.variants)).toBe(true)
    expect(model.variants).toHaveLength(1)
    expect(model.variants[0].id).toBe("Thinking")
    expect(model.variants[0].settings).toBeDefined()
  })

  test("keeps display IDs as the only picker choices and maps short effort aliases", () => {
    const levels = ["none", "low", "medium", "high", "max"] as const
    const deepseek: ModelInfo = {
      id: "deepseek-v41-flash-1017",
      displayName: "DeepSeek V4.1 Flash 1017",
      supportsThinking: false,
      supportsAgent: true,
      maxContext: 1_048_576,
      variants: levels.map((level) => ({
        key: "deepseek-v41-flash-1017",
        displayName: `DeepSeek V4.1 Flash 1017 ${level[0]!.toUpperCase()}${level.slice(1)}`,
        parameterValues: [{ id: "reasoning_effort", value: level }],
        isDefaultNonMax: level === "high",
        isDefaultMax: level === "max",
      })),
    }

    const { editor, models } = fakeProviderEditor()
    applyCursorProviderInventory(editor, [deepseek])
    const model = models.get("cursor/deepseek-v41-flash-1017")!
    expect(model.variants.map(({ id }) => id)).toEqual(["None", "Low", "Medium", "High", "Max"])
    expect(Object.fromEntries(shortVariantAliases(model.variants, model.limit.context))).toEqual({
      none: "None", low: "Low", medium: "Medium", high: "High", max: "Max",
    })
  })

  test("normalizes extra-high to xhigh and keeps the shared effort ids", () => {
    const info = modelConfigEntryToInfo("gpt-5.4-mini", {
      name: "GPT-5.4 Mini",
      variants: {
        None: { cursorVariantParameters: [{ id: "reasoning", value: "none" }] },
        High: { cursorVariantParameters: [{ id: "reasoning", value: "high" }] },
        "Extra High": { cursorVariantParameters: [{ id: "reasoning", value: "xhigh" }] },
      },
    })
    expect(Object.fromEntries(shortVariantAliases(info.variants, info.limit.context))).toEqual({
      none: "None", high: "High", xhigh: "Extra High",
    })
    // Every effort parameter spelling Cursor publishes is recognized.
    const viaEffort = modelConfigEntryToInfo("grok-4.5", {
      name: "Grok 4.5",
      variants: {
        Low: { cursorVariantParameters: [{ id: "effort", value: "low" }] },
        High: { cursorVariantParameters: [{ id: "effort", value: "high" }] },
      },
    })
    expect(shortVariantAliases(viaEffort.variants, viaEffort.limit.context).get("high")).toBe("High")
    const viaReasoningEffort = modelConfigEntryToInfo("gemini-4-carbon", {
      name: "Gemini 4 Carbon",
      variants: {
        High: { cursorVariantParameters: [{ id: "reasoning_effort", value: "high" }] },
      },
    })
    expect(shortVariantAliases(viaReasoningEffort.variants, viaReasoningEffort.limit.context).get("high")).toBe("High")
  })

  test("omits a bare short id when thinking and non-thinking variants collide", () => {
    // claude-opus-5 and claude-haiku-5-5 list both "No Thinking High" and
    // "High": one `high` id cannot say which tuple the user meant.
    const info = modelConfigEntryToInfo("claude-opus-5", {
      name: "Claude Opus 5",
      variants: {
        "No Thinking Low": {
          cursorVariantParameters: [
            { id: "thinking", value: "false" },
            { id: "effort", value: "low" },
          ],
        },
        "No Thinking High": {
          cursorVariantParameters: [
            { id: "thinking", value: "false" },
            { id: "effort", value: "high" },
          ],
        },
        Low: {
          cursorVariantParameters: [
            { id: "thinking", value: "true" },
            { id: "effort", value: "low" },
          ],
        },
        High: {
          cursorVariantParameters: [
            { id: "thinking", value: "true" },
            { id: "effort", value: "high" },
          ],
        },
      },
    })
    const ids = info.variants.map((variant) => variant.id)
    expect(ids).toEqual(["No Thinking Low", "No Thinking High", "Low", "High"])
    expect(shortVariantAliases(info.variants, info.limit.context).size).toBe(0)
  })

  test("suffixes short ids only when an entry mixes tiers or speeds", () => {
    const tiers = modelConfigEntryToInfo("grok-4.7", {
      name: "Grok 4.7",
      variants: {
        High: { cursorVariantParameters: [{ id: "reasoning_effort", value: "high" }] },
        "High 500k": {
          cursorVariantParameters: [
            { id: "reasoning_effort", value: "high" },
            { id: "context", value: "500k" },
          ],
        },
      },
    })
    expect(Object.fromEntries(shortVariantAliases(tiers.variants, tiers.limit.context))).toEqual({
      high: "High", "high-500k": "High 500k",
    })

    const speeds = modelConfigEntryToInfo("gpt-5.6-terra", {
      name: "GPT-5.6 Terra",
      variants: {
        High: { cursorVariantParameters: [{ id: "reasoning", value: "high" }] },
        "High Fast": {
          cursorVariantParameters: [
            { id: "reasoning", value: "high" },
            { id: "fast", value: "true" },
          ],
        },
      },
    })
    expect(Object.fromEntries(shortVariantAliases(speeds.variants, speeds.limit.context))).toEqual({
      high: "High", "high-fast": "High Fast",
    })

    // A 1m entry alone names its tier in the catalog id, so it stays bare.
    const long = modelConfigEntryToInfo("claude-sonnet-5-5-1m", {
      name: "Claude Sonnet 5.5 1M",
      variants: {
        High: {
          cursorVariantParameters: [
            { id: "reasoning_effort", value: "high" },
            { id: "context", value: "1m" },
          ],
        },
      },
    })
    expect(Object.fromEntries(shortVariantAliases(long.variants, long.limit.context))).toEqual({ high: "High" })

    const mixed = modelConfigEntryToInfo("claude-opus-5-5", {
      name: "Claude Opus 5.5",
      limit: { context: 300_000 },
      variants: {
        High: {
          cursorVariantParameters: [
            { id: "effort", value: "high" },
            { id: "context", value: "300k" },
            { id: "fast", value: "false" },
          ],
        },
        "High Fast": {
          cursorVariantParameters: [
            { id: "effort", value: "high" },
            { id: "context", value: "300k" },
            { id: "fast", value: "true" },
          ],
        },
        "1M High": {
          cursorVariantParameters: [
            { id: "effort", value: "high" },
            { id: "context", value: "1m" },
            { id: "fast", value: "false" },
          ],
        },
        "1M High Fast": {
          cursorVariantParameters: [
            { id: "effort", value: "high" },
            { id: "context", value: "1m" },
            { id: "fast", value: "true" },
          ],
        },
      },
    })
    expect(Object.fromEntries(shortVariantAliases(mixed.variants, mixed.limit.context))).toEqual({
      high: "High", "high-fast": "High Fast", "high-1m": "1M High", "high-1m-fast": "1M High Fast",
    })
  })

  test("never republishes an existing id or a variant without an effort parameter", () => {
    const info = modelConfigEntryToInfo("claude-haiku-4-5", {
      name: "Claude Haiku 4.5",
      variants: {
        "No Thinking": { cursorVariantParameters: [{ id: "thinking", value: "false" }] },
        Thinking: { cursorVariantParameters: [{ id: "thinking", value: "true" }] },
      },
    })
    // A boolean `thinking` parameter is a mode, not an effort level.
    expect(info.variants.map((variant) => variant.id)).toEqual(["No Thinking", "Thinking"])
    expect(shortVariantAliases(info.variants, info.limit.context).size).toBe(0)

    const labelled = modelConfigEntryToInfo("synthetic-model", {
      name: "Synthetic",
      variants: {
        // Already-shaped ids must not gain a duplicate short twin.
        high: { cursorVariantParameters: [{ id: "reasoning", value: "high" }] },
        Low: { cursorVariantParameters: [{ id: "reasoning", value: "low" }] },
      },
    })
    expect(labelled.variants.map((variant) => variant.id)).toEqual(["high", "Low"])
    expect(Object.fromEntries(shortVariantAliases(labelled.variants, labelled.limit.context))).toEqual({ low: "Low" })
  })

  test("never publishes OpenCode's reserved default variant id", () => {
    // Both majors treat `default` as "no variant override": 2.x rewrites a
    // requested `default` to undefined before lookup, so a published tuple
    // under that id could never be selected. The display-label path already
    // rewrites it to `Standard`; the short-id path must not republish it.
    const viaReasoningEffort = modelConfigEntryToInfo("synthetic-default", {
      name: "Synthetic",
      variants: {
        Standard: { cursorVariantParameters: [{ id: "reasoning_effort", value: "default" }] },
        High: { cursorVariantParameters: [{ id: "reasoning_effort", value: "high" }] },
      },
    })
    expect(viaReasoningEffort.variants.map((variant) => variant.id)).toEqual(["Standard", "High"])
    expect(Object.fromEntries(shortVariantAliases(viaReasoningEffort.variants, viaReasoningEffort.limit.context)))
      .toEqual({ high: "High" })

    // Each effort spelling, including a mixed-tier entry where the collision
    // would otherwise be suffixed rather than dropped.
    for (const parameter of ["effort", "reasoning", "reasoning_effort"]) {
      const info = modelConfigEntryToInfo("synthetic-default", {
        name: "Synthetic",
        variants: {
          Default: { cursorVariantParameters: [{ id: parameter, value: "default" }] },
          "High 500k": {
            cursorVariantParameters: [
              { id: parameter, value: "high" },
              { id: "context", value: "500k" },
            ],
          },
        },
      })
      const ids = [...shortVariantAliases(info.variants, info.limit.context).keys()]
      expect(ids).toEqual(["high-500k"])
      // The tuple the reserved id would have named is still reachable by label.
      expect(info.variants.map(({ id }) => id)).toContain("Default")
    }
  })

  test("re-applying is idempotent (host replays transforms on reload)", () => {
    const { editor, models, providers } = fakeProviderEditor()
    applyCursorProviderInventory(editor, [baseModel])
    applyCursorProviderInventory(editor, [baseModel])

    expect(providers.size).toBe(1)
    expect(models.size).toBe(1)
  })

  test("replaces the previous inventory instead of merging", () => {
    const { editor, models } = fakeProviderEditor()
    applyCursorProviderInventory(editor, [
      baseModel,
      { ...baseModel, id: "gpt-5", displayName: "GPT-5" },
    ])
    expect(models.has("cursor/gpt-5")).toBe(true)

    applyCursorProviderInventory(editor, [baseModel])
    expect([...models.keys()]).toEqual(["cursor/claude-4.5-sonnet"])
  })

  test("binds sourceConnection onto editor.add when provided", () => {
    const seen: unknown[] = []
    const editor: ProviderEditor = {
      add(input) {
        seen.push(input.sourceConnection)
      },
    }
    applyCursorProviderInventory(editor, [baseModel], { type: "env", name: "CURSOR_API_KEY" })
    expect(seen).toEqual([{ type: "env", name: "CURSOR_API_KEY" }])
  })

  test("publishes through editor.add on a host-shaped editor", () => {
    const { editor, providers, models, calls } = fakeHostProviderEditor()
    applyCursorProviderInventory(editor, [baseModel])

    expect(calls).toEqual(["add"])
    expect(providers.get("cursor")?.package.startsWith("aisdk:")).toBe(true)
    expect(models.get("cursor/claude-4.5-sonnet")?.modelID).toBe("claude-4.5-sonnet")
  })
})

// ── Fake integration draft ──

function fakeIntegrationDraft() {
  const refs = new Map<string, { id: string; name: string }>()
  const methods: IntegrationMethodRegistration[] = []
  const draft: IntegrationDraft = {
    update(id, update) {
      const current = refs.get(id) ?? { id, name: id }
      refs.set(id, current)
      update(current)
    },
    method: {
      update(input) {
        methods.push(input)
      },
    },
  }
  return { draft, refs, methods }
}

describe("opencode2 integration", () => {
  beforeEach(() => resetAuthRenewalState())

  test("registers oauth, key, and env connection methods", () => {
    const { draft, refs, methods } = fakeIntegrationDraft()
    applyCursorIntegration(draft)

    expect(refs.get("cursor")?.name).toBe("Grok Build")
    expect(refs.size).toBe(1)
    expect(methods.find(m => m.method.type === "oauth")?.method).toMatchObject({ label: "Grok Build account (browser login)" })
    const types = methods.map((m) => m.method.type)
    expect(types).toContain("oauth")
    expect(types).toContain("key")
    expect(types).toContain("env")
  })

  test("the oauth method supplies authorize and refresh", () => {
    const { draft, methods } = fakeIntegrationDraft()
    applyCursorIntegration(draft)

    const oauth = methods.find((m) => m.method.type === "oauth")
    expect(oauth).toBeDefined()
    // Promise-valued in 2.0 (Effect-valued in the 1.18 v2 API).
    expect(typeof (oauth as any).authorize).toBe("function")
    expect(typeof (oauth as any).refresh).toBe("function")
  })

  test("the oauth login opens CURSOR_WEBSITE_URL and stores the polled session", async () => {
    const { draft, methods } = fakeIntegrationDraft()
    applyCursorIntegration(draft)
    const oauth = methods.find((m) => m.method.type === "oauth") as any
    const jwt = sessionJwt(0)
    const previous = { website: process.env.CURSOR_WEBSITE_URL, api: process.env.CURSOR_API_BASE_URL }
    process.env.CURSOR_WEBSITE_URL = "http://127.0.0.1:4100"
    process.env.CURSOR_API_BASE_URL = "http://127.0.0.1:4101"
    const polled: string[] = []
    try {
      const credential = await withFetch((url) => {
        polled.push(url)
        return Response.json({ accessToken: jwt, refreshToken: "refresh-1" })
      }, async () => {
        const result = await oauth.authorize()
        expect(result.instructions).toContain("sign in to Grok Build")
        expect(result.url.startsWith("http://127.0.0.1:4100/loginDeepControl?")).toBe(true)
        // The poll's first request waits about a second; it must happen while fetch is stubbed.
        return result.callback
      })
      expect(polled).toHaveLength(1)
      expect(polled[0]!.startsWith("http://127.0.0.1:4101/auth/poll?")).toBe(true)
      expect(credential).toMatchObject({ type: "oauth", methodID: "oauth", access: jwt, refresh: "refresh-1" })
    } finally {
      for (const [name, value] of [["CURSOR_WEBSITE_URL", previous.website], ["CURSOR_API_BASE_URL", previous.api]] as const) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  test("env method advertises CURSOR_API_KEY", () => {
    const { draft, methods } = fakeIntegrationDraft()
    applyCursorIntegration(draft)

    const env = methods.find((m) => m.method.type === "env")
    expect((env!.method as any).names).toContain("CURSOR_API_KEY")
  })

  test("a session credential that is not due is used as-is, without a request", async () => {
    const jwt = sessionJwt(DAY_S)
    const token = await withFetch(() => { throw new Error("no request expected") }, () =>
      accessTokenFromCredential({ type: "oauth", methodID: "oauth", access: jwt, refresh: jwt, expires: 0 }))
    expect(token).toBe(jwt)
  })

  test("an already-exchanged key credential is passed through unchanged", async () => {
    // Values without a raw Cursor key prefix are treated as JWTs, so no network exchange is attempted.
    const token = await accessTokenFromCredential({ type: "key", key: "example-already-token" })
    expect(token).toBe("example-already-token")
  })

  test.each(["crsr_o2", "grok_o2"])("raw key credential %s is exchanged once and cached", async (apiKey) => {
    let exchanges = 0
    const exchanged = jwtExpiringIn(3600)
    const fetchStub = (url: string) => {
      if (!url.includes("/auth/exchange_user_api_key")) throw new Error(`unexpected ${url}`)
      exchanges++
      return Response.json({ accessToken: exchanged, refreshToken: "unused" })
    }
    const first = await withFetch(fetchStub, () => accessTokenFromCredential({ type: "key", key: apiKey }))
    const second = await withFetch(fetchStub, () => accessTokenFromCredential({ type: "key", key: apiKey }))
    expect([first, second]).toEqual([exchanged, exchanged])
    expect(exchanges).toBe(1)
  })

  test("a missing credential raises a sign-in error", async () => {
    const error = await accessTokenFromCredential(undefined).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CursorAuthError)
  })

  test("refresh renews through /oauth/token and stores the JWT expiry as expires", async () => {
    const old = sessionJwt(16 * DAY_S)
    const fresh = sessionJwt(0)
    const paths: string[] = []
    const renewed = await withFetch((url) => {
      paths.push(new URL(url).pathname)
      return Response.json({ access_token: fresh, id_token: "id", shouldLogout: false })
    }, () => refreshOAuth({ type: "oauth", methodID: "oauth", access: old, refresh: old, expires: 0, metadata: { a: 1 } }))
    expect(paths).toEqual(["/oauth/token"])
    expect(renewed).toEqual({
      type: "oauth",
      methodID: "oauth",
      access: fresh,
      refresh: fresh,
      expires: decodeJwtExpiryMs(fresh)!,
      metadata: { a: 1 },
    })
  })

  test("refresh keeps a valid session through a transient failure and asks again later", async () => {
    const old = sessionJwt(16 * DAY_S)
    const credential = { type: "oauth" as const, methodID: "oauth", access: old, refresh: old, expires: 0 }
    const result = await withFetch(() => new Response("down", { status: 503 }), () => refreshOAuth(credential))
    expect(result.access).toBe(old)
    expect(result.expires).toBeGreaterThan(Date.now())
    expect(result.expires).toBeLessThan(Date.now() + 60 * 60_000)
  })

  test("refresh throws when Cursor ended the session", async () => {
    const old = sessionJwt(16 * DAY_S)
    const error = await withFetch(
      () => Response.json({ access_token: "", id_token: "", shouldLogout: true }),
      () => refreshOAuth({ type: "oauth", methodID: "oauth", access: old, refresh: old, expires: 0 }),
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CursorAuthError)
  })

  test("refresh hands the host a session this process already renewed in memory", async () => {
    const old = sessionJwt(16 * DAY_S)
    const fresh = sessionJwt(0)
    let requests = 0
    const stub = () => {
      requests++
      return Response.json({ access_token: fresh, shouldLogout: false })
    }
    const legacy = { type: "oauth" as const, methodID: "oauth", access: old, refresh: old, expires: Date.now() + 44 * DAY_S * 1000 }
    expect(await withFetch(stub, () => accessTokenFromCredential(legacy))).toBe(fresh)
    const handed = await withFetch(stub, () => refreshOAuth(legacy))
    expect(handed.access).toBe(fresh)
    expect(requests).toBe(1)
  })

  test("requireCursorAccessToken keeps a classified host error and wraps others", async () => {
    const domain = (resolve: () => Promise<any>) => ({
      transform: async () => ({ dispose: async () => {} }),
      reload: async () => {},
      connection: { active: async () => ({ type: "credential", id: "c", label: "l" }), resolve },
    }) as any
    const classified = new CursorAuthError("ended", { code: "session_logout" })
    expect(await requireCursorAccessToken(domain(async () => { throw classified })).catch((e: unknown) => e)).toBe(classified)
    const wrapped = await requireCursorAccessToken(domain(async () => { throw new Error("db down") })).catch((e: unknown) => e)
    expect(wrapped).toBeInstanceOf(CursorAuthError)
    expect((wrapped as Error).message).toContain("db down")
  })
})

describe("compaction marker", () => {
  beforeEach(() => clearCompactionSessions())

  test("records and clears by session id", () => {
    markCompactionSession("s1", true)
    expect(isCompactionSession("s1")).toBe(true)
    markCompactionSession("s1", false)
    expect(isCompactionSession("s1")).toBe(false)
  })

  test("ignores unknown and undefined session ids", () => {
    expect(isCompactionSession("nope")).toBe(false)
    expect(isCompactionSession(undefined)).toBe(false)
  })

  test("is bounded so a long-lived server cannot leak session ids", () => {
    for (let i = 0; i < 300; i++) markCompactionSession(`s${i}`, true)
    // Oldest entries evicted; newest retained.
    expect(isCompactionSession("s299")).toBe(true)
    expect(isCompactionSession("s0")).toBe(false)
  })
})

describe("opencode2 plugin shape", () => {
  test("default export is a 2.0 plugin definition", () => {
    expect(plugin.id).toBe("cursor.provider")
    expect(typeof plugin.setup).toBe("function")
    expect(plugin.server).toBe(CursorPlugin)
  })
})

// ── setup() against a fake host context ──

function fakeContext(events: readonly unknown[] = []) {
  const registered: string[] = []
  const disposed: string[] = []
  const reloads: string[] = []
  const hooks = new Map<string, (input: any) => any>()
  const transforms = new Map<string, (draft: any) => void>()
  const inventory = fakeProviderEditor()

  const registration = (label: string) => {
    registered.push(label)
    return { dispose: async () => void disposed.push(label) }
  }
  const hookDomain = (domain: string) => ({
    hook: async (name: string, callback: (input: any) => any, options?: { providerID?: string }) => {
      // Mirror the host's ModelHookOptions scoping: a scoped hook skips events
      // for any other provider (opencode `packages/core/src/plugin/hooks.ts`).
      const previous = hooks.get(`${domain}.${name}`)
      hooks.set(`${domain}.${name}`, (input: any) =>
        options?.providerID !== undefined && options.providerID !== input?.model?.providerID
          ? previous?.(input)
          : callback(input),
      )
      return registration(`${domain}.${name}`)
    },
  })
  const transformDomain = (domain: string) => ({
    transform: async (callback: (draft: any) => void) => {
      transforms.set(domain, callback)
      return registration(`${domain}.transform`)
    },
    reload: async () => {},
  })

  let activeConnection: any = undefined
  const sessionLocations = new Map<string, string>()
  const sessionPermissions = new Map<string, unknown>()

  const ctx: any = {
    app: { name: "opencode", version: "2.0", channel: "latest" },
    location: { directory: "/workspace" },
    options: {},
    aisdk: hookDomain("aisdk"),
    event: {
      subscribe: () => events.length
        ? (async function* () {
            for (const event of events) yield event
          })()
        : undefined,
    },
    integration: {
      ...transformDomain("integration"),
      connection: {
        active: async () => activeConnection,
        resolve: async () => undefined,
      },
    },
    model: { list: async () => ({ data: [...inventory.models.values()] }) },
    session: {
      ...hookDomain("session"),
      get: async ({ sessionID }: { sessionID: string }) => {
        const directory = sessionLocations.get(sessionID)
        if (!directory) throw new Error(`no fake location for session ${sessionID}`)
        const permissions = sessionPermissions.get(sessionID)
        return {
          id: sessionID,
          location: { directory },
          ...(permissions !== undefined ? { permissions } : {}),
        }
      },
      switchAgent: async () => {},
      synthetic: async () => ({}),
      prompt: async () => ({}),
    },
    websearch: transformDomain("websearch"),
    mcp: transformDomain("mcp"),
    shell: hookDomain("shell"),
    provider: {
      transform: async (callback: (editor: any) => void) => {
        transforms.set("provider", callback)
        return registration("provider.transform")
      },
      reload: async () => {
        reloads.push("provider")
        transforms.get("provider")?.(inventory.editor)
      },
    },
  }
  ctx.tool = {
    hook: hookDomain("tool").hook,
    transform: transformDomain("tool").transform,
  }

  return { ctx, registered, disposed, hooks, transforms, sessionLocations, sessionPermissions, reloads, inventory }
}

/** OpenCode's process-wide event stream: every subscriber gets every Location's events until it aborts. */
function fakeEventBus() {
  const subscribers = new Set<(event: unknown) => void>()
  const subscribe = ({ signal }: { signal?: AbortSignal } = {}) => {
    const queue: unknown[] = []
    let wake: (() => void) | undefined
    const push = (event: unknown) => { queue.push(event); wake?.() }
    subscribers.add(push)
    return (async function* () {
      try {
        while (!signal?.aborted) {
          if (queue.length) { yield queue.shift(); continue }
          await new Promise<void>((resolve) => {
            wake = resolve
            signal?.addEventListener("abort", () => resolve(), { once: true })
          })
          wake = undefined
        }
      } finally { subscribers.delete(push) }
    })()
  }
  const publish = async (event: unknown) => {
    for (const push of subscribers) push(event)
    await Bun.sleep(5)
  }
  return { subscribe, publish }
}

describe("opencode2 setup", () => {
  const connectedContext = () => {
    const host = fakeContext()
    host.ctx.integration.connection.active = async () => ({ type: "credential", id: "account", label: "Cursor" })
    host.ctx.integration.connection.resolve = async () => ({ type: "key", key: "test.account.jwt" })
    return host
  }
  const deferred = () => {
    let release!: () => void
    const promise = new Promise<void>((resolve) => { release = resolve })
    return { promise, release }
  }

  // The plugin asks for missing models every 3 s too. Hold that retry, or it
  // loads what a test expects from an event once the machine is slow enough.
  let retryTimer: { mockRestore(): void }
  beforeEach(() => {
    const real = globalThis.setInterval
    retryTimer = spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms?: number) =>
      real(run, ms === 3_000 ? 2 ** 30 : ms)) as typeof setInterval)
    resetHostAgentModeSwitchForTests()
    resetActiveCursorModesForTests()
    setNativePlansDir(undefined)
  })

  afterEach(async () => {
    const pending = setupCleanups.splice(0)
    for (const cleanup of pending.reverse()) await cleanup()
    retryTimer.mockRestore()
    setNativePlansDir(undefined)
    resetCursorShellCalls()
  })

  test.each(["cursor", "grokbuild"])("native input hooks forward only the selected %s session's attachments", async providerID => {
    await withTempHostCache(async cacheDir => {
      const id = "gemini-4-neon"
      await writeCache(cacheDir, { models: [{ ...baseModel, id }], fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
      const { ctx, hooks, inventory } = fakeContext()
      if (providerID === "grokbuild") ctx.options.providerID = providerID
      ctx.options.nativeMedia = { originalImages: true, videoModels: ["gemini-*"], videoFps: 2 }
      const model = { providerID, id }
      ctx.session.get = async () => ({ id: "media", model, location: { directory: cacheDir } })
      const cleanup = await setupPlugin(ctx)
      try {
        expect(inventory.models.get(providerID + "/" + id)?.capabilities.input).toContain("video")
        const data = "iVBORw0KGgoB"
        const request = { sessionID: "media", messageID: "m", delivery: "steer",
          prompt: { text: "inspect", files: [{ name: "item.png", uri: "data:image/png;base64," + data }] },
          metadata: {} }
        await hooks.get("session.prompt")!(request)
        expect(request.prompt.files).toEqual([])
        expect(request.delivery).toBe("queue")
        const turn = (providerID: string) => ({ sessionID: "media", agent: "build", model: { ...model, providerID },
          tools: {}, system: [], options: {}, messages: [{ id: "m", role: "user", metadata: request.metadata,
            content: [{ type: "text", text: "inspect" }] }] })
        const other = turn("other")
        await hooks.get("session.context")!(other)
        expect(other.options).toEqual({})
        expect(other.messages[0]?.content).toHaveLength(1)
        const current = turn(providerID)
        await hooks.get("session.context")!(current)
        expect(current.options).toMatchObject({ cursorSelectedVideos: { model: id, files: [{ data }] } })
        expect(JSON.stringify(current.messages[0]?.content)).not.toContain(data)
        if (providerID === "grokbuild") {
          const sdk: any = { model, package: CURSOR_AISDK_PACKAGE, options: {} }
          await hooks.get("aisdk.sdk")!(sdk)
          await hooks.get("aisdk.language")!(sdk)
          expect(sdk.language.provider).toBe(providerID)
          // The bridged options must reach media validation before auth or a Run.
          const providerOptions = { cursor: { cursorSelectedVideos: {} }, grokbuild: current.options }
          await expect(sdk.language.doStream({ prompt: [], providerOptions })).rejects.toThrow("Missing inline Cursor media part")
        }
      } finally { await cleanup() }
    })
  })

  test.each([undefined, "other", "grokbuild"])("scopes new and saved model paths to each Location (%p)", async primary => {
    await withTempHostCache(async cacheDir => {
      await writeCache(cacheDir, { models: [baseModel], fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
      const { ctx, hooks, inventory, sessionLocations } = fakeContext()
      if (primary) ctx.options.providerID = primary
      sessionLocations.set("s", cacheDir)
      const cleanup = await setupPlugin(ctx)
      try {
        const ids = primary === "grokbuild" ? ["grokbuild", "cursor"] : ["cursor"]
        expect([...inventory.providers.keys()]).toEqual(ids)
        for (const providerID of ["grokbuild", "cursor", "other"]) {
          const own = ids.includes(providerID)
          const model = { providerID, id: baseModel.id }
          const request = modelRequest("s", providerID)
          await hooks.get("session.model.request")!(request)
          expect(opencodeDirectoryHeader(request.headers)).toBe(own ? cacheDir : undefined)
          const event: any = { model, sessionID: "s", agent: "build", options: {}, messages: [], system: [] }
          await hooks.get("session.generate")!(event)
          expect(event.options.opencodeSessionGenerate).toBe(own ? true : undefined)
          const sdk: any = { model, package: "unrelated", options: {} }
          await hooks.get("aisdk.sdk")!(sdk)
          await hooks.get("aisdk.language")!(sdk)
          expect(sdk.language?.provider).toBe(own ? providerID : undefined)
        }
      } finally { await cleanup() }
    })
  })

  test("reloads the provider inventory from cache without writing opencode.json", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "cursor-oc2-plugin-config-"))
    const cacheDir = mkdtempSync(join(tmpdir(), "cursor-oc2-plugin-cache-"))
    const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = configDir
    setHostCacheDirOverride(cacheDir)
    try {
      await writeCache(cacheDir, {
        models: [baseModel],
        fetchedAt: Date.now(),
        schemaVersion: MODEL_CACHE_SCHEMA_VERSION,
      })
      const { ctx, registered, reloads, inventory } = fakeContext()

      const cleanup = await setupPlugin(ctx)

      expect(registered).toContain("provider.transform")
      expect(reloads).toEqual(["provider"])
      expect(inventory.providers.get("cursor")?.package).toContain("aisdk:")
      expect(inventory.providers.get("cursor")?.integrationID).toBe("cursor")
      expect(inventory.models.get(`cursor/${baseModel.id}`)?.providerID).toBe("cursor")
      expect(existsSync(join(configDir, "opencode.json"))).toBe(false)
      expect(existsSync(join(configDir, "opencode.jsonc"))).toBe(false)
      await cleanup()
    } finally {
      setHostCacheDirOverride(undefined)
      if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
      rmSync(configDir, { recursive: true, force: true })
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  test("does not rewrite an existing opencode.json", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "cursor-oc2-plugin-broken-"))
    const cacheDir = mkdtempSync(join(tmpdir(), "cursor-oc2-plugin-cache-"))
    const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = configDir
    setHostCacheDirOverride(cacheDir)
    const existing = '{ "plugin": ["example"] }\n'
    const path = join(configDir, "opencode.json")
    writeFileSync(path, existing)
    try {
      await writeCache(cacheDir, {
        models: [baseModel],
        fetchedAt: Date.now(),
        schemaVersion: MODEL_CACHE_SCHEMA_VERSION,
      })
      const { ctx } = fakeContext()
      const cleanup = await setupPlugin(ctx)
      expect(readFileSync(path, "utf8")).toBe(existing)
      await cleanup()
    } finally {
      setHostCacheDirOverride(undefined)
      if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
      rmSync(configDir, { recursive: true, force: true })
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  test("resolves aliases before a Run and gives exact host variant IDs precedence", async () => {
    await withTempHostCache(async (cacheDir) => {
      await writeCache(cacheDir, {
        models: [{ ...baseModel, variants: [
          { key: "max", displayName: "Max", parameterValues: [{ id: "effort", value: "max" }],
            isDefaultNonMax: false, isDefaultMax: false },
          { key: "extra-high", displayName: "Extra High", parameterValues: [{ id: "effort", value: "extra-high" }],
            isDefaultNonMax: false, isDefaultMax: false },
        ] }],
        fetchedAt: Date.now(),
        schemaVersion: MODEL_CACHE_SCHEMA_VERSION,
      })
      const { ctx, hooks, inventory } = fakeContext()
      const cleanup = await setupPlugin(ctx)
      try {
        const key = `cursor/${baseModel.id}`
        const model = inventory.models.get(key)!
        expect(model.variants.map(({ id }) => id)).toEqual(["Max", "Extra High"])
        const resolve = async (variant: string, providerID = "cursor") => {
          const input = { sessionID: "session", agent: "build", kind: "primary",
            model: { providerID, id: baseModel.id, variant } }
          await hooks.get("session.experimental.model.resolve")!(input)
          return input.model.variant
        }
        expect(await resolve("max")).toBe("Max")
        expect(await resolve("xhigh")).toBe("Extra High")
        expect(await resolve("Max")).toBe("Max")
        expect(await resolve("typo")).toBe("typo")
        expect(await resolve("max", "different-provider")).toBe("max")
        inventory.models.set(key, { ...model, variants: [{ id: "max" }, ...model.variants] })
        expect(await resolve("max")).toBe("max")
      } finally {
        await cleanup()
      }
    })
  })

  test("writes CreatePlan plans in OpenCode 2.0's Plan directory", async () => {
    const { ctx } = fakeContext()
    const cleanup = await setupPlugin(ctx)
    expect(hostPlansDir()).toBe(opencode2PlanDir())
    await cleanup()
    expect(hostPlansDir()).not.toBe(opencode2PlanDir())
  })

  test("leaves MCP placement to the host across provider switches and discovery reloads", () => withTempHostCache(async () => {
    const { ctx, transforms, hooks, sessionLocations } = fakeContext()
    const cleanup = await setupPlugin(ctx)
    const servers = [
      ["docs", { type: "remote" }],
      ["native", { type: "local", codemode: false }],
      ["my.docs", { type: "remote" }],
      ["my_docs", { type: "local", codemode: true }],
      ["opencode", { type: "local" }],
    ]
    const original = structuredClone(servers)
    // These are OpenCode's registrations, before the location-wide transform.
    const tools = [
      { id: "docs_lookup", options: { namespace: "docs", codemode: { idempotent: true }, permission: "docs_lookup" } },
      { id: "native_run", options: { namespace: "native", codemode: false } },
      { id: "my_docs_search", options: { namespace: "my_docs", codemode: true } },
      { id: "opencode_session_move", options: { namespace: "opencode", codemode: { pinned: true } } },
    ]
    const replay = () => {
      const before = structuredClone(tools)
      transforms.get("tool")?.({
        add: () => {},
        list: () => tools,
        update: (id: string, update: (tool: (typeof tools)[number]) => void) => {
          const tool = tools.find((item) => item.id === id)
          if (tool) update(tool)
        },
      })
      expect(tools).toEqual(before)
      expect(servers).toEqual(original)
    }

    replay()
    transforms.get("mcp")?.({ list: () => servers })
    replay()
    const sessionID = "mcp-placement"
    sessionLocations.set(sessionID, "/workspace")
    for (const providerID of ["other", "cursor", "other"]) {
      const event = {
        sessionID, model: { providerID }, agent: "build", messages: [], system: [],
        tools: { execute: { description: "Code Mode", input: {} }, native_run: { description: "Run", input: {} } },
      }
      const before = structuredClone(event.tools)
      await hooks.get("session.context")!(event)
      expect(event.tools).toEqual(before)
      replay()
    }
    tools.push({ id: "docs_search", options: { namespace: "docs", codemode: true } })
    replay()
    transforms.get("mcp")?.({ list: () => [] })
    replay()
    await cleanup()
  }))

  test("sets up on a host without the mcp domain", async () => {
    const { ctx, registered } = fakeContext()
    delete ctx.mcp
    const cleanup = await setupPlugin(ctx)
    expect(registered).not.toContain("mcp.transform")
    expect(registered).toContain("provider.transform")
    await cleanup()
  })

  test("registers every domain it needs and returns a cleanup", async () => {
    const { ctx, registered, transforms } = fakeContext()
    const cleanup = await setupPlugin(ctx)

    expect(registered).toContain("integration.transform")
    expect(registered).toContain("provider.transform")
    expect(registered).toContain("aisdk.sdk")
    expect(registered).toContain("aisdk.language")
    expect(registered).toContain("tool.transform")
    expect(registered).toContain("tool.execute.before")
    expect(registered).toContain("tool.execute.after")
    expect(registered).toContain("session.context")
    expect(registered).toContain("session.compaction")
    expect(registered).toContain("session.generate")
    expect(registered).toContain("session.title")
    expect(registered).toContain("shell.create.before")
    expect(registered).toContain("websearch.transform")
    expect(registered).not.toContain("mcp.transform")
    expect(typeof cleanup).toBe("function")

    const tools: Array<{
      name: string
      output?: unknown
      options?: { codemode?: boolean }
    }> = []
    transforms.get("tool")!({ add: (tool: { name: string; output?: unknown; options?: { codemode?: boolean } }) => tools.push(tool) })
    expect(tools.map((tool) => tool.name)).toEqual(["cursor_image_save"])
    expect(tools[0]?.options?.codemode).toBe(false)
    expect(tools[0]?.output).toBeDefined()
  })

  test("registers cursor_image_save and leaves web search to the host tool", async () => {
    const { ctx, transforms } = fakeContext()
    await setupPlugin(ctx)
    const tools: Array<{ name: string; options?: { permission?: string; codemode?: boolean } }> = []
    transforms.get("tool")!({
      add: (tool: { name: string; options?: { permission?: string; codemode?: boolean } }) => tools.push(tool),
      get: (id: string) => id === "websearch"
        ? { id: "websearch", name: "websearch", description: "", input: {}, execute: async () => ({}) }
        : undefined,
    })
    expect(tools.map((t) => t.name)).toEqual(["cursor_image_save"])
    expect(tools[0]?.options).toEqual({ codemode: false, permission: "edit" })
    expect(tools.map((t) => t.name)).not.toContain("custom_websearch")
  })

  test("cursor_image_save obtains per-path native permission before committing staged bytes", async () => {
    const { ctx, transforms, sessionLocations } = fakeContext()
    await setupPlugin(ctx)
    let registered: {
      execute: (
        input: { image_id: string },
        context: { sessionID: string },
      ) => Promise<{ output: { bytes: number }; content: string }>
    } | undefined
    transforms.get("tool")!({ add: (tool: typeof registered) => {
      registered = tool
    } })
    const workspace = mkdtempSync(join(tmpdir(), "oc2-img-ws-"))
    const projectDir = mkdtempSync(join(tmpdir(), "oc2-img-proj-"))
    sessionLocations.set("ses_img", workspace)
    const permissions: PermissionAssertInput[] = []
    ctx.permission = { assert: async (input: PermissionAssertInput) => { permissions.push(input) } }
    try {
      const target = join(projectDir, "assets", "dot.png")
      const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
      const image_id = stageCursorImage({ path: target, projectDir, mime: "image/png", data: png })
      const context = { sessionID: "ses_img", agent: "build", messageID: "msg_img", id: "cursor_img" }
      const result = await registered!.execute({ image_id }, context)
      expect(result.output.bytes).toBe(png.length)
      expect(readFileSync(target)).toEqual(Buffer.from(png))
      expect(permissions.map(input => input.action)).toEqual(["external_directory", "edit"])
      expect(permissions[1]).toMatchObject({
        sessionID: "ses_img", agent: "build",
        source: { type: "tool", messageID: "msg_img", id: "cursor_img" },
      })
      expect(permissions[1]!.resources[0]).not.toContain("../")
    } finally {
      rmSync(workspace, { recursive: true, force: true })
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  test.each(["plan-deny", "user-decline", "no-permission-api"] as const)(
    "cursor_image_save writes nothing after %s", async outcome => {
      const { ctx, transforms, sessionLocations } = fakeContext()
      await setupPlugin(ctx)
      let execute!: (input: { image_id: string }, context: {
        sessionID: string; agent: string; messageID: string; id: string;
      }) => Promise<unknown>
      transforms.get("tool")!({ add: (tool: { execute: typeof execute }) => { execute = tool.execute } })
      const workspace = mkdtempSync(join(tmpdir(), "oc2-img-deny-"))
      sessionLocations.set("ses_img_deny", workspace)
      const refusal = new Error(outcome)
      const seen: PermissionAssertInput[] = []
      if (outcome !== "no-permission-api") {
        ctx.permission = { assert: async (input: PermissionAssertInput) => {
          seen.push(input)
          if (input.action === "edit") throw refusal
        } }
      }
      const target = join(workspace, "assets", "denied.png")
      const image_id = stageCursorImage({ path: target, projectDir: workspace,
        mime: "image/png", data: Uint8Array.of(1, 2, 3) })
      try {
        const saving = execute({ image_id }, {
          sessionID: "ses_img_deny", agent: "plan", messageID: "msg_deny", id: "cursor_deny",
        })
        if (outcome === "no-permission-api") await expect(saving).rejects.toThrow("permission assertion")
        else await expect(saving).rejects.toBe(refusal)
        expect(existsSync(join(workspace, "assets"))).toBe(false)
        if (seen.length) expect(seen[0]).toMatchObject({
          agent: "plan", action: "edit", resources: ["assets/denied.png"],
        })
      } finally {
        // A refused save keeps its staged bytes for a retry; do not leak them into later files.
        discardPendingCursorImage(image_id)
        rmSync(workspace, { recursive: true, force: true })
      }
    },
  )

  test("cursor_image_save falls back to the tool-context ask when permission.assert is absent", async () => {
    const { ctx, transforms, sessionLocations } = fakeContext()
    await setupPlugin(ctx)
    let execute!: (input: { image_id: string }, context: {
      sessionID: string; agent: string; messageID: string; id: string;
      ask?: (request: {
        permission: string; patterns: string[]; always: string[]; metadata: Record<string, unknown>
      }) => Promise<void>
    }) => Promise<{ output: { path: string } }>
    transforms.get("tool")!({ add: (tool: { execute: typeof execute }) => { execute = tool.execute } })
    const workspace = mkdtempSync(join(tmpdir(), "oc2-img-ask-ws-"))
    const projectDir = mkdtempSync(join(tmpdir(), "oc2-img-ask-proj-"))
    sessionLocations.set("ses_img_ask", workspace)
    const asked: Array<{ permission: string; patterns: string[] }> = []
    const target = join(projectDir, "assets", "asked.png")
    const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)
    const image_id = stageCursorImage({ path: target, projectDir, mime: "image/png", data: png })
    try {
      const result = await execute({ image_id }, {
        sessionID: "ses_img_ask", agent: "build", messageID: "msg_ask", id: "cursor_ask",
        ask: async request => { asked.push({ permission: request.permission, patterns: request.patterns }) },
      })
      expect(asked.map(entry => entry.permission)).toEqual(["external_directory", "edit"])
      expect(readFileSync(target)).toEqual(Buffer.from(png))
      // Outside the workspace the path is absolute, in the staged form.
      expect(result.output.path).toBe(target)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  test("cursor_image_save retains a staging failure instead of treating it as permission denial", async () => {
    const { ctx, transforms, sessionLocations } = fakeContext()
    await setupPlugin(ctx)
    let execute!: (input: { image_id: string }, context: {
      sessionID: string; agent: string; messageID: string; id: string;
    }) => Promise<unknown>
    transforms.get("tool")!({ add: (tool: { execute: typeof execute }) => { execute = tool.execute } })
    const workspace = mkdtempSync(join(tmpdir(), "oc2-img-staging-failure-"))
    sessionLocations.set("ses_missing_image", workspace)
    let assertions = 0
    ctx.permission = { assert: async () => { assertions++ } }
    try {
      await expect(execute({ image_id: "unknown-image" }, {
        sessionID: "ses_missing_image", agent: "plan", messageID: "msg_missing", id: "missing_image",
      })).rejects.toThrow("No pending Cursor image")
      expect(assertions).toBe(0)
    } finally { rmSync(workspace, { recursive: true, force: true }) }
  })

  test.each(["id", "callID"] as const)("accepts the %s tool execution identifier", async (field) => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)

    const executionID = `cursor_shell_${field}`
    registerCursorShellCall(executionID, {
      background_shell_spawn: true,
      command: "echo hello",
      working_directory: "/tmp",
    })
    const input = { command: "echo hello" }
    await hooks.get("tool.execute.before")!({
      tool: "bash",
      sessionID: "session",
      agent: "agent",
      messageID: "message",
      [field]: executionID,
      input,
    })
    // OpenCode 2.0 injects the wrapper via shell.create.before for bash/zsh,
    // so the advertised command stays the original user payload.
    expect(typeof input.command).toBe("string")

    const result = { output: "hello\n", metadata: {} }
    await hooks.get("tool.execute.after")!({
      tool: "bash",
      sessionID: "session",
      agent: "agent",
      messageID: "message",
      [field]: executionID,
      input,
      status: "completed",
      result,
    })
    expect(result.output).toBe("hello\n")
  })

  test("session.deleted reclaims child and parent transcripts across plugin reloads", () => withTempHostCache(async () => {
    const { ctx } = fakeContext()
    const bus = fakeEventBus()
    ctx.event.subscribe = bus.subscribe
    const root = opencodeProjectDir(ctx.location.directory)
    const first = openChildTranscript(root, "ses_parent", "ses_child")!
    const sibling = openChildTranscript(root, "ses_parent", "ses_other")!
    const nested = openChildTranscript(root, "ses_child", "ses_nested")!
    const unrelated = openChildTranscript(root, "ses_elsewhere", "ses_keep")!
    const cleanup = await setupPlugin(ctx)
    try {
      // Session.remove in OpenCode 2.6.7 packages/core/src/session.ts sends only sessionID.
      await bus.publish({ type: "session.execution.succeeded", data: { sessionID: "ses_child" } })
      expect(existsSync(first)).toBe(true)
      await bus.publish({ type: "session.deleted", data: { sessionID: "ses_child" } })
      await waitUntil(() => !existsSync(first) && !existsSync(nested))
      expect(existsSync(sibling)).toBe(true)
      await bus.publish({ type: "session.deleted", data: { sessionID: "ses_parent" } })
      await waitUntil(() => !existsSync(join(root, "agent-transcripts", "ses_parent")))
      expect(existsSync(unrelated)).toBe(true)
    } finally { await cleanup() }
  }))

  test("subagent execute.after records the child from a completed launch only", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const frames = { next: async () => ({ done: true as const, value: undefined }) }
    const session = sessionFixture({
      sessionId: "launch", conversationId: "launch-conversation", openCodeSessionId: "parent", frames,
      stream: { write() {}, end() {}, destroy() {}, isClosed: () => false, frames: () => ({ [Symbol.asyncIterator]: () => frames }) } as any,
      pending: new Map(), displayToolCalls: new Map(), nextBridgedExecId: 900_000, blobs: new Map(), toolDescriptors: [],
      requestContext: {}, allowTools: true, pumpActive: false, heartbeat: null,
      usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
    })
    sessionManager.registerPending(7, session, "subagent_result", "subagent", false, {})
    const launch = { sessionID: "ses_child", status: "running" }
    const finish = (event: Record<string, unknown>) => hooks.get("tool.execute.after")!({
      tool: "subagent", sessionID: "parent", agent: "build", messageID: "message", id: "cursor_launch_7", input: {}, ...event,
    })
    const child = () => session.pending.get(7)?.resultMetadata?.hostChildID
    try {
      await finish({ status: "error", error: new Error("denied"), result: { metadata: launch } })
      expect(child()).toBeUndefined()
      await finish({ status: "completed", tool: "read", result: { metadata: launch } })
      expect(child()).toBeUndefined()
      await finish({ status: "completed", result: { metadata: launch, output: { ...launch, output: "Started" } } })
      expect(child()).toBe("ses_child")
    } finally {
      sessionManager.dispose()
    }
  })

  test("cleanup disposes every registration", async () => {
    const { ctx, registered, disposed } = fakeContext()
    const cleanup = await setupPlugin(ctx)
    await (cleanup as () => Promise<void>)()

    expect(disposed.sort()).toEqual([...registered].sort())
  })

  test("the provider transform is a no-op until models are published", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "cursor-oc2-plugin-empty-"))
    setHostCacheDirOverride(cacheDir)
    try {
      const { ctx, inventory } = fakeContext()
      await setupPlugin(ctx)
      expect(inventory.providers.size).toBe(0)
    } finally {
      setHostCacheDirOverride(undefined)
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  test("a transform replay with no models leaves an existing inventory in place", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "cursor-oc2-plugin-keep-"))
    setHostCacheDirOverride(cacheDir)
    try {
      const { ctx, inventory } = fakeContext()
      const kept: ModelInfo2 = {
        id: "keep-me",
        modelID: "keep-me",
        providerID: "cursor",
        name: "Keep",
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        variants: [],
        time: { released: 0 },
        cost: [],
        status: "active",
        enabled: true,
        limit: { context: 1, output: 1 },
      }
      inventory.editor.add({
        info: { id: "cursor", name: "Cursor", package: "aisdk:keep", activation: "enabled" },
        models: [kept],
      })

      const cleanup = await setupPlugin(ctx)
      await ctx.provider.reload()

      expect(inventory.models.get("cursor/keep-me")?.name).toBe("Keep")
      expect(inventory.providers.get("cursor")?.package).toBe("aisdk:keep")
      await cleanup()
    } finally {
      setHostCacheDirOverride(undefined)
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  test("a discarded transform cannot admit native attachments", () => withTempHostCache(async cacheDir => {
    await writeCache(cacheDir, { models: [baseModel], fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
    const { ctx, hooks, transforms } = fakeContext()
    ctx.options.nativeMedia = { originalImages: true }
    ctx.session.get = async () => ({ id: "s", model: { providerID: "cursor", id: baseModel.id } })
    ctx.provider.reload = async () => {
      transforms.get("provider")!(fakeProviderEditor().editor)
      throw new Error("host discarded the inventory")
    }
    const cleanup = await setupPlugin(ctx)
    try {
      const files = [{ uri: "data:image/png;base64,iVBORw0KGgoB" }]
      const request = { sessionID: "s", messageID: "m", delivery: "steer", prompt: { text: "inspect", files } }
      await hooks.get("session.prompt")!(request)
      expect(request.prompt.files).toEqual(files)
      expect(request.delivery).toBe("steer")
    } finally { await cleanup() }
  }))

  test("a failed provider.reload after cache seed does not throw and does not publish", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "cursor-oc2-plugin-reload-fail-"))
    const cacheDir = mkdtempSync(join(tmpdir(), "cursor-oc2-plugin-reload-fail-cache-"))
    const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = configDir
    setHostCacheDirOverride(cacheDir)
    try {
      await writeCache(cacheDir, {
        models: [baseModel],
        fetchedAt: Date.now(),
        schemaVersion: MODEL_CACHE_SCHEMA_VERSION,
      })
      const { ctx, inventory } = fakeContext()
      let attempts = 0
      ctx.provider.reload = async () => {
        attempts++
        throw new Error("reload failed")
      }

      const cleanup = await setupPlugin(ctx)
      await waitUntil(() => attempts > 0)

      expect(inventory.providers.size).toBe(0)
      expect(inventory.models.size).toBe(0)
      await cleanup()
    } finally {
      setHostCacheDirOverride(undefined)
      if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
      rmSync(configDir, { recursive: true, force: true })
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  test("the aisdk sdk hook resolves the token per Run, not when the SDK is built", () => withTempHostCache(async () => {
    const { ctx, hooks } = fakeContext()
    let resolves = 0
    ctx.integration.connection = {
      active: async () => ({ type: "credential", id: "c", label: "Cursor" }),
      resolve: async () => {
        resolves++
        return { type: "key", key: "example-already-token" }
      },
    }
    // With a connected credential and no cached models, setup asks Cursor for
    // the model list and warns when that fails.
    const warning = spyOn(console, "warn").mockImplementation(() => {})
    try {
      await withFetch(() => new Response("unavailable", { status: 503 }), async () => {
        const cleanup = await setupPlugin(ctx)
        await new Promise((resolve) => setTimeout(resolve, 0))
        const before = resolves
        const event: any = { model: { providerID: "cursor", id: "m", modelID: "m" }, package: CURSOR_AISDK_PACKAGE, options: {} }
        await hooks.get("aisdk.sdk")!(event)
        expect(typeof event.sdk?.languageModel).toBe("function")
        expect(resolves).toBe(before)
        expect(typeof cleanup).toBe("function")
        if (typeof cleanup === "function") await cleanup()
      })
    } finally {
      warning.mockRestore()
    }
  }))

  test("a preloaded Cursor SDK still resolves current credentials before opening a Run", () => withTempHostCache(async () => {
    const { ctx, hooks } = fakeContext()
    const cleanup = await setupPlugin(ctx)
    await new Promise((resolve) => setTimeout(resolve, 0))
    let resolves = 0
    ctx.integration.connection = {
      active: async () => ({ type: "credential", id: "current", label: "Cursor" }),
      resolve: async () => {
        resolves++
        throw new Error("synthetic credential unavailable")
      },
    }
    const fallback = { languageModel: () => ({ doStream: async () => ({ bypassed: true }) }) }
    const event: any = {
      model: { providerID: "cursor", id: "m", modelID: "m" },
      package: CURSOR_AISDK_PACKAGE,
      sdk: fallback,
      options: {
        apiKey: "example-stale-token",
        getAccessToken: async () => { throw new Error("stale resolver used") },
        retry: { maxAttempts: 1 },
      },
    }
    try {
      await hooks.get("aisdk.sdk")!(event)
      expect(event.sdk).not.toBe(fallback)
      expect(resolves).toBe(0)
      const failure: unknown = await event.sdk.languageModel("m").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Respond briefly" }] }],
      }).catch((error: unknown) => error)
      expect(APICallError.isInstance(failure)).toBe(true)
      if (!APICallError.isInstance(failure)) throw new Error("Expected terminal sign-in failure")
      expect(failure).toMatchObject({
        statusCode: 401,
        isRetryable: false,
        responseHeaders: { "x-should-retry": "false" },
      })
      expect(failure.message).toContain("synthetic credential capacity_limit")
      expect(failure.cause).toBeInstanceOf(CursorAuthError)
      expect(resolves).toBe(1)
    } finally {
      await cleanup()
    }
  }))

  test("the sdk hook preserves another provider's preloaded SDK", async () => {
    const { ctx, hooks } = fakeContext()
    const cleanup = await setupPlugin(ctx)
    const sdk = { languageModel: () => ({}) }
    try {
      const event: any = { model: { providerID: "other" }, package: "other-provider", options: {}, sdk }
      await hooks.get("aisdk.sdk")!(event)
      expect(event.sdk).toBe(sdk)
    } finally {
      await cleanup()
    }
  })

  test("the aisdk language hook resolves the wire model id", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)

    const asked: string[] = []
    const event: any = {
      model: { providerID: "cursor", id: "sonnet-1m", modelID: "sonnet" },
      sdk: {
        languageModel: (id: string) => {
          asked.push(id)
          return { id }
        },
      },
      options: {},
    }
    await hooks.get("aisdk.language")!(event)
    expect(asked).toEqual(["sonnet"])
    expect(event.language).toEqual({ id: "sonnet" })
  })

  test("the aisdk language hook ignores other providers", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)

    const event: any = {
      model: { providerID: "anthropic", id: "x", modelID: "x" },
      sdk: { languageModel: () => ({}) },
      options: {},
    }
    await hooks.get("aisdk.language")!(event)
    expect(event.language).toBeUndefined()
  })

  // Regression: on a fresh install setup() runs before /connect, so the first
  // token resolution necessarily fails. Memoizing that failure pinned the
  // plugin to "no credentials" for the whole process and models never loaded,
  // even after a successful login — a restart was required.
  test("retries credential resolution after a first-run miss", () => withTempHostCache(async () => {
    const bus = fakeEventBus()
    const { ctx, inventory } = fakeContext()
    ctx.event.subscribe = bus.subscribe
    let connected = false
    ctx.integration.connection.active = async () => connected ? { type: "credential", id: "c1", label: "Cursor" } : undefined
    ctx.integration.connection.resolve = async () => ({ type: "key", key: "example-already-token" })
    const models = { models: [{ name: "after-login", client_display_name: "after-login", supports_agent: true, variants: [] }] }
    await withFetch((url) => Response.json(url.endsWith("/AvailableModels") ? models : {}), async () => {
      const cleanup = await setupPlugin(ctx)
      try {
        expect(inventory.models.size).toBe(0)
        // The user completes /connect; the host reports no credential event, only its next activity.
        connected = true
        await bus.publish({ type: "session.created", data: { sessionID: "ses_after_login" } })
        await waitUntil(() => inventory.models.has("cursor/after-login"))
      } finally { await cleanup() }
    })
  }))

  describe("cold model readiness (#91)", () => {
    let cacheDir: string
    let previousVersion: string | undefined
    let originalFetch: typeof fetch
    const modelResponse = (id = "ready-model") => Response.json({ models: [{
      name: id, client_display_name: id, supports_agent: true, variants: [],
    }] })
    beforeEach(() => {
      cacheDir = mkdtempSync(join(tmpdir(), "cursor-model-readiness-"))
      setHostCacheDirOverride(cacheDir)
      previousVersion = process.env.CURSOR_CLIENT_VERSION
      process.env.CURSOR_CLIENT_VERSION = "cli-test"
      resetClientVersionCache()
      originalFetch = globalThis.fetch
    })
    afterEach(async () => {
      for (const cleanup of setupCleanups.splice(0).reverse()) await cleanup()
      globalThis.fetch = originalFetch
      if (previousVersion === undefined) delete process.env.CURSOR_CLIENT_VERSION
      else process.env.CURSOR_CLIENT_VERSION = previousVersion
      resetClientVersionCache()
      setHostCacheDirOverride(undefined)
      rmSync(cacheDir, { recursive: true, force: true })
    })

    test("an immediate cold-cache selection waits for discovery AND publication", async () => {
      const discovery = deferred()
      const publication = deferred()
      let requested = false
      let publishing = false
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (!String(input).endsWith("/AvailableModels")) return Response.json({})
        requested = true
        await discovery.promise
        return modelResponse()
      }) as typeof fetch
      const { ctx, inventory } = connectedContext()
      const reload = ctx.provider.reload
      ctx.provider.reload = async () => { publishing = true; await publication.promise; await reload() }
      let activated = false
      const setup = setupPlugin(ctx).then(() => { activated = true })
      try {
        await waitUntil(() => requested)
        expect(activated).toBe(false)
        discovery.release()
        await waitUntil(() => publishing)
        expect(activated).toBe(false)
        publication.release()
        await setup
        // Host session entry points select a model only after activation.
        expect(inventory.models.has("cursor/ready-model")).toBe(true)
      } finally {
        discovery.release(); publication.release(); await setup
      }
    })

    test("warm cache returns without waiting for credential resolution", async () => {
      await writeCache(cacheDir, { models: [baseModel], fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
      const credentials = deferred()
      const { ctx, inventory } = connectedContext()
      ctx.integration.connection.resolve = async () => { await credentials.promise; return undefined }
      const cleanup = await setupPlugin(ctx)
      expect(inventory.models.has(`cursor/${baseModel.id}`)).toBe(true)
      await cleanup()
      credentials.release()
      await Bun.sleep(10)
    })

    for (const source of ["cached", "discovered"] as const) {
      test(`${source} models still publish when the connection lookup fails`, async () => {
        if (source === "cached") await writeCache(cacheDir, {
          models: [baseModel], fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION,
        })
        const { ctx, inventory } = connectedContext()
        const publications: Array<Parameters<ProviderEditor["add"]>[0]> = []
        const add = inventory.editor.add
        inventory.editor.add = (input) => { publications.push(input); add(input) }
        const warning = spyOn(console, "warn").mockImplementation(() => {})
        let lookups = 0
        ctx.integration.connection.active = async () => {
          lookups++
          // Discovery needs one successful credential read. Publication lookups
          // fail so the inventory is published without sourceConnection.
          const credentialLookup = source === "cached" ? 2 : 1
          if (lookups === credentialLookup) {
            return { type: "credential", id: "account", label: "Cursor" }
          }
          throw new Error("connection lookup unavailable")
        }
        let discoveries = 0
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          if (!String(input).endsWith("/AvailableModels")) return Response.json({})
          discoveries++
          return modelResponse()
        }) as typeof fetch
        try {
          await setupPlugin(ctx)
          if (source === "cached") await waitUntil(() => discoveries === 1 && inventory.models.has("cursor/ready-model"))
          const id = "ready-model"
          expect(inventory.models.has(`cursor/${id}`)).toBe(true)
          expect(publications.length).toBe(source === "cached" ? 2 : 1)
          expect(publications.every((publication) => !("sourceConnection" in publication))).toBe(true)
          expect(warning).not.toHaveBeenCalled()
          expect(discoveries).toBe(1)
          await ctx.provider.reload()
          expect(inventory.models.has(`cursor/${id}`)).toBe(true)
          expect(publications.at(-1)).not.toHaveProperty("sourceConnection")
          // Publishing inventory without metadata must not bypass Run auth.
          const error = await requireCursorAccessToken(ctx.integration).catch((error: unknown) => error)
          expect(error).toBeInstanceOf(CursorAuthError)
          expect(String(error)).toContain("connection lookup unavailable")
        } finally { warning.mockRestore() }
      })
    }

    for (const end of ["a catalog loads", "five minutes pass"] as const) {
      test(`failed discovery is retried every 3 s until ${end}`, async () => {
        retryTimer.mockRestore()
        const [realSet, realClear] = [globalThis.setInterval, globalThis.clearInterval]
        const retries: { tick: () => void; timer: unknown }[] = []
        const cleared: unknown[] = []
        const set = spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms?: number) => {
          const timer = realSet(run, ms)
          if (ms === 3_000) retries.push({ tick: run, timer })
          return timer
        }) as typeof setInterval)
        const clear = spyOn(globalThis, "clearInterval").mockImplementation(((timer) => {
          cleared.push(timer)
          realClear(timer as Timer)
        }) as typeof clearInterval)
        const warning = spyOn(console, "warn").mockImplementation(() => {})
        const startedAt = Date.now()
        let requests = 0
        let failing = true
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          if (!String(input).endsWith("/AvailableModels")) return Response.json({})
          requests++
          return failing ? Response.json({ error: "unavailable" }, { status: 503 }) : modelResponse()
        }) as typeof fetch
        try {
          const { ctx, inventory } = connectedContext()
          await setupPlugin(ctx)
          expect(retries).toHaveLength(1)
          const { tick, timer } = retries[0]!
          const atStartup = requests
          tick()
          await waitUntil(() => requests > atStartup)
          // Let the failed attempt settle: a retry joins one that still runs.
          await Bun.sleep(20)
          expect(cleared).not.toContain(timer)

          if (end === "a catalog loads") {
            failing = false
            tick()
            await waitUntil(() => inventory.models.has("cursor/ready-model"))
          } else {
            setSystemTime(new Date(startedAt + 300_000 + 60_000))
          }
          const before = requests
          tick()
          expect(cleared).toContain(timer)
          await Bun.sleep(20)
          expect(requests).toBe(before)
        } finally {
          setSystemTime()
          set.mockRestore()
          clear.mockRestore()
          warning.mockRestore()
        }
      })
    }

    test("missing credentials keep /connect active and a later event discovers models", async () => {
      globalThis.fetch = (async (input: RequestInfo | URL) => String(input).endsWith("/AvailableModels")
        ? modelResponse() : Response.json({})) as typeof fetch
      const bus = fakeEventBus()
      const { ctx, inventory, disposed, registered } = fakeContext()
      ctx.event.subscribe = bus.subscribe
      await setupPlugin(ctx)
      expect(inventory.models.size).toBe(0)
      expect(registered).toContain("integration.transform")
      expect(disposed).toEqual([])
      ctx.integration.connection = connectedContext().ctx.integration.connection
      await bus.publish({ type: "credential.updated", data: { integrationID: "cursor" } })
      await waitUntil(() => inventory.models.has("cursor/ready-model"))
    })

    for (const failure of ["rejected credential", "discovery authentication", "discovery unavailable", "network", "empty catalog", "publication"] as const) {
      test(`${failure} reports its real error and allows a later retry`, async () => {
        const warning = spyOn(console, "warn").mockImplementation(() => {})
        const bus = fakeEventBus()
        const { ctx, inventory } = connectedContext()
        ctx.event.subscribe = bus.subscribe
        let failing = true
        const resolve = ctx.integration.connection.resolve
        ctx.integration.connection.resolve = async () => {
          if (failing && failure === "rejected credential") throw new CursorAuthError("Cursor session ended", { code: "session_logout" })
          return resolve()
        }
        const reload = ctx.provider.reload
        ctx.provider.reload = async () => {
          if (failing && failure === "publication") throw new Error("inventory reload failed")
          await reload()
        }
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          if (!String(input).endsWith("/AvailableModels")) return Response.json({})
          if (failing && failure === "discovery authentication") return Response.json({ error: "unauthenticated" }, { status: 401 })
          if (failing && failure === "discovery unavailable") return Response.json({ error: "unavailable" }, { status: 503 })
          if (failing && failure === "network") throw new Error("connection lost")
          if (failing && failure === "empty catalog") return Response.json({ models: [] })
          return modelResponse()
        }) as typeof fetch
        try {
          await setupPlugin(ctx)
          expect(inventory.models.size).toBe(0)
          expect(warning).toHaveBeenCalledTimes(1)
          const expected = { "rejected credential": "Cursor session ended", "discovery authentication": "401",
            "discovery unavailable": "503", network: "network request failed",
            "empty catalog": "empty model catalog", publication: "inventory reload failed" }[failure]
          expect(String(warning.mock.calls[0]?.[0])).toContain(expected)
          // An unrelated replay must not publish the failed candidate.
          if (failure === "publication") {
            failing = false
            await ctx.provider.reload()
            expect(inventory.models.size).toBe(0)
          }
          failing = false
          await bus.publish({ type: "session.updated", data: { sessionID: "retry" } })
          await waitUntil(() => inventory.models.has("cursor/ready-model"))
        } finally { warning.mockRestore() }
      })
    }

    test("credential changes during discovery never publish the previous account", async () => {
      const first = deferred()
      const bus = fakeEventBus()
      const { ctx, inventory } = connectedContext()
      ctx.event.subscribe = bus.subscribe
      let requests = 0
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (!String(input).endsWith("/AvailableModels")) return Response.json({})
        if (++requests === 1) { await first.promise; return modelResponse("old-account") }
        expect(inventory.models.has("cursor/old-account")).toBe(false)
        return modelResponse("new-account")
      }) as typeof fetch
      const setup = setupPlugin(ctx)
      try {
        await waitUntil(() => requests === 1)
        ctx.integration.connection.resolve = async () => ({ type: "key", key: "new.account.jwt" })
        await bus.publish({ type: "credential.switched", data: { integrationID: "cursor" } })
        first.release()
        await setup
        expect(requests).toBe(2)
        expect(inventory.models.has("cursor/new-account")).toBe(true)
        expect(inventory.models.has("cursor/old-account")).toBe(false)
      } finally { first.release(); await setup }
    })

    test("a credential switch during a failed publication immediately refreshes the new account", async () => {
      const publication = deferred()
      const bus = fakeEventBus()
      const { ctx, inventory } = connectedContext()
      ctx.event.subscribe = bus.subscribe
      let requests = 0
      let reloads = 0
      let publishing = false
      const reload = ctx.provider.reload
      ctx.provider.reload = async () => {
        if (++reloads === 1) {
          publishing = true
          await publication.promise
          await reload() // a late host replay must not use the superseded candidate
          expect(inventory.models.has("cursor/old-account")).toBe(false)
          throw new Error("old-account reload failed")
        }
        await reload()
      }
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (!String(input).endsWith("/AvailableModels")) return Response.json({})
        return modelResponse(++requests === 1 ? "old-account" : "new-account")
      }) as typeof fetch
      const setup = setupPlugin(ctx)
      try {
        await waitUntil(() => publishing)
        ctx.integration.connection.resolve = async () => ({ type: "key", key: "new.account.jwt" })
        await bus.publish({ type: "credential.switched", data: { integrationID: "cursor" } })
        publication.release()
        await setup
        expect(requests).toBe(2)
        expect(inventory.models.has("cursor/new-account")).toBe(true)
        expect(inventory.models.has("cursor/old-account")).toBe(false)
      } finally { publication.release(); await setup }
    })

    test("a stuck credential resolver releases startup at the deadline and cannot publish late", async () => {
      const credentials = deferred()
      const warning = spyOn(console, "warn").mockImplementation(() => {})
      const { ctx, inventory } = connectedContext()
      ctx.integration.connection.resolve = async () => {
        await credentials.promise
        return { type: "key", key: "late.account.jwt" }
      }
      let requests = 0
      globalThis.fetch = (async (_input: RequestInfo | URL) => { requests++; return modelResponse() }) as typeof fetch
      try {
        await setupPlugin(ctx)
        expect(String(warning.mock.calls[0]?.[0])).toContain("timed out after 10000ms")
        credentials.release()
        await Bun.sleep(10)
        expect(requests).toBe(0)
        expect(inventory.models.size).toBe(0)
      } finally { credentials.release(); warning.mockRestore() }
    }, 15_000)

    test("cleanup prevents an in-flight discovery from publishing", async () => {
      await writeCache(cacheDir, { models: [baseModel], fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
      const discovery = deferred()
      const finished = deferred()
      const bus = fakeEventBus()
      const { ctx, inventory, reloads } = connectedContext()
      ctx.event.subscribe = bus.subscribe
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (!String(input).endsWith("/AvailableModels")) return Response.json({})
        await discovery.promise
        finished.release()
        return modelResponse()
      }) as typeof fetch
      const cleanup = await setupPlugin(ctx)
      await bus.publish({ type: "credential.updated", data: { integrationID: "cursor" } })
      await cleanup()
      const count = reloads.length
      discovery.release()
      await finished.promise
      await waitUntil(async () => (await readCache(cacheDir))?.models[0]?.id === "ready-model")
      expect(reloads.length).toBe(count)
      expect(inventory.models.has("cursor/ready-model")).toBe(false)
    })
  })

  describe("stale catalog recheck", () => {
    const modelResponse = () => Response.json({ models: [{
      name: "new-model",
      client_display_name: "New Model",
      supports_agent: true,
      variants: [{ display_name: "Max", parameter_values: [{ id: "effort", value: "max" }] }],
    }] })
    const activity = { type: "session.created", data: { sessionID: "catalog-session" } }
    const cachedKey = `cursor/${baseModel.id}`
    const seedResponse = () => Response.json({ models: [{
      name: baseModel.id,
      client_display_name: baseModel.displayName ?? baseModel.id,
      supports_agent: true,
      variants: [],
    }] })
    const seedCache = (cacheDir: string, model: ModelInfo, fetchedAt: number) =>
      writeCache(cacheDir, { models: [model], fetchedAt, schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
    const withCatalog = (
      availableModels: () => Response | Promise<Response>,
      body: (fixture: ReturnType<typeof connectedContext> & {
        cacheDir: string
        bus: ReturnType<typeof fakeEventBus>
        expiresAt: number
      }) => Promise<void>,
      expiredAtStartup = false,
    ) => withTempHostCache(async (cacheDir) => {
      const start = Date.now()
      // A successful activation recheck stamps the catalog now, so later expiry
      // is measured from that recheck rather than from the seed's old age.
      const expiresAt = expiredAtStartup ? start : start + MODEL_CACHE_TTL_MS
      await seedCache(cacheDir, baseModel, expiredAtStartup ? start - MODEL_CACHE_TTL_MS : start)
      const bus = fakeEventBus()
      const host = connectedContext()
      host.ctx.event.subscribe = bus.subscribe
      setSystemTime(new Date(start))
      let activationRequests = 0
      let activationSettled = false
      try {
        await withFetch((url) => {
          if (!url.endsWith("/AvailableModels")) return Response.json({})
          // Activation rechecks even a fresh seed. Later calls are the test's.
          if (!expiredAtStartup && activationRequests++ === 0) {
            activationSettled = true
            return seedResponse()
          }
          const response = availableModels()
          activationSettled = true
          return response
        }, async () => {
          const cleanup = await setupPlugin(host.ctx)
          try {
            // Fresh seeds publish, then the activation recheck publishes again.
            // An expired seed whose first fetch fails keeps the seed reload only.
            await waitUntil(() => activationSettled && host.inventory.models.has(cachedKey)
              && (expiredAtStartup || host.reloads.length === 2))
            if (expiredAtStartup) await Bun.sleep(20)
            await body({ ...host, cacheDir, bus, expiresAt })
          } finally { await cleanup() }
        })
      } finally { setSystemTime() }
    })

    test("one in-place refresh serves simultaneous activity at the original expiry and updates alias lookup", async () => {
      const discovery = deferred()
      let requests = 0
      await withCatalog(async () => {
        requests++
        await discovery.promise
        return modelResponse()
      }, async ({ bus, cacheDir, expiresAt, hooks, inventory, reloads }) => {
        try {
          setSystemTime(new Date(expiresAt - 1))
          await bus.publish(activity)
          expect(requests).toBe(0)

          setSystemTime(new Date(expiresAt))
          // A fresh write to the shared cache does not belong to this setup.
          await seedCache(cacheDir, { ...baseModel, id: "other-account" }, Date.now())
          await Promise.all([
            bus.publish(activity),
            bus.publish({ type: "message.updated", data: activity.data }),
            bus.publish({ type: "session.updated", data: activity.data }),
          ])
          await waitUntil(() => requests === 1)
          expect(reloads).toHaveLength(2)
          discovery.release()
          await waitUntil(() => inventory.models.has("cursor/new-model"))
          expect(inventory.models.has("cursor/other-account")).toBe(false)
          expect(inventory.models.get("cursor/new-model")?.variants.map(({ id }) => id)).toEqual(["Max"])
          const selection = { sessionID: activity.data.sessionID, agent: "build", kind: "primary",
            model: { providerID: "cursor", id: "new-model", variant: "max" } }
          await hooks.get("session.experimental.model.resolve")!(selection)
          expect(selection.model.variant).toBe("Max")

          await bus.publish(activity)
          expect(requests).toBe(1)
          expect(reloads).toHaveLength(3)
        } finally { discovery.release() }
      })
    })

    test("failed and empty rechecks retain inventory and the cache file until recovery", async () => {
      let requests = 0
      await withCatalog(() => {
        if (++requests === 1) return new Response("unavailable", { status: 503 })
        if (requests === 2) return Response.json({ models: [] })
        return modelResponse()
      }, async ({ bus, cacheDir, expiresAt, inventory, reloads }) => {
        const previous = await readCache(cacheDir)
        expect(previous?.models.map(({ id }) => id)).toEqual([baseModel.id])
        setSystemTime(new Date(expiresAt))
        await bus.publish(activity)
        await waitUntil(() => requests === 1)
        setSystemTime(new Date(expiresAt + 59_999))
        await bus.publish(activity)
        expect(requests).toBe(1)
        expect(inventory.models.has(cachedKey)).toBe(true)
        expect(reloads).toHaveLength(2)

        setSystemTime(new Date(expiresAt + 60_000))
        await bus.publish(activity)
        await waitUntil(() => requests === 2)
        setSystemTime(new Date(expiresAt + 179_999))
        await bus.publish(activity)
        expect(requests).toBe(2)
        expect(inventory.models.has(cachedKey)).toBe(true)
        expect(reloads).toHaveLength(2)
        expect(await readCache(cacheDir)).toEqual(previous)

        setSystemTime(new Date(expiresAt + 180_000))
        await bus.publish(activity)
        await waitUntil(() => inventory.models.has("cursor/new-model"))
        expect(requests).toBe(3)
        expect(reloads).toHaveLength(3)
        expect((await readCache(cacheDir))?.models.map(({ id }) => id)).toEqual(["new-model"])
      })
    })

    test("a fresh cache recheck publishes a model Cursor added since the seed", async () => {
      await withTempHostCache(async (cacheDir) => {
        await writeCache(cacheDir, {
          models: [baseModel],
          fetchedAt: Date.now(),
          schemaVersion: MODEL_CACHE_SCHEMA_VERSION,
        })
        const { ctx, inventory, reloads } = connectedContext()
        let requests = 0
        await withFetch((url) => {
          if (!url.endsWith("/AvailableModels")) return Response.json({})
          requests++
          return modelResponse()
        }, async () => {
          const cleanup = await setupPlugin(ctx)
          try {
            expect(inventory.models.has(cachedKey)).toBe(true)
            await waitUntil(() => inventory.models.has("cursor/new-model"))
            expect(requests).toBe(1)
            expect(reloads.length).toBe(2)
            expect(inventory.models.has(cachedKey)).toBe(false)
            expect((await readCache(cacheDir))?.models.map(({ id }) => id)).toEqual(["new-model"])
          } finally { await cleanup() }
        })
      })
    })

    test("a failed fresh-cache recheck keeps the seed and retries after backoff", async () => {
      await withTempHostCache(async (cacheDir) => {
        const start = Date.now()
        await writeCache(cacheDir, {
          models: [baseModel],
          fetchedAt: start,
          schemaVersion: MODEL_CACHE_SCHEMA_VERSION,
        })
        const bus = fakeEventBus()
        const { ctx, inventory } = connectedContext()
        ctx.event.subscribe = bus.subscribe
        let requests = 0
        setSystemTime(new Date(start))
        try {
          await withFetch((url) => {
            if (!url.endsWith("/AvailableModels")) return Response.json({})
            requests++
            return requests === 1 ? new Response("unavailable", { status: 503 }) : modelResponse()
          }, async () => {
            const cleanup = await setupPlugin(ctx)
            try {
              await waitUntil(() => requests === 1)
              await Bun.sleep(20)
              expect(inventory.models.has(cachedKey)).toBe(true)
              await bus.publish(activity)
              expect(requests).toBe(1)
              setSystemTime(new Date(start + 60_000))
              await bus.publish(activity)
              await waitUntil(() => inventory.models.has("cursor/new-model"))
              expect(requests).toBe(2)
            } finally { await cleanup() }
          })
        } finally { setSystemTime() }
      })
    })

    test("a turn rechecks the expired catalog when the event stream has closed", async () => {
      await withTempHostCache(async (cacheDir) => {
        const start = Date.now()
        const expiresAt = start + MODEL_CACHE_TTL_MS
        await seedCache(cacheDir, baseModel, start)
        const { ctx, hooks, inventory, reloads } = connectedContext()
        const streamEnded = deferred()
        ctx.event.subscribe = async function* () { streamEnded.release() }
        let requests = 0
        await withFetch((url) => {
          if (!url.endsWith("/AvailableModels")) return Response.json({})
          requests++
          // Activation republishes the seed. Only the expired turn adds new-model.
          return requests === 1 ? Response.json({ models: [{
            name: baseModel.id, client_display_name: baseModel.displayName, supports_agent: true, variants: [],
          }] }) : modelResponse()
        }, async () => {
          setSystemTime(new Date(start))
          const cleanup = await setupPlugin(ctx)
          try {
            await streamEnded.promise
            await waitUntil(() => reloads.length === 2)
            const turn = hooks.get("session.context")!
            const event = { sessionID: "catalog-session", agent: "build", model: { providerID: "openai" } }
            await turn(event)
            expect(requests).toBe(1)
            expect(inventory.models.has(cachedKey)).toBe(true)
            setSystemTime(new Date(expiresAt))
            await turn(event)
            await waitUntil(() => inventory.models.has("cursor/new-model"))
            expect(requests).toBe(2)
          } finally {
            await cleanup()
            setSystemTime()
          }
        })
      })
    })

    test("a missing credential backs off, but a credential switch retries immediately", async () => {
      let requests = 0
      await withCatalog(() => { requests++; return modelResponse() }, async ({ bus, ctx, expiresAt, inventory }) => {
        const connection = ctx.integration.connection.active
        let lookups = 0
        ctx.integration.connection.active = async () => { lookups++; return undefined }
        setSystemTime(new Date(expiresAt))
        await bus.publish(activity)
        await waitUntil(() => lookups === 1)
        await bus.publish(activity)
        expect(lookups).toBe(1)
        expect(requests).toBe(0)
        expect(inventory.models.has(cachedKey)).toBe(true)

        ctx.integration.connection.active = connection
        await bus.publish({ type: "credential.switched", data: { integrationID: "cursor" } })
        await waitUntil(() => inventory.models.has("cursor/new-model"))
        expect(requests).toBe(1)
      })
    })

    test("an expired startup fallback retains its age and backs off", async () => {
      let requests = 0
      await withCatalog(() => ++requests === 1 ? new Response("unavailable", { status: 503 }) : modelResponse(),
        async ({ bus, expiresAt, inventory, reloads }) => {
          await bus.publish(activity)
          expect(requests).toBe(1)
          expect(reloads).toHaveLength(1)
          setSystemTime(new Date(expiresAt + 60_000))
          await bus.publish(activity)
          await waitUntil(() => inventory.models.has("cursor/new-model"))
          expect(requests).toBe(2)
        }, true)
    })

    test("held deadlines wait for elapse and respect cancellation by an earlier callback", async () => {
      using deadlines = heldTimers((ms) => ms === 3)
      const fired: string[] = []
      setTimeout(() => { fired.push("first"); clearTimeout(second) }, 3)
      const second = setTimeout(() => fired.push("second"), 3)
      await Bun.sleep(15)
      expect(fired).toEqual([])
      deadlines.elapse()
      deadlines.elapse()
      expect(fired).toEqual(["first"])
    })

    test("a readiness timeout backs off and a late credential cannot publish", async () => {
      let requests = 0
      await withCatalog(() => { requests++; return modelResponse() }, async ({ bus, ctx, expiresAt, inventory, reloads }) => {
        const credential = deferred()
        const resolve = ctx.integration.connection.resolve
        let resolutions = 0
        ctx.integration.connection.resolve = async () => {
          if (++resolutions === 1) await credential.promise
          return resolve()
        }
        try {
          setSystemTime(new Date(expiresAt))
          // Stall before fetch so only the 10s readiness deadline can fire. The
          // startup test above waits that deadline out in real time.
          using deadlines = heldTimers((ms) => ms === 10_000)
          await bus.publish(activity)
          await waitUntil(() => resolutions === 1)
          expect(deadlines.delays).toEqual([10_000])
          deadlines.elapse()
          await Bun.sleep(10)
          await bus.publish(activity)
          await bus.publish(activity)
          expect(resolutions).toBe(1)
          credential.release()
          await bus.publish(activity)
          expect(requests).toBe(0)
          expect(reloads).toHaveLength(2)
          expect(inventory.models.has(cachedKey)).toBe(true)

          setSystemTime(new Date(expiresAt + 60_000))
          await bus.publish(activity)
          await waitUntil(() => inventory.models.has("cursor/new-model"))
          expect(requests).toBe(1)
        } finally { credential.release() }
      })
    })
  })

  test("credential updates replace a fresh cache with the selected account's inventory", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "cursor-oc2-account-switch-"))
    const previousApiBase = process.env.CURSOR_API_BASE_URL
    const previousVersion = process.env.CURSOR_CLIENT_VERSION
    setHostCacheDirOverride(cacheDir)
    using server = Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname.endsWith("/AvailableModels")) {
          return Response.json({
            models: [{
              name: "new-account",
              client_display_name: "New Account Model",
              supports_agent: true,
              variants: [],
            }],
          })
        }
        return Response.json({})
      },
    })
    process.env.CURSOR_API_BASE_URL = server.url.origin
    process.env.CURSOR_CLIENT_VERSION = "cli-test"
    resetClientVersionCache()
    try {
      await writeCache(cacheDir, {
        models: [{ ...baseModel, id: "old-account", displayName: "Old Account Model" }],
        fetchedAt: Date.now(),
        schemaVersion: MODEL_CACHE_SCHEMA_VERSION,
      })
      const { ctx, inventory } = fakeContext([{
        type: "credential.updated",
        data: { integrationID: "cursor" },
      }])
      ctx.integration.connection.active = async () => ({
        type: "credential",
        id: "new-account-credential",
        label: "Cursor",
      })
      ctx.integration.connection.resolve = async () => ({
        type: "key",
        key: "new.account.jwt",
      })

      const cleanup = await setupPlugin(ctx)
      try {
        await waitUntil(() => inventory.models.has("cursor/new-account"))
        expect(inventory.models.has("cursor/old-account")).toBe(false)
      } finally {
        await cleanup()
      }
    } finally {
      setHostCacheDirOverride(undefined)
      if (previousApiBase === undefined) delete process.env.CURSOR_API_BASE_URL
      else process.env.CURSOR_API_BASE_URL = previousApiBase
      if (previousVersion === undefined) delete process.env.CURSOR_CLIENT_VERSION
      else process.env.CURSOR_CLIENT_VERSION = previousVersion
      resetClientVersionCache()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  test("keeps a parent lease active while a child form or permission prompt is open", async () => {
    sessionActivity.clear()
    const start = Date.now()
    const { ctx } = fakeContext([
      { type: "session.updated", data: { info: { id: "child", parentID: "parent" } } },
      { type: "form.created", data: { form: { id: "frm_1", sessionID: "child", title: "Pick", fields: [] } } },
      { type: "permission.asked", data: { id: "per_1", sessionID: "child", action: "bash", resources: [] } },
      { type: "permission.replied", data: { sessionID: "child", requestID: "per_1", reply: "once" } },
    ])
    const cleanup = await setupPlugin(ctx)
    try {
      await waitUntil(() => sessionActivity.lastActivityAt("parent") !== undefined)
      await new Promise((resolve) => setTimeout(resolve, 20))
      setSystemTime(new Date(start + 3_600_000))
      // The form is still open; the permission was answered.
      await waitUntil(() => sessionActivity.lastActivityAt("parent") === start + 3_600_000)
    } finally {
      setSystemTime()
      await cleanup()
      sessionActivity.clear()
    }
  })

  test("projects the host's shell.exited status onto the owning terminal", () => withTempHostCache(async root => {
    const hostShellId = "sh_exit_event"
    const outputFile = join(root, "shell-output")
    writeFileSync(outputFile, "actual output\n")
    const view = registerNativeBackgroundedShell({
      sessionKey: "ses_shell_event", hostShellId, outputFile, command: "exit 4", workingDirectory: root, terminalsRoot: root,
    })!
    const { ctx } = fakeContext([{ type: "shell.exited", data: { id: hostShellId, status: "exited", exit: 4 } }])
    const cleanup = await setupPlugin(ctx)
    try {
      await waitUntil(() => nativeShellView(view.recordPath)?.final?.exit === 4)
      const record = readFileSync(view.recordPath, "utf8")
      expect(record).toContain("actual output")
      expect(record).toContain("status: failed")
      expect(record).toContain("exit_code: 4")
    } finally {
      await cleanup()
      resetNativeShellViews()
    }
  }))

  test("reports a stopped execution to the model, and a shutdown again from cleanup", async () => {
    const heard: Array<[string | undefined, string, number | "now"]> = []
    const before = Date.now()
    const stop = onHostInterrupt((sessionID, reason, at) => {
      heard.push([sessionID, reason, sessionID ? at : at >= before ? "now" : at])
    })
    const { ctx } = fakeContext([
      { type: "session.execution.succeeded", data: { sessionID: "ses_done" } },
      { type: "session.execution.failed", data: { sessionID: "ses_failed", error: { type: "unknown", message: "x" } } },
      { type: "session.execution.interrupted", created: 1_790_000_000_000, data: { sessionID: "ses_restart", reason: "shutdown" } },
      { type: "session.execution.interrupted", created: 1_790_000_000_001, data: { sessionID: "ses_stop", reason: "user" } },
    ])
    const cleanup = await setupPlugin(ctx)
    try {
      await waitUntil(() => heard.length >= 2)
      expect(heard).toEqual([
        ["ses_restart", "shutdown", 1_790_000_000_000],
        ["ses_stop", "user", 1_790_000_000_001],
      ])
      await cleanup()
      expect(heard[heard.length - 1]).toEqual([undefined, "shutdown", "now"])
    } finally {
      stop()
      await cleanup()
      sessionActivity.clear()
    }
  })

  test("registers the usage RPC, hands it ended executions, and keeps the provider when a host refuses it", async () => {
    const executions = [
      { type: "session.execution.succeeded", data: { sessionID: "ses_done" } },
      { type: "session.execution.failed", data: { sessionID: "ses_failed", error: { type: "unknown", message: "x" } } },
    ]
    const served = fakeContext(executions)
    const registeredRpc: string[] = []
    served.ctx.rpc = {
      register: async (definition: { id: string }) => {
        registeredRpc.push(definition.id)
        return { dispose: async () => void served.disposed.push("rpc"), events: { emit: async () => {} } }
      },
    }
    const cleanup = await setupPlugin(served.ctx)
    try {
      expect(registeredRpc).toEqual(["cursor.usage"])
      // The turn ends reach the usage service; with no client watching it fetches nothing.
      await new Promise((resolve) => setTimeout(resolve, 20))
    } finally {
      await cleanup()
      sessionActivity.clear()
    }
    expect(served.disposed).toContain("rpc")

    const refused = fakeContext()
    refused.ctx.rpc = { register: async () => { throw new Error("rpc domain closed") } }
    const second = await setupPlugin(refused.ctx)
    try {
      expect(refused.registered).toContain("provider.transform")
    } finally {
      await second()
      sessionActivity.clear()
    }
  })

  test("the session hook records the compaction agent", async () => {
    clearCompactionSessions()
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s-compact", "/proj")
    sessionLocations.set("s-normal", "/proj")
    await setupPlugin(ctx)

    const hook = hooks.get("session.context")!
    await hook({ sessionID: "s-compact", agent: "compaction", model: { providerID: "cursor" } })
    await hook({ sessionID: "s-normal", agent: "build", model: { providerID: "cursor" } })

    expect(isCompactionSession("s-compact")).toBe(true)
    expect(isCompactionSession("s-normal")).toBe(false)
  })

  describe("committed foreign compaction outcomes", () => {
    let root: string
    let id: string
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "cursor-review124-"))
      id = `review124-${Math.random()}`
      setHostCacheDirOverride(root)
    })
    afterEach(async () => {
      sessionManager.dispose()
      await settleRunSavesForTests()
      for (const cleanup of setupCleanups.splice(0).reverse()) await cleanup()
      resetHostHistoryRewritesForTests()
      resetConversationPersistenceForTests()
      resetConversationBindingsForTests()
      resetCheckpointsForTests()
      setHostCacheDirOverride(undefined)
      rmSync(root, { recursive: true, force: true })
    })
    const checkpoint = Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, 2)
    const start = async () => {
      const bus = fakeEventBus()
      const host = fakeContext()
      host.ctx.event.subscribe = bus.subscribe
      host.sessionLocations.set(id, "/project")
      await setupPlugin(host.ctx)
      const conversationId = `${id}-conversation`
      restoreConversationBinding(id, conversationId)
      setCheckpoint(conversationId, checkpoint)
      const requestContext = { rules_info_complete: true }
      await persistConversationState(root, { sessionKey: id, conversationId, requestContext })
      const prepare = () => host.hooks.get("session.compaction")!({
        sessionID: id, agent: "build", model: { providerID: "openai", id: "summary" },
        system: [], messages: [], options: {},
      })
      const next = async () => {
        const event = { sessionID: id, agent: "build", model: { providerID: "cursor" },
          messages: [], options: {} as Record<string, unknown> }
        await host.hooks.get("session.context")!(event)
        return event.options
      }
      return { ...host, bus, conversationId, requestContext, prepare, next }
    }

    test("failed summary must not request a history rewrite", async () => {
      const host = await start()
      await host.prepare()
      await host.bus.publish({ type: "session.compaction.failed", data: {
        sessionID: id, reason: "manual", error: { type: "compaction.failed", message: "summary failed" },
      } })
      expect((await host.next()).opencodeHistoryRewrite).toBeUndefined()
    })

    test("background preparation must keep the current durable checkpoint", async () => {
      const host = await start()
      // OpenCode precompute prepares the same hook without applying any summary.
      await host.prepare()
      const saved = await getPersistedConversation(root, id)
      expect(saved?.conversationId).toBe(host.conversationId)
      expect(saved?.checkpoint).toEqual(checkpoint)
      expect((await host.next()).opencodeHistoryRewrite).toBeUndefined()
    })

    test("applying a previously prepared summary must still rebase the next Cursor turn", async () => {
      const host = await start()
      await host.prepare()
      await host.next() // an ordinary turn while the background summary is only held
      // usePrecomputed applies the summary later without another request hook.
      await host.bus.publish({ id: `evt_${id}`, type: "session.compaction.ended", data: {
        sessionID: id, reason: "auto", model: { providerID: "openai", id: "summary" }, text: "compacted",
      } })
      await host.next()
      expect(await awaitHostHistoryRewrite(root, id)).toBe(true)
    })

    test("a receipt storage failure is visible at the next request and recovers", async () => {
      const host = await start()
      setConversationPersistenceHookForTests(phase => {
        if (phase === "before-write") throw new Error("storage unavailable")
      })
      await host.bus.publish({ id: `evt_${id}`, type: "session.compaction.ended", data: {
        sessionID: id, reason: "manual", model: { providerID: "openai", id: "summary" }, text: "summary",
      } })
      await expect(host.next()).rejects.toThrow("storage unavailable")
      setConversationPersistenceHookForTests()
      await host.next()
      expect(await awaitHostHistoryRewrite(root, id)).toBe(true)
      expect((await getPersistedConversation(root, id))?.postCompactionRebase).toBe(true)
    })

    test("shutdown waits for the receipt of a compaction that has just ended", async () => {
      const host = await start()
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      setConversationPersistenceHookForTests(phase => phase === "before-write" ? gate : undefined)
      void host.bus.publish({ id: `evt_${id}`, type: "session.compaction.ended", data: {
        sessionID: id, reason: "manual", model: { providerID: "openai", id: "summary" }, text: "compacted",
      } })
      let stopped = false
      const cleanup = Promise.resolve(setupCleanups.pop()!()).then(() => { stopped = true })
      await Bun.sleep(50)
      expect(stopped).toBe(false)
      release()
      await cleanup
      setConversationPersistenceHookForTests()
      resetConversationPersistenceForTests()
      expect((await getPersistedConversation(root, id))?.postCompactionRebase).toBe(true)
    })

    test("shutdown must not resurrect a checkpoint invalidated by host compaction", async () => {
      const host = await start()
      const frames = { next: async () => ({ done: true as const, value: undefined }) }
      const held = sessionFixture({
        sessionId: `${id}-run`, conversationId: host.conversationId, runId: `${id}-run-id`,
        openCodeSessionId: id, cacheDir: root, requestContext: host.requestContext,
        stream: { write() { return true }, end() {}, destroy() {}, isClosed: () => false,
          onTerminal: () => () => {}, frames: () => ({ [Symbol.asyncIterator]: () => frames }) },
        frames, pending: new Map(), displayToolCalls: new Map(), nextBridgedExecId: 900_000,
        blobs: new Map(), toolDescriptors: [], toolCatalog: [{ name: "read" }], allowTools: true,
        usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
        pumpActive: false, heartbeat: null,
      })
      sessionManager.registerSession(held)
      sessionManager.registerPending(91, held, "read", "read")
      await host.prepare()
      await host.bus.publish({ id: `evt_${id}`, type: "session.compaction.ended", data: {
        sessionID: id, reason: "manual", model: { providerID: "openai", id: "summary" }, text: "compacted",
      } })
      await notifyHostInterrupt(id, "shutdown")
      sessionManager.dispose()
      await settleRunSavesForTests()
      resetHostHistoryRewritesForTests()
      resetConversationPersistenceForTests()
      resetConversationBindingsForTests()
      resetCheckpointsForTests()
      resetHostHistoryRewritesForTests()
      const restored = await hydrateConversationState(root, id)
      expect(restored?.conversationId === host.conversationId && restored.postCompactionRebase === false).toBe(false)
    })
  })

  test("a committed foreign compaction stays pending until the provider replaces the binding", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "cursor-host-compaction-"))
    setHostCacheDirOverride(cacheDir)
    const bus = fakeEventBus()
    try {
      const { ctx, hooks, sessionLocations } = fakeContext()
      ctx.event.subscribe = bus.subscribe
      sessionLocations.set("s-host-compaction", "/proj")
      await setupPlugin(ctx)
      const request = async (agent: string, providerID = "cursor") => {
        const event = { sessionID: "s-host-compaction", agent, model: { providerID }, options: {} }
        await hooks.get("session.context")!(event)
      }
      const pending = () => awaitHostHistoryRewrite(cacheDir, "s-host-compaction")
      expect(await pending()).toBe(false)
      await hooks.get("session.compaction")!({
        sessionID: "s-host-compaction", agent: "build", model: { providerID: "openai" }, options: {},
      })
      expect(await pending()).toBe(false)
      const ended = { id: "evt_foreign_compaction", type: "session.compaction.ended", data: {
        sessionID: "s-host-compaction", model: { providerID: "openai" }, text: "summary",
      } }
      await bus.publish(ended)
      await request("compaction", "openai")
      await request("build", "anthropic")
      await request("build")
      await request("build") // Request preparation never consumes the receipt.
      expect(await pending()).toBe(true)
      acknowledgeHostHistoryRewrite(cacheDir, "s-host-compaction")
      expect(await pending()).toBe(false)
      await bus.publish(ended) // Every Location observes the same durable event.
      expect(await pending()).toBe(false)
      await bus.publish({ ...ended, id: "evt_cursor_compaction", data: {
        ...ended.data, model: { providerID: "cursor" },
      } })
      expect(await pending()).toBe(false)
      await bus.publish({ type: "session.compaction.ended", data: {} })
      expect(await pending()).toBe(false)
    } finally {
      for (const cleanup of setupCleanups.splice(0).reverse()) await cleanup()
      resetHostHistoryRewritesForTests()
      resetConversationPersistenceForTests()
      resetConversationBindingsForTests()
      setHostCacheDirOverride(undefined)
      rmSync(cacheDir, { recursive: true, force: true })
    }
  })

  test("the session context carries the active host agent into provider options", async () => {
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s-plan-agent", "/proj")
    await setupPlugin(ctx)

    const event: any = {
      sessionID: "s-plan-agent",
      agent: "plan",
      model: { providerID: "cursor" },
      options: {},
    }
    await hooks.get("session.context")!(event)
    expect(event.options.opencodeHostAgent).toBe("plan")

    // The provider's `followHostPlanAgent` follows the agent on both
    // generations; the hook only reports it and never changes the mode.
    setActiveCursorMode("s-plan-agent", "debug")
    await hooks.get("session.context")!(event)
    expect(getActiveCursorMode("s-plan-agent")).toBe("debug")
    event.agent = "build"
    setActiveCursorMode("s-plan-agent", "plan")
    await hooks.get("session.context")!(event)
    expect(event.options.opencodeHostAgent).toBe("build")
    expect(getActiveCursorMode("s-plan-agent")).toBe("plan")
  })

  test("the session context sets the edit-deny option from session permissions", async () => {
    const { ctx, hooks, sessionLocations, sessionPermissions } = fakeContext()
    sessionLocations.set("s-deny", "/proj")
    sessionLocations.set("s-allow", "/proj")
    sessionLocations.set("s-plain", "/proj")
    sessionPermissions.set("s-deny", [
      { action: "edit", resource: "*", effect: "deny" },
      { action: "edit", resource: "/plans/*", effect: "allow" },
    ])
    sessionPermissions.set("s-allow", [
      { action: "edit", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "allow" },
    ])
    await setupPlugin(ctx)

    const denied: any = { sessionID: "s-deny", agent: "plan", model: { providerID: "cursor" }, options: {} }
    await hooks.get("session.context")!(denied)
    expect(denied.options.opencodeSessionEditsDenied).toBe(true)

    sessionPermissions.set("s-deny", [{ action: "edit", resource: "*", effect: "allow" }])
    await hooks.get("session.context")!(denied)
    expect(denied.options.opencodeSessionEditsDenied).toBe(false)

    const allowed: any = { sessionID: "s-allow", agent: "build", model: { providerID: "cursor" }, options: {} }
    await hooks.get("session.context")!(allowed)
    expect(allowed.options.opencodeSessionEditsDenied).toBe(false)

    const plain: any = { sessionID: "s-plain", agent: "build", model: { providerID: "cursor" }, options: {} }
    await hooks.get("session.context")!(plain)
    expect(plain.options.opencodeSessionEditsDenied).toBe(false)
    expect(plain.options.opencodeHostAgent).toBe("build")
  })

  test("session context retries permissions and marks unavailable evidence without aborting requests", async () => {
    const { ctx, hooks } = fakeContext()
    let reads = 0
    ctx.session.get = async () => {
      if (++reads === 1) throw new Error("not ready")
      return { id: "s-retry", location: { directory: "/proj" }, permissions: [{ action: "edit", resource: "*", effect: "deny" }] }
    }
    await setupPlugin(ctx)
    const event = { sessionID: "s-retry", agent: "plan", model: { providerID: "cursor" }, options: {} as Record<string, unknown> }
    await hooks.get("session.context")!(event)
    expect(reads).toBe(2)
    expect(event.options.opencodeSessionEditsDenied).toBe(true)
    ctx.session.get = async () => { throw new Error("session unavailable") }
    await hooks.get("session.context")!(event)
    expect(event.options.opencodeSessionPermissionsUnavailable).toBe(true)
    expect(event.options.opencodeSessionEditsDenied).toBeUndefined()
    ctx.session.get = async () => ({ id: "s-retry", location: { directory: "/proj" }, permissions: [] })
    await hooks.get("session.context")!(event)
    expect(event.options.opencodeSessionPermissionsUnavailable).toBeUndefined()
    expect(event.options.opencodeSessionEditsDenied).toBe(false)
  })

  test("a compaction context survives an unreadable session and carries no edit-deny option", async () => {
    const { ctx, hooks } = fakeContext()
    ctx.session.get = async () => { throw new Error("session unavailable") }
    await setupPlugin(ctx)
    const event = {
      sessionID: "s-compact",
      agent: "compaction",
      model: { providerID: "cursor" },
      options: { opencodeSessionEditsDenied: true } as Record<string, unknown>,
    }
    await hooks.get("session.context")!(event)
    expect(event.options.opencodeCompaction).toBe(true)
    expect(event.options.opencodeSessionEditsDenied).toBeUndefined()
  })

  test("the session hook records the session's real directory, not the daemon cwd", async () => {
    clearSessionDirectories()
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s1", "/home/user/projects/my-app")
    await setupPlugin(ctx)

    const hook = hooks.get("session.context")!
    await hook({ sessionID: "s1", agent: "build", model: { providerID: "cursor" } })

    expect(getSessionDirectory("s1")).toBe("/home/user/projects/my-app")
  })

  const modelRequest = (sessionID: string, providerID = "cursor", headers: Record<string, string> = {}) => ({
    sessionID,
    agent: "build",
    model: { providerID, id: "auto" },
    kind: "primary" as const,
    headers,
  })

  test("model.request carries the session directory as x-opencode-directory", async () => {
    clearSessionDirectories()
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s-dir", "/home/user/a b")
    await setupPlugin(ctx)

    const event = modelRequest("s-dir", "cursor", { "x-session-id": "s-dir" })
    await hooks.get("session.model.request")!(event)

    expect(event.headers["x-session-id"]).toBe("s-dir")
    expect(event.headers["x-opencode-directory"]).toBe("%2Fhome%2Fuser%2Fa%20b")
    expect(opencodeDirectoryHeader(event.headers)).toBe("/home/user/a b")
    expect(getSessionDirectory("s-dir")).toBe("/home/user/a b")
  })

  test("model.request header overrides a stale session mark in the language model", async () => {
    clearSessionDirectories()
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s-moved", "/home/user/new-project")
    await setupPlugin(ctx)

    const event = modelRequest("s-moved")
    await hooks.get("session.model.request")!(event)
    // Another module copy still holds the pre-move directory.
    markSessionDirectory("s-moved", "/home/user/old-project")

    expect(
      resolveSessionWorkspaceRoot({ sessionKey: "s-moved", headers: event.headers, workspaceRoot: "/workspace" }),
    ).toBe(resolve("/home/user/new-project"))
  })

  test("model.request keeps the last known session directory when the lookup fails", async () => {
    clearSessionDirectories()
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    markSessionDirectory("s-known", "/home/user/known")

    const event = modelRequest("s-known")
    await hooks.get("session.model.request")!(event)

    expect(opencodeDirectoryHeader(event.headers)).toBe("/home/user/known")
    expect(getSessionDirectory("s-known")).toBe("/home/user/known")
  })

  test("model.request falls back to the plugin location when the session is unknown", async () => {
    clearSessionDirectories()
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)

    const event = modelRequest("s-missing")
    await hooks.get("session.model.request")!(event)

    expect(opencodeDirectoryHeader(event.headers)).toBe("/workspace")
    // The fallback is not a session fact; do not record it as one.
    expect(getSessionDirectory("s-missing")).toBeUndefined()
  })

  test("model.request records the host's skill files for RequestContext agent_skills", async () => {
    clearSessionDirectories()
    resetHostSkillFilesForTests()
    const root = mkdtempSync(join(tmpdir(), "cursor-oc2-skills-"))
    const file = join(root, "review", "SKILL.md")
    mkdirSync(join(root, "review"))
    writeFileSync(file, "---\nname: review\ndescription: Review code\n---\nReview.\n")
    try {
      const { ctx, hooks, sessionLocations } = fakeContext()
      sessionLocations.set("s-skills", root)
      ctx.skill = {
        list: async () => ({
          location: { directory: root },
          data: [
            { id: "review", name: "review", description: "Review code", path: file, content: "Review." },
            { id: "opencode", name: "OpenCode", description: "Builtin", path: "/builtin/opencode.md", content: "x" },
          ],
        }),
      }
      await setupPlugin(ctx)

      // A compaction can be the first request after a restart; its Run carries the catalog too.
      await hooks.get("session.model.request")!({ ...modelRequest("s-skills"), kind: "compaction" })

      expect([...(hostSkillFiles(root) ?? [])]).toEqual([["review", file]])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("model.request survives a failing skill list", async () => {
    clearSessionDirectories()
    resetHostSkillFilesForTests()
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s-skills-fail", "/proj-skills")
    ctx.skill = { list: async () => { throw new Error("boom") } }
    await setupPlugin(ctx)

    const event = modelRequest("s-skills-fail")
    await hooks.get("session.model.request")!(event)

    expect(opencodeDirectoryHeader(event.headers)).toBe("/proj-skills")
    expect(hostSkillFiles("/proj-skills")).toBeUndefined()
  })

  test("model.request does not attribute another location's skills to the session", async () => {
    clearSessionDirectories()
    resetHostSkillFilesForTests()
    const root = mkdtempSync(join(tmpdir(), "cursor-oc2-skill-scope-"))
    const file = join(root, "SKILL.md")
    writeFileSync(file, "Skill")
    try {
      const { ctx, hooks, sessionLocations } = fakeContext()
      sessionLocations.set("s-moved", join(root, "moved"))
      ctx.skill = { list: async () => ({ location: { directory: root }, data: [{ id: "same-id", path: file }] }) }
      const cleanup = await setupPlugin(ctx)
      try {
        await hooks.get("session.model.request")!(modelRequest("s-moved"))
        expect(hostSkillFiles(join(root, "moved"))).toBeUndefined()
        expect(hostSkillFiles(root)?.get("same-id")).toBe(file)
      } finally { await cleanup() }
    } finally {
      resetHostSkillFilesForTests()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("model.request leaves other providers' headers alone", async () => {
    clearSessionDirectories()
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s-other", "/proj")
    await setupPlugin(ctx)

    const event = modelRequest("s-other", "openai")
    await hooks.get("session.model.request")!(event)

    expect(event.headers).toEqual({})
    expect(getSessionDirectory("s-other")).toBeUndefined()
  })

  test("a failed permission lookup leaves ordinary context usable and the directory unset", async () => {
    clearSessionDirectories()
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)

    const hook = hooks.get("session.context")!
    const event = { sessionID: "s-unknown", agent: "build", model: { providerID: "cursor" }, options: {} as Record<string, unknown> }
    await hook(event)
    expect(event.options.opencodeSessionPermissionsUnavailable).toBe(true)

    expect(getSessionDirectory("s-unknown")).toBeUndefined()
  })

  test("maps Cursor modes onto the native OpenCode 2 plan and build agents", async () => {
    const { ctx } = fakeContext()
    const switched: string[] = []
    const continued: string[] = []
    ctx.session.switchAgent = async ({ sessionID, agent }: { sessionID: string; agent: string }) => {
      switched.push(`${sessionID}:${agent}`)
    }
    ctx.session.synthetic = async ({ sessionID, text }: { sessionID: string; text: string }) => {
      continued.push(`${sessionID}:${text.slice(0, 24)}`)
      return {}
    }
    const cleanup = await setupPlugin(ctx)

    expect(queueHostAgentModeSwitch({
      sessionID: "s-mode",
      targetModeID: "spec",
      cursorSessionID: "run-plan",
    })).toBe(true)
    expect(isHostPlanEntryPending("s-mode")).toBe(true)
    expect(await flushHostAgentModeSwitch("s-mode", {
      cursorSessionID: "run-plan",
      terminal: true,
    })).toBe(true)
    expect(isHostPlanEntryPending("s-mode")).toBe(false)

    expect(queueHostAgentModeSwitch({
      sessionID: "s-mode",
      targetModeID: "agent",
      cursorSessionID: "run-build",
    })).toBe(true)
    expect(await flushHostAgentModeSwitch("s-mode", {
      cursorSessionID: "run-build",
      terminal: true,
    })).toBe(true)
    expect(switched).toEqual(["s-mode:plan", "s-mode:build"])
    expect(continued).toHaveLength(2)

    await cleanup()
    expect(queueHostAgentModeSwitch({ sessionID: "s-mode", targetModeID: "plan" })).toBe(false)
  })

  test("only selects the agent when a compaction hands the switch over, since OpenCode continues that turn", async () => {
    const { ctx } = fakeContext()
    const calls: string[] = []
    ctx.session.switchAgent = async ({ agent }: { sessionID: string; agent: string }) => { calls.push(`switch:${agent}`) }
    ctx.session.synthetic = async () => { calls.push("continue"); return {} }
    await setupPlugin(ctx)
    expect(queueHostAgentModeSwitch({ sessionID: "s-compacted", hostAgent: "plan", targetModeID: "agent", cursorSessionID: "run" }))
      .toBe(true)
    await handOverHostAgentModeSwitch("s-compacted", "run")
    expect(calls).toEqual(["switch:build"])
    expect(await flushHostAgentModeSwitch("s-compacted", { cursorSessionID: "next-run", terminal: true })).toBe(false)
    expect(calls).toEqual(["switch:build"])
  })

  test("does not cancel and resume a Run for an already selected native agent", async () => {
    const { ctx } = fakeContext()
    const calls: string[] = []
    ctx.session.switchAgent = async () => { calls.push("switch") }
    ctx.session.synthetic = async () => { calls.push("continue"); return {} }
    await setupPlugin(ctx)
    const accepted: boolean[] = []
    for (const [hostAgent, targetModeID] of [["plan", "plan"], ["plan", "spec"], ["build", "agent"], ["build", "debug"]]) {
      accepted.push(queueHostAgentModeSwitch({ sessionID: "s-same-agent", hostAgent, targetModeID, cursorSessionID: "run" }))
      await flushHostAgentModeSwitch("s-same-agent", { cursorSessionID: "run", terminal: true })
    }
    expect(accepted).toEqual([false, false, false, false])
    expect(calls).toEqual([])
  })

  // A host event stream the test feeds while the plugin runs.
  function liveEvents() {
    const queue: unknown[] = []
    let wake: (() => void) | undefined
    return {
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => (async function* () {
        const aborted = new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))
        while (!signal?.aborted) {
          while (queue.length) yield queue.shift()
          await Promise.race([new Promise<void>((resolve) => { wake = resolve }), aborted])
        }
      })(),
      push(event: unknown) {
        queue.push(event)
        wake?.()
      },
    }
  }

  test.each(["plan", "agent"])("waits for the matching switch note despite unrelated synthetic items (mode=%s)", async mode => {
    const { ctx } = fakeContext()
    const events = liveEvents()
    ctx.event.subscribe = events.subscribe
    const order: string[] = []
    ctx.session.switchAgent = async ({ sessionID, agent }: { sessionID: string; agent: string }) => {
      order.push(`switch:${agent}`)
      order.push("unrelated-note")
      const nativeNote = (target: string) => target === "plan"
        ? "<system-reminder>\nYou are in Plan mode. Discuss the plan with the user directly in the conversation.\n</system-reminder>"
        : "<system-reminder>\nYou are NO LONGER in Plan mode. The previous Plan restrictions no longer apply.\n</system-reminder>"
      const pushNote = (text: string) => events.push({
        type: "session.inbox.enqueued",
        data: { sessionID, inboxID: "msg_note", item: { type: "synthetic", delivery: "steer", payload: { text } } },
      })
      pushNote("A background task completed.")
      pushNote(nativeNote(agent === "plan" ? "build" : "plan"))
      // OpenCode's plan agent enqueues its note from an event subscriber, after the switch returns.
      setTimeout(() => {
        order.push("host-note")
        pushNote(nativeNote(agent))
      }, 30)
    }
    ctx.session.synthetic = async () => {
      order.push("continue")
      return {}
    }
    await setupPlugin(ctx)

    expect(queueHostAgentModeSwitch({ sessionID: "s-note", targetModeID: mode, cursorSessionID: "run" })).toBe(true)
    expect(await flushHostAgentModeSwitch("s-note", { cursorSessionID: "run", terminal: true })).toBe(true)
    expect(order).toEqual([`switch:${mode === "plan" ? "plan" : "build"}`, "unrelated-note", "host-note", "continue"])
  })

  test("continues a native switch when the host enqueues no note", async () => {
    const { ctx } = fakeContext()
    ctx.event.subscribe = liveEvents().subscribe
    const continued: number[] = []
    ctx.session.switchAgent = async () => {}
    ctx.session.synthetic = async () => {
      continued.push(Date.now())
      return {}
    }
    await setupPlugin(ctx)

    const started = Date.now()
    expect(queueHostAgentModeSwitch({ sessionID: "s-quiet", targetModeID: "agent", cursorSessionID: "run" })).toBe(true)
    expect(await flushHostAgentModeSwitch("s-quiet", { cursorSessionID: "run", terminal: true })).toBe(true)
    expect(continued).toHaveLength(1)
    expect(continued[0]! - started).toBeLessThan(3_000)
  })

  test("cancels its reminder wait and does not continue after a failed native switch", async () => {
    const { ctx } = fakeContext()
    ctx.event.subscribe = liveEvents().subscribe
    ctx.session.switchAgent = async () => { throw new Error("switch refused") }
    let continued = false
    ctx.session.synthetic = async () => { continued = true; return {} }
    await setupPlugin(ctx)
    expect(queueHostAgentModeSwitch({ sessionID: "s-failed-switch", targetModeID: "plan", cursorSessionID: "run" })).toBe(true)
    expect(await flushHostAgentModeSwitch("s-failed-switch", { cursorSessionID: "run", terminal: true })).toBe(false)
    expect(continued).toBe(false)
  })

  test("disposing an older setup keeps the switch and Plan directory of a newer one", async () => {
    // OpenCode 2.0 sets the plugin up per location instance and again on a
    // plugin reload, then disposes the older setup while the newer one runs.
    const switched: string[] = []
    const setupWith = async (label: string) => {
      const { ctx } = fakeContext()
      ctx.session.switchAgent = async ({ sessionID, agent }: { sessionID: string; agent: string }) => {
        switched.push(`${label}:${sessionID}:${agent}`)
      }
      ctx.session.synthetic = async () => ({})
      return setupPlugin(ctx)
    }
    const older = await setupWith("older")
    const newer = await setupWith("newer")

    await older()
    expect(hostPlansDir()).toBe(opencode2PlanDir())
    expect(queueHostAgentModeSwitch({
      sessionID: "s-reload",
      targetModeID: "agent",
      cursorSessionID: "run",
    })).toBe(true)
    expect(await flushHostAgentModeSwitch("s-reload", { cursorSessionID: "run", terminal: true })).toBe(true)
    expect(switched).toEqual(["newer:s-reload:build"])

    await newer()
    expect(hostPlansDir()).not.toBe(opencode2PlanDir())
    expect(queueHostAgentModeSwitch({ sessionID: "s-reload", targetModeID: "agent" })).toBe(false)
  })

  const windows = process.platform === "win32"

  test("shell create.before preserves the approved command and selected shell grammar", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const executionID = "cursor_shell_env"
    const cwd = windows ? "C:\\work\\project" : "/tmp"
    const shell = windows ? "pwsh.exe" : "/bin/bash"
    // Exercise the fallback spawn adapter on POSIX and the host's own background flag on Windows.
    registerCursorShellCall(executionID, {
      native_opencode2: windows,
      background_shell_spawn: true,
      command: "echo hello",
      working_directory: cwd,
    })
    const input = { command: "echo hello", ...(windows ? { background: true } : {}) }
    await hooks.get("tool.execute.before")!({
      tool: "shell",
      sessionID: "session",
      agent: "agent",
      messageID: "message",
      id: executionID,
      input,
    })
    const event = { command: input.command, cwd, timeout: 0, shell, env: { PRESERVED: "yes" } }
    await hooks.get("shell.create.before")!(event)
    expect(event.command).toBe("echo hello")
    expect(event.env).toEqual({ PRESERVED: "yes" })
    if (windows) {
      expect(input).toEqual({ command: "echo hello", background: true })
      expect(event).toMatchObject({ shell, cwd, timeout: 0 })
      expect(cursorShellEnvForCall(executionID)).toBeUndefined()
    } else {
      expect(event.shell.endsWith("/bash")).toBe(true)
      expect(event.shell).not.toBe(shell)
      // The payload shell and its options ride as wrapper arguments, never in the environment.
      const adapter = readFileSync(event.shell, "utf8")
      expect(adapter).toContain("'/bin/bash' \"$@\"")
      expect(adapter).not.toContain("CURSOR_SHELL_EXECUTABLE")
    }
  })

  test("a shell whose command a later hook rewrote does not hold back identical shells", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const event = (id: string, command: string) => ({
      tool: "shell", sessionID: "session", agent: "agent", messageID: "message", id, input: { command } as unknown,
    })
    registerCursorShellCall("cursor_shell_rewritten", {
      background_shell_spawn: true, command: "echo original", working_directory: "/tmp",
    })
    const rewrittenCall = event("cursor_shell_rewritten", "echo original")
    await hooks.get("tool.execute.before")!(rewrittenCall)
    // A plugin hooked after this one replaces the input, as OpenCode's own
    // input repair does; OpenCode creates the shell from the replacement.
    rewrittenCall.input = { command: "echo rewritten" }
    const rewritten = { command: "echo rewritten", cwd: "/tmp", timeout: 0, shell: "/bin/bash", env: {} as Record<string, string | undefined> }
    await hooks.get("shell.create.before")!(rewritten)
    expect(rewritten.shell).toBe("/bin/bash")

    await settles(Promise.resolve(hooks.get("tool.execute.before")!(event("cursor_shell_identical", "echo original"))))
  })

  test("shell execute.after sanitizes structured output and content blocks", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const executionID = "cursor_shell_blocks"
    registerCursorShellCall(executionID, {
      background_shell_spawn: true,
      command: "sleep 60",
      working_directory: "/tmp",
    })
    const raw = "started\n__CURSOR_BACKGROUND_SHELL__43210:/tmp/cursor-bg.log\n"
    const result: any = {
      output: { output: raw, status: "completed", truncated: false },
      content: [{ type: "text", text: raw }, { type: "file", uri: "file:///tmp/log", mime: "text/plain" }],
      metadata: {},
    }
    await hooks.get("tool.execute.after")!({
      tool: "shell",
      sessionID: "session",
      agent: "agent",
      messageID: "message",
      id: executionID,
      input: { command: "sleep 60" },
      status: "completed",
      result,
    })
    expect(result.output.output).not.toContain("__CURSOR_BACKGROUND_SHELL__")
    expect(result.content[0].text).not.toContain("__CURSOR_BACKGROUND_SHELL__")
    expect(result.content[1]).toEqual({ type: "file", uri: "file:///tmp/log", mime: "text/plain" })
  })

  test("shell execute.after keeps timeout-shaped successful stdout in every projection", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const id = "cursor_shell_timeout_text"
    const raw = "feature/cp16\r\n\r\n<shell_metadata>\nshell tool terminated command after exceeding timeout 60000 ms.\n</shell_metadata>"
    const result = {
      output: { output: raw }, content: [{ type: "text", text: raw }],
      metadata: { exit: 0, output: raw },
    }
    await hooks.get("tool.execute.after")!({ tool: "shell", id, status: "completed", result })
    expect(result.output.output).toBe(raw)
    expect(result.content[0]?.text).toBe(raw)
    expect(result.metadata.output).toBe(raw)
    expect(consumeCursorShellResult(id, result.content[0]!.text)).toEqual({ output: raw, outcome: { kind: "exit", code: 0 } })
  })

  test.each([CURSOR_TIMEOUT_BACKGROUND, CURSOR_TIMEOUT_CANCEL])("native Windows 2.x keeps timeout and shell environment for behavior %i", async behavior => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!
    Object.defineProperty(process, "platform", { ...platform, value: "win32" })
    try {
      for (const cwd of ["C:/work/project", "\\\\server\\share\\project"]) {
        const id = `cursor_native_${behavior}_${cwd.length}`
        registerCursorShellCall(id, { native_opencode2: true, command: "echo original", shell_stream: true,
          working_directory: cwd, timeout_behavior: behavior, timeout_ms: 1234, hard_timeout_ms: 5678 })
        const input = { command: "echo approved", timeout: 1234, workdir: cwd }
        await hooks.get("tool.execute.before")!({ tool: "shell", id, sessionID: "s", agent: "build", messageID: "m", input })
        const event = { command: input.command, cwd, shell: "pwsh.exe", env: { PRESERVED: "yes" } }
        await hooks.get("shell.create.before")!(event)
        expect(event).toEqual({ command: "echo approved", cwd, shell: "pwsh.exe", env: { PRESERVED: "yes" } })
        expect(input).toEqual({ command: "echo approved", timeout: 1234, workdir: cwd })
        expect(cursorShellEnvForCall(id)).toBeUndefined()
      }
    } finally { Object.defineProperty(process, "platform", platform) }
  })

  test("shell execute.after reports OpenCode 2 cancel timeout-background as timeout", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const id = "cursor_shell_cancel_timeout_bg"
    registerCursorShellCall(id, {
      shell_stream: true,
      command: "sleep 60",
      working_directory: "/tmp",
      timeout_ms: 3_000,
      timeout_behavior: CURSOR_TIMEOUT_CANCEL,
    })
    const raw = [
      "partial",
      "Command moved to the background (shell ID: shl_9).",
      "PID: 777003",
      "Output is streaming to: /tmp/out.txt",
      "",
      "The command did not finish within its timeout of 3 seconds and was moved to the background. Do not start another copy while it is running.",
    ].join("\n")
    const result = {
      output: {
        output: raw,
        status: "running",
        shellID: "shl_9",
        pid: 777003,
        fullOutputPath: "/tmp/out.txt",
        truncated: false,
      },
      content: [{ type: "text", text: raw }],
      metadata: { exit: 0, status: "running", shellID: "shl_9", pid: 777003 },
    }
    await hooks.get("tool.execute.after")!({ tool: "shell", id, status: "completed", input: { command: "sleep 60" }, result })
    expect(result.output.output).toContain("Timed out after 3000ms.")
    expect(consumeCursorShellResult(id, result.output.output as string).outcome).toEqual({
      kind: "timeout",
      timeoutMs: 3_000,
    })
  })

  test("shell execute.after reports a user-moved background shell as backgrounded", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const id = "cursor_shell_user_bg"
    registerCursorShellCall(id, {
      shell_stream: true,
      command: "sleep 60",
      working_directory: "/tmp",
      timeout_ms: 30_000,
      timeout_behavior: CURSOR_TIMEOUT_CANCEL,
    })
    const raw = [
      "Command moved to the background (shell ID: shl_11).",
      "PID: 666004",
      "Output is streaming to: /tmp/user.txt",
    ].join("\n")
    const result = {
      output: {
        output: raw,
        status: "running",
        shellID: "shl_11",
        pid: 666004,
        fullOutputPath: "/tmp/user.txt",
        truncated: false,
      },
      content: [{ type: "text", text: raw }],
      metadata: { exit: 0, status: "running", shellID: "shl_11", pid: 666004 },
    }
    await hooks.get("tool.execute.after")!({ tool: "shell", id, status: "completed", input: { command: "sleep 60" }, result })
    expect(result.output.output).toBe(raw)
    expect(consumeCursorShellResult(id, result.output.output as string).outcome).toMatchObject({
      kind: "backgrounded",
      shellId: 11,
      pid: 666004,
      outputFile: "/tmp/user.txt",
    })
  })

  test("shell execute.after keeps a wrapped command's real exit beside the host's own notice", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const id = "cursor_shell_wrapped_exit"
    registerCursorShellCall(id, { shell_stream: true, command: "make", working_directory: "/tmp", timeout_ms: 30_000, timeout_behavior: CURSOR_TIMEOUT_BACKGROUND })
    const raw = "make: *** No rule\n\n__CURSOR_SHELL_EXIT__2\n"
    const result = {
      output: { output: raw, exit: 2, truncated: false, status: "completed" },
      content: [{ type: "text", text: raw }, { type: "text", text: "Exit code: 2" }],
      metadata: { exit: 2, truncated: false, status: "completed" },
    }
    await hooks.get("tool.execute.after")!({ tool: "shell", id, status: "completed", input: { command: "make" }, result })
    expect(result.output).toMatchObject({ output: "make: *** No rule\n", exit: 2 })
    expect(result.content.map(part => part.text)).toEqual(["make: *** No rule\n", "Exit code: 2"])
    expect(result.metadata.exit).toBe(2)
    expect(consumeCursorShellResult(id, "make: *** No rule\n")).toEqual({ output: "make: *** No rule\n", outcome: { kind: "exit", code: 2 } })
  })

  test("shell execute.after preserves an error status that the native SDK turns into text", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const executionID = "cursor_shell_denied"
    registerCursorShellCall(executionID, { background_shell_spawn: true, command: "echo denied", working_directory: "/tmp" })
    await hooks.get("tool.execute.after")!({
      tool: "shell", id: executionID, status: "error", error: new Error("Permission denied: shell"),
    })
    expect(consumeCursorShellResult(executionID, '{"error":{"type":"permission.rejected","message":"Permission denied: shell"},"content":[]}').error).toBe("Permission denied: shell")
  })

  // Windows cannot create a POSIX supervisor. Reproduce only the unclaimed files
  // that releaseUnstartedTerminal owns, without installing or running a launcher.
  function reservationFiles(root: string, shellId: number) {
    const job = crypto.randomUUID()
    const jobs = join(root, "terminals", ".jobs")
    const directory = join(jobs, job)
    const file = join(root, "terminals", `${shellId}.txt`)
    mkdirSync(directory, { recursive: true })
    writeFileSync(file, "", { flag: "wx" })
    writeFileSync(join(directory, "owner.json"), JSON.stringify({ shellId, file, workspace: root }))
    writeFileSync(join(jobs, `${shellId}.json`), JSON.stringify({ shellId, job }), { flag: "wx" })
    return { shellId, directory, file }
  }

  function reserveShell(root: string, callID: string, shellId: number) {
    const policy = { command: "true", workingDirectory: root, timeoutMs: 0, timeoutBehavior: 0, backgroundSpawn: true }
    const terminal = windows ? reservationFiles(root, shellId) : createManagedTerminal(policy, root)
    registerCursorShellCall(callID, {
      background_shell_spawn: true, command: policy.command, working_directory: root,
      managed_job_directory: terminal.directory,
      ...("command" in terminal ? { managed_command: terminal.command } : {}),
    })
    return { ...terminal, index: join(root, "terminals", ".jobs", `${terminal.shellId}.json`) }
  }

  function expectReservation(terminal: ReturnType<typeof reserveShell>, present: boolean) {
    for (const path of [terminal.file, terminal.directory, terminal.index]) expect(existsSync(path), path).toBe(present)
  }

  const setupAt = async (bus: ReturnType<typeof fakeEventBus>, directory = "/workspace", implementation = plugin) => {
    const fake = fakeContext()
    fake.ctx.location = { directory }
    fake.ctx.event.subscribe = bus.subscribe
    return { ...fake, cleanup: await setupPlugin(fake.ctx, implementation) }
  }

  const permissionAsked = (sessionID: string, id: string, callID: string) => ({
    type: "permission.asked", data: { id, sessionID, source: { type: "tool", id: callID, messageID: "m" } },
  })

  test.each(["reject", "failed", "deleted", "disconnected"])("releases unstarted reservations on %s without execute.after or a next turn", async kind => {
    const root = mkdtempSync(join(tmpdir(), "cursor-rejected-tool-"))
    try {
      const callID = `cursor_cleanup_${kind}`
      const sessionID = `s-cleanup-${kind}`
      const terminal = reserveShell(root, callID, 1234)
      const asked = permissionAsked(sessionID, "per_cleanup", callID)
      expectReservation(terminal, true)
      if (kind === "disconnected") {
        await setupPlugin(fakeContext([asked]).ctx)
        await waitUntil(() => !existsSync(terminal.file))
      } else {
        // Ending the stream would release every pending ask and mask a missing event handler.
        const bus = fakeEventBus()
        await setupAt(bus)
        await bus.publish(asked)
        expectReservation(terminal, true)
        await bus.publish(kind === "reject"
          ? { type: "permission.replied", data: { requestID: asked.data.id, sessionID, reply: "reject" } }
          : kind === "failed"
            ? { type: "session.tool.failed", data: { id: callID, sessionID, error: { type: "aborted", message: "Interrupted" } } }
            : { type: "session.deleted", data: { sessionID } })
      }
      expectReservation(terminal, false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test("a rejected permission also releases the session's other pending shell reservations", async () => {
    const root = mkdtempSync(join(tmpdir(), "cursor-rejected-siblings-"))
    try {
      const bus = fakeEventBus()
      const { cleanup } = await setupAt(bus)
      const first = reserveShell(root, "cursor_reject_a", 1234)
      const second = reserveShell(root, "cursor_reject_b", 1235)
      const other = reserveShell(root, "cursor_other_session", 1236)
      await bus.publish(permissionAsked("s-siblings", "per_a", "cursor_reject_a"))
      await bus.publish(permissionAsked("s-siblings", "per_b", "cursor_reject_b"))
      await bus.publish(permissionAsked("s-other", "per_other", "cursor_other_session"))
      for (const terminal of [first, second, other]) expectReservation(terminal, true)

      await bus.publish({ type: "permission.replied", data: { requestID: "per_a", sessionID: "s-siblings", reply: "reject" } })
      expectReservation(first, false)
      expectReservation(second, false)
      expectReservation(other, true)
      await cleanup()
      expectReservation(other, false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  describe("pending shell asks across Locations", () => {
    const askShell = async (
      bus: ReturnType<typeof fakeEventBus>,
      hooks: Map<string, (input: any) => any>,
      callID: string,
      cwd: string,
    ) => {
      const command = `echo ran-${callID}`
      // A native Windows shell has no disposable adapter. Attach an inert
      // reservation to observe exactly when the permission observer releases it.
      const reservation = windows ? reservationFiles(cwd, 1234) : undefined
      registerCursorShellCall(callID, {
        native_opencode2: true, shell_stream: true, command, working_directory: cwd,
        timeout_ms: 5_000, timeout_behavior: CURSOR_TIMEOUT_BACKGROUND, hard_timeout_ms: 10_000,
        managed_job_directory: reservation?.directory,
      })
      const input = { command, timeout: 5_000, workdir: cwd }
      await hooks.get("tool.execute.before")!({ tool: "shell", sessionID: `ses_${callID}`, agent: "build", messageID: "m", id: callID, input })
      expect(input).toEqual({ command, timeout: 5_000, workdir: cwd })
      const shell = windows ? "powershell.exe" : "/bin/sh"
      const create = { command: input.command, cwd, timeout: input.timeout, shell, env: { PRESERVED: "yes" } }
      await hooks.get("shell.create.before")!(create)
      expect(create).toMatchObject({ command, cwd, timeout: 5_000 })
      expect(create.env).toEqual({ PRESERVED: "yes" })
      if (windows) {
        expect(create.shell).toBe(shell)
        expect(cursorShellEnvForCall(callID)).toBeUndefined()
      } else {
        expect(create.shell).not.toBe(shell)
        expect(create.shell.endsWith("/sh")).toBe(true)
      }
      const resource = reservation?.directory ?? create.shell
      await bus.publish(permissionAsked(`ses_${callID}`, `per_${callID}`, callID))
      expect(existsSync(resource)).toBe(true)
      return { command: create.command, shell: create.shell, resource, sessionID: `ses_${callID}`, requestID: `per_${callID}` }
    }

    // Cold PowerShell startup can exceed Bun's default timeout on a hosted Windows runner.
    test("disposing another Location's setup keeps a pending ask's shell, which runs once approved", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "cursor-pending-ask-"))
      try {
        const bus = fakeEventBus()
        const a = await setupAt(bus, "/project-a")
        const b = await setupAt(bus, "/project-b")
        const ask = await askShell(bus, a.hooks, "cursor_pending_a", cwd)

        await b.cleanup()
        expect(existsSync(ask.resource)).toBe(true)
        await bus.publish({ type: "permission.replied", data: { requestID: ask.requestID, sessionID: ask.sessionID, reply: "once" } })

        expect(existsSync(ask.resource)).toBe(true)
        const args = windows ? ["-NoProfile", "-NonInteractive", "-Command"] : ["-c"]
        const ran = Bun.spawnSync([ask.shell, ...args, ask.command], { cwd, windowsHide: true })
        expect(ran.exitCode).toBe(0)
        expect(ran.stdout.toString().trim()).toBe("ran-cursor_pending_a")
        await a.hooks.get("tool.execute.after")!({ tool: "shell", id: "cursor_pending_a", status: "completed", input: { command: ask.command }, result: { output: ran.stdout.toString(), metadata: {} } })
        expect(existsSync(ask.resource)).toBe(false)
      } finally { rmSync(cwd, { recursive: true, force: true }) }
    }, windows ? 20_000 : undefined)

    test("a setup reloaded while another Location stays open takes over pending asks, and the last setup to go releases them", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "cursor-pending-reload-"))
      try {
        const bus = fakeEventBus()
        const first = await setupAt(bus, "/project")
        const other = await setupAt(bus, "/project-other")
        const rejected = await askShell(bus, first.hooks, "cursor_reload_rejected", cwd)
        // OpenCode closes the old activation before it loads the replacement.
        await first.cleanup()
        const reloaded = await setupAt(bus, "/project")
        expect(existsSync(rejected.resource)).toBe(true)

        await bus.publish({ type: "permission.replied", data: { requestID: rejected.requestID, sessionID: rejected.sessionID, reply: "reject" } })
        expect(existsSync(rejected.resource)).toBe(false)
        const event: any = { sessionID: rejected.sessionID, agent: "build", model: { providerID: "cursor" }, options: {}, messages: [{ role: "tool", content: [{ type: "tool-result", id: "cursor_reload_rejected", name: "shell", result: { type: "error", value: { error: { type: "aborted", message: "Interrupted" }, content: [] } } }] }] }
        reloaded.sessionLocations.set(rejected.sessionID, "/project")
        await reloaded.hooks.get("session.context")!(event)
        expect(toolResultFailure(event.messages[0].content[0].providerMetadata, "cursor_reload_rejected")?.refusal).toBe("rejected")

        const abandoned = await askShell(bus, reloaded.hooks, "cursor_reload_abandoned", cwd)
        await other.cleanup()
        expect(existsSync(abandoned.resource)).toBe(true)
        await reloaded.cleanup()
        expect(existsSync(abandoned.resource)).toBe(false)
      } finally { rmSync(cwd, { recursive: true, force: true }) }
    })

    test("a replacement setup preserves a rejection received during its reload gap", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "cursor-refusal-reload-"))
      let replacementCleanup: (() => Promise<void>) | undefined
      try {
        const bus = fakeEventBus()
        const first = await setupAt(bus, "/project")
        await setupAt(bus, "/project-other")
        const ask = await askShell(bus, first.hooks, "cursor_reload_gap", cwd)
        await first.cleanup()
        expect(existsSync(ask.resource)).toBe(true)
        await bus.publish({ type: "permission.replied", data: { requestID: ask.requestID, sessionID: ask.sessionID, reply: "reject" } })
        expect(existsSync(ask.resource)).toBe(false)
        const graph = mkdtempSync(join(cwd, "cursor-module-graph-"))
        cpSync(resolve(import.meta.dir, "../src"), join(graph, "src"), { recursive: true })
        symlinkSync(resolve(import.meta.dir, "../node_modules"), join(graph, "node_modules"), windows ? "junction" : "dir")
        const copy: typeof import("../src/plugin-opencode2.js") = await import(pathToFileURL(join(graph, "src/plugin-opencode2.ts")).href)
        expect(copy.default.setup).not.toBe(plugin.setup)
        const replacement = await setupAt(bus, "/project", copy.default)
        replacementCleanup = replacement.cleanup
        replacement.sessionLocations.set(ask.sessionID, "/project")
        const event = { sessionID: ask.sessionID, agent: "build", model: { providerID: "cursor" }, options: {}, messages: [{ role: "tool", content: [{
          type: "tool-result", id: "cursor_reload_gap", name: "shell", providerMetadata: {},
          result: { type: "error", value: { error: { type: "aborted", message: "Interrupted" }, content: [] } },
        }] }] }
        await replacement.hooks.get("session.context")!(event)
        expect(toolResultFailure(event.messages[0]!.content[0]!.providerMetadata, "cursor_reload_gap")?.refusal).toBe("rejected")
      } finally {
        await replacementCleanup?.()
        rmSync(cwd, { recursive: true, force: true })
      }
    })

    test("an iterator that fails synchronously does not count as a live permission observer", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "cursor-failed-observer-"))
      try {
        const broken = fakeContext()
        broken.ctx.event.subscribe = () => ({
          [Symbol.asyncIterator]() { throw new Error("event stream unavailable") },
        })
        await setupPlugin(broken.ctx)
        const bus = fakeEventBus()
        const active = await setupAt(bus, "/project")
        const ask = await askShell(bus, active.hooks, "cursor_failed_observer", cwd)
        await active.cleanup()
        expect(existsSync(ask.resource)).toBe(false)
      } finally { rmSync(cwd, { recursive: true, force: true }) }
    })
  })

  test.each(["context", "compaction", "generate", "title"])("%s preserves authoritative non-shell status and the typed denial", async hook => {
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s-results", "/workspace")
    await setupPlugin(ctx)
    const id = "cursor_results_1"
    await hooks.get("tool.execute.after")!({ tool: "write", id, status: "error", error: { _tag: "Tool.Error", error: { _tag: "Permission.BlockedError" } } })
    const event: any = { sessionID: "s-results", agent: "build", model: { providerID: "cursor" }, options: {}, messages: [{ role: "tool", content: [{ type: "tool-result", id, name: "write", result: { type: "error", value: { error: { type: "permission.rejected", message: "Denied" }, content: [] } } }] }] }
    await hooks.get(`session.${hook}`)!(event)
    expect(toolResultFailure(event.messages[0].content[0].providerMetadata, id)).toEqual({ type: "permission.rejected", text: "Denied", refusal: "permission_denied" })
  })

  test("session.compaction flags the compaction option", async () => {
    clearCompactionSessions()
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s-c", "/proj")
    await setupPlugin(ctx)
    const event: any = {
      sessionID: "s-c",
      agent: "compaction",
      model: { providerID: "cursor" },
      system: [],
      messages: [],
      tools: {},
    }
    await hooks.get("session.compaction")!(event)
    expect(isCompactionSession("s-c")).toBe(true)
    expect(event.options.opencodeCompaction).toBe(true)
  })

  describe("native compaction preference", () => {
    const setup = async (value?: string, bus?: ReturnType<typeof fakeEventBus>, providerID?: string) => {
      const previous = process.env.CURSOR_OPENCODE2_NATIVE_COMPACTION
      try {
        if (value === undefined) delete process.env.CURSOR_OPENCODE2_NATIVE_COMPACTION
        else process.env.CURSOR_OPENCODE2_NATIVE_COMPACTION = value
        const { ctx, hooks } = fakeContext()
        if (providerID) ctx.options.providerID = providerID
        if (bus) ctx.event.subscribe = bus.subscribe
        await setupPlugin(ctx)
        const resolve = hooks.get("session.experimental.model.resolve")!
        return async (sessionID: string, model: SessionModelResolve["model"],
          kind: SessionModelResolve["kind"] = "compaction", agent = "compaction") => {
          const event = { sessionID, model, kind, agent }
          await resolve(event)
          return event.model
        }
      } finally {
        if (previous === undefined) delete process.env.CURSOR_OPENCODE2_NATIVE_COMPACTION
        else process.env.CURSOR_OPENCODE2_NATIVE_COMPACTION = previous
      }
    }

    const primary = { providerID: "cursor", id: "composer-long", variant: "High" }
    const foreign = { providerID: "other", id: "summary", variant: "cheap" }

    test("keeps saved agent defaults under either provider id", async () => {
      const resolve = await setup("1", undefined, "grokbuild")
      const next = { ...primary, providerID: "grokbuild" }
      await resolve("old", primary, "primary", "build")
      await resolve("new", next, "primary", "plan")
      expect(await resolve("old", foreign)).toEqual(primary)
      expect(await resolve("new", foreign)).toEqual(next)
      expect(await resolve("new", primary)).toBe(primary)
    })

    test.each([undefined, "0", "false", "yes"])("keeps the configured agent by default (%p)", async value => {
      const resolve = await setup(value)
      await resolve("a", primary, "primary", "build")
      expect(await resolve("a", foreign)).toBe(foreign)
    })

    test("keeps the next turn's selection when the previous turn's end event arrives late", async () => {
      const bus = fakeEventBus()
      const resolve = await setup("1", bus)
      for (const type of ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]) {
        await resolve("a", primary, "primary", "build")
        await bus.publish({ type, data: { sessionID: "a" } })
        expect(await resolve("a", foreign)).toEqual(primary)
      }
    })

    test("forgets the selection of a deleted session", async () => {
      const bus = fakeEventBus()
      const resolve = await setup("1", bus)
      await resolve("a", primary, "primary", "build")
      await resolve("b", primary, "primary", "build")
      await bus.publish({ type: "session.deleted", data: { sessionID: "a" } })
      expect(await resolve("a", foreign)).toBe(foreign)
      expect(await resolve("b", foreign)).toEqual(primary)
    })

    test.each(["1", "TRUE"])("uses the current primary only for that session's foreign compaction (%s)", async value => {
      const resolve = await setup(value)
      const other = { providerID: "other", id: "main" }
      const configured = { providerID: "cursor", id: "summary" }
      expect(await resolve("unknown", foreign)).toBe(foreign)
      expect(await resolve("a", primary, "primary", "plan")).toBe(primary)
      await resolve("b", other, "primary", "build")
      expect(await resolve("a", foreign, "title", "title")).toBe(foreign)
      expect(await resolve("a", foreign, "generate")).toBe(foreign)
      // A manual /compact can be the first event after activation.
      expect(await resolve("manual", primary, "compaction", "plan")).toBe(primary)
      expect(await resolve("manual", foreign)).toEqual(primary)
      expect(await resolve("manual", other, "compaction", "build")).toBe(other)
      expect(await resolve("manual", foreign)).toBe(foreign)
      expect(await resolve("a", configured)).toBe(configured)
      expect(await resolve("b", foreign)).toBe(foreign)
      expect(await resolve("a", foreign)).toEqual(primary)
      expect(foreign).toEqual({ providerID: "other", id: "summary", variant: "cheap" })
      await resolve("a", other, "primary", "plan")
      expect(await resolve("a", foreign)).toBe(foreign)
      await resolve("a", configured, "primary", "plan")
      expect(await resolve("a", foreign)).toEqual(configured)
    })
  })

  test.each(["context", "compaction", "generate", "title"])("%s preserves Cursor hosted edit outcomes for another provider", async hook => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const pair = (key: string, result: unknown) => {
      const row = { id: earlyRowToolCallId("session", key), name: "edit", providerExecuted: true }
      return [{ ...row, type: "tool-call", input: {} }, { ...row, type: "tool-result", result }]
    }
    const failed = { type: "error", value: { error: { type: "tool.execution", message: "edit refused" }, content: [] } }
    const success = { type: "text", value: "edited once" }
    const ordinary = { type: "tool-call", id: "local", name: "read", input: { path: "a" } }
    const text = { type: "text", text: "between rows" }
    const messages = [
      { role: "assistant", id: "answer", content: [...pair("one", failed), text, ...pair("two", success), ordinary] },
      { role: "tool", content: [{ type: "tool-result", id: "local", name: "read", result: { type: "text", value: "read once" } }] },
    ]
    const saved = structuredClone(messages)
    const send = async (providerID: string) => {
      const event = { sessionID: "history", agent: "build", model: { providerID, id: "model" }, messages }
      await hooks.get(`session.${hook}`)!(event)
      return event.messages
    }
    const replay = await send("other")
    expect(replay[0]).toMatchObject({ role: "assistant", id: "answer" })
    const parts = replay[0]!.content
    expect(parts.map(part => part.type)).toEqual(["text", "text", "text", "tool-call"])
    expect(parts[1]).toEqual(text)
    expect(parts[3]).toEqual(ordinary)
    expect(replay[1]).toStrictEqual(saved[1])
    for (const [index, key, result] of [[0, "one", failed], [2, "two", success]] as const) {
      const part = parts[index]
      if (!part || !("text" in part)) throw new Error("Missing edit history")
      expect(part.text).toContain(JSON.stringify({ id: earlyRowToolCallId("session", key), name: "edit", input: {}, result }))
    }
    // Cursor keeps the native pairs, with the status the host's lowering drops.
    const own = (await send("cursor"))[0]!.content as Array<Record<string, any>>
    expect(own.map(({ providerMetadata: _, ...part }) => part)).toEqual(saved[0]!.content)
    expect(own.flatMap(part => part.providerMetadata?.cursor.opencodeToolResult.status ?? [])).toEqual(["error", "completed"])
    expect(messages).toEqual(saved)
  })

  test("leaves unpaired, mismatched, local and unrelated hosted calls intact", async () => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const row = { id: earlyRowToolCallId("session", "edit"), name: "edit", providerExecuted: true }
    const call = { ...row, type: "tool-call", input: {} }
    const result = { ...row, type: "tool-result", result: { type: "text", value: "kept" } }
    const messages = [{ role: "assistant", content: [
      call, { ...result, id: "another" },
      call, { ...result, name: "write" },
      { ...call, providerExecuted: false }, result,
      { ...call, id: "another" }, { ...result, id: "another" },
      call,
    ] }]
    const event = { sessionID: "history", agent: "build", model: { providerID: "other" }, messages }
    await hooks.get("session.compaction")!(event)
    expect(event.messages[0]).toBe(messages[0])
  })

  describe("session.compaction", () => {
    const compactionEvent = (providerID = "cursor") => ({
      sessionID: "s-native",
      agent: "compaction",
      model: { providerID, id: "composer-2.5" },
      system: [],
      messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "Build it" }] }],
      tools: {},
      options: {} as Record<string, unknown>,
    })

    test.each(["cursor", "grokbuild"])("declines a %s background precompute anchored on a saved cursor turn", async providerID => {
      const { ctx, hooks } = fakeContext()
      if (providerID === "grokbuild") ctx.options.providerID = providerID
      ctx.session.context = async () => [
        { id: "m2", type: "assistant", model: { providerID: "cursor" }, tokens: { input: 900, output: 10 } },
      ]
      const list = spyOn(ctx.model, "list")
      await setupPlugin(ctx)
      const event = compactionEvent(providerID)
      await hooks.get("session.compaction")!(event)
      expect(event.options.opencodeCompactionHook).toBe("declined")
      expect(event.options.opencodeCompactionFailure).toBeUndefined()
      expect(list).not.toHaveBeenCalled()
    })

    test("reports a model resolution failure without leaking the catalog error", async () => {
      const { ctx, hooks } = fakeContext()
      ctx.model.list = async () => { throw new Error("private catalog detail") }
      await setupPlugin(ctx)
      const event = compactionEvent()
      await hooks.get("session.compaction")!(event)
      expect(event.options).toEqual({
        opencodeCompaction: true,
        opencodeCompactionHook: "failed",
        opencodeCompactionFailure: "model-resolution",
      })
    })

    test("leaves another provider's compaction alone", async () => {
      const { ctx, hooks } = fakeContext()
      const list = spyOn(ctx.model, "list")
      await setupPlugin(ctx)
      const event = compactionEvent("openai")
      await hooks.get("session.compaction")!(event)
      expect(event.options.opencodeCompactionHook).toBeUndefined()
      expect(list).not.toHaveBeenCalled()
    })
  })

  test("session.generate marks non-mutating generate and clears compaction for cursor only", async () => {
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s-g", "/proj")
    await setupPlugin(ctx)
    const generateEvent: any = {
      sessionID: "s-g",
      agent: "build",
      model: { providerID: "cursor", id: "composer-2.5" },
      system: [],
      messages: [],
      tools: {},
    }
    await hooks.get("session.generate")!(generateEvent)
    expect(generateEvent.options.opencodeCompaction).toBe(false)
    expect(generateEvent.options.opencodeSessionGenerate).toBe(true)

    const contextEvent: any = {
      sessionID: "s-g",
      agent: "build",
      model: { providerID: "cursor", id: "composer-2.5" },
      system: [],
      messages: [],
      tools: {},
    }
    await hooks.get("session.context")!(contextEvent)
    expect(contextEvent.options.opencodeSessionGenerate).toBeUndefined()

    const compactionEvent: any = {
      sessionID: "s-g",
      agent: "compaction",
      model: { providerID: "cursor", id: "composer-2.5" },
      system: [],
      messages: [],
      tools: {},
    }
    await hooks.get("session.compaction")!(compactionEvent)
    expect(compactionEvent.options.opencodeSessionGenerate).toBeUndefined()
  })

  test("session.title explicitly clears the request-local compaction option without setting generate", async () => {
    const { ctx, hooks, sessionLocations } = fakeContext()
    sessionLocations.set("s-title", "/proj")
    await setupPlugin(ctx)
    const event: any = {
      sessionID: "s-title",
      model: { providerID: "cursor", id: "model" },
      system: [],
      messages: [],
    }
    await hooks.get("session.title")!(event)
    expect(event.options.opencodeCompaction).toBe(false)
    expect(event.options.opencodeSessionGenerate).toBeUndefined()
  })

  test.each(["context", "compaction", "generate", "title"])("%s leaves other providers' options and tool results alone", async name => {
    const { ctx, hooks } = fakeContext()
    await setupPlugin(ctx)
    const get = spyOn(ctx.session, "get")
    setupCleanups.push(clearCompactionSessions, clearSessionDirectories)
    const sessionID = "s-foreign"
    // A concurrent Cursor request owns the opposite compaction marker.
    const compacting = name !== "compaction"
    markCompactionSession(sessionID, compacting)
    markSessionDirectory(sessionID, "/cursor")
    const messages = [{ role: "tool", content: [{
      type: "tool-result", id: "local", name: "edit",
      result: { type: "error", value: { error: { type: "tool.execution", message: "edit failed" } } },
      providerMetadata: { other: { keep: true } },
    }] }]
    const event = {
      sessionID,
      ...(name === "title" ? {} : { agent: "build", tools: {} }),
      model: { providerID: "google-ai-plan", id: "gemini-4-neon" },
      system: [],
      messages: structuredClone(messages),
      options: { maxTokens: 512 },
    }
    const hook = hooks.get(`session.${name}`)!
    const empty = { ...event, messages: [], options: {} }
    await hook(empty)
    expect(empty.options).toStrictEqual({})
    expect(empty.messages).toStrictEqual([])
    await hook(event)
    expect(event.options).toStrictEqual({ maxTokens: 512 })
    expect(event.messages).toStrictEqual(messages)
    expect(get).not.toHaveBeenCalled()
    expect(isCompactionSession(sessionID)).toBe(compacting)
    expect(getSessionDirectory(sessionID)).toBe("/cursor")
  })
})

describe("opencode2 inbox steers", () => {
  async function withPluginEvents(events: unknown[], check: () => boolean): Promise<void> {
    const configDir = mkdtempSync(join(tmpdir(), "cursor-oc2-inbox-config-"))
    const cacheDir = mkdtempSync(join(tmpdir(), "cursor-oc2-inbox-cache-"))
    const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = configDir
    setHostCacheDirOverride(cacheDir)
    try {
      await writeCache(cacheDir, { models: [baseModel], fetchedAt: Date.now(), schemaVersion: MODEL_CACHE_SCHEMA_VERSION })
      const cleanup = await plugin.setup(fakeContext(events).ctx)
      try {
        await waitUntil(check)
      } finally {
        if (typeof cleanup === "function") await cleanup()
      }
    } finally {
      setHostCacheDirOverride(undefined)
      if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
      rmSync(configDir, { recursive: true, force: true })
      rmSync(cacheDir, { recursive: true, force: true })
    }
  }

  test("announces a plain-text message enqueued as a steer, or switched to one", async () => {
    const seen: string[] = []
    const stop = listenForHostSteers("ses_inbox", (steer) => { seen.push(`${steer.inboxID}:${steer.text}`); return true })
    const enqueued = (inboxID: string, delivery: string, payload: Record<string, unknown>) => ({
      type: "session.inbox.enqueued",
      data: { sessionID: "ses_inbox", inboxID, item: { type: "user", delivery, payload } },
    })
    try {
      await withPluginEvents([
        enqueued("msg_inbox_1", "steer", { text: "change of plan" }),
        enqueued("msg_inbox_2", "steer", { text: "see this", files: [{ data: "AA==", mime: "image/png", source: { type: "inline" } }] }),
        enqueued("msg_inbox_3", "queue", { text: "after the turn" }),
        { type: "session.inbox.enqueued", data: { sessionID: "ses_inbox", inboxID: "msg_inbox_4", item: { type: "synthetic", delivery: "steer", payload: { text: "note" } } } },
        enqueued("msg_inbox_5", "queue", { text: "now please" }),
        { type: "session.inbox.delivery.changed", data: { sessionID: "ses_inbox", inboxID: "msg_inbox_5", delivery: "steer" } },
      ], () => seen.length >= 2)
      expect(seen).toEqual(["msg_inbox_1:change of plan", "msg_inbox_5:now please"])
    } finally {
      stop()
      resetHostSteersForTests()
    }
  })

  test("forgets an injected steer when the host cancels its inbox message", async () => {
    recordEarlySteer({
      sessionID: "ses_inbox", inboxID: "msg_inbox_cancel", text: "yes", injectionId: "inj_cancel", run: "run_a",
      delivered: true, checkpointed: false, answered: true,
    })
    try {
      await withPluginEvents([
        { type: "session.inbox.cancelled", data: { sessionID: "ses_inbox", inboxID: "msg_inbox_cancel" } },
      ], () => matchEarlySteers("ses_inbox", ["yes"], () => true).length === 0)
      expect(matchEarlySteers("ses_inbox", ["yes"], () => true)).toEqual([])
    } finally {
      resetHostSteersForTests()
    }
  })
})
