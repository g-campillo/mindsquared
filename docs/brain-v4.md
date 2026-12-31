# Brain v4: agent retrieval in Blood

## Milestone 1: read-only search

The preview implements `brain_search` over MCP stdio. It requires an explicit
path to a trusted database and opens it read-only by default. Schema v1
supports search only. [Milestone 2](#milestone-2-storage-and-safe-writes)
adds a separate v4 store with opt-in writes. The installed Bun service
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

## Proposed next milestones

### 3. Retrieve only the needed detail

Extend `brain_get` to select individual facts and bound excerpts. Until a record
has reviewed facts, expose the original text and clearly label any excerpt.
Use headings as boundaries only outside fenced code. Preserve references and
warn about supersession even in the shortest response. Expose verification
time separately from edit time. Favor verified, applicable records; retain
history on explicit request.

Build `brain_context` around a task, optional project and response budget.
Rank project matches first where appropriate, label cross-project evidence,
deduplicate by memory ID, and indicate what was omitted. Keep exact filters
strict. Provide structured results for clients that consume them, and check
whether clients inject both text and structured data into model context.

### 4. Quality and cutover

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
