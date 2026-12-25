import { afterAll, beforeAll, expect, setDefaultTimeout } from "bun:test"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { noteProcess } from "./diagnostics.js"
import { systemPath } from "./system-path.js"
import { posixOnly } from "./platform.js"

export const root = path.resolve(import.meta.dir, "..")
const fixtures = path.join(import.meta.dir, "fixtures/review-publish")
export const SYSTEM_PATH = systemPath()
export const head = "b".repeat(40)
export const otherHead = "c".repeat(40)

function selectedPython(): string {
  const result = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" })
  const found = (result.stdout || "").trim()
  if (result.status !== 0 || !found.startsWith("/")) throw new Error(result.stderr || "python3 is required")
  return found
}

// The publisher needs an absolute POSIX interpreter, `fcntl` and shebangs; it does not run on Windows.
export const python = posixOnly ? "" : selectedPython()

/** The publisher with its own JWT, HTTP and `gh` requests, answered by the fake `gh`. */
export function publisherArgs(args: string[], script = path.join(root, "scripts/review-publish.py")): string[] {
  return [path.join(fixtures, "publisher.py"), "run", script, ...args]
}

/**
 * Forks a process for each run from a Python that has its imports loaded, and
 * waits for it like `spawnSync`. A test that holds or kills a run starts its
 * own with `publisherArgs`.
 */
class Publisher {
  private readonly directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-publisher-"))
  private readonly pipe = path.join(this.directory, "requests")
  private readonly server: ChildProcess
  private readonly requests: number

  constructor() {
    const made = spawnSync("mkfifo", [this.pipe], { encoding: "utf8" })
    if (made.status !== 0) throw new Error(made.stderr || "mkfifo failed")
    const log = fs.openSync(path.join(this.directory, "log"), "w")
    this.server = spawn(python, [path.join(fixtures, "publisher.py"), "serve", this.directory], { stdio: ["ignore", log, log], detached: true })
    fs.closeSync(log)
    this.requests = this.until("start", () => this.connect())
  }

  run(script: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    const file = (name: string) => path.join(this.directory, name)
    fs.rmSync(file("status"), { force: true })
    this.send({ script, args, cwd, env })
    const status = this.until(`run ${args[0]}`, () => {
      if (fs.existsSync(file("status"))) return Number(fs.readFileSync(file("status"), "utf8"))
      const alive = this.connect()
      if (alive === undefined) throw this.failure("stopped")
      fs.closeSync(alive)
    })
    return noteProcess([path.basename(script), ...args].join(" "), {
      status, stdout: fs.readFileSync(file("stdout"), "utf8"), stderr: fs.readFileSync(file("stderr"), "utf8"),
    })
  }

  async stop() {
    const exited = this.server.exitCode !== null || new Promise((resolve) => this.server.once("exit", resolve))
    fs.closeSync(this.requests)
    await exited
    fs.rmSync(this.directory, { recursive: true, force: true })
  }

  /** Through the pipe alone: the environment must not reach a file. */
  private send(request: { script: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }): void {
    const line = Buffer.from(`${JSON.stringify(request)}\n`)
    let sent = 0
    this.until("take a request", () => {
      try {
        sent += fs.writeSync(this.requests, line, sent)
      } catch (error) {
        // A full pipe takes the rest once the server has read some.
        if ((error as NodeJS.ErrnoException).code === "EPIPE") throw this.failure("stopped")
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error
      }
      return sent === line.length || undefined
    })
  }

  /** Undefined while no process reads the pipe. */
  private connect(): number | undefined {
    try {
      return fs.openSync(this.pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENXIO") throw error
    }
  }

  private until<T>(what: string, poll: () => T | undefined): T {
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; Bun.sleepSync(1)) {
      const value = poll()
      if (value !== undefined) return value
    }
    // With the run it is waiting for, which would outlive it.
    stopProcess(this.server)
    throw this.failure(`did not ${what} within 60 s`)
  }

  private failure(what: string): Error {
    return new Error(`The publisher server ${what}: ${fs.readFileSync(path.join(this.directory, "log"), "utf8")}`)
  }
}
let publisher: Publisher | undefined

/**
 * Environment of a test about what reaches `gh`: its token, its request and no
 * App key. Each request starts the fake as a process instead of being answered
 * in the publisher's.
 */
export const realGh = { REVIEW_TEST_REAL_GH: "1" }

function generateAppKey(): { pem: Buffer; pub: Buffer } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-app-key-"))
  const pemPath = path.join(directory, "app.pem")
  const pubPath = path.join(directory, "app.pub")
  try {
    const generated = spawnSync("openssl", ["genrsa", "-out", pemPath, "2048"], { encoding: "utf8" })
    if (generated.status !== 0) throw new Error(generated.stderr || "openssl genrsa failed")
    const derived = spawnSync("openssl", ["rsa", "-in", pemPath, "-pubout", "-out", pubPath], { encoding: "utf8" })
    if (derived.status !== 0) throw new Error(derived.stderr || "openssl rsa failed")
    return { pem: fs.readFileSync(pemPath), pub: fs.readFileSync(pubPath) }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

// One key for the file. A fixture that generated its own and failed, with no
// openssl, left the directory it had just created behind.
let appKey: { pem: Buffer; pub: Buffer } | undefined

/** Call once in each test file that runs the publisher. */
export function usePublisher(): void {
  // Each case spawns Python, Bash or Git several times; Bun's 5 s default fails
  // under ordinary machine load, unevenly across cases.
  setDefaultTimeout(30_000)
  beforeAll(() => {
    if (posixOnly) return
    appKey = generateAppKey()
    publisher = new Publisher()
  })
  afterAll(async () => {
    await publisher?.stop()
    publisher = undefined
  })
}

function writeAppKey(state: string): void {
  if (!appKey) throw new Error("The test app key was not generated")
  fs.writeFileSync(path.join(state, "app.pem"), appKey.pem)
  fs.chmodSync(path.join(state, "app.pem"), 0o600)
  fs.writeFileSync(path.join(state, "app.pub"), appKey.pub)
  fs.writeFileSync(path.join(state, "app-id"), "12345\n")
}

export function withApp(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env }
  if (next.REVIEW_APP_UNCONFIGURED === "1") {
    delete next.REVIEW_APP_UNCONFIGURED
    for (const key of Object.keys(next)) {
      if (key.startsWith("REVIEW_APP_")) delete next[key]
    }
    return next
  }
  const state = next.GH_STATE ? String(next.GH_STATE) : ""
  const pemPath = state ? path.join(state, "app.pem") : ""
  if (!next.REVIEW_APP_ID) next.REVIEW_APP_ID = "12345"
  if (next.REVIEW_APP_INSTALLATION_ID === undefined) next.REVIEW_APP_INSTALLATION_ID = "67890"
  const omit = next.REVIEW_APP_OMIT_KEY === "1"
  delete next.REVIEW_APP_OMIT_KEY
  if (omit) {
    delete next.REVIEW_APP_PRIVATE_KEY
    delete next.REVIEW_APP_PRIVATE_KEY_FILE
    return next
  }
  if (!next.REVIEW_APP_PRIVATE_KEY && !next.REVIEW_APP_PRIVATE_KEY_FILE && pemPath && fs.existsSync(pemPath)) {
    next.REVIEW_APP_PRIVATE_KEY = fs.readFileSync(pemPath, "utf8")
  }
  return next
}

export function processEnvWithoutCredentials(): NodeJS.ProcessEnv {
  // A cloud agent injects its own REVIEW_APP_* credentials into every process,
  // and a developer can have a GitHub token set. The fake boundary verifies
  // against fixture values, so no ambient credential may reach the publisher; a
  // test that names one still wins.
  return Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^REVIEW_APP_|KEY|TOKEN|SECRET|PASSW|CREDENTIAL/i.test(name)))
}

export function run(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd = root,
  script = path.join(root, "scripts/review-publish.py"),
): { status: number; stdout: string; stderr: string } {
  const artifacts = env.REVIEW_ARTIFACT_DIR || path.join(env.GH_STATE ? path.dirname(String(env.GH_STATE)) : path.dirname(path.resolve(cwd, args[1] || "unused")), "retained")
  if (!publisher) throw new Error("Call usePublisher() in this test file")
  return publisher.run(script, args, cwd,
    withApp({ ...processEnvWithoutCredentials(), PYTHONDONTWRITEBYTECODE: "1", REVIEW_ARTIFACT_DIR: artifacts, ...env }))
}

export function runComplete(env: NodeJS.ProcessEnv, ...args: string[]) {
  return run(args, env, root, path.join(root, "scripts/complete-resolutions.py"))
}

export function writeGh(bin: string): void {
  fs.mkdirSync(bin)
  writeAppKey(path.join(path.dirname(bin), "state"))
  fs.writeFileSync(path.join(bin, "gh"), `#!${python}\n${fs.readFileSync(path.join(fixtures, "gh.py"), "utf8")}`)
  fs.chmodSync(path.join(bin, "gh"), 0o755)
}

export function previewDigest(stderr: string): string {
  const match = stderr.match(/PREVIEW_SHA256=([0-9a-f]{64})/)
  if (!match?.[1]) throw new Error(stderr)
  return match[1]
}

export function approve(payload: string, approval: string, env: NodeJS.ProcessEnv) {
  const shown = run(["show", payload], env)
  expect(shown.status, shown.stderr).toBe(0)
  return run(["approve", payload, approval, previewDigest(shown.stderr)], env)
}

export function draft(
  comments: Array<{ path: string; line: number; side: string; body: string }>,
  body = "Summary of the checked diff.\n",
  pull = 156,
): string {
  return JSON.stringify(
    {
      owner: "oakimov",
      repo: "cursor-opencode-provider",
      pull,
      base: "a".repeat(40),
      head,
      runtime: "linux",
      event: "COMMENT",
      body,
      comments,
    },
    null,
    2,
  ) + "\n"
}

/** Existing publication races also exercise recovery of pre-gate retained bytes. */
export function writeLegacyPayload(payload: string, text: string): void {
  const value = JSON.parse(text)
  const body = value.body.trim()
  const material = { ...value, event: "COMMENT", body, result: value.result ?? null }
  const keys = new Set<string>()
  JSON.stringify(material, (key, item) => { keys.add(key); return item })
  const identity = createHash("sha256").update(JSON.stringify(material, [...keys].sort())).digest("hex")
  value.body = `${body}\n\n<!-- cursor-review:${identity} -->\n`
  const raw = JSON.stringify(value, null, 2) + "\n"
  fs.writeFileSync(payload, raw)
  const retained = path.join(path.dirname(payload), "retained", `preview-${createHash("sha256").update(raw).digest("hex")}`)
  fs.mkdirSync(retained, { recursive: true })
  fs.writeFileSync(path.join(retained, "payload.json"), raw)
  fs.writeFileSync(path.join(retained, "payload.json.preview"), raw)
  fs.writeFileSync(path.join(retained, ".retention.json"), JSON.stringify({
    kind: "cursor-review-artifacts-v1", identities: [identity], posted: {}, state: "pending",
  }))
}

export function evidenceLedger(result: ReturnType<typeof structuredResult>) {
  return {
    version: 3,
    revision: result.head,
    diagnostics: result.checks.filter(check => check.status === "failed").map((check, index) => ({
      id: `check-${index}`, check: check.name, observation: check.detail,
      classification: "failure" in check ? "environment" : "defect",
      basis: "failure" in check ? "The capability probe establishes the environment cause." : "The command failure is caused by the publication defect below.",
      candidates: "failure" in check ? [] : result.findings.map(finding => finding.id),
    })),
    behaviors: [{
      id: "publication", summary: "Synthetic publication fixture",
      contract: [{ path: "scripts/review-publish.py", line: 1, note: "Only the approved review is sent." }],
      scenarios: [{
        id: "fixture", category: "publication", applicable: true, reason: "",
        expected: "The pinned operation is sent once.", observed: "Fixture observation.",
        evidence: "synthetic", downstream: "Fixture receipt is checked.",
      }], uncovered: [],
    }],
    candidates: result.findings.map(finding => ({
      id: finding.id, behavior: "publication", disposition: "actionable",
      observation: finding.explanation, contract: "The approved operation is pinned.",
      trigger: finding.trigger, causalPath: finding.explanation,
      consequence: finding.consequence, violation: "A replacement is sent.",
      evidenceKind: "synthetic", setup: "synthetic", provenance: "introduced",
      policyConflict: false, citedRequirement: "",
      assessment: { head: result.head, status: "present", basis: finding.explanation, elsewhere: [] },
    })),
    omissions: [], omissionsNone: "Fixture omission pass completed.",
    retries: [], retriesNone: "No refresh operation in this fixture.",
    passes: {
      candidatesValidated: result.outcome !== "incomplete",
      omissionsAnalyzed: result.outcome !== "incomplete",
      failedWorkAnalyzed: result.outcome !== "incomplete",
    },
  }
}

/** Supply explicit valid evidence for tests whose subject is another publication guard. */
export function renderReview(source: string, payload: string, env: NodeJS.ProcessEnv) {
  const result = JSON.parse(fs.readFileSync(source, "utf8"))
  fs.writeFileSync(path.join(path.dirname(source), "ledger.json"), JSON.stringify(evidenceLedger(result)))
  return run(["render", source, payload], env)
}

export function postBodies(state: string): string {
  const file = path.join(state, "post-bodies")
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
}

export function freshReview(prefix: string): { directory: string; payload: string; approval: string; bin: string; state: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const payload = path.join(directory, "payload.json")
  const approval = path.join(directory, "approval.json")
  const bin = path.join(directory, "bin")
  const state = path.join(directory, "state")
  fs.mkdirSync(state)
  fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
  fs.writeFileSync(path.join(state, "head"), head + "\n")
  writeGh(bin)
  return { directory, payload, approval, bin, state }
}

export function installDraft(
  payload: string,
  approval: string,
  env: NodeJS.ProcessEnv,
  pull: number,
  summary: string,
  comment: string,
) {
  writeLegacyPayload(
    payload,
    draft([{ path: "scripts/review-publish.py", line: 44, side: "RIGHT", body: comment }], summary, pull),
  )
  const stamped = run(["stamp", payload], env)
  expect(stamped.status, stamped.stderr).toBe(0)
  const approved = approve(payload, approval, env)
  expect(approved.status, approved.stderr).toBe(0)
}

export function callsOf(state: string): string[] {
  const file = path.join(state, "calls")
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []
}

export function postsOf(state: string): number {
  return callsOf(state).filter((line) => /^POST repos\/\S+\/pulls\/\d+\/reviews$/.test(line)).length
}

export function tokenSha(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

export function callAuth(state: string): string[] {
  const file = path.join(state, "call-auth")
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []
}

export function credentialRows(state: string, stdout: string, stderr: string, secret: string) {
  const calls = callsOf(state)
  const auth = callAuth(state)
  const data = calls.flatMap((call, index) => (
    call.includes("access_tokens") || call.endsWith("/installation") ? [] : [auth[index] ?? "missing"]
  ))
  return {
    paired: auth.length === calls.length && calls.length > 0,
    missing: auth.includes("missing"),
    data,
    leaked: `${stdout}${stderr}`.includes(secret),
  }
}

function sleep(ms: number): void {
  Bun.sleepSync(ms)
}

export function waitFor(label: string, predicate: () => boolean): void {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > 8000) throw new Error(`timed out waiting for ${label}`)
    sleep(50)
  }
}

export function publicationLock(approval: string): string {
  const record = JSON.parse(fs.readFileSync(approval, "utf8")) as { owner: string; repo: string; pull: number; identity: string }
  const key = createHash("sha256").update(`${record.owner}/${record.repo}#${record.pull}:${record.identity}`).digest("hex")
  const directory = path.join(path.dirname(approval), ".review-publish")
  fs.mkdirSync(directory, { recursive: true })
  return path.join(directory, `${key}.lock`)
}

export function holdLock(lock: string): { release: () => Promise<void> } {
  const held = `${lock}.held`
  const releaseFlag = `${lock}.release`
  const child = spawn(python, ["-c", `
import fcntl, os, sys, time
lock, held, release = sys.argv[1:]
fd = open(lock, "a+")
fcntl.flock(fd, fcntl.LOCK_EX)
open(held, "w", encoding="utf-8").write("held\\n")
while not os.path.exists(release):
    time.sleep(0.05)
fcntl.flock(fd, fcntl.LOCK_UN)
fd.close()
`, lock, held, releaseFlag])
  waitFor("lock holder", () => fs.existsSync(held))
  return {
    async release() {
      fs.writeFileSync(releaseFlag, "go\n")
      const started = Date.now()
      while (Date.now() - started < 2000) {
        try {
          process.kill(child.pid ?? 0, 0)
        } catch {
          return
        }
        await Bun.sleep(20)
      }
      child.kill("SIGKILL")
    },
  }
}

export function spawnPost(payload: string, approval: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(python, publisherArgs(["post", payload, approval]), {
    cwd: root,
    detached: true,
    env: withApp({ ...processEnvWithoutCredentials(), PYTHONDONTWRITEBYTECODE: "1", REVIEW_TEST_LOCK_WAIT: path.join(String(env.GH_STATE), "lock-wait"), REVIEW_ARTIFACT_DIR: env.REVIEW_ARTIFACT_DIR || path.join(env.GH_STATE ? path.dirname(String(env.GH_STATE)) : path.dirname(payload), "retained"), ...env }),
  })
}

export function stopProcess(child: ChildProcess | undefined): void {
  if (!child?.pid || child.exitCode !== null) return
  try { process.kill(-child.pid, "SIGKILL") } catch { /* already gone */ }
}

export function collect(child: ChildProcess): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk) => { stdout += chunk })
    child.stderr?.on("data", (chunk) => { stderr += chunk })
    child.on("close", (status) => resolve({ status: status ?? 1, stdout, stderr }))
  })
}

export function documentedPublishCommands(): string[] {
  const doc = fs.readFileSync(path.join(root, "docs/pr-review.md"), "utf8")
  const commands: string[] = []
  for (const block of doc.matchAll(/```bash\n([\s\S]*?)```/g)) {
    for (const line of block[1].split("\n")) {
      const trimmed = line.trim()
      if (trimmed.startsWith("python3 scripts/review-publish.py ")) commands.push(trimmed)
    }
  }
  return commands
}

export function checkpointText(directory: string): string {
  const names = fs.readdirSync(path.join(directory, ".review-publish")).filter((name) => name.endsWith(".json"))
  expect(names).toHaveLength(1)
  return fs.readFileSync(path.join(directory, ".review-publish", names[0]!), "utf8")
}

export function queuedOnLock(child: ChildProcess, state: string): boolean {
  if (child.exitCode !== null || child.pid === undefined) return false
  // The holder owns the real lock before spawnPost. Observe the contender at
  // flock, after its approval peek, without depending on Linux's procfs.
  const marker = path.join(state, "lock-wait")
  return fs.existsSync(marker) && fs.readFileSync(marker, "utf8") === String(child.pid)
}

export function structuredResult(overrides: Record<string, unknown> = {}) {
  const finding = {
    id: "publish-lock",
    severity: "high",
    rule: "resource-lifecycle",
    path: "scripts/review-publish.py",
    line: 44,
    side: "RIGHT",
    title: "Replacement approval is sent to the locked pull request",
    explanation: "The lookup reload accepts another valid approval.",
    trigger: "Replace both files during the reviews GET.",
    consequence: "The replacement text is posted on the original pull request.",
    evidence: "reproduced",
    verification: "Hold the reviews GET and expect no POST.",
  }
  return {
    owner: "oakimov",
    repo: "cursor-opencode-provider",
    pull: 156,
    base: "a".repeat(40),
    head,
    runtime: "linux",
    outcome: "findings",
    checks: [
      { name: "diff", status: "passed", detail: "Read the changed files and their callers." },
      { name: "adversarial", status: "passed", detail: "Traced the operation through denial, replacement, partial delivery and retry." },
      { name: "isolated-check", status: "passed", detail: "Install, build, typecheck, and unit tests passed.", exitCode: 0 },
    ],
    limitations: ["Live OpenCode was not required for this diff."],
    diff: [{ path: "scripts/review-publish.py", line: 44, side: "RIGHT" }],
    prior: [],
    findings: [finding],
    mutations: [],
    ...overrides,
  }
}

export function resolutionDraft(fixture: ReturnType<typeof freshReview>, statuses = ["fixed"], extra: NodeJS.ProcessEnv = {}) {
  const { directory, payload, bin, state } = fixture
  const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, ...extra }
  const threads = statuses.map((_, index) => ({
    id: `PRRT_fixture${index}`,
    isResolved: false,
    pullRequest: { number: 156, repository: { nameWithOwner: "oakimov/cursor-opencode-provider" } },
    comments: [
      { id: `original-${index}`, url: `https://github.com/oakimov/cursor-opencode-provider/pull/156#discussion_r${10 + index}`, body: "Earlier review finding", updatedAt: "2026-01-01T00:00:00Z" },
      { id: `reply-${index}`, url: `https://github.com/oakimov/cursor-opencode-provider/pull/156#discussion_r${20 + index}`, body: "The author says this is addressed; verify the current code.", updatedAt: "2026-01-02T00:00:00Z" },
    ],
  }))
  fs.writeFileSync(path.join(state, "threads.json"), JSON.stringify(threads))
  const inventory = run(["threads", "oakimov", "cursor-opencode-provider", "156"], env)
  expect(inventory.status, inventory.stderr).toBe(0)
  const snapshots = JSON.parse(inventory.stdout) as { head: string; threads: Array<{ id: string; snapshot: string; comments: unknown[] }> }
  expect(snapshots.head).toBe(head)
  expect(snapshots.threads.map((item) => item.comments.length)).toEqual(statuses.map(() => 2))
  const result = structuredResult({
    outcome: "clean", findings: [],
    prior: statuses.map((status, index) => ({ id: `earlier-${index}`, status, source: threads[index]!.comments[0]!.url, note: "Verified the current branch against its contract and regression test." })),
    mutations: statuses.map((_, index) => ({
      action: "resolve", thread: threads[index]!.id, finding: `earlier-${index}`,
      snapshot: snapshots.threads[index]!.snapshot,
      body: "The earlier finding is addressed at the reviewed head.",
      evidence: "scripts/review-publish.py:1; test/review-publish.test.ts:1",
    })),
  })
  const source = path.join(directory, "result.json")
  fs.writeFileSync(source, JSON.stringify(result))
  const rendered = renderReview(source, payload, env)
  expect(rendered.status, rendered.stderr).toBe(0)
  expect(run(["stamp", payload], env).status).toBe(0)
  return { env, result, source, threads }
}

export function resolutionsOf(state: string): string[] {
  const file = path.join(state, "resolves")
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []
}
