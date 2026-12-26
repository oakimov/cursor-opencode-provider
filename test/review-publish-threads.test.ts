import { describe, expect, it } from "bun:test"
import { type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { posixOnly } from "./platform.js"
import {
  approve,
  callsOf,
  checkpointText,
  collect,
  draft,
  evidenceLedger,
  freshReview,
  head,
  otherHead,
  postBodies,
  postsOf,
  previewDigest,
  renderReview,
  realGh,
  resolutionDraft,
  resolutionsOf,
  run,
  runComplete,
  spawnPost,
  stopProcess,
  structuredResult,
  SYSTEM_PATH,
  usePublisher,
  waitFor,
  writeLegacyPayload,
} from "./review-publish-fixture.js"

usePublisher()

describe.skipIf(posixOnly)("review thread resolution", () => {
  it("reads all replies and pages, then resolves only approved fixed or refuted findings as the App", () => {
    const fixture = freshReview("review-resolve-")
    const { directory, payload, approval, state } = fixture
    try {
      const { env } = resolutionDraft(fixture, ["fixed", "refuted"], { GH_THREAD_PAGE_SIZE: "1" })
      const before = callsOf(state)
      expect(run(["post", payload, approval], env).status).toBe(4)
      expect(callsOf(state)).toEqual(before)
      expect(postsOf(state)).toBe(0)
      expect(resolutionsOf(state)).toEqual([])
      expect(approve(payload, approval, env).status).toBe(0)
      // The run that posts and resolves shows what reaches `gh`.
      const posted = run(["post", payload, approval], { ...env, ...realGh })
      expect(posted.status, posted.stderr).toBe(0)
      expect(posted.stdout).toContain("REVIEW_URL=")
      expect(posted.stdout).toContain("THREAD_RESOLVED=PRRT_fixture0")
      expect(posted.stdout).toContain("THREAD_RESOLVED=PRRT_fixture1")
      expect(resolutionsOf(state)).toEqual(["PRRT_fixture0", "PRRT_fixture1"])
      const visible = JSON.parse(fs.readFileSync(path.join(state, "threads.json"), "utf8")) as Array<{ isResolved: boolean }>
      expect(visible.every((thread) => thread.isResolved)).toBe(true)
      expect(checkpointText(directory)).toContain('"resolutions"')
      expect(run(["post", payload, approval], env).status).toBe(0)
      expect(postsOf(state)).toBe(1)
      expect(resolutionsOf(state)).toHaveLength(2)
      // Reopening by a human is not undone by a retry of the old approval.
      visible[0]!.isResolved = false
      fs.writeFileSync(path.join(state, "threads.json"), JSON.stringify(visible))
      expect(run(["post", payload, approval], env).status).not.toBe(0)
      expect(resolutionsOf(state)).toHaveLength(2)
      expect(fs.readFileSync(path.join(state, "saw-app-key"), "utf8")).toBe("0")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("requires a resolution for an addressed inline finding and refuses unresolved or mismatched actions", () => {
    const fixture = freshReview("review-resolution-schema-")
    const { directory, payload, state } = fixture
    try {
      const { env, source, threads } = resolutionDraft(fixture)
      const original = JSON.parse(fs.readFileSync(source, "utf8")) as Record<string, unknown>
      const action = { action: "resolve", thread: threads[0]!.id, finding: "earlier-0", snapshot: "a".repeat(64), body: "Addressed", evidence: "test/review-publish.test.ts:1" }
      const previous = { id: "earlier-0", status: "fixed", source: threads[0]!.comments[0]!.url, note: "Verified in the current head." }
      for (const change of [
        { mutations: [] },
        { prior: [{ ...previous, status: "unverified" }], mutations: [action] },
        { prior: [{ ...previous, status: "still_present" }], mutations: [action] },
        { mutations: [{ ...action, finding: "another-finding" }] },
        { mutations: [{ ...action, snapshot: "not-a-snapshot" }] },
        { mutations: [action, action] },
      ]) {
        fs.writeFileSync(source, JSON.stringify({ ...original, ...change }))
        expect(renderReview(source, payload, env).status).toBe(2)
      }
      expect(postsOf(state)).toBe(0)
      expect(resolutionsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("refuses a re-review that omits an open earlier thread", () => {
    const fixture = freshReview("review-thread-omission-")
    const { directory, payload, approval, state } = fixture
    try {
      const { env, source } = resolutionDraft(fixture)
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [], prior: [], mutations: [] })))
      expect(renderReview(source, payload, env).status).toBe(0)
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      const posted = run(["post", payload, approval], env)
      expect(posted.status).not.toBe(0)
      expect(posted.stderr).toContain("not classified")
      expect(postsOf(state)).toBe(0)
      expect(resolutionsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects changed discussion, a different source comment, or a thread on another PR before posting", () => {
    for (const change of ["reply", "source", "target"] as const) {
      const fixture = freshReview("review-stale-thread-")
      const { directory, payload, approval, state } = fixture
      try {
        const { env, threads } = resolutionDraft(fixture)
        expect(approve(payload, approval, env).status).toBe(0)
        if (change === "reply") threads[0]!.comments[1]!.body = "New evidence needs re-review."
        if (change === "source") threads[0]!.comments[0]!.url += "-different"
        if (change === "target") threads[0]!.pullRequest.number = 157
        fs.writeFileSync(path.join(state, "threads.json"), JSON.stringify(threads))
        expect(run(["post", payload, approval], env).status).not.toBe(0)
        expect(postsOf(state)).toBe(0)
        expect(resolutionsOf(state)).toEqual([])
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    }
  })

  it("stops thread actions if the head, replies, denial, or approval changes after the review is submitted", () => {
    for (const after of ["reply", "head", "deny", "replacement"]) {
      const fixture = freshReview("review-thread-race-")
      const { directory, payload, approval, state } = fixture
      try {
        const { env } = resolutionDraft(fixture)
        expect(approve(payload, approval, env).status).toBe(0)
        const posted = run(["post", payload, approval], { ...env, GH_AFTER_REVIEW: after, GH_APPROVAL_PATH: approval })
        expect(posted.status, after).not.toBe(0)
        expect(postsOf(state)).toBe(1)
        expect(resolutionsOf(state)).toEqual([])
        expect(posted.stdout).not.toContain("THREAD_RESOLVED=")
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    }
  })

  it("keeps the review receipt on a rejected resolution and safely retries the rejected action", () => {
    const fixture = freshReview("review-resolve-forbidden-")
    const { directory, payload, approval, state } = fixture
    try {
      const { env } = resolutionDraft(fixture, ["fixed", "refuted"])
      expect(approve(payload, approval, env).status).toBe(0)
      const rejected = run(["post", payload, approval], { ...env, GH_RESOLVE_FORBIDDEN_THREAD: "PRRT_fixture1" })
      expect(rejected.status).not.toBe(0)
      expect(rejected.stdout).toContain("REVIEW_URL=")
      expect(rejected.stdout).toContain("THREAD_RESOLVED=PRRT_fixture0")
      expect(rejected.stdout).not.toContain("THREAD_RESOLVED=PRRT_fixture1")
      expect(checkpointText(directory)).toContain('"state": "posted"')
      expect(checkpointText(directory)).toContain('"state": "rejected"')
      expect(run(["post", payload, approval], env).status).toBe(0)
      expect(postsOf(state)).toBe(1)
      expect(resolutionsOf(state)).toEqual(["PRRT_fixture0", "PRRT_fixture1", "PRRT_fixture1"])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("confirms visible ambiguous resolutions on retry and never blindly repeats an unconfirmed mutation", () => {
    for (const committed of [false, true]) {
      const fixture = freshReview("review-resolution-unknown-")
      const { directory, payload, approval, state } = fixture
      try {
        const { env } = resolutionDraft(fixture)
        expect(approve(payload, approval, env).status).toBe(0)
        expect(run(["post", payload, approval], { ...env, GH_RESOLVE_UNKNOWN: "1", GH_RESOLVE_COMMIT: committed ? "1" : "0" }).status).not.toBe(0)
        const retried = run(["post", payload, approval], env)
        expect(retried.status === 0).toBe(committed)
        expect(resolutionsOf(state)).toHaveLength(1)
        expect(postsOf(state)).toBe(1)
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    }
  })

  it("requires both a matching mutation receipt and resolved readback", () => {
    for (const flag of ["GH_RESOLVE_WRONG_RECEIPT", "GH_RESOLVE_NOT_APPLIED"]) {
      const fixture = freshReview("review-resolution-receipt-")
      const { directory, payload, approval } = fixture
      try {
        const { env } = resolutionDraft(fixture)
        expect(approve(payload, approval, env).status).toBe(0)
        const sent = run(["post", payload, approval], { ...env, [flag]: "1" })
        expect(sent.status).not.toBe(0)
        expect(sent.stdout).not.toContain("THREAD_RESOLVED=")
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    }
  })

  it("records an integration-forbidden rejection as proven and retries it after the grant is corrected", () => {
    const fixture = freshReview("review-resolve-integration-")
    const { directory, payload, approval, state } = fixture
    try {
      const { env } = resolutionDraft(fixture, ["fixed", "refuted"])
      expect(approve(payload, approval, env).status).toBe(0)
      const denied = run(["post", payload, approval], { ...env, GH_RESOLVE_INTEGRATION_THREAD: "PRRT_fixture0" })
      expect(denied.status).not.toBe(0)
      expect(denied.stderr).toContain("Resource not accessible by integration")
      expect(denied.stdout).toContain("REVIEW_URL=")
      expect(denied.stdout).not.toContain("THREAD_RESOLVED=")
      expect(checkpointText(directory)).toContain('"state": "posted"')
      expect(checkpointText(directory)).toContain('"state": "rejected"')
      expect(checkpointText(directory)).not.toContain('"state": "sending"')
      const retried = run(["post", payload, approval], env)
      expect(retried.status, retried.stderr).toBe(0)
      expect(retried.stdout).toContain("THREAD_RESOLVED=PRRT_fixture0")
      expect(retried.stdout).toContain("THREAD_RESOLVED=PRRT_fixture1")
      expect(postsOf(state)).toBe(1)
      expect(resolutionsOf(state)).toEqual(["PRRT_fixture0", "PRRT_fixture0", "PRRT_fixture1"])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("a retry after posting skips classification of the review's own open comment threads but not replies on them", () => {
    const fixture = freshReview("review-own-threads-")
    const { directory, payload, approval, state, bin } = fixture
    try {
      const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
      const earlier = {
        id: "PRRT_earlier",
        isResolved: false,
        pullRequest: { number: 156, repository: { nameWithOwner: "oakimov/cursor-opencode-provider" } },
        comments: [
          { id: "original", url: "https://github.com/oakimov/cursor-opencode-provider/pull/156#discussion_r900", body: "Earlier review finding", updatedAt: "2026-01-01T00:00:00Z" },
          { id: "reply", url: "https://github.com/oakimov/cursor-opencode-provider/pull/156#discussion_r901", body: "The author says this is addressed.", updatedAt: "2026-01-02T00:00:00Z" },
        ],
      }
      fs.writeFileSync(path.join(state, "threads.json"), JSON.stringify([earlier]))
      const inventory = run(["threads", "oakimov", "cursor-opencode-provider", "156"], env)
      expect(inventory.status, inventory.stderr).toBe(0)
      const snapshot = (JSON.parse(inventory.stdout) as { threads: Array<{ snapshot: string }> }).threads[0]!.snapshot
      const source = path.join(directory, "result.json")
      fs.writeFileSync(source, JSON.stringify(structuredResult({
        prior: [{ id: "earlier-0", status: "fixed", source: earlier.comments[0]!.url, note: "Verified the current branch against its regression test." }],
        mutations: [{ action: "resolve", thread: "PRRT_earlier", finding: "earlier-0", snapshot, body: "The earlier finding is addressed at the reviewed head.", evidence: "scripts/review-publish.py:1; test/review-publish.test.ts:1" }],
      })))
      expect(renderReview(source, payload, env).status).toBe(0)
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      // The review posts with one inline finding; its first resolution is rejected.
      const denied = run(["post", payload, approval], { ...env, GH_RESOLVE_INTEGRATION_THREAD: "PRRT_earlier" })
      expect(denied.status).not.toBe(0)
      expect(postsOf(state)).toBe(1)
      // GitHub now also lists the posted review's own comment as an open thread.
      const posted = JSON.parse(fs.readFileSync(path.join(state, "comments.json"), "utf8")) as Array<{ html_url: string }>
      expect(posted).toHaveLength(1)
      const own = {
        id: "PRRT_own",
        isResolved: false,
        pullRequest: { number: 156, repository: { nameWithOwner: "oakimov/cursor-opencode-provider" } },
        comments: posted.map((row) => ({ id: `own-${row.html_url}`, url: row.html_url, body: "Current review finding", updatedAt: "2026-01-03T00:00:00Z" })),
      }
      fs.writeFileSync(path.join(state, "threads.json"), JSON.stringify([earlier, own]))
      const retried = run(["post", payload, approval], env)
      expect(retried.status, retried.stderr).toBe(0)
      expect(postsOf(state)).toBe(1)
      expect(retried.stdout).toContain("THREAD_RESOLVED=PRRT_earlier")
      expect(resolutionsOf(state)).toEqual(["PRRT_earlier", "PRRT_earlier"])
      // A reply on the review's own thread still demands a fresh review.
      const threads = JSON.parse(fs.readFileSync(path.join(state, "threads.json"), "utf8")) as Array<{ comments: Array<{ id: string; url: string; body: string; updatedAt: string }> }>
      threads[1]!.comments.push({ id: "author-reply", url: posted[0]!.html_url + "-reply", body: "The author responds to the finding.", updatedAt: "2026-01-04T00:00:00Z" })
      fs.writeFileSync(path.join(state, "threads.json"), JSON.stringify(threads))
      const refused = run(["post", payload, approval], env)
      expect(refused.status).not.toBe(0)
      expect(refused.stderr).toContain("not classified")
      expect(resolutionsOf(state)).toHaveLength(2)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("completes rejected resolutions idempotently through complete-resolutions.py", () => {
    const fixture = freshReview("review-complete-resolutions-")
    const { directory, payload, approval, state } = fixture
    try {
      const { env } = resolutionDraft(fixture, ["fixed", "refuted"])
      expect(approve(payload, approval, env).status).toBe(0)
      const denied = run(["post", payload, approval], { ...env, GH_RESOLVE_FORBIDDEN_THREAD: "PRRT_fixture1" })
      expect(denied.status).not.toBe(0)
      expect(denied.stdout).toContain("REVIEW_URL=")
      expect(denied.stdout).toContain("THREAD_RESOLVED=PRRT_fixture0")
      expect(denied.stdout).not.toContain("THREAD_RESOLVED=PRRT_fixture1")
      const finished = runComplete({ ...env, ...realGh }, payload, approval)
      expect(finished.status, finished.stderr).toBe(0)
      expect(finished.stdout).toContain("THREAD_RESOLVED=PRRT_fixture0")
      expect(finished.stdout).toContain("THREAD_RESOLVED=PRRT_fixture1")
      expect(postsOf(state)).toBe(1)
      expect(resolutionsOf(state)).toEqual(["PRRT_fixture0", "PRRT_fixture1", "PRRT_fixture1"])
      const again = runComplete(env, payload, approval)
      expect(again.status, again.stderr).toBe(0)
      expect(again.stdout).toContain("THREAD_RESOLVED=PRRT_fixture0")
      expect(again.stdout).toContain("THREAD_RESOLVED=PRRT_fixture1")
      expect(resolutionsOf(state)).toHaveLength(3)
      expect(postsOf(state)).toBe(1)
      expect(fs.readFileSync(path.join(state, "saw-app-key"), "utf8")).toBe("0")
      const digest = createHash("sha256").update(fs.readFileSync(payload)).digest("hex")
      const retained = path.join(directory, "retained", `preview-${digest}`)
      const cleanup = run(["cleanup", retained], env)
      expect(cleanup.status, cleanup.stderr).toBe(0)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("complete-resolutions.py refuses a missing approval and a review without a confirmed receipt", () => {
    const fixture = freshReview("review-complete-refusals-")
    const { directory, payload, approval, state } = fixture
    try {
      const { env } = resolutionDraft(fixture, ["fixed"])
      const unapproved = runComplete(env, payload, approval)
      expect(unapproved.status).toBe(4)
      expect(unapproved.stderr).toContain("No approval file")
      expect(postsOf(state)).toBe(0)
      expect(resolutionsOf(state)).toEqual([])
      expect(approve(payload, approval, env).status).toBe(0)
      const unreceived = runComplete(env, payload, approval)
      expect(unreceived.status).toBe(1)
      expect(unreceived.stderr).toContain("No confirmed review receipt")
      expect(postsOf(state)).toBe(0)
      expect(resolutionsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe.skipIf(posixOnly)("review evidence gate", () => {
  it("requires failed checks to be adjudicated beyond their baseline provenance", () => {
    const { directory, payload, bin, state } = freshReview("review-diagnostics-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const source = path.join(directory, "result.json")
    const ledgerPath = path.join(directory, "ledger.json")
    const clean = structuredResult({ outcome: "clean", findings: [] })
    const checks = [...clean.checks, { name: "model-contracts", status: "failed", exitCode: 1,
      detail: "Accepted metadata disappears before the changed catalog export.",
      failure: { cause: "baseline", evidence: "The same accepted input loses the tuple on base and head." },
    }]
    const diagnostic = { id: "lost-tuple", check: "model-contracts",
      observation: "A selectable upstream tuple is missing from the consumer catalog.",
      classification: "defect", basis: "The changed catalog path still reaches the lossy shared producer.", candidates: [] as string[],
    }
    const render = (result: unknown, ledger: unknown) => {
      fs.rmSync(payload, { force: true })
      fs.writeFileSync(source, JSON.stringify(result))
      fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
      return run(["render", source, payload], env)
    }
    const ledger = { ...evidenceLedger(clean), diagnostics: [diagnostic] }
    try {
      for (const [diagnostics, expected] of [
        [[], "diagnostics.checks"],
        [[{ ...diagnostic, classification: "baseline" }], ".classification"],
        [[diagnostic], ".findings"],
        [[{ ...diagnostic, classification: "unresolved" }], ".incomplete"],
        [[{ ...diagnostic, classification: "outside-scope", basis: "" }], ".basis"],
        [[{ ...diagnostic, classification: "environment", check: "diff" }], ".check"],
        [[{ ...diagnostic, classification: "outside-scope", candidates: [null] }], ".candidates"],
        [[{ ...diagnostic, classification: "environment" }, { ...diagnostic, classification: "environment" }], ".id"],
      ] as const) {
        const refused = render({ ...clean, checks }, { ...ledger, diagnostics })
        expect(refused.status, refused.stderr).toBe(2)
        expect(refused.stderr).toContain(expected)
        expect(fs.existsSync(payload)).toBe(false)
      }
      // Once in-scope, pre-existing provenance does not erase the finding.
      const found = structuredResult({ checks })
      const foundLedger = evidenceLedger(found)
      foundLedger.candidates[0]!.provenance = "preexisting"
      expect(render(found, { ...foundLedger, diagnostics: [{ ...diagnostic, candidates: [found.findings[0]!.id] }] }).status).toBe(0)
      expect(JSON.parse(fs.readFileSync(payload, "utf8")).body).toContain("1 actionable finding.")

      // An unrelated baseline defect can remain outside this PR's behavior scope.
      const outside = { ...diagnostic, classification: "outside-scope",
        basis: "This retention-only change never consumes the model catalog; the separate catalog defect is outside its reachable behavior." }
      expect(render({ ...clean, checks }, { ...ledger, diagnostics: [outside] }).status).toBe(0)
      // Unknown causes remain explicitly incomplete, even with passing reruns.
      const incomplete = structuredResult({ outcome: "incomplete", findings: [], checks })
      expect(render(incomplete, { ...evidenceLedger(incomplete), diagnostics: [{ ...diagnostic,
        classification: "unresolved", basis: "The isolated case passes but the full suite failure has no established cause yet.",
      }] }).status).toBe(0)
      expect(JSON.parse(fs.readFileSync(payload, "utf8")).body).toContain("incomplete")
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("publishes a finding that failed the isolated check, although that withheld the live evidence", () => {
    const { directory, payload, bin, state } = freshReview("review-withheld-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const source = path.join(directory, "result.json")
    const base = structuredResult()
    const others = base.checks.filter((check) => check.name !== "isolated-check")
    const failed = { name: "isolated-check", status: "failed", exitCode: 1, detail: "One unit test of the changed code fails." }
    const live = { name: "live-shell", status: "unavailable", withheldBy: "isolated-check", detail: "The live shell scenario did not run." }
    const defect = { id: "failing-test", check: "isolated-check", observation: "The test of the changed code fails.",
      classification: "defect", basis: "The reported race makes it fail.", candidates: [base.findings[0]!.id] }
    const render = (checks: object[], diagnostics: object[], outcome = "findings") => {
      fs.rmSync(payload, { force: true })
      const result = structuredResult({ outcome, checks, ...(outcome === "clean" ? { findings: [] } : {}) })
      fs.writeFileSync(source, JSON.stringify(result))
      fs.writeFileSync(path.join(directory, "ledger.json"), JSON.stringify({ ...evidenceLedger(result), diagnostics }))
      return run(["render", source, payload], env)
    }
    try {
      const accepted = render([...others, failed, live], [defect])
      expect(accepted.status, accepted.stderr).toBe(0)
      expect(JSON.parse(fs.readFileSync(payload, "utf8")).body).toContain(
        "- live-shell: unavailable. The live shell scenario did not run.\n  Not run, because isolated-check failed on this revision.\n")

      const { withheldBy: _withheldBy, ...unexplained } = live
      const environment = { ...failed, failure: { cause: "environment", evidence: "The machine has no namespaces." } }
      const unrelated = { ...defect, classification: "environment", candidates: [] }
      for (const [name, checks, diagnostics, problem, outcome] of [
        ["no reason", [...others, failed, unexplained], [defect], "outcome"],
        ["an unavailable non-live check", [...others, failed, { ...live, name: "source-review" }], [defect], "withheldBy"],
        ["a live run still needed", [...others, { ...failed, exitCode: 3 }, live], [defect], "withheldBy"],
        ["a passed check withholds nothing", [...others, { ...failed, status: "passed", exitCode: 0 }, live], [], "withheldBy"],
        ["not the revision's failure", [...others, environment, live], [unrelated], "withheldBy"],
        ["not the revision's failure, by its diagnosis", [...others, failed, live], [unrelated], "diagnostics.withheldBy"],
        ["one more cause", [...others, failed, live], [defect, { ...unrelated, id: "other" }], "diagnostics.withheldBy"],
        ["the diff itself", [...others.filter((check) => check.name !== "diff"), failed, { ...live, name: "diff" }], [defect], "withheldBy"],
        ["a clean review", [...others, failed, live], [unrelated], "outcome", "clean"],
      ] as const) {
        const refused = render([...checks], [...diagnostics], outcome)
        expect(refused.status, `${name}: ${refused.stderr}`).toBe(2)
        expect(refused.stderr, name).toContain(problem)
        expect(fs.existsSync(payload), name).toBe(false)
      }
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("keeps a defect on the reviewed head actionable when another revision fixes it", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-revision-scope-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const source = path.join(directory, "result.json")
    const ledgerPath = path.join(directory, "ledger.json")
    const result = structuredResult()
    const original = evidenceLedger(result)
    const candidate = { ...original.candidates[0]!, assessment: {
      head, status: "present", basis: "The reviewed head still sends the replacement.",
      elsewhere: [{ revision: otherHead, status: "fixed", basis: "The other revision pins the operation." }],
    } }
    const ledger = { ...original, candidates: [candidate] }
    const externalFixes = [{ finding: candidate.id, revision: otherHead,
      detail: "The separate commit pins the operation; the reviewed head still has the defect." }]
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [] })))
      // The former shape admitted a clean verdict after the agent relabelled
      // the reproduced problem operational because another tree repaired it.
      fs.writeFileSync(ledgerPath, JSON.stringify({ ...ledger, candidates: [{ ...candidate,
        disposition: "operational", violation: "", provenance: "not-applicable",
      }] }))
      const dismissed = run(["render", source, payload], env)
      expect(dismissed.status, dismissed.stderr).toBe(2)
      expect(dismissed.stderr).toContain("assessment.disposition")
      expect(fs.existsSync(payload)).toBe(false)

      fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
      const clean = run(["render", source, payload], env)
      expect(clean.status, clean.stderr).toBe(2)
      expect(clean.stderr).toContain("findings.candidates")
      fs.writeFileSync(source, JSON.stringify(result))
      const hiddenFix = run(["render", source, payload], env)
      expect(hiddenFix.status, hiddenFix.stderr).toBe(2)
      expect(hiddenFix.stderr).toContain("externalFixes.candidates")

      fs.writeFileSync(source, JSON.stringify(structuredResult({ externalFixes })))
      const rendered = run(["render", source, payload], env)
      expect(rendered.status, rendered.stderr).toBe(0)
      const value = JSON.parse(fs.readFileSync(payload, "utf8"))
      expect(value.evidence.version).toBe(4)
      expect(value.body).toContain("1 actionable finding.")
      expect(value.body).toContain("outside the reviewed head")
      expect(value.body).toContain(otherHead)
      expect(value.head).toBe(head)
      expect(value.comments).toHaveLength(1)
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      expect(run(["post", payload, approval], env).status).toBe(0)
      expect(postBodies(state)).toContain("1 actionable finding.")
      expect(postBodies(state)).toContain(otherHead)
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("distinguishes a fixed reviewed head and a genuine operational limitation from a fix elsewhere", () => {
    const { directory, payload, bin, state } = freshReview("review-head-assessment-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const source = path.join(directory, "result.json")
    const ledgerPath = path.join(directory, "ledger.json")
    const original = evidenceLedger(structuredResult())
    const candidate = { ...original.candidates[0]!, disposition: "operational", violation: "",
      provenance: "not-applicable", assessment: { head, status: "not-a-defect",
        basis: "The environment lacks a required tool; source behavior satisfies its contract.", elsewhere: [] },
    }
    const render = (value: unknown) => {
      fs.writeFileSync(ledgerPath, JSON.stringify(value))
      return run(["render", source, payload], env)
    }
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [] })))
      const ledger = { ...original, candidates: [candidate] }
      expect(render(ledger).status).toBe(0)
      const fixedHead = { ...candidate, disposition: "refuted", assessment: {
        head, status: "absent", basis: "The repair is already in the reviewed head, verified at the source and regression.", elsewhere: [],
      } }
      expect(render({ ...ledger, candidates: [fixedHead] }).status).toBe(0)
      for (const [assessment, diagnostic] of [
        [{ ...candidate.assessment, head: otherHead }, "assessment.head"],
        [{ ...candidate.assessment, status: "present" }, "assessment.disposition"],
        [{ ...candidate.assessment, status: ["present"] }, "assessment.status"],
        [{ ...candidate.assessment, basis: "" }, "assessment.basis"],
        [{ ...candidate.assessment, elsewhere: [{ revision: otherHead, status: "fixed", basis: "Separate repair." }] }, "head-status"],
        [{ ...fixedHead.assessment, elsewhere: [{ revision: "main", status: "fixed", basis: "A moving branch is not evidence." }] }, ".revision"],
        [{ ...fixedHead.assessment, elsewhere: [{ revision: head, status: "fixed", basis: "The same revision is not elsewhere." }] }, ".revision"],
      ] as const) {
        const refused = render({ ...ledger, candidates: [{ ...candidate, assessment }] })
        expect(refused.status, refused.stderr).toBe(2)
        expect(refused.stderr).toContain(diagnostic)
      }
      const old = { ...original, version: 1,
        candidates: original.candidates.map(({ assessment: _assessment, ...item }) => item),
      }
      const legacy = render(old)
      expect(legacy.status, legacy.stderr).toBe(2)
      expect(legacy.stderr).toContain("ledger.version")
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.each([1, 2, 3])("recovers retained version-%i evidence without allowing a fresh downgrade", (version) => {
    const { directory, payload, approval, bin, state } = freshReview("review-scope-legacy-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const source = path.join(directory, "result.json")
    const result = structuredResult()
    try {
      fs.writeFileSync(source, JSON.stringify(result))
      expect(renderReview(source, payload, env).status).toBe(0)
      const value = JSON.parse(fs.readFileSync(payload, "utf8"))
      const ledger = evidenceLedger(result)
      const { diagnostics: _diagnostics, ...previousLedger } = ledger
      const legacy = JSON.stringify({ ...(version === 3 ? ledger : previousLedger), version,
        candidates: version === 1 ? ledger.candidates.map(({ assessment: _assessment, ...item }) => item) : ledger.candidates,
      })
      value.evidence = { version, ledgerSha256: createHash("sha256").update(legacy).digest("hex") }
      value.comments = value.comments.map(({ finding: _finding, update: _update, ...comment }: Record<string, unknown>) => ({
        ...comment, body: String(comment.body).split("\n\n<!-- cursor-finding:")[0],
      }))
      fs.writeFileSync(path.join(directory, `ledger-${value.evidence.ledgerSha256}.json`), legacy)
      fs.writeFileSync(payload, JSON.stringify(value, null, 2) + "\n")
      const refused = run(["stamp", payload], env)
      expect(refused.status, refused.stderr).toBe(2)
      expect(refused.stderr).toContain("Unretained legacy evidence")
      writeLegacyPayload(payload, JSON.stringify(value))
      const original = fs.readFileSync(payload)
      expect(run(["show", payload], env).status).toBe(0)
      expect(fs.readFileSync(payload)).toEqual(original)
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      expect(run(["post", payload, approval], env).status).toBe(0)
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("requires a matching completed ledger and an isolated command result before rendering", () => {
    const { directory, payload, bin, state } = freshReview("review-evidence-render-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const source = path.join(directory, "result.json")
    const ledgerPath = path.join(directory, "ledger.json")
    const result = structuredResult({ outcome: "clean", findings: [] })
    try {
      fs.writeFileSync(source, JSON.stringify(result))
      const missing = run(["render", source, payload], env)
      expect(missing.status, missing.stderr).toBe(2)
      expect(missing.stderr).toContain("ledger is missing")
      const ledger = evidenceLedger(result)
      for (const [change, diagnostic] of [
        [{ revision: otherHead }, "revision.head"],
        [{ passes: { ...ledger.passes, omissionsAnalyzed: false } }, "passes"],
        [{ candidates: evidenceLedger(structuredResult()).candidates }, "findings.candidates"],
      ] as const) {
        fs.writeFileSync(ledgerPath, JSON.stringify({ ...ledger, ...change }))
        const refused = run(["render", source, payload], env)
        expect(refused.status, refused.stderr).toBe(2)
        expect(refused.stderr).toContain(diagnostic)
        expect(fs.existsSync(payload)).toBe(false)
      }
      fs.writeFileSync(ledgerPath, JSON.stringify(ledger))
      fs.writeFileSync(source, JSON.stringify({ ...result, checks: result.checks.filter(check => check.name !== "isolated-check") }))
      const noCommand = run(["render", source, payload], env)
      expect(noCommand.status, noCommand.stderr).toBe(2)
      expect(noCommand.stderr).toContain("checks.isolated-check.exitCode")
      fs.writeFileSync(source, JSON.stringify(result))
      expect(run(["render", source, payload], env).status).toBe(0)
      const value = JSON.parse(fs.readFileSync(payload, "utf8"))
      expect(value.evidence.ledgerSha256).toBe(createHash("sha256").update(fs.readFileSync(ledgerPath)).digest("hex"))
      expect(value).not.toHaveProperty("ledger")
      expect(value.body).not.toContain("Fixture omission")
      expect(callsOf(state)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects fresh hand-built payloads and rechecks bound evidence before preview, approval and post", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-evidence-stages-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const source = path.join(directory, "result.json")
    try {
      // This is deliberately not the retained-legacy fixture helper.
      fs.writeFileSync(payload, draft([]))
      const bypass = run(["stamp", payload], env)
      expect(bypass.status, bypass.stderr).toBe(2)
      expect(bypass.stderr).toContain("evidence binding")
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [] })))
      expect(renderReview(source, payload, env).status).toBe(0)
      expect(run(["stamp", payload], env).status).toBe(0)
      const shown = run(["show", payload], env)
      expect(shown.status, shown.stderr).toBe(0)
      const value = JSON.parse(fs.readFileSync(payload, "utf8"))
      const bound = path.join(directory, `ledger-${value.evidence.ledgerSha256}.json`)
      const original = fs.readFileSync(bound)
      const originalPayload = fs.readFileSync(payload)
      fs.rmSync(bound)
      expect(run(["show", payload], env).status).toBe(2)
      expect(run(["approve", payload, approval, previewDigest(shown.stderr)], env).status).toBe(2)
      expect(fs.existsSync(approval)).toBe(false)
      fs.writeFileSync(bound, original)
      expect(run(["approve", payload, approval, previewDigest(shown.stderr)], env).status).toBe(0)
      fs.writeFileSync(bound, Buffer.concat([original, Buffer.from("\n")]))
      const changed = run(["post", payload, approval], env)
      expect(changed.status, changed.stderr).toBe(2)
      expect(changed.stderr).toContain("ledger changed")
      expect(callsOf(state)).toEqual([])
      // A new, internally consistent binding still needs a new preview/approval.
      const replacement = Buffer.concat([original, Buffer.from("\n")])
      value.evidence.ledgerSha256 = createHash("sha256").update(replacement).digest("hex")
      fs.writeFileSync(path.join(directory, `ledger-${value.evidence.ledgerSha256}.json`), replacement)
      fs.writeFileSync(payload, JSON.stringify(value, null, 2) + "\n")
      expect(run(["post", payload, approval], env).status).not.toBe(0)
      expect(callsOf(state)).toEqual([])
      fs.writeFileSync(payload, originalPayload)
      fs.writeFileSync(bound, original)
      expect(run(["post", payload, approval], env).status).toBe(0)
      expect(postsOf(state)).toBe(1)
      expect(postBodies(state)).not.toContain("Fixture omission")
      expect(postBodies(state)).not.toContain("ledgerSha256")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("refuses evidence removed during a held lookup without sending a review", async () => {
    const { directory, payload, approval, bin, state } = freshReview("review-evidence-race-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state, GH_HOLD_GET: "1" }
    const source = path.join(directory, "result.json")
    let child: ChildProcess | undefined
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [] })))
      expect(renderReview(source, payload, env).status).toBe(0)
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(approve(payload, approval, env).status).toBe(0)
      const value = JSON.parse(fs.readFileSync(payload, "utf8"))
      child = spawnPost(payload, approval, env)
      const done = collect(child)
      waitFor("reviews lookup", () => callsOf(state).some(line => line.endsWith("/reviews")))
      fs.rmSync(path.join(directory, `ledger-${value.evidence.ledgerSha256}.json`))
      fs.writeFileSync(path.join(state, "release"), "go\n")
      const refused = await done
      expect(refused.status, refused.stderr).toBe(2)
      expect(refused.stderr).toContain("ledger is missing")
      expect(postsOf(state)).toBe(0)
    } finally {
      stopProcess(child)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("recovers retained evidence after the working copy is lost", () => {
    const { directory, bin, state } = freshReview("review-evidence-recovery-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const working = path.join(directory, "working")
    fs.mkdirSync(working)
    const source = path.join(working, "result.json")
    const payload = path.join(working, "payload.json")
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [] })))
      expect(renderReview(source, payload, env).status).toBe(0)
      expect(run(["stamp", payload], env).status).toBe(0)
      const shown = run(["show", payload], env)
      expect(shown.status, shown.stderr).toBe(0)
      const retained = shown.stderr.match(/REVIEW_RETAINED=(.+)/)![1]!
      const saved = path.join(retained, "payload.json")
      const value = JSON.parse(fs.readFileSync(saved, "utf8"))
      expect(fs.existsSync(path.join(retained, `ledger-${value.evidence.ledgerSha256}.json`))).toBe(true)
      fs.rmSync(working, { recursive: true })
      const recovered = run(["show", saved], env)
      expect(recovered.status, recovered.stderr).toBe(0)
      expect(recovered.stdout).toBe(shown.stdout)
      const approval = path.join(retained, "approval.json")
      expect(run(["approve", saved, approval, previewDigest(shown.stderr)], env).status).toBe(0)
      expect(run(["post", saved, approval], env).status).toBe(0)
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("keeps an existing retained structured preview without command exits byte-identical", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-evidence-legacy-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const source = path.join(directory, "result.json")
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [] })))
      expect(renderReview(source, payload, env).status).toBe(0)
      const old = JSON.parse(fs.readFileSync(payload, "utf8"))
      delete old.evidence
      delete old.result.checks.find((check: { name: string }) => check.name === "isolated-check").exitCode
      old.body = old.body.replace("isolated-check: passed (exit 0).", "isolated-check: passed.")
      writeLegacyPayload(payload, JSON.stringify(old))
      const bytes = fs.readFileSync(payload)
      expect(run(["stamp", payload], env).status).toBe(0)
      const shown = run(["show", payload], env)
      expect(shown.status, shown.stderr).toBe(0)
      expect(Buffer.from(shown.stdout)).toEqual(bytes)
      expect(run(["approve", payload, approval, previewDigest(shown.stderr)], env).status).toBe(0)
      expect(run(["post", payload, approval], env).status).toBe(0)
      expect(fs.readFileSync(payload)).toEqual(bytes)
      expect(postsOf(state)).toBe(1)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("publishes a retained pre-change payload and strips a multiline reply plus the next action", () => {
    const { directory, payload, approval, bin, state } = freshReview("review-legacy-plan-")
    const env = { PATH: `${bin}:${SYSTEM_PATH}`, GH_STATE: state }
    const source = path.join(directory, "result.json")
    const replyThread = "PRRT_kwDOTWqht86reply1"
    const laterThread = "PRRT_kwDOTWqht86later9"
    const replyBody = "First paragraph of the reply.\n\nSecond paragraph of the reply."
    const laterBody = "Follow-up action that must not remain."
    const evidence = "The first evidence line.\n\nThe second evidence line."
    const heading = "GitHub actions after approval (replies remain proposals):"
    const sourceUrl = "https://github.com/oakimov/cursor-opencode-provider/pull/156#discussion_r10"
    try {
      fs.writeFileSync(path.join(state, "threads.json"), JSON.stringify([{
        id: laterThread,
        isResolved: false,
        pullRequest: { number: 156, repository: { nameWithOwner: "oakimov/cursor-opencode-provider" } },
        comments: [{ id: "original", url: sourceUrl, body: "Earlier review finding", updatedAt: "2026-01-01T00:00:00Z" }],
      }]))
      const inventory = run(["threads", "oakimov", "cursor-opencode-provider", "156"], env)
      expect(inventory.status, inventory.stderr).toBe(0)
      const snapshot = (JSON.parse(inventory.stdout) as { threads: Array<{ snapshot: string }> }).threads[0]!.snapshot
      fs.writeFileSync(source, JSON.stringify(structuredResult({
        prior: [{
          id: "old-lock",
          status: "fixed",
          source: sourceUrl,
          note: "The lock is held until the post returns.",
        }],
        mutations: [
          { action: "reply", thread: replyThread, body: replyBody, evidence: "test/review-publish.test.ts" },
          {
            action: "resolve", thread: laterThread, finding: "old-lock", snapshot,
            body: laterBody, evidence,
          },
        ],
      })))
      expect(renderReview(source, payload, env).status).toBe(0)
      const rendered = JSON.parse(fs.readFileSync(payload, "utf8"))
      const plan = [
        heading,
        `- reply ${replyThread}: ${replyBody}`,
        `- resolve ${laterThread}: ${laterBody}`,
        `  Evidence: ${evidence}`,
      ].join("\n")
      const trailerAt = rendered.body.lastIndexOf("\n\nRuntime: ")
      expect(trailerAt).toBeGreaterThan(0)
      rendered.body = `${rendered.body.slice(0, trailerAt)}\n\n${plan}${rendered.body.slice(trailerAt)}`
      fs.writeFileSync(payload, JSON.stringify(rendered, null, 2) + "\n")
      const rejected = run(["show", payload], env)
      expect(rejected.status).toBe(2)
      expect(rejected.stderr).toContain("Payload is incomplete: body")
      writeLegacyPayload(payload, JSON.stringify(rendered))
      const bytes = fs.readFileSync(payload)
      expect(bytes.includes(heading)).toBe(true)
      expect(bytes.includes("Second paragraph of the reply.")).toBe(true)
      expect(bytes.includes(laterThread)).toBe(true)
      expect(run(["stamp", payload], env).status).toBe(0)
      expect(fs.readFileSync(payload)).toEqual(bytes)
      const shown = run(["show", payload], env)
      expect(shown.status, shown.stderr).toBe(0)
      expect(Buffer.from(shown.stdout)).toEqual(bytes)
      expect(shown.stderr).toContain("Local publication plan (not posted):")
      expect(shown.stderr).toContain("Second paragraph of the reply.")
      expect(shown.stderr).toContain(laterThread)
      expect(run(["approve", payload, approval, previewDigest(shown.stderr)], env).status).toBe(0)
      const postedRun = run(["post", payload, approval], env)
      expect(postedRun.status, `${postedRun.stdout}\n${postedRun.stderr}`).toBe(0)
      expect(fs.readFileSync(payload)).toEqual(bytes)
      expect(postsOf(state)).toBe(1)
      const posted = postBodies(state)
      expect(posted).toContain("1 actionable finding.")
      expect(posted).toContain("Earlier findings:")
      expect(posted).toContain("Runtime: linux.")
      expect(posted).toContain("cursor-review:")
      expect(posted).not.toContain(heading)
      expect(posted).not.toContain("Second paragraph of the reply.")
      expect(posted).not.toContain("The second evidence line.")
      expect(posted).not.toContain(replyThread)
      expect(posted).not.toContain(laterThread)
      expect(posted).not.toContain(laterBody)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe.skipIf(posixOnly)("review re-review on a new head", () => {
  const older = "a".repeat(40)
  const original = {
    id: 7, state: "COMMENTED", user: { id: 77, login: "review-publisher[bot]" },
    body: `No actionable findings.\n\n<!-- cursor-review:${"d".repeat(64)} -->\n`,
    html_url: "https://github.com/oakimov/cursor-opencode-provider/pull/156#pullrequestreview-7",
    commit_id: older,
  }
  const reviewsIn = (state: string) => JSON.parse(fs.readFileSync(path.join(state, "reviews.json"), "utf8")) as
    Array<{ review: { id: number; body: string; commit_id: string } }>
  const puts = (state: string) => callsOf(state).filter(line => line.startsWith("PUT ")).length

  function fixture(target: Record<string, unknown> = {}) {
    const f = freshReview("review-new-head-")
    const env = { PATH: `${f.bin}:${SYSTEM_PATH}`, GH_STATE: f.state }
    const earlier = { ...original, ...target }
    fs.writeFileSync(path.join(f.state, "reviews.json"), JSON.stringify([{ request: {}, review: earlier }]))
    const listed = run(["reviews", "oakimov", "cursor-opencode-provider", "156"], env)
    expect(listed.status, listed.stderr).toBe(0)
    const [snapshot] = JSON.parse(listed.stdout)
    const source = path.join(f.directory, "result.json")
    fs.writeFileSync(source, JSON.stringify({
      ...structuredResult({ outcome: "clean", findings: [], diff: [] }),
      update: { review: snapshot.id, author: snapshot.user.id, bodySha256: snapshot.bodySha256 },
    }))
    const rendered = renderReview(source, f.payload, env)
    expect(rendered.status, rendered.stderr).toBe(0)
    expect(run(["stamp", f.payload], env).status).toBe(0)
    expect(approve(f.payload, f.approval, env).status).toBe(0)
    return { ...f, env }
  }

  it("updates a summary of another commit in place", () => {
    const f = fixture()
    try {
      const posted = run(["post", f.payload, f.approval], f.env)
      expect(posted.status, posted.stderr).toBe(0)
      const rows = reviewsIn(f.state)
      expect(rows).toHaveLength(1)
      expect(rows[0]!.review.id).toBe(7)
      expect(rows[0]!.review.commit_id).toBe(older)
      expect(rows[0]!.review.body).toContain(`Reviewed oakimov/cursor-opencode-provider#156 at ${head}.`)
      expect(rows[0]!.review.body).toContain("<!-- cursor-review:")
      expect(rows[0]!.review.body).not.toContain("Superseded by")
      expect(postsOf(f.state)).toBe(0)
      expect(puts(f.state)).toBe(1)
      expect(posted.stdout).toContain("#pullrequestreview-7")
      expect(run(["post", f.payload, f.approval], f.env).status).toBe(0)
      expect(postsOf(f.state)).toBe(0)
      expect(puts(f.state)).toBe(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it.each(["changed", "author"])("refuses an update target that is not the approved earlier summary (%s)", change => {
    const f = fixture()
    try {
      const rows = reviewsIn(f.state)
      if (change === "changed") rows[0]!.review.body += "Concurrent edit"
      if (change === "author") (rows[0]!.review as unknown as { user: { id: number } }).user = { id: 78 }
      fs.writeFileSync(path.join(f.state, "reviews.json"), JSON.stringify(rows))
      expect(run(["post", f.payload, f.approval], f.env).status).not.toBe(0)
      expect(postsOf(f.state)).toBe(0)
      expect(puts(f.state)).toBe(0)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("does not render a result that supersedes the earlier summary", () => {
    const f = freshReview("review-supersede-")
    const env = { PATH: `${f.bin}:${SYSTEM_PATH}`, GH_STATE: f.state }
    try {
      const target = { review: 7, author: 77, bodySha256: "e".repeat(64) }
      const source = path.join(f.directory, "result.json")
      fs.writeFileSync(source, JSON.stringify({
        ...structuredResult({ outcome: "clean", findings: [], diff: [] }), supersede: target,
      }))
      const rendered = renderReview(source, f.payload, env)
      expect(rendered.status).not.toBe(0)
      expect(rendered.stderr).toContain("supersede")
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })
})
