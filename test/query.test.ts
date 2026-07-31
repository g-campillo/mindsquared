import { test, expect } from "bun:test";
import { tokenize, matchExpr } from "../src/query.ts";

test("strips the question words that dominate real queries", () => {
  expect(tokenize("how do I get a fresh entellitrak sandbox database provisioned"))
    .toEqual(["fresh", "entellitrak", "sandbox", "database", "provisioned"]);
});

test("splits a dotted identifier into its parts", () => {
  expect(tokenize("entellitrak.license.file"))
    .toEqual(["entellitrak", "license", "file"]);
});

test("drops single-character tokens", () => {
  expect(tokenize("a b cd")).toEqual(["cd"]);
});

test("deduplicates while preserving first-seen order", () => {
  expect(tokenize("vpn dns vpn okta dns")).toEqual(["vpn", "dns", "okta"]);
});

test("returns nothing for an all-stopword query", () => {
  expect(tokenize("how do I do that")).toEqual([]);
});

test("returns nothing for an empty string", () => {
  expect(tokenize("")).toEqual([]);
});

test("keeps unicode letters and digits", () => {
  expect(tokenize("tun0 café")).toEqual(["tun0", "café"]);
});

test("quotes every token so FTS5 operators cannot be injected", () => {
  expect(matchExpr(["and", "license"], "OR")).toBe('"and" OR "license"');
});

test("builds an AND expression", () => {
  expect(matchExpr(["vpn", "dns"], "AND")).toBe('"vpn" AND "dns"');
});

test("a single token needs no operator", () => {
  expect(matchExpr(["vpn"], "AND")).toBe('"vpn"');
});

test("escapes a double quote by doubling it", () => {
  // tokenize can never emit a quote, but matchExpr must not trust its caller.
  expect(matchExpr(['he"llo'], "AND")).toBe('"he""llo"');
});

test("FTS5 operator words survive tokenization as ordinary tokens", () => {
  // 'and' and 'or' are stopwords; 'not' and 'near' are not, and must be quoted.
  expect(matchExpr(tokenize("not near"), "AND")).toBe('"not" AND "near"');
});

test("does not split a decomposed letter at its own accent", () => {
  // NFD "ano-with-tilde" is a + n + combining-tilde + o. If the mark counts as a
  // separator the word splits into "an" (a stopword) and "o" (too short) and
  // disappears from the query entirely.
  const nfd = tokenize("año".normalize("NFD"));
  const nfc = tokenize("año".normalize("NFC"));
  expect(nfd).toHaveLength(1);
  expect(nfc).toHaveLength(1);
  // Both spellings of the same word must yield the same token.
  expect(nfd[0].normalize("NFC")).toBe(nfc[0].normalize("NFC"));
});

test("matchExpr refuses an empty token list instead of emitting invalid FTS5", () => {
  expect(() => matchExpr([], "AND")).toThrow(/empty token list/);
});
