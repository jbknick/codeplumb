import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { formatAuditTestsText, formatSelectTestsText, registerTests } from "./tests.js";

describe("codeplumb tests CLI", () => {
  it("registers tests and tests audit subcommands", () => {
    const program = new Command();
    registerTests(program);
    const testsCmd = program.commands.find((c) => c.name() === "tests");
    expect(testsCmd).toBeDefined();
    expect(testsCmd?.commands.map((c) => c.name())).toContain("audit");
  });

  it("formats selective test output clearly as read-only commands", () => {
    const text = formatSelectTestsText({
      mode: "safe",
      scope: "surgical_package",
      selected: ["packages/a/src/foo.test.ts"],
      total_tests: 4,
      selection_ratio: 0.25,
      widened_reason: "dynamic_import",
      doubts: [
        {
          kind: "dynamic_import",
          path: "packages/a/src/foo.ts",
          detail: "Contains non-literal dynamic import/require",
        },
      ],
      commands: [
        {
          runner: "vitest",
          command: "pnpm vitest run 'packages/a/src/foo.test.ts'",
          files: ["packages/a/src/foo.test.ts"],
        },
      ],
      hint: "Tests (safe): 1/4 selected (surgical_package)",
    });
    expect(text).toContain("Scope: surgical_package (reason: dynamic_import)");
    expect(text).toContain("Commands (not executed):");
    expect(text).toContain("pnpm vitest run 'packages/a/src/foo.test.ts'");
  });

  it("formats audit summary with skipped ratios and findings", () => {
    const empty = {
      mode: "fast" as const,
      scope: "targeted" as const,
      selected: ["a.test.ts"],
      total_tests: 4,
      selection_ratio: 0.25,
      widened_reason: null,
      doubts: [],
      commands: [],
      hint: "",
    };
    const text = formatAuditTestsText({
      safe: true,
      total_tests: 4,
      fast: empty,
      safe_mode: {
        ...empty,
        mode: "safe",
        scope: "surgical_package",
        selected: ["a.test.ts", "b.test.ts"],
        selection_ratio: 0.5,
      },
      skipped_ratio_fast: 0.75,
      skipped_ratio_safe: 0.5,
      uncovered_changed_files: ["src/untested.ts"],
      findings: ["safe mode widened surgically within affected package (dynamic_import)"],
    });
    expect(text).toContain("Selective test audit: SAFE (4 total tests)");
    expect(text).toContain("fast: 1/4 (75% skipped)");
    expect(text).toContain("safe: 2/4 (50% skipped, scope: surgical_package)");
    expect(text).toContain("uncovered changed files: src/untested.ts");
  });
});
