/**
 * OpenCode 2.0 plugin surfaces this package actually calls or publishes.
 *
 * This is a local host *contract*, not an import of `@opencode/plugin`. Runtime
 * code duck-types a subset (`src/opencode2/types.ts`). Extra host methods live
 * here so `test/opencode2-conformance.types.ts` can prove our calls and
 * payloads are still valid when the editor is the fuller host shape.
 */

export type HostRegistration = {
  readonly dispose: () => Promise<void>
}

export type HostTransform<Input> = (callback: (input: Input) => void) => Promise<HostRegistration>

export type HostHooks<Spec> = <Name extends keyof Spec>(
  name: Name,
  callback: (input: Spec[Name]) => Promise<void> | void,
) => Promise<HostRegistration>

export type HostModelHooks<Spec> = <Name extends keyof Spec>(
  name: Name,
  callback: (input: Spec[Name]) => Promise<void> | void,
  options?: Spec[Name] extends { readonly model: unknown } ? { readonly providerID?: string } : never,
) => Promise<HostRegistration>

export type HostConnectionInfo =
  | { type: "credential"; id: string; label: string }
  | { type: "env"; name: string }

export type HostProviderInfo = {
  id: string
  name: string
  package: string
  activation: "auto" | "enabled" | "disabled"
  integrationID?: string
  canonical?: string
  settings?: Record<string, any>
  headers?: Record<string, string>
  body?: Record<string, any>
}

export type HostModelInfo = {
  id: string
  modelID: string
  providerID: string
  name: string
  family?: string
  capabilities: { tools: boolean; input: readonly string[]; output: readonly string[] }
  variants: readonly { id: string; settings?: Record<string, any>; headers?: Record<string, string> }[]
  time: { released: number }
  cost: readonly {
    tier?: { type: "context"; size: number }
    input: number
    output: number
    cache: { read: number; write: number }
  }[]
  status: "alpha" | "beta" | "deprecated" | "active"
  enabled: boolean
  limit: { context: number; input?: number; output: number }
  settings?: Record<string, any>
  headers?: Record<string, string>
  package?: string
}

export type HostProviderRecord = {
  readonly provider: HostProviderInfo
  readonly models: ReadonlyMap<string, HostModelInfo>
  readonly sourceConnection?: HostConnectionInfo
}

export type HostToolContext = {
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  readonly progress: (update: Record<string, unknown>) => Promise<void>
}

/** Fuller OpenCode 2.0 provider editor. Plugins may only call `add`. */
export type HostProviderEditor = {
  list(): readonly HostProviderRecord[]
  get(providerID: string): HostProviderRecord | undefined
  add(input: {
    info: HostProviderInfo
    models: readonly HostModelInfo[]
    sourceConnection?: HostConnectionInfo
  }): void
  update(providerID: string, update: (provider: HostProviderInfo) => void): void
  remove(providerID: string): void
  readonly models: {
    set(providerID: string, models: readonly HostModelInfo[]): void
    update(providerID: string, modelID: string, update: (model: HostModelInfo) => void): void
    remove(providerID: string, modelID: string): void
  }
}

export type HostCredentialOAuth = {
  type: "oauth"
  methodID: string
  refresh: string
  access: string
  expires: number
  metadata?: Record<string, unknown>
}

export type HostCredentialValue =
  | HostCredentialOAuth
  | { type: "key"; key: string; metadata?: Record<string, unknown> }

export type HostIntegrationRef = { id: string; name: string }

export type HostIntegrationEditor = {
  list(): readonly HostIntegrationRef[]
  get(id: string): HostIntegrationRef | undefined
  update(id: string, update: (integration: HostIntegrationRef) => void): void
  remove(id: string): void
  readonly method: {
    list(integrationID: string): readonly unknown[]
    update(input: unknown): void
    remove(integrationID: string, method: unknown): void
  }
}

/** Public permission domain, matching packages/plugin/src/permission.ts. */
export type HostPermissionAssertInput = {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly save?: readonly string[]
  readonly metadata?: Record<string, unknown>
  readonly source?: { readonly type: "tool"; readonly messageID: string; readonly id: string }
}

/** Public RPC domain, matching packages/plugin/src/promise/rpc.ts (JSON Schema definitions only). */
export type HostRpcDefinition = {
  readonly id: string
  readonly methods: Readonly<Record<string, { readonly input: unknown; readonly output: unknown }>>
  readonly events?: Readonly<Record<string, { readonly schema: unknown }>>
}

export type HostRpcRegistration<D extends HostRpcDefinition> = HostRegistration & {
  readonly events: {
    readonly emit: (name: keyof NonNullable<D["events"]> & string, data: Record<string, unknown>) => Promise<void>
  }
}

export type HostPluginContext = {
  readonly options: Readonly<Record<string, unknown>>
  readonly rpc: {
    readonly register: <const D extends HostRpcDefinition>(
      definition: D,
      handlers: { readonly [Name in keyof D["methods"]]: (input: any, context: { readonly signal: AbortSignal }) => Promise<unknown> },
    ) => Promise<HostRpcRegistration<D>>
  }
  readonly permission: { readonly assert: (input: HostPermissionAssertInput) => Promise<void> }
  readonly aisdk: {
    readonly hook: HostHooks<{
      sdk: {
        readonly model: HostModelInfo
        readonly package: string
        readonly options: Record<string, any>
        sdk?: any
      }
      language: {
        readonly model: HostModelInfo
        readonly sdk: any
        readonly options: Record<string, any>
        language?: unknown
      }
    }>
  }
  readonly event: { readonly subscribe: (...args: any[]) => any }
  readonly integration: {
    readonly transform: HostTransform<HostIntegrationEditor>
    readonly reload: () => Promise<void>
    readonly connection: {
      readonly active: (integrationID: string) => Promise<HostConnectionInfo | undefined>
      readonly resolve: (connection: HostConnectionInfo) => Promise<HostCredentialValue | undefined>
    }
  }
  readonly provider: {
    readonly get: (input: { readonly providerID: string }) => Promise<{ readonly data: HostProviderInfo }>
    readonly transform: HostTransform<HostProviderEditor>
    readonly reload: () => Promise<void>
  }
  readonly model: {
    readonly list: () => Promise<{ readonly data: readonly HostModelInfo[] }>
  }
  readonly location: { readonly directory: string }
  readonly session: {
    readonly hook: HostModelHooks<{
      // OpenCode 2.x, packages/plugin/src/promise/session.ts and packages/schema/src/prompt-input.ts.
      prompt: {
        readonly sessionID: string
        readonly messageID: string
        prompt: { text: string; files?: { uri: string; name?: string; mention?: unknown }[] }
        metadata?: Record<string, unknown>
        delivery: "steer" | "queue"
      }
      context: {
        readonly sessionID: string
        readonly agent: string
        readonly model: { providerID: string; id: string; variant?: string }
        system: Array<any>
        messages: Array<any>
        tools: Record<string, { description: string; input: unknown }>
        options?: Record<string, unknown>
      }
      compaction: {
        readonly sessionID: string
        readonly agent: string
        readonly model: { providerID: string; id: string; variant?: string }
        system: Array<any>
        messages: Array<any>
        tools: Record<string, { description: string; input: unknown }>
        options?: Record<string, unknown>
        result?: { summary: string }
      }
      generate: {
        readonly sessionID: string
        readonly agent: string
        readonly model: { providerID: string; id: string; variant?: string }
        system: Array<any>
        messages: Array<any>
        tools: Record<string, { description: string; input: unknown }>
        options?: Record<string, unknown>
      }
      title: {
        readonly sessionID: string
        readonly model: { providerID: string; id: string; variant?: string }
        system: Array<any>
        messages: Array<any>
        options?: Record<string, unknown>
        result?: string
      }
      "model.request": {
        readonly sessionID: string
        readonly agent: string
        readonly model: { providerID: string; id: string; variant?: string }
        readonly kind: "primary" | "compaction" | "title" | "generate"
        baseURL?: string
        headers: Record<string, string>
      }
      "experimental.model.resolve": {
        readonly sessionID: string
        readonly agent: string
        readonly kind: "primary" | "compaction" | "title" | "generate"
        model: { providerID: string; id: string; variant?: string }
      }
    }>
    readonly get: (input: { sessionID: string }) => Promise<{
      readonly id: string
      readonly location: { readonly directory: string }
      readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string }
      readonly permissions?: readonly {
        readonly action: string
        readonly resource: string
        readonly effect: "allow" | "deny" | "ask"
      }[]
    }>
    // OpenCode 2.6.7, packages/protocol/src/groups/session.ts (`session.list`, `session.context`).
    readonly list: (input?: { parentID?: string | null; order?: "asc" | "desc"; limit?: number; cursor?: string }) => Promise<{
      readonly data: readonly {
        readonly id: string
        readonly parentID?: string
        readonly outcome?: "succeeded" | "failed" | "interrupted"
        readonly time: { readonly created: number; readonly updated: number; readonly busy?: number; readonly idle?: number }
        readonly location: { readonly directory: string }
      }[]
      readonly cursor: { readonly previous?: string | null; readonly next?: string | null }
    }>
    readonly context: (input: { sessionID: string }) => Promise<readonly { readonly id: string; readonly type: string }[]>
    readonly switchAgent: (input: { sessionID: string; agent: string }) => Promise<void>
    readonly synthetic: (input: {
      sessionID: string
      text: string
      description?: string
      metadata?: Record<string, unknown>
      delivery?: "steer" | "queue"
      resume?: boolean
    }) => Promise<unknown>
    readonly prompt: (input: { sessionID: string; text: string }) => Promise<unknown>
  }
  readonly shell: {
    readonly hook: HostHooks<{
      "create.before": {
        command: string
        cwd: string
        timeout: number
        shell: string
        env: Record<string, string | undefined>
      }
    }>
  }
  readonly skill: {
    readonly list: () => Promise<{
      readonly location: { readonly directory: string }
      readonly data: readonly {
        readonly id: string
        readonly name: string
        readonly description?: string
        readonly autoinvoke?: boolean
        readonly path: string
        readonly content: string
      }[]
    }>
  }
  readonly mcp: {
    readonly transform: HostTransform<{
      list(): readonly [string, { type: "local" | "remote"; codemode?: boolean }][]
      update(name: string, update: (config: { type: "local" | "remote"; codemode?: boolean }) => void): void
    }>
    readonly reload: () => Promise<void>
  }
  readonly websearch: {
    readonly transform: HostTransform<{
      add(definition: {
        readonly id: string
        readonly name: string
        readonly execute: (
          input: { query: string },
          context: { readonly signal: AbortSignal },
        ) => Promise<readonly { url: string; title?: string; content?: string; time: { published?: number } }[]>
      }): void
    }>
    readonly reload: () => Promise<void>
  }
  readonly tool: {
    readonly transform: HostTransform<{
      add(tool: {
        readonly name: string
        readonly description: string
        readonly input: unknown
        readonly output?: unknown
        readonly options?: { readonly codemode?: boolean; readonly namespace?: string; readonly permission?: string }
        readonly execute: (input: any, context: HostToolContext) => Promise<any>
      }): void
      get?(id: string): {
        readonly name: string
        readonly description: string
        readonly input: unknown
        readonly output?: unknown
        readonly options?: { readonly codemode?: boolean; readonly namespace?: string; readonly permission?: string }
        readonly execute: (input: any, context: HostToolContext) => Promise<any>
        readonly id?: string
      } | undefined
      list?(): readonly {
        readonly id: string
        readonly name: string
        readonly description: string
        readonly input: unknown
        readonly output?: unknown
        readonly options?: { readonly codemode?: boolean; readonly namespace?: string; readonly permission?: string }
        readonly execute: (input: any, context: HostToolContext) => Promise<any>
      }[]
      update?(
        id: string,
        update: (tool: {
          options?: {
            namespace?: string
            permission?: string
            codemode?: boolean
            pinned?: boolean
          }
        }) => void,
      ): void
    }>
    readonly reload: () => Promise<void>
    readonly hook: HostHooks<{
      "execute.before": {
        tool: string
        readonly sessionID: string
        readonly agent: string
        readonly messageID: string
        readonly id: string
        readonly callID?: string
        input: unknown
      }
      "execute.after": {
        readonly tool: string
        readonly sessionID: string
        readonly agent: string
        readonly messageID: string
        readonly id: string
        readonly callID?: string
        readonly input: unknown
      } & (
        | { readonly status: "completed"; result: any }
        | { readonly status: "error"; error: any }
      )
    }>
  }
}
