import { openDb } from "../src/db.ts";
import { probe, score, type Golden } from "./score.ts";

const golden = (await Bun.file(new URL("./golden.json", import.meta.url)).json()) as Golden;
const db = openDb();

const total = (db.query("SELECT count(*) c FROM note WHERE status='active'").get() as any).c;
const t0 = performance.now();
const probes = probe(db, golden);
const ms = performance.now() - t0;
const m = score(probes);

const row = (k: keyof typeof m) =>
  `${k.padEnd(10)} ${String(m[k]).padEnd(8)} ${String(golden.baseline[k]).padEnd(8)} ${
    m[k] >= golden.baseline[k] ? "" : `-${(golden.baseline[k] - m[k]).toFixed(3)}`
  }`;

console.log(`corpus: ${total} active notes · ${probes.length} queries · ${Math.round(ms)}ms total\n`);
console.log(`metric     bm25     pgvector delta`);
console.log(["recall@1", "recall@3", "recall@5", "mrr"].map((k) => row(k as any)).join("\n"));

const misses = probes.filter((p) => !p.top.slice(0, 5).some((id) => p.expect.includes(id)));
if (misses.length) {
  console.log(`\nnot found in top 5 (${misses.length}):`);
  for (const p of misses) console.log(`  want ${p.expect.join(",").padEnd(8)} got ${p.top.slice(0, 5).join(",")}  ${p.query}`);
}

// The gate grades recall@5, but the shipped default is k=8. Report both, so a
// pass is never mistaken for "every query works at the depth we actually serve".
const atDeployedK = probes.filter((p) => p.top.some((id) => p.expect.includes(id))).length;
console.log(`\nat the deployed k: ${atDeployedK}/${probes.length} queries surface a correct note somewhere in the results`);

// Headroom, in whole queries. A gate that passes by one query on a growing
// corpus will go red on its own — note 102 in this corpus records exactly that
// happening to this eval before.
const perQuery = 1 / probes.length;
const headroom = Math.floor((m["recall@5"] - golden.gate["recall@5"]) / perQuery + 1e-9);
console.log(`margin: ${headroom} quer${headroom === 1 ? "y" : "ies"} of headroom on recall@5`);

const pass = m["recall@5"] >= golden.gate["recall@5"] && m["recall@3"] >= golden.gate["recall@3"];
console.log(
  `\ngate: recall@5 >= ${golden.gate["recall@5"]} and recall@3 >= ${golden.gate["recall@3"]} -> ${pass ? "PASS" : "FAIL"}`,
);
process.exit(pass ? 0 : 1);
