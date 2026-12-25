import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRules, rulesPath, writeRules } from "./load.js";
import { emptyRules, needsV2, normalizeRules } from "./schema.js";

/**
 * A repository that does not use the size check sees no change: these expectations were taken from the code before
 * the check existed, and use only what it already had.
 */
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-size-default-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const put = (v: unknown) => {
  fs.mkdirSync(path.join(root, ".codeplumb"), { recursive: true });
  fs.writeFileSync(rulesPath(root), `${JSON.stringify(v, null, 2)}\n`);
};
const written = (): string => fs.readFileSync(rulesPath(root), "utf8");

const V1 = { version: 1, groups: [], checks: { cycles: "off" } };
const V2 = { version: 2, groups: [], checks: { cycles: "warn", crossings: "block" } };

describe("rules without a size check", () => {
  it("emptyRules has no size key at all", () => {
    expect(JSON.stringify(emptyRules())).toBe(
      '{"version":1,"groups":[],"forbid":[],"judgment":[],"checks":{"cycles":"warn","duplicates":"warn","suppressions":"warn","crossings":"warn","forbid":"warn"}}',
    );
    expect(needsV2(emptyRules())).toBe(false);
  });

  it("a version 1 file loads, normalizes and writes as it did", () => {
    put(V1);
    const { rules, errors } = loadRules(root);
    expect(errors).toEqual([]);
    expect(JSON.stringify(normalizeRules(rules))).toBe(
      '{"version":1,"groups":[],"forbid":[],"judgment":[],"checks":{"cycles":"off","duplicates":"warn","suppressions":"warn","forbid":"warn","crossings":"warn"}}',
    );
    writeRules(root, rules);
    expect(written()).toBe(
      '{\n  "version": 1,\n  "groups": [],\n  "checks": {\n    "cycles": "off",\n    "duplicates": "warn",\n    "suppressions": "warn"\n  }\n}\n',
    );
  });

  it("a version 2 file loads, normalizes and writes as it did", () => {
    put(V2);
    const { rules, errors } = loadRules(root);
    expect(errors).toEqual([]);
    expect(JSON.stringify(normalizeRules(rules))).toBe(
      '{"version":2,"groups":[],"forbid":[],"judgment":[],"checks":{"cycles":"warn","duplicates":"warn","suppressions":"warn","crossings":"block","forbid":"warn"}}',
    );
    writeRules(root, rules);
    expect(written()).toBe(
      '{\n  "version": 2,\n  "groups": [],\n  "checks": {\n    "cycles": "warn",\n    "duplicates": "warn",\n    "suppressions": "warn",\n    "crossings": "block"\n  }\n}\n',
    );
  });
});
