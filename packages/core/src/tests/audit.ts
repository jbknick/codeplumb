import type { CodePlumbPaths } from "../paths/index.js";
import type { ReviewDiff } from "../review/diff.js";
import type { Store } from "../store/index.js";
import {
  isRunnableTestFile,
  type SelectTestsOptions,
  type SelectTestsResult,
  selectTests,
} from "./select.js";

export interface SelectiveTestAudit {
  safe: boolean;
  total_tests: number;
  fast: SelectTestsResult;
  safe_mode: SelectTestsResult;
  skipped_ratio_fast: number;
  skipped_ratio_safe: number;
  uncovered_changed_files: string[];
  findings: string[];
}

/**
 * Deterministic safety audit comparing `fast` vs `safe` selective test runs against the full suite.
 * Used by `codeplumb tests audit`.
 */
export async function auditSelectiveTests(
  paths: CodePlumbPaths,
  store: Store,
  diff: ReviewDiff,
  opts: Omit<SelectTestsOptions, "mode"> = {},
): Promise<SelectiveTestAudit> {
  const fast = await selectTests(paths, store, diff, { ...opts, mode: "fast" });
  const safeMode = await selectTests(paths, store, diff, { ...opts, mode: "safe" });
  const uncovered = [
    ...new Set(
      safeMode.doubts
        .filter((d) => d.kind === "low_coverage" && !isRunnableTestFile(d.path))
        .map((d) => d.path),
    ),
  ].sort();

  const findings: string[] = [];
  if (safeMode.scope === "full_suite") {
    findings.push(`safe mode widened to full suite (${safeMode.widened_reason ?? "unknown"})`);
  } else if (safeMode.scope === "surgical_package") {
    findings.push(
      `safe mode widened surgically within affected package (${safeMode.widened_reason ?? "unknown"})`,
    );
  }
  if (uncovered.length > 0 && safeMode.selected.length === 0 && safeMode.total_tests > 0) {
    findings.push(`${uncovered.length} changed source file(s) had zero selected tests`);
  }

  const safe =
    safeMode.total_tests === 0 ||
    safeMode.selected.length > 0 ||
    diff.files.every((f) => isRunnableTestFile(f.path));

  return {
    safe,
    total_tests: safeMode.total_tests,
    fast,
    safe_mode: safeMode,
    skipped_ratio_fast: Math.max(0, Math.round((1 - fast.selection_ratio) * 1000) / 1000),
    skipped_ratio_safe: Math.max(0, Math.round((1 - safeMode.selection_ratio) * 1000) / 1000),
    uncovered_changed_files: uncovered,
    findings,
  };
}
