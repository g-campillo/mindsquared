import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDb } from "../src/db.ts";
import { saveNote } from "../src/notes.ts";
import { buildServer } from "../src/mcp.ts";

/** A real client talking to a real server over an in-memory pipe. No mocks. */
async function connect() {
  const db = openDb(":memory:");
  saveNote(db, {
    title: "Where entellitrak reads the license file path from",
    body: "The path comes from entellitrak.license.file. Related: [id 2].",
    type: "how-it-works", project: "etk-sandbox", tags: ["etk", "config"],
  });
  saveNote(db, {
    title: "RDO records silently skipped on EAB import",
    body: "The exclude list is read from the importing site.",
    type: "troubleshooting", project: "ra-tx-hhsc-dev",
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await buildServer(db).connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  return { client, db };
}

const textOf = (res: any) => String(res.content[0].text);

test("exposes exactly the six brain tools", async () => {
  const { client } = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  expect(names).toEqual([
    "brain_get", "brain_overview", "brain_recent",
    "brain_save", "brain_search", "brain_update",
  ]);
  await client.close();
});

test("brain_search declares query as its only required argument", async () => {
  const { client } = await connect();
  const tool = (await client.listTools()).tools.find((t) => t.name === "brain_search")!;
  expect((tool.inputSchema as any).required).toEqual(["query"]);
  await client.close();
});

test("brain_search returns rendered hits", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_search", arguments: { query: "entellitrak license" } }));
  expect(out).toContain("[id 1");
  expect(out).toContain("Where entellitrak reads");
  await client.close();
});

test("brain_search reports a generic query rather than dumping the corpus", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_search", arguments: { query: "how do I do that" } }));
  expect(out).toMatch(/too generic/);
  await client.close();
});

test("brain_search says how many results matched every term", async () => {
  const { client } = await connect();
  // "entellitrak license" alone AND-matches only note 1 (fullMatchCount ==
  // hits.length == 1), which is the documented all-full/silent case, not a
  // mix. Three terms are needed to get a genuine mix out of this two-note
  // fixture: adding "read" (present, via the porter stem of "reads"/"read",
  // in BOTH notes) keeps note 1 a full match on all three terms while
  // backfilling note 2 as a partial match on "read" alone.
  const out = textOf(await client.callTool({ name: "brain_search", arguments: { query: "entellitrak license read" } }));
  // Assert the exact counts, not just the phrase "matched all terms": that
  // phrase alone doesn't prove this is the mix branch specifically (wrong
  // counts, e.g. a mis-tallied fullMatchCount, would still satisfy a loose
  // pattern), and it's a substring careless enough to risk colliding with
  // wording elsewhere (the loose-match branch also talks about notes
  // "matched" and containing "all terms", just not contiguously today).
  // "1 of 2" pins down exactly what happened: note 1 matched all three terms,
  // note 2 was backfilled on "read" alone.
  expect(out).toMatch(/1 of 2 matched all terms/);
  await client.close();
});

test("brain_search labels a loose match so the agent knows the ranking is weaker", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_search", arguments: { query: "entellitrak importing" } }));
  expect(out).toContain("loose match");
  await client.close();
});

test("brain_search honours a project filter", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({
    name: "brain_search", arguments: { query: "read", project: "ra-tx-hhsc-dev" },
  }));
  expect(out).not.toContain("[id 1");
  await client.close();
});

test("brain_get returns the note and its related section", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_get", arguments: { id: 1 } }));
  expect(out).toContain("Where entellitrak reads");
  expect(out).toContain("## Related");
  expect(out).toContain("[id 2");
  await client.close();
});

test("brain_get reports a missing id without failing the call", async () => {
  const { client } = await connect();
  const res: any = await client.callTool({ name: "brain_get", arguments: { id: 999 } });
  expect(res.isError).toBeFalsy();
  expect(textOf(res)).toContain("no note with id 999");
  await client.close();
});

test("brain_save stores a genuinely new note", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({
    name: "brain_save",
    arguments: { title: "Maven bootstrap hangs on dependency resolution", body: "The gradle cache was cold." },
  }));
  expect(out).toMatch(/Saved note 3/);
  await client.close();
});

test("brain_save refuses a near-duplicate and offers the three-way menu", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({
    name: "brain_save",
    arguments: {
      title: "Where entellitrak reads the license file path from",
      body: "The path comes from entellitrak.license.file. Related: [id 2].",
    },
  }));
  expect(out).toContain("Not saved");
  expect(out).toContain("brain_update");
  expect(out).toContain("supersededBy");
  expect(out).toContain("force: true");
  await client.close();
});

test("brain_save with force overrides the near-duplicate refusal", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({
    name: "brain_save",
    arguments: {
      title: "Where entellitrak reads the license file path from",
      body: "The path comes from entellitrak.license.file. Related: [id 2].",
      force: true,
    },
  }));
  expect(out).toMatch(/Saved note 3/);
  await client.close();
});

test("brain_update appends to a body", async () => {
  const { client, db } = await connect();
  await client.callTool({ name: "brain_update", arguments: { id: 2, append: "Confirmed again today." } });
  expect((db.query("SELECT body FROM note WHERE id=2").get() as any).body).toContain("Confirmed again today.");
  await client.close();
});

test("brain_recent lists notes newest first", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_recent", arguments: { n: 5 } }));
  expect(out).toContain("[id 2");
  await client.close();
});

test("brain_overview reports totals and groupings", async () => {
  const { client } = await connect();
  const out = textOf(await client.callTool({ name: "brain_overview", arguments: {} }));
  expect(out).toContain("2 active");
  expect(out).toContain("how-it-works");
  expect(out).toContain("etk-sandbox");
  await client.close();
});

test("invalid arguments come back as an error result, not a thrown exception", async () => {
  const { client } = await connect();
  // Verified SDK behaviour: validation failures resolve with isError, never throw.
  const res: any = await client.callTool({ name: "brain_search", arguments: { k: 3 } });
  expect(res.isError).toBe(true);
  expect(textOf(res)).toContain("query");
  await client.close();
});

test("an unknown tool is rejected", async () => {
  const { client } = await connect();
  const res: any = await client.callTool({ name: "brain_nope", arguments: {} });
  expect(res.isError).toBe(true);
  await client.close();
});
