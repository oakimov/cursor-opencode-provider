import { afterAll, beforeEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { APICallError, type LanguageModelV3CallOptions } from "@ai-sdk/provider"
import {
  beganWithRequest,
  beginEmittedStep,
  detectForeignHistory,
  finishEmittedStep,
  getTurnProvenance,
  MAX_PROVENANCE_SESSIONS,
  noteHistorySummarized,
  parseTurnProvenance,
  recordEmittedPart,
  recordSettledToolNotice,
  recordSummaryStep,
  resetTurnProvenanceForTests,
  restoreTurnProvenance,
  resumeEmittedStep,
  serializeTurnProvenance,
  stepRequest,
  trackTurnProvenance,
} from "../src/protocol/turn-provenance.js"
import {
  assertMeasuredContextFits,
  measuredContextBudget,
  trimHistoryToMeasuredContext,
  extractPromptHistory,
  pump,
  resetTurnStateForTests,
} from "../src/language-model.js"
import {
  anyMeasuredId,
  anyUnmeasuredId,
  charsForTokens,
  measuredBudget,
  measuredFiller,
  measuredFitChars,
} from "./committed-metadata.js"
import {
  getPersistedConversation,
  resetConversationPersistenceForTests,
} from "../src/protocol/conversation-persistence.js"
import { hydrateConversationState, hydrateTurnProvenance } from "../src/protocol/conversation-state.js"
import {
  resetConversationBindingsForTests,
  restoreConversationBinding,
} from "../src/protocol/conversation-bind.js"
import { resetCheckpointsForTests } from "../src/protocol/checkpoint.js"
import { resetConversationBlobsForTests } from "../src/protocol/blob-store.js"
import { resetFrozenRequestContextsForTests } from "../src/context/frozen.js"
import { encodeMessage } from "../src/protocol/messages.js"
import type { CursorSession, Frame } from "../src/session.js"

type Prompt = LanguageModelV3CallOptions["prompt"]

const SESSION = "ses_mixed"
const CONVERSATION = "conv-1"

function promptEndingWith(assistant: Prompt[number]): Prompt {
  return [
    { role: "user", content: [{ type: "text", text: "first" }] },
    assistant,
    { role: "user", content: [{ type: "text", text: "next" }] },
  ]
}

function userText(text: string): Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] }
}

function assistantText(text: string): Prompt[number] {
  return { role: "assistant", content: [{ type: "text", text }] }
}

function assistantToolCall(toolCallId: string, text = ""): Prompt[number] {
  return {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      { type: "tool-call", toolCallId, toolName: "read", input: { path: "a.ts" } },
    ],
  }
}

function detect(prompt: Prompt, latestAnswer?: "cursor" | "other") {
  return detectForeignHistory({ sessionKey: SESSION, conversationId: CONVERSATION, prompt, latestAnswer })
}

describe("detectForeignHistory", () => {
  beforeEach(resetTurnProvenanceForTests)

  it("has no opinion without a record for this conversation", () => {
    expect(detect(promptEndingWith(assistantText("anything")))).toBeUndefined()
    trackTurnProvenance(SESSION, "other-conversation")
    expect(detect(promptEndingWith(assistantText("anything")))).toBeUndefined()
  })

  it("accepts the host echo of our own text regardless of whitespace", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Done.\n\nThe  fix " })
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "is in place." })
    expect(detect(promptEndingWith(assistantText("Done. The fix is in place.")))).toBeUndefined()
  })

  it("accepts an assistant turn carrying one of our tool call ids", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "tool-call", toolCallId: "call_ours" })
    expect(detect(promptEndingWith(assistantToolCall("call_ours", "Reading it")))).toBeUndefined()
  })

  it("flags an assistant turn another model produced", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Cursor answer" })
    recordEmittedPart(SESSION, CONVERSATION, { type: "tool-call", toolCallId: "call_ours" })
    expect(detect(promptEndingWith(assistantText("Local model answer")))).toBe("foreign-assistant")
    expect(detect(promptEndingWith(assistantToolCall("call_theirs")))).toBe("foreign-assistant")
  })

  it("ignores reasoning when comparing and has no opinion on an empty turn", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Answer" })
    expect(detect(promptEndingWith({
      role: "assistant",
      content: [{ type: "reasoning", text: "private thoughts" }, { type: "text", text: "Answer" }],
    }))).toBeUndefined()
    expect(detect(promptEndingWith({ role: "assistant", content: [{ type: "reasoning", text: "x" }] })))
      .toBeUndefined()
  })

  it("accepts our turn when OpenCode 1.x replays our reasoning as text after a model switch", () => {
    // OpenCode 1.x session/message-v2.ts: when the request model differs from the
    // message's model, reasoning parts are replayed as text parts in place.
    trackTurnProvenance(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "reasoning-delta", delta: "Check the file." })
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "First." })
    recordEmittedPart(SESSION, CONVERSATION, { type: "reasoning-delta", delta: "Then the test." })
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Done." })
    const replayedAsText = { role: "assistant", content: [
      { type: "text", text: "Check the file." },
      { type: "text", text: "First." },
      { type: "text", text: "Then the test." },
      { type: "text", text: "Done." },
    ] } as Prompt[number]
    expect(detect(promptEndingWith(replayedAsText))).toBeUndefined()
    // Same model: reasoning stays typed and the text parts alone match.
    expect(detect(promptEndingWith({ role: "assistant", content: [
      { type: "reasoning", text: "Check the file." },
      { type: "text", text: "First." },
      { type: "reasoning", text: "Then the test." },
      { type: "text", text: "Done." },
    ] }))).toBeUndefined()
    // Reordered or foreign text still does not match.
    expect(detect(promptEndingWith(assistantText("First.Check the file.Done.Then the test.")))).toBe("foreign-assistant")
    expect(detect(promptEndingWith({ role: "assistant", content: [
      { type: "text", text: "Other model thinking" },
      { type: "text", text: "Done." },
    ] }))).toBe("foreign-assistant")
  })

  it("records a reasoning-only step so its replay as text still matches", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Earlier answer" })
    finishEmittedStep(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "reasoning-delta", delta: "Only thinking" })
    finishEmittedStep(SESSION, CONVERSATION)
    expect(getTurnProvenance(SESSION)).toMatchObject({ text: "", textWithReasoning: "Onlythinking" })
    expect(detect(promptEndingWith(assistantText("Only thinking")))).toBeUndefined()
    expect(detect(promptEndingWith(assistantText("Earlier answer")))).toBe("foreign-assistant")
  })

  it("compares only against the latest step, not older Cursor turns", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Done." })
    finishEmittedStep(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Refactored the parser." })
    finishEmittedStep(SESSION, CONVERSATION)
    // A foreign model answering "Done." must not match the older Cursor step.
    expect(detect(promptEndingWith(assistantText("Done.")))).toBe("foreign-assistant")
    expect(detect(promptEndingWith(assistantText("Refactored the parser.")))).toBeUndefined()
    // Nor a fragment of the latest step.
    expect(detect(promptEndingWith(assistantText("Refactored")))).toBe("foreign-assistant")
  })

  it("keeps the previous step when a new step emits nothing", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "tool-call", toolCallId: "call_ours" })
    beginEmittedStep(SESSION, CONVERSATION)
    expect(detect(promptEndingWith(assistantToolCall("call_ours")))).toBeUndefined()
  })

  it("identifies a long step by its first 4 KiB of text", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    const long = "a".repeat(10_000)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: long })
    expect(getTurnProvenance(SESSION)!.text.length).toBe(4 * 1024)
    expect(detect(promptEndingWith(assistantText(long)))).toBeUndefined()
    expect(detect(promptEndingWith(assistantText("b" + long)))).toBe("foreign-assistant")
  })

  it("bounds the number of tracked sessions", () => {
    for (let i = 0; i <= MAX_PROVENANCE_SESSIONS; i++) trackTurnProvenance(`ses_${i}`, "conv")
    expect(getTurnProvenance("ses_0")).toBeUndefined()
    expect(getTurnProvenance(`ses_${MAX_PROVENANCE_SESSIONS}`)).toBeDefined()
  })

  it("keeps one record across Runs on the same conversation (Cursor model switch)", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Answer" })
    expect(detect(promptEndingWith(assistantText("Answer")))).toBeUndefined()
    // A Run on another Cursor model keeps the conversation, so it keeps the record.
    trackTurnProvenance(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Second" })
    expect(detect(promptEndingWith(assistantText("Second")))).toBeUndefined()
    expect(getTurnProvenance(SESSION)?.conversationId).toBe(CONVERSATION)
  })

  it("starts a fresh record when the conversation is reminted", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Old" })
    trackTurnProvenance(SESSION, "conv-2")
    expect(getTurnProvenance(SESSION)).toEqual({
      conversationId: "conv-2",
      toolCallIds: [],
      text: "",
      textWithReasoning: "",
    })
  })

  it("distinguishes quoted reminder examples in request text", () => {
    const example = (value: string) => userText(`Explain <system-reminder>${value}</system-reminder>.`)
    const first = example("first")
    const second = example("second")
    beginEmittedStep(SESSION, CONVERSATION, [first])
    expect(beganWithRequest(SESSION, [second], 1, true)).toBe(false)
    expect(stepRequest([first, second])?.repeats).toBe(1)
  })

  it("round-trips through its persisted JSON form", () => {
    beginEmittedStep(SESSION, CONVERSATION, [userText("First")])
    recordEmittedPart(SESSION, CONVERSATION, { type: "reasoning-delta", delta: "Thinking" })
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Answer" })
    recordEmittedPart(SESSION, CONVERSATION, { type: "tool-call", toolCallId: "call_ours" })
    // A step that emits nothing keeps the record of the one before it, and its own request.
    const prompt = [userText("First"), assistantText("Answer"), userText("Second")]
    beginEmittedStep(SESSION, CONVERSATION, prompt)
    const value = getTurnProvenance(SESSION)!
    expect(value.begunRequest).not.toEqual(value.request)
    restoreTurnProvenance(SESSION, parseTurnProvenance(serializeTurnProvenance(value))!)
    expect(beganWithRequest(SESSION, prompt, 3)).toBe(true)
    expect(beganWithRequest(SESSION, prompt, 1)).toBe(false)
    expect(value.textWithReasoning).toBe("ThinkingAnswer")
    expect(parseTurnProvenance(serializeTurnProvenance(value))).toEqual(value)
    expect(parseTurnProvenance("{not json")).toBeUndefined()
    expect(parseTurnProvenance("{}")).toBeUndefined()
  })

  it("matches a stopped step by what the host read of it, or the step before when the host dropped it", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "tool-call", toolCallId: "call_ours" })
    finishEmittedStep(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "reasoning-delta", delta: "Checking the output" })
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "The build passed and" })

    expect(detect(promptEndingWith(assistantText("The build passed and")))).toBeUndefined()
    expect(detect(promptEndingWith(assistantText("The build passed")))).toBeUndefined()
    // OpenCode 2 replays an errored message's reasoning as text.
    expect(detect(promptEndingWith(assistantText("Checking the output The build")))).toBeUndefined()
    expect(detect(promptEndingWith(assistantToolCall("call_ours")))).toBeUndefined()
    expect(detect(promptEndingWith(assistantText("Something else")))).toBe("foreign-assistant")
    expect(detect(promptEndingWith(assistantToolCall("call_theirs")))).toBe("foreign-assistant")
    expect(detect(promptEndingWith(assistantToolCall("call_theirs", "The build passed")))).toBe("foreign-assistant")

    // Once the step finishes, only the whole step matches again.
    finishEmittedStep(SESSION, CONVERSATION)
    expect(detect(promptEndingWith(assistantText("The build passed")))).toBe("foreign-assistant")
    expect(detect(promptEndingWith(assistantToolCall("call_ours")))).toBe("foreign-assistant")
  })

  it.each([
    { answer: "a tool call", text: "", toolCallIds: ["call_imported"] },
    { answer: "text and a tool call", text: "Reading it", toolCallIds: ["call_imported"] },
  ])("matches an imported answer that is $answer after a stopped step the host dropped", ({ text, toolCallIds }) => {
    trackTurnProvenance(SESSION, CONVERSATION, { text, toolCallIds })
    // The import brought the results: no Run owes them.
    expect(getTurnProvenance(SESSION)?.imported).toBe(true)
    const imported = promptEndingWith(assistantToolCall("call_imported", text || undefined))
    expect(detect(imported)).toBeUndefined()
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "reasoning-delta", delta: "Thinking" })
    expect(detect(imported)).toBeUndefined()
    expect(getTurnProvenance(SESSION)?.imported).toBeUndefined()
    expect(detect(promptEndingWith(assistantToolCall("call_theirs")))).toBe("foreign-assistant")
  })

  it("treats a step continued after its turn ended as unfinished until it finishes again", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Checking the workspace" })
    finishEmittedStep(SESSION, CONVERSATION)
    resumeEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: " Found the bug in parser.ts" })

    expect(detect(promptEndingWith(assistantText("Checking the workspace Found the bug")))).toBeUndefined()
    finishEmittedStep(SESSION, CONVERSATION)
    expect(detect(promptEndingWith(assistantText("Checking the workspace Found the bug")))).toBe("foreign-assistant")
  })

  it("keeps a stopped step and the step before it through its persisted JSON form", () => {
    trackTurnProvenance(SESSION, CONVERSATION)
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "tool-call", toolCallId: "call_ours" })
    finishEmittedStep(SESSION, CONVERSATION)
    expect(serializeTurnProvenance(getTurnProvenance(SESSION)!)).not.toContain("unfinished")
    beginEmittedStep(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Partial" })
    const value = getTurnProvenance(SESSION)!
    expect(value).toEqual({
      conversationId: CONVERSATION,
      toolCallIds: [],
      text: "Partial",
      textWithReasoning: "Partial",
      unfinished: true,
      previous: { toolCallIds: ["call_ours"], text: "", textWithReasoning: "" },
    })
    expect(parseTurnProvenance(serializeTurnProvenance(value))).toEqual(value)

    resetTurnProvenanceForTests()
    restoreTurnProvenance(SESSION, parseTurnProvenance(serializeTurnProvenance(value))!)
    expect(detect(promptEndingWith(assistantToolCall("call_ours")))).toBeUndefined()
    expect(detect(promptEndingWith(assistantText("Part")))).toBeUndefined()
  })

  it.each(["with an earlier answer", "with only the notice"])(
    "keeps a settled tool notice when the next step stops before the host reads it (%s)",
    previous => {
      const notice = "The previous tool step is already complete."
      const earlierAnswer = "Read complete."
      if (previous === "with an earlier answer") {
        beginEmittedStep(SESSION, CONVERSATION)
        recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: earlierAnswer })
        finishEmittedStep(SESSION, CONVERSATION)
      }
      recordSettledToolNotice(SESSION, CONVERSATION, notice)
      const prompt = promptEndingWith(assistantText(notice))
      expect(detect(prompt)).toBeUndefined()

      beginEmittedStep(SESSION, CONVERSATION)
      recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Unread next answer." })
      expect(detect(prompt)).toBeUndefined()

      const saved = serializeTurnProvenance(getTurnProvenance(SESSION)!)
      resetTurnProvenanceForTests()
      restoreTurnProvenance(SESSION, parseTurnProvenance(saved)!)
      expect(detect(prompt)).toBeUndefined()
      if (previous === "with an earlier answer") {
        expect(detect(promptEndingWith(assistantText(earlierAnswer)))).toBeUndefined()
      }
      expect(detect(promptEndingWith(assistantToolCall("call_theirs", notice)))).toBe("foreign-assistant")
      finishEmittedStep(SESSION, CONVERSATION)
      expect(detect(prompt)).toBe("foreign-assistant")
    },
  )
})

describe("a foreign answer with the same words as Cursor's last one", () => {
  beforeEach(resetTurnProvenanceForTests)

  const user = (text: string): Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
  const answered = (prompt: Prompt, text = "done") => {
    beginEmittedStep(SESSION, CONVERSATION, prompt)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: text })
    finishEmittedStep(SESSION, CONVERSATION)
  }

  it("flags a turn that ran tools this provider did not call", () => {
    const first = [user("continue")]
    answered(first)
    const result: Prompt[number] = { role: "tool", content: [{
      type: "tool-result", toolCallId: "call_theirs", toolName: "edit", output: { type: "text", value: "edited" },
    }] }
    const turn = [...first, assistantText("done"), user("continue"), assistantToolCall("call_theirs"), result, assistantText("done"), user("next")]
    expect(detect(turn)).toBe("foreign-assistant")
    expect(detect([...first, assistantToolCall("call_theirs", "done"), result, user("next")])).toBe("foreign-assistant")
    const ours = turn.map((message) => message.role === "assistant"
      ? { ...message, content: message.content.map((part) => part.type === "tool-call" ? { ...part, toolCallId: "cursor_run_3" } : part) }
      : message) as Prompt
    expect(detect([...first, ...ours.slice(3)])).toBeUndefined()
  })

  it("flags a text-only answer to a later request, also after a restart", () => {
    const first = [user("Reply ok."), assistantText("ok"), user("Say ok again.")]
    answered(first, "ok")
    const own = [...first, assistantText("ok")]
    const foreign = [...own, user("The code is 42. Reply ok."), assistantText("ok"), user("next")]
    expect(detect([...own, user("next")])).toBeUndefined()
    expect(detect(foreign)).toBe("foreign-assistant")
    const saved = parseTurnProvenance(serializeTurnProvenance(getTurnProvenance(SESSION)!))!
    resetTurnProvenanceForTests()
    restoreTurnProvenance(SESSION, saved)
    expect(detect([...own, user("next")])).toBeUndefined()
    expect(detect(foreign)).toBe("foreign-assistant")
  })

  it("flags the same answer to the same request asked once more", () => {
    const first = [user("Reply ok.")]
    answered(first, "ok")
    const own = [...first, assistantText("ok")]
    expect(detect([...own, user("next")])).toBeUndefined()
    // With and without another turn in between.
    expect(detect([...own, user("The code is 42."), assistantText("ok"), user("Reply ok."), assistantText("ok"), user("next")]))
      .toBe("foreign-assistant")
    expect(detect([...own, user("Reply ok."), assistantText("ok"), user("next")])).toBe("foreign-assistant")
    // Its own repeated turns are not foreign.
    const second = [...own, user("Reply ok.")]
    answered(second, "ok")
    expect(detect([...second, assistantText("ok"), user("next")])).toBeUndefined()
  })

  it.each([false, true])("compares requests after OpenCode 2 replaced earlier history with a summary (restart: %p)", (restarted) => {
    answered([user("one"), assistantText("a"), user("two"), assistantText("b"), user("three")], "ok")
    noteHistorySummarized(SESSION, CONVERSATION)
    if (restarted) {
      const saved = parseTurnProvenance(serializeTurnProvenance(getTurnProvenance(SESSION)!))!
      resetTurnProvenanceForTests()
      restoreTurnProvenance(SESSION, saved)
    }
    const summary = user("<conversation-checkpoint>\n<summary>\nSUMMARY\n</summary>\n</conversation-checkpoint>")
    // 2.5.1 sends the turns it keeps as text inside the summary message, so no
    // assistant message after it is from before it, not even one this step matches.
    expect(detect([summary, user("next")])).toBeUndefined()
    expect(detect([summary, user("three"), assistantText("ok"), user("next")])).toBe("foreign-assistant")
    // Fewer requests than before the summary, yet a later one.
    expect(detect([summary, user("The code is 42."), assistantText("ok"), user("next")])).toBe("foreign-assistant")
    expect(detect([summary, user("The code is 42."), assistantText("Noted."), user("three"), assistantText("ok"), user("next")]))
      .toBe("foreign-assistant")
    // The host did not take the summary, so its history still ends on the step.
    expect(detect([user("one"), assistantText("a"), user("two"), assistantText("b"), user("three"), assistantText("ok"), user("next")]))
      .toBeUndefined()
  })

  it("checks a stopped step and the step before it the same way", () => {
    const first = [user("one")]
    answered(first)
    beginEmittedStep(SESSION, CONVERSATION, [...first, assistantText("done"), user("two")])
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "Working on it" })
    const stopped = [...first, assistantText("done"), user("two")]
    expect(detect([...stopped, user("next")])).toBeUndefined()
    expect(detect([...stopped, assistantText("Working"), user("next")])).toBeUndefined()
    expect(detect([...stopped, user("three"), assistantText("Working"), user("next")])).toBe("foreign-assistant")
    expect(detect([...stopped, user("three"), assistantText("done"), user("next")])).toBe("foreign-assistant")
  })

  it("keeps the conversation when the host edits, adds or drops surrounding messages", () => {
    answered([user("one"), assistantText("ok"), user("two\n<system-reminder>plan</system-reminder>")])
    // The host takes a reminder off an older message.
    expect(detect([user("one"), assistantText("ok"), user("two"), assistantText("done"), user("next")])).toBeUndefined()
    // Its own summary goes before the request it kept.
    expect(detect([user("summary"), user("one"), assistantText("ok"), user("extra"),
      user("two\n<system-reminder>plan</system-reminder>"), assistantText("done"), user("next")])).toBeUndefined()
    expect(detect([user("summary"), assistantText("done"), user("next")])).toBeUndefined()
  })

  it("does not take a host note for a later request", () => {
    const note = user('<background-result kind="shell" id="sh_1" state="completed" command="true">\nREADY\n</background-result>')
    answered([user("one")])
    expect(detect([user("one"), note, assistantText("done"), user("next")])).toBeUndefined()
    // Nor does one hide the other model's tool calls before it.
    expect(detect([user("one"), assistantToolCall("call_theirs"), note, assistantText("done"), user("next")])).toBe("foreign-assistant")
  })

  it("flags an answer in the words of an imported one to a later request", () => {
    const history = [user("one"), assistantToolCall("call_theirs"), assistantText("done")]
    trackTurnProvenance(SESSION, CONVERSATION, { text: "done", toolCallIds: [], request: stepRequest(history, 2)! })
    expect(detect([...history, user("next")])).toBeUndefined()
    expect(detect([...history, user("two"), assistantText("done"), user("next")])).toBe("foreign-assistant")
  })

  it("keeps an imported answer another model reached with its own tools", () => {
    trackTurnProvenance(SESSION, CONVERSATION, { text: "done", toolCallIds: [] })
    expect(detect([user("one"), assistantToolCall("call_theirs"), assistantText("done"), user("next")])).toBeUndefined()
  })

  it("keeps knowing the request when a rebuilt Run moves the step to a new conversation", () => {
    beginEmittedStep(SESSION, "conv-0", [user("one")])
    trackTurnProvenance(SESSION, CONVERSATION)
    recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "done" })
    expect(detect([user("one"), assistantText("done"), user("next")])).toBeUndefined()
    expect(detect([user("one"), assistantText("done"), user("two"), assistantText("done"), user("next")])).toBe("foreign-assistant")
  })

  describe("after a summary the host follows with the tail it kept", () => {
    const summary = [user("What did we do so far?"), assistantText("SUMMARY")]
    const restart = () => {
      const saved = parseTurnProvenance(serializeTurnProvenance(getTurnProvenance(SESSION)!))!
      resetTurnProvenanceForTests()
      restoreTurnProvenance(SESSION, saved)
    }

    it.each([false, true])("recognizes the step an in-place summary covered (restart: %p)", (restarted) => {
      answered([user("one"), assistantText("ok"), user("two")], "ok")
      recordSummaryStep(SESSION, CONVERSATION, "SUMMARY", true)
      if (restarted) restart()
      expect(detect([...summary, user("next")])).toBeUndefined()
      const tails = [[assistantText("ok")], [user("two"), assistantText("ok")], [user("two"), assistantText("ok"), user("two"), assistantText("ok")]]
      for (const tail of tails) {
        const prompt = [...summary, ...tail, user("next")]
        expect(detect(prompt, "cursor")).toBeUndefined()
        // Another model can repeat the request and the words, so only the host can tell.
        expect(detect(prompt, "other")).toBe("foreign-assistant")
        expect(detect(prompt)).toBe("foreign-assistant")
      }
      expect(detect([...summary, assistantText("not ours"), user("next")], "cursor")).toBe("foreign-assistant")
    })

    it("recognizes a kept tool step by its call id", () => {
      beginEmittedStep(SESSION, CONVERSATION, [user("one")])
      recordEmittedPart(SESSION, CONVERSATION, { type: "tool-call", toolCallId: "cursor_run_1" })
      finishEmittedStep(SESSION, CONVERSATION)
      recordSummaryStep(SESSION, CONVERSATION, "SUMMARY", true)
      expect(detect([...summary, assistantToolCall("cursor_run_1"), user("next")])).toBeUndefined()
      expect(detect([...summary, assistantToolCall("call_theirs"), user("next")])).toBe("foreign-assistant")
    })

    it("keeps the tail across a second summary and drops it with the next step", () => {
      answered([user("one")], "ok")
      recordSummaryStep(SESSION, CONVERSATION, "SUMMARY", true)
      recordSummaryStep(SESSION, CONVERSATION, "SUMMARY", true)
      expect(detect([...summary, assistantText("ok"), user("next")], "cursor")).toBeUndefined()
      beginEmittedStep(SESSION, CONVERSATION, [...summary, assistantText("ok"), user("next")])
      recordEmittedPart(SESSION, CONVERSATION, { type: "text-delta", delta: "working" })
      // A stopped step the host dropped leaves the tail as the end of its history.
      expect(detect([...summary, assistantText("ok"), user("again")], "cursor")).toBeUndefined()
      finishEmittedStep(SESSION, CONVERSATION)
      expect(detect([...summary, assistantText("ok"), user("again")], "cursor")).toBe("foreign-assistant")
    })

    it("does not claim a tail for a summary of imported history", () => {
      trackTurnProvenance(SESSION, CONVERSATION, { text: "ok", toolCallIds: [] })
      recordSummaryStep(SESSION, CONVERSATION, "SUMMARY", false)
      expect(detect([...summary, user("next")])).toBeUndefined()
      expect(detect([...summary, assistantText("ok"), user("next")], "cursor")).toBe("foreign-assistant")
    })
  })

  it("keeps a locally settled notice and a step saved before requests were recorded", () => {
    answered([user("one")])
    recordSettledToolNotice(SESSION, CONVERSATION, "Nothing left to do.")
    expect(detect([user("one"), assistantText("done"), user("two"), assistantText("Nothing left to do."), user("next")])).toBeUndefined()
    resetTurnProvenanceForTests()
    restoreTurnProvenance(SESSION, { conversationId: CONVERSATION, toolCallIds: [], text: "done", textWithReasoning: "done" })
    expect(detect([user("one"), assistantText("done"), user("two"), assistantText("done"), user("next")])).toBeUndefined()
  })
})

describe("foreign-history rebase", () => {
  it("replays every tool result as host observations", () => {
    const history = extractPromptHistory([
      { role: "user", content: [{ type: "text", text: "fix it" }] },
      assistantToolCall("call_theirs", "Reading"),
      {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: "call_theirs",
          toolName: "read",
          output: { type: "text", value: "file body" },
        }],
      },
      assistantText("Fixed"),
      { role: "user", content: [{ type: "text", text: "next" }] },
    ], { toolResults: "all" })
    const text = history.map((message) => message.content).join("\n")
    expect(text).toContain("file body")
    expect(text).toContain("Fixed")
    expect(history.some((message) => message.role === "assistant" && message.content.includes("file body")))
      .toBe(false)
  })

  it("checks only routes with a measured silent cutoff, like Cursor CLI elsewhere", () => {
    const unmeasured = anyUnmeasuredId()
    const measured = anyMeasuredId()
    const huge = [{ role: "user" as const, content: "x".repeat(4_000_000) }]
    expect(measuredContextBudget(unmeasured)).toBeUndefined()
    expect(() => assertMeasuredContextFits({ cursorModelId: unmeasured, history: huge, systemPrompt: "s", userText: "next" }))
      .not.toThrow()
    expect(measuredContextBudget(measured)).toBe(measuredBudget(measured))
    expect(() => assertMeasuredContextFits({
      cursorModelId: measured, history: [{ role: "user", content: "x".repeat(measuredFitChars(measured)) }], systemPrompt: "s", userText: "next",
    })).not.toThrow()
  })

  it("raises a host-recognised context overflow for a seed over a measured route's budget", () => {
    let thrown: unknown
    const measured = anyMeasuredId()
    try {
      assertMeasuredContextFits({
        cursorModelId: measured,
        history: [{ role: "user", content: measuredFiller(measured) }],
        systemPrompt: undefined,
        userText: "next",
      })
    } catch (error) {
      thrown = error
    }
    expect(APICallError.isInstance(thrown)).toBe(true)
    expect((thrown as APICallError).statusCode).toBe(413)
    expect((thrown as APICallError).message).toMatch(/^prompt is too long/i)
    expect((thrown as APICallError).responseBody).toBe(
      JSON.stringify({ error: { message: (thrown as APICallError).message } }),
    )
  })

  it("trims an import to the newest messages that fit and says how many it left out", () => {
    const measured = anyMeasuredId()
    const unmeasured = anyUnmeasuredId()
    const history = Array.from({ length: 10 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant",
      content: `m${i} ${"y".repeat(charsForTokens(Math.ceil(measuredBudget(measured) / 4)))}` }))
    const trimmed = trimHistoryToMeasuredContext(measured, history, 100)
    expect(trimmed[0]!.content).toMatch(new RegExp(`^\\[\\d+ earlier message\\(s\\) omitted: over ${measured.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'s measured context\\]$`))
    expect(trimmed.at(-1)).toEqual(history.at(-1))
    expect(trimmed.length).toBeLessThan(history.length)
    expect(trimHistoryToMeasuredContext(unmeasured, history, 100)).toEqual(history)
  })
})

describe("provenance through a Cursor Run", () => {
  const roots: string[] = []

  beforeEach(() => {
    resetTurnProvenanceForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    resetCheckpointsForTests()
    resetConversationBlobsForTests()
    resetFrozenRequestContextsForTests()
    resetTurnStateForTests()
  })

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  function textTurnSession(root: string, text: string): CursorSession {
    const payloads = [
      encodeMessage("AgentServerMessage", { interaction_update: { text_delta: { text } } }),
      encodeMessage("AgentServerMessage", { conversation_checkpoint_update: Uint8Array.from([1, 2, 3]) }),
      encodeMessage("AgentServerMessage", {
        interaction_update: { turn_ended: { input_tokens: 3, output_tokens: 1 } },
      }),
    ]
    let index = 0
    const frames: AsyncIterator<Frame> = {
      next: async () => index < payloads.length
        ? { done: false, value: { flags: 0, payload: payloads[index++]! } }
        : { done: true, value: undefined },
    }
    return {
      sessionId: "provenance-run",
      conversationId: CONVERSATION,
      cacheDir: root,
      openCodeSessionId: SESSION,
      cacheDiagnostics: {
        sessionKey: SESSION,
        conversationId: CONVERSATION,
        modelId: "gpt-5",
        startedWithCheckpoint: false,
        requestContextReused: false,
        requestContextHash: "hash",
        checkpointUpdates: 0,
        tokenDetailUpdates: 0,
        pumpPasses: 0,
        stepStarts: 0,
        stepCompletes: 0,
        displayToolCalls: 0,
        execRequests: 0,
      },
      stream: {
        write() {},
        end() {},
        destroy() {},
        frames: () => ({ [Symbol.asyncIterator]: () => frames }),
        isClosed: () => false,
        onTerminal: () => () => {},
      },
      frames,
      pending: new Map(),
      displayToolCalls: new Map(),
      nextBridgedExecId: 900_000,
      blobs: new Map(),
      toolDescriptors: [],
      requestContext: { rules_info_complete: true },
      allowTools: true,
      usageEstimate: { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0 },
      pumpActive: true,
      heartbeat: null,
      billing: { key: "run:test", prefixTokens: 0 },
    } as unknown as CursorSession
  }

  it("records streamed text and restores it after a restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cursor-provenance-"))
    roots.push(root)
    restoreConversationBinding(SESSION, CONVERSATION)
    const session = textTurnSession(root, "Cursor wrote this")
    await pump(session, {
      enqueue() {},
      error(error: unknown) { throw error },
    } as unknown as ReadableStreamDefaultController<any>, { textId: "text", reasoningId: "reasoning" })

    expect(detect(promptEndingWith(assistantText("Cursor wrote this")))).toBeUndefined()
    expect(detect(promptEndingWith(assistantText("Somebody else")))).toBe("foreign-assistant")
    expect((await getPersistedConversation(root, SESSION))?.turnProvenance).toBeDefined()

    // Simulate a host restart: drop all in-memory state, then hydrate.
    resetTurnProvenanceForTests()
    resetConversationPersistenceForTests()
    resetConversationBindingsForTests()
    expect(detect(promptEndingWith(assistantText("Somebody else")))).toBeUndefined()
    await hydrateConversationState(root, SESSION)
    expect(detect(promptEndingWith(assistantText("Cursor wrote this")))).toBeUndefined()
    expect(detect(promptEndingWith(assistantText("Somebody else")))).toBe("foreign-assistant")

    // Only the provenance entry evicted while the binding stays in memory.
    resetTurnProvenanceForTests()
    await hydrateTurnProvenance(root, SESSION)
    expect(detect(promptEndingWith(assistantText("Somebody else")))).toBe("foreign-assistant")
  })
})
