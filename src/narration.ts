// Claude Opus 5.5 returns the prose it writes right before a tool call as a
// progress-update thinking block after its reasoning block, and Cursor streams
// it as `thinking_delta` like the reasoning. Only the block's signature, stored
// after the step's tool results, says which kind a block was.

// GPT models stream in the codex thinking style and split their reasoning
// summaries into several blocks per step, none of them a progress update.
const DEFAULT_THINKING_STYLE = 1

/** Whether a thinking block in this agent.v1 ThinkingStyle can be a progress update. */
export function canBeProgressUpdate(thinkingStyle: unknown): boolean {
  return thinkingStyle === DEFAULT_THINKING_STYLE
}
