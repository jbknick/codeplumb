import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangeSet } from "@codeplumb/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CodePlumbPaths } from "../paths/index.js";
import { openTeamCache, readChangeSetsFull } from "./cache.js";
import { collisions } from "./collisions.js";
import { seedTeamCache } from "./testing.js";

const DIR = join(import.meta.dirname, "../../../../fixtures/team-changesets");
const CHANGE_SETS = join(DIR, "change-sets.json");
const EXPECTED = join(DIR, "expected-collisions.json");

let tmp: string;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "codeplumb-collisions-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("collisions over the Team layer fixture", () => {
  it("equals the committed expected-collisions.json, byte for byte", () => {
    seedTeamCache(join(tmp, "data", "team-cache.db"), CHANGE_SETS);
    const cache = openTeamCache({ dataDir: join(tmp, "data") } as CodePlumbPaths, { readonly: true });
    expect(cache).toBeDefined();
    try {
      const found = collisions(readChangeSetsFull(cache));
      const got = `${JSON.stringify(found, null, 2)}\n`;
      // `UPDATE_EXPECTED=1 pnpm vitest run packages/core/src/team/collisions.fixture.test.ts` rewrites the file.
      if (process.env.UPDATE_EXPECTED === "1") writeFileSync(EXPECTED, got);
      expect(got).toBe(readFileSync(EXPECTED, "utf8"));
    } finally {
      cache?.close();
    }
  });

  it("is three direct pairs, one potential pair and one reachable pair, and the date change collides with nothing", () => {
    const expected = JSON.parse(readFileSync(EXPECTED, "utf8")) as { tier: string; a: string; b: string }[];
    expect(expected.map((c) => c.tier)).toEqual(["direct", "direct", "direct", "potential", "reachable"]);
    expect(expected.some((c) => c.a.endsWith("#150") || c.b.endsWith("#150"))).toBe(false);
  });

  it("marks exactly the two pairs of one owner own, and leaves the key out of the others", () => {
    const expected = JSON.parse(readFileSync(EXPECTED, "utf8")) as { own?: boolean; a: string; b: string }[];
    const pair = (c: { a: string; b: string }) => `${c.a.split(/[:#]/).pop()} + ${c.b.split(/[:#]/).pop()}`;
    expect(expected.filter((c) => c.own === true).map(pair)).toEqual(["feat/slug-docs + 138", "138 + 145"]);
    expect(expected.filter((c) => "own" in c && c.own !== true)).toEqual([]);
    expect(expected.filter((c) => !("own" in c)).map(pair)).toEqual([
      "feat/slug-docs + 142",
      "138 + 142",
      "feat/debounce-delay + 145",
    ]);
  });
});

describe("land first over the Team layer fixture", () => {
  type Row = { a: string; b: string; tier: string; land_first?: string; land_first_reason?: string };
  const expected = (): Row[] => JSON.parse(readFileSync(EXPECTED, "utf8")) as Row[];
  const pair = (c: Row) => `${c.a.split(/[:#]/).pop()} + ${c.b.split(/[:#]/).pop()}`;

  it("names the change that lands first in each pair, by the rule that fires", () => {
    expect(expected().map((c) => [pair(c), c.land_first?.split(/[:#]/).pop(), c.land_first_reason])).toEqual([
      // Same node `slugify`, so neither is upstream: fewer radius entries (1 against 2) lands first.
      ["feat/slug-docs + 138", "feat/slug-docs", "smaller_radius"],
      // One entry each, so the earlier created_at lands first (142, 22 Nov, against 26 Nov).
      ["feat/slug-docs + 142", "142", "older"],
      ["138 + 142", "142", "smaller_radius"],
      // 145 changes listPosts, which 138's radius holds: 145 uses 138's code, so 138 is upstream.
      ["138 + 145", "138", "upstream"],
      // A reachable link is too weak to advise on.
      ["feat/debounce-delay + 145", undefined, undefined],
    ]);
  });

  it("has neither field on a reachable collision", () => {
    for (const c of expected().filter((x) => x.tier === "reachable")) {
      expect(c).not.toHaveProperty("land_first");
      expect(c).not.toHaveProperty("land_first_reason");
    }
  });

  it("gives collisions([a, b]) equal to collisions([b, a]) for every pair of fixture change sets", () => {
    const sets = JSON.parse(readFileSync(CHANGE_SETS, "utf8")) as ChangeSet[];
    let pairs = 0;
    for (const [i, a] of sets.entries())
      for (const b of sets.slice(i + 1)) {
        expect(collisions([a, b])).toEqual(collisions([b, a]));
        pairs++;
      }
    expect(pairs).toBe((sets.length * (sets.length - 1)) / 2);
  });
});
