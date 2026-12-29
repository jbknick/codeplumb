import { execFileSync } from "node:child_process";
import { parseRange, reviewDiff, reviewWorkingTree, selectTests } from "@codeplumb/core";
import { z } from "zod";
import { defineTool } from "../tool.js";

function defaultBranchRef(root: string): string {
  try {
    const out = execFileSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) return out.replace(/^origin\//, "");
  } catch {
    // fall through
  }
  for (const name of ["main", "master"]) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], {
        cwd: root,
        stdio: "ignore",
      });
      return name;
    } catch {
      // try next
    }
  }
  return "HEAD~1";
}

export const testsTool = defineTool({
  name: "codeplumb_tests",
  description:
    "Read-only. Selects the minimal affected test files and POSIX shell-quoted commands for a git range or working-tree diff using blast-radius analysis and surgical widening (safe mode). Never executes repository tests.",
  inputSchema: {
    range: z.string().min(1).max(200).optional().describe("Git range <base>...<head>"),
    working: z.boolean().optional().describe("Inspect uncommitted working-tree edits against HEAD"),
    mode: z
      .enum(["fast", "safe"])
      .optional()
      .describe("fast (static + doubts) or safe (surgical widening, default)"),
    coverage_map: z
      .record(z.string(), z.array(z.string()))
      .optional()
      .describe("Optional mapping of source files to test files"),
  },
  async run({ range, working, mode, coverage_map }, { paths, store }) {
    try {
      const diff = working
        ? await reviewWorkingTree(paths, "HEAD")
        : (() => {
            const parsed = parseRange(range ?? `${defaultBranchRef(paths.root)}...HEAD`);
            return reviewDiff(paths, parsed.base, parsed.head);
          })();
      const result = await selectTests(paths, store, await diff, {
        mode: mode ?? "safe",
        ...(coverage_map ? { coverageMap: coverage_map } : {}),
      });
      return result;
    } catch (err) {
      return {
        error: "tests_failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  },
});
