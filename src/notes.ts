import type { Database } from "bun:sqlite";
import { rowToNote } from "./db.ts";
import { NOTE_TYPES, type Note, type Filters } from "./types.ts";
import { search } from "./search.ts";
import { tokenize } from "./query.ts";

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
 *  become two tags. Reject it at the boundary rather than corrupt the column. */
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
 * Calibrated against the real 126-note corpus by scripts/calibrate-dup.ts
 * (2026-07-31): 7,875 pairs scored, and the highest-scoring pair reached only
 * 0.301 — [36] and [44], two distinct BA-reviewed tickets on related but
 * different TX HHSC RA config work, not a duplicate. Nothing in the corpus
 * scores above ~0.3, let alone the ~0.5 checkpoint, so there is no genuine
 * near-duplicate pair here to calibrate a cut against yet. Per the brief's own
 * fallback for this case, kept at the provisional default of 0.55 rather than
 * inventing a number the data doesn't support. Re-run the script and revisit
 * once real near-duplicate pairs appear as the corpus grows.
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
