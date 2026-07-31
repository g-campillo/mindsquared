import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import { saveNote, getNote, updateNote, recentNotes, overview, renderLine } from "../src/notes.ts";

const fresh = () => openDb(":memory:");

test("saves a note and assigns id 1 in an empty corpus", () => {
  const db = fresh();
  const n = saveNote(db, { title: "First note", body: "body text" });
  expect(n.id).toBe(1);
  expect(n.type).toBe("session-summary");
  expect(n.status).toBe("active");
});

test("assigns max(id)+1, never reusing an id", () => {
  const db = fresh();
  db.run("INSERT INTO note (id,title,body) VALUES (41,'x','y')");
  db.run("DELETE FROM note WHERE id=41");
  db.run("INSERT INTO note (id,title,body) VALUES (10,'a','b')");
  expect(saveNote(db, { title: "Next", body: "b" }).id).toBe(11);
});

test("round-trips tags through the space-separated column", () => {
  const db = fresh();
  const n = saveNote(db, { title: "Tagged", body: "b", tags: ["vpn", "okta"] });
  expect(getNote(db, n.id)!.tags).toEqual(["vpn", "okta"]);
});

test("rejects a tag containing whitespace", () => {
  const db = fresh();
  expect(() => saveNote(db, { title: "Bad", body: "b", tags: ["two words"] }))
    .toThrow(/whitespace/);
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

test("editing a note keeps the FTS index in step", () => {
  const db = fresh();
  const n = saveNote(db, { title: "Okta autofill", body: "breaks on vpn" });
  updateNote(db, { id: n.id, title: "Unrelated", body: "nothing" });
  expect(db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"okta"'`).all()).toHaveLength(0);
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

test("recentNotes honours a project filter", () => {
  const db = fresh();
  saveNote(db, { title: "A", body: "b", project: "vpn-split" });
  saveNote(db, { title: "B", body: "b", project: "foreman" });
  expect(recentNotes(db, 10, { project: "foreman" }).map((n) => n.title)).toEqual(["B"]);
});

test("overview counts by type and project", () => {
  const db = fresh();
  saveNote(db, { title: "A", body: "b", type: "runbook", project: "foreman" });
  saveNote(db, { title: "B", body: "b", type: "runbook", project: "foreman" });
  const o = overview(db);
  expect(o.totals.active).toBe(2);
  expect(o.byType.find((r) => r.type === "runbook")!.n).toBe(2);
  expect(o.byProject.find((r) => r.project === "foreman")!.n).toBe(2);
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

// ---------------------------------------------------------------------------
// Beyond the brief: task-6-brief.md's own 16 tests above (copied verbatim)
// never actually exercise the two behaviors the task instructions call out as
// "easy to get subtly wrong." These two close that gap. See task-6-report.md
// for the full explanation.
// ---------------------------------------------------------------------------

test("updateNote distinguishes an absent field from one explicitly set to null", () => {
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "b", project: "foreman" });
  // project omitted entirely -> must be left alone.
  const untouched = updateNote(db, { id: n.id, title: "T2" })!;
  expect(untouched.project).toBe("foreman");
  // project explicitly null -> must be cleared.
  const cleared = updateNote(db, { id: n.id, project: null })!;
  expect(cleared.project).toBeNull();
});

test("updateNote composes append onto a simultaneously supplied new body", () => {
  const db = fresh();
  const n = saveNote(db, { title: "T", body: "first" });
  const u = updateNote(db, { id: n.id, body: "replaced", append: "second" })!;
  expect(u.body).toBe("replaced\n\nsecond");
});
