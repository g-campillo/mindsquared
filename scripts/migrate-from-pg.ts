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
