// A local stand-in for Cursor's backend, for live checks that need a real
// OpenCode host but no Cursor account or model.
//
//   node scripts/cursor-standin.mjs <subject checkout> <state dir>
//
// It serves, on loopback only:
// - the API host (CURSOR_API_BASE_URL, plain HTTP): API key exchange,
//   AvailableModels and GetServerConfig, which names the agent host below;
// - an HTTPS_PROXY that tunnels only that agent host to a TLS HTTP/2 Run
//   server, with a certificate from a CA written to <state>/ca.pem for
//   NODE_EXTRA_CA_CERTS. The provider's own `*.cursor.sh` check is unchanged.
//
// <state>/plan.json lists the reads Cursor asks for in one step:
// {"marker": "...", "reads": ["/abs/a.png", ...]}. A Run whose request holds
// the marker gets those read execs after any "text". When every result is back, one
// JSON line per read goes to <state>/reads.jsonl and the turn ends. With
// "error": {"code": ..., "message": ..., "details": [...]} such a Run ends in
// that Connect error instead, after "text" when given, and only for the first
// "times" Runs when given; later ones answer "ok". With "cutAfterReads": true the
// first such Run closes without a checkpoint or turn end once its reads are
// back; the next one answers "ok" and logs whether its request holds every read
// file's text. "spill": true also has it store the output in its agent-tools
// folder after the reads, and closes the Run on that reply. With "command": "..."
// the first such Run gets a checkpoint and a shell exec, and is reset once the
// file "started" exists, while the host still runs the command; the next one logs
// whether its history holds the "expected" texts, later ones whether they resume
// a checkpoint. "refuseServerConfig": true
// answers GetServerConfig with HTTP 401. With "calls": [{"server": ...,
// "tool": ..., "args": {...}}, ...] the Run asks for the MCP catalog and then
// makes those calls, each after the last one's result. A call uses the
// advertised provider and tool names from that catalog. `"identity":
// "combined"` sends only the combined `<server>-<tool>` name, without
// provider_identifier or tool_name. One line for the Run goes
// to <state>/mcp.jsonl: the tools and rules in its request, the catalog's
// tools and each result. Any other
// Run, such as a title, answers "ok". Messages are encoded with the subject's
// own dist/protocol, as the review contracts do, except text: that is written
// as the raw bytes live Cursor sends (lib/cursor-frames.mjs).
//
// Prints `CURSOR_STANDIN_READY {"api":..., "proxy":..., "ca":...}` once
// listening, and stops on SIGTERM or when stdin closes.

import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import http2 from "node:http2"
import net from "node:net"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { rebuiltHistoryHolds, stringArgs, textBlock } from "./lib/cursor-frames.mjs"

export const AGENT_HOST = "agentn.standin.cursor.sh"
export const MODEL = "composer-2.5"
const RUN_PATH = "/agent.v1.AgentService/Run"

const subject = resolve(process.argv[2] ?? ".")
const state = resolve(process.argv[3] ?? ".")
const load = (name) => import(pathToFileURL(join(subject, "dist", `${name}.js`)).href)
const { encodeMessage, decodeMessage } = await load("protocol/messages")
const { encodeFrame, decodeFramePayload } = await load("protocol/framing")

// Absent until the scenario writes its first plan.
function readPlan() {
  const file = join(state, "plan.json")
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
}

const log = (line) => appendFileSync(join(state, "standin.log"), `${line}\n`)

function certificates() {
  const file = (name) => join(state, name)
  // Its own config: the default one of an OpenSSL installed outside /usr can
  // lie outside the review boundary, where it cannot be read.
  writeFileSync(file("openssl.cnf"), "[req]\ndistinguished_name = name\n[name]\n")
  const env = { ...process.env, OPENSSL_CONF: file("openssl.cnf") }
  const openssl = (...args) => execFileSync("openssl", args, { env, stdio: ["ignore", "ignore", "pipe"] })
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Cursor stand-in CA",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign",
    "-keyout", file("ca.key"), "-out", file("ca.pem"))
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${AGENT_HOST}`,
    "-keyout", file("agent.key"), "-out", file("agent.csr"))
  writeFileSync(file("agent.ext"), `subjectAltName=DNS:${AGENT_HOST}\nextendedKeyUsage=serverAuth\n`)
  openssl("x509", "-req", "-in", file("agent.csr"), "-CA", file("ca.pem"), "-CAkey", file("ca.key"),
    // LibreSSL can truncate the CA path at a dot in a parent directory.
    "-CAserial", file("ca.srl"), "-CAcreateserial", "-days", "1", "-extfile", file("agent.ext"), "-out", file("agent.pem"))
  return { key: readFileSync(file("agent.key")), cert: readFileSync(file("agent.pem")), ca: file("ca.pem") }
}

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
// Unsigned: only the provider reads it, for its account key and expiry.
const accessToken = `${base64url({ alg: "none", typ: "JWT" })}.${base64url({
  sub: "standin|live-check", exp: Math.floor(Date.now() / 1000) + 86_400,
})}.standin`

function api(agentOrigin) {
  // A switch, not a lookup table: no request path picks a function to call.
  const answer = (path) => {
    switch (path) {
      case "/auth/exchange_user_api_key":
        return { accessToken, refreshToken: "standin-refresh" }
      case "/aiserver.v1.AiService/AvailableModels":
        return {
          models: [{ name: MODEL, client_display_name: "Composer 2.5", supports_agent: true,
            context_token_limit: 200_000, variants: [] }],
        }
      case "/aiserver.v1.ServerConfigService/GetServerConfig":
        return { agentUrlConfig: { agentnUrl: agentOrigin } }
      default:
        return undefined
    }
  }
  return http.createServer((request, response) => {
    request.resume()
    request.on("end", () => {
      const path = request.url?.split("?", 1)[0] ?? ""
      const refused = path.endsWith("/GetServerConfig") && readPlan().refuseServerConfig === true
      const body = refused ? undefined : answer(path)
      const status = body ? 200 : refused ? 401 : 404
      log(`api ${request.method} ${request.url} ${status}`)
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify(body ?? { error: { code: refused ? "unauthenticated" : "not_found" } }))
    })
  })
}

function proxy(agentPort) {
  return net.createServer((client) => {
    let head = Buffer.alloc(0)
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf("\r\n\r\n")
      if (end < 0) return
      client.off("data", onData)
      const [method, authority] = head.subarray(0, end).toString("latin1").split(" ")
      if (method !== "CONNECT" || authority !== `${AGENT_HOST}:443`) {
        // Nothing else leaves the machine through this proxy.
        log(`proxy refused ${method} ${authority}`)
        client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
        return
      }
      const upstream = net.connect(agentPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        const rest = head.subarray(end + 4)
        if (rest.length) upstream.write(rest)
        client.pipe(upstream).pipe(client)
      })
      upstream.on("error", () => client.destroy())
      client.on("error", () => upstream.destroy())
    }
    client.on("data", onData)
  })
}

function strings(value, out = []) {
  if (typeof value === "string") out.push(value)
  else if (value && typeof value === "object" && !ArrayBuffer.isView(value)) {
    for (const item of Object.values(value)) strings(item, out)
  }
  return out
}

function summary(path, result) {
  const success = result?.success
  const data = success?.data ? Buffer.from(success.data) : undefined
  return {
    path,
    ok: success !== undefined,
    dataBytes: data?.length ?? 0,
    dataSha256: data?.length ? createHash("sha256").update(data).digest("hex") : null,
    content: typeof success?.content === "string" ? success.content : null,
    error: success === undefined ? JSON.stringify(result ?? null) : null,
  }
}

/** Tool names by server identifier. */
const toolNames = (servers) => Object.fromEntries((servers ?? []).map((server) =>
  [server.server_identifier, (server.tools ?? []).map((tool) => tool.tool_name)]))

/** Catalog name Cursor advertised for a planned host tool. */
function advertisedTool(call, catalog) {
  const names = catalog?.[call.server] ?? []
  const host = `${call.server}_${call.tool}`
  return names.find((name) => name === call.tool || name === host || name.endsWith(`_${call.tool}`)) ?? call.tool
}

function callResult(result) {
  const success = result?.success
  return {
    ok: success !== undefined && !success.is_error,
    text: success ? (success.content ?? []).map((item) => item.text?.text ?? "").join("\n") : JSON.stringify(result ?? null),
  }
}

// A ConversationStateStructure with token details only: used_tokens 42, max_tokens 256.
const CHECKPOINT = Uint8Array.of(0x2a, 5, 8, 42, 16, 0x80, 2)
const SPILL_ID = 1_000

let failing = { plan: undefined, runs: 0 }

/** Runs that carried this plan's request before this one; each new plan restarts the count. */
function earlierRuns(plan) {
  const text = JSON.stringify(plan)
  if (failing.plan !== text) failing = { plan: text, runs: 0 }
  return failing.runs++
}

function run(stream) {
  const send = (message) => stream.write(encodeFrame(0, encodeMessage("AgentServerMessage", message)))
  // One block per call, so each has its own id; Cursor times a Run's first output.
  let timed = false
  const say = (text, repeatId = false) => {
    for (const frame of textBlock(text, { timing: !timed, repeatId })) stream.write(encodeFrame(0, frame))
    timed = true
  }
  const finish = (text) => {
    say(text)
    send({ interaction_update: { turn_ended: { input_tokens: 1, output_tokens: 1 } } })
    stream.end(encodeFrame(2, Buffer.from("{}")))
  }
  stream.respond({ ":status": 200, "content-type": "application/connect+proto" })
  let buffer = Buffer.alloc(0)
  let pending
  let projectFolder
  let mcp
  const nextCall = () => {
    const call = mcp.calls[mcp.results.length]
    if (!call) {
      const { offered, rules, catalog, results } = mcp
      appendFileSync(join(state, "mcp.jsonl"), `${JSON.stringify({ offered, rules, catalog, results })}\n`)
      mcp = undefined
      finish("done")
      return
    }
    mcp.id += 1
    send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
    const advertised = advertisedTool(call, mcp.catalog)
    const mcpArgs = {
      name: `${call.server}-${advertised}`, args: stringArgs(call.args), tool_call_id: `standin-mcp-${mcp.id}`,
    }
    if (call.identity !== "combined") {
      mcpArgs.provider_identifier = call.server
      mcpArgs.tool_name = advertised
    }
    send({ exec_server_message: { id: mcp.id, mcp_args: mcpArgs } })
  }
  stream.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 5) {
      const length = buffer.readUInt32BE(1)
      if (buffer.length < 5 + length) break
      const frame = { flags: buffer[0], payload: buffer.subarray(5, 5 + length) }
      buffer = buffer.subarray(5 + length)
      const message = decodeMessage("AgentClientMessage", decodeFramePayload(frame))
      if (message.run_request) {
        const plan = readPlan()
        if (!strings(message.run_request).some((text) => text.includes(plan.marker))) {
          log("run other")
          finish("ok")
          continue
        }
        if (plan.error) {
          if (earlierRuns(plan) >= (plan.times ?? Infinity)) {
            log("run answered")
            finish("ok")
            continue
          }
          log("run error")
          if (plan.text) say(plan.text, plan.repeatId)
          stream.end(encodeFrame(2, Buffer.from(JSON.stringify({ error: plan.error }))))
          continue
        }
        if (plan.cutAfterReads && earlierRuns(plan) > 0) {
          const held = rebuiltHistoryHolds(message.run_request, [
            plan.marker, plan.text, ...plan.reads.map(path => readFileSync(path, "utf8").trim()),
          ])
          log(`run rebuilt results=${held}`)
          finish("ok")
          continue
        }
        if (plan.command) {
          const earlier = earlierRuns(plan)
          const { conversation_state: state, action } = message.run_request
          send({ conversation_checkpoint_update: CHECKPOINT })
          if (earlier === 0) {
            log("run command")
            const call_id = "standin-command"
            send({ interaction_update: { tool_call_started: { call_id, tool_call: {
              tool_call_id: call_id, shell_tool_call: { args: { command: plan.command, tool_call_id: call_id } },
            } } } })
            send({ interaction_update: { tool_requests_listed: { call_count: 1 } } })
            send({ exec_server_message: { id: 1, shell_stream_args: { command: plan.command, tool_call_id: call_id } } })
            const drop = setInterval(() => {
              if (!existsSync(plan.started)) return
              clearInterval(drop)
              stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR)
              log("dropped")
            }, 50)
            stream.on("close", () => clearInterval(drop))
            continue
          }
          if (earlier === 1) {
            const held = rebuiltHistoryHolds(message.run_request, plan.expected)
            const asked = strings(action?.user_message_action?.user_message).some((text) => text.includes(plan.followUp))
            log(`run rebuilt results=${held} request=${asked}`)
          } else log(`run resumed checkpoint=${Buffer.from(state ?? []).equals(CHECKPOINT)}`)
          finish("ok")
          continue
        }
        if (plan.calls) {
          log(`run calls ${plan.calls.length}`)
          const context = message.run_request.action?.user_message_action?.request_context
          mcp = { id: 1, calls: plan.calls, results: [], rules: strings(context?.rules).join("\n"),
            offered: toolNames(context?.mcp_meta_tool_options?.mcp_descriptors) }
          send({ exec_server_message: { id: mcp.id, mcp_state_exec_args: {} } })
          continue
        }
        log(`run reads ${plan.reads.length}`)
        if (plan.text) say(plan.text)
        pending = new Map(plan.reads.map((path, index) => [index + 1, path]))
        pending.cut = plan.cutAfterReads
        pending.spill = plan.spill
        projectFolder = message.run_request.action?.user_message_action?.request_context?.env?.project_folder
        const results = new Map()
        pending.results = results
        send({ interaction_update: { tool_requests_listed: { call_count: plan.reads.length } } })
        for (const [id, path] of pending) {
          if (pending.cut) send({ interaction_update: { tool_call_started: readCall(id, path) } })
          send({ exec_server_message: { id, read_args: { path, tool_call_id: `standin-read-${id}` } } })
        }
        continue
      }
      const exec = message.exec_client_message
      if (exec?.id === SPILL_ID && exec.write_result) {
        log(`spill ok=${exec.write_result.success !== undefined}`)
        stream.end()
        continue
      }
      if (mcp && exec?.id === mcp.id && (mcp.catalog ? exec.mcp_result : exec.mcp_state_exec_result)) {
        if (mcp.catalog) mcp.results.push(callResult(exec.mcp_result))
        else mcp.catalog = toolNames(exec.mcp_state_exec_result.success?.servers)
        nextCall()
        continue
      }
      if (pending && exec?.read_result && pending.has(exec.id) && !pending.results.has(exec.id)) {
        pending.results.set(exec.id, summary(pending.get(exec.id), exec.read_result))
        if (pending.cut) send({ interaction_update: { tool_call_completed: readCall(exec.id, pending.get(exec.id)) } })
        if (pending.results.size === pending.size) {
          for (const id of pending.keys()) {
            appendFileSync(join(state, "reads.jsonl"), `${JSON.stringify(pending.results.get(id))}\n`)
          }
          if (pending.spill) {
            // As Cursor stores a large output: under the call that produced it.
            const [[id, path]] = pending
            send({ exec_server_message: { id: SPILL_ID, write_args: {
              path: join(projectFolder, "agent-tools", `${randomUUID()}.txt`),
              file_text: pending.results.get(id).content ?? path, tool_call_id: readCall(id, path).call_id,
            } } })
          } else if (pending.cut) stream.end()
          else finish("done")
          pending = undefined
        }
      }
    }
  })
  stream.on("error", () => {})
}

function readCall(id, path) {
  const call_id = `standin-read-${id}`
  return { call_id, tool_call: { tool_call_id: call_id, read_tool_call: { args: { path } } } }
}

const { key, cert, ca } = certificates()
const agent = http2.createSecureServer({ key, cert, allowHTTP1: false })
agent.on("stream", (stream, headers) => {
  if (headers[":path"] === RUN_PATH) return run(stream)
  log(`agent ${headers[":path"]} 404`)
  stream.respond({ ":status": 404 })
  stream.end()
})
const listen = (server) => new Promise((done) => server.listen(0, "127.0.0.1", () => done(server.address().port)))
const agentPort = await listen(agent)
const apiServer = api(`https://${AGENT_HOST}`)
const proxyServer = proxy(agentPort)
const [apiPort, proxyPort] = [await listen(apiServer), await listen(proxyServer)]

const stop = () => {
  for (const server of [apiServer, proxyServer, agent]) server.close()
  process.exit(0)
}
process.on("SIGTERM", stop)
process.stdin.on("end", stop)
process.stdin.resume()
console.log(`CURSOR_STANDIN_READY ${JSON.stringify({
  api: `http://127.0.0.1:${apiPort}`, proxy: `http://127.0.0.1:${proxyPort}`, ca,
})}`)
