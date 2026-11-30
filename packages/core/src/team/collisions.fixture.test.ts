import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GantryPaths } from "../paths/index.js";
import { openTeamCache, readChangeSetsFull } from "./cache.js";
import { collisions } from "./collisions.js";
import { seedTeamCache } from "./testing.js";

const DIR = join(import.meta.dirname, "../../../../fixtures/team-changesets");
const CHANGE_SETS = join(DIR, "change-sets.json");
const EXPECTED = join(DIR, "expected-collisions.json");

let tmp: string;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "gantry-collisions-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("collisions over the Team layer fixture", () => {
  it("equals the committed expected-collisions.json, byte for byte", () => {
    seedTeamCache(join(tmp, "data", "team-cache.db"), CHANGE_SETS);
    const cache = openTeamCache({ dataDir: join(tmp, "data") } as GantryPaths, { readonly: true });
    expect(cache).toBeDefined();
    try {
      const found = collisions(readChangeSetsFull(cache));
      expect(`${JSON.stringify(found, null, 2)}\n`).toBe(readFileSync(EXPECTED, "utf8"));
    } finally {
      cache?.close();
    }
  });

  it("is three direct pairs and one potential pair, and the date change collides with nothing", () => {
    const expected = JSON.parse(readFileSync(EXPECTED, "utf8")) as { tier: string; a: string; b: string }[];
    expect(expected.map((c) => c.tier)).toEqual(["direct", "direct", "direct", "potential"]);
    expect(expected.some((c) => c.a.endsWith("#150") || c.b.endsWith("#150"))).toBe(false);
  });

  it("marks exactly the two pairs of one owner own, and leaves the key out of the others", () => {
    const expected = JSON.parse(readFileSync(EXPECTED, "utf8")) as { own?: boolean; a: string; b: string }[];
    const pair = (c: { a: string; b: string }) => `${c.a.split(/[:#]/).pop()} + ${c.b.split(/[:#]/).pop()}`;
    expect(expected.filter((c) => c.own === true).map(pair)).toEqual(["feat/slug-docs + 138", "138 + 145"]);
    expect(expected.filter((c) => "own" in c && c.own !== true)).toEqual([]);
    expect(expected.filter((c) => !("own" in c)).map(pair)).toEqual(["feat/slug-docs + 142", "138 + 142"]);
  });
});
