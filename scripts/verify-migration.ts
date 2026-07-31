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
  // The same hyphenation the migration applied, from the same module, so the
  // two sides cannot drift. Without this the seven converted tags would report
  // as failures even though the migration was correct.
  check("tags", (p.tags ?? []).map(hyphenateTag).join(" "), s.tags.join(" "));
  check("superseded_by", p.superseded_by == null ? null : Number(p.superseded_by), s.superseded_by);
  check("created_at", iso(p.created_at), s.created_at);
  check("updated_at", iso(p.updated_at), s.updated_at);
}

// Every note must be searchable, or the FTS triggers did not fire on load.
const indexed = (db.query("SELECT count(*) c FROM note_fts").get() as any).c;
if (indexed !== liteRows.length) {
  problems.push(`fts index holds ${indexed} rows for ${liteRows.length} notes`);
}

if (problems.length) {
  console.error(`MIGRATION VERIFICATION FAILED — ${problems.length} problem(s):`);
  for (const p of problems.slice(0, 50)) console.error(`  ${p}`);
  process.exit(1);
}
console.error(`verified ${pgRows.length} notes: every field identical, ${indexed} indexed`);
await pg.end();
