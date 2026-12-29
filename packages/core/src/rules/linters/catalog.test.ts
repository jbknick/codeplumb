import { describe, expect, it } from "vitest";
import { LINTER_CATALOG, suggestLinters } from "./catalog.js";

describe("linter catalog and suggestLinters", () => {
  it("contains curated entries with official https URLs and manual entries for Java and C#", () => {
    for (const entry of LINTER_CATALOG) {
      expect(entry.url).toMatch(/^https:\/\//);
      expect(entry.rules.length).toBeGreaterThan(0);
      expect(entry.rules.length).toBeLessThanOrEqual(30);
    }
    const java = LINTER_CATALOG.find((e) => e.id === "checkstyle");
    const csharp = LINTER_CATALOG.find((e) => e.id === "dotnet-analyzers");
    expect(java?.install).toBeUndefined();
    expect(java?.manual).toBeTruthy();
    expect(csharp?.install).toBeUndefined();
    expect(csharp?.manual).toBeTruthy();
  });

  it("filters by repo languages, omits installed base tools, and adapts npm/pnpm commands", () => {
    const res = suggestLinters("/unused", {
      inventory: {
        languages: [
          { lang: "typescript", files: 10 },
          { lang: "python", files: 4 },
          { lang: "go", files: 3 },
        ],
        linters: [
          { tool: "biome", langs: ["typescript"], config: ["biome.json"], declared: true, runnable: true },
          { tool: "ruff", langs: ["python"], config: [], declared: true, runnable: true },
        ],
        packageManager: "pnpm",
      },
    });
    const ids = res.suggestions.map((s) => s.id);
    expect(ids).not.toContain("biome");
    expect(ids).not.toContain("ruff");
    expect(ids).toContain("golangci-lint");
    expect(ids).toContain("typescript-eslint");
    expect(ids).not.toContain("clippy");
    expect(ids).not.toContain("checkstyle");
    expect(res.suggestions.find((s) => s.id === "typescript-eslint")?.install?.command).toEqual([
      "pnpm",
      "add",
      "-D",
      "typescript-eslint@8.26.0",
    ]);
  });
});
