<h1 align="center"><img src="docs/brain.svg" alt="Brain — Local memory for AI agents" width="100%"></h1>

<p align="center">
  <a href="#quickstart">Quickstart</a> &nbsp;·&nbsp;
  <a href="#connect-your-client">Connect your client</a> &nbsp;·&nbsp;
  <a href="#try-it">Try it</a> &nbsp;·&nbsp;
  <a href="#mcp-tools">MCP tools</a> &nbsp;·&nbsp;
  <a href="#backups-and-migration">Backups</a>
</p>

**Brain gives AI agents a shared, searchable memory.** Save a debugging breakthrough in one client. Recall the fix next week in another, even if you've switched model providers.

Brain is a local [Model Context Protocol](https://modelcontextprotocol.io/) server. Any client that supports MCP over stdio can use it. Point multiple clients at the same SQLite database to share project decisions, fixes and procedures.

| What you want to remember | What Brain gives the next agent |
| --- | --- |
| Why a project made a decision | A short summary, the reasoning and a stable note ID |
| How to fix a recurring failure | Ordered steps and checks, scoped to the project |
| What changed since the last fix | Revision history, verification dates and links to replacements |

Brain uses SQLite FTS5 and BM25 to find relevant notes. The agent can read a single fact or a short excerpt before deciding whether it needs the full record. **Brain itself makes no model calls** and needs no API key, embedding service or background daemon.

## Quickstart

Brain is written in [Blood](https://github.com/anomalyco/blood). It builds into one executable linked to system SQLite through a small C adapter.

**Tested on Apple Silicon macOS** with Xcode Command Line Tools (Apple Clang 17 or newer) and [Blood 0.0.30](https://github.com/anomalyco/blood/releases/tag/v0.0.30). Put `blood` on your `PATH`. Use SQLite 3.45 or newer with FTS5 and JSON support. Run the blocks in the same shell so `BIN` and `DB` stay available.

### 1. Build the server

If `~/.local/bin/brain` already exists, preserve it for rollback before installing the new binary.

```sh
git clone https://github.com/g-campillo/mindsquared.git
cd mindsquared
blood --frozen test
blood --frozen build -o brain

BIN="$HOME/.local/bin/brain"
DB="$HOME/.local/share/brain/notes.db"
mkdir -p "$HOME/.local/bin"
install -m 755 brain "$BIN"
```

### 2. Create a database

**Already have notes?** Skip initialization. If you used the Blood preview, keep your existing database path (often `~/.local/share/brain-v4/notes.db`). Set `DB` to that absolute path, run `"$BIN" doctor "$DB"` and [connect your client](#connect-your-client). For a v3 database or backup, follow [Backups and migration](#backups-and-migration).

```sh
mkdir -p -m 700 "$(dirname "$DB")"
"$BIN" init "$DB"
"$BIN" doctor "$DB"
```

`init` creates a private database and refuses to overwrite an existing file. `doctor` should report `"schema":2`, `"sqlite":"ok"`, `"fts":"ok"` and zero records.

## Connect your client

Your MCP client starts Brain as a local process. Give it the executable and arguments below. If you already have a `brain` registration, update its command and arguments in place.

| Setting | Read-only | Read and write |
| --- | --- | --- |
| Name | `brain` | `brain` |
| Transport | `stdio` | `stdio` |
| Command | Absolute path to `brain` | Same executable |
| Arguments, in order | Absolute path to `notes.db` | `--write`, then the database path |
| Available tools | 5 | 7 |

The examples enable writes so you can save your first note. Omit `--write` for a read-only client. Choose the instructions for your client:

<details>
<summary><strong>Any client using an <code>mcpServers</code> JSON configuration</strong></summary>

Print a configuration with both absolute paths filled in:

```sh
"$BIN" config "$DB" "$BIN" --write
```

Merge the `brain` entry into your existing configuration. It will look like this:

```json
{
  "mcpServers": {
    "brain": {
      "command": "/absolute/path/to/brain",
      "args": ["--write", "/absolute/path/to/notes.db"]
    }
  }
}
```

</details>

<details>
<summary><strong>OpenCode</strong> · global</summary>

```sh
opencode mcp add brain --global -- "$BIN" --write "$DB"
```

Open `/mcps` in OpenCode and check that `brain` is connected. On a cold start, `opencode mcp list` can return before discovery finishes.

</details>

<details>
<summary><strong>Codex CLI</strong> · user configuration</summary>

```sh
codex mcp add brain -- "$BIN" --write "$DB"
codex mcp get brain
```

</details>

<details>
<summary><strong>Claude Code</strong> · user configuration</summary>

```sh
claude mcp add --scope user brain -- "$BIN" --write "$DB"
claude mcp get brain
```

</details>

Check your client's MCP tool list for `brain_context`. If you run the server directly and see a blank terminal, it's waiting for protocol messages on stdin.

> [!IMPORTANT]
> Brain stores notes locally. Your client may send retrieved text to its model provider. Only connect trusted clients, keep secrets out of notes and use separate databases for separate trust boundaries. Project filters help retrieval; they do not restrict access.

## Try it

In a writable client, ask your agent:

> Use Brain to save this decision for project `atlas`: Linux CI runs on a case-sensitive filesystem. Import `UserCard.tsx` with the exact filename casing. Verify the fix with a clean Linux build.

Open a new session, or switch to another connected client:

> Use Brain to find out why Atlas imports work locally but fail on Linux CI. Give me the fix, the verification step and the source note ID.

The second agent should be able to answer from the saved note. Brain remembers what agents explicitly save. It does not record conversations automatically.

### Suggested agent instructions

Add this to your client's standing instructions if you want agents to use Brain routinely:

```text
For prior decisions, recurring errors and procedures, start with brain_context
using the project slug and distinctive terms. For procedures, request
detail:"facts" and k:2. Check freshness and cite the note ID.
If details are missing, use brain_get with around or section. On a miss,
try brain_search with different terms and compact:true.

Save verified fixes and agreed decisions. Check for an existing note first.
Update it with expectedRevision, or save a short summary and ordered facts.
Use a unique operationId per change and reuse it only for an identical retry.
Keep credentials, personal data and speculation out of Brain.
```

## MCP tools

| Tool | Use it to… |
| --- | --- |
| `brain_context` | Find current guidance for a task within a response budget. Start here. |
| `brain_search` | Search by keyword, tag, project, site or type. Use `compact: true` for a shortlist. |
| `brain_get` | Read a summary, facts, a focused excerpt, linked IDs or an earlier revision. |
| `brain_recent` | See what changed recently in a project. |
| `brain_overview` | Inspect the collection and identify notes due for review. |
| `brain_save` | **Write** a finding, check for duplicates or supersede old guidance. |
| `brain_update` | **Write** a new revision, verify a fix, archive a note or restore a revision. |

For example, the second prompt above could start with this tool call:

```json
{
  "name": "brain_context",
  "arguments": {
    "project": "atlas",
    "task": "Linux CI import casing",
    "detail": "facts",
    "k": 2,
    "budgetTokens": 2048
  }
}
```

`budgetTokens` is a conservative ceiling. Brain counts each UTF-8 byte of the result JSON as one token. See [task context](docs/brain.md#task-context) for ranking, freshness and selective reads.

## Backups and migration

Use a **new destination path** for each backup, restore or migration. Brain refuses to overwrite existing databases. Backups include note IDs, history and write receipts.

**Create a backup** from a working database:

```sh
"$BIN" backup "$DB" "$DB.backup"
```

**Restore on a new machine:** build the server, skip database creation and transfer the backup privately. Set `BACKUP` to the transferred file and `DB` to the unused destination.

```sh
BACKUP="$HOME/Downloads/notes.db.backup"
mkdir -p -m 700 "$(dirname "$DB")"
"$BIN" restore "$BACKUP" "$DB"
"$BIN" doctor "$DB"
```

Then [connect your client](#connect-your-client) to the restored database.

### Coming from v3

Pause v3 writers and back up the original first. Set `V3` to your actual schema 1 database and `DB` to a **different, unused** path. Migrate from the original database or a complete SQLite snapshot. Copying just `notes.db` from a database in WAL mode can lose recent changes or leave the copy unreadable.

```sh
V3="$HOME/.local/share/brain/notes.db"
DB="$HOME/.local/share/brain/notes-v4.db"
mkdir -p -m 700 "$(dirname "$DB")"
"$BIN" migrate "$V3" "$DB"
"$BIN" doctor "$DB"
```

Plain migration preserves IDs and original evidence. For authored summaries, facts and replacements, use [reviewed migration](docs/brain.md#reviewed-migration). The stores do not sync. Switch all clients together and keep the original for rollback. Transfers use SQLite snapshots; legacy Markdown import and export are retired.

---

**For contributors:** [Architecture and verification](docs/brain.md) · [Retrieval evaluation](docs/brain.md#retrieval-evaluation) · [Cutover and rollback](docs/brain.md#cutover-and-rollback)
