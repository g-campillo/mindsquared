import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { saveNote } from "../src/notes.ts";

const DB = join(mkdtempSync(join(tmpdir(), "brain-cli-")), "notes.db");
const MAIN = new URL("../src/main.ts", import.meta.url).pathname;

beforeAll(() => {
  const db = openDb(DB);
  saveNote(db, {
    title: "RDO records silently skipped on EAB import",
    body: "The exclude list is read from the importing site.",
    type: "troubleshooting", project: "ra-tx-hhsc-dev",
  });
  db.close();
});

async function run(...args: string[]) {
  const p = Bun.spawn(["bun", "run", MAIN, ...args], {
    env: { ...process.env, BRAIN_DB: DB },
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { code: await p.exited, stdout, stderr };
}

test("doctor reports the db, schema version and note count", async () => {
  const r = await run("doctor");
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("schema:  v1");
  expect(r.stdout).toContain("1 active");
  expect(r.stdout).toContain("sqlite:  ok");
  expect(r.stdout).toContain("fts:     ok");
});

test("no subcommand prints usage and exits 0", async () => {
  const r = await run();
  expect(r.code).toBe(0);
  expect(r.stderr).toContain("brain mcp");
});

test("an unknown subcommand exits 2", async () => {
  const r = await run("nonsense");
  expect(r.code).toBe(2);
});

test("search prints the match mode and a hit", async () => {
  const r = await run("search", "-q", "eab import exclude list");
  expect(r.code).toBe(0);
  expect(r.stderr).toContain("match:");
  expect(r.stdout).toContain("[id 1");
});

test("search exits 1 when nothing matches", async () => {
  const r = await run("search", "-q", "kubernetes helm chart");
  expect(r.code).toBe(1);
});

test("get prints a note", async () => {
  const r = await run("get", "1");
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("RDO records silently skipped");
});

test("get exits 1 for a missing id", async () => {
  const r = await run("get", "999");
  expect(r.code).toBe(1);
});

test("doctor detects a wiped FTS index instead of reporting ok", async () => {
  // doctor's entire job. The bare `integrity-check` passes on a wiped index —
  // verified — so this test is what stops that blindness coming back.
  const dir = mkdtempSync(join(tmpdir(), "brain-fts-"));
  const wiped = join(dir, "wiped.db");
  const db = openDb(wiped);
  saveNote(db, { title: "Entellitrak license path", body: "read from config" });
  db.exec("INSERT INTO note_fts(note_fts) VALUES('delete-all')");
  db.close();

  const p = Bun.spawn(["bun", "run", MAIN, "doctor"], {
    env: { ...process.env, BRAIN_DB: wiped },
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
  });
  const out = await new Response(p.stdout).text();
  expect(await p.exited).not.toBe(0);
  expect(out).toMatch(/CORRUPT|STALE/);
});

test("doctor reports ok on a healthy database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-ok-"));
  const healthy = join(dir, "ok.db");
  const db = openDb(healthy);
  saveNote(db, { title: "Entellitrak license path", body: "read from config" });
  db.close();

  const p = Bun.spawn(["bun", "run", MAIN, "doctor"], {
    env: { ...process.env, BRAIN_DB: healthy },
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
  });
  const out = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  expect(out).toContain("fts:     ok");
});

test("a non-numeric -k is rejected rather than crashing in SQLite", async () => {
  const r = await run("search", "-q", "eab import", "-k", "abc");
  expect(r.code).toBe(2);
  expect(r.stderr).toMatch(/-k must be a positive number/);
  expect(r.stderr).not.toMatch(/SQLiteError|at .*\.ts:/);
});

test("a non-numeric get id is rejected with usage, not 'id NaN'", async () => {
  const r = await run("get", "abc");
  expect(r.code).toBe(2);
  expect(r.stderr).toMatch(/usage: brain get/);
  expect(r.stdout).not.toContain("NaN");
});

test("mcp writes ONLY JSON-RPC to stdout", async () => {
  // The single most important property of this binary: anything non-JSON on
  // stdout corrupts the protocol and breaks every Claude Code session.
  const p = Bun.spawn(["bun", "run", MAIN, "mcp"], {
    env: { ...process.env, BRAIN_DB: DB },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  p.stdin.write(
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}\n' +
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
  );
  await p.stdin.end();

  const stdout = await new Response(p.stdout).text();
  const stderr = await new Response(p.stderr).text();
  p.kill();

  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  expect(lines.length).toBeGreaterThanOrEqual(2);
  for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();

  const listed = lines.map((l) => JSON.parse(l)).find((m) => m.id === 2);
  expect(listed.result.tools.map((t: any) => t.name).sort()).toEqual([
    "brain_get", "brain_overview", "brain_recent",
    "brain_save", "brain_search", "brain_update",
  ]);
  // The startup banner must exist, and must be on stderr.
  expect(stderr).toContain("brain MCP server on stdio");
});
