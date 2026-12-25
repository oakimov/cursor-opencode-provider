import "../test/node-tmpdir.mjs"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import http2 from "node:http2"
import net from "node:net"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

// Own the simulated peer. The subject still opens, pumps, retries and adopts
// its real Runs. Helper isolation is judged from the requests Cursor receives
// and from the conversation the parent keeps.
const ORIGIN = "https://agentn.review-helper.cursor.sh"
const SESSION = "ses_review_helper_parent"
const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]
const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
const tool = (name) => ({ type: "function", name, inputSchema: { type: "object" } })
const parentTools = [tool("bash"), tool("read")]
const checkpoint = (n) => Uint8Array.from([0x2a, 5, 8, 42, 16, n])
const subject = resolve(process.argv[2] ?? process.cwd())
const load = (name) => import(pathToFileURL(join(subject, "dist", `${name}.js`)).href)
let failed = false

async function check(name, run) {
  try {
    await run()
    console.log(`HELPER_ISOLATION_CONTRACT=${name}:passed`)
  } catch (error) {
    failed = true
    console.error(`HELPER_ISOLATION_CONTRACT=${name}:failed ${error instanceof Error ? error.message : String(error)}`)
  }
}

function seedText(action) {
  const parts = (action?.prepend_user_messages ?? []).map((part) => part.text ?? "")
  return [...parts, action?.user_message?.text ?? ""].join("\n\n")
}

function frame(payload, flags = 0) {
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

async function checkHelperIsolation() {
  const [{ createCursor }, language, transport, messages, framing, sessions, bind, paths, persistence] =
    await Promise.all([
      load("index"), load("language-model"), load("transport/connect"),
      load("protocol/messages"), load("protocol/framing"), load("session"),
      load("protocol/conversation-bind"), load("context/paths"), load("protocol/conversation-persistence"),
    ])

  const savedProxy = Object.fromEntries(PROXY_KEYS.map((key) => [key, process.env[key]]))
  for (const key of PROXY_KEYS) delete process.env[key]

  let receive = () => false
  const runs = []
  const server = http2.createServer()
  server.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
    stream.on("error", () => {})
    let pending = Buffer.alloc(0)
    let run
    stream.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const message = messages.decodeMessage("AgentClientMessage", framing.decodeFramePayload({
          flags: pending[0], payload: pending.subarray(5, 5 + length),
        }))
        pending = pending.subarray(5 + length)
        const send = (value) => { stream.write(frame(messages.encodeMessage("AgentServerMessage", value))) }
        if (message.run_request) {
          run = { request: message.run_request, index: runs.length, stream, send }
          runs.push(run)
        }
        if (run && receive(run, message, stream)) continue
        if (run && run.index > 0 && message.run_request) {
          run.send({ interaction_update: { text_delta: { text: "A title" } } })
          run.send({ interaction_update: { turn_ended: {} } })
          stream.end()
        }
      }
    })
  })
  await new Promise((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolveListen)
  })
  const port = server.address().port
  transport.routeHttp2ConnectionsForTests(() => net.connect(port, "127.0.0.1"))

  const refuse = (stream) => {
    stream.end(frame(Buffer.from(JSON.stringify({ error: { code: "unavailable", message: "try again" } })), 2))
  }
  const parentHold = (run, message, stream) => {
    if (message.run_request) {
      run.send({ conversation_checkpoint_update: checkpoint(11) })
      run.send({ exec_server_message: { id: 1, shell_args: { command: "make", tool_call_id: "call-make" } } })
      return true
    }
    if (message.exec_client_message) {
      run.send({ interaction_update: { tool_call_completed: {
        call_id: "call-make", tool_call: { shell_tool_call: { args: { command: "make" } } },
      } } })
      run.send({ interaction_update: { text_delta: { text: "Built." } } })
      run.send({ conversation_checkpoint_update: checkpoint(12) })
      run.send({ interaction_update: { turn_ended: {} } })
      stream.end()
      return true
    }
    return false
  }
  const titleAnswer = (run, message, stream, text = "A title") => {
    if (!message.run_request) return false
    run.send({ interaction_update: { text_delta: { text } } })
    run.send({ conversation_checkpoint_update: checkpoint(22) })
    run.send({ interaction_update: { turn_ended: {} } })
    stream.end()
    return true
  }

  async function scenario(name, runScenario) {
    await check(name, async () => {
      const root = await mkdtemp(join(tmpdir(), "helper-isolation-contract-"))
      const previousCache = paths.getHostCacheDirOverride()
      const abort = new AbortController()
      const env = {
        CURSOR_CLIENT_VERSION: "cli-review-fixture",
        CURSOR_PROVIDER_DEBUG: "0",
        CURSOR_ENDLESS_RETRIES: undefined,
        PATH: process.env.PATH,
      }
      const saved = new Map(Object.keys(env).map((key) => [key, process.env[key]]))
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      const realFetch = globalThis.fetch
      const networkAttempts = []
      globalThis.fetch = () => {
        networkAttempts.push("fetch")
        throw new Error("unexpected external fetch")
      }
      const collect = async (stream) => {
        const parts = []
        for await (const part of stream) {
          if (part.type === "error") throw part.error
          parts.push(part)
        }
        return parts
      }
      const textOf = (parts) => parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")
      const callOf = (parts) => parts.find((part) => part.type === "tool-call")?.toolCallId
      const withResult = (prompt, toolCallId, value) => [...prompt,
        { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value } }] }]
      const read = async (prompt, { tools = parentTools, retry, getAccessToken, generate = false, toolChoice } = {}) => {
        const model = createCursor({
          name: "cursor", agentBaseURL: ORIGIN, workspaceRoot: root, cacheDir: root,
          getAccessToken: getAccessToken ?? (async () => "review-fixture-token"),
          retry: { baseDelayMs: 1, maxDelayMs: 1, ...retry },
        }).languageModel("composer-2.5")
        const options = {
          prompt,
          headers: { "x-opencode-session-id": SESSION },
          abortSignal: abort.signal,
          tools,
          ...(toolChoice ? { toolChoice } : {}),
        }
        if (generate) return model.doGenerate(options)
        const { stream } = await model.doStream(options)
        return collect(stream)
      }
      let timer, running
      runs.length = 0
      receive = () => false
      try {
        if (process.platform === "darwin") {
          const bin = join(root, "bin")
          await mkdir(bin)
          await writeFile(join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
          await writeFile(join(bin, "ioreg"), '#!/bin/sh\nprintf \'IOPlatformUUID = "review-fixture"\\n\'\n', { mode: 0o755 })
          process.env.PATH = bin + delimiter + (env.PATH ?? "")
        }
        paths.setHostCacheDirOverride(root)
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            abort.abort()
            reject(new Error("helper isolation scenario exceeded its deadline"))
          }, 8000)
        })
        running = runScenario({
          root, runs, read, textOf, callOf, withResult, refuse, parentHold, titleAnswer,
          receive: (next) => { receive = next },
          conversation: () => bind.boundConversationId(SESSION),
        })
        await Promise.race([running, deadline])
        assert.deepEqual(networkAttempts, [], "helper isolation probe attempted external networking")
      } finally {
        clearTimeout(timer)
        abort.abort()
        sessions.sessionManager.dispose()
        transport.closeCachedHttp2SessionsForTests()
        await running?.catch(() => undefined)
        await language.settleRunSavesForTests()
        await persistence.waitForConversationMaintenanceForTests(root)
        language.resetTurnStateForTests()
        bind.resetConversationBindingsForTests()
        paths.setHostCacheDirOverride(previousCache)
        globalThis.fetch = realFetch
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        await rm(root, { recursive: true, force: true })
      }
    })
  }

  try {
    await scenario("title-retry-keeps-parent", async ({ runs, read, textOf, callOf, withResult, receive, conversation, refuse, parentHold, titleAnswer }) => {
      receive((run, message, stream) => {
        if (run.index === 0) return parentHold(run, message, stream)
        if (run.index === 1 && message.run_request) { refuse(stream); return true }
        if (run.index === 2) return titleAnswer(run, message, stream)
        return false
      })
      const prompt = [user("Run make")]
      const call = callOf(await read(prompt))
      assert.equal(textOf(await read([user("Name this session")], { tools: [] })), "A title")
      assert.equal(runs.length, 3)
      assert.equal(conversation(), runs[0].request.conversation_id)
      assert.notEqual(runs[1].request.conversation_id, runs[0].request.conversation_id)
      assert.notEqual(runs[2].request.conversation_id, runs[0].request.conversation_id)
      assert.equal(runs[1].request.action.resume_action, undefined)
      assert.equal(runs[2].request.action.resume_action, undefined)
      assert.equal(seedText(runs[2].request.action.user_message_action), seedText(runs[1].request.action.user_message_action))
      assert.equal(textOf(await read(withResult(prompt, call, "ok"))), "Built.")
    })

    await scenario("reduced-catalog-retry-isolated", async ({ runs, read, textOf, callOf, withResult, receive, conversation, refuse, parentHold }) => {
      receive((run, message, stream) => {
        if (run.index === 0) return parentHold(run, message, stream)
        if (run.index === 1 && message.run_request) { refuse(stream); return true }
        return false
      })
      const prompt = [user("Run make")]
      const call = callOf(await read(prompt))
      assert.equal(textOf(await read([user("Check the docs")], { tools: [tool("read")] })), "A title")
      assert.equal(conversation(), runs[0].request.conversation_id)
      assert.equal(seedText(runs[2].request.action.user_message_action), "Check the docs")
      assert.equal(textOf(await read(withResult(prompt, call, "ok"))), "Built.")
    })

    await scenario("parent-finishes-during-lookup", async ({ runs, read, textOf, callOf, withResult, receive, conversation, refuse, parentHold }) => {
      receive((run, message, stream) => {
        if (run.index === 0) return parentHold(run, message, stream)
        if (run.index === 1 && message.run_request) { refuse(stream); return true }
        return false
      })
      const prompt = [user("Run make")]
      const call = callOf(await read(prompt))
      let finished = false
      const answer = await read([user("Check the docs")], {
        tools: [tool("read")],
        generate: true,
        getAccessToken: async () => {
          if (!finished) {
            assert.equal(textOf(await read(withResult(prompt, call, "ok"))), "Built.")
            finished = true
          }
          return "review-fixture-token"
        },
      })
      assert.ok(answer.content.some((part) => part.type === "text" && part.text === "A title"))
      assert.notEqual(runs[1].request.conversation_id, runs[0].request.conversation_id)
      assert.equal(seedText(runs[2].request.action.user_message_action), "Check the docs")
      assert.equal(conversation(), runs[0].request.conversation_id)
    })

    await scenario("late-helper-result-isolated", async ({ runs, read, textOf, callOf, withResult, receive, conversation, parentHold }) => {
      receive((run, message, stream) => {
        if (run.index === 0) return parentHold(run, message, stream)
        if (run.index !== 1) return false
        if (message.run_request) {
          run.send({ exec_server_message: { id: 2, shell_args: { command: "make", tool_call_id: "helper-call" } } })
          return true
        }
        return true
      })
      const prompt = [user("Run make")]
      const call = callOf(await read(prompt))
      const helper = [user("Check the docs")]
      const helperCall = callOf(await read(helper, { tools: [tool("bash")] }))
      const parentId = runs[0].request.conversation_id
      // Disconnect the helper before its result arrives. A still-open helper
      // Run, or a busy parent, would isolate the late result without the
      // side-run tombstone.
      for (const held of sessions.sessionManager.openSessionsStoppedWith(SESSION)) {
        if (held.conversationId !== parentId) sessions.sessionManager.close(held, "remote-error")
      }
      assert.equal(textOf(await read(withResult(prompt, call, "ok"))), "Built.")
      assert.equal(textOf(await read(withResult(helper, helperCall, "helper output"), { tools: [tool("bash")] })), "A title")
      assert.match(seedText(runs[2].request.action.user_message_action), /helper output/)
      assert.equal(conversation(), parentId)
      assert.notEqual(runs[2].request.conversation_id, parentId)
    })

    await scenario("helper-retry-budget-separate", async ({ runs, read, textOf, callOf, withResult, receive, refuse, parentHold, titleAnswer }) => {
      receive((run, message, stream) => {
        if (run.index === 1) return parentHold(run, message, stream)
        if ((run.index === 0 || run.index === 2) && message.run_request) { refuse(stream); return true }
        if (run.index === 3) return titleAnswer(run, message, stream)
        return false
      })
      const prompt = [user("Run make")]
      const call = callOf(await read(prompt, { retry: { maxAttempts: 2 } }))
      assert.equal(textOf(await read([{ role: "system", content: "Name the session" }, ...prompt], {
        tools: [], retry: { maxAttempts: 2 },
      })), "A title")
      assert.equal(runs.length, 4)
      assert.equal(textOf(await read(withResult(prompt, call, "ok"))), "Built.")
    })

    await scenario("summary-retry-same-seed", async ({ runs, read, receive, refuse }) => {
      receive((run, message, stream) => {
        if (run.index === 0 && message.run_request) { refuse(stream); return true }
        return false
      })
      const history = withResultPlaceholder([user("Run make")], "previous", "old tool output")
      await read([...history, user("Summarize this session")], { tools: [] })
      const first = seedText(runs[0].request.action.user_message_action)
      assert.match(first, /Summarize this session/)
      assert.doesNotMatch(first, /old tool output/)
      assert.equal(seedText(runs[1].request.action.user_message_action), first)
    })

    await scenario("undrained-summary-keeps-result", async ({ runs, read, callOf, withResult, receive, conversation, refuse, parentHold }) => {
      receive((run, message, stream) => {
        if (run.index === 0) {
          if (message.run_request) return parentHold(run, message, stream)
          if (message.exec_client_message) {
            run.send({ interaction_update: { text_delta: { text: "Still running" } } })
            return true
          }
          if (message.conversation_action) { stream.end(); return true }
          return true
        }
        if (run.index === 1 && message.run_request) { refuse(stream); return true }
        return false
      })
      const prompt = [user("Run make")]
      const call = callOf(await read(prompt))
      await read([...withResult(prompt, call, "build output"), user("Summarize the result")], { tools: [] })
      const summary = seedText(runs[1].request.action.user_message_action)
      assert.match(summary, /build output/)
      assert.equal(seedText(runs[2].request.action.user_message_action), summary)
      assert.equal(conversation(), runs[0].request.conversation_id)
    })

    await scenario("title-does-not-restore-parent-budget", async ({ runs, read, textOf, callOf, withResult, receive, refuse, parentHold }) => {
      receive((run, message, stream) => {
        if (run.index === 0 && message.run_request) { refuse(stream); return true }
        if (run.index === 1 && message.run_request) return parentHold(run, message, stream)
        if (run.index === 1 && message.exec_client_message) { refuse(stream); return true }
        return run.index <= 1
      })
      const prompt = [user("Run make")]
      const call = callOf(await read(prompt, { retry: { maxAttempts: 2 } }))
      assert.equal(textOf(await read([{ role: "system", content: "Name the session" }, ...prompt], { tools: [] })), "A title")
      await assert.rejects(
        () => read(withResult(prompt, call, "ok"), { retry: { maxAttempts: 2 }, toolChoice: { type: "none" } }),
        /failed after 2 attempts/,
      )
      assert.equal(runs.length, 3)
    })
  } finally {
    transport.routeHttp2ConnectionsForTests()
    transport.closeCachedHttp2SessionsForTests()
    await new Promise((resolveClose) => server.close(() => resolveClose()))
    for (const key of PROXY_KEYS) {
      if (savedProxy[key] === undefined) delete process.env[key]
      else process.env[key] = savedProxy[key]
    }
  }
}

function withResultPlaceholder(prompt, toolCallId, value) {
  return [...prompt,
    { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "bash", input: { command: "make" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "bash", output: { type: "text", value } }] }]
}

await checkHelperIsolation()
console.log(`REVIEW_CONTRACT_COMPLETE=HELPER_ISOLATION_CONTRACTS:${failed ? "failed" : "passed"}`)
process.exitCode = failed ? 1 : 0
