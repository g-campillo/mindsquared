# Brain v4: agent retrieval in Blood

## Milestone 1: read-only search

The preview implements `brain_search` over MCP stdio. It requires an explicit
path to a trusted database and opens it read-only by default. Schema v1
supports search only. [Milestone 2](#milestone-2-storage-and-safe-writes)
adds a separate v4 store with opt-in writes. [Milestone 3](#milestone-3-task-context)
adds project-aware retrieval on that store. The installed Bun service
continues to own the live database.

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
  dependencies. Imported notes start with a null summary and retain their body.
- `facts`: adds the ordered facts.
- `excerpt`: returns bounded original evidence with a `truncated` flag.
- `full`: includes evidence, facts, dates and metadata.

Historical reads include current status, `currentRevision` and `supersededBy`
so an agent can spot stale advice. The record tools return JSON in MCP text.

`brain_update` requires `id`, `expectedRevision` and `operationId`. It can
replace title, summary, facts or dependencies and append verbatim evidence.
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
back together.

### Storage model and limits

`note` stores the current revision. A trigger copies it to `history` only
when it changes. The `revision` view combines both. No hard deletes are
allowed. The `fact` and `relation` views expose ordered facts, dependencies
and supersession. A search projection combines summary, fact text and original
evidence. The index retains archived rows for ranking compatibility; search
filters them out. Receipts keep a request fingerprint and the original result.

History grows with edits. The preview does not infer summaries or dependencies
from old prose. It does not yet support v3 near-duplicate prompts, all metadata
edits, recent/overview tools, or Markdown and tar imports. Keep v3 available
for legacy transfers.

## Milestone 3: task context

Use `brain_context` to find evidence for a task on a migrated store. It works
in both read-only and write modes. `brain_search` retains v3 ranking for
keyword lookup and compatibility checks.

```json
{"name":"brain_context","arguments":{"task":"vpn routing failure","project":"atlas","k":3,"budgetTokens":1500}}
```

`matches` contains at most `k` distinct current records (default 5, range
1–10). Each can include a matching fact and its zero-based index, a summary,
or a labeled excerpt. `detailOmitted` means the client should fetch the ID
before acting. `omitted` counts additional eligible records beyond the limit
or budget. An empty list with zero omitted means no qualifying evidence.

### Scope, ranking and age

- `project` limits evidence to an exact slug, including each step in a
  replacement chain. Omit it for global search. `includeOtherProjects: true`
  opts into additional results labeled `scope: "other"` after local results.
  These filters guide retrieval; the local database remains a single trust domain.
- Use distinctive terms (up to 64). FTS5 must match both terms of a two-term
  request, otherwise at least half the terms rounded up. Complete matches
  precede partial matches. Within each group, prefer recently verified
  records, then unverified records, then records due for review. BM25 ranks
  peers. `recent` or `latest` prioritizes edit time within the group. For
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

Choose one selector. `factKind` matches exactly and preserves order. An
unmatched selector returns an empty facts array. `section` matches a unique
hash-prefixed heading by text, ignoring case, and includes its subsections.
The scanner skips indented code and fenced examples with backticks or tildes.
Missing and ambiguous headings return errors. Excerpts preserve the original
line endings. If `truncated` is true, fetch more before using a partial command.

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
(`uv` downloads `tiktoken` and its vocabulary on first use). Only synthetic
data goes to the optional counter.

With `--corpus`, historical context metrics are reported separately from
the search parity gate. The historical labels measure retrieval. Check the
age and applicability of advice separately.

## Proposed milestone 4: quality and cutover

Keep the original compatibility suite. Add reviewed cases for current setup,
obsolete advice, project ambiguity, recent work, unknown topics and multi-step
fixes. Measure whether the answer contains the necessary facts, how often
stale guidance leaks through, calls per task and total response tokens. Aim
for at least 50% fewer tokens on representative tasks with no loss of required
facts. A smaller search response alone does not satisfy that target.

Before switching clients, exercise all existing MCP operations, backup and
restore, and concurrent agents. Pause writes for a final fresh migration,
verify it, and keep the original binary and DB together. Require explicit
approval for cutover. If v4 has accepted writes, reconcile those changes
before restoring v3 service.
