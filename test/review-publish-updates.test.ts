import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { posixOnly } from "./platform.js"
import {
  approve,
  callsOf,
  freshReview,
  head,
  otherHead,
  postsOf,
  python,
  renderReview,
  resolutionDraft,
  root,
  run,
  runComplete,
  structuredResult,
  SYSTEM_PATH,
  usePublisher,
  writeLegacyPayload,
} from "./review-publish-fixture.js"

usePublisher()

describe.skipIf(posixOnly)("review summary updates", () => {
  function fixture() {
    const f = freshReview("review-update-")
    const env = { PATH: `${f.bin}:${SYSTEM_PATH}`, GH_STATE: f.state }
    const original = {
      id: 7, state: "COMMENTED", user: { id: 77, login: "reviewer[bot]" },
      body: `No actionable findings.\n\n<!-- cursor-review:${"d".repeat(64)} -->\n`,
      html_url: "https://github.com/oakimov/cursor-opencode-provider/pull/156#pullrequestreview-7",
      // An update re-reviews this summary, including when the head later changes.
      commit_id: head,
    }
    fs.writeFileSync(path.join(f.state, "reviews.json"), JSON.stringify([{ request: {}, review: original }]))
    const listed = run(["reviews", "oakimov", "cursor-opencode-provider", "156"], env)
    expect(listed.status, listed.stderr).toBe(0)
    const [snapshot] = JSON.parse(listed.stdout)
    expect(snapshot.bodySha256).toBe(createHash("sha256").update(original.body).digest("hex"))
    const source = path.join(f.directory, "result.json")
    fs.writeFileSync(source, JSON.stringify({
      ...structuredResult(),
      update: { review: snapshot.id, author: snapshot.user.id, bodySha256: snapshot.bodySha256 },
    }))
    expect(renderReview(source, f.payload, env).status).toBe(0)
    expect(run(["stamp", f.payload], env).status).toBe(0)
    expect(approve(f.payload, f.approval, env).status).toBe(0)
    return { ...f, env, source, original }
  }

  const puts = (state: string) => callsOf(state).filter(line => line.startsWith("PUT ")).length
  const inlineWrites = (state: string) => {
    const file = path.join(state, "inline-writes")
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)) : []
  }

  function withExistingInline(f: ReturnType<typeof fixture>, oldHead = head, side = "RIGHT") {
    const comment = { id: 100, user: { id: 77 }, pull_request_review_id: 7,
      html_url: "https://github.com/oakimov/cursor-opencode-provider/pull/156#discussion_r100",
      path: "scripts/review-publish.py", line: 44, side, commit_id: oldHead,
      body: "Earlier finding with its original explanation.",
    }
    fs.writeFileSync(path.join(f.state, "comments.json"), JSON.stringify([comment]))
    fs.writeFileSync(path.join(f.state, "threads.json"), JSON.stringify([{
      id: "PRRT_existing", isResolved: false,
      pullRequest: { number: 156, repository: { nameWithOwner: "oakimov/cursor-opencode-provider" } },
      comments: [{ id: "native-100", url: comment.html_url, body: comment.body, updatedAt: "2026-01-01T00:00:00Z" }],
    }]))
    const inventory = run(["threads", "oakimov", "cursor-opencode-provider", "156"], f.env)
    expect(inventory.status, inventory.stderr).toBe(0)
    const thread = JSON.parse(inventory.stdout).threads[0]
    const result = JSON.parse(fs.readFileSync(f.source, "utf8"))
    result.findings[0].side = side
    result.diff[0].side = side
    result.findings[0].comment = { id: comment.id, author: comment.user.id, thread: thread.id, repliesSha256: thread.repliesSha256,
      bodySha256: createHash("sha256").update(comment.body).digest("hex"),
    }
    result.prior = [{ id: result.findings[0].id, status: "still_present", source: comment.html_url,
      note: "Verified that the existing inline finding remains present on the bound head." }]
    fs.writeFileSync(f.source, JSON.stringify(result))
    expect(renderReview(f.source, f.payload, f.env).status).toBe(0)
    expect(run(["stamp", f.payload], f.env).status).toBe(0)
    expect(approve(f.payload, f.approval, f.env).status).toBe(0)
    return { comment, result }
  }

  it.each(["RIGHT", "LEFT"])("updates an owned inline thread in place on the %s side", side => {
    const f = fixture()
    try {
      withExistingInline(f, head, side)
      const posted = run(["post", f.payload, f.approval], f.env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(posted.stdout).toContain("#discussion_r100")
      expect(inlineWrites(f.state)).toMatchObject([{ method: "PATCH", endpoint: "repos/oakimov/cursor-opencode-provider/pulls/comments/100" }])
      const comments = JSON.parse(fs.readFileSync(path.join(f.state, "comments.json"), "utf8"))
      expect(comments).toHaveLength(1)
      expect(comments[0]).toMatchObject({ id: 100, commit_id: head, line: 44, side })
      expect(comments[0].body).toContain("<!-- cursor-finding:publish-lock -->")
      expect(postsOf(f.state)).toBe(0)
      expect(run(["post", f.payload, f.approval], f.env).status).toBe(0)
      expect(inlineWrites(f.state)).toHaveLength(1)
      expect(puts(f.state)).toBe(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("creates a current-head inline thread when the bound earlier anchor belongs to another commit", () => {
    const f = fixture()
    try {
      const { comment } = withExistingInline(f, otherHead)
      const posted = run(["post", f.payload, f.approval], f.env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(inlineWrites(f.state)).toEqual([expect.objectContaining({
        method: "POST",
        endpoint: "repos/oakimov/cursor-opencode-provider/pulls/156/reviews",
        request: expect.objectContaining({
          body: "",
          commit_id: head,
          event: "COMMENT",
          comments: [expect.objectContaining({ path: comment.path, line: 44, side: "RIGHT" })],
        }),
      })])
      const comments = JSON.parse(fs.readFileSync(path.join(f.state, "comments.json"), "utf8"))
      expect(comments).toHaveLength(2)
      expect(comments[0]).toEqual(comment)
      expect(comments[1].commit_id).toBe(head)
      const rows = JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))
      expect(rows.filter((row: { review: { body: string } }) => row.review.body === "")).toHaveLength(1)
      expect(rows.filter((row: { review: { body: string } }) => row.review.body.includes("<!-- cursor-review:"))).toHaveLength(1)
      expect(postsOf(f.state)).toBe(1)
      expect(run(["post", f.payload, f.approval], f.env).status).toBe(0)
      expect(inlineWrites(f.state)).toHaveLength(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it.each(["body", "author", "anchor", "url", "reply", "discussion"])("refuses a changed inline %s before updating the summary", change => {
    const f = fixture()
    try {
      const { comment } = withExistingInline(f)
      const changed = { ...comment, ...(change === "body" ? { body: "Concurrent edit" }
        : change === "author" ? { user: { id: 78 } }
        : change === "anchor" ? { line: 99 }
        : change === "url" ? { html_url: comment.html_url.replace("/156#", "/157#") }
        : change === "reply" ? { in_reply_to_id: 50 } : {}) }
      fs.writeFileSync(path.join(f.state, "comments.json"), JSON.stringify([changed]))
      if (change === "discussion") {
        const threads = JSON.parse(fs.readFileSync(path.join(f.state, "threads.json"), "utf8"))
        threads[0].comments.push({ id: "reply-101", url: comment.html_url.replace("100", "101"), body: "New evidence after preview", updatedAt: "2026-01-02T00:00:00Z" })
        fs.writeFileSync(path.join(f.state, "threads.json"), JSON.stringify(threads))
      }
      expect(run(["post", f.payload, f.approval], f.env).status).not.toBe(0)
      expect(puts(f.state)).toBe(0)
      expect(inlineWrites(f.state)).toEqual([])
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it.each([false, true])("recovers a lost inline response only when the approved comment is visible (delivered=%s)", delivered => {
    const f = fixture()
    try {
      const first = run(["post", f.payload, f.approval], { ...f.env, GH_INLINE_FAIL: "1", GH_INLINE_COMMIT: delivered ? "1" : "0" })
      expect(first.status, first.stderr).toBe(delivered ? 0 : 1)
      const second = run(["post", f.payload, f.approval], f.env)
      expect(second.status, second.stderr).toBe(delivered ? 0 : 1)
      expect(inlineWrites(f.state)).toHaveLength(1)
      expect(puts(f.state)).toBe(1)
      if (!delivered) {
        expect(second.stderr).toContain("No automatic resend")
        expect(runComplete(f.env, f.payload, f.approval).stderr).toContain("Inline publication is incomplete")
      }
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("keeps a rejected inline action retryable without resending the summary", () => {
    const f = fixture()
    try {
      const first = run(["post", f.payload, f.approval], { ...f.env, GH_INLINE_REJECT: "1" })
      expect(first.status).toBe(1)
      expect(first.stdout).toContain(f.original.html_url)
      expect(first.stderr).toContain("inline publication remains pending")
      expect(run(["post", f.payload, f.approval], f.env).status).toBe(0)
      expect(inlineWrites(f.state)).toHaveLength(2)
      expect(puts(f.state)).toBe(1)
      expect(JSON.parse(fs.readFileSync(path.join(f.state, "comments.json"), "utf8"))).toHaveLength(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it.each(["GH_INLINE_NO_APPLY", "GH_INLINE_WRONG_TARGET"])("requires actual inline target readback after %s", fault => {
    const f = fixture()
    try {
      const first = run(["post", f.payload, f.approval], { ...f.env, [fault]: "1" })
      expect(first.status).toBe(1)
      const second = run(["post", f.payload, f.approval], f.env)
      expect(second.status).toBe(fault === "GH_INLINE_WRONG_TARGET" ? 0 : 1)
      expect(inlineWrites(f.state)).toHaveLength(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it.each(["head", "deny"])("stops new inline publication after a summary-side %s change", change => {
    const f = fixture()
    try {
      const result = run(["post", f.payload, f.approval], { ...f.env, GH_AFTER_UPDATE: change, GH_APPROVAL_PATH: f.approval })
      expect(result.status).not.toBe(0)
      expect(puts(f.state)).toBe(1)
      expect(inlineWrites(f.state)).toEqual([])
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it.each(["head", "deny"])("stops further inline writes after the first comment and a %s change", change => {
    const f = fixture()
    try {
      const result = JSON.parse(fs.readFileSync(f.source, "utf8"))
      result.findings.push({ ...result.findings[0], id: "second-lock", title: "Second publication defect", line: 45 })
      result.diff.push({ ...result.diff[0], line: 45 })
      fs.writeFileSync(f.source, JSON.stringify(result))
      expect(renderReview(f.source, f.payload, f.env).status).toBe(0)
      expect(run(["stamp", f.payload], f.env).status).toBe(0)
      expect(approve(f.payload, f.approval, f.env).status).toBe(0)
      const posted = run(["post", f.payload, f.approval], { ...f.env, GH_AFTER_INLINE: change, GH_APPROVAL_PATH: f.approval })
      expect(posted.status).not.toBe(0)
      expect(inlineWrites(f.state)).toHaveLength(1)
      expect(inlineWrites(f.state)[0].request.comments).toHaveLength(2)
      expect(puts(f.state)).toBe(1)
      expect(postsOf(f.state)).toBe(1)
      if (change === "head") fs.writeFileSync(path.join(f.state, "head"), head)
      else expect(approve(f.payload, f.approval, f.env).status).toBe(0)
      const resumed = run(["post", f.payload, f.approval], f.env)
      expect(resumed.status, resumed.stderr).toBe(0)
      expect(inlineWrites(f.state)).toHaveLength(1)
      expect(puts(f.state)).toBe(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("refuses malformed or missing snapshots instead of duplicating an existing finding", () => {
    const f = fixture()
    try {
      const { result } = withExistingInline(f)
      for (const binding of [undefined, { ...result.findings[0].comment, id: true },
        { ...result.findings[0].comment, author: 78 }, { ...result.findings[0].comment, bodySha256: "not-a-digest" }]) {
        const changed = structuredClone(result)
        changed.findings[0].comment = binding
        fs.writeFileSync(f.source, JSON.stringify(changed))
        const rendered = renderReview(f.source, f.payload, f.env)
        expect(rendered.status, rendered.stderr).toBe(2)
        expect(rendered.stderr).toContain(".comment")
      }
      expect(inlineWrites(f.state)).toEqual([])
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("uses the chosen personal access token for every inline-publication call", () => {
    const f = fixture()
    const token = "ghp_" + "syntheticinlinefixturetoken"
    try {
      const before = fs.readFileSync(path.join(f.state, "call-auth"), "utf8").trim().split("\n").length
      const posted = run(["post", f.payload, f.approval, "--token-env", "REVIEW_TEST_PAT"], { ...f.env, REVIEW_TEST_PAT: token })
      expect(posted.status, posted.stderr).toBe(0)
      expect(inlineWrites(f.state)).toHaveLength(1)
      const digests = fs.readFileSync(path.join(f.state, "call-auth"), "utf8").trim().split("\n").slice(before)
      expect(digests.length).toBeGreaterThan(0)
      expect([...new Set(digests)]).toEqual([createHash("sha256").update(token).digest("hex")])
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("keeps a retained version-three summary-only update byte-identical without adding inline writes", () => {
    const f = fixture()
    try {
      const legacy = spawnSync(python, ["-B", "-W", "error", "-c", `
import importlib.util,json,sys
spec=importlib.util.spec_from_file_location("publisher","scripts/review-publish.py")
publisher=importlib.util.module_from_spec(spec);spec.loader.exec_module(publisher)
with open(sys.argv[1]) as source: result=json.load(source)
body,comments=publisher.public_review(result)
print(json.dumps({"body":body,"comments":comments}))
`, f.source], { cwd: root, encoding: "utf8" })
      expect(legacy.status, legacy.stderr).toBe(0)
      const value = JSON.parse(fs.readFileSync(f.payload, "utf8"))
      Object.assign(value, JSON.parse(legacy.stdout))
      value.evidence.version = 3
      writeLegacyPayload(f.payload, JSON.stringify(value))
      const original = fs.readFileSync(f.payload)
      expect(run(["show", f.payload], f.env).status).toBe(0)
      expect(fs.readFileSync(f.payload)).toEqual(original)
      expect(run(["stamp", f.payload], f.env).status).toBe(0)
      expect(approve(f.payload, f.approval, f.env).status).toBe(0)
      expect(run(["post", f.payload, f.approval], f.env).status).toBe(0)
      expect(inlineWrites(f.state)).toEqual([])
      expect(puts(f.state)).toBe(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it.each(["missing", "anchor"])("requires proper initial review anchors after a %s readback fault", fault => {
    const f = freshReview("review-initial-inline-")
    const env = { PATH: `${f.bin}:${SYSTEM_PATH}`, GH_STATE: f.state }
    const source = path.join(f.directory, "result.json")
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult()))
      expect(renderReview(source, f.payload, env).status).toBe(0)
      expect(run(["stamp", f.payload], env).status).toBe(0)
      expect(approve(f.payload, f.approval, env).status).toBe(0)
      const first = run(["post", f.payload, f.approval], { ...env, GH_INITIAL_INLINE_FAULT: fault })
      expect(first.status).toBe(1)
      expect(first.stderr).toContain("inline anchors are unconfirmed")
      expect(run(["post", f.payload, f.approval], env).status).toBe(1)
      expect(runComplete(env, f.payload, f.approval).stderr).toContain("Inline publication is incomplete")
      expect(postsOf(f.state)).toBe(1)
      expect(inlineWrites(f.state)).toEqual([])
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  const line44Patch = [
    "@@ -40,7 +40,7 @@",
    " context",
    " context",
    " context",
    " context",
    "-old",
    "+new",
    " context",
    " context",
  ].join("\n")

  function writePullFiles(state: string, files: Array<Record<string, unknown>>) {
    fs.writeFileSync(path.join(state, "files.json"), JSON.stringify(files))
  }

  it("refuses a summary-only update when a located finding is in the pull diff", () => {
    const f = fixture()
    try {
      const result = JSON.parse(fs.readFileSync(f.source, "utf8"))
      result.diff = [{ path: "src/shared.ts", line: 53, side: "RIGHT" }]
      fs.writeFileSync(f.source, JSON.stringify(result))
      expect(renderReview(f.source, f.payload, f.env).status).toBe(0)
      const rendered = JSON.parse(fs.readFileSync(f.payload, "utf8"))
      expect(rendered.comments).toEqual([])
      expect(rendered.body).toContain("Location: scripts/review-publish.py:44 RIGHT")
      expect(run(["stamp", f.payload], f.env).status).toBe(0)
      expect(approve(f.payload, f.approval, f.env).status).toBe(0)
      writePullFiles(f.state, [{ filename: "scripts/review-publish.py", patch: line44Patch }])
      const refused = run(["post", f.payload, f.approval], f.env)
      expect(refused.status, refused.stderr).not.toBe(0)
      expect(refused.stderr).toContain("scripts/review-publish.py:44 RIGHT")
      expect(refused.stderr).toContain("No review was updated.")
      expect(puts(f.state)).toBe(0)
      expect(inlineWrites(f.state)).toEqual([])
      expect(postsOf(f.state)).toBe(0)
      const journalDir = path.join(f.directory, ".review-publish")
      const journals = fs.existsSync(journalDir) ? fs.readdirSync(journalDir).filter(name => name.endsWith(".json")) : []
      expect(journals).toEqual([])

      result.diff = [{ path: "scripts/review-publish.py", line: 44, side: "RIGHT" }]
      fs.writeFileSync(f.source, JSON.stringify(result))
      expect(renderReview(f.source, f.payload, f.env).status).toBe(0)
      expect(JSON.parse(fs.readFileSync(f.payload, "utf8")).comments).toHaveLength(1)
      expect(run(["stamp", f.payload], f.env).status).toBe(0)
      expect(approve(f.payload, f.approval, f.env).status).toBe(0)
      const posted = run(["post", f.payload, f.approval], f.env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(puts(f.state)).toBe(1)
      expect(inlineWrites(f.state)).toEqual([expect.objectContaining({
        method: "POST",
        request: expect.objectContaining({
          body: "",
          comments: [expect.objectContaining({ path: "scripts/review-publish.py", line: 44, side: "RIGHT" })],
        }),
      })])
      const rows = JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))
      expect(rows.filter((row: { review: { body: string } }) => row.review.body.includes("<!-- cursor-review:"))).toHaveLength(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("keeps a located finding in the summary when its line is outside the pull diff", () => {
    const f = fixture()
    try {
      const result = JSON.parse(fs.readFileSync(f.source, "utf8"))
      result.diff = []
      result.findings[0].path = "scripts/isolated-check.sh"
      result.findings[0].line = 4
      fs.writeFileSync(f.source, JSON.stringify(result))
      expect(renderReview(f.source, f.payload, f.env).status).toBe(0)
      const rendered = JSON.parse(fs.readFileSync(f.payload, "utf8"))
      expect(rendered.comments).toEqual([])
      expect(rendered.body).toContain("Location: scripts/isolated-check.sh:4 RIGHT")
      expect(run(["stamp", f.payload], f.env).status).toBe(0)
      expect(approve(f.payload, f.approval, f.env).status).toBe(0)
      writePullFiles(f.state, [
        { filename: "scripts/review-publish.py", patch: line44Patch },
        { filename: "src/generated.bin" },
      ])
      const posted = run(["post", f.payload, f.approval], f.env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(puts(f.state)).toBe(1)
      expect(inlineWrites(f.state)).toEqual([])
      expect(postsOf(f.state)).toBe(0)
      expect(JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))).toHaveLength(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("refuses a summary-only update when the pull diff cannot be read", () => {
    const f = fixture()
    try {
      const result = JSON.parse(fs.readFileSync(f.source, "utf8"))
      result.diff = [{ path: "src/shared.ts", line: 53, side: "RIGHT" }]
      fs.writeFileSync(f.source, JSON.stringify(result))
      expect(renderReview(f.source, f.payload, f.env).status).toBe(0)
      expect(run(["stamp", f.payload], f.env).status).toBe(0)
      expect(approve(f.payload, f.approval, f.env).status).toBe(0)
      const refused = run(["post", f.payload, f.approval], { ...f.env, GH_FILES_FAIL: "1" })
      expect(refused.status, refused.stderr).not.toBe(0)
      expect(refused.stderr).toContain("The pull request diff could not be read. No review was updated.")
      expect(puts(f.state)).toBe(0)
      expect(inlineWrites(f.state)).toEqual([])
      expect(postsOf(f.state)).toBe(0)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("refuses a left-side finding on a renamed file when it was left in the summary", () => {
    const f = fixture()
    try {
      const result = JSON.parse(fs.readFileSync(f.source, "utf8"))
      result.diff = []
      result.findings[0].path = "scripts/review-publish.py"
      result.findings[0].line = 12
      result.findings[0].side = "LEFT"
      fs.writeFileSync(f.source, JSON.stringify(result))
      expect(renderReview(f.source, f.payload, f.env).status).toBe(0)
      expect(JSON.parse(fs.readFileSync(f.payload, "utf8")).comments).toEqual([])
      expect(run(["stamp", f.payload], f.env).status).toBe(0)
      expect(approve(f.payload, f.approval, f.env).status).toBe(0)
      writePullFiles(f.state, [{
        filename: "scripts/publisher.py",
        previous_filename: "scripts/review-publish.py",
        patch: "@@ -12,1 +12,1 @@\n-old\n+new\n",
      }])
      const refused = run(["post", f.payload, f.approval], f.env)
      expect(refused.status, refused.stderr).not.toBe(0)
      expect(refused.stderr).toContain("scripts/review-publish.py:12 LEFT")
      expect(puts(f.state)).toBe(0)
      expect(inlineWrites(f.state)).toEqual([])
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("updates the original post with the current verdict and head, preserving its URL and old inline anchors", () => {
    const f = fixture()
    try {
      const payload = JSON.parse(fs.readFileSync(f.payload, "utf8"))
      expect(payload.comments).toHaveLength(1)
      expect(payload.comments[0]).toMatchObject({ path: "scripts/review-publish.py", line: 44, side: "RIGHT", finding: "publish-lock" })
      expect(payload.comments[0].body).toContain("<!-- cursor-finding:publish-lock -->")
      expect(payload.body).toContain("1 actionable finding.")
      expect(payload.body).not.toContain("Replacement approval is sent to the locked pull request")
      expect(payload.body).toContain(`at ${head}`)
      const posted = run(["post", f.payload, f.approval], f.env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(posted.stdout).toContain(f.original.html_url)
      expect(posted.stdout).toContain("#discussion_r20")
      const rows = JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))
      expect(rows.filter((row: { review: { body: string } }) => row.review.body.includes("<!-- cursor-review:"))).toHaveLength(1)
      expect(rows.filter((row: { review: { body: string } }) => row.review.body === "")).toHaveLength(1)
      expect(rows[0].review).toEqual({ ...f.original, body: payload.body })
      expect(postsOf(f.state)).toBe(1)
      expect(puts(f.state)).toBe(1)
      expect(fs.readFileSync(path.join(f.state, "inline-writes"), "utf8").trim().split("\n")).toHaveLength(1)
      expect(run(["post", f.payload, f.approval], f.env).status).toBe(0)
      expect(puts(f.state)).toBe(1)
      expect(postsOf(f.state)).toBe(1)
      expect(fs.readFileSync(path.join(f.state, "inline-writes"), "utf8").trim().split("\n")).toHaveLength(1)
      const later = `A later verdict.\n<!-- cursor-review:${"e".repeat(64)} -->\n`
      rows[0].review.body = later
      fs.writeFileSync(path.join(f.state, "reviews.json"), JSON.stringify(rows))
      expect(run(["post", f.payload, f.approval], f.env).status).toBe(0)
      expect(JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))[0].review.body).toBe(later)
      expect(puts(f.state)).toBe(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it.each(["body", "author", "missing", "state", "unstamped"])(
    "refuses an invalid update target (%s) without creating another post",
    (change) => {
      const f = fixture()
      try {
        const review = { ...f.original }
        if (change === "body") review.body += "Concurrent edit"
        if (change === "author") review.user = { id: 78, login: "other-reviewer[bot]" }
        if (change === "state") review.state = "APPROVED"
        if (change === "unstamped") review.body = "Unrelated review"
        fs.writeFileSync(path.join(f.state, "reviews.json"), JSON.stringify(change === "missing" ? [] : [{ request: {}, review }]))
        expect(run(["post", f.payload, f.approval], f.env).status).not.toBe(0)
        expect(postsOf(f.state)).toBe(0)
        expect(puts(f.state)).toBe(0)
      } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
    },
  )

  it.each(["target", "head", "denial", "concurrent"])(
    "pins the approved update target and refuses changes before sending (%s)",
    (mode) => {
      const f = fixture()
      try {
        if (mode === "target") {
          const payload = JSON.parse(fs.readFileSync(f.payload, "utf8"))
          payload.update.review = 8
          payload.result.update.review = 8
          fs.writeFileSync(f.payload, JSON.stringify(payload))
        }
        if (mode === "head") fs.writeFileSync(path.join(f.state, "head"), otherHead)
        if (mode === "denial") expect(run(["deny", f.approval], f.env).status).toBe(0)
        const result = run(["post", f.payload, f.approval], { ...f.env, ...(mode === "concurrent" ? { GH_UPDATE_CHANGED: "1" } : {}) })
        expect(result.status).not.toBe(0)
        expect(postsOf(f.state)).toBe(0)
        expect(puts(f.state)).toBe(0)
      } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
    },
  )

  it("recovers a delivered update whose response was lost without sending it again", () => {
    const f = fixture()
    try {
      const lost = run(["post", f.payload, f.approval], { ...f.env, GH_UPDATE_FAIL: "1", GH_UPDATE_COMMIT: "1" })
      expect(lost.status, lost.stderr).toBe(0)
      expect(run(["post", f.payload, f.approval], f.env).status).toBe(0)
      expect(puts(f.state)).toBe(1)
      expect(postsOf(f.state)).toBe(1)
      const rows = JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))
      expect(rows.filter((row: { review: { body: string } }) => row.review.body.includes("<!-- cursor-review:"))).toHaveLength(1)
      expect(rows.filter((row: { review: { body: string } }) => row.review.body === "")).toHaveLength(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("keeps an ambiguous update unsettled and retries only a proven rejection", () => {
    for (const reject of [false, true]) {
      const f = fixture()
      try {
        const failed = run(["post", f.payload, f.approval], {
          ...f.env, ...(reject ? { GH_UPDATE_REJECT: "1" } : { GH_UPDATE_FAIL: "1" }),
        })
        expect(failed.status).not.toBe(0)
        expect(JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))[0].review.body).toBe(f.original.body)
        const retried = run(["post", f.payload, f.approval], f.env)
        expect(retried.status).toBe(reject ? 0 : 1)
        expect(puts(f.state)).toBe(reject ? 2 : 1)
        expect(postsOf(f.state)).toBe(reject ? 1 : 0)
        if (reject) {
          const rows = JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))
          expect(rows.filter((row: { review: { body: string } }) => row.review.body.includes("<!-- cursor-review:"))).toHaveLength(1)
          expect(rows.filter((row: { review: { body: string } }) => row.review.body === "")).toHaveLength(1)
        }
      } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
    }
  })

  it("requires the correct receipt and actual body readback before confirming an update", () => {
    for (const fault of ["GH_UPDATE_WRONG_ID", "GH_UPDATE_NO_APPLY"]) {
      const f = fixture()
      try {
        expect(run(["post", f.payload, f.approval], { ...f.env, [fault]: "1" }).status).not.toBe(0)
        expect(postsOf(f.state)).toBe(0)
        expect(puts(f.state)).toBe(1)
      } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
    }
  })

  it("rejects malformed update targets before rendering a publishable preview", () => {
    const f = fixture()
    try {
      const result = JSON.parse(fs.readFileSync(f.source, "utf8"))
      for (const update of [{ ...result.update, review: true }, { ...result.update, author: 0 }, { ...result.update, bodySha256: "bad" }]) {
        fs.writeFileSync(f.source, JSON.stringify({ ...result, update }))
        expect(renderReview(f.source, f.payload, f.env).status).toBe(2)
      }
      expect(puts(f.state)).toBe(0)
      expect(postsOf(f.state)).toBe(0)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("resolves approved earlier threads only after updating the same summary and preserves completion recovery", () => {
    const f = fixture()
    try {
      const target = JSON.parse(fs.readFileSync(f.payload, "utf8")).update
      const d = resolutionDraft(f)
      fs.writeFileSync(d.source, JSON.stringify({ ...d.result, update: target }))
      expect(renderReview(d.source, f.payload, d.env).status).toBe(0)
      expect(run(["stamp", f.payload], d.env).status).toBe(0)
      expect(approve(f.payload, f.approval, d.env).status).toBe(0)
      const posted = run(["post", f.payload, f.approval], d.env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(posted.stdout).toContain("THREAD_RESOLVED=PRRT_fixture0")
      expect(puts(f.state)).toBe(1)
      expect(postsOf(f.state)).toBe(0)
      expect(JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))).toHaveLength(1)
      const finished = runComplete(d.env, f.payload, f.approval)
      expect(finished.status, finished.stderr).toBe(0)
      expect(puts(f.state)).toBe(1)
      expect(fs.readFileSync(path.join(f.state, "resolves"), "utf8").trim().split("\n")).toEqual(["PRRT_fixture0"])
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("leaves an unchanged current-head finding in place", () => {
    const f = fixture()
    try {
      withExistingInline(f)
      const rendered = JSON.parse(fs.readFileSync(f.payload, "utf8"))
      const body = rendered.comments[0].body as string
      const comments = JSON.parse(fs.readFileSync(path.join(f.state, "comments.json"), "utf8"))
      comments[0].body = body
      fs.writeFileSync(path.join(f.state, "comments.json"), JSON.stringify(comments))
      const result = JSON.parse(fs.readFileSync(f.source, "utf8"))
      result.findings[0].comment.bodySha256 = createHash("sha256").update(body).digest("hex")
      fs.writeFileSync(f.source, JSON.stringify(result))
      expect(renderReview(f.source, f.payload, f.env).status).toBe(0)
      expect(run(["stamp", f.payload], f.env).status).toBe(0)
      expect(approve(f.payload, f.approval, f.env).status).toBe(0)
      const posted = run(["post", f.payload, f.approval], f.env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(inlineWrites(f.state)).toEqual([])
      expect(postsOf(f.state)).toBe(0)
      expect(puts(f.state)).toBe(1)
      expect(JSON.parse(fs.readFileSync(path.join(f.state, "comments.json"), "utf8"))).toHaveLength(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("resolves a fixed inline finding and keeps its comment without a new review", () => {
    const f = fixture()
    try {
      const { comment } = withExistingInline(f)
      const inventory = run(["threads", "oakimov", "cursor-opencode-provider", "156"], f.env)
      expect(inventory.status, inventory.stderr).toBe(0)
      const thread = JSON.parse(inventory.stdout).threads[0]
      const result = JSON.parse(fs.readFileSync(f.source, "utf8"))
      result.outcome = "clean"
      result.findings = []
      result.diff = []
      result.prior = [{
        id: "publish-lock",
        status: "fixed",
        source: comment.html_url,
        note: "The locked lookup now rejects a replaced approval.",
      }]
      result.mutations = [{
        action: "resolve",
        thread: thread.id,
        finding: "publish-lock",
        snapshot: thread.snapshot,
        body: "Resolved because the current head rejects the replacement.",
        evidence: "test/review-publish.test.ts",
      }]
      fs.writeFileSync(f.source, JSON.stringify(result))
      expect(renderReview(f.source, f.payload, f.env).status).toBe(0)
      const rendered = JSON.parse(fs.readFileSync(f.payload, "utf8"))
      expect(rendered.comments).toEqual([])
      expect(rendered.body).not.toContain("Replacement approval is sent to the locked pull request")
      expect(run(["stamp", f.payload], f.env).status).toBe(0)
      expect(approve(f.payload, f.approval, f.env).status).toBe(0)
      const posted = run(["post", f.payload, f.approval], f.env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(posted.stdout).toContain(`THREAD_RESOLVED=${thread.id}`)
      expect(puts(f.state)).toBe(1)
      expect(postsOf(f.state)).toBe(0)
      expect(inlineWrites(f.state)).toEqual([])
      const comments = JSON.parse(fs.readFileSync(path.join(f.state, "comments.json"), "utf8"))
      expect(comments).toEqual([comment])
      expect(JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))).toHaveLength(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("refuses a second review whose body carries summary text", () => {
    const f = freshReview("review-one-summary-")
    const env = { PATH: `${f.bin}:${SYSTEM_PATH}`, GH_STATE: f.state }
    const source = path.join(f.directory, "result.json")
    const secondPayload = path.join(f.directory, "second.json")
    const secondApproval = path.join(f.directory, "second-approval.json")
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [], diff: [] })))
      expect(renderReview(source, f.payload, env).status).toBe(0)
      expect(run(["stamp", f.payload], env).status).toBe(0)
      expect(approve(f.payload, f.approval, env).status).toBe(0)
      expect(run(["post", f.payload, f.approval], env).status).toBe(0)
      expect(postsOf(f.state)).toBe(1)
      const changed = structuredResult({ outcome: "clean", findings: [], diff: [] })
      changed.checks[0]!.detail = "Read the changed files again."
      fs.writeFileSync(source, JSON.stringify(changed))
      expect(renderReview(source, secondPayload, env).status).toBe(0)
      expect(run(["stamp", secondPayload], env).status).toBe(0)
      expect(approve(secondPayload, secondApproval, env).status).toBe(0)
      const refused = run(["post", secondPayload, secondApproval], env)
      expect(refused.status, refused.stderr).not.toBe(0)
      expect(refused.stderr).toContain("Refusing to create another review with summary text")
      expect(postsOf(f.state)).toBe(1)
      expect(JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))).toHaveLength(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("publishes beside another reviewer's summary as the App even though GET /user is forbidden", () => {
    const f = freshReview("review-other-author-")
    const env = { PATH: `${f.bin}:${SYSTEM_PATH}`, GH_STATE: f.state }
    const source = path.join(f.directory, "result.json")
    const other = {
      id: 4, state: "COMMENTED", user: { id: 78, login: "other-reviewer" },
      body: `Other reviewer.\n<!-- cursor-review:${"a".repeat(64)} -->\n`,
      html_url: "https://github.com/oakimov/cursor-opencode-provider/pull/156#pullrequestreview-4",
    }
    fs.writeFileSync(path.join(f.state, "reviews.json"), JSON.stringify([{ request: {}, review: other }]))
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [], diff: [] })))
      expect(renderReview(source, f.payload, env).status).toBe(0)
      expect(run(["stamp", f.payload], env).status).toBe(0)
      expect(approve(f.payload, f.approval, env).status).toBe(0)
      const unread = run(["post", f.payload, f.approval], { ...env, GH_APP_FAIL: "1" })
      expect(unread.status, unread.stderr).not.toBe(0)
      expect(unread.stderr).toContain("The publishing identity could not be read")
      expect(postsOf(f.state)).toBe(0)
      fs.writeFileSync(path.join(f.state, "reviews.json"), JSON.stringify([{ request: {}, review: { ...other, user: { id: 78 } } }]))
      const hidden = run(["post", f.payload, f.approval], env)
      expect(hidden.status, hidden.stderr).not.toBe(0)
      expect(hidden.stderr).toContain("Refusing to create another review with summary text")
      expect(postsOf(f.state)).toBe(0)
      expect(callsOf(f.state)).toContain("GET app")
      expect(callsOf(f.state)).not.toContain("GET user")
      fs.writeFileSync(path.join(f.state, "reviews.json"), JSON.stringify([{ request: {}, review: other }]))
      const posted = run(["post", f.payload, f.approval], env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(callsOf(f.state)).toContain("GET app")
      expect(callsOf(f.state)).not.toContain("GET user")
      expect(postsOf(f.state)).toBe(1)
      const rows = JSON.parse(fs.readFileSync(path.join(f.state, "reviews.json"), "utf8"))
      expect(rows.map((row: { review: { user: { login: string } } }) => row.review.user.login).sort()).toEqual(["other-reviewer", "review-publisher[bot]"])
      const secondPayload = path.join(f.directory, "second.json")
      const secondApproval = path.join(f.directory, "second-approval.json")
      const changed = structuredResult({ outcome: "clean", findings: [], diff: [] })
      changed.checks[0]!.detail = "Read the changed files again."
      fs.writeFileSync(source, JSON.stringify(changed))
      expect(renderReview(source, secondPayload, env).status).toBe(0)
      expect(run(["stamp", secondPayload], env).status).toBe(0)
      expect(approve(secondPayload, secondApproval, env).status).toBe(0)
      const refused = run(["post", secondPayload, secondApproval], env)
      expect(refused.status, refused.stderr).not.toBe(0)
      expect(refused.stderr).toContain("Refusing to create another review with summary text")
      expect(postsOf(f.state)).toBe(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })

  it("reads a personal access token's user and still refuses that user's second summary", () => {
    const f = freshReview("review-pat-author-")
    const env = { PATH: `${f.bin}:${SYSTEM_PATH}`, GH_STATE: f.state, REVIEW_APP_UNCONFIGURED: "1", REVIEW_PUBLISH_TOKEN: "ghp_authorpatvalue1234567890" }
    const source = path.join(f.directory, "result.json")
    const other = {
      id: 4, state: "COMMENTED", user: { id: 78, login: "other-reviewer" },
      body: `Other reviewer.\n<!-- cursor-review:${"a".repeat(64)} -->\n`,
      html_url: "https://github.com/oakimov/cursor-opencode-provider/pull/156#pullrequestreview-4",
    }
    fs.writeFileSync(path.join(f.state, "reviews.json"), JSON.stringify([{ request: {}, review: other }]))
    try {
      fs.writeFileSync(source, JSON.stringify(structuredResult({ outcome: "clean", findings: [], diff: [] })))
      expect(renderReview(source, f.payload, env).status).toBe(0)
      expect(run(["stamp", f.payload], env).status).toBe(0)
      expect(approve(f.payload, f.approval, env).status).toBe(0)
      const args = ["post", f.payload, f.approval, "--token-env", "REVIEW_PUBLISH_TOKEN"]
      const unread = run(args, { ...env, GH_USER_FAIL: "1" })
      expect(unread.status, unread.stderr).not.toBe(0)
      expect(unread.stderr).toContain("The publishing identity could not be read")
      expect(postsOf(f.state)).toBe(0)
      const posted = run(args, env)
      expect(posted.status, posted.stderr).toBe(0)
      expect(callsOf(f.state)).toContain("GET user")
      expect(callsOf(f.state)).not.toContain("GET app")
      expect(postsOf(f.state)).toBe(1)
      const secondPayload = path.join(f.directory, "second.json")
      const secondApproval = path.join(f.directory, "second-approval.json")
      const changed = structuredResult({ outcome: "clean", findings: [], diff: [] })
      changed.checks[0]!.detail = "Read the changed files again."
      fs.writeFileSync(source, JSON.stringify(changed))
      expect(renderReview(source, secondPayload, env).status).toBe(0)
      expect(run(["stamp", secondPayload], env).status).toBe(0)
      expect(approve(secondPayload, secondApproval, env).status).toBe(0)
      const refused = run(["post", secondPayload, secondApproval, "--token-env", "REVIEW_PUBLISH_TOKEN"], env)
      expect(refused.status, refused.stderr).not.toBe(0)
      expect(refused.stderr).toContain("Refusing to create another review with summary text")
      expect(postsOf(f.state)).toBe(1)
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }) }
  })
})
