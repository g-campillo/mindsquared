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

/** Join tokens into an FTS5 MATCH expression, quoting each one. */
export function matchExpr(tokens: string[], op: "AND" | "OR"): string {
  if (tokens.length === 0) {
    throw new Error("matchExpr: empty token list — caller must handle a query with no searchable terms");
  }
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(` ${op} `);
}
