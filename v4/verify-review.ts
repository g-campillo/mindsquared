import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { saveNote } from "../src/notes.ts";
import { bindReview, prepare } from "./review.ts";
import { setup } from "./setup.ts";
import { connect, call } from "./verify-storage.ts";

export async function verifyReview(dir: string) {
  const source = join(dir, "original.db"), output = join(dir, "reviewed.db");
  const input = join(dir, "reviews.jsonl"), manifest = join(dir, "manifest.jsonl");
  const binary = join(import.meta.dir, "brain-preview");
  const db = openDb(source);
  const body = `See notes 2 and 3. Row id 4. ${'雪🍏"\\\n'.repeat(300)}FindThis${"続".repeat(500)}`;
  try {
    for (const [i, text] of [body, "[id 1] retired", "Note 1; notes 4, 1.", "Unrelated"].entries()) {
      saveNote(db, { title: `Procedure ${i + 1}`, body: text, project: "test" });
    }
    db.exec("UPDATE note SET updated_at='2000-01-01T00:00:00.000Z' WHERE id=4");
  } finally { db.close(); }
  const summary = "After a simulated outage, restore the beacon to the correct channel and confirm the indicator is green.";
  const facts = [{ kind: "check", text: "Check the beacon by inspecting the rear panel before selecting the target channel." },
                 { kind: "fix", text: "Select channel six." }];
  const rows = [
    { id: 1, summary, facts }, { id: 2, summary: "Retired", facts: [], supersededBy: 1, reason: "Old procedure" },
    { id: 3, summary: "Current advice", facts: [] }, { id: 4, summary: "Stalequux guidance", facts },
  ];
  const write = (v: unknown[]) => writeFileSync(input, v.map(r => JSON.stringify(r)).join("\n"));
  write(rows.slice(1));
  assert.throws(() => bindReview(source, input, manifest));
  write(rows.map(r => r.id === 1 ? { ...r, supersededBy: 2, reason: "Cycle" } : r));
  assert.throws(() => bindReview(source, input, manifest));
  write(rows);
  bindReview(source, input, manifest);
  assert.throws(() => bindReview(source, input, manifest));
  const annotations = readFileSync(manifest, "utf8").trim().split("\n").map(l => JSON.parse(l));
  const bad = join(dir, "bad.jsonl");
  for (const invalid of [annotations.slice(1), [...annotations, annotations[0]],
      annotations.map(r => r.id === 1 ? { ...r, supersededBy: 2, reason: "Cycle" } : r),
      [{ ...annotations[0], fingerprint: "wrong" }]]) {
    writeFileSync(bad, invalid.map(r => JSON.stringify(r)).join("\n"));
    await assert.rejects(prepare(source, bad, output));
    assert(!existsSync(output));
  }
  await prepare(source, manifest, output);
  await assert.rejects(prepare(source, manifest, output));
  const check = new Database(output, { readonly: true });
  try {
    assert.deepEqual(check.query("SELECT count(*),count(verified_at),sum(revision) FROM note").values(), [[4, 0, 5]]);
    assert.equal(check.query("SELECT count(*) FROM history").values()[0][0], 1);
    assert.equal(check.query("SELECT body FROM note WHERE id=1").values()[0][0], body);
  } finally { check.close(); }
  const workspace = join(dir, "workspace");
  setup(output, workspace, false, binary);
  assert.throws(() => setup(output, workspace, true, binary));
  const config = (file: string) => JSON.parse(readFileSync(join(workspace, file), "utf8"));
  assert.deepEqual(config(".mcp.json").mcpServers.brainpreview.args, config("opencode.json").mcp.servers.brainpreview.command.slice(1));
  assert.equal(config(".mcp.json").mcpServers.brainpreview.args.length, 1);
  const client = await connect(output);
  try {
    const links = await call(client, "brain_get", { id: 1, related: true });
    assert.deepEqual(links.related, { inbound: [3], outbound: [3] });
    const part = await call(client, "brain_get", { id: 1, around: "findthis", budgetTokens: 600 });
    assert(part.startByte > 0 && part.truncated && part.excerpt.includes("FindThis"));
    assert(Buffer.byteLength(JSON.stringify(part)) <= 600 && !part.excerpt.includes("�"));
    for (const bad of [{ around: "absent" }, { around: "x", section: "y" }, { around: "" }, { detail: "excerpt", related: true }]) {
      await call(client, "brain_get", { id: 1, ...bad }, false);
    }
    const stale = await call(client, "brain_context", { task: "stalequux", detail: "facts" });
    assert(stale.matches[0].detailOmitted && !stale.matches[0].facts && !stale.matches[0].summary);
    const detailed = await call(client, "brain_context", { task: "beacon", detail: "facts", k: 1 });
    assert.equal(detailed.matches[0].summary, summary);
    assert.equal(detailed.matches[0].facts[1].source, "v3:1");
    const limited = await call(client, "brain_context", { task: "beacon", detail: "facts", k: 1, budgetTokens: 380 });
    assert(limited.matches[0].detailOmitted && Buffer.byteLength(JSON.stringify(limited)) <= 380);
    await call(client, "brain_context", { task: "beacon", detail: "invalid" }, false);
    const input = { title: "New label", operationId: "overlap", project: "test", summary };
    const probe = Bun.spawnSync([binary, "check-save", output], { stdin: Buffer.from(JSON.stringify(input)) });
    assert.equal(JSON.parse(probe.stdout.toString()).decision, "related");
    assert.equal((await call(client, "brain_overview", {})).active, 3);
    await call(client, "brain_save", { ...input, facts }, false);
    const saved = await call(client, "brain_save", input);
    assert.deepEqual(saved.possiblyRelated, { id: 1, revision: 1 });
    assert.deepEqual(await call(client, "brain_save", input), saved);
    assert.equal((await call(client, "brain_overview", {})).active, 4);
  } finally { await client.close(); }
  const changed = openDb(source);
  try { changed.exec("UPDATE note SET body='changed' WHERE id=1"); }
  finally { changed.close(); }
  const stale = join(dir, "stale.db");
  await assert.rejects(prepare(source, manifest, stale), /changed review target/);
  assert(!existsSync(stale));
  console.log("Review: fingerprint checks, atomic import, citations, excerpts, hints and registration passed");
}
