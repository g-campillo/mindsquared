import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { mkdirSync } from "node:fs";
import type { Note } from "./types.ts";

export const SCHEMA_VERSION = 1;

/** Where the corpus lives. $BRAIN_DB wins, then $XDG_DATA_HOME, then the default. */
export function dbPath(): string {
  if (process.env.BRAIN_DB) return process.env.BRAIN_DB;
  const base = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(base, "brain", "notes.db");
}

const SCHEMA_V1 = `
CREATE TABLE note (
  id            INTEGER PRIMARY KEY,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  type          TEXT NOT NULL DEFAULT 'session-summary',
  status        TEXT NOT NULL DEFAULT 'active',
  project       TEXT,
  site          TEXT,
  jira          TEXT,
  source        TEXT,
  tags          TEXT NOT NULL DEFAULT '',
  superseded_by INTEGER REFERENCES note(id) DEFERRABLE INITIALLY DEFERRED,
  -- strftime, not datetime(): datetime() yields "2026-07-31 22:35:43" while
  -- every app write uses toISOString() ("2026-07-31T22:35:43.260Z"). Space
  -- sorts before "T", so a DEFAULT-written row would sort as permanently
  -- oldest in every ORDER BY updated_at. One format everywhere.
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX note_project_idx ON note(project);
CREATE INDEX note_type_idx    ON note(type);
CREATE INDEX note_updated_idx ON note(updated_at DESC);

CREATE VIRTUAL TABLE note_fts USING fts5(
  title, tags, body,
  content='note',
  content_rowid='id',
  tokenize='porter unicode61 remove_diacritics 2'
);

CREATE TRIGGER note_ai AFTER INSERT ON note BEGIN
  INSERT INTO note_fts(rowid, title, tags, body)
    VALUES (new.id, new.title, new.tags, new.body);
END;

CREATE TRIGGER note_ad AFTER DELETE ON note BEGIN
  INSERT INTO note_fts(note_fts, rowid, title, tags, body)
    VALUES ('delete', old.id, old.title, old.tags, old.body);
END;

CREATE TRIGGER note_au AFTER UPDATE ON note BEGIN
  INSERT INTO note_fts(note_fts, rowid, title, tags, body)
    VALUES ('delete', old.id, old.title, old.tags, old.body);
  INSERT INTO note_fts(rowid, title, tags, body)
    VALUES (new.id, new.title, new.tags, new.body);
END;
`;

/** Applies any missing schema steps. Safe to call on an already-current db. */
export function migrate(db: Database): void {
  const { user_version: v } = db.query("PRAGMA user_version").get() as { user_version: number };
  if (v > SCHEMA_VERSION) {
    throw new Error(
      `database schema v${v} is newer than this brain (v${SCHEMA_VERSION}) — upgrade the binary`,
    );
  }
  if (v < 1) {
    db.transaction(() => {
      db.exec(SCHEMA_V1);
      db.exec(`PRAGMA user_version = 1`);
    })();
  }
}

export function openDb(path = dbPath()): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  // journal_mode cannot be set inside a transaction, so it goes first.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db);
  return db;
}

/** A raw row as SQLite returns it, mapped to the app-level Note shape. */
export function rowToNote(row: any): Note {
  return {
    id: Number(row.id),
    title: row.title,
    body: row.body,
    type: row.type,
    status: row.status,
    project: row.project ?? null,
    site: row.site ?? null,
    jira: row.jira ?? null,
    source: row.source ?? null,
    tags: String(row.tags ?? "").split(" ").filter(Boolean),
    superseded_by: row.superseded_by == null ? null : Number(row.superseded_by),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
