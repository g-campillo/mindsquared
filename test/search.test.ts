import { test, expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../src/db.ts";
import { search } from "../src/search.ts";

function seed(): Database {
  const db = openDb(":memory:");
  const ins = db.query(
    "INSERT INTO note (id,title,body,type,project,site,tags,status) VALUES (?,?,?,?,?,?,?,?)",
  );
  ins.run(1, "Where entellitrak reads the license file path from",
    "The license path comes from the entellitrak.license.file property, read once at boot.",
    "how-it-works", "etk-sandbox", "dev", "etk config", "active");
  ins.run(2, "RDO records silently skipped on EAB import",
    "The PAO Data Transfer Exclude list is read from the importing site.",
    "troubleshooting", "ra-tx-hhsc-dev", "prod", "etk import", "active");
  ins.run(3, "Okta login autofill breaking on the pi vpn",
    "Autofill fails because the resolver returns the corp address.",
    "troubleshooting", "vpn-split", "dev", "vpn okta", "active");
  ins.run(4, "Archived note about licenses",
    "This mentions license but is archived.",
    "learning", null, null, "", "archived");
  return db;
}

test("finds a note by distinctive terms", () => {
  const r = search(seed(), "entellitrak license file path");
  expect(r.matchMode).toBe("all");
  expect(r.hits[0].note.id).toBe(1);
});

test("ranks are 0-based and sequential", () => {
  const r = search(seed(), "read");
  expect(r.hits.map((h) => h.rank)).toEqual(r.hits.map((_, i) => i));
});

test("falls back to OR when the AND leg finds nothing", () => {
  const r = search(seed(), "entellitrak okta");
  expect(r.matchMode).toBe("any");
  expect(r.fullMatchCount).toBe(0);
  expect(r.hits.length).toBeGreaterThan(0);
});

test("backfills from the OR leg when the AND leg under-fills k", () => {
  // The AND leg matches note 1 alone; without backfill the other slots stay
  // empty and better partial matches are never even queried.
  const db = seed();
  // Shares exactly one of the four query terms ("license") but not all four,
  // so it joins the OR leg but never the AND leg — the case backfill exists for.
  // Without this row the base fixture has nothing for backfill to add and the
  // assertion below is unsatisfiable.
  db.run(
    "INSERT INTO note (id,title,body) VALUES (5,'Unrelated title','A note that happens to mention license in passing.')",
  );
  const r = search(db, "entellitrak license file path", 8);
  expect(r.fullMatchCount).toBe(1);
  expect(r.hits.length).toBeGreaterThan(1);
  // The full-term match keeps rank 0 — backfill only ever appends.
  expect(r.hits[0].note.id).toBe(1);
  expect(r.matchMode).toBe("all");
});

test("does not backfill when the AND leg already fills k", () => {
  const r = search(seed(), "read", 1);
  expect(r.hits).toHaveLength(1);
  expect(r.fullMatchCount).toBe(1);
});

test("backfill never duplicates a note already returned by the AND leg", () => {
  const db = seed();
  db.run("INSERT INTO note (id,title,body) VALUES (5,'Unrelated title','mentions license in passing')");
  const r = search(db, "entellitrak license file path", 8);
  const ids = r.hits.map((h) => h.note.id);
  expect(new Set(ids).size).toBe(ids.length);
});

test("excludes archived notes", () => {
  const r = search(seed(), "licenses archived");
  expect(r.hits.length).toBeGreaterThan(0);
  expect(r.hits.every((h) => h.note.id !== 4)).toBe(true);
});

test("reports a generic query instead of matching everything", () => {
  const r = search(seed(), "how do I do that");
  expect(r.matchMode).toBe("none");
  expect(r.hits).toHaveLength(0);
  expect(r.message).toMatch(/too generic/);
});

test("returns none when nothing matches at all", () => {
  const r = search(seed(), "kubernetes helm chart");
  expect(r.matchMode).toBe("none");
  expect(r.hits).toHaveLength(0);
});

test("filters by project", () => {
  // "read" alone hits notes 1 and 2; the filter must narrow it to note 1 only.
  const r = search(seed(), "read", 8, { project: "etk-sandbox" });
  expect(r.hits.map((h) => h.note.id)).toEqual([1]);
});

test("filters by type", () => {
  const r = search(seed(), "read", 8, { type: "troubleshooting" });
  expect(r.hits.map((h) => h.note.id)).toEqual([2]);
});

test("a filter that eliminates everything returns nothing rather than ignoring itself", () => {
  const r = search(seed(), "read", 8, { project: "no-such-project" });
  expect(r.hits).toHaveLength(0);
});

test("filters by tag without matching a substring of another tag", () => {
  const db = seed();
  db.run("INSERT INTO note (id,title,body,tags) VALUES (5,'Other','vpn text','vpn-split')");
  const r = search(db, "vpn", 8, { tag: "vpn" });
  expect(r.hits.map((h) => h.note.id)).toEqual([3]);
});

test("respects k", () => {
  const r = search(seed(), "read license import okta", 1);
  expect(r.hits).toHaveLength(1);
});

test("returns a snippet drawn from the body, not the title", () => {
  const r = search(seed(), "entellitrak license");
  // Asserting only length > 0 would pass with the wrong snippet column index.
  // 'property' appears in the body and nowhere in the title.
  expect(r.hits[0].note.id).toBe(1);
  expect(r.hits[0].snippet).toContain("property");
});

test("a query containing an FTS5 operator does not throw", () => {
  expect(() => search(seed(), "NOT NEAR license AND OR *")).not.toThrow();
});

test("bm25 scores are ordered best-first (ascending, negative)", () => {
  const r = search(seed(), "license read import");
  const scores = r.hits.map((h) => h.score);
  expect(scores).toEqual([...scores].sort((a, b) => a - b));
});

test("filters by updated_at range", () => {
  const db = seed();
  db.run("UPDATE note SET updated_at='2020-01-01T00:00:00.000Z' WHERE id=1");
  db.run("UPDATE note SET updated_at='2030-01-01T00:00:00.000Z' WHERE id=2");
  expect(search(db, "read", 8, { after: "2025-01-01T00:00:00.000Z" }).hits.map((h) => h.note.id))
    .toEqual([2]);
  expect(search(db, "read", 8, { before: "2025-01-01T00:00:00.000Z" }).hits.map((h) => h.note.id))
    .toEqual([1]);
});

test("a tag filter cannot be used as a LIKE wildcard", () => {
  const db = seed();
  db.run("INSERT INTO note (id,title,body,tags) VALUES (6,'Underscore','vpn text','etk_import')");
  db.run("INSERT INTO note (id,title,body,tags) VALUES (7,'Decoy','vpn text','etkXimport')");
  // '_' is a single-character LIKE wildcard; unescaped it matches the decoy too.
  expect(search(db, "vpn", 8, { tag: "etk_import" }).hits.map((h) => h.note.id)).toEqual([6]);
  // '%' unescaped would match every tagged note.
  expect(search(db, "vpn", 8, { tag: "%" }).hits).toHaveLength(0);
});
