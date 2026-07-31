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
    return { hits: [], matchMode: "none", message: "query too generic, add a distinctive term" };
  }

  let rows = runLeg(db, matchExpr(tokens, "AND"), k, filters);
  let mode: "all" | "any" = "all";

  if (rows.length === 0 && tokens.length > 1) {
    rows = runLeg(db, matchExpr(tokens, "OR"), k, filters);
    mode = "any";
  }

  return {
    matchMode: rows.length === 0 ? "none" : mode,
    hits: rows.map((r, i) => ({
      note: rowToNote(r),
      score: Number(r.score),
      rank: i,
      snippet: String(r.snip ?? ""),
    })),
  };
}
