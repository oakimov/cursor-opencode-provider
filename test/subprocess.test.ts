import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { collectGit } from "../src/context/git.js"
import { pidReusedSince } from "../src/process-alive.js"
import { getDeviceIds, resetDeviceIdsForTests } from "../src/protocol/device-id.js"
import { runFile, runFileSync, spawnWorkerCommand } from "../src/subprocess.js"

type SpawnSyncCall = [string, readonly string[], childProcess.SpawnSyncOptions]
type ExecFileCall = [string, readonly string[], childProcess.ExecFileOptions, (...args: unknown[]) => void]

const sha256 = (text: string) => crypto.createHash("sha256").update(text, "utf8").digest("hex")
const restores: Array<() => void> = []

afterEach(() => {
  while (restores.length) restores.pop()!()
  resetDeviceIdsForTests()
})

function onPlatform(value: NodeJS.Platform): void {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...platform, value })
  restores.push(() => Object.defineProperty(process, "platform", platform))
}

function stubSpawnSync(stdout: string, status = 0) {
  const spy = spyOn(childProcess, "spawnSync").mockReturnValue({
    pid: 0, output: [null, stdout, ""], stdout, stderr: "", status, signal: null,
  } as never)
  restores.push(() => spy.mockRestore())
  return () => spy.mock.calls as unknown as SpawnSyncCall[]
}

/** A child that could open a console window on Windows: hidden, no shell, nothing inherited. */
function expectHidden(options: childProcess.SpawnSyncOptions | childProcess.ExecFileOptions): void {
  expect(options.windowsHide).toBe(true)
  expect(options.shell).toBeFalsy()
  const stdio = (options as childProcess.SpawnSyncOptions).stdio
  if (stdio !== undefined) {
    expect(Array.isArray(stdio)).toBe(true)
    expect((stdio as unknown[]).some(entry => entry === "inherit" || typeof entry === "number")).toBe(false)
  }
}

describe("hidden child processes", () => {
  test("worker commands keep literal arguments and only open a shell on request", () => {
    onPlatform("win32")
    const spy = spyOn(childProcess, "spawn").mockReturnValue({} as never)
    restores.push(() => spy.mockRestore())
    const options = { cwd: "/work", env: {}, detached: false }
    const hidden: childProcess.SpawnOptions = { ...options, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    spawnWorkerCommand("tool", ["a & b"], false, options)
    expect(spy.mock.calls[0]).toEqual(["tool", ["a & b"], hidden])
    spawnWorkerCommand("echo a & echo b", [], true, options)
    expect(spy.mock.calls[1]).toEqual([
      process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", '"echo a & echo b"'],
      { ...hidden, windowsVerbatimArguments: true },
    ])
    onPlatform("linux")
    spawnWorkerCommand("echo hi", [], true, options)
    expect(spy.mock.calls[2]).toEqual(["/bin/sh", ["-c", "echo hi"], hidden])
  })

  test("runFileSync spawns hidden, without a shell, on its own pipes", () => {
    const calls = stubSpawnSync("out\n")
    expect(runFileSync("tool", ["--flag"], 1_000)).toBe("out\n")
    expect(calls()).toHaveLength(1)
    const [file, args, options] = calls()[0]!
    expect([file, [...args]]).toEqual(["tool", ["--flag"]])
    expectHidden(options)
    expect(options.stdio).toEqual(["ignore", "pipe", "pipe"])
    expect(options.timeout).toBe(1_000)
  })

  test("runFile spawns hidden and without a shell", async () => {
    const spy = spyOn(childProcess, "execFile").mockImplementation(((...args: unknown[]) => {
      (args[3] as (error: Error | null, stdout: string, stderr: string) => void)(null, "done", "")
      return {} as childProcess.ChildProcess
    }) as never)
    restores.push(() => spy.mockRestore())
    expect(await runFile("tool", ["a"], { cwd: "/work", timeoutMs: 250 })).toBe("done")
    const [file, args, options] = spy.mock.calls[0] as unknown as ExecFileCall
    expect([file, [...args]]).toEqual(["tool", ["a"]])
    expectHidden(options)
    expect(options.cwd).toBe("/work")
    expect(options.timeout).toBe(250)
  })

  test("runFileSync returns stdout only for a successful exit", () => {
    expect(runFileSync(process.execPath, ["-e", "process.stdout.write('ok')"], 10_000)).toBe("ok")
    expect(runFileSync(process.execPath, ["-e", "process.stderr.write('no'); process.exit(3)"], 10_000)).toBeUndefined()
    expect(runFileSync("cursor-provider-no-such-command", [], 10_000)).toBeUndefined()
  })

  test("runFile rejects a failed command and marks a timeout as killed", async () => {
    expect(await runFile(process.execPath, ["-e", "process.stdout.write('ok')"], { cwd: process.cwd(), timeoutMs: 10_000 })).toBe("ok")
    const settle = (promise: Promise<string>) => promise.then(() => undefined, (error: unknown) => error as { code?: unknown; killed?: boolean })
    const failed = await settle(runFile(process.execPath, ["-e", "process.exit(2)"], { cwd: process.cwd(), timeoutMs: 10_000 }))
    expect(failed?.code).toBe(2)
    expect(failed?.killed).toBe(false)
    const timedOut = await settle(runFile(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { cwd: process.cwd(), timeoutMs: 200 }))
    expect(timedOut?.killed).toBe(true)
  })

  test("every git command of a turn's context runs hidden", async () => {
    const replies: Record<string, string> = {
      "rev-parse --show-toplevel": "/repo\n",
      "remote -v": "origin\tgit@example.com:owner/name.git (fetch)\n",
      "rev-parse --abbrev-ref HEAD": "main\n",
      "status --porcelain -b": "## main\n",
    }
    const spy = spyOn(childProcess, "execFile").mockImplementation(((...args: unknown[]) => {
      const stdout = replies[(args[1] as string[]).join(" ")]
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void
      callback(stdout === undefined ? new Error("unexpected git command") : null, stdout ?? "", "")
      return {} as childProcess.ChildProcess
    }) as never)
    restores.push(() => spy.mockRestore())
    const facts = await collectGit("/repo/sub")
    expect(facts.gitRepos[0]?.branch_name).toBe("main")
    expect(facts.statusComplete).toBe(true)
    const calls = spy.mock.calls as unknown as ExecFileCall[]
    expect(calls.map(call => call[1].join(" "))).toEqual(Object.keys(replies))
    for (const [file, , options] of calls) {
      expect(file).toBe("git")
      expectHidden(options)
    }
  })

  test("Windows reads MachineGuid with the system reg.exe, hidden and without cmd.exe, and keeps the device id", () => {
    onPlatform("win32")
    const systemRoot = process.env.SystemRoot
    process.env.SystemRoot = "C:\\Windows"
    restores.push(() => {
      if (systemRoot === undefined) delete process.env.SystemRoot
      else process.env.SystemRoot = systemRoot
    })
    const guid = "4c4c4544-0036-3610-8052-b4c04f4e4d32"
    const calls = stubSpawnSync(`\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    ${guid}\r\n\r\n`)
    resetDeviceIdsForTests()
    // Every release so far hashed the parsed text with the type name in it.
    expect(getDeviceIds().machineId).toBe(sha256(`REG_SZ${guid}`))
    expect(calls()).toHaveLength(1)
    const [file, args, options] = calls()[0]!
    expect(file).toBe("C:\\Windows\\System32\\reg.exe")
    expect([...args]).toEqual(["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"])
    expectHidden(options)
  })

  test("a failed registry read falls back like before", () => {
    onPlatform("win32")
    stubSpawnSync("ERROR: The system was unable to find the specified registry key or value.", 1)
    resetDeviceIdsForTests()
    const { machineId, macMachineId } = getDeviceIds()
    expect(machineId).toMatch(/^[0-9a-f]{64}$/)
    if (macMachineId !== undefined) expect(machineId).toBe(macMachineId)
  })

  test("macOS reads IOPlatformUUID with ioreg, hidden and without a shell", () => {
    onPlatform("darwin")
    const calls = stubSpawnSync('+-o Mac  <class IOPlatformExpertDevice>\n    "IOPlatformUUID" = "AB12CD34-0000-1111-2222-333344445555"\n')
    resetDeviceIdsForTests()
    expect(getDeviceIds().machineId).toBe(sha256("ab12cd34-0000-1111-2222-333344445555"))
    const [file, args, options] = calls()[0]!
    expect([file, [...args]]).toEqual(["ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]])
    expectHidden(options)
  })

  test.if(process.platform === "win32")("the real registry read yields the released Windows derivation", () => {
    const out = childProcess.execFileSync("reg.exe", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], {
      encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    })
    const guid = /MachineGuid\s+REG_SZ\s+(\S+)/.exec(out)?.[1]
    expect(guid).toBeDefined()
    resetDeviceIdsForTests()
    expect(getDeviceIds().machineId).toBe(sha256(`REG_SZ${guid}`))
  })

  test.if(process.platform === "darwin")("the real ioreg read yields the released macOS derivation", () => {
    const out = childProcess.execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
      encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    })
    const uuid = /"IOPlatformUUID" = "([^"]+)"/.exec(out)?.[1]
    expect(uuid).toBeDefined()
    resetDeviceIdsForTests()
    expect(getDeviceIds().machineId).toBe(sha256(uuid!.toLowerCase()))
  })

  test.if(process.platform === "win32")("a console-less host starts its children without a console window", async () => {
    // The issue's setup: a parent without a console (detached), whose plain
    // child gets a new console window. The control proves the probe sees it.
    const parent = childProcess.spawn(
      process.execPath,
      [path.join(import.meta.dir, "fixtures", "windows-console", "parent.ts")],
      { detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
    )
    let stdout = ""
    let stderr = ""
    parent.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk })
    parent.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk })
    const status = await new Promise<number | null>((resolve, reject) => {
      parent.once("error", reject)
      parent.once("close", resolve)
    })
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" })
    expect(JSON.parse(stdout)).toEqual({ parent: "none", hiddenSync: "none", hiddenAsync: "none", control: "window" })
  }, 90_000)

  test("git context runs the real git without a shell", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-git-"))
    try {
      childProcess.execFileSync("git", ["init", "-q"], { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
      fs.mkdirSync(path.join(root, "sub dir"))
      const facts = await collectGit(path.join(root, "sub dir"))
      expect(facts.statusComplete).toBe(true)
      expect(facts.gitRepos).toHaveLength(1)
      expect(path.basename(facts.gitRepos[0]!.path)).toBe(path.basename(root))
      expect(facts.repositoryInfo[0]?.is_local).toBe(true)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test("Windows trusts a PID without running ps", () => {
    onPlatform("win32")
    const calls = stubSpawnSync("00:01\n")
    expect(pidReusedSince(4321, Date.now() - 60 * 60_000)).toBe(false)
    expect(calls()).toHaveLength(0)
  })

  test("POSIX checks a PID's age with a hidden ps", () => {
    onPlatform("linux")
    const calls = stubSpawnSync("00:01\n")
    expect(pidReusedSince(4321, Date.now() - 60 * 60_000)).toBe(true)
    const [file, args, options] = calls()[0]!
    expect([file, [...args]]).toEqual(["ps", ["-o", "etime=", "-p", "4321"]])
    expectHidden(options)
  })
})
