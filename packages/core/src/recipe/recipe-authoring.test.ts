import { parse } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { grammarAvailable, parseTree } from "../lang/engine/grammar.js";
import { csharpPack, goPack, javaPack, pythonPack, rustPack } from "../lang/packs/index.js";
import { openStore } from "../store/index.js";
import { checkRecipeText } from "./check.js";
import { detectAndSync, detectionLines } from "./detect.js";
import { submitDraft } from "./draft.js";
import * as schema from "./schema.js";
import { makeRepo, pathsFor } from "./testkit.js";
import {
  buildWorkSheet,
  claimRecipeWork,
  type DraftSheet,
  NO_SITES_NOTE,
  RULE_HELP,
  type RuleHelpLanguage,
  ruleHelp,
} from "./work.js";

async function indexed(files: Record<string, string>) {
  const repo = await makeRepo(files);
  const paths = pathsFor(repo.dir);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  return { store, paths };
}

const languages = Object.keys(RULE_HELP) as RuleHelpLanguage[];
// The schema of the other languages may not be in this build; their examples are then only matched with ast-grep.
const hasCommonSchema = "CommonRuleSchema" in schema;
const PACKS = { go: goPack, java: javaPack, python: pythonPack, csharp: csharpPack, rust: rustPack };

describe("rule_help", () => {
  it("is short, and names the language and its example", () => {
    for (const l of languages) {
      const help = ruleHelp(l);
      expect(help.length, l).toBeLessThanOrEqual(1500);
      expect(help).toContain(`language "${l}"`);
      expect(help).toContain(JSON.stringify(RULE_HELP[l].example));
    }
    expect(ruleHelp("javascript")).toBe(ruleHelp("typescript"));
    expect(ruleHelp("")).toBe(ruleHelp("text"));
  });

  it("has examples that pass their schema and match their own snippets", async () => {
    const { store, paths } = await indexed({ "package.json": '{"name":"a"}' });
    store.close();
    for (const l of languages) {
      if (!hasCommonSchema && !["typescript", "go", "text"].includes(l)) continue;
      const text = JSON.stringify({ version: 1, helpers: [], rules: [RULE_HELP[l].example] });
      const check = checkRecipeText(paths, text);
      expect(check.errors, l).toEqual([]);
      expect(check.rules[0]?.examples.failed, l).toEqual([]);
    }
  });

  it("has ast-grep examples that match what they say they match", () => {
    for (const l of ["typescript", "go", "java", "python", "csharp", "rust"] as const) {
      const example = RULE_HELP[l].example as {
        rule: Record<string, unknown>;
        examples: { match: string[]; noMatch: string[] };
      };
      const found = (snippet: string): number => {
        if (l === "typescript")
          return parse("TypeScript" as never, snippet)
            .root()
            .findAll({ rule: example.rule }).length;
        expect(grammarAvailable(PACKS[l])).toBe(true);
        return parseTree(PACKS[l], snippet).findAll({ rule: example.rule }).length;
      };
      for (const s of example.examples.match) expect(found(s), `${l}: ${s}`).toBeGreaterThan(0);
      for (const s of example.examples.noMatch) expect(found(s), `${l}: ${s}`).toBe(0);
    }
  });
});

const clojureFns = (n: number): string =>
  `(ns a.core)\n${Array.from({ length: n }, (_, i) => `(defn f${i} [x] x)`).join("\n")}\n`;

/** Five workspaces with no probe site: the fixtures one has the most functions and is left out. */
const PLAIN = {
  "one/deps.edn": '{:deps {org/lib {:mvn/version "1"}}}\n',
  "one/src/a/core.clj": clojureFns(2),
  "two/deps.edn": "{}\n",
  "two/src/a/core.clj": clojureFns(5),
  "three/deps.edn": "{}\n",
  "three/src/a/core.clj": clojureFns(4),
  "four/deps.edn": "{}\n",
  "four/src/a/core.clj": clojureFns(3),
  "fixtures/demo/deps.edn": "{}\n",
  "fixtures/demo/src/a/core.clj": clojureFns(9),
};

describe("a repository with no probe site", () => {
  it("is explored in its three busiest workspaces, with a sheet that says it has no sites", async () => {
    const { store, paths } = await indexed(PLAIN);
    try {
      const d = detectAndSync(store, paths);
      expect(d.candidates).toEqual([]);
      expect(d.explore.map((e) => [e.name, e.sites])).toEqual([
        ["four", 0],
        ["three", 0],
        ["two", 0],
      ]);
      expect(detectionLines(d)[0]).toContain("no probe site");
      expect(detectAndSync(store, paths).added).toBe(0);
      const item = claimRecipeWork(store, { workerId: "a", role: "author" });
      const sheet = buildWorkSheet(store, paths, item as NonNullable<typeof item>) as DraftSheet;
      expect(sheet).toMatchObject({
        language: "clojure",
        site_count: 0,
        sites: [],
        non_sites: [],
        note: NO_SITES_NOTE,
        rule_shape: ruleHelp("clojure"),
      });
    } finally {
      store.close();
    }
  });

  it("accepts a draft for such an item: coverage and scope have no site to compare with", async () => {
    const { store, paths } = await indexed({
      "package.json": '{"name":"a"}',
      "src/schema.ts": 'export function setup() {\n  defineTable("users");\n  defineTable("orders");\n}\n',
    });
    try {
      detectAndSync(store, paths);
      const item = claimRecipeWork(store, { workerId: "a", role: "author" });
      expect(item?.reasons.sites).toBe(0);
      const rule = {
        id: "tables",
        language: "typescript",
        rule: { pattern: "defineTable($NAME)" },
        emit: { kind: "table", name: "$NAME" },
        examples: {
          match: ['defineTable("users")', 'defineTable("orders")'],
          noMatch: ['define("users")', "defineTable()"],
        },
      };
      const r = await submitDraft(store, paths, item?.id ?? "", { rules: [rule] }, { workerId: "a" });
      expect(r.rejected).toEqual([]);
      expect(r.accepted).toEqual([{ rule_id: "tables", state: "proposed" }]);
    } finally {
      store.close();
    }
  });

  it("is not used as soon as the repository has a probe site anywhere", async () => {
    const { store, paths } = await indexed({
      ...PLAIN,
      "one/src/a/sql.clj": '(ns a.sql)\n(def q "select * from users")\n',
    });
    try {
      const d = detectAndSync(store, paths);
      expect(d.explore.map((e) => [e.name, e.sites])).toEqual([["one", 1]]);
    } finally {
      store.close();
    }
  });
});
