import { describe, expect, it } from "vitest";
import { manifestPaths } from "./manifest-paths.js";

describe("manifestPaths", () => {
  it("keeps only manifest paths that stay inside the folder, with either separator", () => {
    const kept = ["go.mod", "tools/go.mod", "a..b/go.mod", ".../package.json"];
    const names = [
      ...kept,
      "../go.mod",
      "a/../../go.mod",
      "a\\..\\..\\..\\/go.mod",
      "..\\b/package.json",
      "src/main.go",
    ];
    expect(manifestPaths(names)).toEqual(kept);
  });
});
