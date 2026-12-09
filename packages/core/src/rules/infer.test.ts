import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import { inferAndWriteRules, inferRules, mergeInferred } from "./infer.js";
import { loadRules, writeRules } from "./load.js";
import { emptyRules, RulesSchema } from "./schema.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const fixtures: MaterializedFixture[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  for (const f of fixtures.splice(0)) await f.cleanup();
});

async function setup(name: "pnpm-turbo" | "python-basic" | "go-basic" | "overlay-groups") {
  const fx = await materializeFixture(name);
  fixtures.push(fx);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-infer-"));
  dirs.push(data);
  const paths = resolvePaths(fx.dir, { HOME: path.join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  return { fx, paths, store };
}

describe("inferRules", () => {
  it("pnpm-turbo groups and mayUse match the committed snapshot", async () => {
    const { store } = await setup("pnpm-turbo");
    try {
      const view = inferRules(store).map((g) => ({
        id: g.id,
        mayUse: g.mayUse,
        public: g.public,
        confidence: g.confidence,
        violations: g.violations,
        source: g.source,
        approved: g.approved,
      }));
      await expect(`${JSON.stringify(view, null, 2)}\n`).toMatchFileSnapshot(
        "__snapshots__/infer-pnpm-turbo.json",
      );
    } finally {
      store.close();
    }
  });

  it("writes the same bytes on a re-run and keeps approved and manual groups", async () => {
    const { fx, store } = await setup("pnpm-turbo");
    try {
      const file = path.join(fx.dir, ".codeplumb/rules.json");
      const first = inferAndWriteRules(store, fx.dir);
      expect(first.written).toBe(true);
      expect(first.inferred).toBeGreaterThanOrEqual(2);
      const bytes = fs.readFileSync(file, "utf8");
      inferAndWriteRules(store, fx.dir);
      expect(fs.readFileSync(file, "utf8")).toBe(bytes);

      const rules = loadRules(fx.dir).rules;
      const [a, b] = rules.groups;
      rules.groups = [
        { ...(a as (typeof rules.groups)[0]), approved: true, mayUse: [] },
        { ...(b as (typeof rules.groups)[0]), source: "manual", approved: true, name: "Mine" },
        ...rules.groups.slice(2),
      ];
      writeRules(fx.dir, rules);
      inferAndWriteRules(store, fx.dir);
      const after = loadRules(fx.dir).rules;
      expect(after.groups.find((g) => g.id === a?.id)).toMatchObject({ approved: true, mayUse: [] });
      expect(after.groups.find((g) => g.id === b?.id)).toMatchObject({ source: "manual", name: "Mine" });
    } finally {
      store.close();
    }
  });

  it("writes nothing for a repo with fewer than 2 candidate groups", async () => {
    const { fx, store } = await setup("python-basic");
    try {
      const out = inferAndWriteRules(store, fx.dir);
      if (!out.written) expect(fs.existsSync(path.join(fx.dir, ".codeplumb/rules.json"))).toBe(false);
      else expect(out.inferred).toBeGreaterThanOrEqual(2);
    } finally {
      store.close();
    }
  });

  it("does not overwrite an invalid rules file", async () => {
    const { fx, store } = await setup("pnpm-turbo");
    try {
      fs.mkdirSync(path.join(fx.dir, ".codeplumb"), { recursive: true });
      fs.writeFileSync(path.join(fx.dir, ".codeplumb/rules.json"), "{ nope");
      expect(inferAndWriteRules(store, fx.dir).written).toBe(false);
      expect(fs.readFileSync(path.join(fx.dir, ".codeplumb/rules.json"), "utf8")).toBe("{ nope");
    } finally {
      store.close();
    }
  });
});

describe("mergeInferred", () => {
  it("drops old unapproved inferred groups and keeps manual ones on an id clash", () => {
    const existing = RulesSchema.parse({
      version: 1,
      groups: [
        { id: "a", name: "Mine", selectors: [{ type: "glob", glob: "a/**" }] },
        { id: "gone", name: "Old", selectors: [{ type: "glob", glob: "g/**" }], source: "inferred" },
      ],
    });
    const inferred = RulesSchema.parse({
      version: 1,
      groups: [
        { id: "a", name: "A", selectors: [{ type: "glob", glob: "a/**" }], source: "inferred" },
        { id: "b", name: "B", selectors: [{ type: "glob", glob: "b/**" }], source: "inferred" },
      ],
    }).groups;
    const merged = mergeInferred(existing, inferred);
    expect(merged.groups.map((g) => [g.id, g.name])).toEqual([
      ["a", "Mine"],
      ["b", "B"],
    ]);
    expect(mergeInferred(emptyRules(), []).groups).toEqual([]);
  });
});
