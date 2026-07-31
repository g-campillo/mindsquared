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
