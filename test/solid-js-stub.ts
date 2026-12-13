/**
 * The one `solid-js` stand-in every test mocks it with: signals are plain
 * getters, memos read on demand, render effects run once and again on demand
 * through `renderEffects`. Bun keeps a mocked module's export names for the
 * whole run, so a second mock with other names makes a later import of one of
 * them fail to link.
 */
export const renderEffects: (() => void)[] = []

export const solidJsStub = {
  createSignal: <T>(value: T) => {
    let current = value
    return [() => current, (next: T) => (current = next)]
  },
  createMemo: <T>(compute: () => T) => compute,
  createRenderEffect: (effect: () => void) => {
    renderEffects.push(effect)
    effect()
  },
}
