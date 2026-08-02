# second-brain lite Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Docker + pgvector + Ollama second-brain with a single Bun-compiled binary over SQLite FTS5, exposing the same six MCP tools with no services, no local models, and no Claude Code hooks.

**Architecture:** One binary, one SQLite file, nothing resident. Claude Code spawns `brain mcp` over stdio on demand; it opens `~/.local/share/brain/notes.db`, answers, and exits. Retrieval is FTS5/BM25 with an AND leg and an OR fallback, weighted title > tags > body. The semantic work that a local 4B model used to do (query expansion, reranking) moves to the calling agent, which is already a frontier model.

**Tech Stack:** Bun 1.3.14+ (`bun:sqlite`, `bun:test`, `bun build --compile`), SQLite 3.51 with FTS5, `@modelcontextprotocol/sdk`, `zod`, `yaml`. No native modules.

**Spec:** `docs/superpowers/specs/2026-07-31-second-brain-lite-design.md`

**Code location:** `~/code/brain` (new git repo). `~/code/second-brain` is left untouched until Task 11.

## Global Constraints

- **Bun ≥ 1.3.14, SQLite ≥ 3.51.** Both verified to provide FTS5 with the `porter unicode61 remove_diacritics 2` tokenizer, `snippet()`, `bm25()`, `VACUUM INTO`, and deferred foreign keys.
- **No native modules.** Everything must survive `bun build --compile` into one file. `bun:sqlite` is built into the runtime.
- **No network calls, no local model, no container, no Claude Code hook** anywhere in the shipping binary.
- **`bm25()` returns negative scores; more negative is a better match.** Every ranking is `ORDER BY score ASC`.
- **Every FTS5 query token is double-quoted.** Unquoted `AND` is a syntax error (verified), and unquoted user text can inject FTS5 operators.
- **All bulk inserts run inside a single transaction.** `superseded_by` is `DEFERRABLE INITIALLY DEFERRED`, so forward references are legal only until `COMMIT`.
- **Note ids are never reassigned, and NO CODE PATH MAY HARD-DELETE A NOTE.** The
  corpus cross-references itself as `[id 41]`, and `nextId` is `MAX(id)+1`, so
  deleting the highest-id note frees that id for reuse and silently re-points
  every existing reference at new content. Archive (status change) keeps the row
  and therefore reserves the id. Adding a delete path requires replacing `nextId`
  with a persisted high-water mark first.
- **During `brain mcp`, stdout belongs to JSON-RPC.** Every diagnostic goes to stderr.
- **Markdown bodies are written verbatim.** No `# title` heading is prepended and `[id N]` references are not rewritten — both would break round-tripping.
- **Note types are all twelve** from the spec §6: `troubleshooting`, `how-it-works`, `project-context`, `runbook`, `environment`, `decision`, `glossary`, `learning`, `snippet`, `contact`, `ticket-outcome`, `session-summary`.

## File Structure

| file | responsibility |
|---|---|
| `src/types.ts` | shared types + `NOTE_TYPES`. No imports. |
| `src/db.ts` | open, PRAGMAs, schema, `user_version` migrations, `rowToNote` |
| `src/query.ts` | text → FTS5 MATCH expression. Pure, no imports. |
| `src/search.ts` | run the match, rank, snippet |
| `src/notes.ts` | CRUD, rendering, near-duplicate, related notes |
| `src/transfer.ts` | export/import bundle and markdown |
| `src/mcp.ts` | the six MCP tool definitions |
| `src/main.ts` | entrypoint + subcommand dispatch |
| `scripts/migrate-from-pg.ts` | one-time Postgres → SQLite migration |
| `scripts/calibrate-dup.ts` | one-time near-duplicate threshold calibration |
| `eval/score.ts` | metrics |
| `eval/run.ts` | the acceptance gate |
| `eval/golden.json` | 30 positive queries + recorded baseline |

Dependency direction is strictly one-way: `types` ← `db` ← `query`/`search` ← `notes` ← `transfer`/`mcp` ← `main`. No cycles.

**Task 5 is the decision point.** Tasks 1–4 exist to reach it. Do not start Task 6 until the gate in Task 5 has passed or the §12.3 ladder has been applied.

---

### Task 1: Project scaffold, schema, and migrations

**Files:**
- Create: `~/code/brain/package.json`
- Create: `~/code/brain/tsconfig.json`
- Create: `~/code/brain/.gitignore`
- Create: `~/code/brain/src/types.ts`
- Create: `~/code/brain/src/db.ts`
- Test: `~/code/brain/test/db.test.ts`

**Interfaces:**
- Consumes: nothing (first task)
- Produces:
  - `NOTE_TYPES: readonly string[]`, `type Note`, `type Filters`, `type Hit`, `type SearchResult`
  - `SCHEMA_VERSION: number`
  - `dbPath(): string`
  - `openDb(path?: string): Database`
  - `rowToNote(row: any): Note`

- [ ] **Step 1: Create the project skeleton**

```bash
mkdir -p ~/code/brain/{src,test,scripts,eval}
cd ~/code/brain
git init
bun add @modelcontextprotocol/sdk zod yaml
bun add -d @types/bun
```

Write `package.json` (merge with what `bun add` generated — keep its dependency versions):

```json
{
  "name": "brain",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "bun test",
    "eval": "bun run eval/run.ts",
    "build": "bun build --compile --minify src/main.ts --outfile brain"
  }
}
```

Write `tsconfig.json`:

```json
{
  "compilerOptions": {
    // DOM is required, not cosmetic: @modelcontextprotocol/sdk's transport.d.ts
    // references HeadersInit, which lives in the DOM lib. Without it,
    // `tsc --noEmit` fails inside node_modules from Task 8 onward. Bun
    // implements fetch/Headers as web standards, so DOM is their correct home.
    // Use a real JSONC comment, NOT a "//" key — inside compilerOptions tsc
    // validates option names and rejects a fake key with TS5023.
    "lib": ["ESNext", "DOM"],
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "allowImportingTsExtensions": true,
    "strict": true,
    "noEmit": true,
    "types": ["bun-types"]
  }
}
```

Write `.gitignore`:

```
node_modules/
brain
*.db
*.db-wal
*.db-shm
```

- [ ] **Step 2: Write `src/types.ts`**

This file has no logic and no tests of its own — it is consumed by every later task.

```typescript
/** All twelve valid note types. Only eight appear in the corpus today; the
 *  other four are still valid input and must not be dropped from the enum. */
export const NOTE_TYPES = [
  "troubleshooting",
  "how-it-works",
  "project-context",
  "runbook",
  "environment",
  "decision",
  "glossary",
  "learning",
  "snippet",
  "contact",
  "ticket-outcome",
  "session-summary",
] as const;

export type NoteType = (typeof NOTE_TYPES)[number];

export type Note = {
  id: number;
  title: string;
  body: string;
  type: string;
  status: "active" | "archived";
  project: string | null;
  site: string | null;
  jira: string | null;
  source: string | null;
  /** App-level array. Stored as a space-separated TEXT column. */
  tags: string[];
  superseded_by: number | null;
  created_at: string;
  updated_at: string;
};

export type Filters = {
  type?: string;
  project?: string;
  site?: string;
  tag?: string;
  after?: string;
  before?: string;
};

export type Hit = {
  note: Note;
  /** bm25: negative, and more negative is better. */
  score: number;
  /** 0-based position in the returned list. */
  rank: number;
  snippet: string;
};

/** `matchMode` is a property of the query, not of an individual hit, so it
 *  lives here rather than being copied onto every Hit.
 *  "all" = the AND leg matched. "any" = only the OR fallback matched.
 *  "none" = nothing matched, or the query reduced to zero tokens. */
export type SearchResult = {
  hits: Hit[];
  matchMode: "all" | "any" | "none";
  /** How many of `hits` came from the AND leg, i.e. contained every query term.
   *  The remainder were backfilled from the OR leg and matched only some. */
  fullMatchCount: number;
  message?: string;
};
```

- [ ] **Step 3: Write the failing test**

Create `test/db.test.ts`:

```typescript
import { test, expect } from "bun:test";
import { openDb, migrate, rowToNote, SCHEMA_VERSION } from "../src/db.ts";

test("schema applies and reports its version", () => {
  const db = openDb(":memory:");
  const { user_version } = db.query("PRAGMA user_version").get() as any;
  expect(user_version).toBe(SCHEMA_VERSION);
});

test("migrate is idempotent", () => {
  const db = openDb(":memory:");
  const before = db.query("SELECT count(*) c FROM sqlite_master").get() as any;
  migrate(db); // re-running must not throw or duplicate objects
  const after = db.query("SELECT count(*) c FROM sqlite_master").get() as any;
  expect(after.c).toBe(before.c);
});

test("insert trigger populates the FTS index", () => {
  const db = openDb(":memory:");
  db.run("INSERT INTO note (id,title,body,tags) VALUES (1,'License path','read from config','etk')");
  const rows = db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"license"'`).all();
  expect(rows).toHaveLength(1);
});

test("update trigger reindexes, so the old term stops matching", () => {
  const db = openDb(":memory:");
  db.run("INSERT INTO note (id,title,body) VALUES (1,'License path','read from config')");
  db.run("UPDATE note SET title='Unrelated', body='nothing' WHERE id=1");
  const rows = db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"license"'`).all();
  expect(rows).toHaveLength(0);
});

test("delete trigger removes the row from the index", () => {
  const db = openDb(":memory:");
  db.run("INSERT INTO note (id,title,body) VALUES (1,'License path','read from config')");
  db.run("DELETE FROM note WHERE id=1");
  const rows = db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"license"'`).all();
  expect(rows).toHaveLength(0);
});

test("superseded_by accepts a forward reference inside one transaction", () => {
  const db = openDb(":memory:");
  const tx = db.transaction(() => {
    db.run("INSERT INTO note (id,title,body,superseded_by) VALUES (90,'old','x',95)");
    db.run("INSERT INTO note (id,title,body) VALUES (95,'new','y')");
  });
  expect(() => tx()).not.toThrow();
});

test("a database from the future is refused rather than opened", () => {
  const db = openDb(":memory:");
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  expect(() => migrate(db)).toThrow(/newer than this brain/);
});

test("rowToNote splits tags and normalises nulls", () => {
  const n = rowToNote({
    id: 1, title: "t", body: "b", type: "learning", status: "active",
    project: null, site: null, jira: null, source: null,
    tags: "vpn okta", superseded_by: null,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  });
  expect(n.tags).toEqual(["vpn", "okta"]);
});

test("rowToNote yields an empty array for empty tags", () => {
  const n = rowToNote({ id: 1, title: "t", body: "b", tags: "" } as any);
  expect(n.tags).toEqual([]);
});
```

- [ ] **Step 4: Run the test to verify it fails**

Run: `cd ~/code/brain && bun test test/db.test.ts`
Expected: FAIL — `Cannot find module '../src/db.ts'`

- [ ] **Step 5: Write `src/db.ts`**

```typescript
import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { mkdirSync } from "node:fs";
import type { Note } from "./types.ts";

export const SCHEMA_VERSION = 1;

/** Where the corpus lives. $BRAIN_DB wins, then $XDG_DATA_HOME, then the default. */
export function dbPath(): string {
  if (process.env.BRAIN_DB) return process.env.BRAIN_DB;
  const base = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(base, "brain", "notes.db");
}

const SCHEMA_V1 = `
CREATE TABLE note (
  id            INTEGER PRIMARY KEY,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  type          TEXT NOT NULL DEFAULT 'session-summary',
  status        TEXT NOT NULL DEFAULT 'active',
  project       TEXT,
  site          TEXT,
  jira          TEXT,
  source        TEXT,
  tags          TEXT NOT NULL DEFAULT '',
  superseded_by INTEGER REFERENCES note(id) DEFERRABLE INITIALLY DEFERRED,
  -- strftime, not datetime(): datetime() yields "2026-07-31 22:35:43" while
  -- every app write uses toISOString() ("2026-07-31T22:35:43.260Z"). Space
  -- sorts before "T", so a DEFAULT-written row would sort as permanently
  -- oldest in every ORDER BY updated_at. One format everywhere.
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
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
`;

/** Applies any missing schema steps. Safe to call on an already-current db. */
export function migrate(db: Database): void {
  const { user_version: v } = db.query("PRAGMA user_version").get() as { user_version: number };
  if (v > SCHEMA_VERSION) {
    throw new Error(
      `database schema v${v} is newer than this brain (v${SCHEMA_VERSION}) — upgrade the binary`,
    );
  }
  if (v < 1) {
    db.transaction(() => {
      db.exec(SCHEMA_V1);
      db.exec(`PRAGMA user_version = 1`);
    })();
  }
}

export function openDb(path = dbPath()): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  // journal_mode cannot be set inside a transaction, so it goes first.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db);
  return db;
}

/** A raw row as SQLite returns it, mapped to the app-level Note shape. */
export function rowToNote(row: any): Note {
  return {
    id: Number(row.id),
    title: row.title,
    body: row.body,
    type: row.type,
    status: row.status,
    project: row.project ?? null,
    site: row.site ?? null,
    jira: row.jira ?? null,
    source: row.source ?? null,
    tags: String(row.tags ?? "").split(" ").filter(Boolean),
    superseded_by: row.superseded_by == null ? null : Number(row.superseded_by),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `cd ~/code/brain && bun test test/db.test.ts`
Expected: PASS, 9 tests

- [ ] **Step 7: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "feat: sqlite schema, fts5 index, and migrations"
```

---

### Task 2: Query preprocessing

**Files:**
- Create: `~/code/brain/src/query.ts`
- Test: `~/code/brain/test/query.test.ts`

**Interfaces:**
- Consumes: nothing — this module is pure and imports nothing.
- Produces:
  - `STOPWORDS: Set<string>`
  - `tokenize(text: string): string[]`
  - `matchExpr(tokens: string[], op: "AND" | "OR"): string`

- [ ] **Step 1: Write the failing test**

Create `test/query.test.ts`:

```typescript
import { test, expect } from "bun:test";
import { tokenize, matchExpr } from "../src/query.ts";

test("strips the question words that dominate real queries", () => {
  expect(tokenize("how do I get a fresh entellitrak sandbox database provisioned"))
    .toEqual(["fresh", "entellitrak", "sandbox", "database", "provisioned"]);
});

test("splits a dotted identifier into its parts", () => {
  expect(tokenize("entellitrak.license.file"))
    .toEqual(["entellitrak", "license", "file"]);
});

test("drops single-character tokens", () => {
  expect(tokenize("a b cd")).toEqual(["cd"]);
});

test("deduplicates while preserving first-seen order", () => {
  expect(tokenize("vpn dns vpn okta dns")).toEqual(["vpn", "dns", "okta"]);
});

test("returns nothing for an all-stopword query", () => {
  expect(tokenize("how do I do that")).toEqual([]);
});

test("returns nothing for an empty string", () => {
  expect(tokenize("")).toEqual([]);
});

test("keeps unicode letters and digits", () => {
  expect(tokenize("tun0 café")).toEqual(["tun0", "café"]);
});

test("does not split a decomposed letter at its own accent", () => {
  // NFD "ano-with-tilde" is a + n + combining-tilde + o. If the mark counts as a
  // separator the word splits into "an" (a stopword) and "o" (too short) and
  // disappears from the query entirely.
  const nfd = tokenize("a\u00f1o".normalize("NFD"));
  const nfc = tokenize("a\u00f1o".normalize("NFC"));
  expect(nfd).toHaveLength(1);
  expect(nfc).toHaveLength(1);
  // Both spellings of the same word must yield the same token.
  expect(nfd[0].normalize("NFC")).toBe(nfc[0].normalize("NFC"));
});

test("matchExpr refuses an empty token list instead of emitting invalid FTS5", () => {
  expect(() => matchExpr([], "AND")).toThrow(/empty token list/);
});

test("quotes every token so FTS5 operators cannot be injected", () => {
  expect(matchExpr(["and", "license"], "OR")).toBe('"and" OR "license"');
});

test("builds an AND expression", () => {
  expect(matchExpr(["vpn", "dns"], "AND")).toBe('"vpn" AND "dns"');
});

test("a single token needs no operator", () => {
  expect(matchExpr(["vpn"], "AND")).toBe('"vpn"');
});

test("escapes a double quote by doubling it", () => {
  // tokenize can never emit a quote, but matchExpr must not trust its caller.
  expect(matchExpr(['he"llo'], "AND")).toBe('"he""llo"');
});

test("FTS5 operator words survive tokenization as ordinary tokens", () => {
  // 'and' and 'or' are stopwords; 'not' and 'near' are not, and must be quoted.
  expect(matchExpr(tokenize("not near"), "AND")).toBe('"not" AND "near"');
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/code/brain && bun test test/query.test.ts`
Expected: FAIL — `Cannot find module '../src/query.ts'`

- [ ] **Step 3: Write `src/query.ts`**

```typescript
/**
 * Text -> FTS5 MATCH expression. Pure: no database, no I/O, no imports.
 *
 * Two separate defenses are at work here and they are not the same thing:
 *
 *   1. `tokenize` splits on everything that is not a letter or a digit, so a
 *      token can never contain a quote, a wildcard, or a parenthesis.
 *   2. `matchExpr` quotes every token, so a token whose TEXT happens to be an
 *      FTS5 operator (AND, OR, NOT, NEAR) is matched as a literal string
 *      instead of being parsed. Unquoted, `AND license` is a syntax error.
 */

/**
 * Stripped from the QUERY only — the index still contains every word.
 *
 * FTS5, unlike Postgres's plainto_tsquery, does no stopword removal of its own.
 * Without this list an AND-match over a question-shaped query like "how do I get
 * a fresh sandbox" requires `how`/`do`/`a`/`get` to appear and matches nothing,
 * so every query would fall through to the OR leg and precision would collapse.
 *
 * Applied to the OR leg as well: an OR over `how|do|a` matches nearly the whole
 * corpus and drowns the signal.
 *
 * This list is an input to the eval — a word that turns out to carry signal in
 * this corpus can be removed and the effect measured.
 */
export const STOPWORDS = new Set(
  `a about all an and any are as at be been but by can could did do does for from
   get had has have how i if in into is it its me my of on or our out over should
   so some than that the their them then there these they this to up was we were
   what when where which while who why will with would you your`
    .split(/\s+/)
    .filter(Boolean),
);

/**
 * Lowercase, split on non-alphanumerics, drop stopwords and 1-char tokens, dedupe.
 *
 * `\p{M}` (combining marks) is in the keep-set, not the separator set. Without
 * it a decomposed (NFD) letter splits at its own accent: "año" becomes
 * a + n + ◌̃ + o, tokenizes to nothing at all, and the word silently vanishes
 * from the query. Same class of bug turns "İstanbul" into "stanbul", because
 * JS toLowerCase maps U+0130 to i + U+0307.
 */
export function tokenize(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u)) {
    if (raw.length < 2) continue;
    if (STOPWORDS.has(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/**
 * Join tokens into an FTS5 MATCH expression, quoting each one.
 *
 * Throws on an empty token list rather than returning "": FTS5 rejects an empty
 * MATCH with a syntax error, so returning it would turn a caller's missing
 * guard into a crash at the database instead of a clear failure here. Callers
 * check `tokens.length === 0` first — see `search()`.
 */
export function matchExpr(tokens: string[], op: "AND" | "OR"): string {
  if (tokens.length === 0) {
    throw new Error("matchExpr: empty token list — caller must handle a query with no searchable terms");
  }
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(` ${op} `);
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd ~/code/brain && bun test test/query.test.ts`
Expected: PASS, 14 tests

- [ ] **Step 5: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "feat: query tokenization and FTS5 expression building"
```

---

### Task 3: Search

**Files:**
- Create: `~/code/brain/src/search.ts`
- Test: `~/code/brain/test/search.test.ts`

**Interfaces:**
- Consumes: `openDb`, `rowToNote` (Task 1); `tokenize`, `matchExpr` (Task 2); `Filters`, `SearchResult` (Task 1)
- Produces:
  - `K_DEFAULT: number` (value: `8`)
  - `search(db: Database, query: string, k?: number, filters?: Filters): SearchResult`

- [ ] **Step 1: Write the failing test**

Create `test/search.test.ts`:

```typescript
import { test, expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../src/db.ts";
import { search } from "../src/search.ts";

function seed(): Database {
  const db = openDb(":memory:");
  const ins = db.query(
    "INSERT INTO note (id,title,body,type,project,site,tags,status) VALUES (?,?,?,?,?,?,?,?)",
  );
  ins.run(1, "Where entellitrak reads the license file path from",
    "The license path comes from the entellitrak.license.file property, read once at boot.",
    "how-it-works", "etk-sandbox", "dev", "etk config", "active");
  ins.run(2, "RDO records silently skipped on EAB import",
    "The PAO Data Transfer Exclude list is read from the importing site.",
    "troubleshooting", "ra-tx-hhsc-dev", "prod", "etk import", "active");
  ins.run(3, "Okta login autofill breaking on the pi vpn",
    "Autofill fails because the resolver returns the corp address.",
    "troubleshooting", "vpn-split", "dev", "vpn okta", "active");
  ins.run(4, "Archived note about licenses",
    "This mentions license but is archived.",
    "learning", null, null, "", "archived");
  return db;
}

test("finds a note by distinctive terms", () => {
  const r = search(seed(), "entellitrak license file path");
  expect(r.matchMode).toBe("all");
  expect(r.hits[0].note.id).toBe(1);
});

test("ranks are 0-based and sequential", () => {
  const r = search(seed(), "read");
  expect(r.hits.map((h) => h.rank)).toEqual(r.hits.map((_, i) => i));
});

test("falls back to OR when the AND leg finds nothing", () => {
  const r = search(seed(), "entellitrak okta");
  expect(r.matchMode).toBe("any");
  expect(r.fullMatchCount).toBe(0);
  expect(r.hits.length).toBeGreaterThan(0);
});

test("backfills from the OR leg when the AND leg under-fills k", () => {
  // The AND leg matches note 1 alone; without backfill the other slots stay
  // empty and better partial matches are never even queried.
  const db = seed();
  // Shares exactly one of the four query terms ("license") but not all four,
  // so it joins the OR leg but never the AND leg — the case backfill exists for.
  // Without this row the base fixture has nothing for backfill to add and the
  // assertion below is unsatisfiable.
  db.run(
    "INSERT INTO note (id,title,body) VALUES (5,'Unrelated title','A note that happens to mention license in passing.')",
  );
  const r = search(db, "entellitrak license file path", 8);
  expect(r.fullMatchCount).toBe(1);
  expect(r.hits.length).toBeGreaterThan(1);
  // The full-term match keeps rank 0 — backfill only ever appends.
  expect(r.hits[0].note.id).toBe(1);
  expect(r.matchMode).toBe("all");
});

test("does not backfill when the AND leg already fills k", () => {
  const r = search(seed(), "read", 1);
  expect(r.hits).toHaveLength(1);
  expect(r.fullMatchCount).toBe(1);
});

test("backfill never duplicates a note already returned by the AND leg", () => {
  const db = seed();
  db.run("INSERT INTO note (id,title,body) VALUES (5,'Unrelated title','mentions license in passing')");
  const r = search(db, "entellitrak license file path", 8);
  const ids = r.hits.map((h) => h.note.id);
  expect(new Set(ids).size).toBe(ids.length);
});

test("excludes archived notes", () => {
  const r = search(seed(), "licenses archived");
  // Length assertion first: a bare .every() over an empty array passes
  // vacuously and would keep passing if the leg stopped matching entirely.
  expect(r.hits.length).toBeGreaterThan(0);
  expect(r.hits.every((h) => h.note.id !== 4)).toBe(true);
});

test("reports a generic query instead of matching everything", () => {
  const r = search(seed(), "how do I do that");
  expect(r.matchMode).toBe("none");
  expect(r.hits).toHaveLength(0);
  expect(r.message).toMatch(/too generic/);
});

test("returns none when nothing matches at all", () => {
  const r = search(seed(), "kubernetes helm chart");
  expect(r.matchMode).toBe("none");
  expect(r.hits).toHaveLength(0);
});

test("filters by project", () => {
  // "read" alone hits notes 1 and 2; the filter must narrow it to note 1 only.
  const r = search(seed(), "read", 8, { project: "etk-sandbox" });
  expect(r.hits.map((h) => h.note.id)).toEqual([1]);
});

test("filters by type", () => {
  const r = search(seed(), "read", 8, { type: "troubleshooting" });
  expect(r.hits.map((h) => h.note.id)).toEqual([2]);
});

test("a filter that eliminates everything returns nothing rather than ignoring itself", () => {
  const r = search(seed(), "read", 8, { project: "no-such-project" });
  expect(r.hits).toHaveLength(0);
});

test("filters by tag without matching a substring of another tag", () => {
  const db = seed();
  db.run("INSERT INTO note (id,title,body,tags) VALUES (5,'Other','vpn text','vpn-split')");
  const r = search(db, "vpn", 8, { tag: "vpn" });
  expect(r.hits.map((h) => h.note.id)).toEqual([3]);
});

test("respects k", () => {
  const r = search(seed(), "read license import okta", 1);
  expect(r.hits).toHaveLength(1);
});

test("returns a snippet drawn from the body, not the title", () => {
  const r = search(seed(), "entellitrak license");
  // Asserting only length > 0 would pass with the wrong snippet column index.
  // 'property' appears in the body and nowhere in the title.
  expect(r.hits[0].note.id).toBe(1);
  expect(r.hits[0].snippet).toContain("property");
});

test("filters by updated_at range", () => {
  const db = seed();
  db.run("UPDATE note SET updated_at='2020-01-01T00:00:00.000Z' WHERE id=1");
  db.run("UPDATE note SET updated_at='2030-01-01T00:00:00.000Z' WHERE id=2");
  expect(search(db, "read", 8, { after: "2025-01-01T00:00:00.000Z" }).hits.map((h) => h.note.id))
    .toEqual([2]);
  expect(search(db, "read", 8, { before: "2025-01-01T00:00:00.000Z" }).hits.map((h) => h.note.id))
    .toEqual([1]);
});

test("a tag filter cannot be used as a LIKE wildcard", () => {
  const db = seed();
  db.run("INSERT INTO note (id,title,body,tags) VALUES (6,'Underscore','vpn text','etk_import')");
  db.run("INSERT INTO note (id,title,body,tags) VALUES (7,'Decoy','vpn text','etkXimport')");
  // '_' is a single-character LIKE wildcard; unescaped it matches the decoy too.
  expect(search(db, "vpn", 8, { tag: "etk_import" }).hits.map((h) => h.note.id)).toEqual([6]);
  // '%' unescaped would match every tagged note.
  expect(search(db, "vpn", 8, { tag: "%" }).hits).toHaveLength(0);
});

test("a query containing an FTS5 operator does not throw", () => {
  expect(() => search(seed(), "NOT NEAR license AND OR *")).not.toThrow();
});

test("bm25 scores are ordered best-first (ascending, negative)", () => {
  const r = search(seed(), "license read import");
  const scores = r.hits.map((h) => h.score);
  expect(scores).toEqual([...scores].sort((a, b) => a - b));
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/code/brain && bun test test/search.test.ts`
Expected: FAIL — `Cannot find module '../src/search.ts'`

- [ ] **Step 3: Write `src/search.ts`**

```typescript
import type { Database } from "bun:sqlite";
import { rowToNote } from "./db.ts";
import { tokenize, matchExpr } from "./query.ts";
import type { Filters, SearchResult } from "./types.ts";

/**
 * Default result count. Higher than the old system's 5 on purpose: recall@5 is
 * the acceptance metric and the calling agent reads every result it is given,
 * so three extra candidates cost ~250 tokens and buy real recall.
 */
export const K_DEFAULT = 8;

/** bm25 column weights: title > tags > body, mirroring Postgres setweight(A/B/C). */
const WEIGHTS = "10.0, 5.0, 1.0";

function buildFilters(f: Filters): { sql: string; params: unknown[] } {
  const sql: string[] = [];
  const params: unknown[] = [];
  if (f.type) { sql.push("AND n.type = ?"); params.push(f.type); }
  if (f.project) { sql.push("AND n.project = ?"); params.push(f.project); }
  if (f.site) { sql.push("AND n.site = ?"); params.push(f.site); }
  // Padded on both sides so 'vpn' does not match the tag 'vpn-split'.
  // % and _ are LIKE metacharacters and must be escaped: unescaped, the tag
  // 'etk_import' also matches 'etkXimport', and the tag '%' matches every
  // tagged note in the corpus.
  if (f.tag) {
    sql.push("AND (' ' || n.tags || ' ') LIKE ? ESCAPE '\\'");
    params.push(`% ${f.tag.replace(/[%_\\]/g, "\\$&")} %`);
  }
  if (f.after) { sql.push("AND n.updated_at >= ?"); params.push(f.after); }
  if (f.before) { sql.push("AND n.updated_at <= ?"); params.push(f.before); }
  return { sql: sql.join("\n      "), params };
}

function runLeg(db: Database, expr: string, k: number, f: Filters): any[] {
  const { sql, params } = buildFilters(f);
  // Parameter order follows the order the ? placeholders appear in the SQL:
  // the MATCH expression, then each filter, then the LIMIT.
  return db
    .query(
      `SELECT n.*,
              bm25(note_fts, ${WEIGHTS}) AS score,
              snippet(note_fts, 2, '', '', '…', 32) AS snip
       FROM note_fts
       JOIN note n ON n.id = note_fts.rowid
       WHERE note_fts MATCH ?
         AND n.status = 'active'
      ${sql}
       ORDER BY score ASC
       LIMIT ?`,
    )
    .all(expr, ...(params as any[]), k);
}

/**
 * AND first for precision, OR only if AND found nothing — the same two-query
 * pattern the Postgres version used, and the Swift FTS5 version before it.
 */
export function search(
  db: Database,
  query: string,
  k: number = K_DEFAULT,
  filters: Filters = {},
): SearchResult {
  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return { hits: [], matchMode: "none", fullMatchCount: 0, message: "query too generic, add a distinctive term" };
  }

  const andRows = runLeg(db, matchExpr(tokens, "AND"), k, filters);

  // Backfill from the OR leg whenever the AND leg UNDER-FILLS k — not only when
  // it returns nothing.
  //
  // The Postgres engine could use all-or-nothing here because RRF fused these
  // keyword legs with a vector leg that always supplied ~50 candidates. With
  // embeddings gone nothing backfills, so an AND leg returning 1 row for k=8
  // leaves 7 slots empty and the better answer unqueried. Measured on the real
  // corpus: a six-term query AND-matched a single weaker note while the correct
  // answer sat at OR-rank 1 and was never retrieved.
  //
  // AND hits keep their ranks, so backfilling can only add candidates below
  // them — recall can rise, and no full-term match is ever displaced.
  const rows = [...andRows];
  if (andRows.length < k && tokens.length > 1) {
    const seen = new Set(andRows.map((r) => Number(r.id)));
    // Over-fetch by the number of AND hits: the OR leg re-returns every AND hit
    // (they match some terms too), and those are deduped away. Asking for only
    // k would leave backfill short by exactly andRows.length rows.
    for (const r of runLeg(db, matchExpr(tokens, "OR"), k + andRows.length, filters)) {
      if (rows.length >= k) break;
      if (seen.has(Number(r.id))) continue;
      seen.add(Number(r.id));
      rows.push(r);
    }
  }

  return {
    matchMode: rows.length === 0 ? "none" : andRows.length > 0 ? "all" : "any",
    fullMatchCount: andRows.length,
    hits: rows.map((r, i) => ({
      note: rowToNote(r),
      score: Number(r.score),
      rank: i,
      snippet: String(r.snip ?? ""),
    })),
  };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd ~/code/brain && bun test`
Expected: PASS — all three test files

- [ ] **Step 5: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "feat: FTS5 search with AND leg and OR fallback"
```

---

### Task 4: Migrate the 126 notes from Postgres

**Files:**
- Create: `~/code/brain/scripts/tags.ts`
- Test: `~/code/brain/test/tags.test.ts`
- Create: `~/code/brain/scripts/migrate-from-pg.ts`
- Create: `~/code/brain/scripts/verify-migration.ts`
- Creates: `~/Downloads/second-brain-pg-backup-<date>.sql` (independent backup)

**Interfaces:**
- Consumes: `openDb`, `rowToNote` (Task 1)
- Produces: a populated SQLite database at `$BRAIN_DB`, used by Tasks 5 and 7.

> **Data safety.** These 126 notes are the only copy of the corpus and are the
> whole point of the project. Nothing in this task or any later one may be the
> only thing standing between them and loss. Step 1 takes an independent backup
> before anything reads or writes, and Step 5 proves the migration field by
> field rather than by row count. Neither step may be skipped or weakened.

- [ ] **Step 1: Back up Postgres independently, before anything else**

```bash
cd ~/code/second-brain && docker compose up -d db
docker compose ps
mkdir -p ~/Downloads
docker compose exec -T db pg_dump -U brain --clean --if-exists brain \
  > ~/Downloads/second-brain-pg-backup-$(date +%F).sql
ls -lh ~/Downloads/second-brain-pg-backup-*.sql
grep -c "INSERT INTO public.note " ~/Downloads/second-brain-pg-backup-*.sql \
  || grep -c "COPY public.note " ~/Downloads/second-brain-pg-backup-*.sql
```
Expected: `brain-db` running, and a dump file of non-trivial size (hundreds of KB).
**If the dump is missing, empty, or errors, STOP and report — do not run the
migration.** This file is the fallback if every later step goes wrong.

- [ ] **Step 2: Write `scripts/tags.ts`, then `scripts/migrate-from-pg.ts`**

`scripts/tags.ts` — shared by the migrator and the verifier:

```typescript
/**
 * Tag normalisation for the one-time Postgres migration.
 *
 * The SQLite schema stores tags space-separated, so a tag containing whitespace
 * would silently become two tags. Runs of whitespace become a single hyphen,
 * matching the convention the corpus already uses for multi-word tags
 * (chrome-devtools-protocol, single-sign-on-v2, aggregate-auth).
 *
 * Case is deliberately PRESERVED: the corpus keeps macOS, Xcode, APFS,
 * JSON-RPC and TMPDIR, so lowercasing here would make the converted tags the
 * odd ones out.
 *
 * Shared by migrate-from-pg.ts and verify-migration.ts, and that sharing is
 * load-bearing: the verifier must apply the IDENTICAL transform to the Postgres
 * side, or every converted tag reads as a migration failure.
 */
export const hyphenateTag = (t: string): string => t.trim().replace(/\s+/g, "-");
```

Then `scripts/migrate-from-pg.ts`:

```typescript
/**
 * One-time Postgres -> SQLite migration. Run once, then never again; the old
 * stack is torn down in Task 11.
 *
 * Ids, timestamps, status and superseded_by are all preserved: the corpus
 * cross-references itself as "[id 41]", so renumbering would break the text.
 *
 * `chunk` and `recall_event` are deliberately not migrated — chunks existed
 * only to carry embeddings, and recall_event only logged hook injections.
 */
import { SQL } from "bun";
import { openDb } from "../src/db.ts";
import { hyphenateTag } from "./tags.ts";

const PG =
  process.env.BRAIN_DB_URL ??
  `postgres://brain:brain@127.0.0.1:${process.env.BRAIN_DB_PORT ?? 5433}/brain`;

const out = process.env.BRAIN_DB;
if (!out) {
  console.error("set BRAIN_DB to the target sqlite path, e.g.");
  console.error("  BRAIN_DB=~/.local/share/brain/notes.db bun run scripts/migrate-from-pg.ts");
  process.exit(2);
}

const pg = new SQL(PG);
const rows = (await pg`SELECT * FROM note ORDER BY id`) as any[];
console.error(`read ${rows.length} notes from postgres`);

// Tags become a space-separated column, so a tag containing whitespace cannot
// be stored as-is. Convert deliberately and audibly: every conversion is
// printed, making this a recorded transform rather than a silent slugify.
// Postgres is never modified — the Step 1 pg_dump keeps the originals verbatim.
const conversions = rows.flatMap((r) =>
  (r.tags ?? [])
    .filter((t: string) => hyphenateTag(t) !== t)
    .map((t: string) => `  note ${r.id}: ${JSON.stringify(t)} -> ${JSON.stringify(hyphenateTag(t))}`),
);
if (conversions.length) {
  console.error(`converting ${conversions.length} tag(s) containing whitespace:`);
  console.error(conversions.join("\n"));
}

// A tag that is empty or whitespace-only cannot be represented at all.
const unusable = rows.flatMap((r) =>
  (r.tags ?? [])
    .filter((t: string) => hyphenateTag(t) === "")
    .map((t: string) => `  note ${r.id}: ${JSON.stringify(t)}`),
);
if (unusable.length) {
  console.error(`REFUSING: ${unusable.length} tag(s) are empty or whitespace-only:`);
  console.error(unusable.join("\n"));
  process.exit(1);
}

const db = openDb(out);
const existing = db.query("SELECT count(*) c FROM note").get() as any;
if (existing.c > 0) {
  console.error(`REFUSING: ${out} already holds ${existing.c} notes`);
  process.exit(1);
}

const ins = db.query(`
  INSERT INTO note (id,title,body,type,status,project,site,jira,source,tags,
                    superseded_by,created_at,updated_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);

const iso = (v: unknown) => new Date(v as string).toISOString();

// One transaction: superseded_by is DEFERRABLE INITIALLY DEFERRED, so a note
// pointing at a higher id is legal until COMMIT. Without the transaction the
// forward reference fails immediately.
db.transaction(() => {
  for (const r of rows) {
    ins.run(
      Number(r.id), r.title, r.body, r.type, r.status,
      r.project ?? null, r.site ?? null, r.jira ?? null, r.source ?? null,
      (r.tags ?? []).map(hyphenateTag).join(" "),
      r.superseded_by == null ? null : Number(r.superseded_by),
      iso(r.created_at), iso(r.updated_at),
    );
  }
})();

const got = (db.query("SELECT count(*) c FROM note").get() as any).c;
if (got !== rows.length) {
  console.error(`REFUSING: inserted ${got}, expected ${rows.length}`);
  process.exit(1);
}

// Every id the golden set expects must exist, or the eval in Task 5 would be
// measuring against a corpus that cannot possibly satisfy it.
const golden = await Bun.file(new URL("../eval/golden.json", import.meta.url)).json().catch(() => null);
if (golden) {
  const want = [...new Set((golden.queries as any[]).flatMap((q) => q.expect))];
  const have = new Set((db.query("SELECT id FROM note").all() as any[]).map((r) => r.id));
  const missing = want.filter((id) => !have.has(id));
  if (missing.length) {
    console.error(`WARNING: golden set expects ids not present: ${missing.join(", ")}`);
  }
}

// rank 1, not the bare form: the no-arg integrity-check only validates the
// index's INTERNAL consistency and passes clean on a wiped or desynced index.
// Verified: a wiped index passes rank 0 and is caught by rank 1.
db.exec(`INSERT INTO note_fts(note_fts, rank) VALUES('integrity-check', 1)`);

// Checkpoint and close before reporting success. WAL mode leaves freshly
// written rows in a -wal sidecar, so the .db file alone can be almost empty —
// measured here at 4 KB of .db against 1.4 MB of WAL. Anyone copying just the
// .db, which is exactly what "grab my notes onto a USB stick" looks like, would
// walk away with an empty database. TRUNCATE folds the WAL back in and leaves
// one self-contained file.
db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
db.close();

console.error(`migrated ${got} notes -> ${out}`);
await pg.end();
```

- [ ] **Step 2b: Write `test/tags.test.ts`**

`hyphenateTag` decides how seven real tags are stored forever, so it gets tests.

```typescript
import { test, expect } from "bun:test";
import { hyphenateTag } from "../scripts/tags.ts";

test("converts the seven real corpus tags exactly", () => {
  expect(hyphenateTag("Developer ID")).toBe("Developer-ID");
  expect(hyphenateTag("App Store Connect API key")).toBe("App-Store-Connect-API-key");
  expect(hyphenateTag("team id")).toBe("team-id");
  expect(hyphenateTag("No SSO handler")).toBe("No-SSO-handler");
  expect(hyphenateTag("npm link")).toBe("npm-link");
});

test("preserves case, because the corpus keeps macOS and JSON-RPC", () => {
  expect(hyphenateTag("macOS")).toBe("macOS");
  expect(hyphenateTag("JSON-RPC")).toBe("JSON-RPC");
  expect(hyphenateTag("APFS")).toBe("APFS");
});

test("leaves an already-valid tag untouched and is idempotent", () => {
  expect(hyphenateTag("vpn-split")).toBe("vpn-split");
  expect(hyphenateTag(hyphenateTag("team id"))).toBe("team-id");
});

test("collapses any whitespace run to a single hyphen", () => {
  expect(hyphenateTag("a  b")).toBe("a-b");
  expect(hyphenateTag("a\tb")).toBe("a-b");
  expect(hyphenateTag("a\nb")).toBe("a-b");
});

test("trims leading and trailing whitespace rather than producing edge hyphens", () => {
  expect(hyphenateTag("  lead trail  ")).toBe("lead-trail");
});

test("reduces a whitespace-only tag to empty, which the migrator refuses", () => {
  expect(hyphenateTag("   ")).toBe("");
  expect(hyphenateTag("")).toBe("");
});
```

Run: `cd ~/code/brain && bun test test/tags.test.ts`
Expected: PASS, 6 tests

- [ ] **Step 3: Run the migration**

```bash
cd ~/code/brain
BRAIN_DB="$HOME/.local/share/brain/notes.db" bun run scripts/migrate-from-pg.ts
```
Expected: `read 126 notes from postgres`, a list of 7 tag conversions, then `migrated 126 notes -> …`.
If it refuses over whitespace in a tag, fix the tag in Postgres and re-run — do not weaken the check.

- [ ] **Step 4: Prove the migration field by field**

A row count proves nothing about content. This compares every field of every
note between the two databases and fails loudly on any difference.

Create `scripts/verify-migration.ts`:

```typescript
/**
 * Compares Postgres and SQLite note-for-note, field-for-field.
 *
 * A count check would pass even if every body were truncated or every tag
 * dropped. This is the check that actually protects the corpus, and it runs
 * while Postgres is still alive and still authoritative.
 */
import { SQL } from "bun";
import { openDb, rowToNote } from "../src/db.ts";
import { hyphenateTag } from "./tags.ts";

const PG =
  process.env.BRAIN_DB_URL ??
  `postgres://brain:brain@127.0.0.1:${process.env.BRAIN_DB_PORT ?? 5433}/brain`;

const pg = new SQL(PG);
const pgRows = (await pg`SELECT * FROM note ORDER BY id`) as any[];
const db = openDb();
const liteRows = (db.query("SELECT * FROM note ORDER BY id").all() as any[]).map(rowToNote);

const problems: string[] = [];
if (pgRows.length !== liteRows.length) {
  problems.push(`count: postgres ${pgRows.length}, sqlite ${liteRows.length}`);
}

const byId = new Map(liteRows.map((n) => [n.id, n]));
const iso = (v: unknown) => new Date(v as string).toISOString();

for (const p of pgRows) {
  const id = Number(p.id);
  const s = byId.get(id);
  if (!s) { problems.push(`note ${id}: missing from sqlite`); continue; }
  const check = (field: string, a: unknown, b: unknown) => {
    if (a !== b) problems.push(`note ${id}.${field}: postgres ${JSON.stringify(a)} != sqlite ${JSON.stringify(b)}`);
  };
  check("title", p.title, s.title);
  check("body", p.body, s.body);
  check("type", p.type, s.type);
  check("status", p.status, s.status);
  check("project", p.project ?? null, s.project);
  check("site", p.site ?? null, s.site);
  check("jira", p.jira ?? null, s.jira);
  check("source", p.source ?? null, s.source);
  // Same transform as the migrator, or the converted tags read as failures.
  check("tags", (p.tags ?? []).map(hyphenateTag).join(" "), s.tags.join(" "));
  check("superseded_by", p.superseded_by == null ? null : Number(p.superseded_by), s.superseded_by);
  check("created_at", iso(p.created_at), s.created_at);
  check("updated_at", iso(p.updated_at), s.updated_at);
}

// Every note must be searchable, or the FTS triggers did not fire on load.
//
// This must NOT be `SELECT count(*) FROM note_fts`. On an external-content FTS5
// table that query resolves through to the content table, so it is
// tautologically equal to the note count and can never fail. Verified: wiping
// the entire index with 'delete-all' leaves that count at 126 and the check
// passes clean. fts5vocab reads the real index instead, and drops to 0.
db.exec("CREATE VIRTUAL TABLE temp.fts_docs USING fts5vocab(main, note_fts, 'instance')");
const indexed = (db.query("SELECT count(DISTINCT doc) c FROM temp.fts_docs").get() as any).c;
if (indexed !== liteRows.length) {
  problems.push(`fts index holds ${indexed} distinct docs for ${liteRows.length} notes`);
}

// Timestamps are normalised to millisecond precision on purpose: Postgres keeps
// microseconds, but every note this app writes uses `new Date().toISOString()`,
// which is millisecond. Mixing the two would break lexicographic ordering —
// ".281933Z" sorts BEFORE ".281Z". The normalisation is lossy (87 of 126 notes
// carry microseconds), so prove it is safe rather than assume it: if two notes
// merged once truncated, recentNotes ordering between them would be arbitrary.
// Measured in SQL, where the microseconds still exist. It CANNOT be measured
// in JS: Bun's driver parses timestamptz into a JS Date, which is already
// millisecond-precision, so the microsecond baseline is gone before any JS-side
// comparison runs. A JS version compares distinct-SECONDS (String(Date) renders
// whole seconds) against distinct-milliseconds and reports a nonsensical
// negative merge count. Verified on this corpus: 126 distinct raw, 126 distinct
// at ms, but only 123 distinct at second precision.
const [ts] = (await pg`
  SELECT count(DISTINCT updated_at)                             AS raw_us,
         count(DISTINCT date_trunc('milliseconds', updated_at)) AS ms
  FROM note`) as any[];
const rawDistinct = Number(ts.raw_us);
const msDistinct = Number(ts.ms);
if (msDistinct !== rawDistinct) {
  problems.push(
    `millisecond normalisation merged ${rawDistinct - msDistinct} distinct updated_at value(s) — ordering between them becomes arbitrary`,
  );
}

if (problems.length) {
  console.error(`MIGRATION VERIFICATION FAILED — ${problems.length} problem(s):`);
  for (const p of problems.slice(0, 50)) console.error(`  ${p}`);
  process.exit(1);
}
console.error(`verified ${pgRows.length} notes: every field identical, ${indexed} indexed (fts5vocab), timestamps distinct at ms`);
await pg.end();
```

Run it:

```bash
cd ~/code/brain
BRAIN_DB="$HOME/.local/share/brain/notes.db" bun run scripts/verify-migration.ts
```
Expected: `verified 126 notes: every field identical, 126 indexed`
**Any failure output means STOP and report — do not continue to Task 5.**

- [ ] **Step 5: Spot-check searchability**

```bash
BRAIN_DB="$HOME/.local/share/brain/notes.db" bun --eval '
  import { openDb } from "./src/db.ts";
  import { search } from "./src/search.ts";
  const db = openDb();
  for (const q of ["entellitrak license file", "eab import exclude list", "okta vpn autofill"]) {
    const r = search(db, q, 3);
    console.log(`${q} -> ${r.matchMode} -> ${r.hits.map(h => h.note.id).join(",")}`);
  }
'
```
Expected: each query returns at least one hit.

- [ ] **Step 6: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "feat: postgres to sqlite migration with field-level verification"
```

---

### Task 5: Eval harness and the acceptance gate

**This task decides whether the rest of the plan proceeds as written.**

**Files:**
- Create: `~/code/brain/eval/golden.json`
- Create: `~/code/brain/eval/score.ts`
- Create: `~/code/brain/eval/run.ts`

**Interfaces:**
- Consumes: `openDb` (Task 1), `search` (Task 3)
- Produces: `bun run eval` exiting 0 on pass, 1 on fail.

- [ ] **Step 1: Copy the golden set and strip the negative controls**

The 6 negative-control queries (`expect: []`) existed to catch a mis-firing
injection gate. There is no gate, so they measure nothing — a search that returns
noise for "capital of France" is harmless when the agent asked for it.

```bash
cd ~/code/brain
bun --eval '
  const g = await Bun.file("../second-brain/eval/golden.json").json();
  const positives = g.queries.filter(q => q.expect.length > 0);
  await Bun.write("eval/golden.json", JSON.stringify({
    baselineRecordedAt: g.baselineRecordedAt,
    engine: "postgres + pgvector + nomic-embed-text (recorded, for comparison only)",
    baseline: {
      "recall@1": g.baseline["recall@1"],
      "recall@3": g.baseline["recall@3"],
      "recall@5": g.baseline["recall@5"],
      mrr: g.baseline.mrr,
    },
    gate: { "recall@5": 0.95, "recall@3": 0.90 },
    queries: positives,
  }, null, 2) + "\n");
  console.log(`${positives.length} positive queries kept, ${g.queries.length - positives.length} negative controls dropped`);
'
```
Expected: `30 positive queries kept, 6 negative controls dropped`

- [ ] **Step 2: Write `eval/score.ts`**

```typescript
import type { Database } from "bun:sqlite";
import { search } from "../src/search.ts";

export type Metrics = {
  "recall@1": number;
  "recall@3": number;
  "recall@5": number;
  mrr: number;
};

export type Golden = {
  baselineRecordedAt: string;
  engine: string;
  baseline: Metrics;
  gate: { "recall@5": number; "recall@3": number };
  queries: { query: string; expect: number[] }[];
};

export type Probe = { query: string; expect: number[]; top: number[] };

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Run every golden query once and keep just the returned id order. */
export function probe(db: Database, golden: Golden, k = 8): Probe[] {
  return golden.queries.map(({ query, expect }) => ({
    query,
    expect,
    top: search(db, query, k).hits.map((h) => h.note.id),
  }));
}

/**
 * Retrieval metrics only. The gate metrics the Postgres baseline carried
 * (gatePrecision, gateRecall, notePrecision, falseInjections) measured
 * unsolicited injection, which no longer happens.
 */
export function score(probes: Probe[]): Metrics {
  // Guard against a silently truncated golden set: every metric divides by
  // probes.length, so dropping queries rescales rather than fails.
  if (probes.length === 0) throw new Error("score(): no probes — golden set is empty");
  const hitAt = (p: Probe, k: number) =>
    p.top.slice(0, k).some((id) => p.expect.includes(id)) ? 1 : 0;
  const rr = (p: Probe) => {
    const i = p.top.findIndex((id) => p.expect.includes(id));
    return i < 0 ? 0 : 1 / (i + 1);
  };
  return {
    "recall@1": r3(mean(probes.map((p) => hitAt(p, 1)))),
    "recall@3": r3(mean(probes.map((p) => hitAt(p, 3)))),
    "recall@5": r3(mean(probes.map((p) => hitAt(p, 5)))),
    mrr: r3(mean(probes.map(rr))),
  };
}
```

- [ ] **Step 3: Write `eval/run.ts`**

```typescript
import { openDb } from "../src/db.ts";
import { probe, score, type Golden } from "./score.ts";

const golden = (await Bun.file(new URL("./golden.json", import.meta.url)).json()) as Golden;
const db = openDb();

const total = (db.query("SELECT count(*) c FROM note WHERE status='active'").get() as any).c;
const t0 = performance.now();
const probes = probe(db, golden);
const ms = performance.now() - t0;
const m = score(probes);

const row = (k: keyof typeof m) =>
  `${k.padEnd(10)} ${String(m[k]).padEnd(8)} ${String(golden.baseline[k]).padEnd(8)} ${
    m[k] >= golden.baseline[k] ? "" : `-${(golden.baseline[k] - m[k]).toFixed(3)}`
  }`;

console.log(`corpus: ${total} active notes · ${probes.length} queries · ${Math.round(ms)}ms total\n`);
console.log(`metric     bm25     pgvector delta`);
console.log(["recall@1", "recall@3", "recall@5", "mrr"].map((k) => row(k as any)).join("\n"));

const misses = probes.filter((p) => !p.top.slice(0, 5).some((id) => p.expect.includes(id)));
if (misses.length) {
  console.log(`\nnot found in top 5 (${misses.length}):`);
  for (const p of misses) console.log(`  want ${p.expect.join(",").padEnd(8)} got ${p.top.slice(0, 5).join(",")}  ${p.query}`);
}

// The gate grades recall@5, but the shipped default is k=8. Report both, so a
// pass is never mistaken for "every query works at the depth we actually serve".
const atDeployedK = probes.filter((p) => p.top.some((id) => p.expect.includes(id))).length;
console.log(`\nat the deployed k: ${atDeployedK}/${probes.length} queries surface a correct note somewhere in the results`);

// Headroom, in whole queries. A gate that passes by one query on a growing
// corpus will go red on its own — note 102 in this corpus records exactly that
// happening to this eval before.
const perQuery = 1 / probes.length;
const headroom = Math.floor((m["recall@5"] - golden.gate["recall@5"]) / perQuery + 1e-9);
console.log(`margin: ${headroom} quer${headroom === 1 ? "y" : "ies"} of headroom on recall@5`);

const pass = m["recall@5"] >= golden.gate["recall@5"] && m["recall@3"] >= golden.gate["recall@3"];
console.log(
  `\ngate: recall@5 >= ${golden.gate["recall@5"]} and recall@3 >= ${golden.gate["recall@3"]} -> ${pass ? "PASS" : "FAIL"}`,
);
process.exit(pass ? 0 : 1);
```

- [ ] **Step 4: Run the acceptance gate**

```bash
cd ~/code/brain
BRAIN_DB="$HOME/.local/share/brain/notes.db" bun run eval
```
Expected: a metrics table, a list of any misses, and `gate: … -> PASS`.

- [ ] **Step 5: Branch on the result**

**If PASS** — commit and continue to Task 6.

**If FAIL** — do not proceed to Task 6. Work the spec's §12.3 ladder in order,
re-running the gate after each change. The `not found in top 5` list from Step 4
tells you which queries to reason about:

1. **Tune what exists.** Adjust the bm25 weights in `src/search.ts` (`WEIGHTS`),
   remove words from `STOPWORDS` in `src/query.ts` that carry signal in this
   corpus, or relax the OR-fallback condition. Each is a one-line change and the
   eval measures it directly.
2. **Chunk-level FTS5.** Port `chunk()` from `../second-brain/src/embed.ts` (a
   pure function, no model), add a `chunk(note_id, idx, content)` table indexed
   by FTS instead of `note`, and score a note by its best chunk with
   `MIN(bm25(...))` grouped by `note_id`. This removes BM25's length penalty on
   long notes, which is the most likely cause of a miss here.
3. **Hybrid with a remote embedding API.** Only if 1 and 2 both miss. Report the
   numbers before starting this — it reintroduces a network dependency and the
   decision belongs to the user.

- [ ] **Step 6: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "test: eval harness and BM25 acceptance gate"
```

---

### Task 6: Note CRUD and rendering

**Files:**
- Create: `~/code/brain/src/notes.ts`
- Test: `~/code/brain/test/notes.test.ts`

**Interfaces:**
- Consumes: `openDb`, `rowToNote` (Task 1); `Note`, `NOTE_TYPES`, `Filters` (Task 1)
- Produces:
  - `type SaveInput`, `type UpdateInput`, `type Overview`
  - `saveNote(db: Database, input: SaveInput): Note`
  - `getNote(db: Database, id: number): Note | null`
  - `updateNote(db: Database, input: UpdateInput): Note | null`
  - `recentNotes(db: Database, n: number, filters?: Filters): Note[]`
  - `overview(db: Database): Overview`
  - `renderLine(n: Note, suffix?: string): string`
  - `renderNote(n: Note): string`

- [ ] **Step 1: Write the failing test**

Create `test/notes.test.ts`:

```typescript
import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import { saveNote, getNote, updateNote, recentNotes, overview, renderLine, renderNote } from "../src/notes.ts";

const fresh = () => openDb(":memory:");

test("saves a note and assigns id 1 in an empty corpus", () => {
  const db = fresh();
  const n = saveNote(db, { title: "First note", body: "body text" });
  expect(n.id).toBe(1);
  expect(n.type).toBe("session-summary");
  expect(n.status).toBe("active");
});

test("assigns max(id)+1", () => {
  const db = fresh();
  db.run("INSERT INTO note (id,title,body) VALUES (41,'x','y')");
  db.run("DELETE FROM note WHERE id=41");
  db.run("INSERT INTO note (id,title,body) VALUES (10,'a','b')");
  expect(saveNote(db, { title: "Next", body: "b" }).id).toBe(11);
});

test("id assignment is only collision-free while nothing hard-deletes", () => {
  // Pins the real behaviour rather than the comfortable one: deleting the
  // HIGHEST id frees it for reuse. No code path in this system hard-deletes —
  // archive keeps the row and the id — but if one is ever added, this test is
  // the tripwire that says nextId must become a persisted high-water mark first.
  const db = fresh();
  const a = saveNote(db, { title: "First", body: "b" });
  db.run("DELETE FROM note WHERE id=?", [a.id]);
  expect(saveNote(db, { title: "Second", body: "b" }).id).toBe(a.id);
});

test("round-trips tags through the space-separated column", () => {
  const db = fresh();
  const n = saveNote(db, { title: "Tagged", body: "b", tags: ["vpn", "okta"] });
  expect(getNote(db, n.id)!.tags).toEqual(["vpn", "okta"]);
});

test("rejects a tag containing any whitespace, not just a space", () => {
  const db = fresh();
  for (const bad of ["two words", "tab\there", "new\nline"]) {
    expect(() => saveNote(db, { title: "Bad", body: "b", tags: [bad] })).toThrow(/whitespace/);
  }
});

test("rejects an unknown note type", () => {
  const db = fresh();
  expect(() => saveNote(db, { title: "Bad", body: "b", type: "nonsense" }))
    .toThrow(/unknown type/);
});

test("getNote returns null for a missing id", () => {
  expect(getNote(fresh(), 999)).toBeNull();
});

test("updateNote replaces a field and bumps updated_at", () => {
  const db = fresh();
  const n = saveNote(db, { title: "Before", body: "b" });
  db.run("UPDATE note SET updated_at='2000-01-01T00:00:00.000Z' WHERE id=?", [n.id]);
  const u = updateNote(db, { id: n.id, title: "After" })!;
  expect(u.title).toBe("After");
  expect(u.updated_at).not.toBe("2000-01-01T00:00:00.000Z");
});

test("updateNote appends to the body without losing what was there", () => {
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "first" });
  expect(updateNote(db, { id: n.id, append: "second" })!.body).toBe("first\n\nsecond");
});

test("updateNote archives and records what superseded the note", () => {
  const db = fresh();
  const a = saveNote(db, { title: "Old finding", body: "b" });
  const b = saveNote(db, { title: "New finding", body: "b" });
  const u = updateNote(db, { id: a.id, archive: true, supersededBy: b.id })!;
  expect(u.status).toBe("archived");
  expect(u.superseded_by).toBe(b.id);
});

test("updateNote returns null for a missing id", () => {
  expect(updateNote(fresh(), { id: 999, title: "x" })).toBeNull();
});

test("editing a note keeps the FTS index in step, both directions", () => {
  const db = fresh();
  const n = saveNote(db, { title: "Okta autofill", body: "breaks on vpn" });
  updateNote(db, { id: n.id, title: "Foreman signing", body: "nothing" });
  // Old term gone...
  expect(db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"okta"'`).all()).toHaveLength(0);
  // ...and new term present. Without this half, deleting the trigger's re-insert
  // would still pass.
  expect(db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"foreman"'`).all()).toHaveLength(1);
});

test("recentNotes orders by updated_at descending and excludes archived", () => {
  const db = fresh();
  saveNote(db, { title: "A", body: "b" });
  const second = saveNote(db, { title: "B", body: "b" });
  db.run("UPDATE note SET updated_at='2030-01-01T00:00:00.000Z' WHERE id=?", [second.id]);
  const archived = saveNote(db, { title: "C", body: "b" });
  updateNote(db, { id: archived.id, archive: true });
  const r = recentNotes(db, 10);
  expect(r[0].id).toBe(second.id);
  expect(r.some((n) => n.id === archived.id)).toBe(false);
});

test("a recentNotes tag filter cannot be used as a LIKE wildcard", () => {
  // Same defect as search.ts had: unescaped, "%" returns every note and
  // "etk_import" also matches "etkXimport". Measured on this exact fixture.
  const db = fresh();
  saveNote(db, { title: "A", body: "x", tags: ["etk_import"] });
  saveNote(db, { title: "B", body: "x", tags: ["etkXimport"] });
  saveNote(db, { title: "C", body: "x", tags: ["vpn"] });
  expect(recentNotes(db, 10, { tag: "etk_import" }).map((n) => n.title)).toEqual(["A"]);
  expect(recentNotes(db, 10, { tag: "%" })).toHaveLength(0);
});

test("recentNotes honours a project filter", () => {
  const db = fresh();
  saveNote(db, { title: "A", body: "b", project: "vpn-split" });
  saveNote(db, { title: "B", body: "b", project: "foreman" });
  expect(recentNotes(db, 10, { project: "foreman" }).map((n) => n.title)).toEqual(["B"]);
});

test("overview counts by type and project, excluding archived and null-project", () => {
  const db = fresh();
  saveNote(db, { title: "A", body: "b", type: "runbook", project: "foreman" });
  saveNote(db, { title: "B", body: "b", type: "runbook", project: "foreman" });
  // Same type, but archived — must not be counted anywhere.
  const gone = saveNote(db, { title: "C", body: "b", type: "runbook", project: "foreman" });
  updateNote(db, { id: gone.id, archive: true });
  // Same type, no project — counted by type, absent from byProject.
  saveNote(db, { title: "D", body: "b", type: "runbook" });
  const o = overview(db);
  expect(o.totals.active).toBe(3);
  expect(o.totals.archived).toBe(1);
  // Without the status filter this would be 4; without IS NOT NULL, byProject
  // would carry a null row. The fixture makes both clauses load-bearing.
  expect(o.byType.find((r) => r.type === "runbook")!.n).toBe(3);
  expect(o.byProject.find((r) => r.project === "foreman")!.n).toBe(2);
  expect(o.byProject.some((r) => r.project == null)).toBe(false);
});

test("renderLine shows id, type, project and title", () => {
  const db = fresh();
  const n = saveNote(db, { title: "Title here", body: "b", type: "runbook", project: "foreman" });
  expect(renderLine(n)).toBe("[id 1 · runbook · foreman] Title here");
});

test("renderLine omits the project when there is none", () => {
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "b", type: "learning" });
  expect(renderLine(n)).toBe("[id 1 · learning] T");
});

test("renderLine appends a suffix inside the bracket group", () => {
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "b", type: "runbook", project: "foreman" });
  expect(renderLine(n, " · 0.1234")).toBe("[id 1 · runbook · foreman] · 0.1234 T");
});

test("renderNote carries the metadata line and the full body", () => {
  const db = fresh();
  const n = saveNote(db, {
    title: "Signing", body: "the whole body", type: "runbook",
    project: "foreman", site: "dev", tags: ["codesign", "notarytool"],
  });
  const out = renderNote(n);
  expect(out).toContain("# [id 1] Signing");
  expect(out).toContain("type: runbook");
  expect(out).toContain("project: foreman");
  expect(out).toContain("tags: codesign, notarytool");
  expect(out).toContain("the whole body");
});

test("updateNote distinguishes an absent field from one explicitly set to null", () => {
  // The `!== undefined` checks are load-bearing: a truthiness check would make
  // `project: null` a no-op, so a field could never be cleared.
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "b", project: "foreman" });
  const untouched = updateNote(db, { id: n.id, title: "T2" })!;
  expect(untouched.project).toBe("foreman");
  const cleared = updateNote(db, { id: n.id, project: null })!;
  expect(cleared.project).toBeNull();
});

test("updateNote composes append onto a simultaneously supplied new body", () => {
  // `input.body ?? current.body` — append must build on the NEW body, and
  // neither input may be silently discarded.
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "first" });
  const u = updateNote(db, { id: n.id, body: "replaced", append: "second" })!;
  expect(u.body).toBe("replaced\n\nsecond");
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/code/brain && bun test test/notes.test.ts`
Expected: FAIL — `Cannot find module '../src/notes.ts'`

- [ ] **Step 3: Write `src/notes.ts`**

```typescript
import type { Database } from "bun:sqlite";
import { rowToNote } from "./db.ts";
import { NOTE_TYPES, type Note, type Filters } from "./types.ts";

export type SaveInput = {
  title: string;
  body: string;
  type?: string;
  project?: string | null;
  site?: string | null;
  jira?: string | null;
  source?: string | null;
  tags?: string[];
};

export type UpdateInput = {
  id: number;
  title?: string;
  body?: string;
  append?: string;
  type?: string;
  project?: string | null;
  site?: string | null;
  jira?: string | null;
  tags?: string[];
  archive?: boolean;
  supersededBy?: number | null;
};

export type Overview = {
  totals: { active: number; archived: number };
  byType: { type: string; n: number }[];
  byProject: { project: string; n: number }[];
  recent: Note[];
};

const now = () => new Date().toISOString();

/** Tags are stored space-separated, so a tag with whitespace would silently
 *  become two tags. Reject it at the boundary rather than corrupt the column.
 *  Exported because transfer.ts's markdown import is another write path and
 *  must not bypass this check — hand-edited frontmatter is untrusted input. */
export function joinTags(tags: string[] | undefined): string {
  if (!tags) return "";
  for (const t of tags) {
    if (/\s/.test(t)) throw new Error(`tag contains whitespace: ${JSON.stringify(t)}`);
  }
  return tags.join(" ");
}

function checkType(type: string | undefined): string {
  if (type == null) return "session-summary";
  if (!(NOTE_TYPES as readonly string[]).includes(type)) {
    throw new Error(`unknown type ${JSON.stringify(type)} — expected one of: ${NOTE_TYPES.join(", ")}`);
  }
  return type;
}

/**
 * max(id)+1.
 *
 * This is only collision-free while NOTHING HARD-DELETES A NOTE. Deleting the
 * highest-id note frees that id, and the next save hands it to unrelated
 * content — silently re-pointing every existing "[id 41]" reference at the new
 * note. Archiving keeps the row and therefore keeps the id reserved, which is
 * why archive, not delete, is the only removal this system offers.
 *
 * If a hard-delete path is ever added, this must become a persisted high-water
 * mark (or the column must become AUTOINCREMENT, which maintains one) BEFORE
 * that path ships.
 */
function nextId(db: Database): number {
  const { next } = db.query("SELECT COALESCE(MAX(id),0)+1 AS next FROM note").get() as any;
  return Number(next);
}

export function saveNote(db: Database, input: SaveInput): Note {
  const id = nextId(db);
  const t = now();
  db.run(
    `INSERT INTO note (id,title,body,type,status,project,site,jira,source,tags,created_at,updated_at)
     VALUES (?,?,?,?,'active',?,?,?,?,?,?,?)`,
    [
      id, input.title, input.body, checkType(input.type),
      input.project ?? null, input.site ?? null, input.jira ?? null, input.source ?? null,
      joinTags(input.tags), t, t,
    ],
  );
  return getNote(db, id)!;
}

export function getNote(db: Database, id: number): Note | null {
  const row = db.query("SELECT * FROM note WHERE id = ?").get(id) as any;
  return row ? rowToNote(row) : null;
}

export function updateNote(db: Database, input: UpdateInput): Note | null {
  const current = getNote(db, input.id);
  if (!current) return null;

  const sets: string[] = [];
  const params: unknown[] = [];
  const set = (col: string, v: unknown) => { sets.push(`${col} = ?`); params.push(v); };

  if (input.title !== undefined) set("title", input.title);
  if (input.body !== undefined) set("body", input.body);
  // append composes onto whatever body is in play, so {body, append} together
  // append to the NEW body rather than silently discarding one of them.
  if (input.append !== undefined) {
    set("body", `${input.body ?? current.body}\n\n${input.append}`);
  }
  if (input.type !== undefined) set("type", checkType(input.type));
  if (input.project !== undefined) set("project", input.project);
  if (input.site !== undefined) set("site", input.site);
  if (input.jira !== undefined) set("jira", input.jira);
  if (input.tags !== undefined) set("tags", joinTags(input.tags));
  if (input.archive !== undefined) set("status", input.archive ? "archived" : "active");
  if (input.supersededBy !== undefined) set("superseded_by", input.supersededBy);

  if (sets.length === 0) return current;

  set("updated_at", now());
  params.push(input.id);
  db.run(`UPDATE note SET ${sets.join(", ")} WHERE id = ?`, params as any);
  return getNote(db, input.id);
}

export function recentNotes(db: Database, n: number, filters: Filters = {}): Note[] {
  const where: string[] = ["status = 'active'"];
  const params: unknown[] = [];
  if (filters.project) { where.push("project = ?"); params.push(filters.project); }
  if (filters.type) { where.push("type = ?"); params.push(filters.type); }
  // Escaped exactly as search.ts does. Unescaped, tag "%" returns EVERY note
  // and "etk_import" also matches "etkXimport" — measured on a real fixture.
  // This is the same defect fixed in search.ts; it lives here too because the
  // filter was written twice instead of shared.
  if (filters.tag) {
    where.push("(' ' || tags || ' ') LIKE ? ESCAPE '\\'");
    params.push(`% ${filters.tag.replace(/[%_\\]/g, "\\$&")} %`);
  }
  const rows = db
    .query(`SELECT * FROM note WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ?`)
    .all(...(params as any[]), n) as any[];
  return rows.map(rowToNote);
}

export function overview(db: Database): Overview {
  const count = (status: string) =>
    Number((db.query("SELECT count(*) c FROM note WHERE status = ?").get(status) as any).c);
  return {
    totals: { active: count("active"), archived: count("archived") },
    byType: db
      .query("SELECT type, count(*) n FROM note WHERE status='active' GROUP BY type ORDER BY n DESC")
      .all() as any,
    byProject: db
      .query(
        `SELECT project, count(*) n FROM note
         WHERE status='active' AND project IS NOT NULL
         GROUP BY project ORDER BY n DESC`,
      )
      .all() as any,
    recent: recentNotes(db, 10),
  };
}

/** One-line form used everywhere a list of notes is shown. */
export function renderLine(n: Note, suffix = ""): string {
  const parts = [`id ${n.id}`, n.type, ...(n.project ? [n.project] : [])];
  return `[${parts.join(" · ")}]${suffix} ${n.title}`;
}

/** Full form for brain_get. */
export function renderNote(n: Note): string {
  const meta = [
    `type: ${n.type}`,
    `status: ${n.status}`,
    ...(n.project ? [`project: ${n.project}`] : []),
    ...(n.site ? [`site: ${n.site}`] : []),
    ...(n.jira ? [`jira: ${n.jira}`] : []),
    ...(n.tags.length ? [`tags: ${n.tags.join(", ")}`] : []),
    ...(n.superseded_by ? [`superseded by: id ${n.superseded_by}`] : []),
    `updated: ${n.updated_at}`,
  ].join(" · ");
  return `# [id ${n.id}] ${n.title}\n${meta}\n\n${n.body}`;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd ~/code/brain && bun test`
Expected: PASS — 66 tests across 5 files (48 prior + 18 here)

- [ ] **Step 5: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "feat: note CRUD, filters, overview, and rendering"
```

---

### Task 7: Near-duplicate detection and related notes

**Files:**
- Modify: `~/code/brain/src/notes.ts` (append)
- Create: `~/code/brain/scripts/calibrate-dup.ts`
- Test: `~/code/brain/test/dup.test.ts`

**Interfaces:**
- Consumes: `search` (Task 3); `tokenize` (Task 2); `getNote`, `saveNote` (Task 6)
- Produces:
  - `REF: RegExp`
  - `refIds(text: string): number[]`
  - `dupScore(newTitle: string, newBody: string, oldTitle: string, oldBody: string): number`
  - `DUP_THRESHOLD: number`
  - `nearDuplicate(db: Database, title: string, body: string): { note: Note; score: number } | null`
  - `relatedNotes(db: Database, note: Note, max?: number): { outbound: Note[]; inbound: Note[] }`

- [ ] **Step 1: Write the failing test**

Create `test/dup.test.ts`:

```typescript
import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import { saveNote, updateNote, refIds, dupScore, nearDuplicate, relatedNotes, getNote } from "../src/notes.ts";

const fresh = () => openDb(":memory:");

test("refIds reads the bracket form", () => {
  expect(refIds("as covered in [id 41] and [id 58]")).toEqual([41, 58]);
});

test("refIds reads the prose form", () => {
  expect(refIds("see note 48 for detail")).toEqual([48]);
});

test("refIds reads a list", () => {
  expect(refIds("notes 15 and 61 both cover this")).toEqual([15, 61]);
});

test("refIds finds nothing in text with no references", () => {
  expect(refIds("there are 3 flags and 2 sites")).toEqual([]);
});

test("dupScore is 1 for identical content", () => {
  expect(dupScore("Same title", "same body", "Same title", "same body")).toBeCloseTo(1, 5);
});

test("dupScore is 0 for unrelated content", () => {
  expect(dupScore("Okta vpn autofill", "resolver corp", "Maven bootstrap hangs", "gradle cache"))
    .toBeCloseTo(0, 5);
});

test("dupScore stays high when the new note is the old one plus detail", () => {
  // Containment, not Jaccard: the superset case is exactly when 'append instead?'
  // is the right prompt, and Jaccard would score it low.
  const score = dupScore(
    "Okta autofill breaks on the pi vpn",
    "autofill fails because the resolver returns the corp address and the tunnel is down",
    "Okta autofill breaks on the pi vpn",
    "autofill fails because the resolver returns the corp address",
  );
  // > 0.95, not > 0.8: the true value is 1.0, and swapping body containment for
  // Jaccard would still score 0.911 — so a looser bound would not catch the one
  // substitution this test exists to prevent.
  expect(score).toBeGreaterThan(0.95);
});

test("nearDuplicate flags a reworded near-copy", () => {
  const db = fresh();
  saveNote(db, {
    title: "Okta login autofill breaking on the pi vpn",
    body: "Autofill fails because the resolver returns the corp address while the tunnel is down.",
  });
  // Deliberately not identical: the title is reworded and the body gains a
  // sentence. Title Jaccard ~0.71, body containment 1.0 -> ~0.83.
  const dup = nearDuplicate(
    db,
    "Okta login autofill breaks on the pi vpn",
    "Autofill fails because the resolver returns the corp address while the tunnel is down. Confirmed again today.",
  );
  expect(dup).not.toBeNull();
  expect(dup!.note.id).toBe(1);
  expect(dup!.score).toBeGreaterThan(0.7);
});

test("nearDuplicate returns null for a genuinely new note", () => {
  const db = fresh();
  saveNote(db, { title: "Okta autofill on the pi vpn", body: "resolver returns corp address" });
  expect(nearDuplicate(db, "Maven bootstrap hangs on dependency resolution", "gradle cache is cold"))
    .toBeNull();
});

test("nearDuplicate returns null on an empty corpus", () => {
  expect(nearDuplicate(fresh(), "Anything", "at all")).toBeNull();
});

test("relatedNotes reports outbound references", () => {
  const db = fresh();
  saveNote(db, { title: "Target", body: "the target note" });
  const b = saveNote(db, { title: "Source", body: "builds on [id 1] directly" });
  expect(relatedNotes(db, getNote(db, b.id)!).outbound.map((n) => n.id)).toEqual([1]);
});

test("relatedNotes reports inbound references", () => {
  const db = fresh();
  const a = saveNote(db, { title: "Target", body: "the target note" });
  saveNote(db, { title: "Source", body: "builds on [id 1] directly" });
  expect(relatedNotes(db, getNote(db, a.id)!).inbound.map((n) => n.id)).toEqual([2]);
});

test("relatedNotes sees a note referenced inside a list", () => {
  const db = fresh();
  const a = saveNote(db, { title: "Target", body: "x" });
  saveNote(db, { title: "Source", body: "notes 1 and 9 both cover this" });
  expect(relatedNotes(db, getNote(db, a.id)!).inbound.map((n) => n.id)).toEqual([2]);
});

test("relatedNotes excludes archived notes in both directions", () => {
  const db = fresh();
  const target = saveNote(db, { title: "Target", body: "the target note" });
  const src = saveNote(db, { title: "Archived source", body: "builds on [id 1]" });
  updateNote(db, { id: src.id, archive: true });
  // An archived note that points at us must not appear inbound.
  expect(relatedNotes(db, getNote(db, target.id)!).inbound).toHaveLength(0);

  const pointer = saveNote(db, { title: "Pointer", body: "see [id 4] for detail" });
  const archivedTarget = saveNote(db, { title: "Archived target", body: "x" });
  updateNote(db, { id: archivedTarget.id, archive: true });
  // An archived note we point at must not appear outbound.
  expect(relatedNotes(db, getNote(db, pointer.id)!).outbound).toHaveLength(0);
});

test("relatedNotes never reports a note as related to itself", () => {
  const db = fresh();
  const a = saveNote(db, { title: "Self", body: "see [id 1] which is me" });
  const r = relatedNotes(db, getNote(db, a.id)!);
  expect(r.outbound).toHaveLength(0);
  expect(r.inbound).toHaveLength(0);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/code/brain && bun test test/dup.test.ts`
Expected: FAIL — `saveNote` imports resolve but `refIds` is not exported

- [ ] **Step 3: Append to `src/notes.ts`**

Add these imports at the top of the file:

```typescript
import { search } from "./search.ts";
import { tokenize } from "./query.ts";
```

Then append:

```typescript
// ---------------------------------------------------------------------------
// Cross-references
// ---------------------------------------------------------------------------

/**
 * How this corpus writes NOTE references: "[id 41]", "note 48", "notes 15 and 61".
 *
 * A bare "id 41" is deliberately NOT matched, even though the old Postgres REF
 * accepted it. This corpus is full of database work and uses "id N" for table
 * rows — `T_PAO_AUTHENTICATION_TYPE` ID 2, `T_EU_EMAIL_TEMPLATE` (id 39),
 * category ID 1. Measured on the real 126-note corpus: all 62 distinct bare
 * "id N" occurrences were row references and none was a note reference, yet
 * they produced 29 of the graph's 130 edges — 22% of every "Related" link was
 * wrong. A false edge is worse than a missing one: it sends a reader to an
 * unrelated note, where a missing one merely isn't shown.
 */
export const REF = /(\[id\s+|\bnotes?\s+)(\d+(?:\s*(?:,|and|&)\s*\d+)*)/gi;

/** Every note id referenced by this text, in order of appearance. */
export const refIds = (text: string): number[] =>
  [...text.matchAll(REF)].flatMap((m) => (m[2].match(/\d+/g) ?? []).map(Number));

/**
 * Notes this one points at, and notes that point at it.
 *
 * Inbound is resolved by running refIds over every active body in JS rather
 * than by a SQL pattern. SQLite has no regex, and at this corpus size reading
 * every body costs ~1.1ms per call (measured: median 1.14ms, p95 1.35ms over
 * 126 notes) — which buys exactness the old Postgres LIKE could not manage: it
 * silently missed the list form, so "notes 15 and 61" never registered as
 * inbound for 61.
 */
export function relatedNotes(
  db: Database,
  note: Note,
  max = 8,
): { outbound: Note[]; inbound: Note[] } {
  const wanted = [...new Set(refIds(note.body))].filter(
    (n) => n !== note.id && Number.isFinite(n),
  );

  // Filter BEFORE slicing, matching the inbound side. Slicing first lets an
  // early archived or deleted reference consume one of the `max` slots and
  // silently under-fill, hiding valid references that appear later in the body.
  const outbound = wanted
    .map((id) => getNote(db, id))
    .filter((n): n is Note => n !== null && n.status === "active")
    .slice(0, max);

  const rows = db
    .query("SELECT id, body FROM note WHERE status='active' AND id <> ?")
    .all(note.id) as any[];
  const inbound = rows
    .filter((r) => refIds(r.body).includes(note.id))
    .slice(0, max)
    .map((r) => getNote(db, Number(r.id))!)
    .filter(Boolean);

  return { outbound, inbound };
}

// ---------------------------------------------------------------------------
// Near-duplicate detection
// ---------------------------------------------------------------------------

/**
 * Calibrated against the real 126-note corpus by scripts/calibrate-dup.ts, not
 * guessed. Re-run that script and revisit this number if the corpus changes
 * shape substantially.
 */
export const DUP_THRESHOLD = 0.55;

const inter = (a: Set<string>, b: Set<string>) => [...a].filter((x) => b.has(x)).length;

const jaccard = (a: Set<string>, b: Set<string>) => {
  const u = new Set([...a, ...b]).size;
  return u === 0 ? 0 : inter(a, b) / u;
};

/** |A∩B| / min(|A|,|B|) — a subset scores 1, which Jaccard would not. */
const containment = (a: Set<string>, b: Set<string>) => {
  const m = Math.min(a.size, b.size);
  return m === 0 ? 0 : inter(a, b) / m;
};

/**
 * Bounded [0,1] similarity between two notes.
 *
 * bm25 is deliberately not used here: its scores are unbounded and relative to
 * the corpus, so any threshold picked against them drifts as the corpus grows.
 *
 * Titles use Jaccard because two titles should be about equally specific.
 * Bodies use containment because "same finding, with more detail" is a superset
 * — precisely the case where "append to note N instead?" is the right prompt,
 * and precisely where Jaccard would score lowest.
 */
export function dupScore(
  newTitle: string,
  newBody: string,
  oldTitle: string,
  oldBody: string,
): number {
  const t = jaccard(new Set(tokenize(newTitle)), new Set(tokenize(oldTitle)));
  const b = containment(new Set(tokenize(newBody)), new Set(tokenize(oldBody)));
  return 0.6 * t + 0.4 * b;
}

/** FTS narrows to 10 candidates; exact token overlap decides among them. */
export function nearDuplicate(
  db: Database,
  title: string,
  body: string,
): { note: Note; score: number } | null {
  let best: { note: Note; score: number } | null = null;
  for (const hit of search(db, title, 10).hits) {
    const score = dupScore(title, body, hit.note.title, hit.note.body);
    if (!best || score > best.score) best = { note: hit.note, score };
  }
  return best && best.score >= DUP_THRESHOLD ? best : null;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd ~/code/brain && bun test`
Expected: PASS — all five test files

- [ ] **Step 5: Write `scripts/calibrate-dup.ts`**

```typescript
/**
 * One-time calibration for DUP_THRESHOLD.
 *
 * Prints the highest-scoring note pairs in the real corpus. Read the list and
 * pick a threshold that sits just below the pairs you consider genuine
 * duplicates and above everything else, then update DUP_THRESHOLD in
 * src/notes.ts with the chosen value and the reasoning.
 */
import { openDb, rowToNote } from "../src/db.ts";
import { dupScore } from "../src/notes.ts";

const db = openDb();
const notes = (db.query("SELECT * FROM note WHERE status='active' ORDER BY id").all() as any[])
  .map(rowToNote);

const pairs: { a: number; b: number; score: number; at: string; bt: string }[] = [];
for (let i = 0; i < notes.length; i++) {
  for (let j = i + 1; j < notes.length; j++) {
    const score = dupScore(notes[i].title, notes[i].body, notes[j].title, notes[j].body);
    pairs.push({ a: notes[i].id, b: notes[j].id, score, at: notes[i].title, bt: notes[j].title });
  }
}
pairs.sort((x, y) => y.score - x.score);

console.log(`${notes.length} notes, ${pairs.length} pairs\n`);
console.log("top 30 by score:\n");
for (const p of pairs.slice(0, 30)) {
  console.log(`${p.score.toFixed(3)}  [${p.a}] ${p.at.slice(0, 60)}`);
  console.log(`       [${p.b}] ${p.bt.slice(0, 60)}\n`);
}

const buckets = [0.9, 0.8, 0.7, 0.6, 0.55, 0.5, 0.4, 0.3];
console.log("pairs at or above each candidate threshold:");
for (const t of buckets) {
  console.log(`  >= ${t.toFixed(2)}  ${pairs.filter((p) => p.score >= t).length}`);
}
```

- [ ] **Step 6: Run the calibration and set the threshold**

```bash
cd ~/code/brain
BRAIN_DB="$HOME/.local/share/brain/notes.db" bun run scripts/calibrate-dup.ts
```

Read the top-30 list. Pick the threshold that flags the pairs you judge to be
genuine duplicates and nothing below them. Update `DUP_THRESHOLD` in
`src/notes.ts` to that value and replace the comment above it with the count of
pairs it flags and one sentence on why that cut is the right one.

If no pair scores above ~0.5, the corpus simply has no duplicates — keep 0.55
and record that fact in the comment.

- [ ] **Step 7: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "feat: near-duplicate detection and cross-reference graph"
```

---

### Task 8: MCP server

**Files:**
- Create: `~/code/brain/src/mcp.ts`
- Test: `~/code/brain/test/mcp.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 1, 3, 6, 7
- Produces: `buildServer(db: Database): McpServer`

The tests drive a real MCP `Client` against `buildServer` over
`InMemoryTransport.createLinkedPair()` — no transport mocking. Verified
available in `@modelcontextprotocol/sdk` 1.29.0.

**Verified SDK behaviour, do not assume otherwise:** invalid tool arguments do
**not** throw. `callTool` resolves with `{ isError: true }` and the validation
message in `content[0].text`. Assert `res.isError`, never `.toThrow()`.

- [ ] **Step 1: Write `src/mcp.ts`**

```typescript
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { search, K_DEFAULT } from "./search.ts";
import {
  saveNote, getNote, updateNote, recentNotes, overview,
  nearDuplicate, relatedNotes, renderLine, renderNote,
} from "./notes.ts";
import { NOTE_TYPES } from "./types.ts";

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });

export function buildServer(db: Database): McpServer {
  const server = new McpServer({ name: "brain", version: "3.0.0" });

  server.registerTool(
    "brain_search",
    {
      description:
        "Search the persistent knowledge base (past issue resolutions, runbooks, how-things-work notes, project context). " +
        "Use before debugging anything that might have happened before, and whenever a site/env/tool is unfamiliar. " +
        "Matching is keyword-based over titles, tags and bodies — lead with distinctive terms such as identifiers, " +
        "error strings, hostnames or file names rather than a full sentence. If the first search misses, re-query with " +
        "synonyms or a different distinctive term rather than giving up.",
      inputSchema: {
        query: z.string().describe("Distinctive keywords. Full sentences work but keywords work better."),
        k: z.number().int().min(1).max(25).optional().describe(`Max results (default ${K_DEFAULT}).`),
        project: z.string().optional().describe("Optional project slug filter."),
        type: z.enum(NOTE_TYPES).optional().describe("Optional note type filter."),
        site: z.string().optional().describe("Optional site/env filter."),
        tag: z.string().optional().describe("Optional tag filter."),
      },
    },
    async ({ query, k, project, type, site, tag }) => {
      const filters = Object.fromEntries(
        Object.entries({ project, type, site, tag }).filter(([, v]) => v !== undefined),
      );
      const r = search(db, query, k ?? K_DEFAULT, filters);
      if (r.hits.length === 0) return text(r.message ?? "no hits");

      const body = r.hits
        .map((h) => `${renderLine(h.note)}\n   ${h.snippet}`)
        .join("\n");
      // A looser match is surfaced, not hidden: the agent should know that only
      // some of its terms matched before it trusts the ranking.
      // Tell the agent how much of what it is reading actually matched every
      // term. A silent mix of full and partial matches invites it to trust a
      // backfilled result as much as a full one.
      const note =
        r.fullMatchCount === 0
          ? "(loose match: no note contained all terms, so these matched any of them)"
          : r.fullMatchCount < r.hits.length
            ? `(${r.fullMatchCount} of ${r.hits.length} matched all terms; the rest matched only some)`
            : "";
      return text(note ? `${note}\n${body}` : body);
    },
  );

  server.registerTool(
    "brain_get",
    {
      description: "Fetch the full text of one note by id (ids come from brain_search/brain_recent).",
      inputSchema: { id: z.number().int().describe("Note id.") },
    },
    async ({ id }) => {
      const n = getNote(db, id);
      if (!n) return text(`no note with id ${id}`);
      // Related notes are a bonus, never the reason a fetch fails.
      let section: string[] = [];
      try {
        const rel = relatedNotes(db, n);
        section = [
          ...rel.outbound.map((r) => `→ ${renderLine(r)}`),
          ...rel.inbound.map((r) => `← ${renderLine(r)}`),
        ];
      } catch { /* ignore */ }
      return text(section.length ? `${renderNote(n)}\n\n## Related\n${section.join("\n")}` : renderNote(n));
    },
  );

  server.registerTool(
    "brain_save",
    {
      description:
        "Save a new note to the knowledge base. Prefer a specific, searchable title — it is weighted highest in " +
        "retrieval. Refuses a near-duplicate of an existing note unless force is set.",
      inputSchema: {
        title: z.string().min(3),
        body: z.string().min(1),
        type: z.enum(NOTE_TYPES).optional(),
        project: z.string().optional(),
        site: z.string().optional(),
        jira: z.string().optional(),
        tags: z.array(z.string()).optional(),
        force: z.boolean().optional().describe("Save even if a near-duplicate already exists."),
      },
    },
    async ({ force, ...input }) => {
      if (!force) {
        const dup = nearDuplicate(db, input.title, input.body);
        if (dup) {
          return text(
            `Not saved — this looks like note ${dup.note.id} (${dup.score.toFixed(2)} similarity):\n` +
              `  ${renderLine(dup.note)}\n\n` +
              `Pick one:\n` +
              `  - same finding, more detail -> brain_update {id: ${dup.note.id}, append: "..."}\n` +
              `  - this CONTRADICTS it       -> brain_save with force: true, then brain_update {id: ${dup.note.id}, archive: true, supersededBy: <new id>}\n` +
              `  - genuinely separate        -> brain_save with force: true`,
          );
        }
      }
      const n = saveNote(db, input);
      return text(`Saved note ${n.id}: ${n.title}`);
    },
  );

  server.registerTool(
    "brain_update",
    {
      description:
        "Patch an existing note by id: replace fields, append to the body, or archive it.",
      inputSchema: {
        id: z.number().int(),
        title: z.string().optional(),
        body: z.string().optional(),
        append: z.string().optional().describe("Append this to the existing body."),
        type: z.enum(NOTE_TYPES).optional(),
        project: z.string().optional(),
        site: z.string().optional(),
        jira: z.string().optional(),
        tags: z.array(z.string()).optional(),
        archive: z.boolean().optional(),
        supersededBy: z.number().int().nullable().optional().describe(
          "Id of the note that replaces this one. Use with archive:true when a new finding CONTRADICTS this note, " +
            "rather than editing the old one into silence — the superseded note keeps its history and points readers forward.",
        ),
      },
    },
    async (input) => {
      const n = updateNote(db, input);
      return text(n ? `Updated note ${n.id}: ${n.title}` : `no note with id ${input.id}`);
    },
  );

  server.registerTool(
    "brain_recent",
    {
      description: "List the most recently updated notes (optionally filtered by project/type/tag).",
      inputSchema: {
        n: z.number().int().min(1).max(50).optional(),
        project: z.string().optional(),
        type: z.enum(NOTE_TYPES).optional(),
        tag: z.string().optional(),
      },
    },
    async ({ n, project, type, tag }) => {
      const notes = recentNotes(db, n ?? 10, { project, type, tag });
      return text(notes.length ? notes.map((x) => renderLine(x)).join("\n") : "no notes");
    },
  );

  server.registerTool(
    "brain_overview",
    {
      description:
        "Snapshot of the knowledge base: totals, counts by type and project, most recent notes. " +
        "Use to see what the brain covers before searching.",
      inputSchema: {},
    },
    async () => {
      const o = overview(db);
      return text(
        [
          "# Brain overview",
          `notes: ${o.totals.active} active, ${o.totals.archived} archived`,
          "",
          "## By type",
          ...o.byType.map((r) => `${r.type}: ${r.n}`),
          "",
          "## By project",
          ...o.byProject.map((r) => `${r.project}: ${r.n}`),
          "",
          "## Recent",
          ...o.recent.map((n) => renderLine(n)),
        ].join("\n"),
      );
    },
  );

  return server;
}
```

- [ ] **Step 2: Write `test/mcp.test.ts`**

```typescript
import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDb } from "../src/db.ts";
import { saveNote } from "../src/notes.ts";
import { buildServer } from "../src/mcp.ts";

/** A real client talking to a real server over an in-memory pipe. No mocks. */
async function connect() {
  const db = openDb(":memory:");
  saveNote(db, {
    title: "Where entellitrak reads the license file path from",
    body: "The path comes from entellitrak.license.file. Related: [id 2].",
    type: "how-it-works", project: "etk-sandbox", tags: ["etk", "config"],
  });
  saveNote(db, {
    title: "RDO records silently skipped on EAB import",
    body: "The exclude list is read from the importing site.",
    type: "troubleshooting", project: "ra-tx-hhsc-dev",
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await buildServer(db).connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  return { client, db };
}

const textOf = (res: any) => String(res.content[0].text);

test("exposes exactly the six brain tools", async () => {
  const { client } = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  expect(names).toEqual([
    "brain_get", "brain_overview", "brain_recent",
    "brain_save", "brain_search", "brain_update",
  ]);
  await client.close();
});

test("brain_search declares query as its only required argument", async () => {
  const { client } = await connect();
  const tool = (await client.listTools()).tools.find((t) => t.name === "brain_search")!;
  expect((tool.inputSchema as any).required).toEqual(["query"]);
  await client.close();
});

test("brain_search returns rendered hits", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_search", arguments: { query: "entellitrak license" } }));
  expect(out).toContain("[id 1");
  expect(out).toContain("Where entellitrak reads");
  await client.close();
});

test("brain_search reports a generic query rather than dumping the corpus", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_search", arguments: { query: "how do I do that" } }));
  expect(out).toMatch(/too generic/);
  await client.close();
});

test("brain_search says how many results matched every term", async () => {
  const { client } = await connect();
  // Three terms on purpose: "entellitrak license read" AND-matches note 1 only,
  // while note 2 ("...is read from the importing site") joins via the OR
  // backfill — producing the MIXED case this message exists for. A two-term
  // query here AND-matches note 1 alone, which is the all-full case and
  // correctly emits no prefix at all.
  const out = textOf(await client.callTool({ name: "brain_search", arguments: { query: "entellitrak license read" } }));
  expect(out).toMatch(/1 of 2 matched all terms/);
  await client.close();
});

test("brain_search labels a loose match so the agent knows the ranking is weaker", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_search", arguments: { query: "entellitrak importing" } }));
  expect(out).toContain("loose match");
  await client.close();
});

test("brain_search honours a project filter", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({
    name: "brain_search", arguments: { query: "read", project: "ra-tx-hhsc-dev" },
  }));
  expect(out).not.toContain("[id 1");
  await client.close();
});

test("brain_get returns the note and its related section", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_get", arguments: { id: 1 } }));
  expect(out).toContain("Where entellitrak reads");
  expect(out).toContain("## Related");
  expect(out).toContain("[id 2");
  await client.close();
});

test("brain_get reports a missing id without failing the call", async () => {
  const { client } = await connect();
  const res: any = await client.callTool({ name: "brain_get", arguments: { id: 999 } });
  expect(res.isError).toBeFalsy();
  expect(textOf(res)).toContain("no note with id 999");
  await client.close();
});

test("brain_save stores a genuinely new note", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({
    name: "brain_save",
    arguments: { title: "Maven bootstrap hangs on dependency resolution", body: "The gradle cache was cold." },
  }));
  expect(out).toMatch(/Saved note 3/);
  await client.close();
});

test("brain_save refuses a near-duplicate and offers the three-way menu", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({
    name: "brain_save",
    arguments: {
      title: "Where entellitrak reads the license file path from",
      body: "The path comes from entellitrak.license.file. Related: [id 2].",
    },
  }));
  expect(out).toContain("Not saved");
  expect(out).toContain("brain_update");
  expect(out).toContain("supersededBy");
  expect(out).toContain("force: true");
  await client.close();
});

test("brain_save with force overrides the near-duplicate refusal", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({
    name: "brain_save",
    arguments: {
      title: "Where entellitrak reads the license file path from",
      body: "The path comes from entellitrak.license.file. Related: [id 2].",
      force: true,
    },
  }));
  expect(out).toMatch(/Saved note 3/);
  await client.close();
});

test("brain_update appends to a body", async () => {
  const { client, db } = await connect();
  await client.callTool({ name: "brain_update", arguments: { id: 2, append: "Confirmed again today." } });
  expect((db.query("SELECT body FROM note WHERE id=2").get() as any).body).toContain("Confirmed again today.");
  await client.close();
});

test("brain_recent lists notes newest first", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_recent", arguments: { n: 5 } }));
  expect(out).toContain("[id 2");
  await client.close();
});

test("brain_overview reports totals and groupings", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_overview", arguments: {} }));
  expect(out).toContain("2 active");
  expect(out).toContain("how-it-works");
  expect(out).toContain("etk-sandbox");
  await client.close();
});

test("invalid arguments come back as an error result, not a thrown exception", async () => {
  const { client } = await connect();
  // Verified SDK behaviour: validation failures resolve with isError, never throw.
  const res: any = await client.callTool({ name: "brain_search", arguments: { k: 3 } });
  expect(res.isError).toBe(true);
  expect(textOf(res)).toContain("query");
  await client.close();
});

test("an unknown tool is rejected", async () => {
  const { client } = await connect();
  const res: any = await client.callTool({ name: "brain_nope", arguments: {} });
  expect(res.isError).toBe(true);
  await client.close();
});
```

- [ ] **Step 3: Run the tests**

Run: `cd ~/code/brain && bun test test/mcp.test.ts`
Expected: PASS, 17 tests

If `brain_search labels a loose match` fails, check that the OR-fallback branch
in `search()` sets `matchMode: "any"` and that `mcp.ts` prefixes the output —
that pairing is the only thing telling the agent its ranking is weaker.

- [ ] **Step 4: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "feat: six MCP tools over the sqlite corpus"
```

---

### Task 9: CLI entrypoint

**Files:**
- Create: `~/code/brain/src/main.ts`
- Test: `~/code/brain/test/cli.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 1, 3, 6, 7, 8; `exportBundle`/`importBundle` land in Task 10 and are imported lazily.
- Produces: the `brain` executable's command surface.

The tests spawn the real CLI as a subprocess with `BRAIN_DB` pointed at a temp
database, asserting on exit codes and streams. Nothing is mocked — mocking
`process.argv` and `Bun.spawnSync` would assert the mock, not the wiring, and
the stdout-discipline rule can only be checked on a real process.

- [ ] **Step 1: Write `src/main.ts`**

Transfer subcommands are wired here but their implementation arrives in Task 10;
the dynamic `import()` means the file still runs until then, and the commands
fail with a clear module error rather than breaking every other subcommand.

```typescript
#!/usr/bin/env bun
/**
 * Single binary entrypoint.
 *
 * CRITICAL for `mcp`: stdout is the JSON-RPC stream. Anything else written
 * there corrupts the protocol, so every diagnostic in this process goes to
 * stderr.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { openDb, dbPath, SCHEMA_VERSION } from "./db.ts";
import { search } from "./search.ts";
import { getNote, updateNote, renderLine, renderNote } from "./notes.ts";
import { buildServer } from "./mcp.ts";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};
const has = (name: string) => rest.includes(name);

switch (cmd) {
  case "mcp": {
    const server = buildServer(openDb());
    await server.connect(new StdioServerTransport());
    console.error(`brain MCP server on stdio · ${dbPath()}`);
    break; // stays alive on the transport
  }

  case "search": {
    const q = flag("-q") ?? flag("--query") ?? rest.filter((a) => !a.startsWith("-")).join(" ");
    if (!q) {
      console.error('usage: brain search -q "your query" [-k 8]');
      process.exit(2);
    }
    const k = Number(flag("-k") ?? 8);
    if (!Number.isInteger(k) || k < 1) {
      console.error(`-k must be a positive whole number, got ${JSON.stringify(flag("-k"))}`);
      process.exit(2);
    }
    const r = search(openDb(), q, k);
    if (r.hits.length === 0) {
      console.error(r.message ?? "no hits");
      process.exit(1);
    }
    console.error(`match: ${r.matchMode}`);
    for (const h of r.hits) {
      console.log(renderLine(h.note, ` · ${h.score.toFixed(4)}`));
      console.log(`         ${h.snippet}`);
    }
    break;
  }

  case "get": {
    const id = Number(rest[0]);
    if (!Number.isFinite(id)) {
      console.error(`usage: brain get <id> — got ${JSON.stringify(rest[0] ?? "")}`);
      process.exit(2);
    }
    const n = getNote(openDb(), id);
    if (!n) {
      console.error(`no note with id ${id}`);
      process.exit(1);
    }
    console.log(renderNote(n));
    break;
  }

  case "edit": {
    const { renderMarkdown, parseMarkdown } = await import("./transfer.ts");
    const db = openDb();
    const id = Number(rest[0]);
    const n = getNote(db, id);
    if (!n) {
      console.error(`no note with id ${id}`);
      process.exit(1);
    }
    const tmp = `${process.env.TMPDIR ?? "/tmp"}/brain-${id}.md`;
    await Bun.write(tmp, renderMarkdown(n));
    const editor = process.env.EDITOR ?? "vi";
    const p = Bun.spawnSync([editor, tmp], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    if (p.exitCode !== 0) {
      console.error(`${editor} exited ${p.exitCode}; nothing saved`);
      process.exit(1);
    }
    const edited = parseMarkdown(await Bun.file(tmp).text());
    // Every field parseMarkdown understands is written back. Omitting
    // status/superseded_by silently discarded edits the user could see in the
    // file they had just saved.
    updateNote(db, {
      id,
      title: edited.title,
      body: edited.body,
      type: edited.type,
      project: edited.project,
      site: edited.site,
      jira: edited.jira,
      tags: edited.tags,
      archive: edited.status === "archived",
      supersededBy: edited.superseded_by,
    });
    console.error(`updated note ${id}`);
    break;
  }

  case "export": {
    const { exportBundle, exportMarkdownDir } = await import("./transfer.ts");
    const db = openDb();
    const target = rest.find((a) => !a.startsWith("-"));
    const r = has("--markdown") ? exportMarkdownDir(db, target) : exportBundle(db, target);
    console.error(`${r.count} notes -> ${r.path}`);
    break;
  }

  case "import": {
    const { importBundle, importMarkdownDir } = await import("./transfer.ts");
    const src = rest.find((a) => !a.startsWith("-"));
    if (!src) {
      console.error("usage: brain import <bundle.tar.gz> | brain import --from-markdown <dir>");
      process.exit(2);
    }
    const n = has("--from-markdown")
      ? await importMarkdownDir(src, { force: has("--force") })
      : await importBundle(src, { force: has("--force") });
    console.error(`imported ${n} notes`);
    break;
  }

  case "install": {
    const bin = process.execPath;
    // remove-then-add is the idempotent form: `add` alone fails if the entry
    // already exists, and there is no `--force` on it.
    Bun.spawnSync(["claude", "mcp", "remove", "brain", "-s", "user"], { stderr: "ignore" });
    const p = Bun.spawnSync(["claude", "mcp", "add", "brain", "-s", "user", "--", bin, "mcp"], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if (p.exitCode !== 0) {
      console.error("failed — is the `claude` CLI on PATH?");
      process.exit(1);
    }
    console.error(`registered: ${bin} mcp`);
    break;
  }

  case "doctor": {
    const path = dbPath();
    console.log(`db:      ${path}`);
    const db = openDb();
    const { user_version } = db.query("PRAGMA user_version").get() as any;
    console.log(`schema:  v${user_version} (binary knows v${SCHEMA_VERSION})`);
    const active = (db.query("SELECT count(*) c FROM note WHERE status='active'").get() as any).c;
    console.log(`notes:   ${active} active`);
    const integrity = db.query("PRAGMA integrity_check").get() as any;
    console.log(`sqlite:  ${integrity.integrity_check}`);

    // TWO fts checks, because they catch different failures and the obvious one
    // catches neither. Verified against a deliberately wiped index:
    //   bare 'integrity-check'        -> passes. Blind. Detects nothing.
    //   'integrity-check' with rank 1 -> "database disk image is malformed"
    //   canary MATCH                  -> 0 hits
    // rank 1 finds structural corruption. The canary finds an index that is
    // structurally valid but does not actually contain the corpus — what a
    // failed rebuild or a half-applied migration looks like, and the state in
    // which every search silently returns nothing.
    let ftsOk = true;
    try {
      db.exec(`INSERT INTO note_fts(note_fts, rank) VALUES('integrity-check', 1)`);
    } catch (e) {
      console.log(`fts:     CORRUPT — ${(e as Error).message}`);
      ftsOk = false;
    }
    if (ftsOk) {
      // Not filtered to active, matching assertSearchable: an all-archived
      // corpus would leave the canary null and silently skip the check.
      const canary = db.query("SELECT id, title FROM note ORDER BY id LIMIT 1").get() as any;
      const token = (String(canary.title).toLowerCase().match(/[a-z]{5,}/g) ?? [])[0];
      if (token) {
        const hits = (
          db.query("SELECT count(*) c FROM note_fts WHERE note_fts MATCH ?").get(`"${token}"`) as any
        ).c;
        if (hits === 0) {
          console.log(`fts:     STALE — searching "${token}" from note ${canary.id} finds nothing`);
          ftsOk = false;
        }
      }
    }
    if (!ftsOk) {
      console.log(`         rebuild with: brain import --from-markdown <dir>`);
      process.exit(1);
    }
    console.log(`fts:     ok`);
    break;
  }

  default:
    console.error(
      [
        "brain — persistent knowledge base for Claude Code",
        "",
        "  brain mcp                        run the stdio MCP server",
        '  brain search -q "..." [-k 8]     query the brain',
        "  brain get <id>                   print one note",
        "  brain edit <id>                  edit one note in $EDITOR",
        "  brain export [path.tar.gz]       bundle -> ~/Downloads by default",
        "  brain export --markdown [dir]    loose .md files -> ~/Downloads by default",
        "  brain import <path.tar.gz>       restore a bundle",
        "  brain import --from-markdown <dir>",
        "  brain install                    register the MCP server with Claude Code",
        "  brain doctor                     health check",
      ].join("\n"),
    );
    process.exit(cmd ? 2 : 0);
}
```

- [ ] **Step 2: Verify the CLI runs**

```bash
cd ~/code/brain
BRAIN_DB="$HOME/.local/share/brain/notes.db" bun run src/main.ts doctor
```
Expected: db path, `schema: v1`, `notes: 126 active`, `sqlite: ok`, `fts: ok`

- [ ] **Step 3: Verify search from the CLI**

```bash
cd ~/code/brain
BRAIN_DB="$HOME/.local/share/brain/notes.db" bun run src/main.ts search -q "eab import skipped records"
```
Expected: `match: all` (or `any`) and a ranked list including note 133.

- [ ] **Step 4: Verify the MCP handshake end to end**

```bash
cd ~/code/brain
printf '%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | BRAIN_DB="$HOME/.local/share/brain/notes.db" bun run src/main.ts mcp 2>/dev/null
```
Expected: two JSON-RPC responses on stdout, the second listing exactly six tools:
`brain_search`, `brain_get`, `brain_save`, `brain_update`, `brain_recent`, `brain_overview`.
**Nothing but JSON may appear on stdout** — if you see the startup banner there, a diagnostic is going to the wrong stream.

- [ ] **Step 5: Write `test/cli.test.ts`**

```typescript
import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { saveNote } from "../src/notes.ts";

const DB = join(mkdtempSync(join(tmpdir(), "brain-cli-")), "notes.db");
const MAIN = new URL("../src/main.ts", import.meta.url).pathname;

beforeAll(() => {
  const db = openDb(DB);
  saveNote(db, {
    title: "RDO records silently skipped on EAB import",
    body: "The exclude list is read from the importing site.",
    type: "troubleshooting", project: "ra-tx-hhsc-dev",
  });
  db.close();
});

async function run(...args: string[]) {
  const p = Bun.spawn(["bun", "run", MAIN, ...args], {
    env: { ...process.env, BRAIN_DB: DB },
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { code: await p.exited, stdout, stderr };
}

test("doctor reports the db, schema version and note count", async () => {
  const r = await run("doctor");
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("schema:  v1");
  expect(r.stdout).toContain("1 active");
  expect(r.stdout).toContain("sqlite:  ok");
  expect(r.stdout).toContain("fts:     ok");
});

test("no subcommand prints usage and exits 0", async () => {
  const r = await run();
  expect(r.code).toBe(0);
  expect(r.stderr).toContain("brain mcp");
});

test("an unknown subcommand exits 2", async () => {
  const r = await run("nonsense");
  expect(r.code).toBe(2);
});

test("search prints the match mode and a hit", async () => {
  const r = await run("search", "-q", "eab import exclude list");
  expect(r.code).toBe(0);
  expect(r.stderr).toContain("match:");
  expect(r.stdout).toContain("[id 1");
});

test("search exits 1 when nothing matches", async () => {
  const r = await run("search", "-q", "kubernetes helm chart");
  expect(r.code).toBe(1);
});

test("get prints a note", async () => {
  const r = await run("get", "1");
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("RDO records silently skipped");
});

test("get exits 1 for a missing id", async () => {
  const r = await run("get", "999");
  expect(r.code).toBe(1);
});

test("doctor detects a wiped FTS index instead of reporting ok", async () => {
  // doctor's entire job. The bare `integrity-check` passes on a wiped index —
  // verified — so this test is what stops that blindness coming back.
  const dir = mkdtempSync(join(tmpdir(), "brain-fts-"));
  const wiped = join(dir, "wiped.db");
  const db = openDb(wiped);
  saveNote(db, { title: "Entellitrak license path", body: "read from config" });
  db.exec("INSERT INTO note_fts(note_fts) VALUES('delete-all')");
  db.close();

  const p = Bun.spawn(["bun", "run", MAIN, "doctor"], {
    env: { ...process.env, BRAIN_DB: wiped },
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
  });
  const out = await new Response(p.stdout).text();
  expect(await p.exited).not.toBe(0);
  expect(out).toMatch(/CORRUPT|STALE/);
});

test("doctor reports ok on a healthy database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-ok-"));
  const healthy = join(dir, "ok.db");
  const db = openDb(healthy);
  saveNote(db, { title: "Entellitrak license path", body: "read from config" });
  db.close();

  const p = Bun.spawn(["bun", "run", MAIN, "doctor"], {
    env: { ...process.env, BRAIN_DB: healthy },
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
  });
  const out = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  expect(out).toContain("fts:     ok");
});

test("a non-numeric -k is rejected rather than crashing in SQLite", async () => {
  const r = await run("search", "-q", "eab import", "-k", "abc");
  expect(r.code).toBe(2);
  expect(r.stderr).toMatch(/-k must be a positive number/);
  expect(r.stderr).not.toMatch(/SQLiteError|at .*\.ts:/);
});

test("a non-numeric get id is rejected with usage, not 'id NaN'", async () => {
  const r = await run("get", "abc");
  expect(r.code).toBe(2);
  expect(r.stderr).toMatch(/usage: brain get/);
  expect(r.stdout).not.toContain("NaN");
});

test("mcp writes ONLY JSON-RPC to stdout", async () => {
  // The single most important property of this binary: anything non-JSON on
  // stdout corrupts the protocol and breaks every Claude Code session.
  const p = Bun.spawn(["bun", "run", MAIN, "mcp"], {
    env: { ...process.env, BRAIN_DB: DB },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  p.stdin.write(
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}\n' +
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
  );
  await p.stdin.end();

  const stdout = await new Response(p.stdout).text();
  const stderr = await new Response(p.stderr).text();
  p.kill();

  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  expect(lines.length).toBeGreaterThanOrEqual(2);
  for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();

  const listed = lines.map((l) => JSON.parse(l)).find((m) => m.id === 2);
  expect(listed.result.tools.map((t: any) => t.name).sort()).toEqual([
    "brain_get", "brain_overview", "brain_recent",
    "brain_save", "brain_search", "brain_update",
  ]);
  // The startup banner must exist, and must be on stderr.
  expect(stderr).toContain("brain MCP server on stdio");
});
```

- [ ] **Step 6: Run the tests**

Run: `cd ~/code/brain && bun test test/cli.test.ts`
Expected: PASS, 12 tests

If the `mcp writes ONLY JSON-RPC to stdout` test fails, a diagnostic is going to
the wrong stream — find the `console.log` that should be `console.error`. Do not
weaken this test; it is the Global Constraint on stdout discipline.

- [ ] **Step 7: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "feat: CLI entrypoint, install, and doctor"
```

---

### Task 10: Export and import

**Files:**
- Create: `~/code/brain/src/transfer.ts`
- Test: `~/code/brain/test/transfer.test.ts`

**Interfaces:**
- Consumes: `openDb`, `rowToNote` (Task 1); `Note` (Task 1)
- Produces:
  - `renderMarkdown(n: Note): string`
  - `parseMarkdown(text: string): Note`
  - `fileName(n: Note): string`
  - `type ImportOpts = { force?: boolean; into?: string }` — `into` overrides the
    target database path; it exists so the round-trip tests can restore into a
    temp file instead of the real corpus.
  - `exportBundle(db: Database, out?: string): { path: string; count: number }`
  - `exportMarkdownDir(db: Database, dir?: string): { path: string; count: number }`
  - `importBundle(src: string, opts?: ImportOpts): Promise<number>`
  - `importMarkdownDir(dir: string, opts?: ImportOpts): Promise<number>`

  Both export functions return the resolved path and a count rather than a
  formatted message — the caller composes what the user sees, and the tests need
  the path back to feed into import.

- [ ] **Step 1: Write the failing test**

Create `test/transfer.test.ts`:

```typescript
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { saveNote, updateNote, getNote } from "../src/notes.ts";
import {
  renderMarkdown, parseMarkdown, fileName, assertSearchable,
  exportBundle, exportMarkdownDir, importBundle, importMarkdownDir,
} from "../src/transfer.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "brain-test-"));

function seeded() {
  const db = openDb(":memory:");
  saveNote(db, {
    title: "Where entellitrak reads the license file path from",
    body: "The path comes from entellitrak.license.file.\n\nSee [id 2] for the import case.",
    type: "how-it-works", project: "etk-sandbox", site: "dev", tags: ["etk", "config"],
  });
  saveNote(db, {
    title: "RDO records silently skipped on EAB import",
    body: "The exclude list is read from the importing site.",
    type: "troubleshooting", project: "ra-tx-hhsc-dev",
  });
  return db;
}

test("markdown round-trips the body byte for byte", () => {
  const db = seeded();
  const n = getNote(db, 1)!;
  expect(parseMarkdown(renderMarkdown(n)).body).toBe(n.body);
});

test("markdown does not rewrite [id N] references", () => {
  const db = seeded();
  const md = renderMarkdown(getNote(db, 1)!);
  expect(md).toContain("[id 2]");
  expect(md).not.toContain("[[");
});

test("markdown round-trips every field", () => {
  const db = seeded();
  const n = getNote(db, 1)!;
  const back = parseMarkdown(renderMarkdown(n));
  expect(back.id).toBe(n.id);
  expect(back.title).toBe(n.title);
  expect(back.type).toBe(n.type);
  expect(back.status).toBe(n.status);
  expect(back.project).toBe(n.project);
  expect(back.site).toBe(n.site);
  expect(back.tags).toEqual(n.tags);
  expect(back.created_at).toBe(n.created_at);
  expect(back.updated_at).toBe(n.updated_at);
});

test("markdown round-trips superseded_by", () => {
  const db = seeded();
  updateNote(db, { id: 1, archive: true, supersededBy: 2 });
  const back = parseMarkdown(renderMarkdown(getNote(db, 1)!));
  expect(back.superseded_by).toBe(2);
  expect(back.status).toBe("archived");
});

test("parseMarkdown rejects a file with no frontmatter", () => {
  expect(() => parseMarkdown("# just a heading\n\ntext")).toThrow(/frontmatter/);
});

test("fileName is zero-padded and slugged", () => {
  const db = seeded();
  expect(fileName(getNote(db, 1)!)).toBe("0001-where-entellitrak-reads-the-license-file-path-from.md");
});

test("bundle round-trips into a fresh database with ids preserved", async () => {
  const dir = tmp();
  try {
    const src = seeded();
    const bundle = exportBundle(src, join(dir, "b.tar.gz"));
    expect(bundle.count).toBe(2);
    const target = join(dir, "restored.db");
    const n = await importBundle(bundle.path, { into: target });
    expect(n).toBe(2);
    const db = openDb(target);
    expect((db.query("SELECT count(*) c FROM note").get() as any).c).toBe(2);
    expect(getNote(db, 1)!.title).toBe("Where entellitrak reads the license file path from");
    expect(getNote(db, 1)!.body).toBe(getNote(src, 1)!.body);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a restored bundle is searchable, so the FTS index came back", async () => {
  const dir = tmp();
  try {
    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    const target = join(dir, "restored.db");
    await importBundle(bundle.path, { into: target });
    const db = openDb(target);
    const rows = db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"entellitrak"'`).all();
    expect(rows.length).toBeGreaterThan(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markdown directory round-trips into a fresh database", async () => {
  const dir = tmp();
  try {
    const md = exportMarkdownDir(seeded(), join(dir, "md"));
    const target = join(dir, "from-md.db");
    const n = await importMarkdownDir(md.path, { into: target });
    expect(n).toBe(2);
    const db = openDb(target);
    expect(getNote(db, 1)!.tags).toEqual(["etk", "config"]);
    expect(getNote(db, 1)!.body).toContain("[id 2]");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markdown import restores a forward superseded_by reference", async () => {
  const dir = tmp();
  try {
    const src = seeded();
    updateNote(src, { id: 1, archive: true, supersededBy: 2 });
    const md = exportMarkdownDir(src, join(dir, "md"));
    const target = join(dir, "from-md.db");
    // Note 1 points forward at note 2 and is written first: this only works
    // because superseded_by is DEFERRABLE and the insert loop is one transaction.
    await importMarkdownDir(md.path, { into: target });
    expect(getNote(openDb(target), 1)!.superseded_by).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("export does not overwrite an existing file", () => {
  const dir = tmp();
  try {
    const db = seeded();
    const first = exportBundle(db, join(dir, "b.tar.gz"));
    const second = exportBundle(db, join(dir, "b.tar.gz"));
    expect(second.path).not.toBe(first.path);
    expect(second.path).toEndWith("b-2.tar.gz");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("import fails loudly if the rebuilt index is empty", async () => {
  // The count and PRAGMA integrity_check both pass on an empty index. This is
  // the assertion that makes a silently-failed rebuild an error instead of a
  // corpus you cannot search.
  const dir = tmp();
  try {
    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    const target = join(dir, "restored.db");
    await importBundle(bundle.path, { into: target });
    const db = openDb(target);
    db.exec("INSERT INTO note_fts(note_fts) VALUES('delete-all')");
    db.close();
    expect(() => assertSearchable(openDb(target), "probe")).toThrow(/index is empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("import refuses to overwrite a populated database without force", async () => {
  const dir = tmp();
  try {
    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    const target = join(dir, "live.db");
    await importBundle(bundle.path, { into: target });
    await expect(importBundle(bundle.path, { into: target })).rejects.toThrow(/already holds/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the --force backup survives an un-checkpointed WAL", async () => {
  // THE test for the Critical. A live `brain mcp` server leaves recent writes
  // in the -wal sidecar: measured, a 5-note database is 4 KB of .db against
  // 181 KB of WAL, and a copyFileSync "backup" opens with no note table at
  // all. The existing backup test could not catch this because it imports
  // first, which checkpoints — so it only ever exercised the safe state.
  const dir = tmp();
  try {
    const target = join(dir, "live.db");
    const live = openDb(target); // deliberately LEFT OPEN, WAL un-checkpointed
    for (let i = 1; i <= 5; i++) saveNote(live, { title: `Note ${i} entellitrak`, body: "content" });
    expect(statSync(`${target}-wal`).size).toBeGreaterThan(statSync(target).size);

    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    await importBundle(bundle.path, { into: target, force: true });

    const backup = readdirSync(dir).find((f) => f.startsWith("live.db.bak-"))!;
    expect(backup).toBeDefined();
    const saved = openDb(join(dir, backup));
    expect((saved.query("SELECT count(*) c FROM note").get() as any).c).toBe(5);
    live.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed markdown import leaves the existing database intact", async () => {
  // Validation happens during the inserts, so building straight into the
  // target meant one malformed .md file emptied a live database.
  const dir = tmp();
  try {
    const target = join(dir, "live.db");
    const live = openDb(target);
    saveNote(live, { title: "Existing note", body: "must survive" });
    live.close();

    const md = join(dir, "md");
    mkdirSync(md, { recursive: true });
    writeFileSync(
      join(md, "0001-broken.md"),
      `---\nid: 1\ntitle: Broken\ntype: learning\nstatus: active\ntags: []\n---\n\nno timestamps\n`,
    );
    await expect(importMarkdownDir(md, { into: target, force: true })).rejects.toThrow();

    expect((openDb(target).query("SELECT count(*) c FROM note").get() as any).c).toBe(1);
    expect(readdirSync(dir).filter((f) => f.includes(".incoming-"))).toHaveLength(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("forcing an import actually writes the backup it promises", async () => {
  // The safety-critical half of --force. Asserting only the return count would
  // pass even if the backup were never created.
  const dir = tmp();
  try {
    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    const target = join(dir, "live.db");
    await importBundle(bundle.path, { into: target });
    await importBundle(bundle.path, { into: target, force: true });
    const backups = readdirSync(dir).filter((f) => f.startsWith("live.db.bak-"));
    expect(backups).toHaveLength(1);
    // And the backup must actually hold the prior notes, not be an empty file.
    expect((openDb(join(dir, backups[0])).query("SELECT count(*) c FROM note").get() as any).c).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markdown import rejects a whitespace tag instead of splitting it", async () => {
  // Hand-edited frontmatter is untrusted input and must meet the same bar as
  // brain_save. Without joinTags here, "two words" silently becomes two tags.
  const dir = tmp();
  try {
    const md = join(dir, "md");
    mkdirSync(md, { recursive: true });
    writeFileSync(
      join(md, "0001-bad.md"),
      `---\nid: 1\ntitle: Bad\ntype: learning\nstatus: active\ntags:\n  - two words\ncreated_at: 2026-01-01T00:00:00.000Z\nupdated_at: 2026-01-01T00:00:00.000Z\n---\n\nbody\n`,
    );
    await expect(importMarkdownDir(md, { into: join(dir, "x.db") })).rejects.toThrow(/whitespace/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty-string field survives the markdown round trip as an empty string", () => {
  const db = openDb(":memory:");
  saveNote(db, { title: "T", body: "b", project: "" });
  const back = parseMarkdown(renderMarkdown(getNote(db, 1)!));
  expect(back.project).toBe("");
});

test("import replaces a populated database when forced", async () => {
  const dir = tmp();
  try {
    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    const target = join(dir, "live.db");
    await importBundle(bundle.path, { into: target });
    const n = await importBundle(bundle.path, { into: target, force: true });
    expect(n).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/code/brain && bun test test/transfer.test.ts`
Expected: FAIL — `Cannot find module '../src/transfer.ts'`

- [ ] **Step 3: Write `src/transfer.ts`**

```typescript
/**
 * Export and import.
 *
 * Two markdown forms exist and neither substitutes for the other: inside the
 * bundle it is a recovery path, and as a loose directory it is greppable and
 * git-able. Markdown sealed in a tarball is neither.
 *
 * Bodies are written VERBATIM. The old export.ts rewrote "[id 41]" into
 * "[[wiki-links]]" for Obsidian; that is deliberately dropped, because a
 * rewritten body does not round-trip and re-importing one would leave every
 * cross-reference unparseable by refIds() — destroying the reference graph in
 * exactly the scenario the markdown exists to survive.
 */
import { Database } from "bun:sqlite";
import {
  mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync,
  writeFileSync, readFileSync, copyFileSync, renameSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir, homedir } from "node:os";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { openDb, dbPath, rowToNote, SCHEMA_VERSION } from "./db.ts";
import { joinTags } from "./notes.ts";
import type { Note } from "./types.ts";

type ImportOpts = { force?: boolean; into?: string };

const today = () => new Date().toISOString().slice(0, 10);
const downloads = () => join(homedir(), "Downloads");

/** Never clobber: a second export on the same day becomes -2, then -3. */
function freePath(path: string): string {
  if (!existsSync(path)) return path;
  const m = /^(.*?)((?:\.tar\.gz)|(?:\.[^./]+))?$/.exec(path)!;
  const stem = m[1];
  const ext = m[2] ?? "";
  for (let i = 2; ; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!existsSync(candidate)) return candidate;
  }
}

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "untitled";

export const fileName = (n: Note) => `${String(n.id).padStart(4, "0")}-${slug(n.title)}.md`;

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** Frontmatter carries every non-derivable column, so this round-trips. */
export function renderMarkdown(n: Note): string {
  const meta: Record<string, unknown> = { id: n.id, title: n.title, type: n.type, status: n.status };
  // != null, not truthiness: an empty string is a real stored value and
  // truthiness would silently convert it to null on every round trip.
  if (n.project != null) meta.project = n.project;
  if (n.site != null) meta.site = n.site;
  if (n.jira != null) meta.jira = n.jira;
  if (n.source != null) meta.source = n.source;
  meta.tags = n.tags;
  meta.created_at = n.created_at;
  meta.updated_at = n.updated_at;
  if (n.superseded_by != null) meta.superseded_by = n.superseded_by;
  // No "# title" heading: the body must come back byte for byte.
  return `---\n${stringifyYaml(meta)}---\n\n${n.body}`;
}

export function parseMarkdown(text: string): Note {
  const m = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error("no frontmatter found — not a brain markdown note");
  const meta = parseYaml(m[1]) as any;
  return {
    id: Number(meta.id),
    title: String(meta.title),
    body: m[2],
    type: meta.type ?? "session-summary",
    status: meta.status ?? "active",
    project: meta.project ?? null,
    site: meta.site ?? null,
    jira: meta.jira ?? null,
    source: meta.source ?? null,
    tags: meta.tags ?? [],
    superseded_by: meta.superseded_by ?? null,
    created_at: meta.created_at,
    updated_at: meta.updated_at,
  };
}

const allNotes = (db: Database): Note[] =>
  (db.query("SELECT * FROM note ORDER BY id").all() as any[]).map(rowToNote);

function writeMarkdownInto(db: Database, dir: string): number {
  mkdirSync(dir, { recursive: true });
  const notes = allNotes(db);
  for (const n of notes) writeFileSync(join(dir, fileName(n)), renderMarkdown(n));
  return notes.length;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** Loose .md files. Defaults to ~/Downloads/brain-YYYY-MM-DD/. */
export function exportMarkdownDir(db: Database, dir?: string): { path: string; count: number } {
  const path = freePath(dir ?? join(downloads(), `brain-${today()}`));
  return { path, count: writeMarkdownInto(db, path) };
}

/** Bundle: notes.db + notes/*.md + manifest.json. Defaults to ~/Downloads. */
export function exportBundle(db: Database, out?: string): { path: string; count: number } {
  const path = freePath(out ?? join(downloads(), `brain-${today()}.tar.gz`));
  mkdirSync(dirname(path), { recursive: true });
  const stage = mkdtempSync(join(tmpdir(), "brain-export-"));
  try {
    // VACUUM INTO, not a file copy: atomic, WAL-consistent, and compacted.
    db.exec(`VACUUM INTO '${join(stage, "notes.db").replace(/'/g, "''")}'`);
    const count = writeMarkdownInto(db, join(stage, "notes"));
    writeFileSync(
      join(stage, "manifest.json"),
      JSON.stringify(
        { schemaVersion: SCHEMA_VERSION, noteCount: count, exportedAt: new Date().toISOString() },
        null,
        2,
      ),
    );
    const p = Bun.spawnSync(["tar", "-czf", path, "-C", stage, "."], { stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`tar failed: ${p.stderr.toString()}`);
    return { path, count };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/**
 * Prove the index actually CONTAINS the corpus after a load.
 *
 * A row count and `PRAGMA integrity_check` both pass on a database whose FTS
 * index is empty — verified against a deliberately wiped index, where every
 * search silently returns nothing while the notes are all still there. So does
 * the bare `integrity-check`; only rank 1 sees structural damage, and only a
 * real MATCH sees an index that is structurally valid but empty. Import is
 * exactly where that happens: a `'rebuild'` that quietly does nothing leaves a
 * database that opens fine, counts fine, and finds nothing.
 */
export function assertSearchable(db: Database, where: string): void {
  // Not filtered to active: an all-archived corpus would leave the canary null
  // and fall through to the structural check, producing the generic
  // "disk image is malformed" this ordering exists to avoid.
  const canary = db.query("SELECT id, title FROM note ORDER BY id LIMIT 1").get() as any;
  if (canary) {
    const token = (String(canary.title).toLowerCase().match(/[a-z]{5,}/g) ?? [])[0];
    if (token) {
      const hits = (
        db.query("SELECT count(*) c FROM note_fts WHERE note_fts MATCH ?").get(`"${token}"`) as any
      ).c;
      if (hits === 0) {
        throw new Error(
          `${where}: the FTS index is empty — searching "${token}" from note ${canary.id} finds nothing`,
        );
      }
    }
  }
  // Runs AFTER the canary, not before. On an index emptied out from under a
  // populated content table, this rank-1 check ALSO throws — SQLite reports the
  // content/index mismatch as "database disk image is malformed". That is real
  // and still worth checking, but it describes the symptom rather than the
  // cause, so the canary gets first refusal and reports what actually happened.
  db.exec(`INSERT INTO note_fts(note_fts, rank) VALUES('integrity-check', 1)`);
}

/** Refuse to land on a populated database unless forced; back it up if forced. */
function guardTarget(target: string, force: boolean): void {
  if (!existsSync(target)) return;
  // readonly first, but fall back to read-write: opening a WAL-mode database
  // whose -shm is absent (a hand-copied .db, which is exactly what someone
  // carrying notes on a USB stick produces) cannot be read readonly.
  //
  // The try MUST wrap the QUERY, not just `new Database(...)`. bun:sqlite's
  // open is LAZY — verified: the constructor returns fine and the FIRST QUERY
  // throws "unable to open database file". A catch around the constructor
  // alone catches nothing, the throw escapes, and --force can never help
  // because the guard never reaches the point of reporting "already holds N".
  const countNotes = (db: Database): number => {
    const has = (db.query("SELECT count(*) c FROM sqlite_master WHERE name='note'").get() as any).c > 0;
    return has ? (db.query("SELECT count(*) c FROM note").get() as any).c : 0;
  };
  let count: number;
  try {
    const db = new Database(target, { readonly: true });
    count = countNotes(db);
    db.close();
  } catch {
    const db = new Database(target);
    count = countNotes(db);
    db.close();
  }
  if (count === 0) return;
  if (!force) {
    throw new Error(`${target} already holds ${count} notes — pass --force to replace it (it will be backed up first)`);
  }
  const backup = `${target}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  // VACUUM INTO, never copyFileSync. A live `brain mcp` server leaves recent
  // writes in the -wal sidecar — measured: a 5-note database was 4 KB of .db
  // against 181 KB of WAL. copyFileSync grabs only the .db, so the "backup"
  // opens with NO note table at all, and the import then deletes the -wal that
  // held everything. Reproduced end to end: 5 notes in, 0 notes anywhere after,
  // and doctor reported ok. The refusal message steers users straight here.
  const src = new Database(target); // read-write: reading the WAL requires it
  try {
    src.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  } finally {
    src.close();
  }
  const saved = (() => {
    const b = new Database(backup, { readonly: true });
    try { return (b.query("SELECT count(*) c FROM note").get() as any).c; } finally { b.close(); }
  })();
  if (saved !== count) {
    throw new Error(`refusing to continue: backup holds ${saved} notes but the database holds ${count}`);
  }
  console.error(`backed up ${count} existing notes -> ${backup}`);
}

export async function importBundle(src: string, opts: ImportOpts = {}): Promise<number> {
  const target = opts.into ?? dbPath();
  const stage = mkdtempSync(join(tmpdir(), "brain-import-"));
  try {
    const p = Bun.spawnSync(["tar", "-xzf", src, "-C", stage], { stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`tar failed: ${p.stderr.toString()}`);

    const manifest = JSON.parse(readFileSync(join(stage, "manifest.json"), "utf8"));
    if (manifest.schemaVersion > SCHEMA_VERSION) {
      throw new Error(
        `bundle schema v${manifest.schemaVersion} is newer than this brain (v${SCHEMA_VERSION}) — upgrade the binary`,
      );
    }

    guardTarget(target, opts.force ?? false);
    mkdirSync(dirname(target), { recursive: true });

    // Stage BESIDE the target, never rename straight out of TMPDIR.
    // renameSync cannot cross filesystems, and on Linux /tmp is tmpfs while
    // $HOME is on disk — the default layout — so a direct rename fails with
    // EXDEV on exactly the fresh machine this command exists to serve. Worse,
    // the old code deleted the target FIRST, so that failure destroyed the
    // database it was replacing.
    //
    // copyFileSync crosses devices; the final rename is same-directory and
    // therefore atomic. The existing database is not removed until the
    // replacement is already sitting next to it.
    const staged = `${target}.incoming-${process.pid}`;
    try {
      copyFileSync(join(stage, "notes.db"), staged);
      // Sidecars go too: a stale -wal against a replaced db is corruption.
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${target}${suffix}`, { force: true });
      renameSync(staged, target);
    } catch (e) {
      rmSync(staged, { force: true });
      throw e;
    }

    const db = openDb(target); // runs migrate()
    db.exec(`INSERT INTO note_fts(note_fts) VALUES('rebuild')`);
    const count = (db.query("SELECT count(*) c FROM note").get() as any).c;
    if (count !== manifest.noteCount) {
      throw new Error(`bundle claims ${manifest.noteCount} notes but the database holds ${count}`);
    }
    const integrity = (db.query("PRAGMA integrity_check").get() as any).integrity_check;
    if (integrity !== "ok") throw new Error(`integrity_check failed: ${integrity}`);
    // The count and integrity_check above both pass on an empty index, so the
    // 'rebuild' is only proven by actually searching.
    assertSearchable(db, "import");
    // Close before returning: openDb put the database in WAL mode, and leaving
    // an un-checkpointed -wal behind makes the next readonly open fail.
    db.close();
    return count;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export async function importMarkdownDir(dir: string, opts: ImportOpts = {}): Promise<number> {
  const target = opts.into ?? dbPath();
  const notes = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => parseMarkdown(readFileSync(join(dir, f), "utf8")));

  guardTarget(target, opts.force ?? false);

  // Build into a staged file and rename on success, mirroring importBundle.
  // Row-level validation (joinTags, NOT NULL) happens during the inserts BELOW,
  // so deleting the target first means a single malformed .md file leaves the
  // user with nothing. Measured: one file missing created_at emptied a live
  // 2-note database.
  const staged = `${target}.incoming-${process.pid}`;
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${staged}${suffix}`, { force: true });
  const db = openDb(staged);
  const ins = db.query(`
    INSERT INTO note (id,title,body,type,status,project,site,jira,source,tags,
                      superseded_by,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  // One transaction: superseded_by is DEFERRABLE INITIALLY DEFERRED, so a note
  // pointing at a higher id is legal only until COMMIT.
  db.transaction(() => {
    for (const n of notes) {
      ins.run(
        n.id, n.title, n.body, n.type, n.status,
        n.project, n.site, n.jira, n.source,
        joinTags(n.tags), n.superseded_by, n.created_at, n.updated_at,
      );
    }
  })();
  // Triggers populate the index on insert; prove it rather than assume it.
  assertSearchable(db, "import --from-markdown");
  const loaded = (db.query("SELECT count(*) c FROM note").get() as any).c;
  db.close(); // checkpoint the WAL, same reason as importBundle
  // Only now is the existing database replaced.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${target}${suffix}`, { force: true });
  renameSync(staged, target);
  return loaded;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd ~/code/brain && bun test`
Expected: PASS — all eight test files (db, query, search, notes, dup, mcp, cli, transfer)

- [ ] **Step 5: Prove the round trip on the real 126-note corpus**

```bash
cd ~/code/brain
BRAIN_DB="$HOME/.local/share/brain/notes.db" bun run src/main.ts export /tmp/brain-rt.tar.gz
BRAIN_DB=/tmp/brain-restored.db bun run src/main.ts import /tmp/brain-rt.tar.gz
BRAIN_DB=/tmp/brain-restored.db bun run src/main.ts doctor
BRAIN_DB=/tmp/brain-restored.db bun run src/main.ts search -q "eab import skipped records"
```
Expected: `126 notes ->`, then `imported 126 notes`, then a clean doctor, then the same top hit as Task 9 Step 3.

- [ ] **Step 6: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "feat: bundle and markdown export/import with round-trip tests"
```

---

### Task 11: Ship it and tear down the old stack

**Files:**
- Create: `~/code/brain/README.md`
- Modify: `~/.claude/CLAUDE.md` — **human-run step, not for an implementer**

**Interfaces:**
- Consumes: everything
- Produces: a built, verified binary. Installation and teardown are handed to the human.

> **STOP — split ownership.** An implementer subagent runs **only Steps 1, 2, 6
> and 7** (build, verify self-contained, README, commit). It must **not** run
> Steps 3, 4, 5, 8 or 9, and must not run any command that installs the binary,
> edits `~/.claude/CLAUDE.md`, stops a container, removes a Docker volume,
> deletes an Ollama model, or moves `~/code/second-brain`.
>
> Those five steps change the user's live machine: Step 3 replaces a
> currently-connected MCP server, Step 4 edits global config that affects every
> Claude Code session, Step 5 can only be done by a human in a fresh session,
> and Steps 8-9 are irreversible — `docker compose down -v` destroys the
> pgvector volume holding the original corpus.
>
> An implementer that reaches Step 3 reports DONE and stops there.
>
> **Teardown precondition, non-negotiable:** Steps 8-9 may only run after the
> Task 4 Step 1 backup exists, the Task 4 Step 4 field-level verification
> passed, a bundle export has been taken, and Step 5's fresh-session check has
> succeeded. Four independent copies of the corpus must exist before the
> original is destroyed.

- [ ] **Step 1: Build the binary**

```bash
cd ~/code/brain
bun run build
ls -lh brain
./brain doctor
```
Expected: one file, roughly 55–70MB, and a clean doctor run against the real db.

- [ ] **Step 2: Confirm it is genuinely self-contained**

```bash
cd /tmp && ~/code/brain/brain doctor
```
Expected: identical output from outside the project directory, with no `node_modules` in reach.

---

**⛔ IMPLEMENTER STOPS HERE.** Report DONE after Step 2. Steps 3, 4, 5, 8 and 9
below are run by the human. Do not execute them, and do not run any equivalent
command.

---

- [ ] **Step 3 — HUMAN ONLY: put the binary on PATH and register it**

Replaces the currently-connected `brain` MCP server, which today points at
`~/code/second-brain/brain`.

```bash
mkdir -p ~/.local/bin
cp ~/code/brain/brain ~/.local/bin/brain
~/.local/bin/brain install
claude mcp list | grep brain
```
Expected: `brain` listed, pointing at `~/.local/bin/brain mcp`.

- [ ] **Step 4 — HUMAN ONLY: add the recall instruction to the global CLAUDE.md**

Append to `~/.claude/CLAUDE.md`:

```markdown
## Second brain

A persistent knowledge base of past issue resolutions, runbooks, how-things-work
notes and project context is available via the `brain` MCP server.

- Search it with `brain_search` before debugging anything that might have come up
  before, and whenever a site, environment or tool is unfamiliar. Matching is
  keyword-based, so lead with distinctive terms — identifiers, error strings,
  hostnames, file names. If the first search misses, try different terms.
- Save findings worth keeping with `brain_save`, using a specific, searchable
  title that states the finding itself.
```

- [ ] **Step 5 — HUMAN ONLY: verify it works from a real Claude Code session**

Start a fresh Claude Code session and ask it to search the brain for something
you know is in there, e.g. *"search the brain for the EAB import exclude list
issue"*.
Expected: it calls `brain_search` and returns note 133.

- [ ] **Step 6: Write the README**

```markdown
# brain

Persistent knowledge base for Claude Code. One binary, one SQLite file, no
services and no local models.

## Install

    bun run build
    cp brain ~/.local/bin/brain
    brain install

## Use

    brain search -q "eab import"       query from the shell
    brain get 133                      print a note
    brain edit 133                     edit in $EDITOR
    brain export                       bundle -> ~/Downloads
    brain export --markdown            loose .md -> ~/Downloads
    brain import <bundle.tar.gz>       restore on a new machine
    brain doctor                       health check

Everything else happens through the MCP tools in a Claude Code session:
`brain_search`, `brain_get`, `brain_save`, `brain_update`, `brain_recent`,
`brain_overview`.

## Moving to a new machine

    # old machine
    brain export

    # new machine, after installing the binary
    brain import ~/Downloads/brain-YYYY-MM-DD.tar.gz

Note ids are preserved, because the corpus cross-references itself as `[id 41]`.

## Design

See `docs/superpowers/specs/2026-07-31-second-brain-lite-design.md` in the
mindsquared repo. The retrieval decision is measured, not assumed — run
`bun run eval` to re-check BM25 against the recorded pgvector baseline.
```

- [ ] **Step 7: Commit**

```bash
cd ~/code/brain
git add -A
git commit -m "docs: readme and install instructions"
```

- [ ] **Step 8 — HUMAN ONLY: tear down the old stack**

**Irreversible.** `docker compose down -v` destroys the pgvector volume holding
the original corpus. Confirm all four copies exist first:

```bash
ls -lh ~/Downloads/second-brain-pg-backup-*.sql   # 1. Task 4 Step 1 pg_dump
~/.local/bin/brain doctor                          # 2. live sqlite, all notes
~/.local/bin/brain export                          # 3. bundle -> ~/Downloads
~/.local/bin/brain export --markdown               # 4. loose .md -> ~/Downloads
```

Only once all four are confirmed, and Step 5 passed:

```bash
cd ~/code/second-brain
docker compose down -v
docker volume ls | grep brain || echo "volume gone"
ollama rm nomic-embed-text
ollama rm qwen3:4b
```

- [ ] **Step 9 — HUMAN ONLY: archive the old project**

```bash
mv ~/code/second-brain ~/code/_archive-second-brain
```

Keep it until you have used the new brain for a week or two. It holds the only
copy of the tuning history and the Phase 0 baseline findings, and
`eval/BASELINE-FINDINGS.md` is worth re-reading before ever adding embeddings
back.

---

## Notes for the implementer

**The one thing that can genuinely go wrong** is Task 5. Everything before it is
mechanical; everything after it assumes BM25 was good enough. If the gate fails,
stop and work the ladder in Task 5 Step 5 — do not build Tasks 6–11 on top of a
retrieval layer you already know is weak.

**Two verified facts worth not rediscovering:**
- Unquoted `AND` in an FTS5 MATCH expression is a syntax error, not a no-op. The
  quoting in `matchExpr` is load-bearing.
- An ordinary self-referencing `REFERENCES note(id)` rejects a forward
  reference immediately. `DEFERRABLE INITIALLY DEFERRED` plus a wrapping
  transaction is what makes bulk loads work — both halves are required.

**Do not add** an injection gate, a hook, a chunk table (unless Task 5 Step 5
sends you there), a `recall_event` table, or any form of sync. Each was
considered and cut deliberately; the reasoning is in the spec's §3 and §4.
