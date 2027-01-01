# Brain internals

The root `package.blood` pins Blood 0.0.30 and declares the MCP, stdio and
regex packages. Commit `package.lock` with dependency changes. `src/main.blood`
dispatches CLI commands and runs the MCP stdio loop. `src/sqlite.c` handles
SQLite pointers, buffer lifetimes and file publication. The schema, queries,
ranking, writes and command handlers live in Blood.

## Verification

Run these commands sequentially from the repository root. Concurrent compiler
invocations can contend for the same Blood build cache.

```sh
blood --frozen check
blood --frozen lint
blood --frozen test
cc -Wall -Wextra -Werror -fsyntax-only src/sqlite.c
blood --frozen build -o brain
./brain --help
```

Tests use temporary SQLite files, in-memory stores and captured stdio. They
exercise the MCP handshake and all seven tools, read-only access, review
fingerprints, rollback, snapshots, FTS, ranking and revision history.
Keep real notes, review manifests, labels and transcripts outside the checkout.

## CLI

Pass the database path explicitly. `brain DB` or `brain mcp DB` starts a
read-only MCP server; `brain --write DB` adds save and update. Only
`init`, `migrate`, `migrate-reviewed`, `backup` and `restore` create files
at new database paths. For installation and client registration see the
[quickstart](../README.md#quickstart).

```sh
brain doctor "$DB"
brain overview "$DB"
brain recent "$DB" 5
brain search "$DB" -q 'vpn routing' -k 3
brain get "$DB" 42 facts
brain review "$DB" 0
echo '{"project":"atlas","task":"vpn routing","detail":"facts"}' | brain context "$DB"
```

`review` lists up to 25 active records missing summaries or due for review,
in ascending ID order. Pass the last ID as the
next cursor. `context`, `check-save`, `save` and `edit` accept a single
JSON object on stdin (up to 8 MiB). Use the corresponding MCP arguments.
`check-save` previews the duplicate decision without writing. `config`
prints an `mcpServers` entry to stdout and leaves client files untouched.

## Writes and history

`brain_save` requires a unique `operationId`, title and summary. Add ordered
facts for procedures, `body` for verbatim evidence and `dependsOn` for
explicit references to existing notes. Example:

```json
{
  "operationId": "atlas-vpn-2026-01",
  "project": "atlas",
  "title": "VPN routing fails after reconnect",
  "summary": "Refresh the stale route after reconnecting.",
  "type": "troubleshooting",
  "facts": [
    {"kind": "symptom", "text": "The VPN connects but the internal host is unreachable."},
    {"kind": "verification", "text": "Confirm the host uses the VPN interface.", "source": "route table"}
  ]
}
```

`brain_update` requires `id`, `expectedRevision` and `operationId`. It can
replace title, summary, facts, dependencies, body, type, project, site, Jira
and tags. `append` adds evidence after any body replacement. Omitted fields
stay unchanged. Use `tags: []` to clear tags. Edits clear verification unless
`verify: true` confirms the new content. Send `archive: true` or
`restoreRevision: N` separately from edits. Restoring creates a new revision.
Superseded notes cannot be revived this way.

```json
{"operationId":"atlas-vpn-check-1","id":42,"expectedRevision":1,"verify":true}
```

After a transport failure, repeat the same ID and arguments to retrieve the
original receipt. A reused ID with different arguments fails. On a stale
revision, fetch the latest note and reconcile before retrying. To replace
contradictory advice, supply `"supersedes":{"id":42,"expectedRevision":2}`
to `brain_save`. The note, archive, replacement link, search index and
receipt commit together. If the replacement already exists, update the
old note with `archive: true` and `supersededBy` set to a different active ID.

### Duplicate handling

The transaction checks for a prior receipt, then active duplicates in the
same project and site, excluding the note being replaced. Identical content
and identical bodies of at least 80 characters get a separate check. A
bodyless save with identical summary and fact text (each at least 80
characters) also counts as a duplicate even if the title changed.

For up to 12 FTS candidates, Brain requires title Jaccard similarity of at
least 0.25 and overlapping evidence. It weights title similarity at 60%
and word containment across summary, facts and body at 40%. A score from
0.35 to below 0.55 yields a `possiblyRelated` ID and revision on a
**successful** receipt. At 0.55 or above, the save fails. Summary-only
saves of at least 64 characters also use summary terms. With at least six
distinct terms, summary Jaccard similarity of 0.65 can trigger a hint.

Inspect the ID and revision in a duplicate error before updating, superseding
or using `force: true` for a separate finding. Refusals leave no receipt.

### SQLite storage

`note` stores the current revision. A trigger copies it to `history` only
when it changes. The `revision` view combines both. Hard deletes are blocked.
`fact` and `relation` expose ordered facts, dependencies and supersession.
The FTS5 projection combines summary, fact text and original evidence.
Materialized `fact_text` keeps `json_each` out of the external content view
for compatibility with macOS SQLite. Archived rows stay indexed so old terms
can lead to their replacements. Receipts store a request fingerprint and
the original result. History grows with edits.

`doctor` checks a private copy, including SQLite integrity, foreign keys,
revision continuity, required triggers, relationships, fact projection and
the FTS5 external content check. Writable sessions enable WAL. Snapshots
use SQLite's backup API and a private sibling file, then publish with a
hard link after validation. Use a local filesystem with hard link support.

## Task context

`brain_context` returns up to `k` distinct current records (default 5,
range 1–10). A match can include a fact and its zero-based index, summary
or excerpt. Use `detail: "facts"` for procedures. `detailOmitted` means
the client should fetch the ID before relying on incomplete evidence.
`omitted` counts additional eligible records beyond the limit or budget.

- `project` limits evidence to an exact slug, including each replacement
  hop. Omit it for global search. `includeOtherProjects: true` adds other
  projects after local results. Filters do not enforce access control.
- Use up to 64 distinctive terms. Two-term requests require both terms.
  For eight or more terms in a single exact project, require 40% coverage.
  Otherwise require half the terms. Round both thresholds up.
- Complete matches precede partial matches. Within each group, records due
  for review sort last by default. Complete matches prefer verification,
  then BM25. Partial matches prefer BM25, then verification. `recent` or
  `latest` prioritizes edit time within the group. For activity without
  keywords, use `task: "recent work"` with a project.
- `match: "replacement"` indicates a hit through archived evidence.
  Intermediate notes stay hidden.
- After 180 days from verification or, if unverified, the last edit,
  `freshness: "review"` withholds titles and advice. Inspect evidence and
  dates before relying on any record.

`brain_search` uses keyword matching with title, tag and body weights of
10, 5 and 1. All-term matches precede any-term matches. `compact: true`
omits snippets. `brain_recent` lists up to 50 active notes (default 10),
newest edit first. `brain_overview` returns counts by type and project,
active and archived totals, missing summaries, review counts and recent IDs.

### Selective reads

`brain_get` accepts `id`, optional `revision` and `detail`: `summary`
(default), `facts`, `excerpt` or `full`. Historical reads include current
status, `currentRevision` and `supersededBy`. Choose one selector:

```json
{"id":42,"revision":2,"factIndex":0}
```
```json
{"id":42,"factKind":"verification"}
```
```json
{"id":42,"section":"Recovery","budgetTokens":1200}
```
```json
{"id":42,"around":"resetRoute","budgetTokens":1450}
```

`factKind` matches exactly and preserves order. `section` matches a unique
hash-prefixed heading, ignoring case, and includes its subsections.
`around` finds the first literal match in the original body, ignoring
ASCII case. Check `truncated` before using a partial command. For other
reads, `related: true` adds outbound and inbound citations to active
notes, including across projects. Explicit dependencies remain separate.

`budgetTokens` accepts 128–16,384. Context and excerpts default to 2,048.
Each UTF-8 byte of result JSON, including escapes and metadata, costs one
unit. The MCP envelope and client formatting are outside this limit.
Oversized budgeted full or fact reads fail. For context, get, overview and
recent, `structured: true` returns `structuredContent` with an empty text
content array. The default is JSON text.

## Reviewed migration

Use `migrate` for a plain schema 1 copy. To add authored summaries and facts
to revision 1, review a frozen schema 1 snapshot. Keep one entry per active,
unsuperseded record as JSON Lines or a JSON array. Example private input:

```json
{"id":7,"summary":"Previous route procedure.","facts":[],"supersededBy":9,"reason":"Replaced by the reconnect procedure."}
{"id":9,"summary":"Refresh the route after reconnect.","facts":[{"kind":"verification","text":"Check the VPN interface."}]}
```

```sh
# Run in a private directory with unused output paths.
umask 077
set -C
brain bind-review "$SNAPSHOT" < reviews.jsonl > manifest.json
brain migrate-reviewed "$V3" "$DB" < manifest.json
brain doctor "$DB"
```

Binding fingerprints every original field and supplies `v3:ID` for missing
fact sources. Never bind old reviews to a newer snapshot. Import checks
fingerprints again on the staged copy. Changed, extra, missing or duplicate
targets abort publication. Replacements need a reason and a surviving
active target in the same project. Retirements create revision 2 and an
operation receipt. Keep the manifest for the reasons. Both commands accept
up to 16 MiB of UTF-8 input; preserve previously bound manifests as-is.

## Retrieval evaluation

Run against a frozen private store. The commands print aggregate ranks only.

```sh
brain eval "$DB" < golden.json
brain eval-context "$DB" < probes.jsonl
```

`eval` scores the first eight keyword hits against any expected ID.
Optional minimum recall gates make the command fail on regression.

```json
{"queries":[{"query":"vpn routing","expect":[9]}],"gate":{"recall@3":0.9,"recall@5":0.95}}
```

`eval-context` takes one `{"id":9,"task":"vpn routing"}` per line. It looks
up the target's project and passes only that scope and task to compact
retrieval (`k: 5`, `budgetTokens: 4096`). Both commands report recall at 1,
3 and 5, and mean reciprocal rank. These measure ranking, not answer quality.

## Cutover and rollback

1. Record the existing client commands and paths. Keep the old executable
   and a consistent backup. Test restore to an unused path and run `doctor`.
2. For a schema 2 database, reuse its path directly. Only migrate schema 1.
   Pause old writers before taking a final migration snapshot.
3. Test read-only first. Switch the clients together, enable `--write`
   where needed and reconnect sessions. Check the tool list and retrieval.
4. To roll back, pause writers and back up the latest state first. A prior
   compatible Blood executable can open schema 2. A schema 1 client requires
   its original database. Reconcile any later writes before changing stores.
