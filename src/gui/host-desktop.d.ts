/**
 * Minimal ambient declarations for the virtual modules OpenCode 2.6+ Desktop
 * (Psychoscript contract 1.22) injects into `./gui-experimental` (`plugin.toml`
 * + `init.js`). The desktop app owns these modules at runtime; this package
 * neither bundles nor depends on `@opencode/plugin` or `@opencode/ui`.
 */

declare module "@opencode/plugin" {
  export interface DesktopSignalConnection {
    Disconnect(): void
  }

  export interface DesktopSignal<TArgs extends readonly unknown[] = readonly []> {
    Connect(handler: (...args: TArgs) => void): DesktopSignalConnection
  }

  export interface DesktopScriptSignal extends DesktopSignal<readonly []> {
    Fire(): void
    Version(): number
  }

  export interface DesktopContribution {
    Withdraw(): void
  }

  export interface DesktopView {
    Memo<T>(key: string, version: string, build: () => T): T
  }

  export interface DesktopServerResponse<T = unknown> {
    readonly ok: boolean
    readonly status: number
    readonly json?: T
    readonly text: string
    readonly error?: string
  }

  export interface DesktopServerEvent<T = unknown> {
    readonly type: string
    readonly data: T
    readonly serverId?: string
    readonly directory?: string
  }

  export interface DesktopServerService {
    IsLive(): boolean
    RpcAsync<T = unknown, TInput = unknown>(
      rpcId: string,
      method: string,
      input?: TInput,
    ): Promise<DesktopServerResponse<T>>
    OnEvent<T = unknown>(prefix: string): DesktopSignal<[DesktopServerEvent<T>]>
    readonly Connected?: DesktopSignal<[boolean]>
  }

  export interface DesktopComposerModel {
    readonly providerId: string
    readonly modelId: string
    readonly name: string
    readonly variant?: string
  }

  export interface DesktopComposerService {
    Model(): DesktopComposerModel | null | undefined
  }

  export interface DesktopNumberFormat {
    readonly style?: "decimal" | "currency" | "percent"
    readonly notation?: "standard" | "compact"
    readonly currency?: string
    readonly maxFraction?: number
  }

  export interface DesktopI18nService {
    Number(value: number, format?: DesktopNumberFormat): string
    Direction(): "ltr" | "rtl"
    Locale(): { readonly id: string }
    readonly Changed?: DesktopSignal<readonly []>
  }

  export interface DesktopThemeService {
    Current(): { readonly id: string }
    IsDark(): boolean
  }

  export interface DesktopSystemService {
    Now(): number
  }

  export interface DesktopComposerPillProps {
    readonly sessionId: string
    readonly directory: string
  }

  export interface DesktopComposerPillView {
    readonly label: string
    readonly icon?: string
    readonly tone?: "success" | "warning" | "danger" | "accent"
    readonly title?: string
  }

  export interface DesktopComposerPillSpec {
    readonly id: string
    readonly order?: number
    readonly show: (props: DesktopComposerPillProps) => DesktopComposerPillView | null | undefined
    readonly renderMenu?: (view: DesktopView, props: DesktopComposerPillProps) => unknown
  }

  export interface DesktopCommandSpec {
    readonly id: string
    readonly title: string
    readonly description?: string
    readonly keywords?: string
    readonly group?: string
    readonly enabled?: boolean | (() => boolean)
    readonly run: (input?: string) => unknown
  }

  export interface DesktopWindowContext {
    GetService(name: "Server"): DesktopServerService
    GetService(name: "Composer"): DesktopComposerService
    GetService(name: "I18n"): DesktopI18nService
    GetService(name: "Theme"): DesktopThemeService
    GetService(name: "System"): DesktopSystemService
    CreateSignal(): DesktopScriptSignal
    AddComposerPill(spec: DesktopComposerPillSpec): DesktopContribution
    AddCommand(spec: DesktopCommandSpec): DesktopContribution
    readonly Disposing: DesktopSignal<[string?]>
  }

  export interface DesktopPluginHalf {
    readonly __half?: "window" | "app"
    readonly __setup?: (ctx: DesktopWindowContext) => void
  }

  const plugin: {
    readonly contract?: string
    defineWindow(setup: (ctx: DesktopWindowContext) => void): DesktopPluginHalf
  }

  export default plugin
}

declare module "@opencode/ui" {
  export type DesktopUiNode = unknown

  const ui: {
    col(props: Record<string, unknown>, children?: readonly DesktopUiNode[]): DesktopUiNode
    row(props: Record<string, unknown>, children?: readonly DesktopUiNode[]): DesktopUiNode
    box(props: Record<string, unknown>, children?: readonly DesktopUiNode[]): DesktopUiNode
    text(words: string, props?: Record<string, unknown>, extra?: Record<string, unknown>): DesktopUiNode
    progressBar(props: Record<string, unknown>): DesktopUiNode
    iconButton(props: Record<string, unknown>): DesktopUiNode
  }

  export default ui
}

interface DesktopTaskHandle {}

interface DesktopTaskLibrary {
  spawn<A extends unknown[], R = unknown>(callback: (...args: A) => R, ...args: A): DesktopTaskHandle
  delay(seconds: number, callback: () => void): DesktopTaskHandle
  cancel(handle: DesktopTaskHandle): void
}

declare const task: DesktopTaskLibrary | undefined
