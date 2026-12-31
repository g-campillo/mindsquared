import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb } from "../src/db.ts";
import { saveNote, updateNote } from "../src/notes.ts";

const binary = join(import.meta.dir, "brain-preview");
function cli(args: string[], success = true) {
  const result = Bun.spawnSync([binary, ...args], { stdin: "ignore" });
  assert.equal(result.exitCode === 0, success, `${args[0]}: ${result.stderr.toString()}`);
  assert.equal(result.stdout.length, 0);
}

// Use a byte comparison, including nulls, whitespace, and embedded NULs.
// Never emit a diff containing real records on a mismatch.
export function compareRows(source: string, target: string, mode: "migration" | "review" | "backup") {
  const legacy = mode !== "backup";
  const db = new Database(target, { readonly: true });
  try {
    db.run("ATTACH DATABASE ? AS original", [source]);
    assert.equal((db.query("PRAGMA user_version").get() as any).user_version, 2);
    for (const table of legacy ? ["note"] : ["note", "revision", "operation"]) {
      const cols = db.query(`PRAGMA original.table_info(${table})`).all() as { name: string }[];
      const fields = cols.map(c => `hex(${c.name}),typeof(${c.name})`).join(",");
      for (const to of mode === "review" ? ["revision WHERE revision=1"] : legacy ? ["note", "revision"] : [table]) {
        const left = `SELECT ${fields} FROM original.${table}`;
        const right = `SELECT ${fields} FROM main.${to}`;
        for (const diff of [`${left} EXCEPT ${right}`, `${right} EXCEPT ${left}`]) {
          assert(!db.query(`SELECT 1 FROM (${diff}) LIMIT 1`).get(), `Field mismatch in ${to}`);
        }
      }
    }
    const counts = db.query("SELECT count(*) AS notes, (SELECT count(*) FROM revision) AS revisions FROM note").get() as any;
    if (mode === "migration") {
      assert.equal(counts.notes, counts.revisions);
      assert(!db.query("SELECT 1 FROM history LIMIT 1").get(), "Migration duplicated current content");
    }
    assert.equal(db.query("PRAGMA foreign_key_check").all().length, 0);
    assert.deepEqual(db.query("PRAGMA integrity_check").get(), { integrity_check: "ok" });
    return counts.notes;
  } finally {
    db.close();
  }
}

export function roundTrip(path: string) {
  const migrated = `${path}.v4.db`;
  const backup = `${path}.backup.db`;
  const restored = `${path}.restored.db`;
  cli(["migrate", path, migrated]);
  const n = compareRows(path, migrated, "migration");
  cli(["backup", migrated, backup]);
  cli(["restore", backup, restored]);
  compareRows(migrated, restored, "backup");
  compareRows(path, restored, "migration");
  console.log(`Migrated and restored ${n} records, all legacy fields and first revisions match`);
  return restored;
}

export async function connect(path: string, writable = true) {
  const client = new Client({ name: "storage", version: "1" });
  await client.connect(new StdioClientTransport({ command: binary, args: writable ? ["--write", path] : [path] }));
  return client;
}

export async function call(client: Client, name: string, args: Record<string, unknown>, ok = true) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0].text;
  assert.equal(!result.isError, ok, `${name}: ${text}`);
  return ok && name !== "brain_search" ? JSON.parse(text) : text;
}

export async function verifyWrites(dir: string) {
  const path = join(dir, "wal.db");
  const db = openDb(path);
  try {
    db.exec("PRAGMA wal_autocheckpoint=0");
    const first = saveNote(db, { title: "Original", body: "raw\r\n```sql\nselect 1;\n```\n", project: "", source: "test" });
    db.exec("UPDATE note SET id=9 WHERE id=1");
    const next = saveNote(db, { title: "Replacement", body: "[id 9] café" });
    updateNote(db, { id: 9, archive: true, supersededBy: next.id });
    assert(first.id === 1 && existsSync(`${path}-wal`));
    cli(["--write", path], false);
    cli(["migrate", path, path], false);
    const blocked = join(dir, "blocked.db");
    writeFileSync(`${blocked}-wal`, "stale");
    cli(["migrate", path, blocked], false);
    assert(!existsSync(blocked));
    const target = roundTrip(path);
    cli(["migrate", target, blocked], false);
    const clients: Client[] = [];
    try {
      const reader = await connect(target, false);
      clients.push(reader);
      assert.deepEqual((await reader.listTools()).tools.map(t => t.name).sort(), ["brain_context", "brain_get", "brain_overview", "brain_recent", "brain_search"]);
      assert.equal((await call(reader, "brain_get", { id: 9, detail: "full" })).body, first.body);
      assert.equal((await call(reader, "brain_get", { id: 9 })).supersededBy, 10);
      const a = await connect(target);
      clients.push(a);
      const b = await connect(target);
      clients.push(b);
      const save = {
        operationId: "save", title: "Example", summary: "Routing failure", type: "decision",
        facts: [{ kind: "fix", text: "Use zebraquery", source: "log" }, { kind: "command", text: "echo 'ok'\n" }],
        dependsOn: [10], tags: ["a_b"], site: "local", project: "sample",
      };
      const [one, two] = await Promise.all([call(a, "brain_save", save), call(b, "brain_save", save)]);
      assert.deepEqual(one, { id: 11, revision: 1, status: "active" });
      assert.deepEqual(one, two);
      const id = one.id;
      const get = (detail: string, revision?: number) => call(reader, "brain_get", { id, detail, revision });
      const search = (query: string) => call(reader, "brain_search", { query });
      assert.match(await search("zebraquery"), /id 11 · decision/);
      assert.match(await search("routing failure"), /id 11/);
      assert(!("facts" in await get("summary")));
      assert.deepEqual((await get("facts")).facts.map((f: any) => f.text), save.facts.map(f => f.text));
      assert.deepEqual((await get("summary")).dependsOn, [10]);
      await call(a, "brain_get", { id, revision: null }, false);
      await call(a, "brain_save", { ...save, operationId: "null", supersedes: null }, false);
      await call(a, "brain_save", { ...save, operationId: "tags", tags: ["two words"] }, false);
      await call(a, "brain_save", { ...save, summary: "conflict" }, false);
      await call(a, "brain_save", { ...save, operationId: "bad", dependsOn: [888] }, false);
      await call(a, "brain_update", { id, expectedRevision: 1, operationId: "self", dependsOn: [id] }, false);
      const append = (operationId: string) => ({ id, operationId, expectedRevision: 1, append: operationId });
      const results = await Promise.all([a, b].map((c, i) =>
        c.callTool({ name: "brain_update", arguments: append(`agent${i}`) })));
      assert.equal(results.filter(r => !r.isError).length, 1);
      const winner = results.findIndex(r => !r.isError);
      assert.equal((await get("full")).body, `agent${winner}`);
      assert.equal((await call(a, "brain_update", append(`agent${winner}`))).revision, 2);
      await call(b, "brain_update", { ...append(`agent${1 - winner}`), expectedRevision: 2 });
      assert.equal((await get("full")).body, `agent${winner}\n\nagent${1 - winner}`);
      await call(a, "brain_update", { id, operationId: "edit", expectedRevision: 3, facts: [], verify: true });
      assert((await get("summary")).verifiedAt);
      assert.equal(await search("zebraquery"), "no hits");
      assert.equal((await get("facts", 1)).facts.length, 2);
      await call(b, "brain_update", { id, operationId: "restore", expectedRevision: 4, restoreRevision: 1 });
      assert.equal((await get("full")).body, "");
      assert.equal((await get("summary")).verifiedAt, null);
      assert.match(await search("zebraquery"), /id 11/);
      const replacement = { operationId: "replace", title: "replacesample", summary: "Current answer" };
      await call(a, "brain_save", { ...replacement, supersedes: { id, expectedRevision: 3 } }, false);
      assert.equal(await search("replacesample"), "no hits");
      const newer = await call(b, "brain_save", { ...replacement, supersedes: { id, expectedRevision: 5 } });
      assert.equal(newer.id, 12);
      assert.equal(await search("zebraquery"), "no hits");
      assert.equal((await get("summary", 1)).supersededBy, 12);
      await call(b, "brain_update", { id, operationId: "revive", expectedRevision: 6, restoreRevision: 1 }, false);
      assert.deepEqual(await call(a, "brain_save", save), one);
      await call(a, "brain_update", { id: 12, operationId: "archive", expectedRevision: 1, archive: true });
      assert.equal(await search("replacesample"), "no hits");
      assert.equal((db.query("SELECT count(*) AS n FROM note").get() as any).n, 2);
      const backup = join(dir, "updated.db");
      cli(["backup", target, backup]);
      assert(!readdirSync(dir).some(name => name.includes(".stage-")), "Leaked staging files");
      compareRows(target, backup, "backup");
      const restored = join(dir, "replay.db");
      cli(["restore", backup, restored]);
      const replay = await connect(restored);
      clients.push(replay);
      assert.deepEqual(await call(replay, "brain_save", save), one);
      assert.equal((await call(replay, "brain_get", { id, revision: 1 })).currentRevision, 6);
      const check = new Database(backup);
      try {
        assert.throws(() => check.exec("UPDATE history SET title='oops'"), /immutable/);
        assert.equal((check.query("SELECT count(*) AS n FROM relation WHERE kind='supersedes'").get() as any).n, 2);
        assert.equal((check.query("SELECT text FROM fact WHERE id=11 AND revision=1 AND position=1").get() as any).text, save.facts[1].text);
        check.exec("INSERT INTO note_fts(note_fts) VALUES('delete-all')");
        cli(["doctor", backup], false);
        const invalid = join(dir, "invalid.db");
        cli(["restore", backup, invalid], false);
        assert(!existsSync(invalid));
        assert(!readdirSync(dir).some(name => name.includes(".stage-")), "Failed restore leaked staging files");
        check.exec("INSERT INTO note_fts(note_fts) VALUES('rebuild'); DROP TRIGGER note_update");
        cli(["doctor", backup], false);
        cli(["--write", backup], false);
      } finally { check.close(); }
      console.log("Storage: WAL snapshot, read-only access, two writers, retries, stale writes, revisions, FTS, rollback and archive passed");
    } finally {
      await Promise.all(clients.map(c => c.close()));
    }
  } finally { db.close(); }
}
