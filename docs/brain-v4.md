# Brain v4: agent retrieval in Blood

## Milestone 1: read-only search

The preview implements `brain_search` over MCP stdio. It requires an explicit
path to a trusted schema-v1 snapshot. It has no default database, write tools,
installer or migrations. The installed Bun service continues to own writes.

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

The first verification uses synthetic data only. `--corpus` also opens
`BRAIN_DB` (or the usual Brain path) read-only and uses `VACUUM INTO` to
capture committed changes, including those in the WAL. Both implementations
read the same private temporary snapshot. The harness removes it on exit
through `finally`. Keep snapshots out of version control.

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
This keeps FTS5, the existing tokenizer, and the option to use `VACUUM INTO`
for backups. The compiler and first-party dependencies are pinned; the host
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

## Proposed next milestones

### 2. Lossless storage and safe writes

Build a **separate** v4 database from a consistent snapshot. Preserve stable
IDs, timestamps, projects, tags, status, references, source, and the complete
original body as the first revision. Never reuse an ID. Validate the import
before enabling writes: compare every field, record count, archive link and
body byte sequence; run SQLite and external-content FTS integrity checks;
restore a backup into another empty directory and repeat the checks.

| Record | Responsibility |
| --- | --- |
| Memory | ID, title, type, scope, status, current revision and verification time |
| Revision | Immutable content and metadata, source and creation time |
| Fact | Revision, stable order, kind, verbatim text and optional provenance |
| Relation | Typed edges, including `supersedes` and `depends_on` |
| Search index | Rebuildable FTS5 projection of active content |

New writes accept a brief finding and optional ordered facts. For a fix,
these might be symptom, cause, command, verification and rollback. Keep code
and exact errors verbatim. Allow unstructured evidence. Agents supply summaries
at write time. Never require an inference service. Preserve legacy Markdown
as evidence, and make Markdown generation an explicit export option. Back up
the SQLite snapshot and manifest once per bundle. Keep legacy import support.

Use SQLite-assigned IDs, write transactions and expected revisions. A retry
with the same operation ID must return the original outcome. Save the new
revision, update the search projection and link superseded records atomically.
Test concurrent appends, stale edits, retries, failed transactions and rollback.

### 3. Retrieve only the needed detail

Add `brain_get` with summary, selected facts and full evidence. Until a record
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
