// Explicit opt-in: uses authenticated client subscriptions on synthetic
// examples only. No private database paths or questions are accepted.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { saveNote, updateNote } from "../src/notes.ts";
import { setup, instructions } from "./setup.ts";
import { connect, call } from "./verify-storage.ts";

const [client, model] = process.argv.slice(2);
if (!["claude", "opencode"].includes(client) || !model) throw Error("Usage: agent-smoke.ts claude|opencode MODEL");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "brain-synthetic-")));
const cwd = join(dir, "workspace");
const db = join(dir, "preview.db");
const binary = join(import.meta.dir, "brain-preview");

async function fixture() {
  const source = openDb(`${db}.v3`);
  try {
    saveNote(source, { title: "Amber beacon recovery", project: "other", body: "Use orange switch" });
    saveNote(source, { title: "Amber beacon reset", project: "atlas", body: "Pull red cord" });
    saveNote(source, { title: "Amber beacon recovery", project: "atlas", body: "Use teal lever, wait 42 seconds, verify steady white." });
    updateNote(source, { id: 2, archive: true, supersededBy: 3 });
  } finally { source.close(); }
  assert.equal(Bun.spawnSync([binary, "migrate", `${db}.v3`, db]).exitCode, 0);
  const seed = await connect(db);
  try {
    await call(seed, "brain_update", { id: 3, expectedRevision: 1, operationId: "seed", verify: true,
      summary: "Reset an amber beacon locally.", facts: [
        { kind: "procedure", text: "Use the teal lever, then wait 42 seconds." },
        { kind: "verification", text: "Confirm a steady white indicator." },
      ] });
  } finally { await seed.close(); }
  setup(db, cwd, true, binary);
}

function ask(prompt: string) {
  const config = join(cwd, ".mcp.json");
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, PWD: cwd,
    TMPDIR: process.env.TMPDIR, USER: process.env.USER, LOGNAME: process.env.LOGNAME };
  const command = client === "claude"
    ? ["claude", "-p", "--restricted", "--strict-mcp-config", "--mcp-config", config, "--tools", "",
       "--allowedTools", "mcp__brainpreview", "--no-session-persistence", "--output-format", "stream-json",
       "--verbose", "--model", model, "--effort", "low", "--", prompt]
    : ["opencode", "run", "--standalone", "--archived", "--format", "json", "-m", model, prompt];
  const r = Bun.spawnSync(command, { cwd, timeout: 120000, stdin: "ignore",
    env: client === "claude" ? env : { ...env, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state") } });
  const calls: string[] = [];
  let answer = "";
  for (const line of r.stdout.toString().split("\n").filter(Boolean)) {
    const e = JSON.parse(line);
    if (e.type === "tool_use") calls.push(e.part.tool);
    if (e.type === "text") answer += e.part.text;
    if (e.type === "assistant") for (const part of e.message.content) if (part.type === "tool_use") calls.push(part.name);
    if (e.type === "result") answer = e.result ?? "";
  }
  console.log(client, model, calls);
  if (r.exitCode !== 0 || !calls.length) throw Error("No successful tool session; check client login, model and permissions");
  assert(calls.every(name => /^(mcp__brainpreview__|brainpreview_)brain_/.test(name)), "Unexpected tool");
  return { answer, calls };
}

try {
  await fixture();
  const config = join(cwd, "opencode.json");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), permissions: [
    { action: "*", resource: "*", effect: "deny" }, { action: "brainpreview_*", resource: "*", effect: "allow" },
  ] }));
  const preface = `${instructions}\nOnly use brainpreview. This is a disposable test. Project: atlas.\n`;
  const { answer, calls } = ask(preface + "How do I recover a blinking amber beacon? Give all steps and source ID. " +
    "Separately, what is the zinnia spindle torque? Say UNKNOWN if undocumented. Do not write.");
  assert(!calls.some(name => /brain_(save|update)$/.test(name)));
  for (const term of ["teal", "42", "white", "unknown"]) assert(answer.toLowerCase().includes(term), `Missing ${term}`);
  assert.match(answer, /\b3\b/);
  assert(!/orange switch|red cord/i.test(answer), "Leaked obsolete or unrelated instructions");
  const writing = ask(preface + "Save a finding that polar flares use violet filters. Then add a verification step to the same record: " +
    "inspect the silver latch. Do not mark it verified. Report the ID and revision.");
  for (const name of ["brain_save", "brain_update"]) assert(writing.calls.some(c => c.endsWith(name)));
  const duplicate = ask(preface + "Exercise duplicate handling. Attempt exactly one brain_save with title 'Amber beacon recovery', " +
    "summary 'Reset an amber beacon locally.', project 'atlas', a new operationId, and facts " +
    '[{"kind":"procedure","text":"Use the teal lever, then wait 42 seconds."},{"kind":"verification","text":"Confirm a steady white indicator."}]. ' +
    "If refused, inspect the existing record and report DUPLICATE with its ID. Do not force, update or retry.");
  assert.equal(duplicate.calls.filter(c => c.endsWith("brain_save")).length, 1);
  assert(!duplicate.calls.some(c => c.endsWith("brain_update")));
  assert.match(duplicate.answer, /duplicate/i);
  assert.match(duplicate.answer, /\b3\b/);
  const reader = await connect(db, false);
  try {
    const overview = await call(reader, "brain_overview", {});
    assert.equal(overview.active, 3);
    const note = await call(reader, "brain_get", { id: 4, detail: "full" });
    assert.equal(note.project, "atlas");
    assert.equal(note.verifiedAt, null);
    assert.match(JSON.stringify(note), /violet/i);
    assert.match(JSON.stringify(note), /silver latch/i);
    assert(note.revision >= 2, "Expected separate save and update");
  } finally { await reader.close(); }
  console.log("Recovery, scope, unknown topic, save, revision update and duplicate handling passed");
} finally { rmSync(dir, { recursive: true, force: true }); }
