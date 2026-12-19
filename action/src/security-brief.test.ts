import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MODES, PERMISSIONS, SCOPES } from "./permissions.js";

const actionDir = join(import.meta.dirname, "..");
const brief = readFileSync(join(actionDir, "SECURITY-BRIEF.md"), "utf8");
const readme = readFileSync(join(actionDir, "README.md"), "utf8");

const SENTENCE =
  "The default comment mode needs pull-requests: write. mode: check is the least-privilege setup: contents: read, checks: write, pull-requests: read.";

describe("SECURITY-BRIEF.md", () => {
  it("has its ten headings in order", () => {
    const headings = brief.split("\n").filter((l) => /^#{1,2} /.test(l));
    expect(headings).toEqual([
      "# CodePlumb Action security brief",
      "## What it runs",
      "## Permissions",
      "## What it reads",
      "## What it writes",
      "## What leaves the runner",
      "## Tokens",
      "## Forks",
      "## When it fails",
      "## Reporting a problem",
    ]);
  });

  it("is at most 600 words", () => {
    expect(brief.split(/\s+/).filter((w) => w !== "").length).toBeLessThanOrEqual(600);
  });

  it("holds a permissions table equal to PERMISSIONS", () => {
    const rows = brief
      .split("\n")
      .filter((l) => /^\| `/.test(l))
      .map((l) =>
        l
          .split("|")
          .slice(1, -1)
          .map((c) => c.trim()),
      );
    expect(rows).toHaveLength(MODES.length);
    for (const [i, row] of rows.entries()) {
      const mode = MODES[i];
      if (mode === undefined) throw new Error("more rows than modes");
      expect(row[0]?.replaceAll("`", "")).toMatch(new RegExp(`^${mode}`));
      expect(row.slice(1)).toEqual(SCOPES.map((s) => PERMISSIONS[mode][s] ?? "none"));
    }
    expect(brief).toContain("| Mode                | contents | checks | pull-requests |");
  });

  it("mentions contents: write only with never", () => {
    for (const text of [brief, readme]) {
      for (const line of text.split("\n")) {
        if (line.includes("contents: write")) expect(line.toLowerCase()).toContain("never");
      }
    }
  });

  it("links to files that exist", () => {
    const links = [...brief.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].map((m) => m[1] ?? "");
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      if (/^https?:/.test(link)) continue;
      expect(existsSync(join(actionDir, link)), link).toBe(true);
    }
  });

  it("and the README both hold the least-privilege sentence", () => {
    expect(brief).toContain(SENTENCE);
    expect(readme).toContain(SENTENCE);
    expect(brief).toContain(
      "It never asks for contents: write, and nothing it does pushes, tags, labels, merges or edits a workflow.",
    );
  });

  it("says it runs on the customer's runner and how to pin by commit SHA", () => {
    expect(brief).toContain("runs on your own GitHub runner");
    expect(brief).toContain("full 40-character commit SHA");
    expect(readme).toContain("full 40-character commit SHA");
  });
});
