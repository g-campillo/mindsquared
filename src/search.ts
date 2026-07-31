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
