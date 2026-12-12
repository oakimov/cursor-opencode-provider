/**
 * The part of `solid-js` the OpenCode 2.x TUI and desktop app provide to
 * every plugin, as this package's display entries use it. The host owns the
 * module (its own instance, so reactivity reaches its renderer): the package
 * neither bundles nor depends on it.
 */

declare module "solid-js" {
  export type Accessor<T> = () => T
  export function createSignal<T>(value: T): [Accessor<T>, (value: T) => T]
  export function createMemo<T>(compute: () => T): Accessor<T>
  /** Runs `effect` now and again whenever what it reads changes, until its owner is disposed. */
  export function createRenderEffect(effect: () => void): void
}
