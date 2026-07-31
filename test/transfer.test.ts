import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { saveNote, updateNote, getNote } from "../src/notes.ts";
import {
  renderMarkdown, parseMarkdown, fileName, assertSearchable,
  exportBundle, exportMarkdownDir, importBundle, importMarkdownDir,
} from "../src/transfer.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "brain-test-"));

function seeded() {
  const db = openDb(":memory:");
  saveNote(db, {
    title: "Where entellitrak reads the license file path from",
    body: "The path comes from entellitrak.license.file.\n\nSee [id 2] for the import case.",
    type: "how-it-works", project: "etk-sandbox", site: "dev", tags: ["etk", "config"],
  });
  saveNote(db, {
    title: "RDO records silently skipped on EAB import",
    body: "The exclude list is read from the importing site.",
    type: "troubleshooting", project: "ra-tx-hhsc-dev",
  });
  return db;
}

test("markdown round-trips the body byte for byte", () => {
  const db = seeded();
  const n = getNote(db, 1)!;
  expect(parseMarkdown(renderMarkdown(n)).body).toBe(n.body);
});

test("markdown does not rewrite [id N] references", () => {
  const db = seeded();
  const md = renderMarkdown(getNote(db, 1)!);
  expect(md).toContain("[id 2]");
  expect(md).not.toContain("[[");
});

test("markdown round-trips every field", () => {
  const db = seeded();
  const n = getNote(db, 1)!;
  const back = parseMarkdown(renderMarkdown(n));
  expect(back.id).toBe(n.id);
  expect(back.title).toBe(n.title);
  expect(back.type).toBe(n.type);
  expect(back.status).toBe(n.status);
  expect(back.project).toBe(n.project);
  expect(back.site).toBe(n.site);
  expect(back.tags).toEqual(n.tags);
  expect(back.created_at).toBe(n.created_at);
  expect(back.updated_at).toBe(n.updated_at);
});

test("markdown round-trips superseded_by", () => {
  const db = seeded();
  updateNote(db, { id: 1, archive: true, supersededBy: 2 });
  const back = parseMarkdown(renderMarkdown(getNote(db, 1)!));
  expect(back.superseded_by).toBe(2);
  expect(back.status).toBe("archived");
});

test("parseMarkdown rejects a file with no frontmatter", () => {
  expect(() => parseMarkdown("# just a heading\n\ntext")).toThrow(/frontmatter/);
});

test("fileName is zero-padded and slugged", () => {
  const db = seeded();
  expect(fileName(getNote(db, 1)!)).toBe("0001-where-entellitrak-reads-the-license-file-path-from.md");
});

test("bundle round-trips into a fresh database with ids preserved", async () => {
  const dir = tmp();
  try {
    const src = seeded();
    const bundle = exportBundle(src, join(dir, "b.tar.gz"));
    expect(bundle.count).toBe(2);
    const target = join(dir, "restored.db");
    const n = await importBundle(bundle.path, { into: target });
    expect(n).toBe(2);
    const db = openDb(target);
    expect((db.query("SELECT count(*) c FROM note").get() as any).c).toBe(2);
    expect(getNote(db, 1)!.title).toBe("Where entellitrak reads the license file path from");
    expect(getNote(db, 1)!.body).toBe(getNote(src, 1)!.body);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a restored bundle is searchable, so the FTS index came back", async () => {
  const dir = tmp();
  try {
    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    const target = join(dir, "restored.db");
    await importBundle(bundle.path, { into: target });
    const db = openDb(target);
    const rows = db.query(`SELECT rowid FROM note_fts WHERE note_fts MATCH '"entellitrak"'`).all();
    expect(rows.length).toBeGreaterThan(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markdown directory round-trips into a fresh database", async () => {
  const dir = tmp();
  try {
    const md = exportMarkdownDir(seeded(), join(dir, "md"));
    const target = join(dir, "from-md.db");
    const n = await importMarkdownDir(md.path, { into: target });
    expect(n).toBe(2);
    const db = openDb(target);
    expect(getNote(db, 1)!.tags).toEqual(["etk", "config"]);
    expect(getNote(db, 1)!.body).toContain("[id 2]");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markdown import restores a forward superseded_by reference", async () => {
  const dir = tmp();
  try {
    const src = seeded();
    updateNote(src, { id: 1, archive: true, supersededBy: 2 });
    const md = exportMarkdownDir(src, join(dir, "md"));
    const target = join(dir, "from-md.db");
    // Note 1 points forward at note 2 and is written first: this only works
    // because superseded_by is DEFERRABLE and the insert loop is one transaction.
    await importMarkdownDir(md.path, { into: target });
    expect(getNote(openDb(target), 1)!.superseded_by).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("export does not overwrite an existing file", () => {
  const dir = tmp();
  try {
    const db = seeded();
    const first = exportBundle(db, join(dir, "b.tar.gz"));
    const second = exportBundle(db, join(dir, "b.tar.gz"));
    expect(second.path).not.toBe(first.path);
    expect(second.path).toEndWith("b-2.tar.gz");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("import fails loudly if the rebuilt index is empty", async () => {
  // The count and PRAGMA integrity_check both pass on an empty index. This is
  // the assertion that makes a silently-failed rebuild an error instead of a
  // corpus you cannot search.
  const dir = tmp();
  try {
    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    const target = join(dir, "restored.db");
    await importBundle(bundle.path, { into: target });
    const db = openDb(target);
    db.exec("INSERT INTO note_fts(note_fts) VALUES('delete-all')");
    db.close();
    expect(() => assertSearchable(openDb(target), "probe")).toThrow(/index is empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("import refuses to overwrite a populated database without force", async () => {
  const dir = tmp();
  try {
    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    const target = join(dir, "live.db");
    await importBundle(bundle.path, { into: target });
    await expect(importBundle(bundle.path, { into: target })).rejects.toThrow(/already holds/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the --force backup survives an un-checkpointed WAL", async () => {
  // THE test for the Critical. A live `brain mcp` server leaves recent writes
  // in the -wal sidecar: measured, a 5-note database is 4 KB of .db against
  // 181 KB of WAL, and a copyFileSync "backup" opens with no note table at
  // all. The existing backup test could not catch this because it imports
  // first, which checkpoints — so it only ever exercised the safe state.
  const dir = tmp();
  try {
    const target = join(dir, "live.db");
    const live = openDb(target); // deliberately LEFT OPEN, WAL un-checkpointed
    for (let i = 1; i <= 5; i++) saveNote(live, { title: `Note ${i} entellitrak`, body: "content" });
    expect(statSync(`${target}-wal`).size).toBeGreaterThan(statSync(target).size);

    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    await importBundle(bundle.path, { into: target, force: true });

    const backup = readdirSync(dir).find((f) => f.startsWith("live.db.bak-"))!;
    expect(backup).toBeDefined();
    const saved = openDb(join(dir, backup));
    expect((saved.query("SELECT count(*) c FROM note").get() as any).c).toBe(5);
    live.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed markdown import leaves the existing database intact", async () => {
  // Validation happens during the inserts, so building straight into the
  // target meant one malformed .md file emptied a live database.
  const dir = tmp();
  try {
    const target = join(dir, "live.db");
    const live = openDb(target);
    saveNote(live, { title: "Existing note", body: "must survive" });
    live.close();

    const md = join(dir, "md");
    mkdirSync(md, { recursive: true });
    writeFileSync(
      join(md, "0001-broken.md"),
      `---\nid: 1\ntitle: Broken\ntype: learning\nstatus: active\ntags: []\n---\n\nno timestamps\n`,
    );
    await expect(importMarkdownDir(md, { into: target, force: true })).rejects.toThrow();

    expect((openDb(target).query("SELECT count(*) c FROM note").get() as any).c).toBe(1);
    expect(readdirSync(dir).filter((f) => f.includes(".incoming-"))).toHaveLength(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("forcing an import actually writes the backup it promises", async () => {
  // The safety-critical half of --force. Asserting only the return count would
  // pass even if the backup were never created.
  const dir = tmp();
  try {
    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    const target = join(dir, "live.db");
    await importBundle(bundle.path, { into: target });
    await importBundle(bundle.path, { into: target, force: true });
    const backups = readdirSync(dir).filter((f) => f.startsWith("live.db.bak-"));
    expect(backups).toHaveLength(1);
    // And the backup must actually hold the prior notes, not be an empty file.
    expect((openDb(join(dir, backups[0])).query("SELECT count(*) c FROM note").get() as any).c).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markdown import rejects a whitespace tag instead of splitting it", async () => {
  // Hand-edited frontmatter is untrusted input and must meet the same bar as
  // brain_save. Without joinTags here, "two words" silently becomes two tags.
  const dir = tmp();
  try {
    const md = join(dir, "md");
    mkdirSync(md, { recursive: true });
    writeFileSync(
      join(md, "0001-bad.md"),
      `---\nid: 1\ntitle: Bad\ntype: learning\nstatus: active\ntags:\n  - two words\ncreated_at: 2026-01-01T00:00:00.000Z\nupdated_at: 2026-01-01T00:00:00.000Z\n---\n\nbody\n`,
    );
    await expect(importMarkdownDir(md, { into: join(dir, "x.db") })).rejects.toThrow(/whitespace/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty-string field survives the markdown round trip as an empty string", () => {
  const db = openDb(":memory:");
  saveNote(db, { title: "T", body: "b", project: "" });
  const back = parseMarkdown(renderMarkdown(getNote(db, 1)!));
  expect(back.project).toBe("");
});

test("import replaces a populated database when forced", async () => {
  const dir = tmp();
  try {
    const bundle = exportBundle(seeded(), join(dir, "b.tar.gz"));
    const target = join(dir, "live.db");
    await importBundle(bundle.path, { into: target });
    const n = await importBundle(bundle.path, { into: target, force: true });
    expect(n).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
