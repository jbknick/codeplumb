import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Store } from "@codeplumb/core";
import {
  type CodePlumbConfig,
  type CodePlumbPaths,
  openTeamCache,
  seedTeamCache,
  teamCachePath,
} from "@codeplumb/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { teamLayer } from "./team.js";
import { fixtureStore } from "./testkit.js";
import type { ApiContext } from "./types.js";

const REPO = "fixture/pnpm-turbo";
const SET_FILE = join(import.meta.dirname, "../../../fixtures/team-changesets/change-sets.json");
const PULLED_AT = "2026-11-25T14:00:00Z";

let dir: string;
let fixtureDir: string;
let store: Store;
let paths: CodePlumbPaths;
const ctx = (): ApiContext => ({ store, paths, config: {} as CodePlumbConfig });

beforeAll(() => {
  const f = fixtureStore("pnpm-turbo", REPO);
  store = f.store;
  fixtureDir = f.dir;
  dir = mkdtempSync(join(tmpdir(), "codeplumb-team-sessions-"));
  paths = {
    root: dir,
    dataDir: join(dir, "data"),
    dbPath: join(fixtureDir, "codeplumb.db"),
    repo: REPO,
  } as CodePlumbPaths;
  seedTeamCache(teamCachePath(paths), SET_FILE);
});
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(fixtureDir, { recursive: true, force: true });
});

describe("GET /api/team/layer: kind, updated_at and generated_at", () => {
  it("gives every change set its kind and the time it was last updated, and the answer the pull time", () => {
    const r = teamLayer(ctx());
    expect(r.available).toBe(true);
    expect(r.generated_at).toBe(PULLED_AT);
    expect(r.change_sets).toHaveLength(8);
    for (const c of r.change_sets) {
      expect(c.kind).toBe(c.source);
      expect(Number.isNaN(Date.parse(c.updated_at))).toBe(false);
    }
    expect(r.change_sets.map((c) => c.kind)).toEqual([
      "branch",
      "branch",
      "pr",
      "pr",
      "pr",
      "pr",
      "session",
      "session",
    ]);
  });

  it("reads updated_at from the cache row: the two sessions are 5 and 45 minutes older than the pull", () => {
    const sessions = teamLayer(ctx()).change_sets.filter((c) => c.kind === "session");
    expect(sessions.map((c) => [c.id, c.owner, c.head_ref, c.nodes_total, c.updated_at])).toEqual([
      [`cs:session:${REPO}:0123456789ab`, "ana", "feat/slug-cache", 3, "2026-11-25T13:55:00.000Z"],
      [`cs:session:${REPO}:ba9876543210`, "ana", "feat/slug-cache", 2, "2026-11-25T13:15:00.000Z"],
    ]);
    const pulled = Date.parse(PULLED_AT);
    expect(sessions.map((c) => (pulled - Date.parse(c.updated_at)) / 60_000)).toEqual([5, 45]);
  });

  it("answers the same generated_at and updated_at every time, whatever the clock", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-25T14:00:00Z"));
      const first = teamLayer(ctx());
      vi.setSystemTime(new Date("2031-06-01T00:00:00Z"));
      const later = teamLayer(ctx());
      expect(later.generated_at).toBe(PULLED_AT);
      expect(later.generated_at).toBe(first.generated_at);
      expect(later.change_sets.map((c) => c.updated_at)).toEqual(first.change_sets.map((c) => c.updated_at));
      // The freshness age moves with the clock; the pull time and the ages worked out from it do not.
      expect(later.age_s).not.toBe(first.age_s);
    } finally {
      vi.useRealTimers();
    }
  });

  it("has no generated_at before the first pull", () => {
    const cache = openTeamCache(paths);
    cache.db.prepare("DELETE FROM meta WHERE key = 'pulled_at'").run();
    cache.close();
    const r = teamLayer(ctx());
    expect(r.generated_at).toBeNull();
    expect(r.age_s).toBeNull();
    seedTeamCache(teamCachePath(paths), SET_FILE);
  });
});
