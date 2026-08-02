# second-brain lite — design

**Date:** 2026-07-31
**Status:** approved, ready for implementation planning
**Replaces:** `~/code/second-brain` (Postgres + pgvector in Docker, Ollama, 3 Claude Code hooks)

---

## 1. Why

The current brain works but costs far more than the problem justifies. It runs a
pgvector container (and therefore the Docker Desktop Linux VM), an Ollama server
holding an embedding model and a 4B generative model, three Claude Code hooks, a
tuned injection gate, and a chunk table — to serve **123 notes**.

The corpus is small, the query volume is low, and the consumer is a frontier
model that can do its own query expansion and reranking for free. Almost all of
the machinery is sized for a problem that does not exist here.

## 2. Goals

- One self-contained binary. No container, no daemon, no local model, no network.
- SQLite as the sole store, on local disk.
- Zero resident memory when not in use — the MCP server is spawned on demand and exits.
- Search that is accurate first and fast enough second (target: single-digit ms).
- Portable: export a bundle, import it on a new machine, ids intact.
- Retrieval quality validated by measurement, not assertion.

## 3. Non-goals

- **No GUI.** Not Electron, not a menubar app, not a local web UI. Notes are read
  and written through the MCP tools or the CLI.
- **No Claude Code hooks.** No `UserPromptSubmit`, no `PostToolUse`, no
  `SessionStart`. The brain is consulted when explicitly asked — either because
  the global `CLAUDE.md` says to, or because the prompt says to.
- **No injection gate.** `simFloor`, `zThreshold`, `maxInject` and the tuning
  that produced them exist only to decide what to inject unasked. That decision
  no longer happens.
- **No multi-machine sync.** Transfer is one-time migration. There is no merge
  logic, no conflict resolution, and no id-collision renumbering anywhere in the
  codebase.
- **No local AI model**, for embeddings or generation.

## 4. Decisions and their rationale

### 4.1 The grading metric changes from recall@1 to recall@5

The recorded Postgres baseline is `recall@1 0.867 · recall@3 1.000 · recall@5
1.000 · MRR 0.922`.

`recall@1` mattered because the hook injected exactly one note (`maxInject=1`), so
rank 1 was the entire product. With the hook deleted, an agent calls
`brain_search`, receives 8 results, and reads all of them — a correct note at
rank 4 is found as reliably as one at rank 1.

Four of the eleven baseline metrics (`gatePrecision`, `gateRecall`,
`notePrecision`, `falseInjections`) measure injection behaviour and are now
meaningless, as are the 6 negative-control queries that existed to catch a
mis-firing gate.

**The comparison is 26 positive queries on `recall@1/@3/@5` and `MRR`.**

### 4.2 The generative legs are redundant; the embeddings are the only real loss

HyDE, filter extraction, and reranking were run by a local 4B model because the
Postgres/Swift design had no access to a language model. The system now runs
entirely inside an agent loop:

- **Query expansion** — Claude rewrites its own query and searches again.
- **Reranking** — Claude reads all 8 results and picks.
- **Filter extraction** — Claude passes `project`/`type`/`site`/`tag` explicitly
  when it knows them, which beats a 4B model guessing.

Embeddings are not redundant: Claude cannot compute cosine similarity across the
corpus. Whether their loss matters is measured, not assumed (§12).

### 4.3 Two things a naive FTS5 port gets wrong

1. **FTS5 has no stopword removal.** Postgres's `plainto_tsquery` strips them
   silently. The golden queries are phrased as questions — *"how do I get a fresh
   entellitrak sandbox database provisioned"* — and an AND-match requiring
   `how`/`do`/`i`/`a`/`get` to appear matches nothing. Every query would collapse
   to the OR fallback and precision would crater. Fixed in §7.
2. **BM25 penalises long documents** (`b=0.75` length normalisation). The corpus
   averages ~8 chunks per note and some are much longer, so a thorough note can
   lose to a short one mentioning the terms in passing. Not fixed initially —
   measured, with a defined fallback (§12.3).

## 5. Architecture

One Bun-compiled binary, one SQLite file, nothing resident.

```
brain                              ~60MB single file, no native dependencies
$XDG_DATA_HOME/brain/notes.db      the corpus
  (falls back to ~/.local/share/brain/notes.db; override with $BRAIN_DB)
```

`bun:sqlite` ships inside the Bun runtime, so `bun build --compile` still
produces one self-contained file — no `node_modules`, no `.dylib`, no install
step beyond copying the binary.

### 5.1 Subcommands

```
brain mcp                    stdio MCP server — what Claude Code spawns, on demand
brain search -q "..." [-k N] debug query
brain get <id>               print a note
brain edit <id>              open in $EDITOR, write back on save
                             (edits the markdown+frontmatter form from §11.1,
                              reusing the export renderer and the import parser —
                              one representation, not a third one)
brain export [path.tar.gz]   portable bundle
                             defaults to ~/Downloads/brain-<YYYY-MM-DD>.tar.gz
brain export --markdown [dir]  loose .md files (defaults to ~/Downloads/brain-<YYYY-MM-DD>/)
brain import <path.tar.gz>   restore onto a fresh machine
brain import --from-markdown <dir>
brain install                register the MCP server with Claude Code (idempotent)
brain doctor                 health check
```

Removed: `hook`, `errhook`, `brief`, `reembed`, `stats`.

### 5.2 Modules

Seven files, each with one job. The `query.ts` split is the one that matters: it
is pure string→string, touches no database, and is where the subtle bugs live.

| file | job | depends on |
|---|---|---|
| `db.ts` | open, PRAGMAs, schema, `user_version` migrations | `bun:sqlite` |
| `query.ts` | text → FTS5 MATCH expression. **Pure.** | nothing |
| `search.ts` | run the match, rank, snippet | db, query |
| `notes.ts` | CRUD, near-duplicate, related notes, rendering | db, search |
| `transfer.ts` | export/import bundle, markdown | db, notes |
| `mcp.ts` | the six tool definitions | notes, search |
| `main.ts` | entrypoint + subcommand dispatch | all |

Target: ~700 lines shipping, down from ~2,700.

## 6. Schema

```sql
CREATE TABLE note (
  id            INTEGER PRIMARY KEY,      -- we assign it; preserved across export/import
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  type          TEXT NOT NULL DEFAULT 'session-summary',
  status        TEXT NOT NULL DEFAULT 'active',   -- 'active' | 'archived'
  project       TEXT,
  site          TEXT,
  jira          TEXT,
  source        TEXT,
  tags          TEXT NOT NULL DEFAULT '',  -- space-separated slugs
  superseded_by INTEGER REFERENCES note(id) DEFERRABLE INITIALLY DEFERRED,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX note_project_idx ON note(project);
CREATE INDEX note_type_idx    ON note(type);
CREATE INDEX note_updated_idx ON note(updated_at DESC);

CREATE VIRTUAL TABLE note_fts USING fts5(
  title, tags, body,
  content='note',
  content_rowid='id',
  tokenize='porter unicode61 remove_diacritics 2'
);

CREATE TRIGGER note_ai AFTER INSERT ON note BEGIN
  INSERT INTO note_fts(rowid, title, tags, body)
    VALUES (new.id, new.title, new.tags, new.body);
END;

CREATE TRIGGER note_ad AFTER DELETE ON note BEGIN
  INSERT INTO note_fts(note_fts, rowid, title, tags, body)
    VALUES ('delete', old.id, old.title, old.tags, old.body);
END;

CREATE TRIGGER note_au AFTER UPDATE ON note BEGIN
  INSERT INTO note_fts(note_fts, rowid, title, tags, body)
    VALUES ('delete', old.id, old.title, old.tags, old.body);
  INSERT INTO note_fts(rowid, title, tags, body)
    VALUES (new.id, new.title, new.tags, new.body);
END;
```

Note types — all twelve, copied verbatim from the current `NOTE_TYPES` in
`src/notes.ts`. Only eight appear in the corpus today; the other four are valid
and must stay in the enum or `brain_save` starts rejecting them:

```
troubleshooting   how-it-works   project-context   runbook
environment       decision       glossary          learning
snippet           contact        ticket-outcome    session-summary
```

### 6.1 Schema decisions

**`tags` is space-separated text, not JSON.** SQLite has no array type. JSON
would make FTS5 index `[`, `]` and `"` as content, and would require either a
second table or a generated column to filter on. Space-separated slugs index
natively and filter with a `LIKE` scan costing microseconds at this size. One
representation, no sync burden. The MCP tool still exposes `tags: string[]`; the
join/split happens at the app boundary. **Save rejects any tag containing a
space.**

**`content='note'` (external content), not contentless.** Body text is not
duplicated into the index, and `snippet()` still works — which is what replaces
the old `bestChunk` evidence. The cost is the three sync triggers above.

**`bm25(note_fts, 10.0, 5.0, 1.0)`** reproduces the Postgres `setweight(A/B/C)`
ordering: title outranks tags outranks body. FTS5's `bm25()` returns *negative*
scores where more negative is a better match, so ranking is `ORDER BY bm25(...)
ASC`.

**Migrations** are `PRAGMA user_version` plus an ordered list of steps. No
framework.

**Connection PRAGMAs:** `journal_mode=WAL`, `synchronous=NORMAL`,
`busy_timeout=5000`, `foreign_keys=ON`.

Dropped from the old schema: `chunk`, `recall_event`, the `vector` extension,
`tags_to_text()`, and the generated `tsvector` column.

## 7. Query preprocessing (`query.ts`)

Pure functions, no database, no I/O.

```
tokenize(text):
  lowercase
  split on /[^\p{L}\p{N}]+/u
  drop stopwords
  drop tokens shorter than 2 characters
  dedupe, preserving order

matchExpr(tokens, op):        // op is "AND" or "OR"
  tokens.map(t => `"${t.replace(/"/g, '""')}"`).join(` ${op} `)
```

**Every token is double-quoted.** This is the entire injection defense: quoted,
FTS5 treats a token as a literal string, so `AND`, `OR`, `NOT`, `NEAR`, `*` and
`^` appearing in prose can never be parsed as operators. Without it, a query
derived from a note titled *"…AND the three manifest.sql flags…"* is a syntax
error.

Stopwords are stripped from the **query only**. The index contains every word;
filtering happens at query construction time.

Stopwords are stripped for **both** the AND and OR legs — an OR over
`how|do|i|a` would match nearly the whole corpus and drown the signal.

### 7.1 Stopword list

```
a about all an and any are as at be been but by can could did do does for from
get had has have how i if in into is it its me my of on or our out over should
so some than that the their them then there these they this to up was we were
what when where which while who why will with would you your
```

This list is tunable: it is an input to the eval (§12), so a word that turns out
to carry signal in this corpus can be removed and the effect measured.

### 7.2 Edge cases

| input | behaviour |
|---|---|
| zero tokens after stripping | return "query too generic, add a distinctive term" |
| exactly one token | AND and OR are identical; run the AND leg only |
| token contains `"` | escaped by doubling, per FTS5 quoting rules |

## 8. Search (`search.ts`)

1. `tokens = tokenize(query)`; if empty, return the generic-query message.
2. **AND leg** — `note_fts MATCH <and-expr>`, joined to `note`, `status='active'`,
   plus optional filters, `ORDER BY bm25(note_fts, 10.0, 5.0, 1.0) ASC LIMIT k`.
3. **OR fallback** — if the AND leg returns zero rows and there is more than one
   token, run the same query with the OR expression.
4. **Evidence** — `snippet(note_fts, 2, '', '', '…', 32)` over the body column
   (column index 2: 0=title, 1=tags, 2=body), 32 tokens of context.

### 8.1 Filters

| filter | predicate |
|---|---|
| `type`, `project`, `site` | equality |
| `tag` | `(' ' \|\| note.tags \|\| ' ') LIKE ('% ' \|\| ? \|\| ' %')` |
| `after`, `before` | range on `updated_at` |

LLM filter *extraction* is deleted. Callers pass filters explicitly.

### 8.2 Result shape

Each hit carries: the note, its bm25 score, its 0-based rank, the snippet, and
`matchMode: "all" | "any"` indicating which leg produced it. `matchMode: "any"`
is surfaced in the MCP text output as a parenthetical, so Claude knows the match
was looser — mirroring how the current tool surfaces `keyword-only: Ollama
unreachable`.

### 8.3 Result count

Default `k` moves from **5 to 8** (min 1, max 25). Recall@5 is the acceptance
metric and the agent reads everything returned, so three extra candidates cost
roughly 250 tokens and buy real recall.

## 9. MCP tool surface

Six tools, same names as today.

| tool | change |
|---|---|
| `brain_search` | drop the `fast` parameter (no slow path remains); default `k` 5→8 |
| `brain_get` | unchanged; still returns inbound/outbound `[id N]` references |
| `brain_save` | unchanged surface; near-duplicate engine rebuilt (§10) |
| `brain_update` | unchanged, including `supersededBy` |
| `brain_recent` | unchanged |
| `brain_overview` | drop the embedding-coverage and chunk-count line |

`logRecall` and the `recall_event` table are removed.

### 9.1 Tool descriptions are part of the retrieval system

This is what replaces HyDE and reranking. `brain_search`'s description states, in
substance: *matching is keyword-based, so lead with distinctive terms —
identifiers, error strings, hostnames; if the first search misses, re-query with
synonyms rather than giving up.* Moving that instruction into the tool
description moves the semantic work to the side of the boundary where it is free.

## 10. Save and near-duplicate detection

Near-duplicate detection is the one feature whose engine was removed, so it is
rebuilt rather than ported.

BM25 scores are unbounded and corpus-relative, so there is no stable threshold to
compare them against; treating one as a similarity would drift as the corpus
grows. Two stages instead:

1. **FTS narrows.** Search the new note's title; take the top 10 candidates.
2. **Exact token overlap decides**, against those 10 only:

```
titleSim    = |A ∩ B| / |A ∪ B|        // Jaccard over title tokens
bodyOverlap = |A ∩ B| / min(|A|, |B|)  // containment over body tokens
score       = 0.6 · titleSim + 0.4 · bodyOverlap        // bounded [0, 1]
```

**Containment, not Jaccard, for the body:** "same finding, more detail" is a
superset, and Jaccard would score it *low* precisely in the case where the
"append to note N instead?" prompt is most wanted.

Both stages reuse `tokenize()` from `query.ts`, so "similar" means the same thing
to deduplication as it does to search.

### 10.1 Threshold calibration

The threshold is calibrated once against the real corpus, not guessed: compute
all pairwise scores across the 123 migrated notes, sort descending, and read the
distribution — choosing the value that flags the genuinely overlapping pairs and
nothing below them. A ~20-line one-off script; the chosen value and the reasoning
are recorded in a comment next to the constant.

### 10.2 Refusal behaviour

Unchanged from today. On a near-duplicate, `brain_save` refuses and returns the
three-way menu:

- same finding, more detail → `brain_update {id, append}`
- this contradicts it → `brain_save {force: true}`, then
  `brain_update {id, archive: true, supersededBy: <new id>}`
- genuinely separate → `brain_save {force: true}`

Supersession works exactly as it does now. New ids are assigned as `max(id) + 1`.

## 11. Transfer

### 11.1 Export

**Output defaults to `~/Downloads`.** Dumps are things you pick up and carry to
another machine or hand to a backup, so they land where downloads land. An
explicit path argument overrides it; nothing is ever written to `~/Downloads`
implicitly by any other command.

```
brain export                          -> ~/Downloads/brain-2026-07-31.tar.gz
brain export ~/Desktop/brain.tar.gz   -> explicit path wins
```

Bundle contents:

```
notes.db                                     VACUUM INTO snapshot
notes/0048-where-entellitrak-reads-license.md
notes/0133-rdo-records-silently-skipped.md
…
manifest.json                                {schemaVersion, noteCount, exportedAt}
```

`VACUUM INTO` rather than `cp`: atomic, WAL-consistent, and compacts on the way
out. Copying a live SQLite file is how you get a torn database.

If the target file already exists it is **not** overwritten — the name gains a
`-2`, `-3` suffix. Two exports on the same day should not silently destroy the
first one.

### 11.1.1 Markdown, in two forms

```
brain export --markdown        -> ~/Downloads/brain-2026-07-31/*.md
```

Markdown appears both **inside the bundle** and, on request, as a **loose
directory**, because those serve different purposes and one does not substitute
for the other:

- *Inside the bundle* it is a recovery path — if `notes.db` will not open,
  `import --from-markdown` reconstructs the corpus from the same artifact you
  already carried over.
- *As a loose directory* it is greppable and git-able. Markdown sealed in a
  tarball is neither, which is the whole reason the loose form exists.

Both forms are byte-identical per note. Files carry **full YAML frontmatter** —
`id`, `type`, `status`, `project`, `site`, `jira`, `source`, `tags`,
`created_at`, `updated_at`, `superseded_by` — so they round-trip rather than
merely being readable. That is what makes them insurance rather than decoration.

**Body text is written verbatim; `[id N]` references are not rewritten.** The
current `export.ts` rewrites them into `[[wiki-links]]` so the directory forms a
navigable Obsidian graph. That is deliberately dropped: a rewritten body does
not round-trip, and re-importing one would leave every cross-reference as a
wiki-link that `refIds()` cannot parse — silently destroying the reference graph
in the exact scenario the markdown exists to survive. Round-trip fidelity wins;
the Obsidian graph is the cost.

### 11.2 Import

```
brain import bundle.tar.gz
brain import --from-markdown ~/…/notes      # the .db is gone or corrupt
```

- Refuses if `manifest.schemaVersion` exceeds what the binary knows.
- Refuses if the live database already contains notes, unless `--force`.
- `--force` backs the existing database up to `notes.db.bak-<timestamp>` first.
- On success: move into place, run migrations, rebuild the index with
  `INSERT INTO note_fts(note_fts) VALUES('rebuild')`.
- Verify: note count matches the manifest, plus `PRAGMA integrity_check`.

**Forward references are handled by the schema, not by load order.**
`superseded_by` is a self-referencing foreign key and `foreign_keys=ON`, so with
an ordinary `REFERENCES` clause, inserting notes in id order fails whenever a
note is superseded by a *higher* id — which is the normal case, since the
replacement is written after the note it replaces. Verified: SQLite 3.51 rejects
it with `FOREIGN KEY constraint failed`.

Declaring the column `DEFERRABLE INITIALLY DEFERRED` (§6) defers the check to
`COMMIT`, so any bulk load may insert in any order provided it runs **inside a
single transaction**. Also verified. This replaces what would otherwise be a
two-pass insert duplicated across `import`, `--from-markdown`, and the Postgres
migration. The only requirement it imposes: those three paths must each wrap
their inserts in one transaction.

### 11.3 One-time migration from Postgres

`scripts/migrate-from-pg.ts`, run the last time Docker comes up:

1. Read `note` from the running Postgres.
2. Insert into SQLite preserving `id`, `created_at`, `updated_at`, `status`,
   `superseded_by`; join the `tags` array with spaces. Two-pass, per §11.2.
3. `chunk` and `recall_event` have no counterpart and are not migrated.
4. **Verify:** note count = 123; every id appearing in a `golden.json` `expect`
   array exists; **no tag contains a space** — fail loudly listing offenders
   rather than silently mangling them.
5. Run the eval (§12).

`~/code/second-brain` stays untouched until the eval passes. `docker compose down
-v` and deleting the Ollama models are the **last** steps, not the first.

## 12. Testing and the acceptance gate

### 12.1 Layers

1. **Pure unit — `query.ts`, no database.** Stopword removal, tokenization,
   quoting. Adversarial inputs: `AND`, `OR`, `NOT`, `NEAR`, `*`, `^`, a bare `"`,
   `entellitrak.license.file`, an empty string, a stopwords-only string.
2. **Integration — `:memory:` SQLite.** That the triggers actually fire on
   insert, update, and delete (a stale FTS index is the classic silent failure
   here); tag filtering; supersession; `[id N]` reference parsing; near-duplicate
   scores against fixture pairs.
3. **Round-trip.** export → import into a fresh database → assert ids, tags,
   timestamps and body bytes are byte-identical. Same for `--from-markdown`.
   This is the test that protects the data.
4. **Eval.** The acceptance gate, below.

Port from `src/brain.test.ts` whatever still applies.

### 12.2 The acceptance gate

26 positive golden queries against the migrated 123-note corpus, reporting
`recall@1`, `recall@3`, `recall@5` and `MRR` against the recorded Postgres
baseline.

> **Ship BM25-only if `recall@5 ≥ 0.95` and `recall@3 ≥ 0.90`.**

`eval/score.ts` drops its gate metrics and its `gate()` import. With no embedding
call per query the full run goes from ~30s to milliseconds — fast enough to run
on every change rather than on demand.

### 12.3 If the gate fails

An ordered ladder, each step additive rather than a rewrite. The schema and query
path are shared, so nothing here is a redo:

1. **Tune what exists.** bm25 column weights, the stopword list, the OR-fallback
   condition. Free — the eval already measures all three.
2. **Chunk-level FTS5.** Keep `chunk()` from the old `embed.ts` (a pure function,
   ~35 lines, no model involved), index each chunk as an FTS row, and score a
   note by its best chunk — exactly what the old vector leg did with `DISTINCT
   ON`. This neutralises BM25 length normalisation (§4.3, item 2). Cost: a second
   table, chunk regeneration on update, `max()` aggregation. ~80 lines.
3. **Hybrid with a remote embedding API.** Only if 1 and 2 both miss. Adds an API
   key, a network hop per search, and offline degradation. Requires the numbers
   to force it.

### 12.4 Known limitation of the golden set

The expected ids in `eval/golden.json` top out around 64, but the corpus is now
123 notes — the labelled queries cover the older half. Both engines are graded on
the same corpus, so the **comparison is sound**, but the absolute numbers are
optimistic about performance on newer notes. Flagged, not fixed; regenerating
labels is a separate project.

## 13. Failure modes

| condition | behaviour |
|---|---|
| database file missing | created and migrated on first run — no install step |
| two `brain mcp` processes at once | WAL + `busy_timeout=5000`; readers never block |
| FTS5 operator inside query text | impossible — every token is quoted (§7) |
| query is entirely stopwords | "query too generic, add a distinctive term" |
| AND leg finds nothing | OR fallback, flagged as `matchMode: "any"` in the output |
| schema version newer than the binary | refuse to open, with a clear message |
| import over a populated database | refuse unless `--force`; `--force` backs up first |
| tag containing a space on save | reject with the offending tag named |
| corrupt database | `brain doctor` runs `integrity_check` and the FTS `integrity-check`; recovery is `import --from-markdown` |
| anything written to stdout during `brain mcp` | forbidden — corrupts the JSON-RPC stream. Every diagnostic goes to stderr. |

Absent entirely: Ollama-unreachable, Postgres-connection, keyword-only
degradation, container health. `search.ts` loses its whole `EmbedUnavailable`
try/catch.

## 14. Build sequence

1. `db.ts` + schema + migrations; `brain doctor` proves it opens.
2. `query.ts` + its pure unit tests. No database needed.
3. `search.ts` + integration tests on `:memory:`.
4. `scripts/migrate-from-pg.ts`; migrate the 123 notes; run the verification.
5. Port the eval harness; **run the acceptance gate (§12.2)**.
6. Branch on the result: pass → continue; fail → §12.3 ladder.
7. `notes.ts` (CRUD, related notes, supersession), then near-duplicate
   calibration (§10.1).
8. `mcp.ts` + `main.ts`; `brain install`; connect to Claude Code and use it.
9. `transfer.ts` + the round-trip test.
10. Add the "search the brain" line to the global `CLAUDE.md`.
11. Only now: `docker compose down -v`, delete the pgvector volume, remove the
    Ollama models, archive `~/code/second-brain`.

Step 5 is the decision point. Steps 1–4 are prerequisites for it, and nothing
after step 6 is worth building until the retrieval question is settled.

## 15. Open items

None blocking. Two things are deliberately deferred to measurement rather than
decided here: the near-duplicate threshold (§10.1, calibrated during step 7) and
whether BM25-only suffices (§12.2, decided at step 5).
