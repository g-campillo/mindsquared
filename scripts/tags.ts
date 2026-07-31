/**
 * Tag normalisation shared by the migration and its verifier.
 *
 * SQLite stores tags as one space-separated column, so a tag containing
 * whitespace would silently split into two on the way back out — and the first
 * time such a note were edited and re-saved, the split would become permanent.
 * Rather than mangle the corpus, and rather than edit the Postgres original
 * (which stays strictly read-only), the migration converts each run of
 * whitespace into a single hyphen and logs every conversion it performs.
 *
 * Case is preserved deliberately. The corpus already keeps macOS, Xcode, APFS,
 * JSON-RPC and TMPDIR exactly as written, so lowercasing the converted tags
 * would make *them* the inconsistent ones. The corpus also already uses
 * hyphenated multi-word tags — chrome-devtools-protocol, single-sign-on-v2,
 * aggregate-auth — so hyphenation follows the convention it set for itself.
 * ("npm link" in fact converts to "npm-link", a tag the corpus already has.)
 *
 * The verifier imports this same function and applies it to the Postgres side
 * before comparing, so the two sides cannot drift apart. That coupling is the
 * point of this file existing rather than the logic living in the migrator.
 */
export function hyphenateTag(tag: string): string {
  return tag.trim().replace(/\s+/g, "-");
}
