# Updating OwnMem

OwnMem updates are repository changes, not silent machine-level mutations.
Review the dependency, generated adapters, memory contracts, and compiled state
together.

## Update a repository

```bash
npm install --save-dev ownmem@latest
npx ownmem init --update
npx ownmem audit
npx ownmem compile
```

`init --update` changes only OwnMem-managed marker regions. Commit the package
lock, generated adapters, and intentional memory changes together so every
agent and CI environment uses the same version.

Host plugins (Claude Code, Codex, Grok, Gemini) are optional shortcuts. They
do not replace this repository update, and they do not auto-update on every
host. See [PLUGINS.md](./PLUGINS.md) for per-host refresh steps. After the
package bump, `init --update` refreshes the in-repo adapters those hosts
actually follow.

## Moving from 0.8.2 to 0.9.0

No migration step, and `init --update` is not required.

Four behaviour changes are visible after the package bump:

- **Authority-doc hook anchors (opt-in)**: setting `"doc_catalog": "<path>"` in
  `<memory-dir>/config.json` (pointing to a `{ "documents": [{ "doc_id", "path" }] }`
  catalog) lets `ownmem compile` index resolvable, existing `authority_docs`
  paths as recall-only exact anchors so Edit/Write hooks reach memories without
  code anchors. Hits report `authorityDocPath` in `matched_fields`, and
  `ownmem health` counts them under `evidence.path_anchor_reach.via_authority_doc`.
  Without `doc_catalog`, nothing changes; `init --update` preserves the field.
- **Antigravity (`agy`) agent identity**: OwnMem detects `ANTIGRAVITY_*`
  environment markers and `ANTIGRAVITY_CONVERSATION_ID`, recording `agy` as a
  first-class agent in local observability events and session pairing.
- **Test execution ledger resilience**: a multi-machine merge that leaves
  orphan `run_id` or mismatched-key entries in `test-runs.lock.json` now warns
  once and reads those entries as `never-run` instead of aborting recall.
- **Path classification and cold CLI speed**: dynamic route segments
  (`[providerId]`, `(english)`), `@2x` asset suffixes, Swift `+Extension.swift`
  files, and multi-dot basenames (`ModelBrowser.test.tsx`) stay pure path
  queries, and cold CLI recall builds fuzzy/n-gram lookup maps lazily and
  validates `trust.lock.json` on demand per accessed topic.

## Moving from 0.8.1 to 0.8.2

No migration step. Run `ownmem init --check` once: a repository that selected
both the Claude and Codex hosts and imports `AGENTS.md` from `CLAUDE.md` on a
line of its own now reports the duplicate instruction block in `CLAUDE.md` as
drifted, and `init --update` removes it while leaving the rest of the file byte
for byte. Every other installation reports `ready` and needs nothing.

Three behaviour changes are visible after the package bump:

- The Edit/Write hook delivers answers it used to drop. A later edit that
  repeats one memory the session already saw and brings a new pointer with it
  now reaches the agent with the new part only; under 0.8.0 and 0.8.1 the
  client rejected that response and injected nothing. If a resident daemon from
  the previous version is still running, the next session's `hook warm`
  replaces it; until then the new client accepts the old daemon's responses,
  so nothing is lost either way.
- A path-only hook query stays a path even when a folder or file name looks
  like an error code or a decision word, so those edits take the strict path
  plan: fewer lanes, no graph fan-out, and no n-gram pointers.
- `ownmem health` prints the hook's unreachable memories in two groups, and
  `evidence.path_anchor_reach` carries `unanchored_naming_file` and
  `unanchored_no_file` instead of `unreachable`. `ownmem report` keeps its
  schema; the `consumed-without-delivery` data gap and
  `delivery.fulltext_open_without_delivery_events` now count only opens on a
  trace no surface delivered, so expect that figure to fall.

## Moving from 0.8.0 to 0.8.1

No migration step, and `init --update` is not required. The first `ownmem
compile` after the update may rebuild entries although no memory file changed:
it re-measures each compiled entry's trust against the code and test results
it cites, and recompiles the ones whose recorded authority no longer matches.
Expect some entries to move to advisory and, where a failing test has since
been fixed, some to move back.

## Moving from 0.7.0 to 0.8.0

No migration step. Update the package; `init --update` is not required, because
no hook entry or adapter changed. Three behaviour changes are visible:

- The Edit/Write/Read hook now injects pointers. 0.7.0 dropped every
  pointer-only answer before the agent saw it, so expect hook context on edits
  where there was none, each pointer marked as a place to look, not an answer.
- `ownmem report` is `ownmem-report/v10`. It adds `usage_window`, adds
  `quality.false_delivery.abstention_queries`, and removes
  `adoption.authority_observed_traces` and `adoption.authority_follow_rate`.
  The north star's denominator shrinks on upgrade: `wrong` receipts filed
  against an abstention leave it. `recall.consumed` events stop carrying
  `authority_followed`; rows that have it still validate.
- A CLI or MCP recall and a later MCP `read` or `attribute` now pair at session
  strength when the agent's session variable is set, where every one paired as
  `recent` before.

## Moving from 0.6.0 to 0.7.0

**After `npm install --save-dev ownmem@latest`, run `ownmem init --update`
before anything else.** 0.6.0 installed three hooks
that no longer exist — `PostToolUse`, `PostToolUseFailure`, and `Stop`, all
routed to `ownmem hook posttool` or `ownmem hook stop`. Those subcommands are
gone, so an upgraded installation that keeps them fires a command that exits
non-zero on every Bash, WebFetch, WebSearch and MCP call the agent makes and at
the end of every turn. Since 2026-09-20 the failure says so and names the fix:
`memory hook 'posttool' was retired; ... Run ownmem init --update`. `init
--update` removes the entries where they stand and leaves your own hooks — and
anything else in that file — untouched; `init --check` reports a leftover as
drift and prints the same one-line fix.

The unattended governance layer is gone: `ownmem evolve`, `ownmem promote`,
`ownmem tripwire`, `ownmem candidates`, `report --governance`, and the
`--quarantine-file` option no longer exist. Local ledger files you already have
— candidates, evolution, quarantine, trigger-backfill receipts — are not
deleted; they are simply never read again. Delete them when you are ready to.

`ownmem daily` no longer commits anything, no longer sets `core.hooksPath`, and
no longer generates `<memory-dir>/git-hooks/post-commit`. The old
`telemetry.auto_commit` and `telemetry.manage_hooks_path` keys in
`<memory-dir>/config.json` are ignored rather than honoured, and `init --update`
removes them for you.

**If 0.6.0 claimed `core.hooksPath` for you, the upgrade does not give it back**
— and this is the one piece of leftover state that fails silently. Git installs
no repository hooks at all from a `core.hooksPath` that does not resolve, so once
`<memory-dir>/git-hooks/` is gone — you delete it, a colleague clones without it,
this version never regenerates it — *your own* hooks stop running and every
commit still succeeds. Since 2026-09-20 `init --check` and `init --update` both
report it as a note naming the exact command, rather than leaving you to find it:

```bash
git config --get core.hooksPath     # .ownmem/git-hooks, set by 0.6.0
git config --unset core.hooksPath   # unless that directory is yours now
```

It is reported and never repaired: you may have pointed that setting somewhere
deliberately since, and this version does not own it.

Daily telemetry packages are `ownmem-telemetry-day/v3` and are written under the
ignored local-data directory instead of inside the memory directory. They are
not committed, and `report --fleet` — which merged committed packages across
machines — is gone with them. Packages 0.6.0 already committed are left where
they are and are no longer read.

The recall envelope gained a delivery tier. `recall --json` now carries
`delivery{tier, content_threshold, eligible}` and a separate `pointers[]` array,
where `tier` is `content`, `pointers`, or `abstain`. Anything that reads
`results[]` as the whole delivery will now silently miss qualified memories the
envelope handed over as pointers — including any trust disclosure attached to
them. `abstain.reason` gained `below-content-threshold` and the three
`blocked-*` values that were previously all reported as `no-trusted-candidate`.

The compiled index is rebuilt rather than migrated. 0.6.0's snapshots declare
artifact contracts this reader does not accept, so the first recall after the
upgrade rebuilds from your Markdown sources and says so in the envelope
(`source.status: "rebuilt"`, `source.rebuild_trigger: "manifest-invalid"`). The
old snapshot directories are left on disk, unread; delete
`<memory-dir>/.ownmem/index/snapshots/` when you want the space back.

A feedback ledger written by a version older than 0.6.0 is not migrated either.
`ownmem report` now declares the rows it could not read, because they are absent
from the north star and from every verdict count rather than merely uncounted.
Rewrite or delete `.local-test/memory-recall-feedback.jsonl` when you see that
line.

Two new commands: `ownmem new NAME` scaffolds a memory that already passes every
gate, and `ownmem mcp` serves recall and read over MCP on stdio.

## Moving from 0.5.x to 0.6.0

Events record `surface` as `hook` rather than `claude-hook`, and carry two new
top-level fields: `agent`, the coding agent that produced the row, and `nested`,
set when more than one host marker was present and attribution is refused rather
than guessed. Rows written before the upgrade keep `claude-hook` and are reported
as a separate legacy bucket; nothing is re-attributed after the fact. Anything
that reads the event files directly, or that buckets the report's output, has to
be updated.

`init --update` installs the unattended daily pass on `SessionStart` and `Stop`,
and generates `<memory-dir>/git-hooks/post-commit` as a third trigger. That pass
commits the telemetry packages it writes under `<memory-dir>/telemetry/`, and it
points `core.hooksPath` at the generated hook directory while that setting is
empty, or names a directory that is empty or absent -- a hooks path that installs
no hook displaces nothing by being claimed. A directory that exists and holds
hooks is reported and left where it is. Both behaviours are disclosed at install
time. To switch them off, set `telemetry.auto_commit` or
`telemetry.manage_hooks_path` to `false` in `<memory-dir>/config.json`, or pass
`ownmem daily --no-commit`.

The hook configuration is now v2 and the installed version is recorded in
`<memory-dir>/config.json`, so run `ownmem init --update` once. v1 entries are
replaced where they stand rather than appended beside, and hooks written by hand
are left untouched. `init --check` reports an installation that is still on v1.

Codex hooks take three separate permissions before they run: the `hooks` feature
under `[features]` in `~/.codex/config.toml` (on by default since Codex 0.154),
the project trusted in that same file, and the hook trust prompt -- on first
sight, and again for any entry an update changes (approve it through `/hooks`). A project missing any of them is silent
rather than failing. Grok runs a repository's hooks only while the checkout is in
its trusted-folder list. `init --check` reports both.

`PostToolUse` and `Stop` never ran under 0.5.x, because v1 registered subcommand
names the CLI does not have. Command outcomes and turn corrections start being
collected at this upgrade. A report covering days before it shows those two
empty because they were never collected, not because anything was lost.

## Moving from 0.4.x to 0.5.x

Version 0.5 aligns the published query contract with `ownmem-query-result/v5`,
separates telemetry under the current `0.10.0` runtime identity, observes
query-span coverage without enabling an unsafe multilingual threshold, and
short-circuits exact path and identifier queries before broad recovery lanes.

There is no manual data migration. Run the normal update commands above; the
compiler rebuilds an incompatible derived snapshot from the Markdown source of
truth. Local observability remains local and reports runtime cohorts separately.

## Legacy migration: 0.2.x to 0.3.x

Version 0.3 adds content-bound trust receipts, canonical compiled recall,
separate delivery verdicts, and bounded unattended R0 evolution.

For a normal 0.2.x repository:

1. update the package;
2. run `ownmem init --update` to create the trust baseline for the existing
   corpus and refresh host adapters;
3. run `ownmem audit` and resolve every blocking issue;
4. run `ownmem compile` and reopen the agent.

Local telemetry from pre-0.3 schemas is discardable and is not migrated or
dual-parsed. Delete the old Git-ignored local telemetry directory if the CLI
reports a schema mismatch; current events will be collected from a clean slate.

## Release status

A commit on `main` is not an npm release. Before claiming that an update is
available to users, the maintainer must complete the platform matrix, locked
benchmark, public release audit, package dry run, npm publish, GitHub release,
and registry version verification described in [RELEASE.md](./RELEASE.md).
