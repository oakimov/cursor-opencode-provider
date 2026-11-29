---
name: release
description: Release cursor-opencode-provider from main (version bump, changelog finalize, tag, npm publish verification). Use whenever the user asks to release, ship, publish, bump the version, cut a v* tag, or push a release of this package — even if they only say "release" or "publish to npm". Work on main only; never open a PR.
---

# Release cursor-opencode-provider

Release from `main` only. Never open a PR. Never print secrets. Never edit policy docs (`AGENTS.md`, `CONTRIBUTING.md`, `docs/review-rules.md`, `.greptile/`).

On any failed gate, stop and report; do not fix product code in this skill. Pricing/image mapping updates required by the publish gate are the exception (step 2).

## 1. Preconditions

1. Check out the latest `origin/main` (fetch, fast-forward or reset only if the working tree is clean and the user is already on main).
2. Stop and report if the latest CI run on that commit is not green.
3. Stop and report if `CHANGELOG.md` `[Unreleased]` is empty (no user-facing entries to ship).

## 2. Gated checks

Run all of these. Stop and report on any failure; do not fix code.

```bash
bun install --frozen-lockfile
bun run generate:pricing && bun run check:pricing
bun run generate:images:check
bun run typecheck
bun test
bun run test:node-http2
bun run build
bash scripts/live-test.sh --live
```

Pricing: map any new Cursor display names, update the coverage fixture, and commit those files **before** the version bump (`publish.yml` requires this).

Live test: run against the built plugin with the latest OpenCode. Require `PLUGIN_INIT_COUNT=1`, a passing `LIVE_TEST`, and per-call token stats by category plus a total.

## 3. Decide the bump

From commits and `[Unreleased]` entries since the last `v*` tag:

| Kind | When |
|------|------|
| **minor** | Any new user-facing feature, option, env variable, model, or provider capability |
| **patch** | Only fixes, pricing/model-data updates, docs, tests, or internal changes |
| **major / breaking** | Never bump. Stop and report that a manual major release is needed |

## 4. Release commit

1. Set `"version"` in `package.json` to `X.Y.Z`.
2. In `CHANGELOG.md`, rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD` (UTC date) and insert a fresh empty `## [Unreleased]`.
3. Commit as `release: vX.Y.Z` and push to `main`.

Do not tag yet.

## 5. Wait for CI on the release commit

Wait until every CI job on that pushed commit has finished green. If any job fails, stop without tagging and report.

## 6. Tag and Publish

1. Tag `vX.Y.Z` on that exact commit and push the tag.
2. Wait for the Publish workflow run for the tag to finish green.

## 7. Verify on npm

Confirm:

- `npm view cursor-opencode-provider version` equals `X.Y.Z`
- `npm view cursor-opencode-provider dist-tags.latest` equals `X.Y.Z`
- provenance attestation is present

## Report

Briefly report: version and why patch or minor, check results, commit SHA, tag, Publish run URL, and npm verification.
