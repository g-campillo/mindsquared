/** All twelve valid note types. Only eight appear in the corpus today; the
 *  other four are still valid input and must not be dropped from the enum. */
export const NOTE_TYPES = [
  "troubleshooting",
  "how-it-works",
  "project-context",
  "runbook",
  "environment",
  "decision",
  "glossary",
  "learning",
  "snippet",
  "contact",
  "ticket-outcome",
  "session-summary",
] as const;

export type NoteType = (typeof NOTE_TYPES)[number];

export type Note = {
  id: number;
  title: string;
  body: string;
  type: string;
  status: "active" | "archived";
  project: string | null;
  site: string | null;
  jira: string | null;
  source: string | null;
  /** App-level array. Stored as a space-separated TEXT column. */
  tags: string[];
  superseded_by: number | null;
  created_at: string;
  updated_at: string;
};

export type Filters = {
  type?: string;
  project?: string;
  site?: string;
  tag?: string;
  after?: string;
  before?: string;
};

export type Hit = {
  note: Note;
  /** bm25: negative, and more negative is better. */
  score: number;
  /** 0-based position in the returned list. */
  rank: number;
  snippet: string;
};

/** `matchMode` is a property of the query, not of an individual hit, so it
 *  lives here rather than being copied onto every Hit.
 *  "all" = the AND leg matched. "any" = only the OR fallback matched.
 *  "none" = nothing matched, or the query reduced to zero tokens. */
export type SearchResult = {
  hits: Hit[];
  matchMode: "all" | "any" | "none";
  /** How many of `hits` came from the AND leg, i.e. contained every query term.
   *  The remainder were backfilled from the OR leg and matched only some. */
  fullMatchCount: number;
  message?: string;
};
