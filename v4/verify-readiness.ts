import assert from "node:assert/strict";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openDb } from "../src/db.ts";
import { saveNote, updateNote } from "../src/notes.ts";
import { call, connect, roundTrip } from "./verify-storage.ts";

const binary = join(import.meta.dir, "brain-preview");
function cli(args: string[], input?: unknown, success = true) {
  const stdin = input === undefined ? "ignore" : Buffer.from(JSON.stringify(input));
  const result = Bun.spawnSync([binary, ...args], { stdin });
  assert.equal(result.exitCode === 0, success, `${args[0]}: ${result.stderr}`);
  if (!success) assert.equal(result.stdout.length, 0);
  return result.stdout.toString().trim();
}

export async function verifyReadiness(dir: string) {
  const path = join(dir, "readiness.db");
  const db = openDb(path);
  try {
    for (let i = 1; i <= 28; i++) {
      saveNote(db, { title: `Atlas service ${i}`, body: `Evidence ${i}`, project: "atlas",
        site: "prod", tags: i === 1 ? ["a_b", "%", "path\\x"] : ["axb"], type: "decision" });
    }
    updateNote(db, { id: 28, archive: true });
    db.exec("UPDATE note SET updated_at='2001-01-01T00:00:00.000Z' WHERE id=1");
  } finally { db.close(); }
  cli(["edit", path], {}, false);
  const store = roundTrip(path);
  const read = (cmd: string, ...args: string[]) => JSON.parse(cli([cmd, store, ...args]));
  const overview = read("overview");
  assert.equal(overview.active, 27);
  assert.equal(overview.archived, 1);
  assert.equal(overview.byProject.atlas, 27);
  assert.equal(overview.byType.decision, 27);
  assert.equal(overview.recent.length, 10);
  assert.equal(overview.needsReview, 1);
  assert.equal(overview.missingSummary, 27);
  assert.equal(read("doctor").fts, "ok");
  const page = read("review").notes;
  assert.equal(page.length, 25);
  assert.equal(page[0].needsReview, true);
  assert.deepEqual(read("review", "25").notes.map((n: any) => n.id), [26, 27]);
  assert.equal(read("get", "1").body, "Evidence 1");
  assert.equal(read("recent", "1").notes[0].id, 27);
  assert.match(cli(["search", store, "-q", "Atlas", "-k", "1"]), /Atlas service/);
  for (const args of [["get", store, "bad"], ["search", store, "-q", "Atlas", "-k", "0"],
                      ["recent", store, "51"], ["review", store, "-1"], ["edit", store, "unexpected"]]) {
    cli(args, undefined, false);
  }
  const a = await connect(store);
  // The first reader must be able to see the WAL before any MCP writes.
  const early = new Database(store, { readonly: true });
  try { assert.equal(early.query("SELECT count(*) FROM note").values()[0][0], 28); }
  finally { early.close(); }
  const reader = await connect(store, false);
  const b = await connect(store);
  try {
    assert.equal((await a.listTools()).tools.length, 7);
    const structured = await reader.callTool({ name: "brain_overview", arguments: { structured: true } });
    assert.deepEqual(structured.content, []);
    assert.deepEqual(structured.structuredContent, overview);
    assert.deepEqual(await call(reader, "brain_recent", { n: 3 }), read("recent", "3"));
    for (const tag of ["a_b", "%", "path\\x"]) {
      const recent = await call(reader, "brain_recent", { tag, project: "atlas", site: "prod", type: "decision" });
      assert.deepEqual(recent.notes.map((x: any) => x.id), [1]);
    }
    assert.deepEqual((await call(reader, "brain_recent", { site: "test" })).notes, []);
    for (const args of [{ n: 0 }, { n: 51 }, { type: "unknown" }, { site: null }, { project: "" }, { tag: "a_b %" }]) {
      await call(reader, "brain_recent", args, false);
    }
    const save = { title: "Gateway resolver cache failure", project: "atlas", site: "prod",
      summary: "Refresh the local address cache", facts: [{ kind: "fix", text: "Restart the resolver service" }] };
    const race = await Promise.all([a, b].map((c, i) => c.callTool({
      name: "brain_save", arguments: { ...save, operationId: `create-${i}` },
    })));
    assert.equal(race.filter(r => r.isError).length, 1);
    assert.match(JSON.stringify(race.find(r => r.isError)?.content), /duplicate: id 29 revision 1/);
    const near = { ...save, title: "Gateway resolver cache failure after reboot", body: "Extra logging details", operationId: "near" };
    assert.match(await call(a, "brain_save", near, false), /duplicate: id 29/);
    assert.equal(read("doctor").operations, 1);
    const forced = await call(a, "brain_save", { ...near, force: true });
    assert.equal(forced.id, 30);
    await call(a, "brain_save", near, false);
    await call(a, "brain_save", { ...save, operationId: "other", project: "other" });
    await call(a, "brain_save", { ...save, operationId: "site", site: "test" });
    const symbolic = { title: "⚙", summary: "☃", operationId: "symbol" };
    const sym = await call(a, "brain_save", symbolic);
    await call(a, "brain_save", { ...symbolic, operationId: "again" }, false);
    await call(a, "brain_save", { ...symbolic, operationId: "supersede", supersedes: { id: sym.id, expectedRevision: 1 } });
    const long = { title: "Fallback", summary: "Diagnostic", body: "An identical verbatim input. ".repeat(4) };
    await call(a, "brain_save", { ...long, operationId: "long" });
    await call(a, "brain_save", { ...long, title: "Alternative", operationId: "renamed" }, false);

    const edit = { operationId: "edit", id: 1, expectedRevision: 1, project: "beta", site: "staging",
      body: "Replacement", append: "Extra", type: "runbook", jira: "B-8", tags: ["new"], summary: "Checked" };
    cli(["edit", store], { ...edit, body: null }, false);
    const receipt = JSON.parse(cli(["edit", store], edit));
    assert.equal(receipt.revision, 2);
    assert.deepEqual(await call(a, "brain_update", edit), receipt);
    assert.equal(read("get", "1").body, "Replacement\n\nExtra");
    assert.equal(read("get", "1").jira, edit.jira);
    assert.equal(read("review").notes[0].id, 2);
    assert.equal((await call(reader, "brain_recent", { project: "beta", type: "runbook", tag: "new" })).notes[0].id, 1);
    const update = { id: 1, expectedRevision: 2, operationId: "restore" };
    for (const bad of [{ type: "invalid" }, { tags: ["a b"] }, { supersededBy: 2 }, { archive: true, supersededBy: 1 },
                       { archive: true, supersededBy: 28 }, { archive: true, supersededBy: 999 }]) {
      await call(a, "brain_update", { ...update, ...bad }, false);
    }
    await call(a, "brain_update", { ...update, restoreRevision: 1 });
    const restored = read("get", "1");
    assert.equal(restored.project, "atlas");
    assert.equal(restored.site, "prod");
    assert.equal(restored.type, "decision");
    assert.equal(restored.tags, "a_b % path\\x");
    assert.equal(restored.body, "Evidence 1");
    await call(b, "brain_update", { id: 1, expectedRevision: 3, operationId: "link", archive: true, supersededBy: 2 });
    assert.equal(read("get", "1").supersededBy, 2);
    assert.equal(read("doctor").fts, "ok");
  } finally { await Promise.all([reader.close(), a.close(), b.close()]); }

  console.log("Readiness: CLI, listings, review pagination, duplicate races, metadata recovery and existing replacements passed");
}
