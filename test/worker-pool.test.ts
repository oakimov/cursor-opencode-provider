import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { inspectWorkerAccount, readAuthTokenFile } from "../src/worker/account.js"
import { startCursorWorker } from "../src/worker/index.js"
import { classifyWorkerAccount, resolvePoolMode, workerAccountRefusal } from "../src/worker/pool.js"
import { withTempHostCache } from "./host-cache.js"

function session(payload: Record<string, unknown>): string {
  return `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`
}

describe("pool worker account", () => {
  test("classifies service accounts, personal keys, and delegated tokens", () => {
    expect(classifyWorkerAccount({ authId: "user_1", keyType: "user_api_key" })).toBe("personal")
    expect(classifyWorkerAccount({ authId: "user_1", keyType: "team_api_key" })).toBe("team-level")
    expect(classifyWorkerAccount({ authId: "service-account:team" })).toBe("team-level")
    expect(classifyWorkerAccount({
      authId: "service-account:team",
      accessToken: session({ delegatedUserAuthId: "user_1" }),
    })).toBe("delegated-service-account")
    expect(workerAccountRefusal(false, "personal")).toMatch(/service account/)
    expect(workerAccountRefusal(false, "delegated-service-account")).toMatch(/Delegated/)
    expect(workerAccountRefusal(false, "team-level")).toBeUndefined()
    expect(workerAccountRefusal(true, "personal")).toBeUndefined()
    expect(workerAccountRefusal(true, "team-level")).toMatch(/without --pool/)
  })

  test("resolves the pool label and rejects a personal login before connecting", async () => {
    expect(resolvePoolMode({
      poolFlag: true,
      singleUse: false,
      labels: [{ key: "env", value: "dev" }, { key: "pool", value: "old" }],
    })).toEqual({
      pool: "default",
      labels: [{ key: "pool", value: "default" }, { key: "env", value: "dev" }],
    })
    expect(() => resolvePoolMode({
      poolFlag: false,
      singleUse: false,
      poolName: "build",
      labels: [],
    })).toThrow(/requires --pool/)

    await withTempHostCache(async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "worker-pool-"))
      try {
        await expect(startCursorWorker({
          workspace: root,
          server: "http://127.0.0.1:9",
          pool: "default",
          workerId: "worker-1",
        })).rejects.toThrow(/service account/)
        writeFileSync(path.join(root, "token"), "  \n")
        await expect(startCursorWorker({
          workspace: root,
          server: "http://127.0.0.1:9",
          pool: "default",
          workerId: "worker-1",
          authTokenFile: path.join(root, "token"),
        })).rejects.toThrow("The worker auth token file is empty")
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  test("reads a claim token and classifies an API key without sending the token to liveness", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "worker-token-"))
    const file = path.join(root, "token")
    try {
      writeFileSync(file, " session-token \n")
      expect(await readAuthTokenFile(file)).toBe("session-token")
      const seen: string[] = []
      const fetchImpl = async (input: string, init: RequestInit): Promise<Response> => {
        const url = String(input)
        seen.push(url)
        const headers = new Headers(init?.headers)
        if (url.endsWith("/api/v1/api-keys/liveness")) {
          expect(headers.get("authorization")).toBeNull()
          expect(String(init?.body)).toContain("key-1")
          return Response.json({ key_type: "user_api_key" })
        }
        expect(headers.get("authorization")).toBe("Bearer access-token")
        return Response.json({ authId: "user_1" })
      }
      const kind = await inspectWorkerAccount({
        endpoint: "http://127.0.0.1:9",
        accessToken: "access-token",
        apiKey: "key-1",
        fetchImpl,
      })
      expect(kind).toBe("personal")
      expect(seen).toHaveLength(2)
      await expect(inspectWorkerAccount({
        endpoint: "http://127.0.0.1:9",
        accessToken: "access-token",
        apiKey: "key-1",
        fetchImpl: async () => new Response(null, { status: 302 }),
      })).rejects.toThrow("Could not validate the worker account")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

test("a raw key in a claim token file is rejected on reload", async () => {
  const { resolvePoolCredential } = await import("../src/worker/account.js")
  const root = mkdtempSync(path.join(os.tmpdir(), "worker-rotate-"))
  try {
    const file = path.join(root, "token")
    writeFileSync(file, "first")
    const credential = await resolvePoolCredential({ endpoint: "http://127.0.0.1:9", authTokenFile: file })
    expect(credential.accessToken).toBe("first")
    for (const prefix of ["crsr_", "grok_"]) {
      writeFileSync(file, prefix + "synthetic")
      await expect(credential.reload!()).rejects.toThrow(/raw API key/)
    }
    writeFileSync(file, "second")
    expect(await credential.reload!()).toBe("second")
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("auth renewal preserves private mode, another provider and a later login", async () => {
  const fs = await import("node:fs")
  const { writeStoredAuthIfUnchanged } = await import("../src/context/auth-store.js")
  const { hostGlobalDataDir } = await import("../src/context/paths.js")
  const root = hostGlobalDataDir()
  const file = path.join(root, "auth.json")
  const before = { type: "oauth" as const, access: "before", refresh: "before", expires: 0 }
  const after = { ...before, access: "after", refresh: "after" }
  const other = { type: "api", key: "synthetic" }
  const created = fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ cursor: before, other }), { flag: "wx", mode: 0o600 })
  try {
    expect(await writeStoredAuthIfUnchanged("cursor", before, after)).toBe(true)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(await writeStoredAuthIfUnchanged("cursor", before, before)).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ cursor: after, other })
  } finally {
    rmSync(file, { force: true })
    if (created) fs.rmdirSync(root)
  }
})
