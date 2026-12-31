// Offline preparation only. Neither this script nor the input files are
// needed by the installed Blood service. Keep both files outside the repo.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { compareRows, connect } from "./verify-storage.ts";

const binary = join(import.meta.dir, "brain-preview");
const text = z.string().trim().min(1).max(2048).refine(s => !s.includes("\0"));
const id = z.number().int().positive().safe();
const annotation = z.object({
  id, summary: text,
  facts: z.array(z.object({ kind: text, text, source: text.optional() }).strict()).max(32),
  supersededBy: id.optional(), reason: text.optional(),
}).strict();
const bound = annotation.extend({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
type Entry = z.infer<typeof bound>;

function validateReplacements(rows: z.infer<typeof annotation>[], notes: { id: number; project: string | null }[]) {
  const projects = new Map(notes.map(n => [n.id, n.project]));
  const retiring = new Set(rows.filter(r => r.supersededBy).map(r => r.id));
  for (const { id, supersededBy, reason } of rows) {
    if (!projects.has(id)) throw Error(`Unknown review ${id}`);
    if (supersededBy && (!reason || retiring.has(supersededBy) ||
        projects.get(supersededBy) !== projects.get(id))) throw Error(`Invalid replacement for ${id}`);
  }
  return retiring.size;
}

export function lines<T>(path: string, schema: z.ZodType<T>): T[] {
  return readFileSync(path, "utf8").trim().split(/\r?\n/).map((line, i) => {
    try { return schema.parse(JSON.parse(line)); }
    catch { throw Error(`Invalid input on line ${i + 1}`); }
  });
}

// Bind to the exact original revision. Only use the frozen snapshot that
// reviewers actually read. Reuse the resulting manifest at final migration.
export function bindReview(snapshot: string, input: string, output: string) {
  const db = new Database(snapshot, { readonly: true });
  try {
    const original = db.query(`SELECT id,project,json_array(id,title,body,type,status,project,site,jira,
      source,tags,superseded_by,created_at,updated_at) AS evidence
      FROM note WHERE status='active' AND superseded_by IS NULL`).all() as
      { id: number; project: string | null; evidence: string }[];
    const byId = new Map(original.map(n => [n.id, n]));
    const rows = lines(input, annotation);
    if (rows.length !== original.length || new Set(rows.map(r => r.id)).size !== rows.length) {
      throw Error("Require exactly one review per active record");
    }
    const retiring = validateReplacements(rows, original);
    const manifest: Entry[] = rows.map(r => {
      const note = byId.get(r.id)!;
      const facts = r.facts.map(f => ({ ...f, source: f.source ?? `v3:${r.id}` }));
      return { ...r, facts, fingerprint: createHash("sha256").update(note.evidence).digest("hex") };
    });
    writeFileSync(output, manifest.map(r => JSON.stringify(r)).join("\n") + "\n", { flag: "wx", mode: 0o600 });
    console.log(`Bound ${manifest.length} reviews, ${retiring} replacements`);
  } finally { db.close(); }
}

export async function prepare(source: string, manifest: string, destination: string) {
  const rows = lines(manifest, bound);
  const dir = mkdtempSync(join(dirname(destination), ".review-"));
  const stage = join(dir, "staged.db");
  try {
    const stdin = Buffer.from(JSON.stringify(rows.map(({ id, fingerprint, summary, facts }) =>
      ({ id, fingerprint, summary, facts }))));
    const result = Bun.spawnSync([binary, "migrate-reviewed", source, stage], { stdin });
    if (result.exitCode !== 0) throw Error(`Review import failed: ${result.stderr}`);
    const retire = rows.filter(r => r.supersededBy);
    if (retire.length) {
      const db = new Database(stage, { readonly: true });
      try {
        validateReplacements(rows, db.query("SELECT id,project FROM note WHERE status='active' AND superseded_by IS NULL")
          .all() as { id: number; project: string | null }[]);
      } finally { db.close(); }
      const client = await connect(stage);
      try {
        for (const { id, supersededBy } of retire) {
          const response = await client.callTool({ name: "brain_update", arguments: {
            id, supersededBy, archive: true, operationId: `review:retire:${id}`, expectedRevision: 1,
          } });
          if (response.isError) throw Error(`Cannot retire ${id}`);
        }
      } finally { await client.close(); }
    }
    // Check all original fields again after archiving; recheck integrity
    // including FTS and publish only the complete store.
    compareRows(source, stage, "review");
    const backup = Bun.spawnSync([binary, "backup", stage, destination]);
    if (backup.exitCode !== 0) throw Error(`Publication failed: ${backup.stderr}`);
    console.log(`Prepared ${rows.length} annotations, ${retire.length} archived revisions`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const [cmd, source, input, output, extra] = process.argv.slice(2);
  if (!output || extra || !["bind", "prepare"].includes(cmd)) {
    throw Error("Usage: review.ts bind SNAPSHOT REVIEWS NEW_MANIFEST | prepare V3_SOURCE MANIFEST NEW_DB");
  }
  if (cmd === "bind") bindReview(source, input, output);
  else await prepare(source, input, output);
}
