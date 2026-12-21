import fs from "node:fs"
import path from "node:path"

export type Link = { file: string; line: number; target: string }

// Lines outside fenced code blocks. `text` blanks inline code spans, so a link
// quoted as code is not read as one; `raw` keeps them for heading text.
export function proseLines(text: string): { line: number; raw: string; text: string }[] {
  const lines: { line: number; raw: string; text: string }[] = []
  let fence: string | undefined
  text.split("\n").forEach((line, index) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length))) {
      fence = fence ? undefined : marker
      return
    }
    if (!fence) lines.push({ line: index + 1, raw: line, text: line.replace(/(`+)[^`]*?\1/g, "") })
  })
  return lines
}

// GitHub's heading anchors: the rendered heading text, lowercased, without
// punctuation other than hyphens and underscores, spaces made hyphens, and a
// numeric suffix for a repeated heading.
export function headingSlug(heading: string): string {
  // A code span renders its text as written; elsewhere links render as their
  // text, and inline HTML tags and emphasis markers render as nothing.
  const rendered = heading.split(/(`+)([^`]*?)\1/).map((part, index) => {
    if (index % 3 === 2) return part
    if (index % 3 === 1) return ""
    let text = part.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    for (let previous = ""; previous !== text;) {
      previous = text
      text = text.replace(/<[^<>]*>/g, "")
    }
    return text.replace(/(\*\*|\*)(\S(?:.*?\S)?)\1/g, "$2")
  }).join("")
  return rendered.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-")
}

/** Checks the in-repository Markdown links of one tree. */
export function markdownLinks(root: string, skipped: ReadonlySet<string> = new Set()) {
  const anchorCache = new Map<string, Set<string>>()
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8")

  function files(directory = ""): string[] {
    const found: string[] = []
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = directory ? `${directory}/${entry.name}` : entry.name
      // Installed packages and other checkouts (a worktree's `.git` is a file)
      // can sit at any depth and are not this tree's documentation.
      if (entry.name === "node_modules" || skipped.has(relative)) continue
      if (entry.isDirectory() && fs.existsSync(path.join(root, relative, ".git"))) continue
      if (entry.isDirectory()) found.push(...files(relative))
      else if (entry.isFile() && entry.name.endsWith(".md")) found.push(relative)
    }
    return found
  }

  function anchorsOf(file: string): Set<string> {
    const cached = anchorCache.get(file)
    if (cached) return cached
    const anchors = new Set<string>()
    const counts = new Map<string, number>()
    for (const { raw, text } of proseLines(read(file))) {
      for (const match of text.matchAll(/<a\s[^>]*(?:id|name)="([^"]+)"/g)) anchors.add(match[1]!)
      const heading = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw)?.[1]
      if (heading === undefined) continue
      const slug = headingSlug(heading)
      const seen = counts.get(slug) ?? 0
      counts.set(slug, seen + 1)
      anchors.add(seen ? `${slug}-${seen}` : slug)
    }
    anchorCache.set(file, anchors)
    return anchors
  }

  function linksOf(file: string): Link[] {
    const links: Link[] = []
    for (const { line, text } of proseLines(read(file))) {
      const targets = [
        ...[...text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map(match => match[1]!),
        ...[...text.matchAll(/^ {0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/g)].map(match => match[1]!),
      ]
      for (const target of targets) links.push({ file, line, target })
    }
    return links
  }

  // A link that leaves the tree or names a non-Markdown file is not checked;
  // a Markdown target must exist and, with a fragment, hold that anchor.
  function brokenLink({ file, target }: Link): string | undefined {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) return undefined
    const hash = target.indexOf("#")
    const linked = decodeURIComponent(hash < 0 ? target : target.slice(0, hash))
    const fragment = hash < 0 ? "" : decodeURIComponent(target.slice(hash + 1))
    const resolved = linked
      ? path.posix.normalize(linked.startsWith("/") ? linked.slice(1) : path.posix.join(path.posix.dirname(file), linked))
      : file
    if (!resolved.endsWith(".md")) return undefined
    if (resolved.startsWith("../") || !fs.existsSync(path.join(root, resolved))) return "missing file"
    return !fragment || anchorsOf(resolved).has(fragment) ? undefined : "missing section"
  }

  return {
    files,
    /** `file:line target (reason)` for every link that does not open its section. */
    broken(): string[] {
      return files().flatMap(linksOf).flatMap(link => {
        const reason = brokenLink(link)
        return reason ? [`${link.file}:${link.line} ${link.target} (${reason})`] : []
      })
    },
  }
}
