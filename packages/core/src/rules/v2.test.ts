import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRules, rulesPath, rulesProblem, writeRules } from "./load.js";
import { setRuleMode } from "./modes.js";
import { emptyRules, type Rules } from "./schema.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-rules-v2-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const put = (v: unknown) => {
  fs.mkdirSync(path.join(root, ".codeplumb"), { recursive: true });
  fs.writeFileSync(rulesPath(root), typeof v === "string" ? v : `${JSON.stringify(v, null, 2)}\n`);
};
const group = {
  id: "ui",
  name: "UI",
  selectors: [{ type: "glob", glob: "src/ui/**" }],
  mayUse: [],
  source: "manual",
};

describe("rules.json version 2", () => {
  it("a version 1 file loads with crossings warn", () => {
    put({ version: 1, groups: [], checks: { cycles: "off" } });
    const r = loadRules(root);
    expect(r.errors).toEqual([]);
    expect(r.rules.version).toBe(1);
    expect(r.rules.checks).toEqual({
      cycles: "off",
      duplicates: "warn",
      suppressions: "warn",
      crossings: "warn",
      forbid: "warn",
    });
  });

  it("a version 1 file with block is invalid", () => {
    put({ version: 1, checks: { cycles: "block" } });
    const r = loadRules(root);
    expect(r.errors).toHaveLength(1);
    expect(r.rules).toEqual(emptyRules());
  });

  it("a version 1 file with crossings or a group mode is invalid", () => {
    put({ version: 1, checks: { crossings: "warn" } });
    expect(loadRules(root).errors).toHaveLength(1);
    put({ version: 1, groups: [{ ...group, mode: "block" }] });
    const r = loadRules(root);
    expect(r.errors).toHaveLength(1);
    expect(r.rules.groups).toEqual([]);
  });

  it("a version 2 file with four modes and a group mode loads", () => {
    put({
      version: 2,
      groups: [{ ...group, mode: "block" }],
      checks: { cycles: "block", duplicates: "off", suppressions: "warn", crossings: "block" },
    });
    const r = loadRules(root);
    expect(r.errors).toEqual([]);
    expect(r.rules.version).toBe(2);
    expect(r.rules.checks).toEqual({
      cycles: "block",
      duplicates: "off",
      suppressions: "warn",
      crossings: "block",
      forbid: "warn",
    });
    expect(r.rules.groups[0]?.mode).toBe("block");
  });

  it("a version 2 file without crossings reads warn", () => {
    put({ version: 2, checks: { cycles: "block" } });
    expect(loadRules(root).rules.checks.crossings).toBe("warn");
  });

  it("a version 1 file round-trips byte for byte", () => {
    writeRules(root, { ...emptyRules(), groups: loadGroups() });
    const before = fs.readFileSync(rulesPath(root), "utf8");
    writeRules(root, loadRules(root).rules);
    expect(fs.readFileSync(rulesPath(root), "utf8")).toBe(before);
    expect(Object.keys(JSON.parse(before).checks)).toEqual(["cycles", "duplicates", "suppressions"]);
  });

  it("a block on version 1 rules writes version 2 with four check keys", () => {
    const rules: Rules = { ...emptyRules(), checks: { ...emptyRules().checks, duplicates: "block" } };
    writeRules(root, rules);
    const out = JSON.parse(fs.readFileSync(rulesPath(root), "utf8"));
    expect(out.version).toBe(2);
    expect(Object.keys(out.checks)).toEqual(["cycles", "duplicates", "suppressions", "crossings"]);
    expect(out.checks.duplicates).toBe("block");
  });

  it("setRuleMode sets a check or a group and rejects the rest", () => {
    const base: Rules = { ...emptyRules(), groups: loadGroups() };
    expect(setRuleMode(base, "cycles", "off").checks.cycles).toBe("off");
    expect(setRuleMode(base, "ui", "block").groups[0]?.mode).toBe("block");
    expect(() => setRuleMode(base, "nope", "warn")).toThrow("unknown check or group: nope");
    expect(() => setRuleMode(base, "ui", "off")).toThrow("a group's mode is warn or block");
  });
});

describe("checks.lint", () => {
  it("is off or warn in version 2 only, and written only when off", () => {
    expect(rulesProblem({ version: 1, checks: { lint: "off" } })).toBeDefined();
    expect(rulesProblem({ version: 2, checks: { lint: "block" } })).toContain("it never blocks");
    writeRules(root, { ...emptyRules(), checks: { ...emptyRules().checks, lint: "off" } });
    expect(loadRules(root).rules).toMatchObject({ version: 2, checks: { lint: "off" } });
    put({ version: 2, checks: { lint: "warn" } });
    writeRules(root, loadRules(root).rules);
    expect(fs.readFileSync(rulesPath(root), "utf8")).not.toContain("lint");
  });
});

function loadGroups(): Rules["groups"] {
  put({ version: 1, groups: [group] });
  return loadRules(root).rules.groups;
}

describe("lint rules", () => {
  const lint = [
    {
      id: "no-debug",
      tool: "eslint" as const,
      rule: "no-debugger",
      files: ["src/**"],
      message: "m",
      examples: { path: "src/a.ts", bad: "debugger;", good: "1;" },
    },
  ];

  it("need version 2, are written only when not empty, and survive a round trip", () => {
    expect(rulesProblem({ version: 1, lint })).toContain("lint: needs version 2");
    writeRules(root, { ...emptyRules(), lint: [] });
    expect(fs.readFileSync(rulesPath(root), "utf8")).not.toContain("lint");
    writeRules(root, { ...emptyRules(), lint });
    expect(loadRules(root).rules).toMatchObject({ version: 2, lint });
  });

  it("share one id space, name a known tool and keep the example inside the repository", () => {
    const judgment = [{ id: "no-debug", files: ["**"], text: "t" }];
    expect(rulesProblem({ version: 2, judgment, lint })).toContain("duplicate rule id (rule no-debug)");
    for (const bad of [
      { tool: "pmd" },
      { rule: "a b" },
      { examples: { path: "../x.ts", bad: "a", good: "b" } },
      { examples: { path: "/x.ts", bad: "a", good: "b" } },
    ])
      expect(rulesProblem({ version: 2, lint: [{ ...lint[0], ...bad }] })).toBeDefined();
  });
});
