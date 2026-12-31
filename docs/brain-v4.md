# Brain v4: agent retrieval in Blood

## Milestone 1: read-only search

The preview implements `brain_search` over MCP stdio. It requires an explicit
path to a trusted database and opens it read-only by default. Schema v1
supports search only. [Milestone 2](#milestone-2-storage-and-safe-writes)
adds a separate v4 store with opt-in writes. [Milestone 3](#milestone-3-task-context)
adds project-aware retrieval on that store. [Milestone 4](#milestone-4-readiness)
covers duplicate handling, client checks and migration rehearsal. The installed
Bun service continues to own the live database.

### Reproduce the comparison

Tested on Apple Silicon with Xcode Command Line Tools, Bun and
[Blood 0.0.28](https://github.com/anomalyco/blood/releases/tag/v0.0.28).
Install the repo's Bun dependencies with `bun install --frozen-lockfile`.
Run these commands from the repo root:

```sh
bun run v4:build
bun run v4:verify
bun run v4:verify --corpus
```

The first verification uses synthetic data only. It tests search parity,
WAL snapshots, failed migrations, conflicting writes from two processes,
retries, revision recovery, relationships, index updates and corrupt backups.
`--corpus` also opens
`BRAIN_DB` (or the usual Brain path) read-only and uses `VACUUM INTO` to
capture committed changes. It migrates, backs up and restores the snapshot,
compares every legacy field (including nulls and verbatim bodies), and compares
v3 searches against the restored v4 store. The harness removes its temporary
directory in `finally`. Keep snapshots out of version control.

For Blood changes, run `blood check`, `blood test` and `blood lint` in
`v4/` before rebuilding. Run one Blood command at a time: concurrent commands
can supersede each other's compiler store state. Run `bun test` for v3.

### Try it in a separate MCP client

Use `v4/brain-preview` as the command with one argument: the absolute path
to a disposable `notes.db` from a Brain export. Give it a distinct server
name. It reads protocol messages on stdin and writes replies on stdout.

```json
{"name":"brain_search","arguments":{"query":"vpn dns","k":4,"compact":true}}
```

The default response includes body snippets. Compact responses retain the
match warning, ID, type, project and title, and skip snippet generation.
Use compact mode to select candidates. Ask for snippets when titles alone
cannot distinguish similar incidents. The preview accepts `project`, `type`,
`site` and literal `tag` filters, `k` from 1 to 25, and queries up to 4,096
characters. The default is eight results.

Blood handles protocol, validation, query construction, ranking and rendering.
`v4/sqlite.c` handles C pointers and buffer ownership for system SQLite.
This keeps FTS5, the existing tokenizer, and SQLite's online backup API.
The compiler and first-party dependencies are pinned; the host
provides SQLite. Blood is pre-alpha. Re-run the comparison on toolchain or
OS upgrades.

### What the comparison establishes

The harness compares the current MCP server in memory with the compiled
preview over stdio. It checks byte-for-byte default response text and the
order of IDs in compact mode, including partial matches, escaped tags, filters,
archived notes and accented text. It reports response text bytes separately
from retrieval metrics. A byte count doesn't predict a particular model's
token count. Use a named tokenizer and measure the entire task, including
follow-up reads, when choosing a new default.

Known limits: Blood uses simple Unicode lowercase and counts Unicode scalars
for minimum word length; JavaScript uses full lowercase and UTF-16 lengths.
Rare case mappings and single supplementary-plane characters can differ.
The historical queries measure compatibility. Some expected IDs document
retired procedures. A matching ID alone cannot establish present-day accuracy.

## Milestone 2: storage and safe writes

### Create a separate store

Use trusted local paths in a private directory. `migrate` accepts a v3
SQLite file (schema 1), including `notes.db` from an unpacked v3 export.
It opens the source read-only and uses SQLite's backup API to include
committed WAL changes. The installed MCP registration stays unchanged.

```sh
v4/brain-preview migrate /path/to/notes.db /path/to/preview.db
v4/brain-preview /path/to/preview.db
```

The second command starts a read-only MCP server on stdio. To test mutations,
start it with `--write /path/to/preview.db` instead. Only migrated files
with schema 2 and the Brain application ID support writes. Writers use WAL,
foreign keys and a five-second busy timeout.

```sh
v4/brain-preview backup /path/to/preview.db /path/to/backup.db
v4/brain-preview restore /path/to/backup.db /path/to/recovered.db
```

Both commands produce a self-contained SQLite file with schema and application
IDs inside it. The preview never overwrites a destination. It checks SQLite
integrity, references, history continuity, the fact projection and FTS5
against external content on a private sibling file before publishing it via
a hard link. Use a local filesystem supporting hard links. A failed check
leaves the destination unpublished. A restore includes the operation receipts.
There is no synchronization between the v3 and v4 stores.

### Write and read through MCP

`brain_save` accepts a title, summary, optional ordered facts and optional
verbatim `body`. Facts carry `kind`, `text` and optional `source`. The list
order is significant for procedures. `dependsOn` references existing IDs.
Example tool arguments:

```json
{
  "operationId": "vpn-fix-1",
  "title": "VPN routing fails after reconnect",
  "summary": "Refresh the stale route after reconnecting.",
  "type": "troubleshooting",
  "facts": [
    {"kind": "symptom", "text": "The VPN connects but the internal host is unreachable."},
    {"kind": "verification", "text": "Confirm the host uses the VPN interface."}
  ]
}
```

`brain_get` accepts `id`, optional `revision` and `detail`:

- `summary` (default): identity, scope, revision, summary, verification and
  dependencies. Plain imports start with a null summary and retain their body.
- `facts`: adds the ordered facts.
- `excerpt`: returns bounded original evidence with a `truncated` flag.
- `full`: includes evidence, facts, dates and metadata.

Historical reads include current status, `currentRevision` and `supersededBy`
so an agent can spot stale advice. The record tools return JSON in MCP text.

`brain_update` requires `id`, `expectedRevision` and `operationId`. It can
replace title, summary, facts, dependencies, body, type, project, site, Jira
and tags. `append` adds verbatim evidence after any body replacement.
Review the summary and facts when replacing evidence. Omitted fields stay
unchanged. To clear the tags, send `tags: []`.
Edits clear verification unless `verify: true` explicitly confirms the new
content. `archive: true` and `restoreRevision: N` are separate operations.
Restoring a prior revision creates a new current revision. Superseded notes
cannot be revived this way.

```json
{"operationId":"vpn-check-1","id":42,"expectedRevision":1,"append":"Checked after reconnect.","verify":true}
```

Use a fresh operation ID for each intended change. Repeat the same ID and
arguments after a transport failure to retrieve the original result. A reused
ID with different arguments fails. On a stale revision, fetch the latest note
and reconcile before retrying. To replace contradictory advice, supply
`"supersedes":{"id":42,"expectedRevision":2}` to `brain_save`. The new note,
archive, replacement link, search index and receipt commit together or roll
back together. If the replacement already exists, use `brain_update` on
the old note with `archive: true` and `supersededBy` set to the replacement
ID. It must be a different active note.

### Storage model and limits

`note` stores the current revision. A trigger copies it to `history` only
when it changes. The `revision` view combines both. No hard deletes are
allowed. The `fact` and `relation` views expose ordered facts, dependencies
and supersession. A search projection combines summary, fact text and original
evidence. The index retains archived rows for ranking compatibility; search
filters them out. Receipts keep a request fingerprint and the original result.

History grows with edits. The preview does not infer summaries or dependencies
from old prose. Keep v3 available for legacy transfers.

## Milestone 3: task context

Use `brain_context` to find evidence for a task on a migrated store. It works
in both read-only and write modes. `brain_search` retains v3 ranking for
keyword lookup and compatibility checks.

```json
{"name":"brain_context","arguments":{"task":"vpn routing failure","project":"atlas","k":3,"budgetTokens":1500}}
```

`matches` contains at most `k` distinct current records (default 5, range
1–10). Each can include a matching fact and its zero-based index, a summary,
or a labeled excerpt. Use `detail: "facts"` for procedures: it includes the
summary and ordered facts when they fit. `detailOmitted` means the client
should fetch the ID before relying on incomplete evidence. `omitted` counts additional eligible records beyond the limit
or budget. An empty list with zero omitted means no qualifying evidence.

### Scope, ranking and age

- `project` limits evidence to an exact slug, including each step in a
  replacement chain. Omit it for global search. `includeOtherProjects: true`
  opts into additional results labeled `scope: "other"` after local results.
  These filters guide retrieval; the local database remains a single trust domain.
- Use distinctive terms (up to 64). FTS5 must match both terms of a two-term
  request. For eight or more terms in a single exact project, require 40%
  coverage to allow filler in questions. Otherwise require half the terms.
  Round both thresholds up. Complete matches precede partial matches.
  Within each group, records due for review come last. For complete matches,
  prefer verified records, then rank by BM25. For partial matches, rank by
  BM25 and use verification to break ties. `recent` or `latest` prioritizes
  edit time within the group. For
  activity without keywords, use `task: "recent work"` with a project.
- A match on archived advice can lead to an active replacement. Intermediate
  notes stay hidden, even across multiple revisions. `match: "replacement"`
  signals that the match came through that link.
- The preview sets `freshness: "review"` after 180 days from verification
  or, if unverified, from the last edit. It withholds titles and advice for
  those records. This is a review heuristic. Newer unverified notes can
  still be obsolete, especially after an import without replacement links.
  Use `brain_get` to inspect the evidence and precise dates.

### Selective reads

```json
{"name":"brain_get","arguments":{"id":42,"revision":2,"factIndex":0}}
```

```json
{"name":"brain_get","arguments":{"id":42,"factKind":"verification"}}
```

```json
{"name":"brain_get","arguments":{"id":42,"section":"Recovery","budgetTokens":1200}}
```

```json
{"name":"brain_get","arguments":{"id":42,"around":"resetRoute","budgetTokens":1450}}
```

Choose one selector. `factKind` matches exactly and preserves order. An
unmatched selector returns an empty facts array. `section` matches a unique
hash-prefixed heading by text, ignoring case, and includes its subsections.
The scanner skips indented code and fenced examples with backticks or tildes.
Missing and ambiguous headings return errors. Excerpts preserve the original
line endings. `around` searches the original body for the first literal match,
ignoring ASCII case. It returns `startByte` and includes the complete match
or fails. `truncated` flags missing text on either side of a focused excerpt.
Fetch more before using a partial command.

For non-excerpt reads, add `related: true` to get `related.outbound` from
the requested revision and `related.inbound` from current evidence. Both
arrays contain active IDs, including links across projects. References such
as `[id 42]` and `notes 42 and 45` count; a bare `id 42` does not. These
inferred citations are separate from explicit dependencies.

`budgetTokens` accepts 128–16,384. Context and excerpts default to 2,048.
For a conservative limit across byte-level tokenizers, the server charges
one token per UTF-8 byte of serialized result JSON, including escapes and
metadata. The MCP envelope and client formatting are outside this limit.
Actual token usage is usually lower. A budgeted full or fact read fails
when oversized so the caller can request a smaller selection.

`brain_get` and `brain_context` return JSON text by default. For clients
that read MCP `structuredContent`, pass `structured: true`. This returns
the object once, with an empty text content array. Both paths are tested
through the TypeScript MCP SDK.

### Evaluation

`bun run v4:verify` checks project isolation, stale and superseded advice,
unknown topics, recent work, fact selection, response limits and sections.
Three synthetic runbook tasks require specific answers. They compare one
context call with v3 search plus a fetch of the correct result. To count
their response tokens locally with `o200k_base`, use `bun run v4:verify --tokens`
(`uv` downloads `tiktoken` and its vocabulary on first use). With `--corpus`
as well, the rehearsal passes local response text to a second counter on
stdin using `uv --offline`. It prints only aggregate counts.

With `--corpus`, historical context metrics are reported separately from
the search parity gate. The historical labels measure retrieval. Check the
age and applicability of advice separately.

## Milestone 4: readiness

### Listings and duplicate handling

`brain_recent` lists up to `n` active records (1–50, default 10), newest
edit first, then descending ID. Filter by `project`, `site`, `type` or a
single literal `tag`. `brain_overview` returns counts by type and project,
active and archived totals, missing summaries, records due for review and
the ten latest active records. Both accept `structured: true`.

`brain_save` checks the operation receipt first. Inside the same writer
transaction it then looks for active duplicates in the same project and
site, excluding the note explicitly being replaced. Identical content and
identical bodies of at least 80 characters get a separate check. A bodyless
save with identical summary and fact text (each at least 80 characters)
also counts as a duplicate even if the title changed. For up to 12 FTS
candidates from the title, require title Jaccard similarity of at least
0.25 and overlapping evidence. The score is 60% title word Jaccard
similarity plus 40% word containment across summary, facts and body.
Scores from 0.35 to below 0.55 yield a `possiblyRelated` ID and revision
on the **successful** save receipt. At 0.55 or above, the save fails.
Summary-only saves of at least 64 characters also use summary terms for
retrieval. With at least six distinct terms, summary Jaccard similarity
of 0.65 can trigger a hint by itself.

A duplicate error includes the ID and revision. Inspect it, then update it,
supersede it, or resubmit with `force: true` for a genuinely separate finding.
Refusals leave no receipt. Existing Phase 2 and 3 receipts still replay.

### Preview CLI

Use an explicit migrated database path for each command:

```sh
v4/brain-preview doctor /path/to/preview.db
v4/brain-preview overview /path/to/preview.db
v4/brain-preview recent /path/to/preview.db 5
v4/brain-preview search /path/to/preview.db -q "vpn routing" -k 3
v4/brain-preview get /path/to/preview.db 42 facts
v4/brain-preview review /path/to/preview.db
v4/brain-preview check-save /path/to/preview.db < save.json
v4/brain-preview edit /path/to/preview.db < update.json
```

`doctor` runs database, trigger presence, history, relationship, fact and
FTS integrity checks on an in-memory copy. Allow RAM for the whole store.
`search` prints text and exits nonzero on a miss. Other reads return JSON.
CLI `get` defaults to `full`; MCP defaults to `summary`. `edit` takes one
`brain_update` JSON object on stdin (8 MiB maximum) and writes a revision.
`check-save` takes `brain_save` arguments and runs just the read-only
classifier. Its decision is advisory; a concurrent save can change it.
`mcp DB` is an alias for the default read-only server. Use `--write DB`
to expose the two mutation tools.

`review` returns 25 active notes at a time with missing summaries or old
evidence. Pass the last ID as the next argument to continue. Inspect each
body and referenced records before drafting facts. Cite the source of each
step, retain the original body and use the returned revision for updates.
Mark verified only after checking the procedure. Make replacements explicit:
age alone cannot tell whether a runbook is retired. Review edits on a copy
before applying any approved changes to a final migration.

### Verification

```sh
bun run v4:verify --clients
bun run v4:verify --corpus --tokens
```

`--clients` uses temporary homes, a synthetic store and the installed Claude
Code and OpenCode CLIs. It checks MCP connection status with writable tools
enabled. The OpenCode check runs a password-protected loopback server until
discovery completes, then stops it. The SDK suite calls all seven tools.
Client connection checks make no model requests. They cannot establish which
tool an agent will choose or how each client renders `structuredContent`.

After the historical parity gate, `--corpus` creates a separate disposable
backup for four questions about the installed v3 service. It checks the
first project-scoped result before and after adding reviewed facts to one
architecture note and redirecting the two retired setup labels. Required
phrases come from the repository. The test checks that the old IDs disappear
from the default results and that the original evidence survives. It fails
if the labels need review. The token comparison gives v3 the correct note
after search and uses `k: 1` for v4. These four tasks share one curated
record. The separate trial below measures multi-step retrieval.

### Agent workflow

```sh
bun run v4:setup /private/path/preview.db /private/path/new-workspace
```

This writes `.mcp.json`, `opencode.json`, `AGENTS.md` and `CLAUDE.md` into
a **new** directory for `brainpreview`. Registration uses absolute paths;
keep the workspace private. The default is read-only. Append `--write` only
for a disposable writable copy. Check client trust, disable conflicting
registrations and inspect selected tools before use. No global changes are
made. Bun runs the offline helpers; the installed MCP server uses Blood and
system SQLite.

Start with `brain_context` using the project and distinctive terms. For
procedures, use `detail: "facts"`, `k: 2` and `budgetTokens: 2048`. Fetch
specific missing details with `around`, `section` or a fact selector.
Use compact keyword search on misses. Check current status before applying
historical advice. Use a new operation ID for each edit and the revision
from the last read. Inspect duplicate errors before overriding them.

Optional **authenticated** smoke tests use client subscriptions and send
synthetic tasks to models. They create disposable databases, restrict tools
to the preview and check project isolation, obsolete instructions, an unknown
topic, save, update and duplicate refusal. OpenCode can retain an archived synthetic session.
Only run these with models and accounts approved for this purpose:

```sh
bun run v4:agents claude sonnet
bun run v4:agents opencode openai/gpt-6.3-astra
```

Both clients passed (Claude Code 2.1.358 and OpenCode 2.7.0). Tool
sequences vary. The private trial below used separate
agents with a local retrieval wrapper.

### Reviewed migration

Keep all inputs, outputs and logs in a private directory outside the repo.
Create a consistent v3 snapshot (for example, SQLite `VACUUM INTO`) and
freeze it for review. Write one JSON line per active, unreplaced record:

```json
{"id":42,"summary":"Refresh the route after reconnecting.","facts":[{"kind":"check","text":"Confirm the route uses the VPN interface."}]}
```

Preserve scope and caveats. Date temporary findings. Use `supersededBy`
and `reason` only for complete replacements in the same project. Review
the proposed retirements and factual claims against original evidence.

```sh
bun run v4:review bind "$D/source.db" "$D/review.jsonl" "$D/manifest.jsonl"
bun run v4:review prepare "$D/source.db" "$D/manifest.jsonl" "$D/preview.db"
v4/brain-preview doctor "$D/preview.db"
```

`bind` fingerprints each original row, defaults fact sources to `v3:ID`
and refuses missing or repeated targets. Protect the manifest like the
database: fingerprints check the original rows, and anyone who edits the
manifest can change the proposed annotations. `prepare` uses `migrate-reviewed`
on a private copy (16 MiB maximum JSON array), preserves the original fields
and timestamps in revision 1, and leaves verification unset. Retirements
use normal revision-checked writes. It compares all original fields again
and publishes a validated backup without overwriting any file. If active
rows changed, stop and review the differences on a fresh snapshot. Never
blindly rebind existing annotations to a changed source.

### Multi-project trial

Use private JSONL probes with `task`, expected active `id` and `required`
(literal phrases from the evidence). Both implementations receive the
target's project when known. The private `pairs.jsonl` contains `a`, `b`,
`reason` and `label` (`duplicate`, `extension`, `contradiction`, `related`
or `independent`). Warm the token counter on the synthetic suite first.

```sh
bun run v4:verify --tokens
bun run v4:benchmark "$D/source.db" "$D/preview.db" "$D/probes.jsonl" --tokens
bun run v4:calibrate "$D/preview.db" "$D/pairs.jsonl"
bun v4/replay.ts prepare "$D/preview.db" "$D" "$D/probes.jsonl"
```

`replay.ts` writes batches of 13 questions and initial responses to
`trial-N/tasks.jsonl`. Give each answering agent only its batch and access
to `bun v4/replay.ts read DB TRIAL_DIR TASK_NUMBER around ID 'phrase'`
or the corresponding `excerpt ID`, `facts ID`, `full ID` or `search 'terms'`
forms. The wrapper logs responses locally. Collect `answers.jsonl` rows
with `n`, `id` and `answer`. Have independent reviewers compare each answer
to its question and full source. Mark missing essential details `partial`,
wrong or unsupported answers `fail`, otherwise `pass`. Record stale or
wrong-project guidance as `risk: true`. Score `grades.jsonl` rows (`n`,
`grade`, `risk`) with `bun v4/replay.ts score DB D PROBES`. Phrase coverage
is a diagnostic: correct paraphrases can miss the literal strings.

One private rehearsal preserved all 499 originals, added 495 summaries and
1,225 facts, and retired four records. Only those four created history
rows. The reviewed file grew from 3.80 to 4.54 MB including the index.
All 286 remaining active citation edges matched the legacy parser. Backup
and restore preserved the records, revisions and receipts.

Results for 91 questions across 53 named projects and one unscoped task:

| Retrieval strategy | Expected ID first / top 3 | Calls | Response tokens |
| --- | ---: | ---: | ---: |
| v3 search then full first hit | 76 / 88 | 182 | 195,524 |
| Plain migration, compact context | 75 / 87 | 91 | 42,926 |
| Reviewed, compact context | 81 / 90 | 91 | 38,366 |
| Reviewed, ordered facts | 81 / 90 | 91 | 60,348 |

Context comparisons use `k: 5`, `budgetTokens: 4096`. The facts response
alone contained all required phrases in 56 cases. On the restored copy,
local p95 was 6 ms for context over stdio and 7 ms for the in-memory v3
search and fetch. Timings exclude model latency.

In the first agent run, 89 answers passed and two were partial (163 calls,
123,559 tokens). After correcting two facts, reducing initial results from
three to two and adding focused excerpts, all 91 passed independent agent
grading, with no stale or wrong-project guidance flagged. The rerun used
192 calls and 70,231 response tokens, 64% below the scripted v3 baseline.
This includes follow-ups and errors, excludes prompts and protocol overhead,
and uses `o200k_base`. The same probes informed the improvements. The
results measure agreement with historical sources on this set; they give
no independent verification of current systems or held-out accuracy.

Of 64 labeled pairs, 54 were active and in scope. None were labeled
duplicates and none triggered rejection. Leaving each active record out
in turn produced seven hints and zero rejections. All four controlled
re-save variants per record were rejected. For 491 shortened summaries
with changed titles, 46 were rejected, 438 got the intended hint, three
got another hint and four got none. These variants preserve substantial
wording. Recall on naturally authored paraphrases remains unknown.

### Cutover and rollback checklist

1. Keep v3 running during rehearsals. Test each agent with a separate preview
   registration, including its handling of `operationId`, `expectedRevision`,
   summary-first reads and duplicate errors. Keep text results as the default.
   Use the workspace helper for preview registrations. Keep v3 available
   for legacy Markdown imports. Interactive `$EDITOR` sessions and Markdown
   export are retired. Use SQLite `backup` and `restore` for v4 transfers.
2. Obtain approval before switching clients. Record existing registrations,
   preserve the v3 binary, pause all writers and keep an independent v3
   backup. Repeat `--corpus` on the paused source. Run
   `bun run v4:review prepare SOURCE MANIFEST NEW_DB` into a new private
   path using the reviewed manifest. Check `doctor`, counts and sample IDs. Run
   `backup NEW_DB BASELINE` and `restore BASELINE CHECK_DB`, then `doctor`
   on the restored file. Retain the baseline for reconciliation.
3. Switch one client to read-only v4 and check search, context, get, recent
   and overview. Retire v3 writers before enabling v4 writes. Keep the two
   databases separate. If a check fails before writes, stop v4 and restore
   the previous registrations and binary with the paused v3 store.
4. After any v4 write, pause clients and back up v4 before rolling back.
   Compare IDs, revisions, archives and receipts against the baseline.
   Reconcile changed evidence and new records into a separate v3 copy,
   preserving IDs and replacement links. Retain v4 for facts and history
   that v3 cannot represent. Verify counts, searches and `brain doctor`
   on the reconciled copy before authorizing a switch back. This step is
   manual; never point a v3 writer at the v4 database.
