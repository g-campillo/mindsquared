/**
 * One-time calibration for DUP_THRESHOLD.
 *
 * Prints the highest-scoring note pairs in the real corpus. Read the list and
 * pick a threshold that sits just below the pairs you consider genuine
 * duplicates and above everything else, then update DUP_THRESHOLD in
 * src/notes.ts with the chosen value and the reasoning.
 */
import { openDb, rowToNote } from "../src/db.ts";
import { dupScore } from "../src/notes.ts";

const db = openDb();
const notes = (db.query("SELECT * FROM note WHERE status='active' ORDER BY id").all() as any[])
  .map(rowToNote);

const pairs: { a: number; b: number; score: number; at: string; bt: string }[] = [];
for (let i = 0; i < notes.length; i++) {
  for (let j = i + 1; j < notes.length; j++) {
    const score = dupScore(notes[i].title, notes[i].body, notes[j].title, notes[j].body);
    pairs.push({ a: notes[i].id, b: notes[j].id, score, at: notes[i].title, bt: notes[j].title });
  }
}
pairs.sort((x, y) => y.score - x.score);

console.log(`${notes.length} notes, ${pairs.length} pairs\n`);
console.log("top 30 by score:\n");
for (const p of pairs.slice(0, 30)) {
  console.log(`${p.score.toFixed(3)}  [${p.a}] ${p.at.slice(0, 60)}`);
  console.log(`       [${p.b}] ${p.bt.slice(0, 60)}\n`);
}

const buckets = [0.9, 0.8, 0.7, 0.6, 0.55, 0.5, 0.4, 0.3];
console.log("pairs at or above each candidate threshold:");
for (const t of buckets) {
  console.log(`  >= ${t.toFixed(2)}  ${pairs.filter((p) => p.score >= t).length}`);
}
