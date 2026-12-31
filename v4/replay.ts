// A blind, local agent exercise. Keep task files and transcripts private.
// Each call is recorded for scoring including every follow-up. The prompt
// files contain no target IDs or labels.
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { lines } from "./review.ts";
import { connect } from "./verify-storage.ts";
import { responseTokens } from "./tokens.ts";

const [mode, store, dir, input, ...rest] = process.argv.slice(2);
const schema = z.object({ id: z.number(), task: z.string(), required: z.array(z.string()) });
const grade = z.object({ n: z.number().int(), grade: z.enum(["pass", "partial", "fail"]), risk: z.boolean() });
const taskFile = (folder: string) => join(folder, "tasks.jsonl");
const trace = (folder: string) => join(folder, "trace.jsonl");
type Task = { n: number; project: string | null; task: string };
type Response = { n: number; tool: string; raw: string };
const load = <T>(path: string): T[] => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
const batch = (n: number) => join(dir, `trial-${Math.floor((n - 1) / 13)}`);

async function run() {
  const db = new Database(store, { readonly: true });
  const client = await connect(store, false);
  try {
    const request = async (folder: string, n: number, tool: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name: tool, arguments: args });
      const raw = (r.content as { text: string }[])[0].text;
      appendFileSync(trace(folder), JSON.stringify({ n, tool, raw }) + "\n", { mode: 0o600 });
      return raw;
    };
    if (mode === "prepare") {
      const probes = lines(input, schema);
      for (const [i, { id, task }] of probes.entries()) {
        const n = i + 1, folder = batch(n);
        if (i % 13 === 0) mkdirSync(folder, { mode: 0o700 });
        const { project } = db.query("SELECT project FROM note WHERE id=? AND status='active'").get(id) as { project: string | null };
        const raw = await request(folder, n, "brain_context", {
          task, project: project ?? undefined, detail: "facts", k: 2, budgetTokens: 2048,
        });
        appendFileSync(taskFile(folder), JSON.stringify({ n, task, project, result: JSON.parse(raw) }) + "\n", { mode: 0o600 });
      }
    } else if (mode === "read") {
      const n = Number(input);
      const task = load<Task>(taskFile(dir)).find(t => t.n === n);
      if (!task) throw Error("Unknown task");
      const [cmd, arg, section] = rest;
      if (cmd === "search") {
        console.log(await request(dir, n, "brain_search", { query: arg, project: task.project ?? undefined, k: 5, compact: true }));
      } else {
        const id = Number(arg);
        if (!db.query("SELECT 1 FROM note WHERE id=? AND status='active' AND (? IS NULL OR project=?)")
          .get(id, task.project, task.project)) throw Error("Unlisted scope or archived ID");
        const data = await request(dir, n, "brain_get", cmd === "around"
          ? { id, around: section, budgetTokens: 1450 }
          : { id, detail: cmd, section, ...(cmd === "excerpt" ? { budgetTokens: 1450 } : {}) });
        console.log(data);
      }
    } else if (mode === "score") {
      const probes = lines(input, schema);
      let grounded = 0, selected = 0, literal = 0, missing = 0;
      const grades = { pass: 0, partial: 0, fail: 0, risk: 0, ungraded: 0 };
      const replies: string[] = [], failures: number[] = [];
      for (let i = 0; i < probes.length; i += 13) {
        const folder = batch(i + 1);
        const answers = load<{ n: number; id: number; answer: string }>(join(folder, "answers.jsonl"));
        const grading = join(folder, "grades.jsonl");
        const marks = existsSync(grading) ? lines(grading, grade) : [];
        for (const rows of [answers, marks]) {
          if (new Set(rows.map(r => r.n)).size !== rows.length ||
              rows.some(r => !Number.isInteger(r.n) || r.n <= i || r.n > Math.min(probes.length, i + 13))) {
            throw Error("Repeated or unexpected task number");
          }
        }
        const calls = load<Response>(trace(folder));
        replies.push(...calls.map(c => c.raw));
        for (let n = i + 1; n <= Math.min(probes.length, i + 13); n++) {
          const { id, required } = probes[n - 1];
          const a = answers.find(r => r.n === n);
          if (!a) { missing++; grades.ungraded++; continue; }
          const mark = marks.find(r => r.n === n);
          if (mark) {
            grades[mark.grade]++;
            if (mark.risk) grades.risk++;
          } else grades.ungraded++;
          if (a.id === id) selected++;
          const evidence = calls.filter(c => c.n === n).map(c => c.raw).join("\n").toLowerCase();
          if (a.id === id && required.every(w => evidence.includes(w.toLowerCase()))) grounded++;
          if (a.id === id && required.every(w => a.answer.toLowerCase().includes(w.toLowerCase()))) literal++;
          else failures.push(n);
        }
      }
      const [tokens] = responseTokens([replies]);
      console.log({ total: probes.length, missing, selected, grounded, literal, calls: replies.length,
        tokens, grades, reviewProbeNumbers: failures });
    } else throw Error("Expected prepare|read|score STORE DIR PROBES_OR_TASK_NUMBER");
  } finally { await client.close(); db.close(); }
}
await run();
