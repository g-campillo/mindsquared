import { test, expect } from "bun:test";
import { openDb, migrate, rowToNote, SCHEMA_VERSION } from "../src/db.ts";

test("schema applies and reports its version", () => {
  const db = openDb(":memory:");
  const { user_version } = db.query("PRAGMA user_version").get() as any;
  expect(user_version).toBe(SCHEMA_VERSION);
});

test("migrate is idempotent", () => {
  const db = openDb(":memory:");
  const before = db.query("SELECT count(*) c FROM sqlite_master").get() as any;
  migrate(db); // re-running must not throw or duplicate objects
  const after = db.query("SELECT count(*) c FROM sqlite_master").get() as any;
  expect(after.c).toBe(before.c);
});

test("insert trigger populates the FTS index", () => {
  const db = openDb(":memory:");
  db.run("INSERT INTO note (id,title,body,tags) VALUES (1,'License path','read from config','etk')");
  const rows = db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"license"'`).all();
  expect(rows).toHaveLength(1);
});

test("update trigger reindexes, so the old term stops matching", () => {
  const db = openDb(":memory:");
  db.run("INSERT INTO note (id,title,body) VALUES (1,'License path','read from config')");
  db.run("UPDATE note SET title='Unrelated', body='nothing' WHERE id=1");
  const rows = db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"license"'`).all();
  expect(rows).toHaveLength(0);
});

test("delete trigger removes the row from the index", () => {
  const db = openDb(":memory:");
  db.run("INSERT INTO note (id,title,body) VALUES (1,'License path','read from config')");
  db.run("DELETE FROM note WHERE id=1");
  const rows = db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"license"'`).all();
  expect(rows).toHaveLength(0);
});

test("superseded_by accepts a forward reference inside one transaction", () => {
  const db = openDb(":memory:");
  const tx = db.transaction(() => {
    db.run("INSERT INTO note (id,title,body,superseded_by) VALUES (90,'old','x',95)");
    db.run("INSERT INTO note (id,title,body) VALUES (95,'new','y')");
  });
  expect(() => tx()).not.toThrow();
});

test("a database from the future is refused rather than opened", () => {
  const db = openDb(":memory:");
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  expect(() => migrate(db)).toThrow(/newer than this brain/);
});

test("rowToNote splits tags and normalises nulls", () => {
  const n = rowToNote({
    id: 1, title: "t", body: "b", type: "learning", status: "active",
    project: null, site: null, jira: null, source: null,
    tags: "vpn okta", superseded_by: null,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  });
  expect(n.tags).toEqual(["vpn", "okta"]);
});

test("rowToNote yields an empty array for empty tags", () => {
  const n = rowToNote({ id: 1, title: "t", body: "b", tags: "" } as any);
  expect(n.tags).toEqual([]);
});
