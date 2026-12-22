/**
 * The one `solid-js` stand-in TUI tests mock it with: signals are plain
 * getters and memos read on demand. Bun keeps a mocked module's export names
 * for the whole run, so sharing one stub avoids link mismatches across files.
 */
export const solidJsStub = {
  createSignal: <T>(value: T) => {
    let current = value
    return [() => current, (next: T) => (current = next)]
  },
  createMemo: <T>(compute: () => T) => compute,
}
