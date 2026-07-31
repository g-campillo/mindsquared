import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { search, K_DEFAULT } from "./search.ts";
import {
  saveNote, getNote, updateNote, recentNotes, overview,
  nearDuplicate, relatedNotes, renderLine, renderNote,
} from "./notes.ts";
import { NOTE_TYPES } from "./types.ts";

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });

export function buildServer(db: Database): McpServer {
  const server = new McpServer({ name: "brain", version: "3.0.0" });

  server.registerTool(
    "brain_search",
    {
      description:
        "Search the persistent knowledge base (past issue resolutions, runbooks, how-things-work notes, project context). " +
        "Use before debugging anything that might have happened before, and whenever a site/env/tool is unfamiliar. " +
        "Matching is keyword-based over titles, tags and bodies — lead with distinctive terms such as identifiers, " +
        "error strings, hostnames or file names rather than a full sentence. If the first search misses, re-query with " +
        "synonyms or a different distinctive term rather than giving up.",
      inputSchema: {
        query: z.string().describe("Distinctive keywords. Full sentences work but keywords work better."),
        k: z.number().int().min(1).max(25).optional().describe(`Max results (default ${K_DEFAULT}).`),
        project: z.string().optional().describe("Optional project slug filter."),
        type: z.enum(NOTE_TYPES).optional().describe("Optional note type filter."),
        site: z.string().optional().describe("Optional site/env filter."),
        tag: z.string().optional().describe("Optional tag filter."),
      },
    },
    async ({ query, k, project, type, site, tag }) => {
      const filters = Object.fromEntries(
        Object.entries({ project, type, site, tag }).filter(([, v]) => v !== undefined),
      );
      const r = search(db, query, k ?? K_DEFAULT, filters);
      if (r.hits.length === 0) return text(r.message ?? "no hits");

      const body = r.hits
        .map((h) => `${renderLine(h.note)}\n   ${h.snippet}`)
        .join("\n");
      // A looser match is surfaced, not hidden: the agent should know that only
      // some of its terms matched before it trusts the ranking.
      // Tell the agent how much of what it is reading actually matched every
      // term. A silent mix of full and partial matches invites it to trust a
      // backfilled result as much as a full one.
      const note =
        r.fullMatchCount === 0
          ? "(loose match: no note contained all terms, so these matched any of them)"
          : r.fullMatchCount < r.hits.length
            ? `(${r.fullMatchCount} of ${r.hits.length} matched all terms; the rest matched only some)`
            : "";
      return text(note ? `${note}\n${body}` : body);
    },
  );

  server.registerTool(
    "brain_get",
    {
      description: "Fetch the full text of one note by id (ids come from brain_search/brain_recent).",
      inputSchema: { id: z.number().int().describe("Note id.") },
    },
    async ({ id }) => {
      const n = getNote(db, id);
      if (!n) return text(`no note with id ${id}`);
      // Related notes are a bonus, never the reason a fetch fails.
      let section: string[] = [];
      try {
        const rel = relatedNotes(db, n);
        section = [
          ...rel.outbound.map((r) => `→ ${renderLine(r)}`),
          ...rel.inbound.map((r) => `← ${renderLine(r)}`),
        ];
      } catch { /* ignore */ }
      return text(section.length ? `${renderNote(n)}\n\n## Related\n${section.join("\n")}` : renderNote(n));
    },
  );

  server.registerTool(
    "brain_save",
    {
      description:
        "Save a new note to the knowledge base. Prefer a specific, searchable title — it is weighted highest in " +
        "retrieval. Refuses a near-duplicate of an existing note unless force is set.",
      inputSchema: {
        title: z.string().min(3),
        body: z.string().min(1),
        type: z.enum(NOTE_TYPES).optional(),
        project: z.string().optional(),
        site: z.string().optional(),
        jira: z.string().optional(),
        tags: z.array(z.string()).optional(),
        force: z.boolean().optional().describe("Save even if a near-duplicate already exists."),
      },
    },
    async ({ force, ...input }) => {
      if (!force) {
        const dup = nearDuplicate(db, input.title, input.body);
        if (dup) {
          return text(
            `Not saved — this looks like note ${dup.note.id} (${dup.score.toFixed(2)} similarity):\n` +
              `  ${renderLine(dup.note)}\n\n` +
              `Pick one:\n` +
              `  - same finding, more detail -> brain_update {id: ${dup.note.id}, append: "..."}\n` +
              `  - this CONTRADICTS it       -> brain_save with force: true, then brain_update {id: ${dup.note.id}, archive: true, supersededBy: <new id>}\n` +
              `  - genuinely separate        -> brain_save with force: true`,
          );
        }
      }
      const n = saveNote(db, input);
      return text(`Saved note ${n.id}: ${n.title}`);
    },
  );

  server.registerTool(
    "brain_update",
    {
      description:
        "Patch an existing note by id: replace fields, append to the body, or archive it.",
      inputSchema: {
        id: z.number().int(),
        title: z.string().optional(),
        body: z.string().optional(),
        append: z.string().optional().describe("Append this to the existing body."),
        type: z.enum(NOTE_TYPES).optional(),
        project: z.string().optional(),
        site: z.string().optional(),
        jira: z.string().optional(),
        tags: z.array(z.string()).optional(),
        archive: z.boolean().optional(),
        supersededBy: z.number().int().nullable().optional().describe(
          "Id of the note that replaces this one. Use with archive:true when a new finding CONTRADICTS this note, " +
            "rather than editing the old one into silence — the superseded note keeps its history and points readers forward.",
        ),
      },
    },
    async (input) => {
      const n = updateNote(db, input);
      return text(n ? `Updated note ${n.id}: ${n.title}` : `no note with id ${input.id}`);
    },
  );

  server.registerTool(
    "brain_recent",
    {
      description: "List the most recently updated notes (optionally filtered by project/type/tag).",
      inputSchema: {
        n: z.number().int().min(1).max(50).optional(),
        project: z.string().optional(),
        type: z.enum(NOTE_TYPES).optional(),
        tag: z.string().optional(),
      },
    },
    async ({ n, project, type, tag }) => {
      const notes = recentNotes(db, n ?? 10, { project, type, tag });
      return text(notes.length ? notes.map((x) => renderLine(x)).join("\n") : "no notes");
    },
  );

  server.registerTool(
    "brain_overview",
    {
      description:
        "Snapshot of the knowledge base: totals, counts by type and project, most recent notes. " +
        "Use to see what the brain covers before searching.",
      inputSchema: {},
    },
    async () => {
      const o = overview(db);
      return text(
        [
          "# Brain overview",
          `notes: ${o.totals.active} active, ${o.totals.archived} archived`,
          "",
          "## By type",
          ...o.byType.map((r) => `${r.type}: ${r.n}`),
          "",
          "## By project",
          ...o.byProject.map((r) => `${r.project}: ${r.n}`),
          "",
          "## Recent",
          ...o.recent.map((n) => renderLine(n)),
        ].join("\n"),
      );
    },
  );

  return server;
}
