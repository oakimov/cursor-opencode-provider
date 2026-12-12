/**
 * The part of `@opentui/solid` the OpenCode 2.x TUI provides to every plugin
 * (`runtime-plugin-support`), as this plugin uses it. The host owns the
 * module: the package neither bundles nor depends on it.
 */

declare module "@opentui/solid" {
  /** A renderable node, as Solid's universal renderer creates it (`<text>`, `<box>`, `<b>`). */
  export function createElement(tag: string): unknown
  /** Applies props to a node; `children` may be a value, a node, an array or an accessor. */
  export function spread(node: unknown, props: Record<string, unknown>): void
}
