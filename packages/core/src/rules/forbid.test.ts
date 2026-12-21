import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ForbidRunner, forbidFindings, rulesMatching } from "./forbid.js";
import { loadRules, rulesPath, writeRules } from "./load.js";
import { RulesSchema } from "./schema.js";

const rule = RulesSchema.parse({
  version: 1,
  forbid: [
    { id: "no-inner-html", files: ["**/*.tsx"], regex: "dangerouslySetInnerHTML", message: "Do not use it" },
  ],
  judgment: [{ id: "keep-small", files: ["src/**"], text: "Keep components small." }],
});
const forbid = rule.forbid;

let runner: ForbidRunner;
beforeEach(() => {
  runner = new ForbidRunner();
});
afterEach(() => runner.close());

const find = (path: string, text: string, head?: string) => forbidFindings(runner, forbid, path, text, head);

describe("forbidFindings", () => {
  it("reports a match on an added line, with the rule id, path and line", () => {
    const head = "const a = 1;\n";
    const text = "const a = 1;\nconst b = <p dangerouslySetInnerHTML={x} />;\n";
    expect(find("src/a.tsx", text, head)).toEqual([
      { rule: "no-inner-html", path: "src/a.tsx", line: 2, message: "Do not use it" },
    ]);
  });

  it("reports nothing for an unchanged line, and for a file the globs do not match", () => {
    const t = "const b = <p dangerouslySetInnerHTML={x} />;\n";
    expect(find("src/a.tsx", `// note\n${t}`, t)).toEqual([]);
    expect(find("src/a.ts", t, undefined)).toEqual([]);
  });

  it("counts a second copy of an existing bad line", () => {
    const t = "items.push(<p dangerouslySetInnerHTML={x} />);\n";
    expect(find("src/a.tsx", `${t}other();\n${t}`, t)).toEqual([
      { rule: "no-inner-html", path: "src/a.tsx", line: 3, message: "Do not use it" },
    ]);
  });

  it("a new file has no HEAD text: every match counts", () => {
    expect(find("src/n.tsx", "dangerouslySetInnerHTML\ndangerouslySetInnerHTML\n", undefined)).toHaveLength(
      2,
    );
  });

  it("anchors ^ and $ to a line without the m flag (#391)", () => {
    const rules = RulesSchema.parse({
      version: 1,
      forbid: [
        { id: "long", files: ["**/*.java"], regex: "^.{11}$", message: "m" },
        { id: "todo-end", files: ["**/*.java"], regex: "TODO$", message: "m" },
      ],
    }).forbid;
    const text = "short\nexactly 11c\nsay TODO\nTODO later\n";
    expect(forbidFindings(runner, rules, "A.java", text, undefined)).toEqual([
      { rule: "long", path: "A.java", line: 2, message: "m" },
      { rule: "todo-end", path: "A.java", line: 3, message: "m" },
    ]);
  });

  it("attributes a multi-line match to the line of its start", () => {
    const rules = RulesSchema.parse({
      version: 1,
      forbid: [{ id: "multi", files: ["**/*.ts"], regex: "foo\\(\\s*bar", flags: "s", message: "m" }],
    }).forbid;
    expect(forbidFindings(runner, rules, "a.ts", "x;\nfoo(\n  bar)\n", "x;\n")).toEqual([
      { rule: "multi", path: "a.ts", line: 2, message: "m" },
    ]);
  });

  it("a regex that times out finds nothing, is dropped for the run and is logged once", () => {
    const logs: string[] = [];
    const slow = new ForbidRunner((m) => logs.push(m), 50, 200);
    const rules = RulesSchema.parse({
      version: 1,
      forbid: [{ id: "slow", files: ["**/*.ts"], regex: "(a+)+$", message: "m" }],
    }).forbid;
    const text = `${"a".repeat(40)}!\n`;
    try {
      expect(forbidFindings(slow, rules, "a.ts", text, undefined)).toEqual([]);
      expect(forbidFindings(slow, rules, "b.ts", text, undefined)).toEqual([]);
    } finally {
      slow.close();
    }
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("slow");
  });

  it("starts no worker when no rule matches the path", () => {
    const spy = new ForbidRunner();
    let started = false;
    const get = spy.get.bind(spy);
    spy.get = () => {
      started = true;
      return get();
    };
    forbidFindings(spy, forbid, "src/a.ts", "dangerouslySetInnerHTML", undefined);
    spy.close();
    expect(started).toBe(false);
  });
});

describe("rulesMatching", () => {
  it("returns the forbid and judgment rules whose files match", () => {
    expect(rulesMatching(rule, "src/a.tsx").forbid.map((r) => r.id)).toEqual(["no-inner-html"]);
    expect(rulesMatching(rule, "src/a.tsx").judgment.map((r) => r.id)).toEqual(["keep-small"]);
    expect(rulesMatching(rule, "lib/a.ts")).toEqual({ forbid: [], judgment: [] });
  });
});

describe("forbid and judgment in rules.json", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-forbid-"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (v: unknown) => {
    fs.mkdirSync(path.join(root, ".codeplumb"), { recursive: true });
    fs.writeFileSync(rulesPath(root), JSON.stringify(v));
  };

  it("round-trips, and leaves out empty lists and the default checks.forbid", () => {
    writeRules(root, rule);
    const j = JSON.parse(fs.readFileSync(rulesPath(root), "utf8"));
    expect(Object.keys(j)).toEqual(["version", "groups", "forbid", "judgment", "checks"]);
    expect(j.checks.forbid).toBeUndefined();
    expect(loadRules(root).rules).toEqual(rule);
    writeRules(root, { ...rule, forbid: [], judgment: [], checks: { ...rule.checks, forbid: "off" } });
    const k = JSON.parse(fs.readFileSync(rulesPath(root), "utf8"));
    expect(Object.keys(k)).toEqual(["version", "groups", "checks"]);
    expect(k.checks.forbid).toBe("off");
    expect(loadRules(root).rules.checks.forbid).toBe("off");
  });

  it("accepts the lists in a version 2 file", () => {
    put({ version: 2, forbid: [{ id: "x", files: ["a"], regex: "q", message: "m" }] });
    expect(loadRules(root).errors).toEqual([]);
    expect(loadRules(root).rules.forbid).toHaveLength(1);
  });

  const bad = (v: unknown): string => {
    put(v);
    return loadRules(root).errors.join("");
  };
  const ok = { id: "r1", files: ["a"], regex: "q", message: "m" };

  it("rejects an entry and names the rule id", () => {
    expect(bad({ version: 1, forbid: [{ ...ok, regex: "(" }] })).toContain("rule r1");
    expect(bad({ version: 1, forbid: [{ ...ok, flags: "g" }] })).toContain("rule r1");
    expect(bad({ version: 1, forbid: [{ ...ok, files: [] }] })).toContain("rule r1");
    expect(bad({ version: 1, forbid: [{ ...ok, message: "x".repeat(201) }] })).toContain("rule r1");
    expect(bad({ version: 1, judgment: [{ id: "j1", files: ["a"], text: "x".repeat(2001) }] })).toContain(
      "rule j1",
    );
  });

  it("rejects a duplicate id across both lists, a bad id and a missing id", () => {
    expect(bad({ version: 1, forbid: [ok], judgment: [{ id: "r1", files: ["a"], text: "t" }] })).toContain(
      "duplicate rule id",
    );
    expect(bad({ version: 1, forbid: [{ ...ok, id: "Bad_Id" }] })).toContain("forbid.0.id");
    expect(bad({ version: 1, forbid: [{ files: ["a"], regex: "q", message: "m" }] })).toContain(
      "forbid.0.id",
    );
  });

  it("rejects more than 200 rules in a list", () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ ...ok, id: `r${i}` }));
    expect(bad({ version: 1, forbid: many })).toContain("forbid");
  });
});
