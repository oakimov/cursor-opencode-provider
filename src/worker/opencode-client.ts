import { setTimeout as wait } from "node:timers/promises"
import { debugCode, type WorkerDebug } from "./debug.js"
import { WorkerConnectError } from "./connect-errors.js"
import type { WorkerHostApi } from "../opencode2/worker-host.js"

export function createHttpWorkerHost(input: {
  server: string
  directory: string
  authorization?: string
  debug?: WorkerDebug
}): WorkerHostApi {
  const rpc = async (method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> => {
    let response: Response
    try {
      response = await fetch(new URL(`/api/rpc/cursor.worker.host/${method}`, input.server), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-opencode-directory": encodeURIComponent(input.directory),
          ...(input.authorization ? { authorization: input.authorization } : {}),
        },
        body: JSON.stringify({ input: body }),
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]),
      })
    } catch (error) {
      throw new WorkerConnectError("unavailable", error instanceof Error ? error.message : "OpenCode server is unreachable")
    }
    const payload = await response.json().catch(() => undefined) as {
      code?: string
      type?: string
      output?: Record<string, unknown> & { workerError?: { code: string; message: string } }
    } | undefined
    if (!response.ok || !payload?.output || typeof payload.output !== "object") {
      throw new WorkerConnectError(payload?.type === "rpc.unavailable" || payload?.code === "service_starting" ? "rpc.unavailable" : "unavailable",
        `OpenCode RPC ${method} failed (HTTP ${response.status})${response.status === 401 ? ". Check OPENCODE_SERVER_PASSWORD" : ""}`)
    }
    const failure = payload.output.workerError
    if (failure) throw new WorkerConnectError(failure.code, failure.message)
    return payload.output
  }

  const call = async (method: string, body: Record<string, unknown>, signal?: AbortSignal) => {
    if (!input.debug) return rpc(method, body, signal)
    const start = Date.now()
    const fields = { method, op: body.op, tool: body.tool, id: body.requestId, runId: body.runId }
    try {
      const result = await rpc(method, body, signal)
      // Idle polls carry no progress and can fire fifty times per second.
      if (method !== "shellPoll" || result.done || (Array.isArray(result.chunks) && result.chunks.length)) {
        input.debug.event("host-reply", {
          ...fields, runId: result.runId ?? body.runId, elapsedMs: Date.now() - start,
          ok: result.ok, exitCode: result.exitCode,
        })
      }
      return result
    } catch (error) {
      const code = debugCode(error)
      if (method !== "ping" || code !== "rpc.unavailable") {
        input.debug.event("host-error", { ...fields, elapsedMs: Date.now() - start, code })
      }
      throw error
    }
  }

  // A cold OpenCode Location can answer before plugin setup completes.
  const ready = async () => {
    for (let attempt = 0; ; attempt++) {
      try { return await call("ping", {}) } catch (error) {
        if (!(error instanceof WorkerConnectError) || error.code !== "rpc.unavailable") throw error
        if (attempt === 20) {
          input.debug?.event("host-error", { method: "ping", code: debugCode(error), attempts: attempt + 1 })
          throw new WorkerConnectError("unavailable", "Start OpenCode with CURSOR_WORKER_HOST=1 and the Cursor plugin")
        }
        input.debug?.event("host-retry", { method: "ping", code: debugCode(error), retry: attempt + 1, delayMs: 100 })
        await wait(100)
      }
    }
  }

  return {
    ping: async () => {
      const output = await ready()
      if (output.ok !== true || !output.workspaceDir) throw new WorkerConnectError("unavailable", "Invalid worker host ping")
      return {
        ok: true,
        workspaceDir: String(output.workspaceDir ?? input.directory),
        tools: Array.isArray(output.tools) ? output.tools.map(String) : [],
      }
    },
    claimOpen: async (value) => {
      const output = await call("claimOpen", value)
      if (!output.sessionID) throw new WorkerConnectError("unavailable", "Worker host did not create a session")
      return {
        sessionID: String(output.sessionID ?? ""),
        agent: String(output.agent ?? "build"),
        workspaceDir: String(output.workspaceDir ?? input.directory),
      }
    },
    claimClose: async (value) => {
      const output = await call("claimClose", value)
      return { closed: output.closed === true }
    },
    execTool: async (value, signal) => call("execTool", value, signal) as ReturnType<WorkerHostApi["execTool"]>,
    control: (value) => call("control", value),
    shell: async (value, signal) => {
      const output = await call("shell", value, signal)
      return {
        stdout: String(output.stdout ?? ""),
        stderr: String(output.stderr ?? ""),
        exitCode: Number(output.exitCode ?? 1),
      }
    },
    shellOpen: async (value, signal) => {
      const output = await call("shellOpen", value, signal)
      if (!output.runId) throw new WorkerConnectError("unavailable", "Worker host did not start a command")
      return { runId: String(output.runId) }
    },
    shellPoll: async (value) => {
      const output = await call("shellPoll", value)
      const chunks = Array.isArray(output.chunks)
        ? output.chunks.flatMap((chunk) => {
          if (!chunk || typeof chunk !== "object") return []
          const record = chunk as { stream?: unknown; data?: unknown }
          const stream = record.stream === "stderr" ? "stderr" as const : "stdout" as const
          return [{ stream, data: String(record.data ?? "") }]
        })
        : []
      return {
        chunks,
        done: output.done === true,
        exitCode: typeof output.exitCode === "number" ? output.exitCode : undefined,
      }
    },
    shellCancel: async (value) => {
      const output = await call("shellCancel", value)
      return { cancelled: output.cancelled === true }
    },
    readFile: async (value, signal) => {
      const output = await call("readFile", value, signal)
      return {
        realPath: String(output.realPath ?? ""),
        size: String(output.size ?? "0"),
        dataBase64: String(output.dataBase64 ?? ""),
        sha256Base64: String(output.sha256Base64 ?? ""),
      }
    },
  }
}
