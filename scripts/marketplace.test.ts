import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { marketplaceJson, pluginZipUrl, writeMarketplace } from "./marketplace.js";

const SHA = "ab".repeat(32);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture(shaLine?: string): string {
  const root = mkdtempSync(join(tmpdir(), "codeplumb-marketplace-"));
  dirs.push(root);
  mkdirSync(join(root, ".claude-plugin"));
  mkdirSync(join(root, "dist"));
  if (shaLine !== undefined) writeFileSync(join(root, "dist", "codeplumb-plugin-1.2.3.zip.sha256"), shaLine);
  return root;
}

describe("release:marketplace", () => {
  it("points the codeplumb marketplace at the release zip, pinned by its sha256", () => {
    const root = fixture(`${SHA}  codeplumb-plugin-1.2.3.zip\n`);
    writeMarketplace(root, "1.2.3");
    const mk = JSON.parse(readFileSync(join(root, ".claude-plugin/marketplace.json"), "utf8"));
    expect(mk.name).toBe("codeplumb");
    expect(mk.plugins).toHaveLength(1);
    expect(mk.plugins[0].name).toBe("codeplumb");
    expect(mk.plugins[0].version).toBeUndefined(); // plugin.json holds the version
    expect(mk.plugins[0].source).toEqual({
      source: "archive",
      url: "https://github.com/jbknick/codeplumb/releases/download/v1.2.3/codeplumb-plugin-1.2.3.zip",
      sha256: SHA,
    });
  });

  it("is deterministic", () => {
    expect(marketplaceJson("1.2.3", SHA)).toBe(marketplaceJson("1.2.3", SHA));
    expect(pluginZipUrl("1.2.3")).toContain("/v1.2.3/");
  });

  it("refuses a missing checksum file, one for another file, a bad sha and a bad version", () => {
    expect(() => writeMarketplace(fixture(), "1.2.3")).toThrow(/missing/);
    expect(() => writeMarketplace(fixture(`${SHA}  codeplumb-1.2.3.tgz\n`), "1.2.3")).toThrow(/names/);
    expect(() => writeMarketplace(fixture("xyz  codeplumb-plugin-1.2.3.zip\n"), "1.2.3")).toThrow(/sha256/);
    expect(() => marketplaceJson("v1", SHA)).toThrow(/version/);
  });
});
