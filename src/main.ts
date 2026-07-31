#!/usr/bin/env bun
/**
 * Single binary entrypoint.
 *
 * CRITICAL for `mcp`: stdout is the JSON-RPC stream. Anything else written
 * there corrupts the protocol, so every diagnostic in this process goes to
 * stderr.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { openDb, dbPath, SCHEMA_VERSION } from "./db.ts";
import { search } from "./search.ts";
import { getNote, updateNote, renderLine, renderNote } from "./notes.ts";
import { buildServer } from "./mcp.ts";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};
const has = (name: string) => rest.includes(name);

switch (cmd) {
  case "mcp": {
    const server = buildServer(openDb());
    await server.connect(new StdioServerTransport());
    console.error(`brain MCP server on stdio · ${dbPath()}`);
    break; // stays alive on the transport
  }

  case "search": {
    const q = flag("-q") ?? flag("--query") ?? rest.filter((a) => !a.startsWith("-")).join(" ");
    if (!q) {
      console.error('usage: brain search -q "your query" [-k 8]');
      process.exit(2);
    }
    const k = Number(flag("-k") ?? 8);
    if (!Number.isInteger(k) || k < 1) {
      console.error(`-k must be a positive number, got ${JSON.stringify(flag("-k"))}`);
      process.exit(2);
    }
    const r = search(openDb(), q, k);
    if (r.hits.length === 0) {
      console.error(r.message ?? "no hits");
      process.exit(1);
    }
    console.error(`match: ${r.matchMode}`);
    for (const h of r.hits) {
      console.log(renderLine(h.note, ` · ${h.score.toFixed(4)}`));
      console.log(`         ${h.snippet}`);
    }
    break;
  }

  case "get": {
    const id = Number(rest[0]);
    if (!Number.isFinite(id)) {
      console.error(`usage: brain get <id> — got ${JSON.stringify(rest[0] ?? "")}`);
      process.exit(2);
    }
    const n = getNote(openDb(), id);
    if (!n) {
      console.error(`no note with id ${id}`);
      process.exit(1);
    }
    console.log(renderNote(n));
    break;
  }

  case "edit": {
    const { renderMarkdown, parseMarkdown } = await import("./transfer.ts");
    const db = openDb();
    const id = Number(rest[0]);
    const n = getNote(db, id);
    if (!n) {
      console.error(`no note with id ${id}`);
      process.exit(1);
    }
    const tmp = `${process.env.TMPDIR ?? "/tmp"}/brain-${id}.md`;
    await Bun.write(tmp, renderMarkdown(n));
    const editor = process.env.EDITOR ?? "vi";
    const p = Bun.spawnSync([editor, tmp], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    if (p.exitCode !== 0) {
      console.error(`${editor} exited ${p.exitCode}; nothing saved`);
      process.exit(1);
    }
    const edited = parseMarkdown(await Bun.file(tmp).text());
    // Every field parseMarkdown understands is written back. Omitting
    // status/superseded_by silently discarded edits the user could see in the
    // file they had just saved.
    updateNote(db, {
      id,
      title: edited.title,
      body: edited.body,
      type: edited.type,
      project: edited.project,
      site: edited.site,
      jira: edited.jira,
      tags: edited.tags,
      archive: edited.status === "archived",
      supersededBy: edited.superseded_by,
    });
    console.error(`updated note ${id}`);
    break;
  }

  case "export": {
    const { exportBundle, exportMarkdownDir } = await import("./transfer.ts");
    const db = openDb();
    const target = rest.find((a) => !a.startsWith("-"));
    const r = has("--markdown") ? exportMarkdownDir(db, target) : exportBundle(db, target);
    console.error(`${r.count} notes -> ${r.path}`);
    break;
  }

  case "import": {
    const { importBundle, importMarkdownDir } = await import("./transfer.ts");
    const src = rest.find((a) => !a.startsWith("-"));
    if (!src) {
      console.error("usage: brain import <bundle.tar.gz> | brain import --from-markdown <dir>");
      process.exit(2);
    }
    const n = has("--from-markdown")
      ? await importMarkdownDir(src, { force: has("--force") })
      : await importBundle(src, { force: has("--force") });
    console.error(`imported ${n} notes`);
    break;
  }

  case "install": {
    const bin = process.execPath;
    // remove-then-add is the idempotent form: `add` alone fails if the entry
    // already exists, and there is no `--force` on it.
    Bun.spawnSync(["claude", "mcp", "remove", "brain", "-s", "user"], { stderr: "ignore" });
    const p = Bun.spawnSync(["claude", "mcp", "add", "brain", "-s", "user", "--", bin, "mcp"], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if (p.exitCode !== 0) {
      console.error("failed — is the `claude` CLI on PATH?");
      process.exit(1);
    }
    console.error(`registered: ${bin} mcp`);
    break;
  }

  case "doctor": {
    const path = dbPath();
    console.log(`db:      ${path}`);
    const db = openDb();
    const { user_version } = db.query("PRAGMA user_version").get() as any;
    console.log(`schema:  v${user_version} (binary knows v${SCHEMA_VERSION})`);
    const active = (db.query("SELECT count(*) c FROM note WHERE status='active'").get() as any).c;
    console.log(`notes:   ${active} active`);
    const integrity = db.query("PRAGMA integrity_check").get() as any;
    console.log(`sqlite:  ${integrity.integrity_check}`);

    // TWO fts checks, because they catch different failures and the obvious one
    // catches neither. Verified against a deliberately wiped index:
    //   bare 'integrity-check'        -> passes. Blind. Detects nothing.
    //   'integrity-check' with rank 1 -> "database disk image is malformed"
    //   canary MATCH                  -> 0 hits
    // rank 1 finds structural corruption. The canary finds an index that is
    // structurally valid but does not actually contain the corpus — what a
    // failed rebuild or a half-applied migration looks like, and the state in
    // which every search silently returns nothing.
    let ftsOk = true;
    try {
      db.exec(`INSERT INTO note_fts(note_fts, rank) VALUES('integrity-check', 1)`);
    } catch (e) {
      console.log(`fts:     CORRUPT — ${(e as Error).message}`);
      ftsOk = false;
    }
    if (ftsOk) {
      // Not filtered to active, matching assertSearchable: filtering to
      // status='active' left the canary null on an all-archived corpus and
      // silently skipped the check. Still guarded by `if (canary)` below for
      // the genuinely empty database, where no row exists at all.
      const canary = db.query("SELECT id, title FROM note ORDER BY id LIMIT 1").get() as any;
      if (canary) {
        const token = (String(canary.title).toLowerCase().match(/[a-z]{5,}/g) ?? [])[0];
        if (token) {
          const hits = (
            db.query("SELECT count(*) c FROM note_fts WHERE note_fts MATCH ?").get(`"${token}"`) as any
          ).c;
          if (hits === 0) {
            console.log(`fts:     STALE — searching "${token}" from note ${canary.id} finds nothing`);
            ftsOk = false;
          }
        }
      }
    }
    if (!ftsOk) {
      console.log(`         rebuild with: brain import --from-markdown <dir>`);
      process.exit(1);
    }
    console.log(`fts:     ok`);
    break;
  }

  default:
    console.error(
      [
        "brain — persistent knowledge base for Claude Code",
        "",
        "  brain mcp                        run the stdio MCP server",
        '  brain search -q "..." [-k 8]     query the brain',
        "  brain get <id>                   print one note",
        "  brain edit <id>                  edit one note in $EDITOR",
        "  brain export [path.tar.gz]       bundle -> ~/Downloads by default",
        "  brain export --markdown [dir]    loose .md files -> ~/Downloads by default",
        "  brain import <path.tar.gz>       restore a bundle",
        "  brain import --from-markdown <dir>",
        "  brain install                    register the MCP server with Claude Code",
        "  brain doctor                     health check",
      ].join("\n"),
    );
    process.exit(cmd ? 2 : 0);
}
