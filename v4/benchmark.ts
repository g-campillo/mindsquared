// Local benchmark. Keep note contents, questions, IDs and per-project results
// out of logs. Supply the target's project to both clients; hide target IDs
// and required phrases from retrieval.
import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { buildServer } from "../src/mcp.ts";
import { lines } from "./review.ts";
import { connect } from "./verify-storage.ts";
import { responseTokens } from "./tokens.ts";

const [snapshot, reviewed, questions] = process.argv.slice(2);
if (!questions) throw Error("Usage: benchmark.ts V3_SNAPSHOT REVIEWED_DB PROBES.jsonl [--tokens]");
const probes = lines(questions, z.object({
  id: z.number().int().positive(), task: z.string().trim().min(1),
  required: z.array(z.string().trim().min(1)).min(1),
}));
const db = new Database(snapshot, { readonly: true });
const corpus = new Database(reviewed, { readonly: true });
const baseline = new Client({ name: "benchmark", version: "1" });
const [a, b] = InMemoryTransport.createLinkedPair();
const preview = await connect(reviewed, false);
const projects = new Set<string>();
const stats = () => ({ first: 0, top3: 0, top5: 0, phrases: 0, ms: [] as number[], responses: [] as string[] });
const v3 = stats(), v4 = stats(), expanded = stats();
async function request(client: Client, name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw Error(`${name} call failed`);
  return (r.content as { text: string }[])[0].text;
}
try {
  await buildServer(db).connect(b);
  await baseline.connect(a);
  for (const [i, { id, task, required }] of probes.entries()) {
    const row = db.query("SELECT project,body FROM note WHERE id=? AND status='active'").get(id) as
      { project: string | null; body: string } | null;
    const contains = (s: string) => required.every(w => s.toLowerCase().includes(w.toLowerCase()));
    if (!row || !contains(row.body) || !corpus.query("SELECT 1 FROM note WHERE id=? AND status='active'").get(id)) {
      throw Error(`Invalid or retired target for probe ${i + 1}`);
    }
    const project = row.project ?? undefined;
    if (project) projects.add(project);
    const score = (s: ReturnType<typeof stats>, ids: number[], evidence: string, start: number, responses: string[]) => {
      s.ms.push(performance.now() - start);
      s.responses.push(...responses);
      if (ids[0] === id) s.first++;
      if (ids.slice(0, 3).includes(id)) s.top3++;
      if (ids.slice(0, 5).includes(id)) s.top5++;
      if (ids.includes(id) && contains(evidence)) s.phrases++;
    };
    const t = performance.now();
    const search = await request(baseline, "brain_search", { query: task, project });
    const ids = [...search.matchAll(/^\[id (\d+) ·/gm)].map(m => Number(m[1]));
    const full = ids.length ? await request(baseline, "brain_get", { id: ids[0] }) : "";
    score(v3, ids, ids[0] === id ? full : "", t, full ? [search, full] : [search]);
    for (const [detail, s] of [["compact", v4], ["facts", expanded]] as const) {
      const start = performance.now();
      const raw = await request(preview, "brain_context", { task, project, detail, k: 5, budgetTokens: 4096 });
      const matches: { id: number; project: string | null; freshness: string; detailOmitted?: boolean;
        title?: string; excerpt?: string; summary?: string; fact?: { text: string }; facts?: { text: string }[] }[] =
        JSON.parse(raw).matches;
      if (matches.some(m => (project && !corpus.query("SELECT 1 FROM note WHERE id=? AND project=? AND status='active'").get(m.id, project)) ||
          (m.freshness === "review" && (!m.detailOmitted || m.title || m.fact || m.summary || m.facts || m.excerpt)))) {
        throw Error(`Scope or freshness failure on probe ${i + 1}`);
      }
      const target = matches.find(m => m.id === id);
      const evidence = target ? [target.title, target.excerpt, target.summary, target.fact?.text,
        ...target.facts?.map(f => f.text) ?? []].join("\n") : "";
      score(s, matches.map(m => m.id), evidence, start, [raw]);
    }
  }
  console.log({ probes: probes.length, projects: projects.size });
  for (const [name, { first, top3, top5, phrases, ms, responses }] of Object.entries({ v3, v4, expanded })) {
    ms.sort((x, y) => x - y);
    console.log(name, { first, top3, top5, phrases, calls: responses.length,
      bytes: responses.reduce((n, r) => n + Buffer.byteLength(r), 0), p95ms: Math.ceil(ms[Math.ceil(ms.length * .95) - 1]) });
  }
  if (process.argv.includes("--tokens")) {
    console.log("Response tokens [v3, compact, facts]:", responseTokens([v3.responses, v4.responses, expanded.responses]));
  }
} finally {
  await Promise.all([baseline.close(), preview.close()]);
  db.close();
  corpus.close();
}
