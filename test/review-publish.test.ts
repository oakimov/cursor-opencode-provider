import { describe, expect, it } from "bun:test"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { posixOnly } from "./platform.js"
import {
  approve,
  callsOf,
  checkpointText,
  collect,
  credentialRows,
  documentedPublishCommands,
  draft,
  evidenceLedger,
  freshReview,
  head,
  holdLock,
  installDraft,
  otherHead,
  postBodies,
  postsOf,
  previewDigest,
  processEnvWithoutCredentials,
  publicationLock,
  publisherArgs,
  python,
  queuedOnLock,
  renderReview,
  realGh,
  resolutionDraft,
  root,
  run,
  runComplete,
  spawnPost,
  stopProcess,
  structuredResult,
  SYSTEM_PATH,
  tokenSha,
  usePublisher,
  waitFor,
  withApp,
  writeGh,
  writeLegacyPayload,
} from "./review-publish-fixture.js"
import { waitUntil } from "./wait-until.js"

usePublisher()

describe.skipIf(posixOnly)("review publication", () => {
  it("keeps inherited credentials out of the publisher process and request", () => {
    expect(processEnvWithoutCredentials({
      PATH: "tools", TMPDIR: "scratch", OPENCODE_AUTH_CONTENT: "login", GIT_CONFIG_VALUE_0: "login",
      HTTPS_PROXY: "login", REVIEW_APP_ID: "123", GH_TOKEN: "login", SIGNING_PASSPHRASE: "login",
    })).toEqual({ PATH: "tools", TMPDIR: "scratch" })
  })

  it("reports App configuration without reading credentials or calling GitHub", () => {
    const { directory, bin, state } = freshReview("review-auth-info-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_TOKEN: "synthetic-user-token" }
    try {
      const result = run(["auth-info"], env)
      expect(result.status, result.stderr).toBe(0)
      const info = JSON.parse(result.stdout)
      expect(info.publication_source).toBe("GitHub App installation")
      expect(info.read_source).toBe("GH_TOKEN")
      expect(info.permission_verification).toBe("not checked")
      expect(result.stdout + result.stderr).not.toContain("synthetic-user-token")
      expect(result.stdout + result.stderr).not.toContain("PRIVATE KEY-----")
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("neither passes the developer's own credentials to the publisher nor writes its environment to a file", () => {
    const { directory, bin, state } = freshReview("review-ambient-")
    // More than a pipe holds at once.
    const ambient = { GH_TOKEN: "ambient-user-token", REVIEW_TEST_AMBIENT: `ambient-setting-${"x".repeat(100_000)}` }
    try {
      Object.assign(process.env, ambient)
      const result = run(["auth-info"], { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state })
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout).read_source).not.toBe("GH_TOKEN")
      const saved = (fs.readdirSync(os.tmpdir(), { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name))
      expect(saved.some((file) => file.includes("review-publisher-"))).toBe(true)
      expect(saved.filter((file) => fs.readFileSync(file).includes("ambient-"))).toEqual([])
    } finally {
      for (const name of Object.keys(ambient)) delete process.env[name]
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects installation credentials in review text before calling GitHub", () => {
    const { directory, payload, bin, state } = freshReview("review-installation-scan-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      for (const prefix of ["ghs_", "ghu_", "gho_", "ghr_"]) {
        writeLegacyPayload(payload, draft([], prefix + "synthetic_token\n"))
        expect(run(["stamp", payload], env).status).toBe(3)
      }
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("publishes with stateless installation tokens, Bearer JWT requests and repository-scoped permissions", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-stateless-app-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, ...realGh, GH_STATELESS: "1" }
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P2. The approved review uses the configured App.")
      const posted = run(["post", payload, approval], env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(posted.stdout).toContain("#pullrequestreview-1")
      expect(JSON.parse(fs.readFileSync(path.join(state, "mint-body"), "utf8"))).toEqual({
        repositories: ["cursor-opencode-provider"],
      })
      expect(JSON.parse(fs.readFileSync(path.join(state, "app-http"), "utf8").trim())).toEqual({
        method: "POST", endpoint: "/app/installations/67890/access_tokens", bearer: true,
      })
      expect(fs.readFileSync(path.join(state, "saw-app-key"), "utf8")).toBe("0")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("refuses a minted token without review-write permission and redacts a rejected stateless token", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-app-grant-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_STATELESS: "1" }
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P2. A wrong App grant cannot publish.")
      const readOnly = run(["post", payload, approval], { ...env, GH_STATELESS: "0", GH_READ_ONLY: "1" })
      expect(readOnly.status).toBe(4)
      expect(readOnly.stderr).toContain("Pull requests: write")
      expect(postsOf(state)).toBe(0)
      const denied = run(["post", payload, approval], { ...env, GH_FORBIDDEN: "1" })
      expect(denied.status).toBe(1)
      expect(denied.stderr).toContain("HTTP 403")
      expect(denied.stderr).not.toContain("synthetic.Header-with_dash.signature")
      expect(checkpointText(directory)).toContain('"state": "rejected"')
      const again = run(["post", payload, approval], env)
      expect(again.status, again.stderr).toBe(0)
      expect(postsOf(state)).toBe(2)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("publishes and recovers later-page receipts with gh that has no slurp flag", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-legacy-pages-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_LEGACY_PAGES: "1" }
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P2. Read every page before deciding whether to send.")
      const delivered = run(["post", payload, approval], { ...env, GH_FAIL: "1", GH_COMMIT: "1" })
      expect(delivered.status, delivered.stderr).toBe(0)
      expect(delivered.stdout).toContain("#pullrequestreview-1")
      expect(postsOf(state)).toBe(1)
      const recovered = run(["post", payload, approval], env)
      expect(recovered.status, recovered.stderr).toBe(0)
      expect(recovered.stdout).toContain("REVIEW_ALREADY_POSTED=1")
      expect(recovered.stdout).toContain("#pullrequestreview-1")
      expect(recovered.stdout).toContain("#discussion_r10")
      expect(postsOf(state)).toBe(1)
      expect(checkpointText(directory)).toContain('"state": "posted"')
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("refuses partial, malformed, non-array or empty paginated lookups before posting", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-bad-pages-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_LEGACY_PAGES: "1" }
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P2. Invalid lookup output cannot authorize a send.")
      for (const fault of ["truncated", "object", "scalar", "empty", "failed"]) {
        const refused = run(["post", payload, approval], { ...env, GH_PAGE_FAULT: fault })
        expect(refused.status, `${fault}: ${refused.stderr}`).toBe(1)
        expect(postsOf(state)).toBe(0)
      }
      const retry = run(["post", payload, approval], env)
      expect(retry.status, retry.stderr).toBe(0)
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("does not accept a discussion comment as a submitted review receipt", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-wrong-vehicle-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_ISSUE_COMMENT_URL: "1" }
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "A submitted review must have a review receipt.")
      const refused = run(["post", payload, approval], env)
      expect(refused.status, `${refused.stdout}\n${refused.stderr}`).toBe(1)
      expect(refused.stdout).not.toContain("REVIEW_URL=")
      expect(checkpointText(directory)).toContain('"state": "posting"')
      const retry = run(["post", payload, approval], env)
      expect(retry.status).toBe(1)
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("does not render a clean verdict supported only by successful checks", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-test-only-"))
    const source = path.join(directory, "result.json")
    const payload = path.join(directory, "payload.json")
    const checks = [
      { name: "diff", status: "passed", detail: "The description matches the diff." },
      { name: "unit-tests", status: "passed", detail: "The full suite passed.", exitCode: 0 },
      { name: "isolated-check", status: "passed", detail: "The fixture isolated command passed.", exitCode: 0 },
    ]
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [], checks })) + "\n")
      const refused = renderReview(source, payload, {})
      expect(refused.status, refused.stderr).toBe(2)
      expect(refused.stderr).toContain("checks.adversarial")
      expect(fs.existsSync(payload)).toBe(false)
      checks.push({ name: "adversarial", status: "passed", detail: "Traced validation, partial updates, recovery and downstream consumption against the contract, with source checks and a fake-service reproduction." })
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [], checks })) + "\n")
      const rendered = renderReview(source, payload, {})
      expect(rendered.status, rendered.stderr).toBe(0)
      expect(JSON.parse(fs.readFileSync(payload, "utf8")).body).toContain("adversarial: passed.")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects command statuses that contradict their exit codes", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-exit-codes-"))
    const source = path.join(directory, "result.json")
    const payload = path.join(directory, "payload.json")
    try {
      for (const check of [
        { status: "passed", exitCode: 1 },
        { status: "failed", exitCode: 0 },
        { status: "skipped", exitCode: 0 },
        { status: "passed", exitCode: true },
        { status: "passed", exitCode: 0.5 },
      ]) {
        const result = structuredResult()
        const checks = [...result.checks, { name: "command", detail: "Recorded command result.", ...check }]
        fs.writeFileSync(source, JSON.stringify({ ...result, checks }))
        const refused = renderReview(source, payload, {})
        expect(refused.status, refused.stderr).toBe(2)
        expect(refused.stderr).toContain("checks[3].exitCode")
        expect(fs.existsSync(payload)).toBe(false)
      }
      const result = structuredResult()
      fs.writeFileSync(source, JSON.stringify({ ...result, checks: [...result.checks, {
        name: "command", status: "passed", detail: "The command exited successfully.", exitCode: 0,
      }] }))
      const rendered = renderReview(source, payload, {})
      expect(rendered.status, rendered.stderr).toBe(0)
      expect(JSON.parse(fs.readFileSync(payload, "utf8")).body).toContain("command: passed (exit 0).")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("keeps attributed baseline and environment failures visible in a clean code review", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-failure-cause-"))
    const source = path.join(directory, "result.json")
    const payload = path.join(directory, "payload.json")
    try {
      for (const cause of ["baseline", "environment"]) {
        const result = structuredResult({ outcome: "clean", findings: [] })
        const command = {
          name: "isolated-command", status: "failed", exitCode: 1,
          detail: "Install and build passed; the wrapper failed in isolation self-tests.",
          failure: { cause, evidence: "The same self-test fails on the base revision with the same namespace refusal; the changed recovery tests pass on both revisions." },
        }
        const checks = [...result.checks, command]
        fs.writeFileSync(source, JSON.stringify({ ...result, checks }))
        const rendered = renderReview(source, payload, {})
        expect(rendered.status, rendered.stderr).toBe(0)
        const body = JSON.parse(fs.readFileSync(payload, "utf8")).body as string
        expect(body).toContain("No actionable findings.")
        expect(body).toContain("isolated-command: failed (exit 1).")
        expect(body).toContain(`Failure cause: ${cause}.`)
        expect(body).toContain("same self-test fails on the base revision")
        fs.rmSync(payload)

        for (const invalid of [
          { ...command, failure: { cause, evidence: "" } },
          { ...command, failure: { cause: "unknown", evidence: "Not investigated." } },
          { ...command, failure: { cause: [], evidence: "Invalid attribution." } },
          { ...command, exitCode: undefined },
          { ...command, status: "passed", exitCode: 0 },
        ]) {
          fs.writeFileSync(source, JSON.stringify({ ...result, checks: [...result.checks, invalid] }))
          const refused = renderReview(source, payload, {})
          expect(refused.status, refused.stderr).toBe(2)
          expect(fs.existsSync(payload)).toBe(false)
        }
        // A failed command without established attribution still blocks clean.
        for (const name of ["diff", "adversarial"]) {
          fs.writeFileSync(source, JSON.stringify({ ...result, checks: [
            ...result.checks.filter((check) => check.name !== name), { ...command, name },
          ] }))
          const refused = renderReview(source, payload, {})
          expect(refused.status, refused.stderr).toBe(2)
          expect(refused.stderr).toContain(".failure")
        }
        const { failure: _failure, ...unattributed } = command
        fs.writeFileSync(source, JSON.stringify({ ...result, checks: [...result.checks, unattributed] }))
        expect(renderReview(source, payload, {}).status).toBe(2)
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("shows the exact payload and does not call GitHub before approval", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-show-"))
    const payload = path.join(directory, "payload.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    writeLegacyPayload(payload, draft([{ path: "scripts/configure-opencode.sh", line: 102, side: "RIGHT", body: "P1. A trailing allow lets env files through." }]))
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      const stamped = run(["stamp", payload], env)
      expect(stamped.status, stamped.stderr).toBe(0)
      expect(stamped.stdout).toContain("GitHub was not called.")
      const shown = run(["show", payload], env)
      expect(shown.status, shown.stderr).toBe(0)
      expect(shown.stdout).toBe(fs.readFileSync(payload, "utf8"))
      expect(previewDigest(shown.stderr)).toHaveLength(64)
      expect(fs.readFileSync(`${payload}.preview`, "utf8")).toBe(shown.stdout)
      expect(shown.stdout).toContain("scripts/configure-opencode.sh")
      expect(shown.stdout).toContain('"line": 102')
      expect(shown.stdout).toContain('"side": "RIGHT"')
      const missing = run(["post", payload, path.join(directory, "missing.json")], env)
      expect(missing.status).toBe(4)
      const denial = path.join(directory, "denial.json")
      const denied = run(["deny", denial], env)
      expect(denied.status, denied.stderr).toBe(0)
      const refused = run(["post", payload, denial], env)
      expect(refused.status).toBe(4)
      expect(callsOf(state)).toEqual([])
      expect(fs.existsSync(path.join(state, "calls"))).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("posts the approved comment on the approved commit and does not duplicate it", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-post-"))
    const payload = path.join(directory, "payload.json")
    const approval = path.join(directory, "approval.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    writeLegacyPayload(
      payload,
      draft([{ path: "scripts/configure-opencode.sh", line: 102, side: "RIGHT", body: "P1. A trailing allow lets env files through." }]),
    )
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      expect(run(["stamp", payload], env).status).toBe(0)
      const approved = approve(payload, approval, env)
      expect(approved.status, approved.stderr).toBe(0)
      expect(approved.stdout).toContain("GitHub was not called.")
      const posted = run(["post", payload, approval], env)
      expect(posted.status, `${posted.stdout}\n${posted.stderr}`).toBe(0)
      expect(posted.stdout).toContain("REVIEW_URL=https://github.com/oakimov/cursor-opencode-provider/pull/156#pullrequestreview-1")
      expect(posted.stdout).toContain("COMMENT_URL=https://github.com/oakimov/cursor-opencode-provider/pull/156#discussion_r10")
      const stored = JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))
      expect(stored).toHaveLength(1)
      expect(stored[0].request.commit_id).toBe(head)
      expect(stored[0].request.event).toBe("COMMENT")
      expect(stored[0].request.comments).toEqual([
        { path: "scripts/configure-opencode.sh", line: 102, side: "RIGHT", body: "P1. A trailing allow lets env files through." },
      ])
      const again = run(["post", payload, approval], env)
      expect(again.status, again.stderr).toBe(0)
      expect(again.stdout).toContain("REVIEW_ALREADY_POSTED=1")
      expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toHaveLength(1)
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("refuses a changed head or a changed payload", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-stale-"))
    const payload = path.join(directory, "payload.json")
    const approval = path.join(directory, "approval.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), otherHead + "\n")
    writeGh(bin)
    writeLegacyPayload(payload, draft([] , "No findings.\nThe checked diff does not show a defect in the files read.\n"))
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      const moved = run(["post", payload, approval], env)
      expect(moved.status).toBe(6)
      expect(postsOf(state)).toBe(0)
      fs.writeFileSync(path.join(state, "head"), head + "\n")
      const clean = run(["post", payload, approval], env)
      expect(clean.status, `${clean.stdout}\n${clean.stderr}`).toBe(0)
      expect(clean.stdout).toContain("REVIEW_URL=")
      const stored = JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))
      expect(stored[0].request.comments).toEqual([])
      fs.writeFileSync(payload, fs.readFileSync(payload, "utf8") + "\n")
      const edited = run(["post", payload, approval], env)
      expect(edited.status).toBe(5)
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("recovers a committed post that reported failure and does not send it again", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-partial-"))
    const payload = path.join(directory, "payload.json")
    const approval = path.join(directory, "approval.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    writeLegacyPayload(payload, draft([{ path: "scripts/isolated-check.sh", line: 4, side: "RIGHT", body: "P1. The check can read files outside its home." }]))
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_FAIL: "1" }
    try {
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      const committed = run(["post", payload, approval], { ...env, GH_COMMIT: "1" })
      expect(committed.status, `${committed.stdout}\n${committed.stderr}`).toBe(0)
      expect(committed.stdout).toContain("REVIEW_ALREADY_POSTED=1")
      expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toHaveLength(1)
      expect(postsOf(state)).toBe(1)
      const retry = run(["post", payload, approval], env)
      expect(retry.status, retry.stderr).toBe(0)
      expect(retry.stdout).toContain("REVIEW_ALREADY_POSTED=1")
      expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toHaveLength(1)
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects secrets and absolute paths before any GitHub call", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-scan-"))
    const payload = path.join(directory, "payload.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    writeLegacyPayload(
      payload,
      draft([{ path: "scripts/live-test.sh", line: 12, side: "RIGHT", body: "See /home/ubuntu/src/plugin.js and crsr_secret." }]),
    )
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      const stamped = run(["stamp", payload], env)
      expect(stamped.status).toBe(3)
      expect(stamped.stderr).toContain("absolute local path")
      expect(stamped.stderr).toContain("secret")
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects email, session, billing and Greptile account details before any GitHub call", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-scan-identity-"))
    const payload = path.join(directory, "payload.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    writeLegacyPayload(
      payload,
      draft([{ path: "scripts/live-test.sh", line: 12, side: "RIGHT", body: "See reviewer@example.com, ses_abc123, session bc-abcdef1234, credit balance and Greptile credit remaining." }]),
    )
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      const stamped = run(["stamp", payload], env)
      expect(stamped.status).toBe(3)
      expect(stamped.stderr).toContain("email address")
      expect(stamped.stderr).toContain("session identifier")
      expect(stamped.stderr).toContain("billing detail")
      expect(stamped.stderr).toContain("Greptile account detail")
      const shown = run(["show", payload], env)
      expect(shown.status).toBe(3)
      expect(shown.stderr).toContain("email address")
      expect(shown.stderr).toContain("session identifier")
      expect(shown.stderr).toContain("billing detail")
      expect(shown.stderr).toContain("Greptile account detail")
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("approves only the preview that was shown", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-preview-"))
    const payload = path.join(directory, "payload.json")
    const approval = path.join(directory, "approval.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    const first = draft([{ path: "scripts/review-publish.py", line: 40, side: "RIGHT", body: "P1. Approval must name the shown preview." }])
    const second = draft([{ path: "scripts/review-publish.py", line: 41, side: "RIGHT", body: "P1. A later draft is a different preview." }])
    writeLegacyPayload(payload, first)
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      expect(run(["stamp", payload], env).status).toBe(0)
      const shown = run(["show", payload], env)
      expect(shown.status, shown.stderr).toBe(0)
      const digest = previewDigest(shown.stderr)
      writeLegacyPayload(payload, second)
      expect(run(["stamp", payload], env).status).toBe(0)
      const replaced = run(["approve", payload, approval, digest], env)
      expect(replaced.status).toBe(5)
      expect(replaced.stderr).toContain("GitHub was not called.")
      expect(fs.existsSync(approval)).toBe(false)
      expect(callsOf(state)).toEqual([])
      const shownAgain = run(["show", payload], env)
      fs.writeFileSync(payload, fs.readFileSync(payload, "utf8").replace("later draft", "edited draft"))
      const edited = run(["approve", payload, approval, previewDigest(shownAgain.stderr)], env)
      expect(edited.status).toBe(5)
      expect(edited.stderr).toContain("not the preview")
      expect(postsOf(state)).toBe(0)
      writeLegacyPayload(payload, second)
      expect(run(["stamp", payload], env).status).toBe(0)
      const approved = approve(payload, approval, env)
      expect(approved.status, approved.stderr).toBe(0)
      const posted = run(["post", payload, approval], env)
      expect(posted.status, `${posted.stdout}\n${posted.stderr}`).toBe(0)
      const stored = JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))
      expect(stored[0].request.comments[0].body).toContain("later draft")
      expect(stored[0].request.comments[0].body).not.toContain("shown preview")
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("posts one review when two callers race", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-race-"))
    const payload = path.join(directory, "payload.json")
    const approval = path.join(directory, "approval.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    writeLegacyPayload(payload, draft([{ path: "scripts/review-publish.py", line: 50, side: "RIGHT", body: "P2. Concurrent posts must not both create a review." }]))
    const env = withApp({ ...processEnvWithoutCredentials(), PYTHONDONTWRITEBYTECODE: "1", REVIEW_ARTIFACT_DIR: path.join(directory, "retained"), PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_SLOW_POST: "1" })
    const runPost = () => new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(python, publisherArgs(["post", payload, approval]), {
        cwd: root,
        env,
      })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (chunk) => { stdout += chunk })
      child.stderr.on("data", (chunk) => { stderr += chunk })
      child.on("close", (status) => resolve({ status: status ?? 1, stdout, stderr }))
    })
    try {
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      const [first, second] = await Promise.all([runPost(), runPost()])
      expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0)
      expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0)
      expect(postsOf(state)).toBe(1)
      expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toHaveLength(1)
      const combined = first.stdout + second.stdout
      expect(combined).toContain("REVIEW_URL=")
      expect(combined).toContain("REVIEW_ALREADY_POSTED=1")
      expect(combined).toContain("COMMENT_URL=")
      const checkpoints = fs.readdirSync(path.join(directory, ".review-publish")).filter((name) => name.endsWith(".json"))
      expect(checkpoints).toHaveLength(1)
      expect(fs.readFileSync(path.join(directory, ".review-publish", checkpoints[0]!), "utf8")).toContain('"state": "posted"')
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("allows public identifiers and rejects home-relative and other local paths", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-scan-more-"))
    const payload = path.join(directory, "payload.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const samples = [
      { body: "CURSOR_API_KEY is unset, so the live test skips.", status: 0 },
      { body: "copilot.totalNanoAiu is an aggregate counter.", status: 0 },
      { body: "See scripts/configure-opencode.sh, https://github.com/oakimov/cursor-opencode-provider/pull/156, and https://cursor.com/settings.", status: 0 },
      { body: "See [the diff](https://example.test/public) and <https://cursor.com/settings>.", status: 0 },
      { body: "Source: https://example.test/public", status: 0 },
      { body: "[/srv/private-repo/file.ts](https://example.test/public)", status: 3, problem: "absolute local path" },
      { body: "<file:///srv/private-repo/file.ts>", status: 3, problem: "absolute local path" },
      { body: "Source:/srv/private-repo/file.ts", status: 3, problem: "absolute local path" },
      { body: "The private checkout is ~/work/repo.", status: 3, problem: "absolute local path" },
      { body: "The private checkout is /srv/checkouts/private.", status: 3, problem: "absolute local path" },
      { body: "The value is crsr_secret.", status: 3, problem: "secret" },
      { body: "The value is grok_secret.", status: 3, problem: "secret" },
    ]
    try {
      for (const sample of samples) {
        writeLegacyPayload(payload, draft([{ path: "scripts/review-publish.py", line: 12, side: "RIGHT", body: sample.body }]))
        const stamped = run(["stamp", payload], env)
        expect(stamped.status, sample.body + stamped.stderr).toBe(sample.status)
        if (sample.problem) expect(stamped.stderr).toContain(sample.problem)
      }
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("does not post a denial or a replaced payload that arrives while the post is queued", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-queued-"))
    const payload = path.join(directory, "payload.json")
    const approval = path.join(directory, "approval.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    writeLegacyPayload(payload, draft([{ path: "scripts/review-publish.py", line: 40, side: "RIGHT", body: "P1. A queued denial must not be published." }]))
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    let holder: ReturnType<typeof holdLock> | undefined
    let child: ChildProcess | undefined
    try {
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      holder = holdLock(publicationLock(approval))
      child = spawnPost(payload, approval, env)
      const finished = collect(child)
      waitFor("queued post", () => queuedOnLock(child!, state))
      expect(child.exitCode).toBeNull()
      expect(postsOf(state)).toBe(0)
      const denied = run(["deny", approval], env)
      expect(denied.status, denied.stderr).toBe(0)
      const record = JSON.parse(fs.readFileSync(approval, "utf8")) as { decision: string; generation: number }
      expect(record.decision).toBe("deny")
      expect(record.generation).toBeGreaterThan(1)
      await holder.release()
      holder = undefined
      const result = await finished
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(4)
      expect(result.stderr).toContain("GitHub was not called.")
      expect(postsOf(state)).toBe(0)

      writeLegacyPayload(payload, draft([{ path: "scripts/review-publish.py", line: 40, side: "RIGHT", body: "P1. A replaced payload must not be published." }]))
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      const original = fs.readFileSync(payload, "utf8")
      holder = holdLock(publicationLock(approval))
      child = spawnPost(payload, approval, env)
      const replaced = collect(child)
      waitFor("queued replacement", () => queuedOnLock(child!, state))
      fs.writeFileSync(payload, `${original}\n`)
      await holder.release()
      holder = undefined
      const changed = await replaced
      expect(changed.status, `${changed.stdout}\n${changed.stderr}`).toBe(5)
      expect(postsOf(state)).toBe(0)
    } finally {
      await holder?.release()
      stopProcess(child)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }, 15000)

  it("does not post a denial or a replaced payload that arrives during the preparatory reads", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-inflight-read-"))
    const payload = path.join(directory, "payload.json")
    const approval = path.join(directory, "approval.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    writeLegacyPayload(payload, draft([{ path: "scripts/review-publish.py", line: 41, side: "RIGHT", body: "P1. A denial during lookup must not be published." }]))
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_HOLD_GET: "1" }
    let child: ChildProcess | undefined
    try {
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      child = spawnPost(payload, approval, env)
      const deniedCall = collect(child)
      waitFor("reviews lookup", () => callsOf(state).some((line) => line.startsWith("GET ") && line.endsWith("/reviews")))
      expect(run(["deny", approval], env).status).toBe(0)
      expect(JSON.parse(fs.readFileSync(approval, "utf8")).decision).toBe("deny")
      fs.writeFileSync(path.join(state, "release"), "go\n")
      const denied = await deniedCall
      expect(denied.status, `${denied.stdout}\n${denied.stderr}`).toBe(4)
      expect(postsOf(state)).toBe(0)
      fs.rmSync(path.join(state, "release"))

      writeLegacyPayload(payload, draft([{ path: "scripts/review-publish.py", line: 41, side: "RIGHT", body: "P1. A payload edit during lookup must not be published." }]))
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      const original = fs.readFileSync(payload, "utf8")
      child = spawnPost(payload, approval, env)
      const editedCall = collect(child)
      waitFor("second reviews lookup", () => callsOf(state).filter((line) => line.endsWith("/reviews")).length >= 2)
      fs.writeFileSync(payload, `${original}\n`)
      fs.writeFileSync(path.join(state, "release"), "go\n")
      const edited = await editedCall
      expect(edited.status, `${edited.stdout}\n${edited.stderr}`).toBe(5)
      expect(postsOf(state)).toBe(0)
    } finally {
      stopProcess(child)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }, 15000)

  it("does not post a replacement approval that arrives during the head lookup", async () => {
    const { directory, payload, approval, bin, state } = freshReview("review-head-swap-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_HOLD_HEAD: "1" }
    let child: ChildProcess | undefined
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. Draft A stays on the locked pull request.")
      child = spawnPost(payload, approval, env)
      const done = collect(child)
      waitFor("head lookup", () => callsOf(state).includes("GET repos/oakimov/cursor-opencode-provider/pulls/156"))
      installDraft(payload, approval, env, 157, "Summary for pull 157.\n", "P1. Draft B is a different pull request.")
      fs.writeFileSync(path.join(state, "release"), "go\n")
      const result = await done
      expect(result.status, `${result.stdout}\n${result.stderr}\n${callsOf(state).join("\n")}\n${postBodies(state)}`).toBe(5)
      expect(result.stderr).toContain("The approval record was replaced.")
      expect(result.stderr).toContain("GitHub was not called.")
      expect(postsOf(state)).toBe(0)
      expect(postBodies(state)).toBe("")
      expect(callsOf(state).some((line) => line.includes("/pulls/157"))).toBe(false)
    } finally {
      stopProcess(child)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }, 15000)

  it("does not post a replacement approval that arrives during the reviews lookup", async () => {
    const { directory, payload, approval, bin, state } = freshReview("review-reviews-swap-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_HOLD_GET: "1" }
    let child: ChildProcess | undefined
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. Draft A stays on the locked pull request.")
      const pinned = JSON.parse(fs.readFileSync(approval, "utf8")) as { generation: number }
      child = spawnPost(payload, approval, env)
      const done = collect(child)
      waitFor("reviews lookup", () => callsOf(state).some((line) => line.endsWith("/reviews")))
      installDraft(payload, approval, env, 157, "Summary for pull 157.\n", "P1. Draft B is a different pull request.")
      const forged = JSON.parse(fs.readFileSync(approval, "utf8")) as { generation: number; pull: number; decision: string }
      forged.generation = pinned.generation
      fs.writeFileSync(approval, JSON.stringify(forged, null, 2) + "\n")
      expect(forged.pull).toBe(157)
      expect(forged.decision).toBe("approve")
      fs.writeFileSync(path.join(state, "release"), "go\n")
      const result = await done
      expect(result.status, `${result.stdout}\n${result.stderr}\n${callsOf(state).join("\n")}\n${postBodies(state)}`).toBe(5)
      expect(result.stderr).toContain("The approval record was replaced.")
      expect(postsOf(state)).toBe(0)
      expect(postBodies(state)).toBe("")
      expect(callsOf(state).filter((line) => line.startsWith("POST ") && !line.includes("access_tokens"))).toEqual([])
    } finally {
      stopProcess(child)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }, 15000)

  it("does not post a same-PR replacement or a new approval generation during lookup", async () => {
    const { directory, payload, approval, bin, state } = freshReview("review-same-pr-swap-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_HOLD_GET: "1" }
    let child: ChildProcess | undefined
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. The locked draft is the only one that can be sent.")
      child = spawnPost(payload, approval, env)
      const replaced = collect(child)
      waitFor("reviews lookup", () => callsOf(state).some((line) => line.endsWith("/reviews")))
      installDraft(payload, approval, env, 156, "Summary of a later same-PR draft.\n", "P1. A later draft of the same pull request is a different operation.")
      fs.writeFileSync(path.join(state, "release"), "go\n")
      const first = await replaced
      expect(first.status, `${first.stdout}\n${first.stderr}\n${callsOf(state).join("\n")}\n${postBodies(state)}`).toBe(5)
      expect(first.stderr).toContain("The approval record was replaced.")
      expect(postsOf(state)).toBe(0)
      fs.rmSync(path.join(state, "release"))
      fs.writeFileSync(path.join(state, "calls"), "")

      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. The locked draft is the only one that can be sent.")
      const before = JSON.parse(fs.readFileSync(approval, "utf8")) as { generation: number }
      child = spawnPost(payload, approval, env)
      const regenerated = collect(child)
      waitFor("second reviews lookup", () => callsOf(state).filter((line) => line.endsWith("/reviews")).length >= 1)
      const again = approve(payload, approval, env)
      expect(again.status, again.stderr).toBe(0)
      const after = JSON.parse(fs.readFileSync(approval, "utf8")) as { generation: number }
      expect(after.generation).toBeGreaterThan(before.generation)
      fs.writeFileSync(path.join(state, "release"), "go\n")
      const second = await regenerated
      expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(5)
      expect(second.stderr).toContain("The approval record was replaced.")
      expect(postsOf(state)).toBe(0)
      expect(postBodies(state)).toBe("")
    } finally {
      stopProcess(child)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }, 15000)

  it("does not post a queued replacement approval for another pull request", async () => {
    const { directory, payload, approval, bin, state } = freshReview("review-queued-swap-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    let holder: { release: () => Promise<void> } | undefined
    let child: ChildProcess | undefined
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. The queued draft stays bound to its own approval.")
      holder = holdLock(publicationLock(approval))
      child = spawnPost(payload, approval, env)
      const finished = collect(child)
      waitFor("queued post", () => queuedOnLock(child!, state))
      expect(postsOf(state)).toBe(0)
      installDraft(payload, approval, env, 157, "Summary for pull 157.\n", "P1. A queued replacement is a different operation.")
      await holder.release()
      holder = undefined
      const result = await finished
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(5)
      expect(result.stderr).toContain("The approval record was replaced.")
      expect(postsOf(state)).toBe(0)
      expect(postBodies(state)).toBe("")
      expect(callsOf(state).some((line) => line.includes("/pulls/157"))).toBe(false)
    } finally {
      await holder?.release()
      stopProcess(child)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }, 15000)

  it("does not post again when a confirmed review loses its marker", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-confirmed-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P2. A confirmed review id remains delivery evidence.")
      const posted = run(["post", payload, approval], env)
      expect(posted.status, `${posted.stdout}\n${posted.stderr}`).toBe(0)
      expect(posted.stdout).toContain("pullrequestreview-1")
      expect(postsOf(state)).toBe(1)
      const stored = JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8")) as Array<{ review: { id: number; body: string } }>
      expect(stored[0]?.review.id).toBe(1)
      expect(stored[0]?.review.body).toContain("cursor-review:")
      stored[0]!.review.body = "Edited summary without the marker.\n"
      fs.writeFileSync(path.join(state, "reviews.json"), JSON.stringify(stored))
      const edited = run(["post", payload, approval], env)
      expect(edited.status, `${edited.stdout}\n${edited.stderr}`).toBe(0)
      expect(edited.stdout).toContain("REVIEW_ALREADY_POSTED=1")
      expect(edited.stdout).toContain("pullrequestreview-1")
      expect(edited.stdout).toContain("COMMENT_URL=")
      expect(postsOf(state)).toBe(1)
      expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toHaveLength(1)

      fs.writeFileSync(path.join(state, "reviews.json"), JSON.stringify([{
        request: {},
        review: {
          id: 9,
          body: "Unrelated review without the marker.",
          html_url: "https://github.com/oakimov/cursor-opencode-provider/pull/156#pullrequestreview-9",
        },
      }]))
      const missing = run(["post", payload, approval], env)
      expect(missing.status, `${missing.stdout}\n${missing.stderr}`).toBe(1)
      expect(missing.stderr).toContain("Confirmed review 1 is not visible.")
      expect(missing.stderr).toContain("GitHub was not called again.")
      expect(missing.stdout).not.toContain("pullrequestreview-9")
      expect(postsOf(state)).toBe(1)
      expect(checkpointText(directory)).toContain('"state": "posted"')
      expect(checkpointText(directory)).toContain('"review_id": 1')

      fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
      const empty = run(["post", payload, approval], env)
      expect(empty.status, empty.stderr).toBe(1)
      expect(empty.stderr).toContain("Confirmed review 1 is not visible.")
      expect(postsOf(state)).toBe(1)
      expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("does not send a second request when delivery is unknown", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-unknown-"))
    const payload = path.join(directory, "payload.json")
    const approval = path.join(directory, "approval.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    writeLegacyPayload(payload, draft([{ path: "scripts/review-publish.py", line: 42, side: "RIGHT", body: "P2. An unsettled post must not be repeated." }]))
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_FAIL: "1" }
    let child: ChildProcess | undefined
    try {
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      const lost = run(["post", payload, approval], env)
      expect(lost.status).toBe(1)
      expect(lost.stderr).toContain("Delivery is unknown. GitHub was not called again.")
      expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toEqual([])
      expect(checkpointText(directory)).toContain('"state": "posting"')
      const again = run(["post", payload, approval], env)
      expect(again.status, again.stderr).toBe(1)
      expect(again.stderr).toContain("The previous post did not confirm delivery. GitHub was not called again.")
      expect(postsOf(state)).toBe(1)

      const stored = JSON.parse(fs.readFileSync(payload, "utf8")) as { body: string }
      fs.writeFileSync(path.join(state, "reviews.json"), JSON.stringify([{
        request: stored,
        review: { id: 7, body: stored.body, html_url: "https://github.com/oakimov/cursor-opencode-provider/pull/156#pullrequestreview-7" },
      }]))
      const visible = run(["post", payload, approval], env)
      expect(visible.status, `${visible.stdout}\n${visible.stderr}`).toBe(0)
      expect(visible.stdout).toContain("REVIEW_ALREADY_POSTED=1")
      expect(visible.stdout).toContain("pullrequestreview-7")
      expect(postsOf(state)).toBe(1)
      expect(checkpointText(directory)).toContain('"state": "posted"')

      fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
      fs.rmSync(path.join(directory, ".review-publish"), { recursive: true, force: true })
      child = spawn(python, publisherArgs(["post", payload, approval]), {
        cwd: root,
        detached: true,
        stdio: "ignore",
        env: withApp({ ...processEnvWithoutCredentials(), PYTHONDONTWRITEBYTECODE: "1", REVIEW_ARTIFACT_DIR: path.join(directory, "retained"), PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_HOLD_POST: "1" }),
      })
      waitFor("in-flight post", () => {
        const dir = path.join(directory, ".review-publish")
        const posting = fs.existsSync(dir) && fs.readdirSync(dir).some((name) => name.endsWith(".json") && fs.readFileSync(path.join(dir, name), "utf8").includes('"state": "posting"'))
        return posting && postsOf(state) >= 2
      })
      stopProcess(child)
      const stopped = child?.pid
      child = undefined
      if (stopped) {
        await waitUntil(() => {
          try { return !process.kill(stopped, 0) } catch { return true }
        })
      }
      const afterExit = run(["post", payload, approval], { PATH: env.PATH, GH_STATE: state })
      expect(afterExit.status, afterExit.stderr).toBe(1)
      expect(afterExit.stderr).toContain("GitHub was not called again.")
      expect(postsOf(state)).toBe(2)
    } finally {
      stopProcess(child)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }, 15000)

  it("retries a post GitHub rejected and still posts one review when callers are sequential", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-rejected-"))
    const payload = path.join(directory, "payload.json")
    const approval = path.join(directory, "approval.json")
    const bin = path.join(directory, "bin")
    const state = path.join(directory, "state")
    fs.mkdirSync(state)
    fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
    fs.writeFileSync(path.join(state, "head"), head + "\n")
    writeGh(bin)
    writeLegacyPayload(payload, draft([{ path: "scripts/review-publish.py", line: 43, side: "RIGHT", body: "P2. A rejected post can be sent again." }]))
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_REJECT: "1" }
    try {
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      const rejected = run(["post", payload, approval], env)
      expect(rejected.status).toBe(1)
      expect(rejected.stderr).toContain("HTTP 422")
      expect(checkpointText(directory)).toContain('"state": "rejected"')
      expect(postsOf(state)).toBe(1)
      const sent = run(["post", payload, approval], { PATH: env.PATH, GH_STATE: state })
      expect(sent.status, `${sent.stdout}\n${sent.stderr}`).toBe(0)
      expect(sent.stdout).toContain("REVIEW_URL=")
      expect(postsOf(state)).toBe(2)
      const second = run(["post", payload, approval], { PATH: env.PATH, GH_STATE: state })
      expect(second.status, second.stderr).toBe(0)
      expect(second.stdout).toContain("REVIEW_ALREADY_POSTED=1")
      expect(postsOf(state)).toBe(2)
      expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toHaveLength(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("renders anchored findings, keeps comment ids, and does not publish an incomplete result", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-structured-")
    const source = path.join(directory, "result.json")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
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
    const outside = {
      ...finding,
      id: "outside-diff",
      path: "scripts/isolated-check.sh",
      line: 4,
      side: "RIGHT",
      title: "A check result from outside this diff",
    }
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult({ findings: [finding, outside], prior: [{
        id: "old-lock",
        status: "fixed",
        source: "discussion_r10",
        note: "The locked operation is pinned before the lookups.",
      }], mutations: [{
        action: "reply",
        thread: "PRRT_kwDOTWqht864hfZT",
        body: "The lock now keeps the approved pull request.",
        evidence: "test/review-publish.test.ts",
      }] }), null, 2) + "\n")
      const rendered = renderReview(source, payload, env)
      expect(rendered.status, rendered.stderr).toBe(0)
      expect(rendered.stderr).toContain("REVIEW_OUTCOME=findings")
      const body = JSON.parse(fs.readFileSync(payload, "utf8")) as { body: string; comments: Array<{ path: string; body: string }> }
      expect(body.comments).toHaveLength(1)
      expect(body.comments[0]?.path).toBe("scripts/review-publish.py")
      expect(body.comments[0]?.body).toContain("High: Replacement approval is sent to the locked pull request")
      expect(body.comments[0]?.body).toContain("Trigger: Replace both files during the reviews GET.")
      expect(body.comments[0]?.body).toContain("Impact: The replacement text is posted on the original pull request.")
      expect(body.comments[0]?.body).toContain("Evidence: reproduced")
      expect(body.body).toContain("2 actionable findings.")
      expect(body.body).not.toContain("High: Replacement approval is sent to the locked pull request")
      expect(body.body).toContain("Findings outside the current diff:")
      expect(body.body).toContain("High: A check result from outside this diff")
      expect(body.body).toContain("Location: scripts/isolated-check.sh:4 RIGHT")
      expect(body.body).toContain("Earlier findings:")
      expect(body.body).toContain("old-lock (discussion_r10): fixed.")
      expect(body.body).not.toContain("GitHub actions after approval (replies remain proposals):")
      expect(body.body).not.toMatch(/PRRT_/)
      expect(body.comments.every((comment) => !comment.body.includes("GitHub actions after approval (replies remain proposals):") && !/PRRT_/.test(comment.body))).toBe(true)
      expect(callsOf(state)).toEqual([])
      renderReview(source, path.join(directory, "second.json"), env)
      expect(fs.readFileSync(payload, "utf8")).toBe(fs.readFileSync(path.join(directory, "second.json"), "utf8"))
      expect(run(["stamp", payload], env).status).toBe(0)
      const shown = run(["show", payload], env)
      expect(shown.status, shown.stderr).toBe(0)
      expect(shown.stderr).toContain("Local publication plan (not posted):")
      expect(shown.stderr).toContain("GitHub actions after approval (replies remain proposals):")
      expect(shown.stderr).toContain("PRRT_kwDOTWqht864hfZT")
      const shownBody = JSON.parse(shown.stdout) as { body: string }
      expect(shownBody.body).not.toContain("GitHub actions after approval (replies remain proposals):")
      expect(shownBody.body).not.toMatch(/PRRT_/)
      expect(approve(payload, approval, env).status).toBe(0)
      const posted = run(["post", payload, approval], env)
      expect(posted.status, `${posted.stdout}\n${posted.stderr}`).toBe(0)
      expect(posted.stdout).toContain("COMMENT_URL=")
      expect(postsOf(state)).toBe(1)
      expect(callsOf(state).some((line) => line.startsWith("PATCH ") || line.startsWith("PUT "))).toBe(false)
      const journal = JSON.parse(checkpointText(directory)) as { review_id: number; comment_ids: number[]; review_url: string }
      expect(journal.review_id).toBe(1)
      expect(journal.comment_ids).toEqual([10])
      expect(journal.review_url).toContain("/pull/156#pullrequestreview-1")
      const stored = JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8")) as Array<{ review: { id: number; body: string } }>
      expect(stored).toHaveLength(1)
      expect(stored[0]!.review.body).toContain("<!-- cursor-review:")
      expect(stored[0]!.review.body).not.toContain("High: Replacement approval is sent to the locked pull request")
      expect(stored[0]!.review.body).not.toContain("GitHub actions after approval (replies remain proposals):")
      expect(stored[0]!.review.body).not.toMatch(/PRRT_/)
      const attached = JSON.parse(fs.readFileSync(path.join(state, "comments.json"), "utf8")) as Array<{ pull_request_review_id: number }>
      expect(attached[0]?.pull_request_review_id).toBe(stored[0]!.review.id)
      stored[0]!.review.body = "Edited summary without the marker.\n"
      fs.writeFileSync(path.join(state, "reviews.json"), JSON.stringify(stored))
      const retry = run(["post", payload, approval], env)
      expect(retry.status, `${retry.stdout}\n${retry.stderr}`).toBe(0)
      expect(retry.stdout).toContain("REVIEW_ALREADY_POSTED=1")
      expect(retry.stdout).toContain("COMMENT_URL=")
      expect(postsOf(state)).toBe(1)
      expect(JSON.parse(fs.readFileSync(path.join(state, "comments.json"), "utf8"))).toHaveLength(1)

      fs.writeFileSync(source, JSON.stringify(structuredResult({
        outcome: "incomplete",
        findings: [],
        checks: [
          { name: "diff", status: "unavailable", detail: "The diff could not be read." },
          { name: "isolated-check", status: "unavailable", detail: "The isolation command was not available." },
        ],
      }), null, 2) + "\n")
      const incomplete = renderReview(source, path.join(directory, "incomplete.json"), env)
      expect(incomplete.status, incomplete.stderr).toBe(0)
      expect(incomplete.stderr).toContain("REVIEW_OUTCOME=incomplete")
      expect(incomplete.stderr).toContain("cannot be published")
      const refused = run(["stamp", path.join(directory, "incomplete.json")], env)
      expect(refused.status, refused.stderr).toBe(2)
      expect(refused.stderr).toContain("The review is incomplete.")
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects malformed, contradictory, and unavailable review results", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "review-malformed-"))
    const source = path.join(directory, "result.json")
    const payload = path.join(directory, "payload.json")
    const cases: Array<{ name: string; value: Record<string, unknown>; problem: string }> = [
      { name: "missing id", value: structuredResult({ findings: [{ ...structuredResult().findings[0], id: "" }] }), problem: "findings[0].id" },
      { name: "clean with a finding", value: structuredResult({ outcome: "clean" }), problem: "outcome" },
      { name: "failed diff as findings", value: structuredResult({ checks: [{ name: "diff", status: "failed", detail: "The diff could not be read." }] }), problem: "outcome" },
      { name: "unavailable tool", value: structuredResult({ checks: [{ name: "diff", status: "passed", detail: "Read the changed files and their callers." }, { name: "isolated-check", status: "unavailable", detail: "unshare is not available." }] }), problem: "outcome" },
      { name: "duplicate findings", value: structuredResult({ findings: [structuredResult().findings[0], { ...structuredResult().findings[0], id: "same-place" }] }), problem: "findings[1]" },
      { name: "still present without a finding", value: structuredResult({ prior: [{ id: "old-lock", status: "still_present", source: "discussion_r10", note: "The defect is still in the head." }] }), problem: "prior[0].status" },
      { name: "fixed finding reappears", value: structuredResult({ prior: [{ id: "publish-lock", status: "fixed", source: "discussion_r10", note: "It was fixed." }] }), problem: "prior[0].status" },
      { name: "unverified clean review", value: structuredResult({ outcome: "clean", findings: [], prior: [{ id: "old-lock", status: "unverified", source: "discussion_r10", note: "The thread was not rechecked." }] }), problem: "outcome" },
      { name: "other runtime", value: structuredResult({ runtime: "darwin" }), problem: "runtime" },
      { name: "severity does not match the rule", value: structuredResult({ findings: [{ ...structuredResult().findings[0], severity: "low", rule: "important" }] }), problem: "findings[0].severity" },
      { name: "too many nits", value: structuredResult({ findings: Array.from({ length: 6 }, (_, index) => ({ id: `nit-${index}`, severity: "low", rule: "nit", title: `Name ${index} is unclear`, explanation: "The name does not say what it stores.", trigger: "Read the changed function.", consequence: "A later edit can miss the stored value.", evidence: "source" })), diff: [] }), problem: "nits" },
    ]
    try {
      for (const sample of cases) {
        fs.writeFileSync(source, JSON.stringify(sample.value, null, 2) + "\n")
        const result = renderReview(source, payload, {})
        expect(result.status, sample.name + result.stderr).toBe(2)
        expect(result.stderr, sample.name).toContain(sample.problem)
        expect(fs.existsSync(payload)).toBe(false)
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("records the pull request revision and refuses a stale base or a mismatched review url", async () => {
    const { directory, payload, approval, bin, state } = freshReview("review-revision-")
    const target = path.join(directory, "target.json")
    fs.writeFileSync(path.join(state, "base"), `${"a".repeat(40)}\n`)
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      const bound = run(["bind", "oakimov", "cursor-opencode-provider", "156", target], env)
      expect(bound.status, bound.stderr).toBe(0)
      expect(callsOf(state)).toEqual(["GET repos/oakimov/cursor-opencode-provider/pulls/156"])
      expect(bound.stdout).toContain("from GitHub. No GitHub changes were made.")
      expect(bound.stdout + bound.stderr).not.toContain("GitHub was not called.")
      const recorded = JSON.parse(fs.readFileSync(target, "utf8")) as {
        owner: string
        repo: string
        pull: number
        base: string
        head: string
        runtime: string
        findings?: string
      }
      expect(recorded).toEqual({
        owner: "oakimov",
        repo: "cursor-opencode-provider",
        pull: 156,
        base: "a".repeat(40),
        head,
        runtime: "linux",
      })
      recorded.findings = "kept"
      fs.writeFileSync(target, JSON.stringify(recorded, null, 2) + "\n")
      const rebound = run(["bind", "oakimov", "cursor-opencode-provider", "156", target], env)
      expect(rebound.status, rebound.stderr).toBe(0)
      expect(rebound.stdout).toContain("The GitHub revision matches the recorded review. No GitHub changes were made.")
      expect(JSON.parse(fs.readFileSync(target, "utf8")).findings).toBe("kept")
      fs.writeFileSync(path.join(state, "head"), `${"c".repeat(40)}\n`)
      const moved = run(["bind", "oakimov", "cursor-opencode-provider", "156", target], env)
      expect(moved.status, moved.stderr).toBe(6)
      expect(moved.stderr).toContain("Refresh the review")
      expect(moved.stderr).toContain("No GitHub changes were made.")
      expect(moved.stderr).not.toContain("GitHub was not called.")
      expect(JSON.parse(fs.readFileSync(target, "utf8")).head).toBe(head)
      fs.writeFileSync(path.join(state, "head"), `${head}\n`)

      writeLegacyPayload(payload, draft([{ path: "scripts/review-publish.py", line: 44, side: "RIGHT", body: "P1. A stale base must not be published." }]))
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      fs.writeFileSync(path.join(state, "base"), `${"d".repeat(40)}\n`)
      const stale = run(["post", payload, approval], env)
      expect(stale.status, stale.stderr).toBe(6)
      expect(stale.stderr).toContain("Refresh the review")
      expect(postsOf(state)).toBe(0)
      fs.writeFileSync(path.join(state, "base"), `${"a".repeat(40)}\n`)

      const wrong = run(["post", payload, approval], { ...env, GH_WRONG_URL: "1" })
      expect(wrong.status, `${wrong.stdout}\n${wrong.stderr}`).toBe(1)
      expect(wrong.stderr).toContain("does not match the approved pull request")
      expect(wrong.stdout).not.toContain("other/repo")
      expect(postsOf(state)).toBe(1)
      expect(checkpointText(directory)).toContain('"state": "posting"')
      const retry = run(["post", payload, approval], { ...env, GH_WRONG_URL: "1" })
      expect(retry.status, retry.stderr).toBe(1)
      expect(retry.stderr).toContain("GitHub was not called again.")
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("publishes the documented payload.json sequence through the fake API", () => {
    expect(documentedPublishCommands()).toEqual([
      'python3 scripts/review-publish.py bind owner repo 156 "$review_dir/review.json"',
      'python3 scripts/review-publish.py render "$review_dir/review.json" "$review_dir/payload.json"',
      'python3 scripts/review-publish.py stamp "$review_dir/payload.json"',
      'python3 scripts/review-publish.py show "$review_dir/payload.json"',
      'python3 scripts/review-publish.py approve "$review_dir/payload.json" "$review_dir/approval.json" "$PREVIEW_SHA256"',
      'python3 scripts/review-publish.py post "$review_dir/payload.json" "$review_dir/approval.json"',
      'python3 scripts/review-publish.py deny "$review_dir/approval.json"',
      'python3 scripts/review-publish.py cleanup "$review_dir"',
      'python3 scripts/review-publish.py cleanup "$review_dir" --discard-instruction "Discard this review."',
      'python3 scripts/review-publish.py reviews owner repo 156 > "$review_dir/reviews.json"',
      'python3 scripts/review-publish.py threads owner repo 156 > "$review_dir/threads.json"',
    ])
    const { directory, bin, state } = freshReview("review-documented-")
    const review = path.join(directory, "review.json")
    const payload = path.join(directory, "payload.json")
    const approval = path.join(directory, "approval.json")
    fs.writeFileSync(path.join(state, "base"), `${"a".repeat(40)}\n`)
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, ...realGh }
    try {
      fs.writeFileSync(review, JSON.stringify(structuredResult(), null, 2) + "\n")
      fs.writeFileSync(path.join(directory, "ledger.json"), JSON.stringify(evidenceLedger(structuredResult())))
      const bound = run(["bind", "oakimov", "cursor-opencode-provider", "156", "review.json"], env, directory)
      expect(bound.status, bound.stderr).toBe(0)
      expect(JSON.parse(fs.readFileSync(review, "utf8")).findings).toHaveLength(1)
      const rendered = run(["render", "review.json", "payload.json"], env, directory)
      expect(rendered.status, rendered.stderr).toBe(0)
      expect(rendered.stderr).toContain("REVIEW_OUTCOME=findings")
      expect(run(["stamp", "payload.json"], env, directory).status).toBe(0)
      const shown = run(["show", "payload.json"], env, directory)
      expect(shown.status, shown.stderr).toBe(0)
      expect(shown.stdout).toBe(fs.readFileSync(payload, "utf8"))
      expect(fs.existsSync(`${payload}.preview`)).toBe(true)
      expect(fs.existsSync(`${review}.preview`)).toBe(false)
      const digest = previewDigest(shown.stderr)
      const resultFile = run(["approve", "review.json", "approval.json", digest], env, directory)
      expect(resultFile.status, resultFile.stderr).toBe(5)
      expect(resultFile.stderr).toContain("No preview is frozen")
      expect(fs.existsSync(approval)).toBe(false)
      expect(postsOf(state)).toBe(0)
      const approved = run(["approve", "payload.json", "approval.json", digest], env, directory)
      expect(approved.status, approved.stderr).toBe(0)
      const posted = run(["post", "payload.json", "approval.json"], env, directory)
      expect(posted.status, `${posted.stdout}\n${posted.stderr}`).toBe(0)
      expect(posted.stdout).toContain("REVIEW_URL=https://github.com/oakimov/cursor-opencode-provider/pull/156#pullrequestreview-1")
      expect(posted.stdout).toContain("COMMENT_URL=")
      const stored = JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8")) as Array<{ request: { commit_id: string; comments: Array<{ path: string; body: string }> } }>
      expect(stored).toHaveLength(1)
      expect(stored[0]?.request.commit_id).toBe(head)
      expect(stored[0]?.request.comments[0]?.path).toBe("scripts/review-publish.py")
      expect(stored[0]?.request.comments[0]?.body).toContain("High: Replacement approval is sent to the locked pull request")
      expect(callsOf(state).filter((line) => line.startsWith("POST "))).toEqual([
        "POST app/installations/67890/access_tokens",
        "POST graphql",
        "POST repos/oakimov/cursor-opencode-provider/pulls/156/reviews",
      ])
      expect(fs.readFileSync(path.join(state, "review-auth"), "utf8")).toBe("app")
      expect(fs.readFileSync(path.join(state, "saw-app-key"), "utf8")).toBe("0")
      expect(fs.readFileSync(path.join(state, "jwt-iss"), "utf8")).toBe("12345")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("refuses a review until the GitHub App private key can sign", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-app-missing-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. A missing app key must not post.")
      const missing = run(["post", payload, approval], { ...env, REVIEW_APP_UNCONFIGURED: "1" })
      expect(missing.status, missing.stderr).toBe(4)
      expect(missing.stderr).toContain("REVIEW_APP_ID")
      expect(missing.stderr).toContain("GitHub was not called.")
      expect(missing.stderr).toContain("was not used")
      expect(callsOf(state)).toEqual([])

      const secretOnly = run(["post", payload, approval], {
        ...env,
        REVIEW_APP_ID: "12345",
        REVIEW_APP_OMIT_KEY: "1",
        REVIEW_APP_CLIENT_SECRET: "not-the-app-key",
      })
      expect(secretOnly.status, secretOnly.stderr).toBe(4)
      expect(secretOnly.stderr).toContain("client secret")
      expect(secretOnly.stderr).toContain("GitHub was not called.")
      expect(callsOf(state)).toEqual([])

      const userToken = run(["post", payload, approval], {
        ...env,
        REVIEW_APP_PRIVATE_KEY: "ghp_exampletoken",
      })
      expect(userToken.status, userToken.stderr).toBe(4)
      expect(userToken.stderr).toContain("cannot be the app key")
      expect(userToken.stderr).not.toContain("ghp_exampletoken")
      expect(callsOf(state)).toEqual([])

      const pem = fs.readFileSync(path.join(state, "app.pem"), "utf8")
      const both = run(["post", payload, approval], {
        ...env,
        REVIEW_APP_PRIVATE_KEY: pem,
        REVIEW_APP_PRIVATE_KEY_FILE: path.join(state, "app.pem"),
      })
      expect(both.status, both.stderr).toBe(4)
      expect(both.stderr).toContain("only one")
      expect(callsOf(state)).toEqual([])

      fs.chmodSync(path.join(state, "app.pem"), 0o644)
      const readable = run(["post", payload, approval], {
        ...env,
        REVIEW_APP_PRIVATE_KEY_FILE: path.join(state, "app.pem"),
      })
      expect(readable.status, readable.stderr).toBe(4)
      expect(readable.stderr).toContain("readable only by its owner")
      expect(readable.stderr).not.toContain("BEGIN")
      expect(callsOf(state)).toEqual([])
      fs.chmodSync(path.join(state, "app.pem"), 0o600)

      const link = path.join(state, "linked.pem")
      fs.symlinkSync(path.join(state, "app.pem"), link)
      const linked = run(["post", payload, approval], { ...env, REVIEW_APP_PRIVATE_KEY_FILE: link })
      expect(linked.status, linked.stderr).toBe(4)
      expect(linked.stderr).toContain("unreadable")
      expect(callsOf(state)).toEqual([])

      const broken = run(["post", payload, approval], {
        ...env,
        REVIEW_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----\n",
      })
      expect(broken.status, broken.stderr).toBe(4)
      expect(broken.stderr).toContain("could not sign")
      expect(broken.stderr).not.toContain("not-a-key")
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("posts as the GitHub App and does not accept another credential", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-app-post-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, ...realGh }
    const pem = fs.readFileSync(path.join(state, "app.pem"), "utf8")
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. The review must be posted by the app.")
      const escaped = `"${pem.trim().replaceAll("\n", "\\n")}"`
      const posted = run(["post", payload, approval], { ...env, REVIEW_APP_PRIVATE_KEY: escaped, REVIEW_APP_INSTALLATION_ID: "" })
      expect(posted.status, `${posted.stdout}\n${posted.stderr}`).toBe(0)
      expect(posted.stderr).not.toContain("PRIVATE KEY")
      expect(posted.stderr).not.toContain("ghs_")
      expect(fs.readFileSync(path.join(state, "review-auth"), "utf8")).toBe("app")
      expect(fs.readFileSync(path.join(state, "saw-app-key"), "utf8")).toBe("0")
      expect(fs.readFileSync(path.join(state, "jwt-iss"), "utf8")).toBe("12345")
      expect(callsOf(state)).toContain("GET repos/oakimov/cursor-opencode-provider/installation")
      expect(callsOf(state).filter((line) => line.startsWith("POST "))).toEqual([
        "POST app/installations/67890/access_tokens",
        "POST repos/oakimov/cursor-opencode-provider/pulls/156/reviews",
      ])

      fs.writeFileSync(path.join(state, "reviews.json"), "[]\n")
      fs.rmSync(path.join(directory, ".review-publish"), { recursive: true, force: true })
      for (const name of ["review-auth", "jwt-iss", "calls"]) fs.rmSync(path.join(state, name), { force: true })
      const rejected = run(["post", payload, approval], { ...env, REVIEW_APP_ID: "99999" })
      expect(rejected.status, rejected.stderr).toBe(4)
      expect(rejected.stderr).toContain("did not authorize")
      expect(rejected.stderr).not.toContain("PRIVATE KEY")
      expect(postsOf(state)).toBe(0)
      expect(callsOf(state).some((line) => line.endsWith("/reviews") && line.startsWith("POST "))).toBe(false)
      const journalDir = path.join(directory, ".review-publish")
      const journals = fs.existsSync(journalDir) ? fs.readdirSync(journalDir).filter((name) => name.endsWith(".json")) : []
      expect(journals).toEqual([])

      fs.writeFileSync(path.join(state, "calls"), "")
      const userMint = run(["post", payload, approval], { ...env, GH_MINT_USER: "1" })
      expect(userMint.status, userMint.stderr).toBe(4)
      expect(userMint.stderr).toContain("did not return an app installation token")
      expect(userMint.stderr).not.toContain("ghp_")
      expect(postsOf(state)).toBe(0)
      expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("documents --token-env and does not accept it on other commands", () => {
    const help = run(["--help"], { REVIEW_APP_UNCONFIGURED: "1" })
    expect(help.status, help.stderr).toBe(0)
    expect(help.stdout).toContain("--token-env")
    expect(help.stdout).toContain("ghp_")
    expect(help.stdout).toContain("github_pat_")
    expect(help.stdout.replaceAll(/\s+/g, " ")).toContain("do not pass the token")
    const elsewhere = run(["show", "--token-env", "REVIEW_PUBLISH_TOKEN"], { REVIEW_APP_UNCONFIGURED: "1" })
    expect(elsewhere.status).not.toBe(0)
    expect(elsewhere.stderr).toContain("--token-env is only valid with post, threads and reviews")
    expect(elsewhere.stdout + elsewhere.stderr).not.toContain("REVIEW_PUBLISH_TOKEN=")
  })

  it("keeps the GitHub App path when --token-env is omitted", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-pat-ignored-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const token = "ghp_ambienttokenvalue1234567890"
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. An ambient PAT must not replace the App.")
      const posted = run(["post", payload, approval], { ...env, REVIEW_PUBLISH_TOKEN: token, GITHUB_CC: token })
      expect(posted.status, `${posted.stdout}\n${posted.stderr}`).toBe(0)
      expect(posted.stdout + posted.stderr).not.toContain(token)
      expect(fs.readFileSync(path.join(state, "review-auth"), "utf8")).toBe("app")
      expect(callsOf(state)).toContain("POST app/installations/67890/access_tokens")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("posts with the named personal access token and does not mint an app token", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-pat-post-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, ...realGh }
    const token = "ghp_exampletokenvalue1234567890"
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. The named PAT posts the review.")
      const posted = run(["post", payload, approval, "--token-env", "REVIEW_PUBLISH_TOKEN"], {
        ...env,
        REVIEW_APP_UNCONFIGURED: "1",
        REVIEW_PUBLISH_TOKEN: token,
      })
      expect(posted.status, `${posted.stdout}\n${posted.stderr}`).toBe(0)
      expect(posted.stdout).toContain("REVIEW_URL=")
      expect(posted.stdout + posted.stderr).not.toContain(token)
      expect(fs.readFileSync(path.join(state, "review-auth"), "utf8")).toBe("pat")
      expect(fs.readFileSync(path.join(state, "token-sha256"), "utf8")).toBe(tokenSha(token))
      expect(fs.readFileSync(path.join(state, "pat-env-keys"), "utf8")).not.toContain("REVIEW_PUBLISH_TOKEN")
      expect(callsOf(state).some((line) => line.includes("access_tokens") || line.endsWith("/installation"))).toBe(false)
      expect(callsOf(state).filter((line) => line.startsWith("POST "))).toEqual([
        "POST repos/oakimov/cursor-opencode-provider/pulls/156/reviews",
      ])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("uses the named token for required reads when it is the only GitHub credential", () => {
    const token = "ghp_readpathonlytokenvalue123456"
    const cases = [
      { name: "GH_TOKEN", env: { GH_TOKEN: token, GITHUB_TOKEN: "" } },
      { name: "GITHUB_CC", env: { GH_TOKEN: "", GITHUB_TOKEN: "", GITHUB_CC: token } },
    ]
    const directories: string[] = []
    const observed = cases.map(item => {
      const { directory, payload, approval, bin, state } = freshReview(`review-pat-read-${item.name}-`)
      directories.push(directory)
      const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, REVIEW_APP_UNCONFIGURED: "1" }
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. Reads keep the only credential.")
      const posted = run(["post", payload, approval, "--token-env", item.name], { ...env, ...item.env })
      const readPath = path.join(state, "read-auth")
      const reads = fs.existsSync(readPath) ? fs.readFileSync(readPath, "utf8").trim().split("\n") : []
      const authPath = path.join(state, "review-auth")
      return {
        name: item.name,
        status: posted.status,
        detail: `${posted.stdout}\n${posted.stderr}`.slice(0, 500),
        leaked: `${posted.stdout}${posted.stderr}`.includes(token),
        readCount: reads.length,
        readsMatch: reads.length > 0 && reads.every(line => line === tokenSha(token)),
        auth: fs.existsSync(authPath) ? fs.readFileSync(authPath, "utf8") : "",
      }
    })
    try {
      expect(observed.map(row => ({
        name: row.name,
        status: row.status,
        leaked: row.leaked,
        readCount: row.readCount > 0,
        readsMatch: row.readsMatch,
        auth: row.auth,
        detail: row.status === 0 ? "" : row.detail,
      }))).toEqual(cases.map(item => ({
        name: item.name,
        status: 0,
        leaked: false,
        readCount: true,
        readsMatch: true,
        auth: "pat",
        detail: "",
      })))
    } finally {
      for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("sends the publication credential on every threads and pre-publish gh call", () => {
    const pat = "ghp_threadreadtokenvalue123456789"
    const ambient = "ghp_ambientthreadtokenvalue12345"
    const installation = "ghs_testinstallationtoken"
    const thread = {
      id: "PRRT_fixture0",
      isResolved: false,
      pullRequest: { number: 156, repository: { nameWithOwner: "oakimov/cursor-opencode-provider" } },
      comments: [{
        id: "original",
        url: "https://github.com/oakimov/cursor-opencode-provider/pull/156#discussion_r10",
        body: "Earlier review finding",
        updatedAt: "2026-01-01T00:00:00Z",
      }],
    }
    const directories: string[] = []
    const observed: Array<Record<string, unknown>> = []
    try {
      const appFixture = freshReview("review-thread-app-")
      directories.push(appFixture.directory)
      fs.writeFileSync(path.join(appFixture.state, "threads.json"), JSON.stringify([thread]))
      const appEnv = { PATH: `${appFixture.bin}:${SYSTEM_PATH}`, GH_STATE: appFixture.state, GH_TOKEN: ambient, GITHUB_TOKEN: ambient }
      const appThreads = run(["threads", "oakimov", "cursor-opencode-provider", "156"], appEnv)
      const appRows = credentialRows(appFixture.state, appThreads.stdout, appThreads.stderr, installation)
      observed.push({
        name: "threads-app",
        status: appThreads.status,
        graphql: callsOf(appFixture.state).includes("POST graphql"),
        paired: appRows.paired,
        missing: appRows.missing,
        authed: appRows.data.length > 0 && appRows.data.every(line => line === tokenSha(installation)),
        leaked: appRows.leaked || `${appThreads.stdout}${appThreads.stderr}`.includes(ambient),
      })

      const patFixture = freshReview("review-thread-pat-")
      directories.push(patFixture.directory)
      fs.writeFileSync(path.join(patFixture.state, "threads.json"), JSON.stringify([thread]))
      const patThreads = run(
        ["threads", "oakimov", "cursor-opencode-provider", "156", "--token-env", "REVIEW_PUBLISH_TOKEN"],
        {
          PATH: `${patFixture.bin}:${SYSTEM_PATH}`,
          GH_STATE: patFixture.state,
          REVIEW_APP_UNCONFIGURED: "1",
          REVIEW_PUBLISH_TOKEN: pat,
          GH_TOKEN: ambient,
          GITHUB_TOKEN: ambient,
        },
      )
      const patRows = credentialRows(patFixture.state, patThreads.stdout, patThreads.stderr, pat)
      observed.push({
        name: "threads-pat",
        status: patThreads.status,
        graphql: callsOf(patFixture.state).includes("POST graphql"),
        minted: callsOf(patFixture.state).some(line => line.includes("access_tokens") || line.endsWith("/installation")),
        paired: patRows.paired,
        missing: patRows.missing,
        authed: patRows.data.length > 0 && patRows.data.every(line => line === tokenSha(pat)),
        leaked: patRows.leaked || `${patThreads.stdout}${patThreads.stderr}`.includes(ambient),
      })

      const missingFixture = freshReview("review-thread-missing-")
      directories.push(missingFixture.directory)
      const missing = run(["threads", "oakimov", "cursor-opencode-provider", "156"], {
        PATH: `${missingFixture.bin}:${SYSTEM_PATH}`,
        GH_STATE: missingFixture.state,
        REVIEW_APP_UNCONFIGURED: "1",
        GH_TOKEN: ambient,
        GITHUB_TOKEN: ambient,
      })
      observed.push({
        name: "threads-missing",
        status: missing.status,
        told: missing.stderr.includes("GitHub was not called.") && missing.stderr.includes("REVIEW_APP_ID"),
        calls: callsOf(missingFixture.state).join("\n"),
        leaked: `${missing.stdout}${missing.stderr}`.includes(ambient),
      })
    } finally {
      for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true })
    }
    expect(observed).toEqual([
      { name: "threads-app", status: 0, graphql: true, paired: true, missing: false, authed: true, leaked: false },
      { name: "threads-pat", status: 0, graphql: true, minted: false, paired: true, missing: false, authed: true, leaked: false },
      { name: "threads-missing", status: 4, told: true, calls: "", leaked: false },
    ])
  })

  it("sends that same credential on the pre-publish thread lookup and resolution reads", () => {
    const pat = "ghp_prepublishreadtokenvalue12345"
    const ambient = "ghp_ambientprepublishtokenvalue1"
    const installation = "ghs_testinstallationtoken"
    const directories: string[] = []
    const observed: Array<Record<string, unknown>> = []
    try {
      const appFixture = freshReview("review-prepublish-app-")
      directories.push(appFixture.directory)
      const { env } = resolutionDraft(appFixture, ["fixed"])
      fs.rmSync(path.join(appFixture.state, "calls"), { force: true })
      fs.rmSync(path.join(appFixture.state, "call-auth"), { force: true })
      expect(approve(appFixture.payload, appFixture.approval, env).status).toBe(0)
      const posted = run(["post", appFixture.payload, appFixture.approval], { ...env, GH_TOKEN: ambient, GITHUB_TOKEN: ambient })
      const appRows = credentialRows(appFixture.state, posted.stdout, posted.stderr, installation)
      observed.push({
        name: "post-app",
        status: posted.status,
        graphql: callsOf(appFixture.state).includes("POST graphql"),
        paired: appRows.paired,
        missing: appRows.missing,
        authed: appRows.data.length > 0 && appRows.data.every(line => line === tokenSha(installation)),
        leaked: appRows.leaked || `${posted.stdout}${posted.stderr}`.includes(ambient),
      })

      fs.rmSync(path.join(appFixture.state, "calls"), { force: true })
      fs.rmSync(path.join(appFixture.state, "call-auth"), { force: true })
      const appFinished = runComplete({ ...env, GH_TOKEN: ambient, GITHUB_TOKEN: ambient }, appFixture.payload, appFixture.approval)
      const appCompleteRows = credentialRows(appFixture.state, appFinished.stdout, appFinished.stderr, installation)
      observed.push({
        name: "complete-app",
        status: appFinished.status,
        reviews: callsOf(appFixture.state).some(line => line.endsWith("/reviews")),
        paired: appCompleteRows.paired,
        missing: appCompleteRows.missing,
        authed: appCompleteRows.data.length > 0 && appCompleteRows.data.every(line => line === tokenSha(installation)),
        leaked: appCompleteRows.leaked || `${appFinished.stdout}${appFinished.stderr}`.includes(ambient),
      })

      const patFixture = freshReview("review-prepublish-pat-")
      directories.push(patFixture.directory)
      const drafted = resolutionDraft(patFixture, ["fixed"])
      fs.rmSync(path.join(patFixture.state, "calls"), { force: true })
      fs.rmSync(path.join(patFixture.state, "call-auth"), { force: true })
      expect(approve(patFixture.payload, patFixture.approval, drafted.env).status).toBe(0)
      const patPosted = run(["post", patFixture.payload, patFixture.approval, "--token-env", "REVIEW_PUBLISH_TOKEN"], {
        ...drafted.env,
        REVIEW_APP_UNCONFIGURED: "1",
        REVIEW_PUBLISH_TOKEN: pat,
        GH_TOKEN: ambient,
        GITHUB_TOKEN: ambient,
      })
      const patRows = credentialRows(patFixture.state, patPosted.stdout, patPosted.stderr, pat)
      observed.push({
        name: "post-pat",
        status: patPosted.status,
        graphql: callsOf(patFixture.state).includes("POST graphql"),
        minted: callsOf(patFixture.state).some(line => line.includes("access_tokens") || line.endsWith("/installation")),
        paired: patRows.paired,
        missing: patRows.missing,
        authed: patRows.data.length > 0 && patRows.data.every(line => line === tokenSha(pat)),
        leaked: patRows.leaked || `${patPosted.stdout}${patPosted.stderr}`.includes(ambient),
      })

      fs.rmSync(path.join(patFixture.state, "calls"), { force: true })
      fs.rmSync(path.join(patFixture.state, "call-auth"), { force: true })
      const finished = runComplete({
        ...drafted.env,
        REVIEW_APP_UNCONFIGURED: "1",
        REVIEW_PUBLISH_TOKEN: pat,
        GH_TOKEN: ambient,
        GITHUB_TOKEN: ambient,
      }, "--token-env", "REVIEW_PUBLISH_TOKEN", patFixture.payload, patFixture.approval)
      const completeRows = credentialRows(patFixture.state, finished.stdout, finished.stderr, pat)
      observed.push({
        name: "complete-pat",
        status: finished.status,
        reviews: callsOf(patFixture.state).some(line => line.endsWith("/reviews")),
        minted: callsOf(patFixture.state).some(line => line.includes("access_tokens") || line.endsWith("/installation")),
        paired: completeRows.paired,
        missing: completeRows.missing,
        authed: completeRows.data.length > 0 && completeRows.data.every(line => line === tokenSha(pat)),
        leaked: completeRows.leaked || `${finished.stdout}${finished.stderr}`.includes(ambient),
      })
    } finally {
      for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true })
    }
    expect(observed).toEqual([
      { name: "post-app", status: 0, graphql: true, paired: true, missing: false, authed: true, leaked: false },
      { name: "complete-app", status: 0, reviews: true, paired: true, missing: false, authed: true, leaked: false },
      { name: "post-pat", status: 0, graphql: true, minted: false, paired: true, missing: false, authed: true, leaked: false },
      { name: "complete-pat", status: 0, reviews: true, minted: false, paired: true, missing: false, authed: true, leaked: false },
    ])
  })

  it("resolves threads with the named personal access token", () => {
    const fixture = freshReview("review-pat-resolve-")
    const { directory, payload, approval, state } = fixture
    const token = "github_pat_11AAAAAAA_exampletokenvalue"
    try {
      const { env } = resolutionDraft(fixture, ["fixed"], realGh)
      expect(approve(payload, approval, env).status).toBe(0)
      fs.rmSync(path.join(state, "calls"), { force: true })
      fs.rmSync(path.join(state, "call-auth"), { force: true })
      const posted = run(["post", payload, approval, "--token-env", "GITHUB_CC"], { ...env, GITHUB_CC: token })
      expect(posted.status, `${posted.stdout}\n${posted.stderr}`).toBe(0)
      expect(posted.stdout).toContain("THREAD_RESOLVED=PRRT_fixture0")
      expect(posted.stdout + posted.stderr).not.toContain(token)
      expect(fs.readFileSync(path.join(state, "review-auth"), "utf8")).toBe("pat")
      expect(fs.readFileSync(path.join(state, "token-sha256"), "utf8")).toBe(tokenSha(token))
      expect(fs.readFileSync(path.join(state, "resolve-token-sha256"), "utf8")).toBe(tokenSha(token))
      expect(fs.readFileSync(path.join(state, "pat-env-keys"), "utf8")).not.toContain("GITHUB_CC")
      expect(callsOf(state).some((line) => line.includes("access_tokens") || line.endsWith("/installation"))).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("refuses a missing, empty, or non-PAT value without printing it", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-pat-refuse-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const secret = "not-a-token-SECRETVALUE"
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. A bad PAT must not be printed or sent.")
      const missing = run(["post", payload, approval, "--token-env", "REVIEW_PUBLISH_TOKEN"], env)
      expect(missing.status, missing.stderr).toBe(4)
      expect(missing.stderr).toContain("REVIEW_PUBLISH_TOKEN is missing or empty")
      expect(missing.stderr).toContain("GitHub was not called.")
      expect(callsOf(state)).toEqual([])

      const empty = run(["post", payload, approval, "--token-env", "REVIEW_PUBLISH_TOKEN"], {
        ...env,
        REVIEW_PUBLISH_TOKEN: "   ",
      })
      expect(empty.status, empty.stderr).toBe(4)
      expect(empty.stderr).toContain("REVIEW_PUBLISH_TOKEN is missing or empty")
      expect(callsOf(state)).toEqual([])

      const named = run(["post", payload, approval, "--token-env", "ghp_commandlinesecret"], env)
      expect(named.status, named.stderr).toBe(4)
      expect(named.stderr).not.toContain("ghp_commandlinesecret")
      expect(named.stderr).toContain("missing or empty")
      expect(callsOf(state)).toEqual([])

      const rejected = run(["post", payload, approval, "--token-env", "REVIEW_PUBLISH_TOKEN"], {
        ...env,
        REVIEW_PUBLISH_TOKEN: secret,
      })
      expect(rejected.status, rejected.stderr).toBe(4)
      expect(rejected.stderr).toContain("personal access token")
      expect(rejected.stderr).not.toContain(secret)
      expect(rejected.stderr).not.toContain("SECRETVALUE")
      expect(callsOf(state)).toEqual([])

      const echoed = run(["post", payload, approval, "--token-env", "REVIEW_PUBLISH_TOKEN"], {
        ...env,
        REVIEW_APP_UNCONFIGURED: "1",
        REVIEW_PUBLISH_TOKEN: "ghp_exampletokenvalue1234567890",
        GH_FORBIDDEN: "1",
      })
      expect(echoed.status).not.toBe(0)
      expect(echoed.stderr).not.toContain("ghp_exampletokenvalue1234567890")
      expect(echoed.stderr).toContain("[redacted]")
      expect(echoed.stderr).toContain("personal access token")
      expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("complete-resolutions.py uses --token-env and refuses a missing variable before GitHub", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-pat-complete-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. Resolution needs the named PAT.")
      const help = runComplete(env, "--help")
      expect(help.status, help.stderr).toBe(0)
      expect(help.stdout).toContain("--token-env")
      expect(help.stdout).toContain("command line")
      const missing = runComplete(env, "--token-env", "REVIEW_PUBLISH_TOKEN", payload, approval)
      expect(missing.status, missing.stderr).toBe(4)
      expect(missing.stderr).toContain("REVIEW_PUBLISH_TOKEN is missing or empty")
      expect(missing.stderr).toContain("GitHub was not called.")
      expect(callsOf(state)).toEqual([])
      const blank = runComplete({ ...env, REVIEW_PUBLISH_TOKEN: "" }, "--token-env", "REVIEW_PUBLISH_TOKEN", payload, approval)
      expect(blank.status, blank.stderr).toBe(4)
      expect(blank.stderr).toContain("missing or empty")
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("complete-resolutions.py resolves with the named personal access token", () => {
    const fixture = freshReview("review-pat-complete-resolve-")
    const { directory, payload, approval, state } = fixture
    const token = "ghp_resolverexampletoken1234567890"
    try {
      const { env } = resolutionDraft(fixture, ["fixed"], realGh)
      expect(approve(payload, approval, env).status).toBe(0)
      const denied = run(["post", payload, approval], { ...env, GH_RESOLVE_FORBIDDEN: "1" })
      expect(denied.status).not.toBe(0)
      expect(denied.stdout).toContain("REVIEW_URL=")
      const finished = runComplete({ ...env, GITHUB_CC: token }, "--token-env", "GITHUB_CC", payload, approval)
      expect(finished.status, `${finished.stdout}\n${finished.stderr}`).toBe(0)
      expect(finished.stdout).toContain("THREAD_RESOLVED=PRRT_fixture0")
      expect(finished.stdout + finished.stderr).not.toContain(token)
      expect(fs.readFileSync(path.join(state, "resolve-token-sha256"), "utf8")).toBe(tokenSha(token))
      // threads and the App post each mint once. The completion uses the named PAT.
      expect(callsOf(state).filter((line) => line.includes("access_tokens"))).toEqual([
        "POST app/installations/67890/access_tokens",
        "POST app/installations/67890/access_tokens",
      ])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("does not publish when the head moves during the reviews lookup", async () => {
    await expectNoPublishWhenRevisionMoves("head")
  }, 15000)

  it("does not publish when the base moves during the reviews lookup", async () => {
    await expectNoPublishWhenRevisionMoves("base")
  }, 15000)
})

async function expectNoPublishWhenRevisionMoves(kind: "head" | "base"): Promise<void> {
  const { directory, payload, approval, bin, state } = freshReview(`review-move-${kind}-`)
  fs.writeFileSync(path.join(state, "base"), `${"a".repeat(40)}\n`)
  const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_HOLD_GET: "1" }
  const pull = "GET repos/oakimov/cursor-opencode-provider/pulls/156"
  let child: ChildProcess | undefined
  try {
    installDraft(payload, approval, env, 156, "Summary of the checked diff.\n", "P1. A moved revision during lookup must not be published.")
    const approvalBytes = fs.readFileSync(approval)
    child = spawnPost(payload, approval, env)
    const done = collect(child)
    waitFor("reviews lookup", () => callsOf(state).some((line) => line.endsWith("/reviews")))
    const duringLookup = callsOf(state)
    expect(duringLookup.filter((line) => line === pull)).toHaveLength(1)
    expect(duringLookup.some((line) => line.endsWith("/reviews"))).toBe(true)
    expect(duringLookup.some((line) => line.startsWith("POST ") && line.endsWith("/reviews"))).toBe(false)
    if (kind === "head") fs.writeFileSync(path.join(state, "head"), `${otherHead}\n`)
    else fs.writeFileSync(path.join(state, "base"), `${"d".repeat(40)}\n`)
    fs.writeFileSync(path.join(state, "release"), "go\n")
    const result = await done
    expect(result.status, `${result.stdout}\n${result.stderr}\n${callsOf(state).join("\n")}\n${postBodies(state)}`).toBe(6)
    expect(result.stderr).toContain("The pull request revision changed. Refresh the review and approve it again.")
    expect(postsOf(state)).toBe(0)
    expect(postBodies(state)).toBe("")
    expect(fs.readFileSync(approval).equals(approvalBytes)).toBe(true)
    expect(JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8"))).toEqual([])
    const calls = callsOf(state)
    const reviewsAt = calls.findIndex((line) => line.endsWith("/reviews"))
    const pullGets = calls.map((line, index) => ({ line, index })).filter((item) => item.line === pull)
    expect(pullGets).toHaveLength(2)
    expect(pullGets[0]!.index).toBeLessThan(reviewsAt)
    expect(pullGets[1]!.index).toBeGreaterThan(reviewsAt)
    expect(calls.some((line) => line.startsWith("POST ") && line.endsWith("/reviews"))).toBe(false)
    const journalDir = path.join(directory, ".review-publish")
    const journals = fs.existsSync(journalDir) ? fs.readdirSync(journalDir).filter((name) => name.endsWith(".json")) : []
    expect(journals).toEqual([])
  } finally {
    stopProcess(child)
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

describe.skipIf(posixOnly)("review artifact retention", () => {
  it("defaults to the harness store rather than the process temp directory or working directory", () => {
    const { directory, bin, state } = freshReview("review-default-store-")
    try {
      const harness = path.join(directory, "harness")
      const scripts = path.join(harness, "scripts")
      const temporary = path.join(directory, "ephemeral")
      fs.mkdirSync(scripts, { recursive: true })
      fs.mkdirSync(temporary)
      const script = path.join(scripts, "review-publish.py")
      fs.copyFileSync(path.join(root, "scripts/review-publish.py"), script)
      const processEnv: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, TMPDIR: temporary, PYTHONDONTWRITEBYTECODE: "1" }
      delete processEnv.REVIEW_ARTIFACT_DIR
      const started = spawnSync(python, [script, "start", "oakimov", "cursor-opencode-provider", "156"], { cwd: temporary, env: processEnv, encoding: "utf8" })
      expect(started.status, started.stderr).toBe(0)
      const workspace = started.stdout.trim()
      expect(path.dirname(workspace)).toBe(fs.realpathSync(path.join(harness, ".review-artifacts")))
      fs.rmSync(temporary, { recursive: true })
      expect(fs.existsSync(path.join(workspace, "review.json"))).toBe(true)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("starts in durable storage and recovers the exact shown preview after temporary working files are removed", () => {
    const fixture = freshReview("review-retention-")
    const { directory, bin, state } = fixture
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      const started = run(["start", "oakimov", "cursor-opencode-provider", "156"], env)
      expect(started.status, started.stderr).toBe(0)
      const workspace = started.stdout.trim()
      expect(path.dirname(workspace)).toBe(fs.realpathSync(path.join(directory, "retained")))
      expect(fs.statSync(workspace).mode & 0o777).toBe(0o700)
      expect(JSON.parse(fs.readFileSync(path.join(workspace, "review.json"), "utf8")).head).toBe(head)
      expect(run(["cleanup", workspace], env).status).not.toBe(0)

      // Reproduce the legacy mistake without losing the durable copy.
      const temporary = path.join(directory, "ephemeral")
      fs.mkdirSync(temporary)
      const source = path.join(temporary, "review.json")
      const payload = path.join(temporary, "preview.json")
      const original = JSON.stringify(structuredResult(), null, 2) + "\n"
      fs.writeFileSync(source, original)
      const rendered = renderReview(source, payload, env)
      expect(rendered.status).toBe(0)
      const draftStore = rendered.stderr.match(/REVIEW_RETAINED=(.+)/)![1]!
      fs.writeFileSync(source, JSON.stringify(structuredResult()))
      expect(renderReview(source, payload, env).status).toBe(0)
      expect(fs.readFileSync(path.join(draftStore, "review.json"), "utf8")).toBe(original)
      expect(fs.readdirSync(draftStore).filter((name) => name.startsWith("source-")).length).toBe(2)
      expect(run(["stamp", payload], env).status).toBe(0)
      const shown = run(["show", payload], env)
      expect(shown.status, shown.stderr).toBe(0)
      const retained = shown.stderr.match(/REVIEW_RETAINED=(.+)/)?.[1]
      expect(retained).toBeDefined()
      const saved = path.join(retained!, "payload.json")
      fs.rmSync(temporary, { recursive: true })
      expect(fs.readFileSync(saved, "utf8")).toBe(shown.stdout)
      expect(fs.readFileSync(`${saved}.preview`, "utf8")).toBe(shown.stdout)
      expect(createHash("sha256").update(fs.readFileSync(saved)).digest("hex")).toBe(previewDigest(shown.stderr))
      expect(JSON.parse(fs.readFileSync(path.join(retained!, "review.json"), "utf8"))).toEqual(structuredResult())
      expect(run(["cleanup", retained!], env).stderr).toContain("pending")
      const approval = path.join(retained!, "approval.json")
      expect(run(["approve", saved, approval, previewDigest(shown.stderr)], env).status).toBe(0)
      expect(run(["deny", approval], env).status).toBe(0)
      expect(run(["cleanup", retained!], env).status).not.toBe(0)
      expect(fs.existsSync(saved)).toBe(true)
      expect(postsOf(state)).toBe(0)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("retains unconfirmed publication and permits explicit discard without resending", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-retention-posted-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      writeLegacyPayload(payload, draft([]))
      expect(run(["stamp", payload], env).status).toBe(0)
      const shown = run(["show", payload], env)
      const retained = shown.stderr.match(/REVIEW_RETAINED=(.+)/)![1]!
      expect(run(["approve", payload, approval, previewDigest(shown.stderr)], env).status).toBe(0)
      const unknown = run(["post", payload, approval], { ...env, GH_FAIL: "1" })
      expect(unknown.status).not.toBe(0)
      expect(run(["cleanup", retained], env).status).not.toBe(0)
      // Explicit discard ends an unconfirmed attempt; it is not permission to resend.
      const discarded = run(["cleanup", retained, "--discard-instruction", "Discard this unposted review."], env)
      expect(discarded.status, discarded.stderr).toBe(0)
      expect(fs.existsSync(retained)).toBe(false)
      expect(run(["post", payload, approval], env).stderr).toContain("explicitly discarded")
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("cleans a posted workspace while refusing changed artifacts and directories outside the store", () => {
    const { directory, bin, state } = freshReview("review-durable-cleanup-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    try {
      const workspace = run(["start", "oakimov", "cursor-opencode-provider", "156"], env).stdout.trim()
      const source = path.join(workspace, "review.json")
      const payload = path.join(workspace, "payload.json")
      const approval = path.join(workspace, "approval.json")
      fs.writeFileSync(source, JSON.stringify(structuredResult()))
      expect(renderReview(source, payload, env).status).toBe(0)
      expect(run(["stamp", payload], env).status).toBe(0)
      const shown = run(["show", payload], env)
      const retained = shown.stderr.match(/REVIEW_RETAINED=(.+)/)![1]!
      expect(run(["approve", payload, approval, previewDigest(shown.stderr)], env).status).toBe(0)
      expect(run(["post", payload, approval], env).status).toBe(0)
      fs.writeFileSync(source, JSON.stringify(structuredResult({ limitations: ["A new draft needs another review."] })))
      expect(run(["cleanup", workspace], env).status).not.toBe(0)
      expect(fs.existsSync(source)).toBe(true)
      expect(run(["cleanup", directory], env).status).not.toBe(0)
      expect(run(["cleanup", retained], env).status).toBe(0)
      expect(fs.existsSync(retained)).toBe(false)
      expect(run(["cleanup", workspace, "--discard-instruction", "Discard the revised draft."], env).status).toBe(0)
      expect(fs.existsSync(workspace)).toBe(false)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
