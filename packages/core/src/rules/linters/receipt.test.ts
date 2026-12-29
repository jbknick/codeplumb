import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LintRule } from "../schema.js";
import type { LinterInventory } from "./inventory.js";
import {
  LINT_RECEIPTS_KEPT,
  type LintReceipt,
  lintContentHash,
  lintResults,
  lintStateHash,
  writeLintReceipt,
} from "./receipt.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-receipt-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const receipt = (result: "clean" | "findings", more: Partial<LintReceipt> = {}): LintReceipt => ({
  version: 1,
  repo: "r",
  hash: "h",
  files: { "a.ts": { content: "c", result } },
  ...more,
});
const names = (): string[] => fs.readdirSync(path.join(dir, "lint")).sort();

describe("lint receipts", () => {
  it("gives the newest result of a file's content, of this repo and state only", () => {
    writeLintReceipt(dir, receipt("findings"), 1);
    writeLintReceipt(dir, receipt("clean"), 2);
    writeLintReceipt(dir, receipt("findings", { repo: "other" }), 3);
    writeLintReceipt(dir, receipt("findings", { hash: "old" }), 4);
    fs.writeFileSync(path.join(dir, "lint", "000000000000005-0123456789ab.json"), "{ cut");
    const result = lintResults(dir, "r", "h");
    expect(result("a.ts", "c")).toBe("clean");
    expect(result("a.ts", "edited")).toBeUndefined();
    expect(result("b.ts", "c")).toBeUndefined();
  });

  it("keeps the newest 50, readable by the user only", () => {
    for (let i = 1; i <= LINT_RECEIPTS_KEPT + 3; i++) writeLintReceipt(dir, receipt("clean"), i);
    expect(names()).toHaveLength(50);
    expect(names()[0]?.startsWith("000000000000004-")).toBe(true);
    expect(fs.statSync(path.join(dir, "lint", names()[0] as string)).mode & 0o777).toBe(0o600);
  });

  it("has another state hash for another rule or config file, not for another rule order", () => {
    const rule = (id: string): LintRule => ({ id, tool: "eslint", rule: "x", files: ["**"], message: "m" });
    const inventory: LinterInventory = {
      languages: [],
      linters: [{ tool: "eslint", langs: [], config: ["eslint.config.js"], declared: true, runnable: true }],
    };
    fs.writeFileSync(path.join(dir, "eslint.config.js"), "a");
    const first = lintStateHash(dir, [rule("a"), rule("b")], inventory);
    expect(lintStateHash(dir, [rule("b"), rule("a")], inventory)).toBe(first);
    expect(lintStateHash(dir, [rule("a")], inventory)).not.toBe(first);
    fs.writeFileSync(path.join(dir, "eslint.config.js"), "b");
    expect(lintStateHash(dir, [rule("a"), rule("b")], inventory)).not.toBe(first);
    expect(lintContentHash(dir, "missing.ts")).toBeUndefined();
  });
});
