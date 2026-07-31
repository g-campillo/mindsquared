import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import { saveNote, getNote, updateNote, recentNotes, overview, renderLine, renderNote } from "../src/notes.ts";

const fresh = () => openDb(":memory:");

test("saves a note and assigns id 1 in an empty corpus", () => {
  const db = fresh();
  const n = saveNote(db, { title: "First note", body: "body text" });
  expect(n.id).toBe(1);
  expect(n.type).toBe("session-summary");
  expect(n.status).toBe("active");
});

test("assigns max(id)+1", () => {
  const db = fresh();
  db.run("INSERT INTO note (id,title,body) VALUES (41,'x','y')");
  db.run("DELETE FROM note WHERE id=41");
  db.run("INSERT INTO note (id,title,body) VALUES (10,'a','b')");
  expect(saveNote(db, { title: "Next", body: "b" }).id).toBe(11);
});

test("id assignment is only collision-free while nothing hard-deletes", () => {
  // Pins the real behaviour rather than the comfortable one: deleting the
  // HIGHEST id frees it for reuse. No code path in this system hard-deletes —
  // archive keeps the row and the id — but if one is ever added, this test is
  // the tripwire that says nextId must become a persisted high-water mark first.
  const db = fresh();
  const a = saveNote(db, { title: "First", body: "b" });
  db.run("DELETE FROM note WHERE id=?", [a.id]);
  expect(saveNote(db, { title: "Second", body: "b" }).id).toBe(a.id);
});

test("round-trips tags through the space-separated column", () => {
  const db = fresh();
  const n = saveNote(db, { title: "Tagged", body: "b", tags: ["vpn", "okta"] });
  expect(getNote(db, n.id)!.tags).toEqual(["vpn", "okta"]);
});

test("rejects a tag containing any whitespace, not just a space", () => {
  const db = fresh();
  for (const bad of ["two words", "tab\there", "new\nline"]) {
    expect(() => saveNote(db, { title: "Bad", body: "b", tags: [bad] })).toThrow(/whitespace/);
  }
});

test("rejects an unknown note type", () => {
  const db = fresh();
  expect(() => saveNote(db, { title: "Bad", body: "b", type: "nonsense" }))
    .toThrow(/unknown type/);
});

test("getNote returns null for a missing id", () => {
  expect(getNote(fresh(), 999)).toBeNull();
});

test("updateNote replaces a field and bumps updated_at", () => {
  const db = fresh();
  const n = saveNote(db, { title: "Before", body: "b" });
  db.run("UPDATE note SET updated_at='2000-01-01T00:00:00.000Z' WHERE id=?", [n.id]);
  const u = updateNote(db, { id: n.id, title: "After" })!;
  expect(u.title).toBe("After");
  expect(u.updated_at).not.toBe("2000-01-01T00:00:00.000Z");
});

test("updateNote appends to the body without losing what was there", () => {
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "first" });
  expect(updateNote(db, { id: n.id, append: "second" })!.body).toBe("first\n\nsecond");
});

test("updateNote archives and records what superseded the note", () => {
  const db = fresh();
  const a = saveNote(db, { title: "Old finding", body: "b" });
  const b = saveNote(db, { title: "New finding", body: "b" });
  const u = updateNote(db, { id: a.id, archive: true, supersededBy: b.id })!;
  expect(u.status).toBe("archived");
  expect(u.superseded_by).toBe(b.id);
});

test("updateNote returns null for a missing id", () => {
  expect(updateNote(fresh(), { id: 999, title: "x" })).toBeNull();
});

test("editing a note keeps the FTS index in step, both directions", () => {
  const db = fresh();
  const n = saveNote(db, { title: "Okta autofill", body: "breaks on vpn" });
  updateNote(db, { id: n.id, title: "Foreman signing", body: "nothing" });
  // Old term gone...
  expect(db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"okta"'`).all()).toHaveLength(0);
  // ...and new term present. Without this half, deleting the trigger's re-insert
  // would still pass.
  expect(db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"foreman"'`).all()).toHaveLength(1);
});

test("recentNotes orders by updated_at descending and excludes archived", () => {
  const db = fresh();
  saveNote(db, { title: "A", body: "b" });
  const second = saveNote(db, { title: "B", body: "b" });
  db.run("UPDATE note SET updated_at='2030-01-01T00:00:00.000Z' WHERE id=?", [second.id]);
  const archived = saveNote(db, { title: "C", body: "b" });
  updateNote(db, { id: archived.id, archive: true });
  const r = recentNotes(db, 10);
  expect(r[0].id).toBe(second.id);
  expect(r.some((n) => n.id === archived.id)).toBe(false);
});

test("a recentNotes tag filter cannot be used as a LIKE wildcard", () => {
  // Same defect as search.ts had: unescaped, "%" returns every note and
  // "etk_import" also matches "etkXimport". Measured on this exact fixture.
  const db = fresh();
  saveNote(db, { title: "A", body: "x", tags: ["etk_import"] });
  saveNote(db, { title: "B", body: "x", tags: ["etkXimport"] });
  saveNote(db, { title: "C", body: "x", tags: ["vpn"] });
  expect(recentNotes(db, 10, { tag: "etk_import" }).map((n) => n.title)).toEqual(["A"]);
  expect(recentNotes(db, 10, { tag: "%" })).toHaveLength(0);
});

test("recentNotes honours a project filter", () => {
  const db = fresh();
  saveNote(db, { title: "A", body: "b", project: "vpn-split" });
  saveNote(db, { title: "B", body: "b", project: "foreman" });
  expect(recentNotes(db, 10, { project: "foreman" }).map((n) => n.title)).toEqual(["B"]);
});

test("overview counts by type and project, excluding archived and null-project", () => {
  const db = fresh();
  saveNote(db, { title: "A", body: "b", type: "runbook", project: "foreman" });
  saveNote(db, { title: "B", body: "b", type: "runbook", project: "foreman" });
  // Same type, but archived — must not be counted anywhere.
  const gone = saveNote(db, { title: "C", body: "b", type: "runbook", project: "foreman" });
  updateNote(db, { id: gone.id, archive: true });
  // Same type, no project — counted by type, absent from byProject.
  saveNote(db, { title: "D", body: "b", type: "runbook" });
  const o = overview(db);
  expect(o.totals.active).toBe(3);
  expect(o.totals.archived).toBe(1);
  // Without the status filter this would be 4; without IS NOT NULL, byProject
  // would carry a null row. The fixture makes both clauses load-bearing.
  expect(o.byType.find((r) => r.type === "runbook")!.n).toBe(3);
  expect(o.byProject.find((r) => r.project === "foreman")!.n).toBe(2);
  expect(o.byProject.some((r) => r.project == null)).toBe(false);
});

test("renderLine shows id, type, project and title", () => {
  const db = fresh();
  const n = saveNote(db, { title: "Title here", body: "b", type: "runbook", project: "foreman" });
  expect(renderLine(n)).toBe("[id 1 · runbook · foreman] Title here");
});

test("renderLine omits the project when there is none", () => {
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "b", type: "learning" });
  expect(renderLine(n)).toBe("[id 1 · learning] T");
});

test("renderLine appends a suffix inside the bracket group", () => {
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "b", type: "runbook", project: "foreman" });
  expect(renderLine(n, " · 0.1234")).toBe("[id 1 · runbook · foreman] · 0.1234 T");
});

test("renderNote carries the metadata line and the full body", () => {
  const db = fresh();
  const n = saveNote(db, {
    title: "Signing", body: "the whole body", type: "runbook",
    project: "foreman", site: "dev", tags: ["codesign", "notarytool"],
  });
  const out = renderNote(n);
  expect(out).toContain("# [id 1] Signing");
  expect(out).toContain("type: runbook");
  expect(out).toContain("project: foreman");
  expect(out).toContain("tags: codesign, notarytool");
  expect(out).toContain("the whole body");
});

test("updateNote distinguishes an absent field from one explicitly set to null", () => {
  // The `!== undefined` checks are load-bearing: a truthiness check would make
  // `project: null` a no-op, so a field could never be cleared.
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "b", project: "foreman" });
  const untouched = updateNote(db, { id: n.id, title: "T2" })!;
  expect(untouched.project).toBe("foreman");
  const cleared = updateNote(db, { id: n.id, project: null })!;
  expect(cleared.project).toBeNull();
});

test("updateNote composes append onto a simultaneously supplied new body", () => {
  // `input.body ?? current.body` — append must build on the NEW body, and
  // neither input may be silently discarded.
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "first" });
  const u = updateNote(db, { id: n.id, body: "replaced", append: "second" })!;
  expect(u.body).toBe("replaced\n\nsecond");
});
