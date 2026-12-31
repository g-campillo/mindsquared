# brain

Persistent knowledge base for Claude Code. One binary, one SQLite file, no
services and no local models.

The [Blood v4 preview](docs/brain-v4.md) runs alongside this version. It
supports all six MCP tool names plus `brain_context` on a separate migrated
database. It uses revision-checked writes, structured facts and bounded
excerpts. See [agent setup and evaluation](docs/brain-v4.md#agent-workflow)
for Claude Code and OpenCode, reviewed migration and cutover checks.
The commands below still use v3.

## Install

    bun run build
    cp brain ~/.local/bin/brain
    brain install

## Use

    brain search -q "eab import"       query from the shell
    brain get 133                      print a note
    brain edit 133                     edit in $EDITOR
    brain export                       bundle -> ~/Downloads
    brain export --markdown            loose .md -> ~/Downloads
    brain import <bundle.tar.gz>       restore on a new machine
    brain doctor                       health check

Everything else happens through the MCP tools in a Claude Code session:
`brain_search`, `brain_get`, `brain_save`, `brain_update`, `brain_recent`,
`brain_overview`.

## Moving to a new machine

    # old machine
    brain export

    # new machine, after installing the binary
    brain import ~/Downloads/brain-YYYY-MM-DD.tar.gz

Note ids are preserved, because the corpus cross-references itself as `[id 41]`.

## Design

See `docs/superpowers/specs/2026-07-31-second-brain-lite-design.md` in the
mindsquared repo. The retrieval decision is measured, not assumed — run
`bun run eval` to re-check BM25 against the recorded pgvector baseline.
