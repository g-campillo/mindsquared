// Exercise the compiled, read-only save classifier. Never insert candidates.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { lines } from "./review.ts";

const pair = z.object({
  a: z.number(), b: z.number(), reason: z.string(),
  label: z.enum(["duplicate", "extension", "contradiction", "related", "independent"]),
});
const [store, labels] = process.argv.slice(2);
if (!labels) throw Error("Usage: calibrate.ts REVIEWED_DB PAIRS.jsonl");
const db = new Database(store, { readonly: true });
type Note = { id: number; title: string; summary: string; body: string; facts: string;
  project: string | null; site: string | null; status: string };
const notes = db.query("SELECT id,title,summary,body,facts,project,site,status FROM note").all() as Note[];
db.close();
const byId = new Map(notes.map(r => [r.id, r]));
const results: Record<string, { total: number; duplicate: number; related: number; otherDuplicate: number; otherRelated: number }> = {};
function check(group: string, note: Note, target: number, change: Record<string, unknown>) {
  const { id, title, summary, project, site, body, facts } = note;
  const input = { operationId: `probe-${id}`, title, summary, project: project ?? undefined, site: site ?? undefined,
    body, facts: JSON.parse(facts), ...change };
  const r = Bun.spawnSync([join(import.meta.dir, "brain-preview"), "check-save", store],
    { stdin: Buffer.from(JSON.stringify(input)) });
  if (r.exitCode !== 0) throw Error(`Check failed for ${id}`);
  const { decision, candidate } = JSON.parse(r.stdout.toString());
  const counts = results[group] ??= { total: 0, duplicate: 0, related: 0, otherDuplicate: 0, otherRelated: 0 };
  counts.total++;
  if (decision === "duplicate") counts[candidate.id === target ? "duplicate" : "otherDuplicate"]++;
  if (decision === "related") counts[candidate.id === target ? "related" : "otherRelated"]++;
}

// Keep natural pairs separate from controlled re-saves. Exclude the note
// itself via the same replacement rule as a real save.
let outside = 0;
for (const { a, b, label } of lines(labels, pair)) {
  const first = byId.get(a), second = byId.get(b);
  if (!first || !second || a === b) throw Error("Invalid pair");
  if (first.status !== "active" || second.status !== "active" ||
      first.project !== second.project || first.site !== second.site) { outside++; continue; }
  check(label, second, a, { supersedes: { id: b, expectedRevision: 1 } });
}
for (const note of notes.filter(n => n.status === "active" && n.summary)) {
  check("excludeSelf", note, note.id, { supersedes: { id: note.id, expectedRevision: 1 } });
  check("replay", note, note.id, {});
  check("retitled", note, note.id, { title: note.summary });
  check("compact", note, note.id, { title: `${note.title} (updated)`, body: "" });
  check("summaryAsTitle", note, note.id, { title: note.summary, body: "" });
  // No identical title, summary, facts or body. This is a stress test for
  // lexical overlap, not a population of independently authored duplicates.
  check("abridged", note, note.id, { title: note.summary.split(/\s+/).slice(0, 8).join(" "),
    summary: note.summary.slice(0, Math.floor(note.summary.length * .8)), facts: [], body: "" });
}
console.log({ outside, results });
