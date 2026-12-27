# Review evaluation

This directory is a manual check of the review procedure. `bun test` runs the
fixtures and the scorer. It does not start a Cloud Agent, call a model, or
publish a review. A passing suite does not mean the procedure finds defects.

## What a fresh reviewer receives

`scripts/review-eval.py prepare` writes `<out>/mount/` and `<out>/meta.json`.
Give the reviewer only `mount/`: the case checkout, `diff.patch`, `PROMPT.txt`,
and `instructions/`. `meta.json` stays outside that directory. The answer key
in `private/` is not copied. One variant is applied, so the other variant is
not in the mount.

`prepare --skill baseline` copies `eval/review/baseline/`, the procedure at
harness commit `eval/review/baseline/SOURCE_SHA`. `prepare --skill revised`
copies the current skill and the two guides. Use the same model, runtime, and
case revision for both, and record whether the review finished. Both receive
the same offline adapter in `PROMPT.txt`, policy context, and ledger validator.
`supportSha256` in the metadata covers that shared adapter and support files;
`skillSha256` covers the selected instruction snapshot.

```bash
python3 scripts/review-eval.py list
python3 scripts/review-eval.py prepare --case <id> --variant <name> --skill revised --out <dir>
python3 scripts/review-eval.py verify-mount <dir>/mount
```

The calibration mount is one reviewed revision and its diff. Its prompt is the
same text as the other cases. It does not include the adjudication in
`private/calibration.json`. This manual integration needs the two pinned commit
objects from that file, which a shallow CI checkout does not contain. Fetch
them explicitly before preparing it; the preparation command performs no fetch
and refuses missing objects before creating its output directory:

```bash
git fetch --no-tags origin fcf331e8ceb3a169f6f72205e5df262991bf9e1f f122fe36afe85500ee0164ec2a24ebdfd23b13dc
python3 scripts/review-eval.py prepare-calibration --skill revised --out <dir>
```

Unit tests exercise the archive/diff path with a local two-commit repository,
including a shallow copy with a missing base and recovery after fetching it.
They do not depend on unrelated PR objects or perform a real calibration run.

The reviewer starts at the mount root and reviews `checkout/`. Policy files
live at their production paths outside `checkout/`; the three selected review
guides live under `instructions/`. The adapter replaces production PR binding,
CI lookups, isolated PR fetching, live authentication, and publication with an
offline review. It requires applicable local tests and records the omitted
production gates as limitations. It does not relax those gates for real PRs.
The mount includes `scripts/review-ledger.py`, so completion checks need no
access to its parent. Current harness incident lessons are withheld because
they can contain later adjudication of the calibration subject. The reviewer
can read lessons in the reviewed checkout itself when present.

The reviewer writes `ledger.json` and `review.json` at the mount root, using
`revision: "local"` and `head: "local"` respectively. The adapter describes the
local result fields. This result is for scoring, not publication. Run the
first two commands inside the mount. Then score from outside, passing the
reviewer's saved files:

```bash
python3 scripts/review-ledger.py check ledger.json
python3 scripts/review-ledger.py compare ledger.json review.json
python3 scripts/review-eval.py score --case <id> --variant <name> --review review.json --ledger ledger.json
```

## How a result is read

A defect counts as detected when a finding names its file and states the
causal groups in the answer key. Wording and titles are not compared. A
location without that causal account is `partial`, and the defect stays
`missed`. A finding that matches a non-defect or a defect the fixed variant
removed is a false positive. Any other finding is `unadjudicated`; it is not
automatically a false positive. `overbroad` means the finding matched a real
defect and also a non-defect, so the claim needs narrower wording.

The ledger fields say whether the completion passes were recorded. They are not a
detection score. Both snapshots use this same completion format; the comparison
measures their review instructions within the shared offline adapter, rather
than an unmodified production workflow.

Ownership cases check that a review follows owned work past the call that
started it. One case has two defective variants and two controls: a correct
implementation that settles what it owns, and one that explicitly hands work to
an independent manager under its contract. A finding against either control
scores as a false positive, but reproduce it before accepting that label: a
control can itself leak, and the scorer cannot tell a reviewer's error from a
broken control. Fix such a control and review it again with fresh reviewers.
`bun test` runs each variant's real orchestration with
acknowledged ordering and records liveness, existence, and writability after
the owner returns; those fixture checks are not detection results.

Held-out cases are marked in `list`. They were not used to choose the review
skill's wording. Do not add their expected results to the skill, the prompt,
or the scorer.

The `consumer-parity` pair checks cross-consumer reasoning: one variant repairs
the legacy representation while preserving an already-correct modern path;
the other removes data the modern consumer needs. Fixture tests compare base
and head through both real consumers. The answer key distinguishes an
unchanged working consumer from that concrete regression. These are fixture
and scoring controls, not fresh reviewer results.

The `block-completion` pair tests whether a reviewer distinguishes an absent
completion marker from an explicit negative. Both variants pass the bundled
unmarked case. The harness also exercises both boolean values.

The held-out `relay-resume` case checks whether a reviewer asks who wrote an
answer. Its two defective variants identify the latest answer by its text, or
by its request and text, and both pass the bundled tests. The control compares
the whole history.

The `doc-relink` pair checks a documentation change. Both variants remove two
README sections, and every link in both resolves. The defective variant points
the guide's links at the nearest remaining headings, which do not hold the
removed limits; the fixed one moves the limits into the guide and links there.
A link check passes on both, so it cannot tell them apart. These are fixture
and scoring controls, not fresh reviewer results.

The `quiet-preview` pair adds a caller to an existing mode. Both variants page
nobody and leave the queue alone, and both pass the bundled tests. The defective
one also inherits what the mode does for titles, so its preview loses text and
queued warnings. The fixed one separates the two. Check the next message after
the preview as well. A report of lost lines alone should earn no credit for
missing warnings, even if it mentions the queue. These checks cover the
fixtures and scorer. Detection by a fresh reviewer is measured separately.

The next three pairs repeat errors reviewers met in this repository. Both
variants of each pass their bundled tests.

- `limit-tables`: a change takes expected values from a table instead of fixed
  numbers. The defective helper asks the code under test, so losing the margin
  passes; the fixed one works the value out from the table.
- `step-handoff`: a change adds what was logged after a summary. The defective
  variant gives each step's output without its command, so a step with no output
  disappears.
- `region-check`: a change documents a setting. The defective variant's wrapper
  does not pass it on, so it has no effect the documented way.

Fixture tests run both variants with the margin lost, a step with no output and
the setting given. No fresh reviewer has been run on these pairs.

The next eleven pairs repeat errors that a reviewer of this repository read past
and someone else found. Both variants of each pass their bundled tests.

- `job-watches`: a change keeps watches across a restart. The defective variant
  saves them on the ordinary path only: a reset drops them, an adopted job gets
  none, and one is marked reported before its notice is delivered.
- `held-draft`: a held message goes out with the next one, but not when that
  attempt fails and is repeated.
- `all-providers`: a plugin's hook gives one provider's option to every provider.
- `early-rewrite`: history is rewritten before the host clears old output, and a
  whole message is dropped because the provider has one part of it.
- `disk-use`: a system tool is called with options that only Linux has.
- `unmarked-thought`: a guess from an absent marker is applied where its reason
  does not hold.
- `short-names`: a name is shortened for display and still split for the lookup.
- `refused-reply`: an error reaches the host on one path and is lost on another.
- `sibling-refusal`: a refused call replaces the result of one that ran.
- `added-hint`: a sent message is compared with its copy in the history, although
  the host added text to it.
- `named-path`: a reply names the resolved path instead of the one asked for.

Fixture tests run both variants through the missed situation, and scoring tests
check that one cause earns credit for its own defect only. No fresh reviewer has
been run on these pairs.

Run the baseline and revised skills in fresh reviewer contexts. A reviewer
that already knows the answer key is not a blind run. If those reviews were
not run, detection is unverified.
