import type { IndexResult, resolvePaths } from "@codeplumb/core";
import * as core from "@codeplumb/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { summaryLines } from "../commands/shared.js";
import { runIndexChecks } from "./index-checks.js";

vi.mock("@codeplumb/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@codeplumb/core")>()),
  readTimedOutRules: vi.fn(() => []),
}));

afterEach(() => vi.clearAllMocks());

const skipped = {
  rule: "go-client",
  why: "regex exceeded 100 ms",
  repo: "app",
  layer: "main" as const,
};
const result: IndexResult = {
  files: 1,
  symbols: 0,
  functionLike: 0,
  edges: 0,
  unresolved: [],
  specifierCounts: {} as IndexResult["specifierCounts"],
  parseErrors: [],
  recipeNotes: [],
  ms: 1,
};
const paths = { dbPath: "x", workspace: { repos: [{ name: "app" }] } } as ReturnType<typeof resolvePaths>;

describe("skipped rules where the user sees them", () => {
  it("the index summary names the rule and the way to index again, and says nothing without one", () => {
    const lines = summaryLines({ ...result, timedOutRules: [skipped] }, "/data").join("\n");
    expect(lines).toContain("go-client (regex exceeded 100 ms)");
    expect(lines).toContain("may be incomplete");
    expect(lines).toContain("index again: codeplumb index");
    expect(summaryLines(result, "/data").join("\n")).not.toContain("skipped");
  });

  it("doctor warns once per stored rule and adds no line without one", () => {
    expect(runIndexChecks(paths)).toEqual([]);
    vi.mocked(core.readTimedOutRules).mockReturnValue([{ ...skipped, layer: "working" }]);
    expect(runIndexChecks(paths)).toEqual([
      expect.objectContaining({
        status: "WARN",
        detail: expect.stringContaining("go-client"),
        fix: "codeplumb index --layer working",
      }),
    ]);
  });
});
