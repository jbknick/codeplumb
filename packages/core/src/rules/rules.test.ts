import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRules, rulesBoundaryGroups, rulesPath, writeRules } from "./load.js";
import { emptyRules, type Rules, RulesSchema } from "./schema.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-rules-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const put = (text: string) => {
  fs.mkdirSync(path.join(root, ".codeplumb"), { recursive: true });
  fs.writeFileSync(rulesPath(root), text);
};

const sample: Rules = RulesSchema.parse({
  version: 1,
  groups: [
    {
      id: "ui",
      name: "UI",
      selectors: [{ type: "glob", glob: "apps/web/src/**" }],
      mayUse: ["shared"],
      public: ["packages/shared/src/index.ts"],
      source: "inferred",
      confidence: 0.92,
      approved: false,
    },
    { id: "shared", name: "Shared", selectors: [{ type: "glob", glob: "packages/shared/**" }] },
  ],
  checks: { cycles: "off" },
});

describe("rules.json", () => {
  it("a missing file gives empty rules and no errors", () => {
    expect(loadRules(root)).toEqual({ rules: emptyRules(), errors: [] });
  });

  it("round-trips with stable key order and a trailing newline", () => {
    writeRules(root, sample);
    const text = fs.readFileSync(rulesPath(root), "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(Object.keys(JSON.parse(text))).toEqual(["version", "groups", "checks"]);
    expect(Object.keys(JSON.parse(text).groups[0])).toEqual([
      "id",
      "name",
      "selectors",
      "mayUse",
      "public",
      "source",
      "confidence",
      "approved",
    ]);
    const back = loadRules(root);
    expect(back.errors).toEqual([]);
    expect(back.rules).toEqual(sample);
    expect(back.rules.checks).toEqual({
      cycles: "off",
      duplicates: "warn",
      suppressions: "warn",
      crossings: "warn",
      forbid: "warn",
    });
  });

  it("defaults: manual is approved, others are not", () => {
    expect(sample.groups[1]?.approved).toBe(true);
    expect(sample.groups[1]?.source).toBe("manual");
    const g = RulesSchema.parse({
      version: 1,
      groups: [
        { id: "a", name: "A", selectors: [{ type: "glob", glob: "a/**" }], source: "imported:dep-cruiser" },
      ],
    }).groups[0];
    expect(g?.approved).toBe(false);
  });

  it("rejects invalid JSON and invalid schema without throwing", () => {
    for (const bad of [
      "{nope",
      '{"version":3}',
      '{"version":1,"checks":{"cycles":"block"}}',
      '{"version":1,"groups":[{"id":"A b","name":"x","selectors":[{"type":"glob","glob":"a"}]}]}',
      '{"version":1,"groups":[{"id":"a","name":"x","selectors":[{"type":"glob","glob":"a"}],"confidence":2}]}',
    ]) {
      put(bad);
      const r = loadRules(root);
      expect(r.rules).toEqual(emptyRules());
      expect(r.errors).toHaveLength(1);
    }
  });

  it("names the rule by id when a group's field is out of range", () => {
    put(
      '{"version":1,"groups":[{"id":"ok","name":"x","selectors":[{"type":"glob","glob":"a"}]},{"id":"src-db","name":"x","selectors":[{"type":"glob","glob":"b"}],"confidence":7}]}',
    );
    const r = loadRules(root);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain("groups.1.confidence");
    expect(r.errors[0]).toContain("(rule src-db)");
  });

  it("re-reads after the file changes", () => {
    writeRules(root, sample);
    expect(loadRules(root).rules.groups).toHaveLength(2);
    put('{"version":1,"groups":[]}\n');
    expect(loadRules(root).rules.groups).toHaveLength(0);
  });

  it("only approved or confident (>= 0.8) groups are boundaries", () => {
    const mk = (id: string, extra: object) => ({
      id,
      name: id,
      selectors: [{ type: "glob", glob: `${id}/**` }],
      mayUse: [],
      ...extra,
    });
    const rules = RulesSchema.parse({
      version: 1,
      groups: [
        mk("manual", {}),
        mk("low", { source: "inferred", confidence: 0.79 }),
        mk("high", { source: "inferred", confidence: 0.8 }),
        mk("okd", { source: "inferred", approved: true }),
        mk("none", { source: "inferred" }),
      ],
    });
    expect(rulesBoundaryGroups(rules).map((g) => g.id)).toEqual(["manual", "high", "okd"]);
  });
});
