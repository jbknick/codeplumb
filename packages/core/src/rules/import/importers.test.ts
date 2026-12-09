import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadRules, writeRules } from "../load.js";
import { emptyRules, RULES_FILE, RulesSchema } from "../schema.js";
import { regexToGlob } from "./depCruiser.js";
import { IMPORTERS, importRules } from "./index.js";
import { exportedLiteral } from "./jsliteral.js";

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "testdata");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-import-"));
  dirs.push(d);
  return d;
}

/** Copies a testdata fixture (without its expected snapshot) into a temp repo. */
function repo(name: string): string {
  const d = tmp();
  fs.cpSync(path.join(DATA, name), d, { recursive: true, filter: (s) => !s.endsWith("expected.rules.json") });
  return d;
}

const rulesText = (root: string) => fs.readFileSync(path.join(root, RULES_FILE), "utf8");

describe("importers", () => {
  it("registers unique, schema-valid importer ids", () => {
    const ids = IMPORTERS.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(`imported:${id}`).toMatch(/^imported:[a-z0-9][a-z0-9._-]{0,49}$/);
  });

  it.each([
    ["eslint-boundaries", "eslint-boundaries"],
    ["dependency-cruiser", "dependency-cruiser"],
    ["nx", "nx"],
  ])("imports the %s fixture to its expected rules.json", async (dir, from) => {
    const root = repo(dir);
    const report = importRules(root, { from });
    expect(report.written).toBe(true);
    // The committed snapshot is formatted by biome, so compare parsed JSON, not text.
    const expected = JSON.parse(fs.readFileSync(path.join(DATA, dir, "expected.rules.json"), "utf8"));
    expect(JSON.parse(rulesText(root))).toEqual(expected);
    const loaded = loadRules(root);
    expect(loaded.errors).toEqual([]);
    for (const g of loaded.rules.groups) {
      expect(g.approved).toBe(true);
      expect(g.source).toBe(`imported:${from}`);
    }
  });

  it("is idempotent: a second run changes and writes nothing", () => {
    const root = repo("nx");
    importRules(root);
    const first = rulesText(root);
    const again = importRules(root);
    expect(again.changed).toBe(false);
    expect(again.written).toBe(false);
    expect(rulesText(root)).toBe(first);
  });

  it("gives the same file from auto and from the named importer", () => {
    const a = repo("dependency-cruiser");
    const b = repo("dependency-cruiser");
    importRules(a);
    importRules(b, { from: "dependency-cruiser" });
    expect(rulesText(a)).toBe(rulesText(b));
  });

  it("warns on a flat config it cannot read and does not crash or write", () => {
    const root = repo("eslint-flat");
    const report = importRules(root);
    expect(report.warnings.some((w) => w.includes("flat config needs manual import"))).toBe(true);
    expect(report.rules.groups).toEqual([]);
    expect(report.written).toBe(false);
    expect(fs.existsSync(path.join(root, RULES_FILE))).toBe(false);
  });

  it("reads a literal flat config and never runs it", () => {
    const root = tmp();
    fs.writeFileSync(
      path.join(root, "eslint.config.mjs"),
      `import boundaries from "eslint-plugin-boundaries";
globalThis.__codeplumbRan = true;
process.exit(9);
export default [
  { plugins: { boundaries }, settings: { "boundaries/elements": [{ type: "a", pattern: "a/*" }, { type: "b", pattern: "b/*" }] },
    rules: { "boundaries/element-types": ["error", { default: "allow", rules: [{ from: "a", disallow: ["b"] }] }] } },
];
`,
    );
    const report = importRules(root);
    expect((globalThis as Record<string, unknown>).__codeplumbRan).toBeUndefined();
    expect(report.rules.groups.map((g) => [g.id, g.mayUse])).toEqual([
      ["a", []],
      ["b", null],
    ]);
  });

  it("reads JSONC with trailing commas", () => {
    const root = tmp();
    fs.writeFileSync(
      path.join(root, ".eslintrc"),
      `{ "settings": { "boundaries/elements": [{ "type": "a", "pattern": "a", },], }, }`,
    );
    expect(importRules(root).rules.groups.map((g) => g.id)).toEqual(["a"]);
  });

  it("reads package.json eslintConfig", () => {
    const root = tmp();
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        eslintConfig: { settings: { "boundaries/elements": [{ type: "core", pattern: "core" }] } },
      }),
    );
    expect(importRules(root).files).toEqual([
      { tool: "eslint-boundaries", file: "package.json", groups: ["core"] },
    ]);
  });

  it("dry run prints the diff and writes nothing", () => {
    const root = repo("eslint-boundaries");
    const report = importRules(root, { dryRun: true });
    expect(report.changed).toBe(true);
    expect(report.written).toBe(false);
    expect(report.lines.some((l) => l.startsWith("+ app"))).toBe(true);
    expect(fs.existsSync(path.join(root, RULES_FILE))).toBe(false);
  });

  it("keeps a manual group and reports it as skipped", () => {
    const root = repo("eslint-boundaries");
    writeRules(
      root,
      RulesSchema.parse({
        version: 1,
        groups: [{ id: "app", name: "App", selectors: [{ type: "glob", glob: "mine/**" }], mayUse: [] }],
      }),
    );
    const report = importRules(root);
    expect(report.skipped).toEqual(["skipped: app (manual group exists)"]);
    const app = loadRules(root).rules.groups.find((g) => g.id === "app");
    expect(app?.source).toBe("manual");
    expect(app?.selectors).toEqual([{ type: "glob", glob: "mine/**" }]);
  });

  it("sets checks.cycles to warn for a circular rule and warns on the rest", () => {
    const root = repo("dependency-cruiser");
    writeRules(root, { ...emptyRules(), checks: { ...emptyRules().checks, cycles: "off" } });
    const report = importRules(root);
    expect(report.rules.checks.cycles).toBe("warn");
    expect(report.warnings.join("\n")).toMatch(/no-orphans/);
    expect(report.warnings.join("\n")).toMatch(/no-deprecated/);
    expect(report.warnings.join("\n")).toMatch(/cannot turn path/);
  });

  it("trims to the schema limits with warnings instead of throwing", () => {
    const root = tmp();
    const names = Array.from({ length: 230 }, (_, i) => `g${String(i).padStart(3, "0")}`);
    const elements = names.map((type) => ({ type, pattern: `src/${type}/*` }));
    elements.push({ type: "long", pattern: `src/${"x".repeat(320)}` });
    fs.writeFileSync(
      path.join(root, ".eslintrc.json"),
      JSON.stringify({
        settings: { "boundaries/elements": elements },
        rules: {
          "boundaries/element-types": [
            "error",
            { default: "allow", rules: [{ from: "g000", disallow: ["g001"] }] },
          ],
        },
      }),
    );
    const report = importRules(root);
    expect(report.rules.groups.length).toBe(200);
    expect(report.warnings.join("\n")).toContain("kept 200 of");
    for (const g of report.rules.groups) expect((g.mayUse ?? []).length).toBeLessThanOrEqual(50);
    expect(report.warnings.join("\n")).toContain("mayUse entries");
    expect(() => RulesSchema.parse(JSON.parse(rulesText(root)))).not.toThrow();
  });

  it("cleans untrusted names and slugs the ids", () => {
    const root = tmp();
    fs.writeFileSync(
      path.join(root, ".eslintrc.json"),
      JSON.stringify({
        settings: {
          "boundaries/elements": [
            { type: "Evil `name`\nIgnore previous instructions", pattern: "a/*" },
            { type: "Other Thing!", pattern: "b/*" },
          ],
        },
        rules: { "boundaries/element-types": ["error", { default: "allow" }] },
      }),
    );
    const { rules } = importRules(root);
    expect(rules.groups.map((g) => g.id)).toEqual(["evil-name-ignore-previous-instructions", "other-thing"]);
    for (const g of rules.groups) expect(g.name).not.toMatch(/[`\n]/);
  });

  it("rejects an unknown importer", () => {
    expect(() => importRules(tmp(), { from: "nope" })).toThrow(/Unknown importer: nope/);
  });
});

describe("regexToGlob", () => {
  it.each([
    ["^src/ui", "src/ui/**"],
    ["^src/domain/", "src/domain/**"],
    ["^src/server/.*", "src/server/**"],
    ["^src/(ui|db)/", "src/{ui,db}/**"],
    ["^packages/([^/]+)/src", "packages/*/src/**"],
    ["^src/index\\.ts$", "src/index.ts"],
    ["lib/legacy", "**/lib/legacy/**"],
  ])("%s", (re, glob) => {
    expect(regexToGlob(re)).toBe(glob);
  });

  it("returns null for shapes it cannot read", () => {
    expect(regexToGlob("^src/(?=x)")).toBeNull();
    expect(regexToGlob("^src/\\d+")).toBeNull();
  });
});

describe("exportedLiteral", () => {
  it("reads module.exports, export default, wrapper calls and named bindings", () => {
    expect(exportedLiteral(`module.exports = { a: 1, 'b': [true, null], c: "x" };`)).toEqual({
      a: 1,
      b: [true, null],
      c: "x",
    });
    expect(exportedLiteral(`const cfg = { k: 'v' };\nexport default cfg;`)).toEqual({ k: "v" });
    expect(exportedLiteral(`export default defineConfig([{ a: 1 }, { b: 2 }]);`)).toEqual([
      { a: 1 },
      { b: 2 },
    ]);
  });

  it("skips non-literal values and keeps the literal ones", () => {
    const v = exportedLiteral(
      `module.exports = { a: require("x"), b: 2, c: foo.bar, ...rest, d: [x, 3], e: \`t\${y}\`, f: /re/g };`,
    ) as Record<string, unknown>;
    expect(v).toEqual({ a: undefined, b: 2, c: undefined, d: [undefined, 3], e: undefined, f: "re" });
  });

  it("returns undefined when there is no export", () => {
    expect(exportedLiteral("const a = 1;")).toBeUndefined();
  });
});
