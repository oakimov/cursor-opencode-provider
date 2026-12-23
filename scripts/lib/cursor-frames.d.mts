type DeltaOptions = { timing?: boolean; repeatId?: boolean }

export function textDelta(text: string, messageId: string, options?: DeltaOptions): Buffer
export function textBlock(text: string, options?: DeltaOptions): Buffer[]
export function rebuiltHistoryHolds(
  request: { action?: { user_message_action?: { prepend_user_messages?: { text?: string }[] } } },
  expected: readonly string[],
): boolean
