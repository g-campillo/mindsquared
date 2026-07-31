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
//
// Measured in SQL, where the microseconds still exist. It CANNOT be measured
// from pgRows: the driver parses timestamptz into a JS Date, which is itself
// only millisecond-precision, so the microsecond baseline is already gone by
// the time a row reaches JS — and String(Date) renders to whole SECONDS
// ("Fri Jul 31 2026 13:25:58 GMT-0400", no sub-second field at all), which
// would compare distinct-seconds against distinct-milliseconds and report a
// nonsensical negative merge count. Verified against this corpus: 126 distinct
// raw, 126 distinct at ms, but only 123 distinct at second precision.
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
