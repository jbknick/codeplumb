import { describe, expect, it } from "vitest";
import { ownersOf, parseCodeowners, patternMatches } from "./codeowners.js";

describe("parseCodeowners", () => {
  it("skips blank and comment lines", () => {
    const { rules, errors } = parseCodeowners("# a comment\n\n   \n  # indented comment\n/a/ @x\n");
    expect(rules).toEqual([{ pattern: "/a/", owners: ["@x"], line: 5 }]);
    expect(errors).toEqual([]);
  });

  it("ends a line at an inline comment, and reads \\# as a literal #", () => {
    const { rules } = parseCodeowners("/a/ @x # the lead\n/b\\#c @y\n");
    expect(rules).toEqual([
      { pattern: "/a/", owners: ["@x"], line: 1 },
      { pattern: "/b#c", owners: ["@y"], line: 2 },
    ]);
  });

  it("reads users, teams and emails", () => {
    const { rules, errors } = parseCodeowners("/a/ @x @acme/leads a@b.dev\n");
    expect(rules[0]?.owners).toEqual(["@x", "@acme/leads", "a@b.dev"]);
    expect(errors).toEqual([]);
  });

  it("reports a bad owner token cleaned of backticks, and skips it", () => {
    const { rules, errors } = parseCodeowners("/a/ @x nobody `@@\n");
    expect(rules[0]?.owners).toEqual(["@x"]);
    expect(errors).toEqual([
      "line 1: nobody is not a user, team or email",
      "line 1: '@@ is not a user, team or email",
    ]);
  });

  it("reports patterns that start with ! or hold [, and skips them", () => {
    const { rules, errors } = parseCodeowners("!/a @x\n/b[0-9] @x\n/c @x\n");
    expect(rules.map((r) => r.pattern)).toEqual(["/c"]);
    expect(errors).toEqual([
      "line 1: !/a is not a supported pattern",
      "line 2: /b[0-9] is not a supported pattern",
    ]);
  });
});

describe("patternMatches", () => {
  it("/.codeplumb/ anchors to the root and covers everything under it", () => {
    expect(patternMatches("/.codeplumb/", ".codeplumb/rules.json")).toBe(true);
    expect(patternMatches("/.codeplumb/", ".codeplumb/a/b.json")).toBe(true);
    expect(patternMatches("/.codeplumb/", "x/.codeplumb/rules.json")).toBe(false);
  });

  it(".codeplumb/ matches at any depth", () => {
    expect(patternMatches(".codeplumb/", ".codeplumb/rules.json")).toBe(true);
    expect(patternMatches(".codeplumb/", "x/y/.codeplumb/rules.json")).toBe(true);
    expect(patternMatches(".codeplumb/", "x/codeplumb/rules.json")).toBe(false);
  });

  it("* matches every path, and *.json matches at any depth", () => {
    expect(patternMatches("*", "a")).toBe(true);
    expect(patternMatches("*", "a/b/c.ts")).toBe(true);
    expect(patternMatches("*.json", ".codeplumb/waivers.json")).toBe(true);
    expect(patternMatches("*.json", "waivers.json")).toBe(true);
    expect(patternMatches("*.json", "waivers.jsonl")).toBe(false);
  });

  it("docs/* matches direct children only", () => {
    expect(patternMatches("docs/*", "docs/a.md")).toBe(true);
    expect(patternMatches("docs/*", "docs/a/b.md")).toBe(false);
    expect(patternMatches("docs/*", "x/docs/a.md")).toBe(false);
  });

  it("**/waivers.json matches at any depth", () => {
    expect(patternMatches("**/waivers.json", "waivers.json")).toBe(true);
    expect(patternMatches("**/waivers.json", ".codeplumb/waivers.json")).toBe(true);
    expect(patternMatches("**/waivers.json", "a/b/waivers.json")).toBe(true);
  });

  it("/.codeplumb/*.json does not go deeper, and docs/** covers what is under docs", () => {
    expect(patternMatches("/.codeplumb/*.json", ".codeplumb/rules.json")).toBe(true);
    expect(patternMatches("/.codeplumb/*.json", ".codeplumb/a/rules.json")).toBe(false);
    expect(patternMatches("docs/**", "docs/a/b.md")).toBe(true);
    expect(patternMatches("docs/**", "docs")).toBe(false);
  });

  it("a directory pattern without a trailing slash covers its files", () => {
    expect(patternMatches("/.codeplumb", ".codeplumb/rules.json")).toBe(true);
    expect(patternMatches("/.codeplumb", ".codeplumbx/rules.json")).toBe(false);
    expect(patternMatches("src/app", "src/app/main.ts")).toBe(true);
  });
});

describe("ownersOf", () => {
  const owners = (text: string, path: string): string[] => ownersOf(parseCodeowners(text).rules, path);

  it("the last matching rule wins", () => {
    const text = "* @all\n/.codeplumb/ @lead\n/.codeplumb/waivers.json @waiver-owner\n";
    expect(owners(text, ".codeplumb/rules.json")).toEqual(["@lead"]);
    expect(owners(text, ".codeplumb/waivers.json")).toEqual(["@waiver-owner"]);
    expect(owners(text, "src/a.ts")).toEqual(["@all"]);
  });

  it("a later match with no owners clears the owners, and no match means none", () => {
    expect(owners("/.codeplumb/ @lead\n/.codeplumb/rules.json\n", ".codeplumb/rules.json")).toEqual([]);
    expect(owners("/src/ @dev\n", ".codeplumb/rules.json")).toEqual([]);
  });
});
