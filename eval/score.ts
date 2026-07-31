import type { Database } from "bun:sqlite";
import { search } from "../src/search.ts";

export type Metrics = {
  "recall@1": number;
  "recall@3": number;
  "recall@5": number;
  mrr: number;
};

export type Golden = {
  baselineRecordedAt: string;
  engine: string;
  baseline: Metrics;
  gate: { "recall@5": number; "recall@3": number };
  queries: { query: string; expect: number[] }[];
};

export type Probe = { query: string; expect: number[]; top: number[] };

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Run every golden query once and keep just the returned id order. */
export function probe(db: Database, golden: Golden, k = 8): Probe[] {
  return golden.queries.map(({ query, expect }) => ({
    query,
    expect,
    top: search(db, query, k).hits.map((h) => h.note.id),
  }));
}

/**
 * Retrieval metrics only. The gate metrics the Postgres baseline carried
 * (gatePrecision, gateRecall, notePrecision, falseInjections) measured
 * unsolicited injection, which no longer happens.
 */
export function score(probes: Probe[]): Metrics {
  // Guard against a silently truncated golden set: every metric divides by
  // probes.length, so dropping queries rescales rather than fails.
  if (probes.length === 0) throw new Error("score(): no probes — golden set is empty");
  const hitAt = (p: Probe, k: number) =>
    p.top.slice(0, k).some((id) => p.expect.includes(id)) ? 1 : 0;
  const rr = (p: Probe) => {
    const i = p.top.findIndex((id) => p.expect.includes(id));
    return i < 0 ? 0 : 1 / (i + 1);
  };
  return {
    "recall@1": r3(mean(probes.map((p) => hitAt(p, 1)))),
    "recall@3": r3(mean(probes.map((p) => hitAt(p, 3)))),
    "recall@5": r3(mean(probes.map((p) => hitAt(p, 5)))),
    mrr: r3(mean(probes.map(rr))),
  };
}
