import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRules, RulesSchema, writeRules } from "@codeplumb/core";
import { Command } from "commander";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { registerRules, rejectRule, ruleRows, ruleTable } from "./rules.js";

interface MaterializedFixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

let fx: MaterializedFixture;
let data: string;
const g = (id: string, extra: object) => ({
  id,
  name: id,
  selectors: [{ type: "glob", glob: `${id}/**` }],
  source: "inferred",
  ...extra,
});

beforeAll(async () => {
  fx = await materializeFixture("pnpm-turbo");
  data = mkdtempSync(join(tmpdir(), "codeplumb-rules-cli-"));
  vi.stubEnv("CLAUDE_PLUGIN_DATA", data);
  vi.stubEnv("HOME", join(data, "home"));
}, 60_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await fx.cleanup();
  rmSync(data, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

function seed() {
  mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
  writeRules(
    fx.dir,
    RulesSchema.parse({
      version: 1,
      groups: [
        g("web", { mayUse: ["ui", "db"], confidence: 0.95 }),
        g("ui", { mayUse: [], confidence: 0.6, violations: [{ to: "db", edges: 1 }] }),
        g("db", { mayUse: [], confidence: 1, approved: true }),
      ],
    }),
  );
}

async function run(...args: string[]): Promise<string> {
  vi.spyOn(process, "cwd").mockReturnValue(fx.dir);
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => {
    out += String(c);
    return true;
  });
  const program = new Command().exitOverride();
  registerRules(program);
  await program.parseAsync(["node", "codeplumb", "rules", ...args]);
  return out;
}

describe("codeplumb rules", () => {
  it("lists a table by default and JSON with --json", async () => {
    seed();
    const text = await run();
    expect(text).toContain("id");
    expect(text).toContain("violations");
    expect(text).toMatch(/ui\s+\(none\)\s+0\.60\s+no\s+db\(1\)/);
    const json = JSON.parse(await run("list", "--json")) as { id: string; approved: boolean }[];
    expect(json.map((r) => [r.id, r.approved])).toEqual([
      ["web", false],
      ["ui", false],
      ["db", true],
    ]);
  });

  it("approves by id and by --all-above", async () => {
    seed();
    expect(await run("approve", "ui")).toContain("Approved 1 rule.");
    expect(loadRules(fx.dir).rules.groups.find((x) => x.id === "ui")?.approved).toBe(true);
    seed();
    expect(await run("approve", "--all-above", "0.9")).toContain("Approved 1 rule.");
    const groups = loadRules(fx.dir).rules.groups;
    expect(groups.find((x) => x.id === "web")?.approved).toBe(true);
    expect(groups.find((x) => x.id === "ui")?.approved).toBe(false);
  });

  it("fails on an unknown id and leaves the file alone", async () => {
    seed();
    const before = readFileSync(join(fx.dir, ".codeplumb/rules.json"), "utf8");
    const out = await run("approve", "nope");
    expect(out).toContain("Unknown rule id: nope");
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(fx.dir, ".codeplumb/rules.json"), "utf8")).toBe(before);
  });

  it("rejects a rule and removes it from other mayUse lists", async () => {
    seed();
    expect(await run("reject", "ui")).toContain("Rejected ui.");
    const groups = loadRules(fx.dir).rules.groups;
    expect(groups.map((x) => x.id)).toEqual(["web", "db"]);
    expect(groups.find((x) => x.id === "web")?.mayUse).toEqual(["db"]);
  });

  it("import --dry-run prints the diff and writes nothing; import writes approved groups", async () => {
    const cfg = join(fx.dir, ".eslintrc.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        settings: { "boundaries/elements": [{ type: "web", pattern: "apps/web" }] },
        rules: { "boundaries/element-types": ["error", { default: "disallow" }] },
      }),
    );
    try {
      rmSync(join(fx.dir, ".codeplumb"), { recursive: true, force: true });
      const dry = await run("import", "--dry-run");
      expect(dry).toContain("+ web (imported:eslint-boundaries)");
      expect(dry).toContain("Dry run: nothing written");
      expect(loadRules(fx.dir).rules.groups).toEqual([]);
      const real = await run("import", "--from", "eslint-boundaries");
      expect(real).toContain("Imported 1 group.");
      const web = loadRules(fx.dir).rules.groups[0];
      expect([web?.id, web?.source, web?.approved]).toEqual(["web", "imported:eslint-boundaries", true]);
      expect(await run("import")).toContain("Nothing to change.");
      expect(await run("import", "--from", "nope")).toContain("Unknown importer: nope");
      expect(process.exitCode).toBe(1);
    } finally {
      rmSync(cfg, { force: true });
      rmSync(join(fx.dir, ".codeplumb"), { recursive: true, force: true });
    }
  });

  it("import with no config says so", async () => {
    expect(await run("import")).toContain(
      "No boundary-rule config found (eslint-boundaries, dependency-cruiser, Nx, import-linter, ArchUnit, sonar).",
    );
  });

  it("ruleTable shows a deny-only group by what it may not use", () => {
    const rows = ruleRows(
      RulesSchema.parse({
        version: 1,
        groups: [
          g("ui", { mayUse: null, mayUseMatch: "any", mayNotUse: ["db", "app"] }),
          g("db", { mayUse: null }),
        ],
      }),
    );
    expect(
      ruleTable(rows)
        .slice(1)
        .map((l) => l.split(/\s+/).slice(0, 2)),
    ).toEqual([
      ["ui", "not:db,app"],
      ["db", "-"],
    ]);
  });

  it("ruleTable says so when there are no rules", () => {
    expect(ruleTable([])[0]).toContain("No rules");
    writeFileSync(join(data, "unused"), "");
  });
});

describe("rejectRule", () => {
  it("removes the group and its id from every mayUse and mayNotUse", () => {
    const rules = RulesSchema.parse({
      version: 1,
      groups: [
        g("a", { mayUse: ["b", "c"], mayNotUse: ["b", "c"], mayUseMatch: "any" }),
        g("b", { mayUse: null }),
        g("c", { mayUse: [] }),
      ],
    });
    rejectRule(rules, "b");
    expect(rules.groups.map((x) => x.id)).toEqual(["a", "c"]);
    expect(rules.groups[0]).toMatchObject({ mayUse: ["c"], mayNotUse: ["c"], mayUseMatch: "any" });
    expect(rules.groups[1]?.mayUse).toEqual([]);
  });
});
