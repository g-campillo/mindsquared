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
 *  become two tags. Reject it at the boundary rather than corrupt the column. */
function joinTags(tags: string[] | undefined): string {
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
  if (filters.tag) { where.push("(' ' || tags || ' ') LIKE ?"); params.push(`% ${filters.tag} %`); }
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
