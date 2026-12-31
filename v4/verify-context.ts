import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDb } from "../src/db.ts";
import { buildServer } from "../src/mcp.ts";
import { saveNote, updateNote } from "../src/notes.ts";
import golden from "../eval/golden.json";
import { score, type Probe } from "../eval/score.ts";
import { call, connect, roundTrip } from "./verify-storage.ts";

type Input = Record<string, unknown>;
type Match = {
  id: number; scope: string; freshness: string; match: string;
  excerpt?: string; summary?: string; detailOmitted?: boolean;
  factIndex?: number; fact?: { kind: string; text: string };
};

async function context(client: Client, args: Input) {
  const result = await client.callTool({ name: "brain_context", arguments: args });
  assert(!result.isError, "context tool returned an error");
  const text = (result.content as {text: string}[])[0].text;
  assert(Buffer.byteLength(text) <= Number(args.budgetTokens ?? 2048));
  const { matches, omitted } = JSON.parse(text) as { matches: Match[]; omitted: number };
  const ids = matches.map(m => m.id);
  assert.equal(new Set(ids).size, ids.length);
  return { matches, omitted, ids, text };
}

function countTokens(label: string, baseline: string[], current: string[], offline = false) {
  if (!process.argv.includes("--tokens")) return;
  // Warm the local vocabulary on synthetic data first. Private response text
  // is only passed via stdin to the offline counter; only totals are printed.
  const counter = Bun.spawnSync(["uv", "run", ...(offline ? ["--offline"] : []),
    "--no-project", "--with", "tiktoken==0.14.0", "python", "-I", "-c", `
import json,sys,tiktoken
enc = tiktoken.get_encoding("o200k_base")
print(json.dumps([sum(len(enc.encode_ordinary(t)) for t in group) for group in json.load(sys.stdin)]))
`], { stdin: Buffer.from(JSON.stringify([baseline, current])) });
  assert.equal(counter.exitCode, 0, "Local token counter failed");
  const [before, after] = JSON.parse(counter.stdout.toString());
  console.log(`${label} response tokens (o200k_base): ${before} → ${after}`);
}

// Report the old labels independently: they include retired answers and a
// moving "recent" target. Current-answer assertions use the fixtures below.
export async function measureContext(client: Client) {
  const probes: Probe[] = [];
  let bytes = 0;
  for (const { query, expect } of golden.queries) {
    const { ids, text } = await context(client, { task: query });
    probes.push({ query, expect, top: ids });
    bytes += Buffer.byteLength(text);
  }
  console.log(`Context: ${probes.length} historical queries, ${bytes} response bytes`, score(probes));
}

const section = "## Repair\r\nUse the local agent.\r\n```text\r\n## Example\r\n```\r\n### Verify\r\nCheck status.\r\n";
const tasks = [
  {
    task: "maple install", answer: "Use the local agent.",
    body: section + `## Diagnostics
If the client still attempts the remote endpoint, inspect the effective configuration
in the running editor. A workspace override takes precedence over the user setting.
Restart the editor after changing the transport and check for a second registration.

## Rationale
The previous release needed a container to run a separate index. The native agent
ships the index in-process. Keeping the old endpoint enabled can make the client
list tools from both versions. The installer preserves custom profiles, so a
successful upgrade alone does not rule this out.`,
  },
  {
    task: "juniper upgrade", answer: "Run the schema check.",
    body: `## Preflight
Run the schema check. Stop if it reports a newer version than the binary supports.
Confirm there is enough free space for both the staged file and a backup.

## Procedure
Pause writers and take a consistent snapshot. Apply migrations to a new file.
Compare the number of active and archived rows separately and verify foreign keys.
Run the index integrity check before enabling the new writer.

## Recovery
If validation fails, open the previous version with the original file. Preserve
the staged copy for diagnosis. Once new records have been written, reconcile the
two histories before switching back.`,
  },
  {
    task: "spruce recovery", answer: "Restore the last snapshot.",
    body: `## Recovery
Restore the last snapshot. Use a fresh directory and leave the damaged file in place.
Start a read-only client and check the latest known record before resuming writes.

## When this applies
The catalog and index both fail their checks after an interrupted disk transfer.
An index-only failure can be repaired by rebuilding the projection from the catalog.

## Follow-up
Compare the restored revision numbers with the task log. Reapply outstanding
operations with their original request IDs, then check the receipt table for
duplicate submissions. Record which snapshot was used and the last replayed ID.`,
  },
];

function fixture(path: string) {
  const db = openDb(path);
  try {
    for (const t of tasks) {
      saveNote(db, { title: t.task, project: "atlas", type: "runbook", body: t.body });
    }
    saveNote(db, { title: "maple install", project: "other", body: "Other private instructions" }); // 4
    saveNote(db, { title: "maple install", project: "atlas", body: "Obsolete procedure" }); // 5
    saveNote(db, { title: "legacyboot", project: "atlas", body: "Wrong advice" }); // 6
    saveNote(db, { title: "Intermediate", project: "atlas", body: "Also retired" }); // 7
    updateNote(db, { id: 6, archive: true, supersededBy: 7 });
    updateNote(db, { id: 7, archive: true, supersededBy: 1 });
    saveNote(db, { title: "clover proxy", project: "atlas", body: "Unverified alternative" }); // 8
    saveNote(db, { title: "crossonly", project: "other", body: "Private" }); // 9
    updateNote(db, { id: 9, archive: true, supersededBy: 1 });
    db.exec("UPDATE note SET updated_at='2000-01-01T00:00:00.000Z' WHERE id=5");
  } finally { db.close(); }
}

export async function verifyContext(dir: string) {
  const path = join(dir, "context.db");
  fixture(path);
  const store = roundTrip(path);
  const writer = await connect(store);
  try {
    const saved = await call(writer, "brain_save", {
      title: "clover proxy", project: "atlas", operationId: "save", summary: "Confirm connectivity.",
      facts: [{ kind: "cause", text: "A stale lease" }, { kind: "fix", text: "Restart clover proxy" },
              { kind: "fix", text: "Check health", source: "manual" }],
    });
    assert.equal(saved.id, 10);
    await call(writer, "brain_update", { id: 10, expectedRevision: 1, operationId: "verify", verify: true });
    await call(writer, "brain_save", { title: "Unicode", project: "lab", operationId: "unicode",
      summary: "雪☃\"\\\n".repeat(500), body: "# Test\n" + "🪴\t\"".repeat(200) });
  } finally { await writer.close(); }

  const client = await connect(store, false);
  const db = new Database(path, { readonly: true });
  const v3 = new Client({ name: "baseline", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await buildServer(db).connect(b);
    await v3.connect(a);
    const scoped = (task: string, opts: Input = {}) => context(client, { task, project: "atlas", ...opts });
    const local = await scoped("maple install");
    assert.deepEqual(local.ids, [1, 5]);
    assert.equal(local.matches[0].freshness, "unverified");
    assert.equal(local.matches[1].freshness, "review");
    assert(local.matches[1].detailOmitted && !local.text.includes("Obsolete procedure"));
    const mixed = await scoped("maple install", { includeOtherProjects: true });
    assert.deepEqual(mixed.ids, [1, 5, 4]);
    assert.equal(mixed.matches[2].scope, "other");
    assert.deepEqual((await scoped("crossonly")).ids, []);
    assert.deepEqual((await scoped("maple spaceship")).ids, []);
    const partial = await scoped("maple install spaceship");
    assert.equal(partial.matches[0].match, "partial");
    assert.deepEqual((await scoped("quasarquux")).ids, []);
    const replacement = await scoped("legacyboot");
    assert.deepEqual(replacement.ids, [1]);
    assert.equal(replacement.matches[0].match, "replacement");
    assert(!replacement.text.includes("Wrong advice"));
    const recent = await scoped("recent work", { k: 1 });
    assert.deepEqual(recent.ids, [10]);
    assert.equal(recent.omitted, 5);
    const verified = await scoped("clover proxy");
    assert.deepEqual(verified.ids, [10, 8]);
    assert.equal(verified.matches[0].freshness, "verified");
    assert(JSON.parse(verified.text).matches[0].verifiedOn);
    assert.equal(verified.matches[0].factIndex, 1);
    assert.equal(verified.matches[0].fact?.text, "Restart clover proxy");
    assert(!verified.text.includes("stale lease"));
    const tiny = await scoped("maple install", { budgetTokens: 128 });
    assert.deepEqual(tiny.ids, [1]);
    assert(tiny.matches[0].detailOmitted);
    assert.equal(tiny.ids.length + tiny.omitted, 2);
    const big = await context(client, { task: "unicode", budgetTokens: 512 });
    assert(big.matches[0].detailOmitted);
    const get = (args: Input) => call(client, "brain_get", args);
    const historical = await get({ id: 10, revision: 1, factIndex: 1 });
    assert.equal(historical.currentRevision, 2);
    assert.equal(historical.verifiedAt, null);
    assert.deepEqual(historical.facts.map((f: any) => f.text), ["Restart clover proxy"]);
    assert.deepEqual((await get({ id: 10, factKind: "fix" })).facts.map((f: any) => f.text), ["Restart clover proxy", "Check health"]);
    assert.deepEqual((await get({ id: 10, factIndex: 99 })).facts, []);
    const part = await get({ id: 1, section: "Repair" });
    assert.equal(part.excerpt, section);
    assert(!part.truncated && !("body" in part));
    const bounded = await get({ id: 11, detail: "excerpt", budgetTokens: 512 });
    assert(bounded.truncated && !bounded.excerpt.includes("�"));
    assert(Buffer.byteLength(JSON.stringify(bounded)) <= 512);
    const historicalPart = await get({ id: 6, detail: "excerpt" });
    assert.equal(historicalPart.supersededBy, 7);
    assert.equal(historicalPart.status, "archived");
    for (const args of [{ factIndex: 1, factKind: "fix" }, { section: "Example" }, { detail: "full", budgetTokens: 256 }]) {
      await call(client, "brain_get", { id: 1, ...args }, false);
    }
    for (const args of [{task: "the"}, {task: "recent work"}, {task: "maple", project: ""},
                        {task: "maple", k: 0}, {task: "maple", budgetTokens: 127}]) {
      await call(client, "brain_context", args, false);
    }
    const structured = await client.callTool({ name: "brain_context", arguments: {
      task: "clover proxy", project: "atlas", structured: true,
    } });
    assert.deepEqual(structured.content, []);
    assert.deepEqual(structured.structuredContent, JSON.parse(verified.text));
    const selected = await client.callTool({ name: "brain_get", arguments: {
      id: 10, revision: 1, factIndex: 1, structured: true,
    } });
    assert.deepEqual(selected.content, []);
    assert.deepEqual(selected.structuredContent, historical);

    const baseline: string[] = [], current: string[] = [];
    for (const [i, { task, answer }] of tasks.entries()) {
      const search = await call(v3, "brain_search", { query: task, project: "atlas" });
      // Give the baseline the correct selection even if it ranks old advice first.
      const id = i + 1;
      assert(search.includes(`[id ${id} ·`));
      const read = await v3.callTool({ name: "brain_get", arguments: { id } });
      const full = (read.content as {text: string}[])[0].text;
      const result = await scoped(task);
      assert(full.includes(answer) && result.matches[0].excerpt?.includes(answer), `Missing answer: ${task}`);
      baseline.push(search, full);
      current.push(result.text);
    }
    const bytes = (items: string[]) => items.reduce((n, s) => n + Buffer.byteLength(s), 0);
    console.log(`Context tasks: ${tasks.length} required answers, search + get vs context: ${bytes(baseline)} → ${bytes(current)} bytes`);
    assert(bytes(current) < bytes(baseline));
    countTokens("Synthetic task", baseline, current);
  } finally {
    await Promise.all([client.close(), v3.close()]);
    db.close();
  }
}

// Rehearse one reviewed backfill on another disposable copy. Never apply
// edits by historical ID alone, or to the source or search parity database.
export async function verifyCurrent(v3: Client, migrated: string) {
  const setup = golden.queries.find(q => q.query.includes("new mac"))!;
  const probes = [
    { task: setup.query, required: [".local/bin", "brain install"] },
    { task: "brain import bundle", required: ["brain export", "brain import"] },
    { task: "brain FTS5 BM25", required: ["SQLite", "FTS5", "BM25"] },
    { task: "brain doctor", required: ["brain doctor"] },
  ];
  const store = `${migrated}.rehearsal`;
  const copy = Bun.spawnSync([join(import.meta.dir, "brain-preview"), "backup", migrated, store]);
  assert.equal(copy.exitCode, 0, "Cannot create rehearsal copy");
  const project = "second-brain";
  const writer = await connect(store);
  const db = new Database(store, { readonly: true });
  try {
    const rows = db.query(`SELECT id FROM note WHERE project=? AND status='active'
      AND title LIKE '%SQLite FTS5%' AND title LIKE '%BM25%' AND body LIKE '%brain install%'`).values(project);
    assert(rows.length === 1, "Current architecture label needs review");
    const id = Number(rows[0][0]);
    const baseline: string[] = [], current: string[] = [];
    let before = 0, retired = 0;
    for (const { task, required } of probes) {
      const result = await context(writer, { task, project, k: 1 });
      if (result.ids[0] === id && required.every(s => result.text.includes(s))) before++;
      if (setup.expect.includes(result.ids[0]) && !result.matches[0].detailOmitted) retired++;
      // Give the baseline the correct selection, even when ranked lower.
      for (const [name, args] of [["brain_search", { query: task, project }], ["brain_get", { id }]] as const) {
        const response = await v3.callTool({ name, arguments: args });
        assert(!response.isError);
        const text = (response.content as { text: string }[])[0].text;
        assert(name === "brain_search" ? text.includes(`[id ${id} ·`) : required.every(s => text.includes(s)),
          "Review the v3 reference answer");
        baseline.push(text);
      }
    }
    // Facts come from this repository, not generated summaries of private prose.
    await call(writer, "brain_update", { id, expectedRevision: 1, operationId: "current", verify: true,
      summary: "Installed Brain v3: local Bun binary with SQLite FTS5.",
      facts: [
        { kind: "setup", text: "Setting up Brain on a new Mac: bun run build, cp brain ~/.local/bin/brain, then brain install.", source: "README.md" },
        { kind: "transfer", text: "Run brain export on the old machine, then brain import <bundle.tar.gz> on the new one.", source: "README.md" },
        { kind: "retrieval", text: "Brain uses SQLite FTS5 with BM25 ranking.", source: "src/search.ts" },
        { kind: "check", text: "Run brain doctor to check SQLite and the search index.", source: "src/main.ts" },
      ],
    });
    for (const old of setup.expect) {
      assert(db.query("SELECT 1 FROM note WHERE id=? AND project=? AND status='active' AND title LIKE '%brain%'").get(old, project),
        "Retired setup labels need review");
      await call(writer, "brain_update", { id: old, expectedRevision: 1, operationId: `retire-${old}`, archive: true, supersededBy: id });
    }
    for (const { task, required } of probes) {
      const result = await context(writer, { task, project, k: 1 });
      assert(result.ids[0] === id && required.every(s => result.matches[0].fact?.text.includes(s)),
        "Reviewed answer missing from first result");
      current.push(result.text);
      const all = await context(writer, { task, project });
      assert(!all.ids.some(n => setup.expect.includes(n)), "Retired guidance leaked after replacement");
    }
    assert(!db.query(`SELECT 1 FROM note n JOIN history h ON h.id=n.id
      WHERE n.body IS NOT h.body OR n.title IS NOT h.title`).get(), "Rehearsal changed original evidence");
    assert.equal((await context(writer, { task: "quasarquux", project })).ids.length, 0);
    assert.equal((await context(writer, { task: "recent work", project, k: 1 })).ids[0], id);
    console.log(`Setup rehearsal: ${before}/${probes.length} → ${probes.length}/${probes.length} complete first answers; retired first answers ${retired} → 0`);
    countTokens("Setup rehearsal", baseline, current, true);
  } finally {
    db.close();
    await writer.close();
  }
}
