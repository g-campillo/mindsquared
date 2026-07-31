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
  // carrying notes on a USB stick produces) fails to open readonly — but
  // bun:sqlite's open is LAZY, so the constructor itself never throws; only
  // the first actual query does, once it tries and fails to set up WAL
  // coordination without write access. So the try/catch has to wrap the
  // query too, not just `new Database(...)`, or the throw escapes uncaught
  // and --force can never help because the guard never gets far enough to
  // report "already holds N notes".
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
  try {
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
  } catch (e) {
    // openDb already put `staged` in WAL mode, so a validation failure here
    // (bad tags, NOT NULL) leaves -wal/-shm behind too — clean up the whole
    // staged trio rather than the leftover the guardTarget test checks for.
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${staged}${suffix}`, { force: true });
    throw e;
  }
  const loaded = (db.query("SELECT count(*) c FROM note").get() as any).c;
  db.close(); // checkpoint the WAL, same reason as importBundle
  // Only now is the existing database replaced.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${target}${suffix}`, { force: true });
  renameSync(staged, target);
  return loaded;
}
