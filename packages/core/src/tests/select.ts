import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathOfId } from "../ids.js";
import type { CodePlumbPaths } from "../paths/index.js";
import type { ReviewDiff } from "../review/diff.js";
import { reviewImpact } from "../review/impact.js";
import type { Store } from "../store/index.js";
import { isTestFilePath as baseIsTestFilePath } from "../suppress/detect.js";
import { cleanUntrustedText } from "../text/untrusted.js";

export type TestSelectMode = "fast" | "safe";
export type TestSelectScope = "targeted" | "surgical_package" | "full_suite";
export type TestWidenReason =
  | "dynamic_import"
  | "low_coverage"
  | "config_change"
  | "lockfile_change"
  | "shared_fixture";

export interface TestDoubt {
  kind: TestWidenReason;
  path: string;
  detail: string;
}

export interface TestCommand {
  runner: string;
  command: string;
  files: string[];
}

export interface SelectTestsOptions {
  mode?: TestSelectMode;
  /** Optional mapping of repo-relative source paths to test paths (from `.codeplumb/test-map.json` or Team server). */
  coverageMap?: Record<string, string[]>;
}

export interface SelectTestsResult {
  mode: TestSelectMode;
  scope: TestSelectScope;
  selected: string[];
  total_tests: number;
  selection_ratio: number;
  widened_reason: TestWidenReason | null;
  doubts: TestDoubt[];
  commands: TestCommand[];
  hint: string;
}

const EXTRA_TEST_PATTERNS: RegExp[] = [
  /(?:^|\/)__tests__\//i,
  /Tests\.java$/,
  /Test\.cs$/,
  /(?:^|\/)tests\/[^/]+\.rs$/i,
];

const ROOT_LOCKFILES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "go.sum",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
]);

const ROOT_CONFIG_RE =
  /^(?:vitest\.config\.[^/]+|jest\.config\.[^/]+|tsconfig(?:\.[^/]+)?\.json|pyproject\.toml|pytest\.ini|setup\.cfg|go\.mod|Cargo\.toml|package\.json)$/;

const SHARED_FIXTURE_RE = /(?:^|\/)(?:fixtures?|testkit|conftest\.py|test\/helpers?)\//i;
const DYNAMIC_IMPORT_RE = /\b(?:import|require)\s*\(\s*(?!["'`][^"'`$]+["'`]\s*\))/;

/** POSIX single-quote shell escaping: safe for arbitrary untrusted repo paths. */
export function shQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function isRunnableTestFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  return baseIsTestFilePath(norm) || EXTRA_TEST_PATTERNS.some((re) => re.test(norm));
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function packageRootOf(relPath: string, workspaceDirs: readonly string[]): string {
  const norm = normalizeRel(relPath);
  let best = "";
  for (const raw of workspaceDirs) {
    const dir = normalizeRel(raw).replace(/\/+$/, "");
    if (dir === "" || dir === ".") continue;
    if ((norm === dir || norm.startsWith(`${dir}/`)) && dir.length > best.length) {
      best = dir;
    }
  }
  if (best !== "") return best;
  const slash = norm.indexOf("/");
  return slash >= 0 ? norm.slice(0, slash) : ".";
}

function isDynamicImportFile(root: string, relPath: string): boolean {
  try {
    const full = path.join(root, relPath);
    if (!existsSync(full)) return false;
    const text = readFileSync(full, "utf8");
    return DYNAMIC_IMPORT_RE.test(text.slice(0, 200_000));
  } catch {
    return false;
  }
}

function siblingTestCandidates(sourcePath: string): string[] {
  const norm = normalizeRel(sourcePath);
  const slash = norm.lastIndexOf("/");
  const dir = slash >= 0 ? norm.slice(0, slash + 1) : "";
  const file = slash >= 0 ? norm.slice(slash + 1) : norm;
  const dot = file.lastIndexOf(".");
  if (dot <= 0) return [];
  const stem = file.slice(0, dot);
  const ext = file.slice(dot);
  if (ext === ".go") return [`${dir}${stem}_test.go`];
  if (ext === ".py") return [`${dir}test_${stem}.py`, `${dir}${stem}_test.py`];
  if (ext === ".java") return [`${dir}${stem}Test.java`, `${dir}${stem}Tests.java`];
  if (ext === ".cs") return [`${dir}${stem}Test.cs`, `${dir}${stem}Tests.cs`];
  return [
    `${dir}${stem}.test${ext}`,
    `${dir}${stem}.spec${ext}`,
    `${dir}__tests__/${stem}.test${ext}`,
    `${dir}__tests__/${stem}.spec${ext}`,
  ];
}

/** `script`: the package has a `test` script, but it names no runner that takes files, so the script itself is run. */
type JsRunner = "vitest" | "jest" | "playwright" | "bun" | "mocha" | "node" | "script";

interface JsPackage {
  deps: Record<string, string>;
  testScript: string;
}

function readPackage(dir: string): JsPackage | undefined {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    return {
      deps: { ...pkg.dependencies, ...pkg.devDependencies },
      testScript: typeof pkg.scripts?.test === "string" ? pkg.scripts.test : "",
    };
  } catch {
    return undefined;
  }
}

/** The unit-test runner a package.json names, in its dependencies or its `test` script. */
function unitRunner(pkg: JsPackage | undefined): "vitest" | "jest" | undefined {
  if (!pkg) return undefined;
  if ("vitest" in pkg.deps) return "vitest";
  if ("jest" in pkg.deps) return "jest";
  if (pkg.testScript.includes("jest")) return "jest";
  if (pkg.testScript.includes("vitest")) return "vitest";
  return undefined;
}

/** How a package with neither Vitest nor Jest runs its tests, from its `test` script; undefined when it has none. */
function scriptRunner(pkg: JsPackage): "bun" | "mocha" | "node" | "script" | undefined {
  const script = pkg.testScript;
  if (script === "" || /^\s*(?:echo|exit|true)\b/.test(script)) return undefined;
  if (/\bbun test\b/.test(script)) return "bun";
  if (/\bnode\b.*\s--test\b/.test(script)) return "node";
  return /(?:^|[\s/])mocha\b/.test(script) ? "mocha" : "script";
}

const PLAYWRIGHT_IMPORT_RE = /["']@playwright\/test["']/;

interface JsRun {
  runner: JsRunner;
  /** Repo-relative folder to run in (`.` is the root). */
  dir: string;
  /** The `--config` the package's own `test` script passes. */
  config?: string;
}

/**
 * How a JavaScript or TypeScript test file runs. The root package.json decides when it names a runner; otherwise the
 * nearest package.json above the file that does, in whose folder the runner finds its config. A file of a package with
 * Playwright is a Playwright test when it imports `@playwright/test` or the package has no other runner. With no such
 * runner anywhere above the file, the `test` script of the nearest package below the root decides.
 */
function jsRunOf(root: string, file: string, read: (dir: string) => JsPackage | undefined): JsRun {
  const dirs: string[] = [];
  for (let d = path.posix.dirname(file); d !== "." && d !== "/"; d = path.posix.dirname(d)) dirs.push(d);
  const rootPkg = read(".");
  for (const dir of [...dirs, "."]) {
    const pkg = read(dir);
    if (!pkg) continue;
    const unit = unitRunner(pkg);
    if ("@playwright/test" in pkg.deps) {
      let text = "";
      try {
        text = readFileSync(path.join(root, file), "utf8").slice(0, 200_000);
      } catch {
        // a deleted test file: the package's runners decide
      }
      if (!(unit ?? unitRunner(rootPkg)) || PLAYWRIGHT_IMPORT_RE.test(text))
        return { runner: "playwright", dir };
    }
    if (unit && !unitRunner(rootPkg)) {
      const config = /(?:^|\s)(?:--config|-c)[ =]([\w./-]+)/.exec(pkg.testScript)?.[1];
      return { runner: unit, dir, ...(config && dir !== "." ? { config } : {}) };
    }
  }
  const atRoot = unitRunner(rootPkg);
  if (atRoot) return { runner: atRoot, dir: "." };
  for (const dir of dirs) {
    const pkg = read(dir);
    const runner = pkg && scriptRunner(pkg);
    if (runner) return { runner, dir };
  }
  const own = rootPkg && scriptRunner(rootPkg);
  if (own === "bun" || own === "mocha") return { runner: own, dir: "." };
  return { runner: rootPkg ? "node" : "vitest", dir: "." };
}

function jsCommand(run: JsRun, files: readonly string[], scope: TestSelectScope): string {
  const rel = run.dir === "." ? files : files.map((f) => f.slice(run.dir.length + 1));
  const args = scope === "full_suite" && run.runner !== "node" ? "" : ` ${rel.map(shQuote).join(" ")}`;
  const config = run.config ? ` --config ${shQuote(run.config)}` : "";
  const nested = run.dir !== ".";
  const command = {
    jest: `npx jest${config}${args}`,
    vitest: `${nested ? "npx" : "pnpm"} vitest run${config}${args}`,
    playwright: `npx playwright test${args}`,
    bun: `bun test${args}`,
    mocha: `npx mocha${args}`,
    node: `node --test${args}`,
    script: "npm test",
  }[run.runner];
  return nested ? `(cd ${shQuote(run.dir)} && ${command})` : command;
}

/** Emits POSIX shell-quoted test commands grouped by language/runner. Never executes tests. */
export function buildTestCommands(
  root: string,
  selected: readonly string[],
  scope: TestSelectScope,
): TestCommand[] {
  const jsFiles: string[] = [];
  const pyFiles: string[] = [];
  const goFiles: string[] = [];
  const rsFiles: string[] = [];
  const csFiles: string[] = [];

  for (const f of selected) {
    if (/\.[cm]?[jt]sx?$/i.test(f)) jsFiles.push(f);
    else if (/\.py$/i.test(f)) pyFiles.push(f);
    else if (/\.go$/i.test(f)) goFiles.push(f);
    else if (/\.rs$/i.test(f)) rsFiles.push(f);
    else if (/\.cs$/i.test(f)) csFiles.push(f);
  }

  const out: TestCommand[] = [];
  if (jsFiles.length > 0) {
    const packages = new Map<string, JsPackage | undefined>();
    const read = (dir: string): JsPackage | undefined => {
      if (!packages.has(dir)) packages.set(dir, readPackage(path.join(root, dir)));
      return packages.get(dir);
    };
    const groups = new Map<string, { run: JsRun; files: string[] }>();
    for (const f of jsFiles) {
      const run = jsRunOf(root, f, read);
      const key = `${run.dir}\0${run.runner}`;
      const group = groups.get(key) ?? { run, files: [] };
      group.files.push(f);
      groups.set(key, group);
    }
    for (const [, { run, files }] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1)))
      out.push({ runner: run.runner, command: jsCommand(run, files, scope), files });
  }
  if (pyFiles.length > 0) {
    out.push({
      runner: "pytest",
      command: scope === "full_suite" ? "pytest" : `pytest ${pyFiles.map(shQuote).join(" ")}`,
      files: pyFiles,
    });
  }
  if (goFiles.length > 0) {
    const pkgs = [
      ...new Set(
        goFiles.map((f) => {
          const slash = f.lastIndexOf("/");
          return slash >= 0 ? `./${f.slice(0, slash)}` : ".";
        }),
      ),
    ].sort();
    out.push({
      runner: "go",
      command: scope === "full_suite" ? "go test ./..." : `go test ${pkgs.map(shQuote).join(" ")}`,
      files: goFiles,
    });
  }
  if (rsFiles.length > 0) {
    out.push({ runner: "cargo", command: "cargo test", files: rsFiles });
  }
  if (csFiles.length > 0) {
    out.push({ runner: "dotnet", command: "dotnet test", files: csFiles });
  }
  return out;
}

/** Compact 1-line hint suitable for a Stop hook or agent summary. */
export function formatSelectiveTestsHint(result: SelectTestsResult): string {
  if (result.total_tests === 0) return `Tests (${result.mode}): no test files indexed`;
  const firstCmd = result.commands[0]?.command;
  const base = `Tests (${result.mode}): ${result.selected.length}/${result.total_tests} selected (${result.scope})`;
  return firstCmd ? `${base} — ${cleanUntrustedText(firstCmd, 200)}` : base;
}

function collectAllTestFiles(store: Store): string[] {
  return [
    ...new Set(
      store
        .effectiveFiles()
        .map((f) => normalizeRel(f.path))
        .filter(isRunnableTestFile),
    ),
  ].sort();
}

function loadOptionalCoverageMap(root: string): Record<string, string[]> | undefined {
  const file = path.join(root, ".codeplumb", "test-map.json");
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    const entries =
      obj.entries && typeof obj.entries === "object" && !Array.isArray(obj.entries)
        ? (obj.entries as Record<string, unknown>)
        : obj;
    const map: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(entries)) {
      if (Array.isArray(v))
        map[normalizeRel(k)] = v.filter((x): x is string => typeof x === "string").map(normalizeRel);
    }
    return map;
  } catch {
    return undefined;
  }
}

function rawChangedPaths(root: string, diff: ReviewDiff): string[] {
  const seen = new Set(diff.files.map((f) => normalizeRel(f.path)));
  try {
    const args =
      diff.head === "working-tree"
        ? ["diff", "--name-only", "-z", diff.mergeBase]
        : ["diff", "--name-only", "-z", diff.mergeBase, diff.head];
    const out = execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const p of out.split("\0")) {
      if (p) seen.add(normalizeRel(p));
    }
    if (diff.head === "working-tree") {
      const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const p of untracked.split("\0")) {
        if (p) seen.add(normalizeRel(p));
      }
    }
  } catch {
    // fallback to diff.files only if git is unavailable
  }
  return [...seen].sort();
}

/**
 * Selects minimal affected test files for `diff` with surgical widening in `safe` mode.
 * Strictly read-only: computes commands and never executes tests.
 */
export async function selectTests(
  paths: CodePlumbPaths,
  store: Store,
  diff: ReviewDiff,
  opts: SelectTestsOptions = {},
): Promise<SelectTestsResult> {
  const mode: TestSelectMode = opts.mode ?? "safe";
  const allTests = collectAllTestFiles(store);
  const allTestSet = new Set(allTests);
  const workspaceDirs = store.listWorkspaces().map((w) => w.dir);
  const coverageMap = opts.coverageMap ?? loadOptionalCoverageMap(paths.root);
  const changedPaths = rawChangedPaths(paths.root, diff);

  const selected = new Set<string>();
  const doubts: TestDoubt[] = [];
  const surgicalPackages = new Set<string>();
  let fullSuiteReason: TestWidenReason | null = null;

  const impact = await reviewImpact(paths, store, diff);

  const consumerTests = new Set<string>();
  for (const c of impact.consumers) {
    for (const list of [c.direct, c.potential, c.reachable]) {
      for (const item of list) {
        const raw = pathOfId(item.id);
        if (!raw) continue;
        const p = normalizeRel(raw);
        if (isRunnableTestFile(p) && allTestSet.has(p)) consumerTests.add(p);
      }
    }
  }
  for (const hop of impact.callersByHop) {
    for (const id of hop.ids) {
      const raw = pathOfId(id);
      if (!raw) continue;
      const p = normalizeRel(raw);
      if (isRunnableTestFile(p) && allTestSet.has(p)) consumerTests.add(p);
    }
  }

  for (const rel of changedPaths) {
    if (isRunnableTestFile(rel) && allTestSet.has(rel)) {
      selected.add(rel);
      continue;
    }

    if (ROOT_LOCKFILES.has(rel)) {
      doubts.push({ kind: "lockfile_change", path: rel, detail: "Root lockfile changed" });
      fullSuiteReason ??= "lockfile_change";
      continue;
    }
    if (ROOT_CONFIG_RE.test(rel)) {
      doubts.push({ kind: "config_change", path: rel, detail: "Root test/build config changed" });
      fullSuiteReason ??= "config_change";
      continue;
    }
    if (SHARED_FIXTURE_RE.test(rel)) {
      doubts.push({ kind: "shared_fixture", path: rel, detail: "Shared test fixture/helper changed" });
      if (!rel.includes("/") || rel.startsWith("test/") || rel.startsWith("fixtures/")) {
        fullSuiteReason ??= "shared_fixture";
      } else {
        surgicalPackages.add(packageRootOf(rel, workspaceDirs));
      }
      continue;
    }

    let hitForFile = false;
    for (const sib of siblingTestCandidates(rel)) {
      if (allTestSet.has(sib)) {
        selected.add(sib);
        hitForFile = true;
      }
    }
    const mapped = coverageMap?.[rel] ?? [];
    for (const t of mapped) {
      if (allTestSet.has(t)) {
        selected.add(t);
        hitForFile = true;
      }
    }

    if (isDynamicImportFile(paths.root, rel)) {
      doubts.push({
        kind: "dynamic_import",
        path: rel,
        detail: "Contains non-literal dynamic import/require",
      });
      surgicalPackages.add(packageRootOf(rel, workspaceDirs));
    }

    if (!hitForFile && consumerTests.size === 0 && !isRunnableTestFile(rel)) {
      doubts.push({
        kind: "low_coverage",
        path: rel,
        detail: "No direct test file found for changed source",
      });
      surgicalPackages.add(packageRootOf(rel, workspaceDirs));
    }
  }

  for (const t of consumerTests) selected.add(t);

  let scope: TestSelectScope = "targeted";
  let widenedReason: TestWidenReason | null = null;

  if (mode === "safe") {
    if (fullSuiteReason !== null) {
      scope = "full_suite";
      widenedReason = fullSuiteReason;
      for (const t of allTests) selected.add(t);
    } else if (surgicalPackages.size > 0) {
      let addedSurgical = 0;
      for (const t of allTests) {
        if (surgicalPackages.has(packageRootOf(t, workspaceDirs))) {
          if (!selected.has(t)) addedSurgical += 1;
          selected.add(t);
        }
      }
      if (addedSurgical > 0 || selected.size > 0) {
        scope = "surgical_package";
        widenedReason = doubts.some((d) => d.kind === "dynamic_import") ? "dynamic_import" : "low_coverage";
      } else if (allTests.length > 0 && workspaceDirs.length <= 1) {
        scope = "full_suite";
        widenedReason = "low_coverage";
        for (const t of allTests) selected.add(t);
      }
    }
  }

  const finalSelected = [...selected].sort();
  const total = allTests.length;
  const ratio = total > 0 ? Math.round((finalSelected.length / total) * 1000) / 1000 : 0;
  const commands = buildTestCommands(paths.root, finalSelected, scope);

  const result: SelectTestsResult = {
    mode,
    scope,
    selected: finalSelected,
    total_tests: total,
    selection_ratio: ratio,
    widened_reason: widenedReason,
    doubts,
    commands,
    hint: "",
  };
  result.hint = formatSelectiveTestsHint(result);
  return result;
}
