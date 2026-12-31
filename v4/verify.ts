// Exercise both MCP implementations against the same isolated file. No client
// gets the path to the original DB. The fixture suite runs without private data.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { dbPath, openDb } from "../src/db.ts";
import { buildServer } from "../src/mcp.ts";
import { saveNote, updateNote } from "../src/notes.ts";
import { score, type Probe } from "../eval/score.ts";
import golden from "../eval/golden.json";
import { roundTrip, verifyWrites } from "./verify-storage.ts";
import { verifyContext, measureContext, verifyCurrent } from "./verify-context.ts";
import { verifyReadiness } from "./verify-readiness.ts";
import { verifyReview } from "./verify-review.ts";
import { verifyClients } from "./verify-clients.ts";

const binary = join(import.meta.dir, "brain-preview");
const tool = "brain_search";
type Args = Record<string, unknown>;

async function search(client: Client, args: Args) {
  const result = await client.callTool({ name: tool, arguments: args });
  assert(!result.isError, "search returned a tool error");
  const content = result.content as { type: string; text: string }[];
  assert.equal(content.length, 1);
  assert.equal(content[0].type, "text");
  return content[0].text;
}

async function compare(path: string, queries: Args[], corpus: boolean, migrated = path) {
  const db = new Database(path, { readonly: true });
  const original = new Client({ name: "baseline", version: "1" });
  const preview = new Client({ name: "preview", version: "1" });
  const [client, server] = InMemoryTransport.createLinkedPair();
  const probes: Probe[] = [];
  let fullBytes = 0, compactBytes = 0;
  try {
    await buildServer(db).connect(server);
    await original.connect(client);
    await preview.connect(new StdioClientTransport({ command: binary, args: [migrated] }));
    const { tools } = await preview.listTools();
    assert.deepEqual(tools.map(t => t.name), migrated === path ? [tool] : [tool, "brain_get", "brain_context", "brain_recent", "brain_overview"]);
    assert.equal(tools[0].annotations?.readOnlyHint, true);
    assert.deepEqual(tools[0].inputSchema.required, ["query"]);
    for (const args of [{}, { query: 1 }, { query: "abc", k: 0 }, { query: "abc", k: 26 },
                        { query: "abc", type: "invalid" }, { query: "x".repeat(4097) },
                        { query: "abc", site: "a\0b" }, { query: "abc", type: null },
                        { query: "abc", project: null }, { query: "abc", k: null },
                        { query: "abc", compact: "no" }, { query: "abc", unexpected: true }]) {
      const result = await preview.callTool({ name: tool, arguments: args });
      assert.equal(result.isError, true);
    }
    for (const [i, args] of queries.entries()) {
      const expected = await search(original, args);
      const actual = await search(preview, args);
      const compact = await search(preview, { ...args, compact: true });
      // Avoid putting private notes in assertion failures.
      assert(actual === expected, `response mismatch for query ${i + 1}`);
      const ids = (s: string) => [...s.matchAll(/^\[id (\d+) ·/gm)].map(m => Number(m[1]));
      const top = ids(actual);
      assert.deepEqual(ids(compact), top, `compact rank mismatch for query ${i + 1}`);
      if (!corpus) assert(!compact.includes("\n   "), "compact mode leaked a snippet");
      assert(compact.length <= actual.length);
      if (corpus) probes.push({ ...golden.queries[i], top });
      fullBytes += Buffer.byteLength(actual);
      compactBytes += Buffer.byteLength(compact);
    }
    assert(compactBytes < fullBytes);
    console.log(`${corpus ? "Snapshot" : "Fixture"}: ${queries.length} identical responses; compact mode preserved ranked IDs (${fullBytes} → ${compactBytes} text bytes)`);
    if (corpus) {
      const metrics = score(probes);
      console.log(metrics);
      assert(metrics["recall@3"] >= golden.gate["recall@3"] && metrics["recall@5"] >= golden.gate["recall@5"], "Current corpus missed the historical retrieval gate");
      await measureContext(preview);
      await verifyCurrent(original, migrated);
    }
  } finally {
    await Promise.all([original.close(), preview.close()]);
    db.close();
  }
}

function fixture(path: string) {
  const db = openDb(path);
  try {
    saveNote(db, { title: "VPN DNS café", body: "fix a routing issue\nnext line", type: "decision",
      project: "alpha", site: "local", tags: ["a_b", "%"] });
    saveNote(db, { title: "VPN setup", body: "not near the office", project: "beta", tags: ["axb"] });
    saveNote(db, { title: "DNS", body: "missing record", tags: ["vpn-split"] });
    const old = saveNote(db, { title: "old VPN DNS", body: "archived" });
    updateNote(db, { id: old.id, archive: true });
  } finally {
    db.close();
  }
}

const dir = mkdtempSync(join(tmpdir(), "brain-preview-"));
try {
  const path = join(dir, "fixture.db");
  const missing = Bun.spawnSync([binary, path], { stdin: "ignore" });
  assert(missing.exitCode !== 0 && !existsSync(path), "missing database must fail without creating it");
  const other = new Database(path, { create: true });
  other.exec("PRAGMA user_version = 2");
  other.close();
  const future = Bun.spawnSync([binary, path], { stdin: "ignore" });
  assert(future.exitCode !== 0 && future.stdout.length === 0, "future schema must fail on stderr");
  rmSync(path);
  fixture(path);
  await compare(path, [
    { query: "VPN.dns" }, { query: "vpn DNS", k: 1 }, { query: "vpn nowhere" },
    { query: "how do I" }, { query: "missingx" }, { query: "cafe\u0301" },
    { query: '"NOT" (near*)' }, { query: "vpn vpn", project: "beta" },
    { query: "vpn", tag: "a_b" }, { query: "vpn", tag: "%" }, { query: "dns", tag: "vpn" },
    { query: "vpn", site: "local" }, { query: "vpn", type: "decision" },
    { query: "vpn", project: "' OR 1=1 --" }, { query: "dns", k: 25 },
  ], false);
  await verifyWrites(dir);
  await verifyContext(dir);
  await verifyReadiness(dir);
  await verifyReview(dir);
  if (process.argv.includes("--clients")) await verifyClients(dir);
  if (process.argv.includes("--corpus")) {
    const snapshot = join(dir, "snapshot.db");
    const source = new Database(dbPath(), { readonly: true });
    try {
      source.run("VACUUM INTO ?", [snapshot]);
    } finally {
      source.close();
    }
    await compare(snapshot, golden.queries.map(({ query }) => ({ query })), true, roundTrip(snapshot));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
