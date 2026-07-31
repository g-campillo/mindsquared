import { test, expect } from "bun:test";
import { openDb } from "../src/db.ts";
import { saveNote, refIds, dupScore, nearDuplicate, relatedNotes, getNote } from "../src/notes.ts";

const fresh = () => openDb(":memory:");

test("refIds reads the bracket form", () => {
  expect(refIds("as covered in [id 41] and [id 58]")).toEqual([41, 58]);
});

test("refIds reads the prose form", () => {
  expect(refIds("see note 48 for detail")).toEqual([48]);
});

test("refIds reads a list", () => {
  expect(refIds("notes 15 and 61 both cover this")).toEqual([15, 61]);
});

test("refIds finds nothing in text with no references", () => {
  expect(refIds("there are 3 flags and 2 sites")).toEqual([]);
});

test("dupScore is 1 for identical content", () => {
  expect(dupScore("Same title", "same body", "Same title", "same body")).toBeCloseTo(1, 5);
});

test("dupScore is 0 for unrelated content", () => {
  expect(dupScore("Okta vpn autofill", "resolver corp", "Maven bootstrap hangs", "gradle cache"))
    .toBeCloseTo(0, 5);
});

test("dupScore stays high when the new note is the old one plus detail", () => {
  // Containment, not Jaccard: the superset case is exactly when 'append instead?'
  // is the right prompt, and Jaccard would score it low.
  const score = dupScore(
    "Okta autofill breaks on the pi vpn",
    "autofill fails because the resolver returns the corp address and the tunnel is down",
    "Okta autofill breaks on the pi vpn",
    "autofill fails because the resolver returns the corp address",
  );
  expect(score).toBeGreaterThan(0.8);
});

test("nearDuplicate flags a reworded near-copy", () => {
  const db = fresh();
  saveNote(db, {
    title: "Okta login autofill breaking on the pi vpn",
    body: "Autofill fails because the resolver returns the corp address while the tunnel is down.",
  });
  // Deliberately not identical: the title is reworded and the body gains a
  // sentence. Title Jaccard ~0.71, body containment 1.0 -> ~0.83.
  const dup = nearDuplicate(
    db,
    "Okta login autofill breaks on the pi vpn",
    "Autofill fails because the resolver returns the corp address while the tunnel is down. Confirmed again today.",
  );
  expect(dup).not.toBeNull();
  expect(dup!.note.id).toBe(1);
  expect(dup!.score).toBeGreaterThan(0.7);
});

test("nearDuplicate returns null for a genuinely new note", () => {
  const db = fresh();
  saveNote(db, { title: "Okta autofill on the pi vpn", body: "resolver returns corp address" });
  expect(nearDuplicate(db, "Maven bootstrap hangs on dependency resolution", "gradle cache is cold"))
    .toBeNull();
});

test("nearDuplicate returns null on an empty corpus", () => {
  expect(nearDuplicate(fresh(), "Anything", "at all")).toBeNull();
});

test("relatedNotes reports outbound references", () => {
  const db = fresh();
  saveNote(db, { title: "Target", body: "the target note" });
  const b = saveNote(db, { title: "Source", body: "builds on [id 1] directly" });
  expect(relatedNotes(db, getNote(db, b.id)!).outbound.map((n) => n.id)).toEqual([1]);
});

test("relatedNotes reports inbound references", () => {
  const db = fresh();
  const a = saveNote(db, { title: "Target", body: "the target note" });
  saveNote(db, { title: "Source", body: "builds on [id 1] directly" });
  expect(relatedNotes(db, getNote(db, a.id)!).inbound.map((n) => n.id)).toEqual([2]);
});

test("relatedNotes sees a note referenced inside a list", () => {
  const db = fresh();
  const a = saveNote(db, { title: "Target", body: "x" });
  saveNote(db, { title: "Source", body: "notes 1 and 9 both cover this" });
  expect(relatedNotes(db, getNote(db, a.id)!).inbound.map((n) => n.id)).toEqual([2]);
});

test("relatedNotes never reports a note as related to itself", () => {
  const db = fresh();
  const a = saveNote(db, { title: "Self", body: "see [id 1] which is me" });
  const r = relatedNotes(db, getNote(db, a.id)!);
  expect(r.outbound).toHaveLength(0);
  expect(r.inbound).toHaveLength(0);
});
