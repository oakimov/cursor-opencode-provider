/**
 * Minimal ambient declarations for the virtual modules OpenCode 2.6+ Desktop
 * (Psychoscript contract 1.22) injects into `./gui-experimental` (`plugin.toml`
 * + `init.js`). The desktop app owns these modules at runtime; this package
 * neither bundles nor depends on `@opencode/plugin` or `@opencode/ui`.
 */

declare module "@opencode/plugin" {
  export interface DesktopSignal<TArgs extends readonly unknown[] = readonly []> {
    Connect(handler: (...args: TArgs) => void): unknown
  }

  export interface DesktopScriptSignal extends DesktopSignal<readonly []> {
    Fire(): void
    Version(): number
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

  export interface DesktopServerRequestOptions {
    /** The window's active server when omitted. */
    readonly server?: string
    /** The Location whose plugins answer; the server's own directory when omitted. */
    readonly directory?: string
    /** Seconds, 1 to 300. */
    readonly timeout?: number
  }

  export interface DesktopServerService {
    IsLive(): boolean
    RpcAsync<T = unknown, TInput = unknown>(
      rpcId: string,
      method: string,
      input?: TInput,
      options?: DesktopServerRequestOptions,
    ): Promise<DesktopServerResponse<T>>
    OnEvent<T = unknown>(prefix: string): DesktopSignal<[{ readonly data: T; readonly serverId?: string; readonly directory?: string }]>
    readonly Connected?: DesktopSignal<[boolean]>
  }

  export interface DesktopServersService {
    /** The server the window works with; `null` when it is not one this plugin may use. */
    Current(): string | null
  }

  export interface DesktopComposerService {
    Directory(): string
    Model(): { readonly providerId: string } | null | undefined
  }

  export interface DesktopI18nService {
    Number(
      value: number,
      format?: {
        readonly style?: "decimal" | "currency" | "percent"
        readonly notation?: "standard" | "compact"
        readonly currency?: string
        readonly maxFraction?: number
      },
    ): string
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

  export interface DesktopComposerPillView {
    readonly label: string
    readonly icon?: string
    readonly tone?: "success" | "warning" | "danger" | "accent"
    readonly title?: string
  }

  export interface DesktopWindowContext {
    GetService(name: "App"): { readonly RouteChanged: DesktopSignal<[unknown]> }
    GetService(name: "Server"): DesktopServerService
    GetService(name: "Servers"): DesktopServersService
    GetService(name: "Composer"): DesktopComposerService
    GetService(name: "I18n"): DesktopI18nService
    GetService(name: "Theme"): DesktopThemeService
    GetService(name: "System"): DesktopSystemService
    CreateSignal(): DesktopScriptSignal
    AddComposerPill(spec: {
      readonly id: string
      readonly show: (props: { readonly sessionId: string; readonly directory: string }) => DesktopComposerPillView | null | undefined
      readonly renderMenu?: (view: DesktopView, props: { readonly sessionId: string; readonly directory: string }) => unknown
    }): unknown
    AddCommand(spec: {
      readonly id: string
      readonly title: string
      readonly keywords?: string
      readonly group?: string
      readonly slash?: { readonly name: string }
      readonly enabled?: boolean | (() => boolean)
      readonly run: (input?: string) => unknown
    }): unknown
    readonly Disposing: DesktopSignal<[string?]>
  }

  const plugin: {
    defineWindow(setup: (ctx: DesktopWindowContext) => void): { readonly __half?: "window" | "app"; readonly __setup?: (ctx: DesktopWindowContext) => void }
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

declare const task:
  | {
      spawn<A extends unknown[], R = unknown>(callback: (...args: A) => R, ...args: A): DesktopTaskHandle
      delay(seconds: number, callback: () => void): DesktopTaskHandle
      cancel(handle: DesktopTaskHandle): void
    }
  | undefined
