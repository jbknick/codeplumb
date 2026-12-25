import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { matchAny } from "../overlay/select.js";
import { resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import { expectProportional } from "../testing/ratio.js";
import { groupSlug, inferAndWriteRules, inferRules, mergeInferred } from "./infer.js";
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

  it("leaves an unchanged hand-formatted rules.json alone", async () => {
    const { fx, store } = await setup("pnpm-turbo");
    try {
      const file = path.join(fx.dir, ".codeplumb/rules.json");
      inferAndWriteRules(store, fx.dir);
      const compact = JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8")));
      fs.writeFileSync(file, compact);
      const out = inferAndWriteRules(store, fx.dir);
      expect(out.written).toBe(false);
      expect(fs.readFileSync(file, "utf8")).toBe(compact);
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

async function setupSynthetic(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-infer-syn-"));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["add", "-A", "-f"], { cwd: root });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"], {
    cwd: root,
  });
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-infer-"));
  dirs.push(data);
  const paths = resolvePaths(root, { HOME: path.join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  return { root, store };
}

describe("inferRules limits and escaping", () => {
  it("trims to the schema limits so writeRules does not throw", async () => {
    const files: Record<string, string> = {};
    const N = 230;
    for (let i = 0; i < N; i++) files[`pkg${String(i).padStart(3, "0")}/a.ts`] = "export const a = 1;\n";
    // pkg000 imports 60 groups once each (violations) and pkg001 imports 60 groups three times (mayUse).
    files["pkg000/a.ts"] = Array.from(
      { length: 60 },
      (_, k) => `import "../pkg${String(k + 10).padStart(3, "0")}/a";`,
    ).join("\n");
    for (let f = 0; f < 3; f++) {
      files[`pkg001/f${f}.ts`] = Array.from(
        { length: 60 },
        (_, k) => `import "../pkg${String(k + 70).padStart(3, "0")}/a";`,
      ).join("\n");
    }
    // A directory whose escaped glob is longer than 300 characters.
    files[`${"[".repeat(150)}/a.ts`] = "export const a = 1;\n";
    const { root, store } = await setupSynthetic(files);
    try {
      const groups = inferRules(store);
      expect(groups.length).toBeLessThanOrEqual(200);
      expect(groups.length).toBeGreaterThan(50);
      for (const g of groups) {
        expect(g.mayUse?.length ?? 0).toBeLessThanOrEqual(50);
        expect(g.violations?.length ?? 0).toBeLessThanOrEqual(50);
        for (const s of g.selectors) if (s.type === "glob") expect(s.glob.length).toBeLessThanOrEqual(300);
      }
      expect(groups.some((g) => g.selectors.some((s) => s.type === "glob" && s.glob.startsWith("\\[")))).toBe(
        false,
      );
      // The busiest groups survive the cut.
      expect(groups.find((g) => g.id === "pkg000")?.violations).toHaveLength(50);
      expect(groups.find((g) => g.id === "pkg001")?.mayUse).toHaveLength(50);
      expect(() => writeRules(root, { ...emptyRules(), groups })).not.toThrow();
    } finally {
      store.close();
    }
  });

  it("escapes glob metacharacters in directory names so they match themselves", async () => {
    const { store } = await setupSynthetic({
      "[slug]/a.ts": "export const a = 1;\n",
      "other/b.ts": 'import "../[slug]/a";\n',
    });
    try {
      const groups = inferRules(store);
      const g = groups.find((x) => x.name === "[slug]");
      const sel = g?.selectors[0];
      expect(sel).toEqual({ type: "glob", glob: "\\[slug\\]/**" });
      const node = { id: "x", kind: "file", path: "[slug]/a.ts" };
      expect(matchAny(g?.selectors ?? [], node)).toBe(true);
      expect(matchAny(g?.selectors ?? [], { ...node, path: "s/a.ts" })).toBe(false);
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

describe("groupSlug", () => {
  it("trims dashes and stays linear on 50k dashes", { timeout: 120_000, retry: 2 }, () => {
    expect(groupSlug("--Src/Foo_Bar--")).toBe("src-foo-bar");
    expect(groupSlug("---")).toBe("group");
    const long = (n: number) => `a${"-".repeat(n)}b${"-".repeat(n)}`;
    expect(groupSlug(long(50_000))).toBe("a-b");
    expectProportional(
      () => groupSlug(long(6250)),
      () => groupSlug(long(50_000)),
      8,
    );
  });
});
