import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { driftCheckName } from "../driftcounts/names.js";
import { loadRules, rulesPath, rulesProblem, writeRules } from "./load.js";
import { emptyRules, needsV2, normalizeRules, RulesSchema } from "./schema.js";
import { countLines, sizeFinding, sizeText } from "./size.js";

const LIMITS = { maxLines: 600, minGrowth: 20 };

describe("countLines", () => {
  it("counts newline-separated lines without a trailing empty one", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\n\n")).toBe(2);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("\n")).toBe(1);
  });
  it("counts CRLF text like LF text", () => {
    expect(countLines("a\r\nb\r\nc\r\n")).toBe(3);
    expect(countLines("a\r\nb\r\nc")).toBe(countLines("a\nb\nc"));
    expect(countLines("a\r\n\r\n")).toBe(2);
  });
});

describe("sizeFinding", () => {
  it("says nothing while the file is within the limit", () => {
    expect(sizeFinding(undefined, 600, LIMITS)).toBeUndefined();
    expect(sizeFinding(100, 600, LIMITS)).toBeUndefined();
    expect(sizeFinding(10, 5, LIMITS)).toBeUndefined();
  });
  it("finds a new file over the limit", () => {
    expect(sizeFinding(undefined, 601, LIMITS)).toEqual({
      lines: 601,
      baseLines: undefined,
      limit: 600,
      why: "new",
    });
  });
  it("finds a file that was at or under the limit and is now over it", () => {
    expect(sizeFinding(600, 601, LIMITS)?.why).toBe("crossed");
    expect(sizeFinding(590, 640, LIMITS)).toMatchObject({ why: "crossed", baseLines: 590, lines: 640 });
  });
  it("finds a file already over the limit only when it grew by minGrowth", () => {
    expect(sizeFinding(700, 710, LIMITS)).toBeUndefined();
    expect(sizeFinding(700, 719, LIMITS)).toBeUndefined();
    expect(sizeFinding(700, 720, LIMITS)?.why).toBe("grew");
    expect(sizeFinding(700, 730, LIMITS)?.why).toBe("grew");
    expect(sizeFinding(900, 700, LIMITS)).toBeUndefined();
  });
  it("reads the limits it is given", () => {
    expect(sizeFinding(100, 160, { maxLines: 150, minGrowth: 1 })?.why).toBe("crossed");
    expect(sizeFinding(2000, 2001, { maxLines: 150, minGrowth: 1 })?.why).toBe("grew");
  });
});

describe("sizeText", () => {
  it("states the base for a file that grew", () => {
    const v = sizeFinding(678, 742, LIMITS);
    expect(v && sizeText("src/a.ts", v)).toBe(
      "src/a.ts has 742 lines (limit 600), 64 more than on the base branch",
    );
  });
  it("states the base line count for a file that crossed the limit", () => {
    const v = sizeFinding(590, 640, LIMITS);
    expect(v && sizeText("src/a.ts", v)).toBe(
      "src/a.ts has 640 lines (limit 600), 50 more than on the base branch, which had 590",
    );
  });
  it("says a new file is new", () => {
    const v = sizeFinding(undefined, 742, LIMITS);
    expect(v && sizeText("src/a.ts", v)).toBe("src/a.ts has 742 lines (limit 600), a new or renamed file");
  });
});

describe("the size block of rules.json", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-size-rules-"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (v: unknown) => {
    fs.mkdirSync(path.join(root, ".codeplumb"), { recursive: true });
    fs.writeFileSync(rulesPath(root), JSON.stringify(v));
  };

  it("takes checks.size off or warn, with the limits' defaults", () => {
    const r = RulesSchema.parse({ version: 2, checks: { size: "warn" }, size: {} });
    expect(r.version === 2 && r.checks.size).toBe("warn");
    expect(r.version === 2 && r.size).toEqual({ maxLines: 600, minGrowth: 20 });
    expect(RulesSchema.safeParse({ version: 2, checks: { size: "off" } }).success).toBe(true);
  });
  it("never blocks: block is an error with a plain message", () => {
    const r = { version: 2, checks: { size: "block" } };
    expect(RulesSchema.safeParse(r).success).toBe(false);
    expect(rulesProblem(r)).toBe("checks.size: the size check is `off` or `warn`; it never blocks");
  });
  it("holds the limits to their ranges", () => {
    for (const size of [
      { maxLines: 99 },
      { maxLines: 10001 },
      { minGrowth: 0 },
      { minGrowth: 1001 },
      { x: 1 },
    ])
      expect(RulesSchema.safeParse({ version: 2, size }).success).toBe(false);
    for (const size of [{ maxLines: 100 }, { maxLines: 10000 }, { minGrowth: 1 }, { minGrowth: 1000 }])
      expect(RulesSchema.safeParse({ version: 2, size }).success).toBe(true);
  });
  it("is invalid in a version 1 file", () => {
    expect(RulesSchema.safeParse({ version: 1, checks: { size: "warn" } }).success).toBe(false);
    expect(RulesSchema.safeParse({ version: 1, size: { maxLines: 600 } }).success).toBe(false);
    put({ version: 1, checks: { size: "warn" } });
    expect(loadRules(root).errors).toHaveLength(1);
  });
  it("needsV2 is true for checks.size warn or a size block", () => {
    expect(needsV2(emptyRules())).toBe(false);
    expect(needsV2({ ...emptyRules(), checks: { ...emptyRules().checks, size: "off" } })).toBe(false);
    expect(needsV2({ ...emptyRules(), checks: { ...emptyRules().checks, size: "warn" } })).toBe(true);
    expect(needsV2({ ...emptyRules(), size: { maxLines: 800, minGrowth: 20 } })).toBe(true);
  });
  it("writeRules keeps the size block and the switch, as version 2", () => {
    put({ version: 2, checks: { size: "warn" }, size: { maxLines: 800, minGrowth: 30 } });
    const { rules } = loadRules(root);
    writeRules(root, rules);
    const out = JSON.parse(fs.readFileSync(rulesPath(root), "utf8")) as Record<string, unknown>;
    expect(out.version).toBe(2);
    expect(out.size).toEqual({ maxLines: 800, minGrowth: 30 });
    expect(out.checks).toMatchObject({ size: "warn" });
    expect(loadRules(root).rules).toEqual(normalizeRules(rules));
  });
  it("writeRules moves a version 1 value that asks for the check to version 2", () => {
    writeRules(root, { ...emptyRules(), checks: { ...emptyRules().checks, size: "warn" } });
    const out = JSON.parse(fs.readFileSync(rulesPath(root), "utf8")) as Record<string, unknown>;
    expect(out.version).toBe(2);
    expect(out.checks).toMatchObject({ size: "warn" });
  });
});

describe("drift counts", () => {
  it("count a size finding as other (the protocol's names are fixed)", () => {
    expect(driftCheckName("size")).toBe("other");
  });
});
