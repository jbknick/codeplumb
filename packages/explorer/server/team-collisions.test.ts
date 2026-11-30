import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GantryConfig,
  type GantryPaths,
  openTeamCache,
  type Store,
  seedTeamCache,
  teamCachePath,
} from "@gantry/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { teamLayer } from "./team.js";
import { fixtureStore } from "./testkit.js";
import type { ApiContext } from "./types.js";

const REPO = "fixture/pnpm-turbo";
const FIXTURES = join(import.meta.dirname, "../../../fixtures/team-changesets");

let dir: string;
let fixtureDir: string;
let store: Store;
let paths: GantryPaths;
const ctx = (): ApiContext => ({ store, paths, config: {} as GantryConfig });

beforeAll(() => {
  const f = fixtureStore("pnpm-turbo", REPO);
  store = f.store;
  fixtureDir = f.dir;
  dir = mkdtempSync(join(tmpdir(), "gantry-team-collisions-"));
  paths = {
    root: dir,
    dataDir: join(dir, "data"),
    dbPath: join(fixtureDir, "gantry.db"),
    repo: REPO,
  } as GantryPaths;
});
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(fixtureDir, { recursive: true, force: true });
});

describe("GET /api/team/layer collisions", () => {
  it("answers the fixture's collisions, as expected-collisions.json has them", () => {
    seedTeamCache(teamCachePath(paths), join(FIXTURES, "change-sets.json"));
    const expected = JSON.parse(readFileSync(join(FIXTURES, "expected-collisions.json"), "utf8"));
    const r = teamLayer(ctx());
    expect(r.available).toBe(true);
    // `names` is the answer's own addition: each node's display name, here a file and its symbol.
    expect(r.collisions.map(({ names: _names, ...c }) => c)).toEqual(expected);
    expect(r.collisions.map((c) => c.tier)).toEqual(["direct", "direct", "direct", "potential"]);
    expect(r.collisions.map((c) => c.names)).toEqual([
      ["slug.ts", "slugify"],
      ["slug.ts", "slugify"],
      ["slug.ts", "slugify"],
      ["listPosts"],
    ]);
    // The own mark travels with the collision: the two pairs of one owner carry it, the others have no key.
    expect(r.collisions.map((c) => c.own)).toEqual([true, undefined, undefined, true]);
    expect(r.collisions.map((c) => "own" in c)).toEqual([true, false, false, true]);
  });

  it("gives each change set its head_ref, so the panel can name the other change of a collision", () => {
    const r = teamLayer(ctx());
    expect(r.change_sets.map((c) => c.head_ref)).toEqual([
      "feat/slug-docs",
      "feat/slug-cache",
      "feat/slug-rename",
      "feat/queries",
      "feat/date-utc",
    ]);
    // Every collision names two change sets of the same answer.
    const ids = new Set(r.change_sets.map((c) => c.id));
    for (const c of r.collisions) {
      expect(ids.has(c.a)).toBe(true);
      expect(ids.has(c.b)).toBe(true);
    }
  });

  it("cleans an owner and a node name from the server of zero-width and bidi characters", () => {
    seedTeamCache(teamCachePath(paths), join(FIXTURES, "change-sets.json"));
    const zw = String.fromCharCode(0x200b);
    const rlo = String.fromCharCode(0x202e);
    const odd = `sym:${REPO}:packages/utils/src/ghost.ts#sl${rlo}ugify${zw}`;
    const cache = openTeamCache(paths);
    try {
      cache.db.prepare("UPDATE change_sets SET owner = ? WHERE id LIKE '%#138'").run(`a${zw}na`);
      const add = cache.db.prepare("INSERT INTO change_set_nodes (change_set_id, node_id) VALUES (?, ?)");
      for (const row of cache.db
        .prepare("SELECT id FROM change_sets WHERE id LIKE '%#138' OR id LIKE '%#142'")
        .all() as {
        id: string;
      }[]) {
        add.run(row.id, odd);
      }
    } finally {
      cache.close();
    }
    const r = teamLayer(ctx());
    const text = JSON.stringify({
      owners: r.change_sets.map((c) => c.owner),
      people: r.people,
      names: r.collisions.map((c) => c.names),
    });
    expect(text).not.toContain(zw);
    expect(text).not.toContain(rlo);
    expect(r.people).toContain("ana");
    expect(r.collisions[0]?.names.some((n) => n.includes("slugify"))).toBe(true);
  });

  it("answers no collisions for a change set that is merged, and with no cache at all", () => {
    const cache = openTeamCache(paths);
    try {
      cache.db.prepare("UPDATE change_sets SET state = 'merged' WHERE id LIKE '%#142'").run();
    } finally {
      cache.close();
    }
    const after = teamLayer(ctx()).collisions;
    // Pull request 142 is merged: the pairs with it are gone; the pair of slug-docs and slug-cache and the potential one stay.
    expect(after.map((c) => c.tier)).toEqual(["direct", "potential"]);
    rmSync(teamCachePath(paths));
    expect(teamLayer(ctx())).toEqual({
      available: false,
      age_s: null,
      change_sets: [],
      collisions: [],
      people: [],
    });
  });
});
