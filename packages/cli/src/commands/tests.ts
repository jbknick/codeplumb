import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  auditSelectiveTests,
  openStore,
  parseRange,
  resolvePaths,
  reviewDiff,
  reviewWorkingTree,
  type SelectiveTestAudit,
  type SelectTestsResult,
  selectTests,
  type TestSelectMode,
} from "@codeplumb/core";
import type { Command } from "commander";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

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

function loadCoverageMapFile(file: string | undefined): Record<string, string[]> | undefined {
  if (!file) return undefined;
  const abs = path.resolve(process.cwd(), file);
  const raw = JSON.parse(fs.readFileSync(abs, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`coverage map must be a JSON object: ${file}`);
  }
  const obj = raw as Record<string, unknown>;
  const entries =
    obj.entries && typeof obj.entries === "object" && !Array.isArray(obj.entries)
      ? (obj.entries as Record<string, unknown>)
      : obj;
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(entries)) {
    if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string");
  }
  return out;
}

export function formatSelectTestsText(result: SelectTestsResult): string {
  const lines = [
    result.hint,
    `Scope: ${result.scope}${result.widened_reason ? ` (reason: ${result.widened_reason})` : ""}`,
  ];
  if (result.doubts.length > 0) {
    lines.push("Doubts:");
    for (const d of result.doubts) lines.push(`  - [${d.kind}] ${d.path}: ${d.detail}`);
  }
  if (result.selected.length > 0) {
    lines.push("Selected tests:");
    for (const f of result.selected) lines.push(`  - ${f}`);
  }
  if (result.commands.length > 0) {
    lines.push("Commands (not executed):");
    for (const c of result.commands) lines.push(`  ${c.command}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatAuditTestsText(audit: SelectiveTestAudit): string {
  const lines = [
    `Selective test audit: ${audit.safe ? "SAFE" : "REVIEW NEEDED"} (${audit.total_tests} total tests)`,
    `  fast: ${audit.fast.selected.length}/${audit.total_tests} (${Math.round(audit.skipped_ratio_fast * 100)}% skipped)`,
    `  safe: ${audit.safe_mode.selected.length}/${audit.total_tests} (${Math.round(audit.skipped_ratio_safe * 100)}% skipped, scope: ${audit.safe_mode.scope})`,
  ];
  if (audit.uncovered_changed_files.length > 0) {
    lines.push(`  uncovered changed files: ${audit.uncovered_changed_files.join(", ")}`);
  }
  for (const f of audit.findings) lines.push(`  - ${f}`);
  return `${lines.join("\n")}\n`;
}

async function loadDiff(paths: ReturnType<typeof resolvePaths>, range: string | undefined, working: boolean) {
  if (working) return reviewWorkingTree(paths, "HEAD");
  const spec = range ?? `${defaultBranchRef(paths.root)}...HEAD`;
  const parsed = parseRange(spec);
  return reviewDiff(paths, parsed.base, parsed.head);
}

export function registerTests(program: Command): void {
  const cmd = program
    .command("tests")
    .description(
      "Select minimal affected tests from blast radius (read-only: emits shell-quoted commands, never executes tests)",
    )
    .argument("[range]", "git range <base>...<head> (default: <default-branch>...HEAD)")
    .option("--working", "inspect uncommitted working-tree changes against HEAD")
    .option("--mode <mode>", "fast (static + doubts) or safe (surgical widening)", "safe")
    .option("--coverage-map <file>", "JSON coverage map mapping source files to test files")
    .option("--json", "print result as JSON")
    .action(
      async (
        range: string | undefined,
        opts: { working?: boolean; mode?: string; coverageMap?: string; json?: boolean },
      ) => {
        try {
          const mode = opts.mode ?? "safe";
          if (mode !== "fast" && mode !== "safe") {
            process.stderr.write(`codeplumb: --mode must be fast or safe, got "${mode}"\n`);
            process.exitCode = EXIT_ERROR;
            return;
          }
          const paths = resolvePaths(process.cwd());
          if (!fs.existsSync(paths.dbPath)) {
            process.stderr.write("codeplumb: no index for this repository; run `codeplumb init` first\n");
            process.exitCode = EXIT_ERROR;
            return;
          }
          const coverageMap = loadCoverageMapFile(opts.coverageMap);
          const diff = await loadDiff(paths, range, opts.working === true);
          const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
          try {
            const result = await selectTests(paths, store, diff, {
              mode: mode as TestSelectMode,
              ...(coverageMap ? { coverageMap } : {}),
            });
            writeStdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatSelectTestsText(result));
            process.exitCode = EXIT_OK;
          } finally {
            store.close();
          }
        } catch (err) {
          process.exitCode = fail(err);
        }
      },
    );

  cmd
    .command("audit")
    .description("Audit fast vs safe selective test coverage against the full test suite")
    .argument("[range]", "git range <base>...<head> (default: <default-branch>...HEAD)")
    .option("--working", "inspect uncommitted working-tree changes against HEAD")
    .option("--coverage-map <file>", "JSON coverage map mapping source files to test files")
    .option("--json", "print result as JSON")
    .action(
      async (
        range: string | undefined,
        opts: { working?: boolean; coverageMap?: string; json?: boolean },
      ) => {
        try {
          const paths = resolvePaths(process.cwd());
          if (!fs.existsSync(paths.dbPath)) {
            process.stderr.write("codeplumb: no index for this repository; run `codeplumb init` first\n");
            process.exitCode = EXIT_ERROR;
            return;
          }
          const coverageMap = loadCoverageMapFile(opts.coverageMap);
          const diff = await loadDiff(paths, range, opts.working === true);
          const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
          try {
            const audit = await auditSelectiveTests(paths, store, diff, {
              ...(coverageMap ? { coverageMap } : {}),
            });
            writeStdout(opts.json ? `${JSON.stringify(audit, null, 2)}\n` : formatAuditTestsText(audit));
            process.exitCode = EXIT_OK;
          } finally {
            store.close();
          }
        } catch (err) {
          process.exitCode = fail(err);
        }
      },
    );
}
