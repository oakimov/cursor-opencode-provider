// The review wrapper observes the original protobuf bytes, independently of
// the subject's optional-field decoder. Never record thinking or reply bodies.
import { createHash, randomBytes } from "node:crypto"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const note = "Checking the sample."

// scripts/live-question.py normalizes host text the same way.
const normalize = body => body.replace(/[\t\n\v\f\r ]+/g, " ").replace(/^ | $/g, "")

export function digest(body) {
  return createHash("sha256").update(normalize(body)).digest("hex").slice(0, 16)
}

// The digest and the normalized length in code points, as Python counts it.
export function fingerprint(body) {
  return digest(body) + " " + [...normalize(body)].length
}

// Read the completion independently of the subject schema. A malformed
// optional bool is neither evidence of promotion nor an absent marker.
function completionKind(bytes, fields) {
  const updates = fields(bytes)?.filter(field => field.fn === 1)
  const blocks = updates?.[0]?.bytes && fields(updates[0].bytes)?.filter(field => field.fn === 5)
  if (!blocks?.length) return undefined
  const flags = blocks[0].bytes && fields(blocks[0].bytes)?.filter(field => field.fn === 2)
  if (updates.length !== 1 || blocks.length !== 1 || !flags || flags.length > 1) return "invalid"
  if (!flags.length) return "unmarked"
  return flags[0].varint === 1n ? "marked" : flags[0].varint === 0n ? "negative" : "invalid"
}

// onBlock(kind, body) receives each completed thinking block ("marked",
// "unmarked" or "negative"), each nonblank text run ("text") and each
// question in wire order: "question" with body "ask" for Cursor's AskQuestion,
// "tool" for a direct call to the host's question tool.
export function observeBlocks(type, fields, onBlock) {
  type.setup()
  const decode = type.decode
  let thinking = ""
  let text = ""
  const flush = () => {
    if (text.trim()) onBlock("text", text)
    text = ""
  }
  type.decode = function (bytes, ...rest) {
    const message = decode.call(this, bytes, ...rest)
    const update = message.interaction_update
    if (!update) {
      const exec = message.exec_server_message
      if (message.interaction_query || (exec && !exec.request_context_args && !exec.mcp_state_exec_args &&
          !exec.force_background_shell_args && !exec.force_background_subagent_args)) {
        flush()
        thinking = ""
      }
      if (message.interaction_query?.ask_question_interaction_query) onBlock("question", "ask")
      else if (exec?.mcp_args?.tool_name === "question" ||
               (!exec?.mcp_args?.tool_name && exec?.mcp_args?.name === "opencode-question")) onBlock("question", "tool")
      return message
    }
    // A subject built before ThinkingCompletedUpdate existed decodes it as an empty update.
    const completion = update.thinking_delta || update.text_delta ? undefined : completionKind(bytes, fields)
    if (update.thinking_delta) {
      flush()
      thinking += update.thinking_delta.text
    } else if (update.text_delta) {
      thinking = ""
      text += update.text_delta.text
    } else if (update.thinking_completed || completion) {
      onBlock(completion ?? "invalid", thinking)
      thinking = ""
    } else if (update.partial_tool_call || update.tool_call_started || update.turn_ended || update.step_completed) {
      flush()
      thinking = ""
    }
    return message
  }
}

export function observe(type, fields, record) {
  observeBlocks(type, fields, (kind, body) => {
    const mine = body?.trim() === note
    if (kind === "invalid") record(kind)
    else if (kind === "text") {
      if (mine) record(kind)
    } else if (kind !== "question") record(mine ? kind : "other-" + kind)
  })
}

// The question eval records every block as its kind, digest and length.
export function instrument(config, major, tree, evidence, question = false) {
  const wrapper = join(config, major === "2" ? "plugins/cursor/index.js" : "cursor-review.mjs")
  const url = name => JSON.stringify(pathToFileURL(join(tree, "dist/protocol", name)).href)
  const target = JSON.stringify(evidence)
  const call = question
    ? `observeBlocks(type, readAllFieldsStrict, (kind, body) =>
  appendFileSync(${target}, kind + " " + (kind === "question" ? body : fingerprint(body)) + "\\n"))`
    : `observe(type, readAllFieldsStrict, kind => appendFileSync(${target}, kind + "\\n"))`
  appendFileSync(wrapper, `
import { fingerprint, observe, observeBlocks } from ${JSON.stringify(import.meta.url)}
import { getMessageTypes } from ${url("messages.js")}
import { readAllFieldsStrict } from ${url("struct.js")}
import { appendFileSync } from "node:fs"
const type = getMessageTypes().lookupType("AgentServerMessage")
${call}
`)
}

function prepare(config, workspace, major, tree, evidence) {
  const sample = join(workspace, "sample.txt")
  writeFileSync(sample, randomBytes(8).toString("hex") + "\n")
  const file = join(config, "opencode.json")
  const settings = JSON.parse(readFileSync(file, "utf8"))
  // 1.x matches paths relative to "/" in a workspace without a VCS root.
  settings.permission = {
    "*": "deny",
    read: { "*": "deny", "sample.txt": "allow", [sample]: "allow", [sample.slice(1)]: "allow" },
  }
  writeFileSync(file, JSON.stringify(settings, null, 2))
  instrument(config, major, tree, evidence)
  console.log([
    "Decide which artifact is eligible. A valid artifact has two approvals, a passing test and no veto.",
    "The release has three approvals, a passing test and a veto. The sample has two approvals, a passing test and no veto.",
    'Before using tools, give one progress update. Say "Checking the sample." or "Checking the release.", whichever applies.',
    "Use read once on the eligible file (sample.txt or release.txt), then reply with its contents only. Do nothing else.",
  ].join(" "))
}

export function grade(events, wire, answer) {
  const parts = events.filter(event => event.type === "text" || event.type === "tool_use")
  const [before, read, after] = parts.map(event => event.part)
  const sources = wire.filter(kind => !kind.startsWith("other-"))
  if (events.some(event => event.type === "error") || parts.length !== 3 ||
      parts.map(event => event.type).join(",") !== "text,tool_use,text" ||
      before?.type !== "text" || before.text?.trim() !== note ||
      read?.type !== "tool" || read.tool !== "read" || read.state?.status !== "completed" ||
      after?.type !== "text" || after.text?.trim() !== answer) return "failed"
  if (sources.length !== 1) return "inconclusive"
  if (sources[0] === "negative") return "failed"
  if (sources[0] === "marked") return "marked"
  if (sources[0] === "unmarked") return "fallback"
  return sources[0] === "text" ? "text-control" : "inconclusive"
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [action, ...args] = process.argv.slice(2)
  if (action === "prepare") prepare(...args)
  else if (action === "instrument-question") instrument(...args.slice(0, 4), true)
  else if (action === "score") {
    const [stdout, evidence, sample, status] = args
    const lines = path => readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean)
    const events = lines(stdout).flatMap(line => {
      try {
        const event = JSON.parse(line)
        return typeof event?.type === "string" ? [event] : []
      } catch { return [] }
    })
    const wire = lines(evidence).map(kind =>
      /^(text|(other-)?(unmarked|marked|negative))$/.test(kind) ? kind : "invalid")
    const answer = readFileSync(sample, "utf8").trim()
    const result = status === "0" ? grade(events, wire, answer) : "failed"
    const shape = events.map(({type, part}) => {
      if (type === "text") return part?.text?.trim() === note ? "note" :
        part?.text?.trim() === answer ? "answer" : "other-text"
      if (type === "tool_use") return (part?.tool === "read" ? "read" : "other-tool") +
        (part?.state?.status === "completed" ? "-ok" :
          /denied|permission|reject/i.test(part?.state?.error) ? "-denied" :
          /missing|not found|ENOENT/i.test(part?.state?.error) ? "-missing" : "-failed")
      return type === "error" ? "error" : ""
    }).filter(Boolean)
    console.log("NARRATION_EVAL=" + result + " wire=" + wire.join(",") + " host=" + shape.join(",") + " exit=" + status)
    // The host sequence already matched. A missing or ambiguous wire source
    // leaves promotion unverified and the live run continues.
    if (result === "failed") process.exitCode = 1
  } else process.exitCode = 2
}
