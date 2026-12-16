const DEFAULT_THINKING_STYLE = 1

/** Only for unmarked blocks. The completion flag takes precedence over style. */
export function canBeProgressUpdate(thinkingStyle: unknown): boolean {
  return thinkingStyle === DEFAULT_THINKING_STYLE
}

/**
 * Host parts cannot change kind after their first delta. Hold one block until
 * ThinkingCompletedUpdate.narration arrives. Some Runs omit it. In that case
 * infer a note only from a pair of nonempty DEFAULT blocks immediately before
 * a tool, interaction or turn end. A third block or ordinary text rules it out.
 */
export class ThinkingBlocks {
  private text = ""
  private style: number | undefined
  private sequence: "start" | "first-default" | "other" = "start"
  private candidate = false

  constructor(
    private readonly reasoning: (text: string) => void,
    private readonly narration: (text: string) => void,
  ) {}

  append(text: string, style: number): void {
    if (this.candidate) this.flush(false)
    if (style) this.style = this.style === undefined || this.style === style ? style : 0
    this.text += text
  }

  complete(flag: boolean | undefined): void {
    const plain = canBeProgressUpdate(this.style) && !!this.text.trim()
    const previous = this.sequence
    this.sequence = previous === "start" && plain && flag !== true ? "first-default" : "other"
    if (flag === undefined && plain && previous === "first-default") {
      this.candidate = true
      return
    }
    this.flush(!this.candidate && flag === true)
  }

  boundary(allowInferredNote = false): void {
    this.flush(allowInferredNote && this.candidate)
    this.sequence = "start"
  }

  private flush(visible: boolean): void {
    const text = this.text
    this.text = ""
    this.style = undefined
    this.candidate = false
    if (visible && text.trim()) this.narration(text)
    else if (text) this.reasoning(text)
  }
}
