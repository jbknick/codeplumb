import { readFileSync } from "node:fs";
import type { Candidate } from "@codeplumb/protocol";
import { describe, expect, it } from "vitest";
import { rankCandidates } from "./rank.js";

/** The signals of each candidate (blame, match, hop, merge time) of 30 real fixes; no titles or code. */
interface FixturePair {
  id: string;
  /** The key of the true cause, or null when it was not among the candidates. */
  cause_key: string | null;
  candidates: Array<Omit<Candidate, "key" | "untrusted_title" | "via"> & { key: string }>;
}

const expectedRanks = new Map(
  (
    JSON.parse(readFileSync(new URL("../../../../evals/origin/pairs.json", import.meta.url), "utf8")) as {
      pairs: Array<{ id: string; expected_rank: number | null }>;
    }
  ).pairs.map((p) => [p.id, p.expected_rank]),
);

const pairs = (
  JSON.parse(readFileSync(new URL("./testdata/signals.json", import.meta.url), "utf8")) as {
    pairs: FixturePair[];
  }
).pairs;

const asCandidates = (p: FixturePair): Candidate[] =>
  p.candidates.map((c) => ({ ...c, untrusted_title: "", via: [] }));

/** 1-based position of the cause in likely then possible, or null. */
function rankOf(p: FixturePair): number | null {
  const r = rankCandidates(asCandidates(p));
  const i = [...r.likely, ...r.possible].findIndex((c) => c.key === p.cause_key);
  return i < 0 ? null : i + 1;
}

const ranks = new Map(pairs.map((p) => [p.id, rankOf(p)]));
const count = (ok: (n: number) => boolean) => [...ranks.values()].filter((n) => n !== null && ok(n)).length;

describe("rankCandidates on the signals of 30 real fixes", () => {
  it("has 30 pairs and one cause that is not a candidate", () => {
    expect(pairs).toHaveLength(30);
    expect(pairs.filter((p) => p.cause_key === null).map((p) => p.id)).toEqual(["gohugoio/hugo#15605"]);
  });

  it("gives each pair the rank recorded as its expected rank in evals/origin/pairs.json", () => {
    expect([...ranks.keys()].sort()).toEqual([...expectedRanks.keys()].sort());
    for (const [id, rank] of ranks) expect({ id, rank }).toEqual({ id, rank: expectedRanks.get(id) });
  });

  it("puts the cause first for 19, in the top 2 for 25, in ranks 1 to 9 for 28 and anywhere for 29", () => {
    expect(count((n) => n === 1)).toBe(19);
    expect(count((n) => n <= 2)).toBe(25);
    expect(count((n) => n <= 9)).toBe(28);
    expect(count(() => true)).toBe(29);
  });

  it("is the same for any order of the input", () => {
    for (const p of pairs) {
      const reversed = rankCandidates(asCandidates(p).reverse());
      const forward = rankCandidates(asCandidates(p));
      expect(reversed).toEqual(forward);
    }
  });
});
