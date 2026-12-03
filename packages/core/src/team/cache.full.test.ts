import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChangeSet, ChangeSetSchema } from "@codeplumb/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodePlumbPaths } from "../paths/index.js";
import { openTeamCache, readChangeSetsFull, type TeamCache } from "./cache.js";
import { changeSet, REPO } from "./cacheTestkit.js";
import { seedTeamCache } from "./testing.js";

let dir: string;
let cache: TeamCache | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-full-"));
});
afterEach(() => {
  cache?.close();
  cache = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const open = (sets: unknown[]): TeamCache | undefined => {
  const file = join(dir, "sets.json");
  writeFileSync(file, JSON.stringify(sets));
  seedTeamCache(join(dir, "data", "team-cache.db"), file);
  cache = openTeamCache({ dataDir: join(dir, "data") } as CodePlumbPaths, { readonly: true });
  return cache;
};

describe("readChangeSetsFull", () => {
  it("returns every change set schema-valid, sorted by id, with nodes and radius sorted", () => {
    const entry = (name: string, hop: number) => ({
      id: `sym:${REPO}:src/${name}.ts#${name}`,
      hop,
      tier: hop === 1 ? "direct" : "potential",
      via_hub: false,
    });
    const two = changeSet(2, {
      nodes: [`sym:${REPO}:src/z.ts#z`, `file:${REPO}:src/z.ts`, `sym:${REPO}:src/a.ts#a`],
      radius: [entry("b", 2), entry("a", 2), entry("c", 1)] as never,
    });
    const one = changeSet(1);
    const full = readChangeSetsFull(open([two, one]));
    expect(full.map((c) => c.id)).toEqual([one.id, two.id]);
    for (const cs of full) expect(ChangeSetSchema.safeParse(cs).success).toBe(true);
    expect(full[1]?.nodes).toEqual([
      `file:${REPO}:src/z.ts`,
      `sym:${REPO}:src/a.ts#a`,
      `sym:${REPO}:src/z.ts#z`,
    ]);
    expect(full[1]?.radius.map((r) => [r.hop, r.id.split("#")[1]])).toEqual([
      [1, "c"],
      [2, "a"],
      [2, "b"],
    ]);
    expect(full[1]).toMatchObject({ repo: REPO, owner: "octo-dev", pr: 2, head_ref: "feat/change-2" });
  });

  it("round-trips a change set with no radius and no title", () => {
    const { title: _title, ...bare } = changeSet(3, { radius: [] });
    expect(readChangeSetsFull(open([bare]))).toEqual([{ ...bare, radius: [] }]);
  });

  it("round-trips a session change set, which passes the schema like any other", () => {
    const { pr: _pr, title: _title, ...base } = changeSet(4);
    const session: ChangeSet = {
      ...base,
      id: `cs:session:${REPO}:3fa91c20b7de`,
      source: "session",
      state: "in_progress",
      ref: "3fa91c20b7de",
      head_ref: "",
    };
    const full = readChangeSetsFull(open([changeSet(1), session]));
    expect(full.map((c) => c.id)).toEqual([changeSet(1).id, session.id]);
    expect(full[1]).toEqual(session);
  });

  it("leaves out a row that does not pass the schema", () => {
    const good = changeSet(1);
    const bad = changeSet(2, { state: "bogus" as never });
    expect(readChangeSetsFull(open([good, bad])).map((c) => c.id)).toEqual([good.id]);
  });

  it("is empty when there is no cache", () => {
    expect(readChangeSetsFull(undefined)).toEqual([]);
  });
});
