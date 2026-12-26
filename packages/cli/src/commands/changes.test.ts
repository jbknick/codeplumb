import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths, seedTeamCache } from "@codeplumb/core";
import type { ChangeSet } from "@codeplumb/protocol";
import { Command } from "commander";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type ChangesContext, NO_TEAM_CACHE, registerChanges, runChanges } from "./changes.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const R = "fixture/pnpm-turbo";
const SLUG = "packages/utils/src/slug.ts";
const FIXTURE = join(import.meta.dirname, "../../../../fixtures/team-changesets/change-sets.json");

let fx: MaterializedFixture;
let data: string;
let cacheFile: string;
const tmp: string[] = [];

beforeAll(async () => {
  fx = await materializeFixture("pnpm-turbo");
  fx.git(["remote", "add", "origin", `https://github.com/${R}.git`]);
  data = mkdtempSync(join(tmpdir(), "codeplumb-changes-data-"));
  vi.stubEnv("CLAUDE_PLUGIN_DATA", data);
  vi.stubEnv("HOME", join(data, "home"));
  cacheFile = join(resolvePaths(fx.dir).dataDir, "team-cache.db");
}, 60_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await fx.cleanup();
  rmSync(data, { recursive: true, force: true });
});
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
  rmSync(cacheFile, { force: true });
  for (const s of ["-wal", "-shm"]) rmSync(`${cacheFile}${s}`, { force: true });
});
beforeEach(() => {
  rmSync(cacheFile, { force: true });
});

function seed(file = FIXTURE): void {
  seedTeamCache(cacheFile, file);
}

interface Ran {
  code: number;
  out: string;
  err: string;
}
async function run(target: string | undefined, opts: { json?: boolean } = {}): Promise<Ran> {
  let out = "";
  let err = "";
  const ctx: ChangesContext = {
    cwd: fx.dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    now: Date.parse("2026-11-25T14:00:30Z"),
  };
  return { code: await runChanges(ctx, target, opts), out, err };
}

describe("codeplumb changes --json", () => {
  it("prints the tool's object for a file, with the three slug changes by node and their three direct collisions", async () => {
    seed();
    const r = await run(SLUG, { json: true });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    const answer = JSON.parse(r.out);
    expect(Object.keys(answer)).toEqual([
      "target",
      "changes",
      "collisions",
      "changes_total",
      "collisions_total",
      "cross_repo",
      "cache_age_s",
    ]);
    expect(answer.target).toBe(SLUG);
    expect(answer.cache_age_s).toBe(30);
    expect(answer.changes.map((c: { ref: string; touches: string }) => [c.ref, c.touches])).toEqual([
      ["feat/slug-docs", "node"],
      ["feat/slug-cache", "node"],
      ["feat/slug-rename", "node"],
    ]);
    expect(answer.collisions.map((c: { tier: string }) => c.tier)).toEqual(["direct", "direct", "direct"]);
    // `own` is printed as it is: true for ana's two changes, no key for the pairs with sam's.
    expect(answer.collisions.map((c: { own?: boolean }) => c.own)).toEqual([true, undefined, undefined]);
  });

  it("with deep collisions off prints only direct collisions and no radius entry; absent is unchanged", async () => {
    const at = async (target: string, settings?: Record<string, string>) => {
      seedTeamCache(cacheFile, FIXTURE, settings);
      return (await run(target, { json: true })).out;
    };
    const absent = await at("pr:138");
    expect(await at("pr:138", { features: '["deep_collisions"]' })).toBe(absent);
    expect(JSON.parse(absent).collisions.some((c: object) => "land_first" in c)).toBe(true);
    const off = JSON.parse(await at("pr:138", { features: "[]" }));
    expect(off.collisions.length).toBeGreaterThan(0);
    for (const c of off.collisions) {
      expect(c.tier).toBe("direct");
      expect(c).not.toHaveProperty("land_first");
      expect(c).not.toHaveProperty("land_first_reason");
    }
    expect(off.changes.every((c: { touches: string }) => c.touches === "node")).toBe(true);
    expect(off.changes_total).toBe(off.changes.length);
    expect(off.collisions_total).toBe(off.collisions.length);
    expect(off.changes_total).toBeLessThan(JSON.parse(absent).changes_total);
  });

  it("is not cut at 4,000 characters", async () => {
    const sets: ChangeSet[] = Array.from({ length: 200 }, (_, i) => ({
      id: `cs:pr:${R}#${i + 1}`,
      repo: R,
      source: "pr",
      state: "in_review",
      ref: `#${i + 1}`,
      head_ref: `feat/change-${i + 1}`,
      base_branch: "main",
      nodes: [`file:${R}:${SLUG}`],
      radius: [],
      estimated: false,
      owner: `owner-${i + 1}`,
      pr: i + 1,
      head_sha: "7e3d9a1c5b8f20466d1ae9c3b7f45082d6c1e9ab",
      created_at: "2026-11-20T09:15:00.000Z",
      updated_at: "2026-11-20T09:15:00.000Z",
      links: [],
    }));
    const dir = mkdtempSync(join(tmpdir(), "codeplumb-changes-many-"));
    tmp.push(dir);
    writeFileSync(join(dir, "sets.json"), JSON.stringify(sets));
    seed(join(dir, "sets.json"));
    const r = await run(SLUG, { json: true });
    const answer = JSON.parse(r.out);
    expect(r.out.length).toBeGreaterThan(4000);
    expect(answer.changes).toHaveLength(200);
    expect(answer.collisions).toHaveLength(19_900);
    expect(answer.changes_total).toBe(200);
    expect(answer.collisions_total).toBe(19_900);
  });

  it("answers for a pull request from any checkout", async () => {
    seed();
    const r = await run("pr:138", { json: true });
    expect(r.code).toBe(0);
    const answer = JSON.parse(r.out);
    expect(answer.target).toBe("pr:138");
    expect(
      answer.changes.map((c: { ref: string; touches: string; tier: string }) => [c.ref, c.touches, c.tier]),
    ).toEqual([
      ["feat/slug-docs", "node", "direct"],
      ["feat/slug-rename", "node", "direct"],
      ["feat/queries", "radius", "potential"],
    ]);
    // The `touches: "node"` entries are the other open changes that overlap pull request 138 directly.
    expect(answer.changes.filter((c: { touches: string }) => c.touches === "node")).toHaveLength(2);
  });
});

describe("codeplumb changes without a cache or with an unknown target", () => {
  it("exits 1 with the no-cache line, whatever the target", async () => {
    for (const target of [undefined, SLUG, "pr:138"]) {
      const r = await run(target);
      expect(r.code).toBe(1);
      expect(r.err).toBe(`${NO_TEAM_CACHE}\n`);
      expect(r.err).toBe("No team cache. Run codeplumb team status --pull.\n");
      expect(r.out).toBe("");
    }
    const json = await run(SLUG, { json: true });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toEqual({ error: "no_team" });
  });

  it("exits 1 with `no open change for pr:999`", async () => {
    seed();
    const r = await run("pr:999");
    expect(r.code).toBe(1);
    expect(r.err).toBe("no open change for pr:999\n");
    expect(r.out).toBe("");
    const json = await run("pr:999", { json: true });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toEqual({ error: "no_open_change", target: "pr:999" });
  });

  it("exits 1 for a function the index does not hold", async () => {
    seed();
    const r = await run(`${SLUG}:900`);
    expect(r.code).toBe(1);
    expect(r.err).toBe(`No node found for '${SLUG}:900'\n`);
  });
});

describe("codeplumb changes, printed", () => {
  it("prints a table and a line per collision for a file, with no mark for an own pair", async () => {
    seed();
    const r = await run(SLUG);
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      [
        "TOUCHES  HEAD_REF          OWNER  STATE",
        "node     feat/slug-docs    ana    in_progress",
        "node     feat/slug-cache   ana    in_review",
        "node     feat/slug-rename  sam    in_review",
        "",
        `direct cs:branch:${R}:feat/slug-docs cs:pr:${R}#138: file:${R}:${SLUG}, sym:${R}:${SLUG}#slugify`,
        `direct cs:branch:${R}:feat/slug-docs cs:pr:${R}#142: file:${R}:${SLUG}, sym:${R}:${SLUG}#slugify`,
        `direct cs:pr:${R}#138 cs:pr:${R}#142: file:${R}:${SLUG}, sym:${R}:${SLUG}#slugify`,
        "",
        "Team data pulled 30 s ago.",
        "",
      ].join("\n"),
    );
  });

  it("prints the tier of a pull request's radius entries only through the collision lines", async () => {
    seed();
    const r = await run("pr:138");
    expect(r.out).toContain("node     feat/slug-rename");
    expect(r.out).toContain("radius   feat/queries");
    expect(r.out).toContain(`potential cs:pr:${R}#138 cs:pr:${R}#145`);
  });

  it("lists the fixture's two sessions for the file they change", async () => {
    seed();
    const r = await run("packages/utils/src/time.ts");
    expect(r.code).toBe(0);
    expect(
      r.out.split("\n").filter((l) => l.includes("feat/slug-cache") && l.includes("in_progress")),
    ).toHaveLength(2);
    expect(r.out).not.toContain("No open change touches");
  });

  it("says so when nothing touches the file", async () => {
    seed();
    const r = await run("packages/ui/src/card.tsx");
    expect(r.code).toBe(0);
    expect(r.out).toContain("No open change touches packages/ui/src/card.tsx.");
  });

  it("says there is no open change for a branch with none, and exits 0", async () => {
    seed();
    const r = await run(undefined);
    expect(r.code).toBe(0);
    expect(r.out).toBe("No open change for this branch. Run codeplumb changes <path> to ask about a file.\n");
    const json = await run(undefined, { json: true });
    expect(JSON.parse(json.out)).toMatchObject({
      target: null,
      changes: [],
      collisions: [],
      changes_total: 0,
    });
  });

  it("answers for the current branch's own change set as pr:<n> does", async () => {
    seed();
    fx.git(["checkout", "-q", "-b", "feat/slug-cache"]);
    try {
      const own = JSON.parse((await run(undefined, { json: true })).out);
      const byPr = JSON.parse((await run("pr:138", { json: true })).out);
      expect(own.target).toBeNull();
      expect({ ...own, target: "pr:138" }).toEqual(byPr);
      expect((await run(undefined)).out).toContain("feat/slug-rename");
    } finally {
      fx.git(["checkout", "-q", "main"]);
    }
  });

  it("makes no network call", async () => {
    seed();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in this test"));
    try {
      expect((await run(SLUG)).code).toBe(0);
      expect((await run("pr:138")).code).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("registration", () => {
  it("is a command with an optional target and --json", () => {
    const program = new Command().name("codeplumb");
    registerChanges(program);
    const cmd = program.commands.find((c) => c.name() === "changes");
    expect(cmd?.registeredArguments.map((a) => [a.name(), a.required])).toEqual([["target", false]]);
    expect(cmd?.options.map((o) => o.long)).toEqual(["--json"]);
  });
});
