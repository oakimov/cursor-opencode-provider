import { describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { headingSlug, markdownLinks, proseLines } from "./markdown-links.js"

const ROOT = path.resolve(import.meta.dir, "..")

// Generated output, installed packages, private review state and checkout
// copies are not the repository's documentation. Review eval cases are
// partial trees that resolve only once an eval assembles them, and the eval
// baseline copies review guides whose links resolve where an eval mounts them.
const SKIPPED = new Set([
  "node_modules", "dist", "coverage", ".git", "scratch", ".review-artifacts", "eval/review/cases", "eval/review/baseline",
])

describe("documentation links", () => {
  it("builds GitHub's anchors for the headings the guides use", () => {
    expect(headingSlug("OpenCode 2.x model startup")).toBe("opencode-2x-model-startup")
    expect(headingSlug("apply_patch / patch on GPT models")).toBe("apply_patch--patch-on-gpt-models")
    expect(headingSlug("1M / long context and Fast")).toBe("1m--long-context-and-fast")
    expect(headingSlug("Classic OpenCode — approval without `plan_exit`")).toBe("classic-opencode--approval-without-plan_exit")
    expect(headingSlug("See [the guide](docs/README.md) **now**")).toBe("see-the-guide-now")
    expect(headingSlug("Press <kbd>Esc</kbd> to stop")).toBe("press-esc-to-stop")
    expect(headingSlug("Give the reviewer `<dir>/mount`")).toBe("give-the-reviewer-dirmount")
    expect(headingSlug("A <<b>b>split</b> tag")).toBe("a-split-tag")
  })

  it("reads headings and links outside code only", () => {
    const lines = proseLines("# Kept\n```bash\n# not a heading\n[x](gone.md)\n```\n`[y](gone.md)` [z](kept.md)\n").map(line => line.text)
    expect(lines).toEqual(["# Kept", " [z](kept.md)", ""])
  })

  it("reports broken links but reads no installed package or other checkout at any depth", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "doc-links-"))
    try {
      for (const directory of ["guide", "node_modules/a", "local/config/node_modules/b", "local/worktrees/c", "skipped"]) {
        fs.mkdirSync(path.join(root, directory), { recursive: true })
        fs.writeFileSync(path.join(root, directory, "README.md"), "[x](gone.md)\n")
      }
      fs.writeFileSync(path.join(root, ".git"), "gitdir: main\n")
      fs.writeFileSync(path.join(root, "local/worktrees/c/.git"), "gitdir: elsewhere\n")
      const links = markdownLinks(root, new Set(["skipped"]))
      expect(links.files()).toEqual(["guide/README.md"])
      expect(links.broken()).toEqual(["guide/README.md:1 gone.md (missing file)"])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("opens an existing section for every in-repository Markdown link", () => {
    const links = markdownLinks(ROOT, SKIPPED)
    expect(links.files()).toEqual(expect.arrayContaining(["README.md", "docs/opencode-1.md", "docs/opencode-2.md", "docs/host-compat-acceptance.md"]))
    expect(links.broken()).toEqual([])
  })
})
