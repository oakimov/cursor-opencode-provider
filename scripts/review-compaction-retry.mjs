import "../test/node-tmpdir.mjs"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import http2 from "node:http2"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

// Own the simulated peer. The subject still opens, pumps, retries and adopts
// its real Runs. No sockets or credentials are needed inside the review boundary.
const ORIGIN = "https://agentn.review-compaction.cursor.sh"
const ACK = "The earlier turns above are this session's conversation so far, imported from OpenCode. Reply only: OK"
const SUMMARY = "The earlier build succeeded. The remaining work is to check the reports and record the results before continuing the next task."
const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }] })
const tools = [{ type: "function", name: "bash", inputSchema: { type: "object" } }]
const checkpoint = (n) => Uint8Array.from([0x2a, 5, 8, 42, 16, 0x80, n])
const text = (parts) => parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")
const finish = (parts) => parts.find((part) => part.type === "finish")
const subject = resolve(process.argv[2] ?? process.cwd())
const load = (name) => import(pathToFileURL(join(subject, "dist", `${name}.js`)).href)
let failed = false

async function check(name, run) {
  try {
    await run()
    console.log(`COMPACTION_RETRY_CONTRACT=${name}:passed`)
  } catch (error) {
    failed = true
    console.error(`COMPACTION_RETRY_CONTRACT=${name}:failed ${error instanceof Error ? error.message : String(error)}`)
  }
}

function peer({ decodeMessage, encodeMessage }, { decodeFramePayload, encodeFrame }, receive) {
  const streams = new Set()
  const runs = []
  const connection = Object.assign(new EventEmitter(), {
    closed: false,
    destroyed: false,
    ref() {},
    unref() {},
    ping(callback) { callback(null); return true },
    close() { this.destroy() },
    destroy() {
      if (this.destroyed) return
      this.destroyed = true
      for (const stream of streams) stream.close()
      this.emit("close")
    },
    request(headers) {
      assert.equal(headers[":path"], "/agent.v1.AgentService/Run")
      let run
      const stream = Object.assign(new EventEmitter(), {
        closed: false,
        write(bytes) {
          const message = decodeMessage("AgentClientMessage", decodeFramePayload({
            flags: bytes[0], payload: bytes.subarray(5),
          }))
          if (message.run_request) {
            stream.emit("response", { ":status": 200 })
            run = {
              request: message.run_request,
              index: runs.length,
              closed: new Promise((resolve) => stream.once("close", resolve)),
              send: (value) => stream.emit("data", encodeFrame(0, encodeMessage("AgentServerMessage", value))),
              fail: (retryAfter) => {
                const payload = Buffer.from(JSON.stringify({ error: { code: "unavailable", retryAfter } }))
                stream.emit("data", encodeFrame(2, payload))
                stream.emit("end")
              },
            }
            runs.push(run)
          }
          if (run) receive(run, message)
          return true
        },
        end() { this.close() },
        close() {
          if (this.closed) return
          this.closed = true
          streams.delete(this)
          this.emit("close")
        },
        destroy() { this.close() },
      })
      streams.add(stream)
      return stream
    },
  })
  return { connection, runs }
}

async function checkCompactionRetries() {
  const [{ createCursor }, language, transport, messages, framing, sessions, shared, interrupts, paths, persistence, plugin] =
    await Promise.all([
      load("index"), load("language-model"), load("transport/connect"),
      load("protocol/messages"), load("protocol/framing"), load("session"),
      load("shared"), load("host-interrupt"), load("context/paths"), load("protocol/conversation-persistence"),
      load("plugin"),
    ])

  const acknowledge = (run, bytes = checkpoint(run.index + 1), counters = {}) => {
    run.send({ conversation_checkpoint_update: bytes })
    run.send({ interaction_update: { turn_ended: counters } })
  }
  const answer = (run, message) => {
    if (!message.run_request) return
    if (run.request.action.summarize_action) run.send({ interaction_update: { summary: { summary: SUMMARY } } })
    acknowledge(run)
  }
  const occupied = messages.encodeMessage("ConversationStateStructure", {
    token_details: { used_tokens: 1000, max_tokens: 200_000 },
  })

  async function scenario(name, runScenario) {
    await check(name, async () => {
      const sessionKey = `review-compaction-${name}`
      const root = await mkdtemp(join(tmpdir(), "compaction-retry-contract-"))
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
      const realConnect = http2.connect
      const realFetch = globalThis.fetch
      const networkAttempts = []
      const denyNetwork = (operation) => () => {
        networkAttempts.push(operation)
        throw new Error(`unexpected external ${operation}`)
      }
      http2.connect = denyNetwork("HTTP/2 connection")
      globalThis.fetch = denyNetwork("fetch")
      let receive = answer
      const { connection, runs } = peer(messages, framing, (run, message) => receive(run, message))
      const read = async (prompt, { classic = false, compact = true, rewrite = false, inPlace = false, host = {}, retry, getAccessToken } = {}) => {
        const model = createCursor({
          name: "cursor", agentBaseURL: ORIGIN, workspaceRoot: root, cacheDir: root,
          getAccessToken: getAccessToken ?? (async () => "review-fixture-token"),
          retry: { baseDelayMs: 1, ...retry },
        }).languageModel("composer-2.5")
        const { stream } = await model.doStream({
          prompt,
          headers: { "x-opencode-session-id": sessionKey },
          abortSignal: abort.signal,
          tools: compact ? [] : tools,
          providerOptions: { cursor: {
            ...(compact ? { [shared.CURSOR_COMPACTION_OPTION]: true } : {}),
            ...(compact && !classic ? { [shared.CURSOR_COMPACTION_HOOK_OPTION]: "hook" } : {}),
            ...(inPlace && classic ? { [shared.CURSOR_COMPACTION_LATEST_ANSWER_OPTION]: "cursor" } : {}),
            ...(rewrite ? { [shared.CURSOR_HISTORY_REWRITE_OPTION]: true } : {}),
            ...host,
          } },
        })
        const parts = []
        for await (const part of stream) {
          // Both OpenCode majors fail the step on an error part.
          if (part.type === "error") throw part.error
          parts.push(part)
        }
        return parts
      }
      let timer, running
      try {
        if (process.platform === "darwin") {
          const bin = join(root, "bin")
          await mkdir(bin)
          // The synthetic workspace has no repository. Apple's Git launcher
          // otherwise leaves its developer-tool cache in the guarded TMPDIR.
          await writeFile(join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
          await writeFile(join(bin, "ioreg"), '#!/bin/sh\nprintf \'IOPlatformUUID = "review-fixture"\\n\'\n', { mode: 0o755 })
          process.env.PATH = bin + delimiter + (env.PATH ?? "")
        }
        transport.cacheHttp2SessionForTests(ORIGIN, connection)
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            abort.abort()
            reject(new Error("compaction scenario exceeded its deadline"))
          }, 4000)
        })
        running = runScenario({ sessionKey, root, runs, read, receive: (next) => { receive = next } })
        await Promise.race([running, deadline])
        assert.deepEqual(networkAttempts, [], "compaction probe attempted external networking")
      } finally {
        clearTimeout(timer)
        abort.abort()
        sessions.sessionManager.dispose()
        transport.closeCachedHttp2SessionsForTests()
        await running?.catch(() => undefined)
        await language.settleRunSavesForTests()
        await persistence.waitForConversationMaintenanceForTests(root)
        paths.setHostCacheDirOverride(previousCache)
        http2.connect = realConnect
        globalThis.fetch = realFetch
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        await rm(root, { recursive: true, force: true })
      }
    })
  }

  await scenario("opencode2-foreground-hook", async ({ sessionKey, root, runs, read }) => {
    await read([user("Check the build")], { compact: false })
    const { default: plugin } = await load("plugin-opencode2")
    const providerID = shared.CURSOR_PROVIDER_ID
    const model = {
      providerID, id: "composer-long", modelID: "composer-2.5",
      settings: { reasoningEffort: "low" },
      variants: [{ id: "high", settings: { reasoningEffort: "high", maxMode: true } }],
    }
    const hooks = new Map()
    const registration = async () => ({ dispose: async () => {} })
    const hook = async (name, callback) => {
      hooks.set(name, callback)
      return registration()
    }
    let connected = false
    const cleanup = await plugin.setup({
      location: { directory: root },
      event: { subscribe() {} },
      aisdk: { hook },
      integration: {
        transform: registration,
        reload: async () => {},
        connection: {
          active: async () => connected ? { type: "credential", id: "review", label: "Cursor" } : undefined,
          resolve: async () => ({ type: "key", key: "review-fixture-token" }),
        },
      },
      provider: {
        transform: registration,
        reload: async () => {},
        get: async () => ({ data: { settings: { agentBaseURL: ORIGIN, cacheDir: root } } }),
      },
      model: { list: async () => ({ data: [model] }) },
      tool: { transform: registration, hook: registration },
      session: {
        hook,
        get: async () => ({ id: sessionKey, location: { directory: root } }),
      },
    })
    try {
      connected = true
      await hooks.get("language")({
        model: { ...model, variant: "default" },
        language: { doStream: async () => { throw new Error("stale language model") } },
      })
      const event = {
        sessionID: sessionKey,
        agent: "compaction",
        model: { providerID, id: model.id, variant: "high" },
        system: [],
        messages: [user("Check the build")],
      }
      await hooks.get("compaction")(event)
      assert.equal(event.result?.summary, SUMMARY)
      assert.equal(runs.length, 2)
      const [ordinary, summary] = runs.map((run) => run.request)
      assert.deepEqual(summary.action.summarize_action, {})
      assert.equal(summary.conversation_id, ordinary.conversation_id)
      assert.equal(summary.requested_model.model_id, model.modelID)
      assert.equal(summary.requested_model.max_mode, true)
      assert.deepEqual(summary.requested_model.parameters, [{ id: "effort", value: "high" }])
    } finally {
      await cleanup?.()
    }
  })

  for (const classic of [true, false]) {
    await scenario(classic ? "import-replay-classic" : "import-replay-hook", async ({ runs, read, receive }) => {
      receive((run, message) => {
        if (run.index !== 0 || !message.run_request) return answer(run, message)
        if (!classic) run.send({ interaction_update: { thinking_delta: { text: "Discarded import reasoning" } } })
        run.fail()
      })
      const prompt = classic
        ? [user("<conversation>\n[User]: Check the build\n[Tool result]: Build passed\n</conversation>\n\nSummarize.")]
        : [user("Check the build"), { role: "assistant", content: [{ type: "text", text: "Build passed" }] }]
      assert.equal(text(await read(prompt, { classic, retry: { maxAttempts: 2 } })), SUMMARY)
      assert.equal(runs.length, 3)
      const [first, retry, summary] = runs.map((run) => run.request)
      const initialAction = first.action.user_message_action
      const nextAction = retry.action.user_message_action
      assert.equal(initialAction.user_message.text, ACK)
      assert.equal(nextAction.user_message.text, ACK, "replay changed the import action")
      const seed = (action) => action.prepend_user_messages?.map((message) => message.text)
      assert.deepEqual(seed(nextAction), seed(initialAction), "replay changed the transcript")
      assert.match(JSON.stringify(seed(nextAction)), /Build passed/)
      assert.ok(retry.conversation_id !== first.conversation_id, "fresh retry reused the failed conversation")
      assert.equal(summary.conversation_id, retry.conversation_id)
      assert.deepEqual(summary.action.summarize_action, {})
      assert.deepEqual(Array.from(summary.conversation_state), Array.from(checkpoint(2)))
    })
  }

  for (const drop of [false, true]) {
    await scenario(drop ? "import-setup-shared-budget" : "import-setup-retry", async ({ runs, read, receive }) => {
      let tokenRequests = 0
      const getAccessToken = async () => {
        if (++tokenRequests === 2) throw Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" })
        return "review-fixture-token"
      }
      receive((run, message) => {
        if (message.run_request && drop) run.fail()
        else answer(run, message)
      })
      const result = read([user("Import this request")], { retry: { maxAttempts: 2 }, getAccessToken })
      if (drop) {
        await assert.rejects(result, (error) => error.isRetryable === false && error.responseHeaders?.["x-should-retry"] === "false")
        assert.equal(runs.length, 1, "setup used one attempt in the shared budget")
      } else {
        assert.equal(text(await result), SUMMARY)
        assert.equal(runs.length, 2)
        assert.deepEqual(runs[1].request.action.summarize_action, {})
      }
      // The agent URL lookup, the failed import setup and its retry; then the summary Run asks for its own.
      assert.equal(tokenRequests, drop ? 3 : 4, "each Run resolves its own token")
      assert.equal(runs[0].request.action.user_message_action.user_message.text, ACK)
    })
  }

  await scenario("import-stop-during-backoff", async ({ runs, read, receive, sessionKey }) => {
    let markClosing
    const closing = new Promise((resolve) => { markClosing = resolve })
    receive((run, message) => {
      if (!message.run_request) return
      markClosing(run.closed)
      run.fail({ nanos: 700_000_000 })
    })
    // The scenario deadline is the only caller-signal source. Stop comes from
    // the native event well before it, as it does for the 2.x hook.
    const result = read([user("Import this request")], { retry: { maxAttempts: 2 } })
    const outcome = result.then(() => "succeeded", (error) => error.name)
    let timer
    try {
      assert.equal(await Promise.race([closing.then(() => "closed"), outcome]), "closed")
      await interrupts.notifyHostInterrupt(sessionKey, "user", Date.now() + 1)
      const tooLate = new Promise((resolve) => { timer = setTimeout(resolve, 350, "still in backoff") })
      assert.equal(await Promise.race([outcome, tooLate]), "CursorLocalCancellationError", "native Stop did not settle the import during backoff")
      assert.equal(runs.length, 1, "Stop allowed another Run")
    } finally {
      clearTimeout(timer)
      await outcome
    }
  })

  await scenario("import-discarded-finish", async ({ read, receive }) => {
    receive((run, message) => {
      if (!message.run_request) return
      if (run.request.action.summarize_action) return answer(run, message)
      acknowledge(run, occupied, run.index === 0
        ? { input_tokens: 950, output_tokens: 50 }
        : { input_tokens: 950, output_tokens: 1 })
    })
    const summary = await read([user("Earlier request")])
    assert.equal(text(summary), SUMMARY)
    assert.equal(finish(summary)?.providerMetadata?.copilot?.totalNanoAiu, 0)
    const next = await read([user("Earlier request"), user("Next request")], { compact: false })
    assert.equal(finish(next)?.usage.outputTokens.total, 51, "discarded finish consumed outstanding import usage")
  })

  await scenario("import-failed-refusal", async ({ runs, read, receive }) => {
    await read([user("Earlier request")], { compact: false })
    const prior = runs[0].request.conversation_id
    receive((run, message) => {
      if (message.run_request && run.index === 1) {
        run.send({ conversation_checkpoint_update: checkpoint(2) })
        run.send({ exec_server_message: { id: 1, shell_args: { command: "echo review", tool_call_id: "contract-call" } } })
      } else answer(run, message)
    })
    // Inject a local write failure after upload, the point where a provider
    // protocol error would normally be sent to a visible SDK stream.
    const beginPump = sessions.sessionManager.beginPump
    sessions.sessionManager.beginPump = function (session, owner) {
      beginPump.call(this, session, owner)
      session.stream.write = () => { throw new TypeError("fixture cannot write the refusal") }
    }
    try {
      await assert.rejects(read([user("Earlier request")], { rewrite: true }), /Failed to reject/)
    } finally {
      sessions.sessionManager.beginPump = beginPump
    }
    assert.equal(runs.length, 2, "unfinished import opened a summary Run")
    const next = await read([user("Next request")], { compact: false })
    assert.ok(finish(next))
    assert.equal(runs[2].request.conversation_id, prior, "unfinished import replaced the prior conversation")
    assert.deepEqual(Array.from(runs[2].request.conversation_state), Array.from(checkpoint(1)))
  })

  // Another model can answer between two Cursor turns in words Cursor used too,
  // and a compaction shortens and reorders the history that tells them apart.
  const OK = "Reply with exactly: ok"
  const FACT = "The meeting code is 4217. Reply with exactly: ok"
  const QUESTION = "What is the meeting code?"
  const asked = [user(OK), assistant("ok")]
  // OpenCode 1.x replays its compaction request, the summary, then the turns it kept.
  const classicSummary = [user("What did we do so far?"), assistant(SUMMARY)]
  const modernSummary = [user(`<conversation-checkpoint>\n<summary>\n${SUMMARY}\n</summary>\n</conversation-checkpoint>`)]
  const other = [user(FACT), assistant("ok")]
  const transcript = [user("<conversation>\n[User]: Reply with exactly: ok\n[Assistant]: ok\n</conversation>\n\nSummarize.")]
  const switches = {
    // [history of the last turn, compaction before it, whether Cursor's conversation is complete].
    // An incomplete one ends on the other model's answer.
    "switch-own-repeat": [[...asked], undefined, true],
    "switch-same-words": [[...asked, ...other], undefined, false],
    "switch-same-request": [[...asked, user(FACT), assistant("Noted."), ...asked], undefined, false],
    "switch-classic-kept-tail": [[...classicSummary, ...asked], "classic", true],
    "switch-classic-after-summary": [[...classicSummary, ...other], "classic", false],
    "switch-classic-same-request": [[...classicSummary, user(FACT), assistant("Noted."), ...asked], "classic", false],
    "switch-modern-summary": [[...modernSummary], "hook", true],
    "switch-modern-after-summary": [[...modernSummary, ...other], "hook", false],
    "switch-modern-same-request": [[...modernSummary, user(FACT), assistant("Noted."), ...asked], "hook", false],
  }
  const sayOk = (run, message) => {
    if (message.run_request && !run.request.action.summarize_action) {
      run.send({ interaction_update: { text_delta: { text: "ok" } } })
    }
    answer(run, message)
  }
  for (const [name, [history, compaction, kept]] of Object.entries(switches)) {
    await scenario(name, async ({ runs, read, receive, sessionKey }) => {
      receive(sayOk)
      assert.equal(text(await read([user(OK)], { compact: false })), "ok")
      if (compaction) {
        const summary = await read(compaction === "classic" ? transcript : asked, { classic: compaction === "classic", inPlace: true })
        assert.equal(text(summary), SUMMARY)
        assert.equal(runs.length, 2, "Cursor did not summarize its own conversation in place")
      }
      let host
      if (compaction === "classic") {
        // The 1.x host gives its plugin the messages of the prompt, then asks for the request's options.
        const hooks = await plugin.CursorPlugin({ directory: subject })
        const info = { sessionID: sessionKey, role: "assistant", providerID: kept ? "cursor" : "fixture" }
        await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info, parts: [{ type: "text", text: "ok" }] }] })
        const output = { options: {} }
        await hooks["chat.params"]({ sessionID: sessionKey, agent: "build", model: { providerID: "cursor" } }, output)
        host = output.options
      }
      await read([...history, user(QUESTION)], { compact: false, host })
      const [first, last] = [runs[0].request, runs.at(-1).request]
      const seed = JSON.stringify(last.action.user_message_action.prepend_user_messages ?? [])
      if (kept) {
        assert.equal(last.conversation_id, first.conversation_id, "Cursor's own history was taken for another model's")
        assert.deepEqual(Array.from(last.conversation_state), Array.from(checkpoint(runs.length - 1)))
      } else {
        assert.ok(last.conversation_id !== first.conversation_id, "Cursor continued a conversation without the other model's turn")
        assert.match(seed, /4217/, "the rebuilt history lost the other model's turn")
      }
    })
  }

  // The kept tail ends on Cursor's own answer, so only the host's events tell
  // the 1.x plugin that another model wrote the summary before it.
  await scenario("switch-classic-other-summary", async ({ runs, read, receive, sessionKey }) => {
    receive(sayOk)
    const hooks = await plugin.CursorPlugin({ directory: subject })
    await read([user(OK)], { compact: false })
    const info = { id: "msg_summary", sessionID: sessionKey, role: "assistant", summary: true, finish: "stop", providerID: "fixture" }
    await hooks.event({ event: { id: "evt_summary", type: "message.updated", properties: { info } } })
    await hooks.event({ event: { id: "evt_compacted", type: "session.compacted", properties: { sessionID: sessionKey } } })
    const history = [user("What did we do so far?"), assistant("The meeting code is 4217."), ...asked]
    await read([...history, user(QUESTION)], { compact: false })
    assert.ok(runs[1].request.conversation_id !== runs[0].request.conversation_id, "Cursor kept the conversation another model's summary replaced")
    assert.match(JSON.stringify(runs[1].request.action.user_message_action.prepend_user_messages ?? []), /4217/, "the rebuilt history lost the summary")
    await read([...history, user(QUESTION), assistant("ok"), user(OK)], { compact: false })
    assert.equal(runs[2].request.conversation_id, runs[1].request.conversation_id, "one compaction replaced the conversation twice")
  })

  // A host can accept a message and compact before sending it. OpenCode 2 then
  // shows it only inside its summary copy; OpenCode 1.x shows a long one nowhere.
  const sentOnce = (runs, sessionRuns) => {
    assert.equal(runs.length, sessionRuns)
    const [first, last] = [runs[0].request, runs.at(-1).request]
    assert.equal(last.conversation_id, first.conversation_id, "the summarized conversation was replaced")
    assert.equal(last.action.user_message_action.user_message.text.split(QUESTION).length - 1, 1,
      "the request the host took before the compaction was not sent exactly once")
  }
  await scenario("pending-modern", async ({ runs, read, receive }) => {
    receive(sayOk)
    await read([user(OK)], { compact: false })
    await read([...asked, user(QUESTION)])
    const recent = `<recent-context>\n[User]: ${QUESTION}\n</recent-context>`
    await read([user(`<conversation-checkpoint>\n<summary>\n${SUMMARY}\n</summary>\n\n${recent}\n</conversation-checkpoint>`)], { compact: false })
    sentOnce(runs, 3)
  })
  async function classicPending(sessionKey, request, attempted, previous = OK) {
    const message = (info, text) => ({ info: { sessionID: sessionKey, ...info }, parts: [{ type: "text", text }] })
    const data = [
      message({ id: "msg_1", role: "user" }, previous),
      message({ id: "msg_2", role: "assistant", providerID: "cursor", parentID: "msg_1", finish: "stop" }, "ok"),
      message({ id: "msg_3", role: "user" }, request),
    ]
    if (attempted) data.push({
      info: { sessionID: sessionKey, role: "assistant", providerID: "cursor", parentID: "msg_3", error: { name: "MessageAbortedError" } },
      parts: [],
    })
    const hooks = await plugin.CursorPlugin({ directory: subject, client: { session: { messages: async () => ({ data }) } } })
    const output = { options: {} }
    await hooks["chat.params"]({ sessionID: sessionKey, agent: "compaction", model: { providerID: "cursor" } }, output)
    return output.options
  }
  await scenario("pending-classic", async ({ runs, read, receive, sessionKey }) => {
    receive(sayOk)
    await read([user(OK)], { compact: false })
    await read(transcript, { classic: true, host: await classicPending(sessionKey, QUESTION, false) })
    await read([...classicSummary, user("Continue if you have next steps.")], { compact: false, host: { [shared.CURSOR_LATEST_ANSWER_OPTION]: "cursor" } })
    sentOnce(runs, 3)
  })

  // A plugin adds a separate part only on the live turn. The user's opening
  // tag has no closing tag of its own. Never pair it with the plugin's close.
  for (const classic of [true, false]) {
    await scenario(classic ? "stopped-classic" : "stopped-modern", async ({ runs, read, receive, sessionKey }) => {
      const request = "Remove the literal <system-reminder> prefix."
      const reminder = "<system-reminder>\nCheck the build.\n</system-reminder>"
      const live = user(request)
      live.content.push({ type: "text", text: reminder })
      let ready, cancelled = false
      const pumping = new Promise((resolve) => { ready = resolve })
      receive((run, message) => {
        if (run.index !== 1) return sayOk(run, message)
        if (message.run_request) {
          run.send({ conversation_checkpoint_update: checkpoint(2) })
          run.send({ exec_server_message: { id: 1, request_context_args: {} } })
        } else if (message.exec_client_message?.request_context_result) {
          ready("checkpoint read")
        } else if (message.conversation_action?.cancel_action) {
          cancelled = true
          run.send({ interaction_update: { turn_ended: {} } })
        }
      })
      await read([user(OK)], { compact: false })
      const stopped = read([...asked, live], { compact: false }).then(() => "finished", (error) => error.name)
      assert.equal(await Promise.race([pumping, stopped]), "checkpoint read")
      // Stop must be later than the request and no later than the next Run.
      const readAt = Date.now()
      while (Date.now() <= readAt) await new Promise((resolve) => setTimeout(resolve, 1))
      await interrupts.notifyHostInterrupt(sessionKey, "user")
      assert.equal(await stopped, "CursorLocalCancellationError")
      assert.ok(cancelled, "the peer never received Stop")
      const original = runs[1].request.action.user_message_action.user_message.text
      assert.ok(original.includes(request) && original.includes(reminder), "the live request lost a part")
      if (classic) {
        await read(transcript, { classic, host: await classicPending(sessionKey, request, true) })
        await read([...classicSummary, user(QUESTION)], { compact: false, host: { [shared.CURSOR_LATEST_ANSWER_OPTION]: "cursor" } })
      } else {
        await read([...asked, user(request), user(QUESTION)])
        await read(modernSummary, { compact: false })
      }
      assert.deepEqual(runs[2].request.action.summarize_action, {})
      assert.deepEqual(Array.from(runs[2].request.conversation_state), Array.from(checkpoint(2)))
      sentOnce(runs, 4)
      assert.ok(!runs[3].request.action.user_message_action.user_message.text.includes(request),
        "compaction replayed the stopped request after the plugin reminder disappeared")
    })
  }

  // Classic has only the attempted request's text to compare. Quoted examples
  // in two different requests must not collapse to the same identity.
  await scenario("pending-quoted-classic", async ({ runs, read, receive, sessionKey }) => {
    const example = (value) => `Explain <system-reminder>${value}</system-reminder>.`
    receive(sayOk)
    await read([user(example("one"))], { compact: false })
    const prior = [user(`<conversation>\n[User]: ${example("one")}\n[Assistant]: ok\n</conversation>\n\nSummarize.`)]
    await read(prior, { classic: true, host: await classicPending(sessionKey, example("two"), true, example("one")) })
    await read([...classicSummary, user(QUESTION)], { compact: false, host: { [shared.CURSOR_LATEST_ANSWER_OPTION]: "cursor" } })
    sentOnce(runs, 3)
    assert.ok(runs[2].request.action.user_message_action.user_message.text.startsWith(`${example("two")}\n\n${QUESTION}`),
      "compaction dropped a different request that quoted a reminder")
  })
}

await checkCompactionRetries()
console.log(`REVIEW_CONTRACT_COMPLETE=COMPACTION_RETRY_CONTRACTS:${failed ? "failed" : "passed"}`)
process.exitCode = failed ? 1 : 0
