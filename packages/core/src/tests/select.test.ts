import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { heal } from "../heal/index.js";
import { resolvePaths } from "../paths/index.js";
import { reviewWorkingTree } from "../review/diff.js";
import { openStore } from "../store/index.js";
import { auditSelectiveTests } from "./audit.js";
import { buildTestCommands, isRunnableTestFile, selectTests, shQuote } from "./select.js";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeMonorepo(files: Record<string, string>) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-tests-sel-"));
  tmpDirs.push(parent);
  const dir = path.join(parent, "repo");
  const data = path.join(parent, "data");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const env = { ...process.env, HOME: path.join(data, "home"), CLAUDE_PLUGIN_DATA: data };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const write = (rel: string, content: string) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  for (const [rel, content] of Object.entries(files)) write(rel, content);
  git("add", "-A");
  git("commit", "-m", "init");
  const paths = resolvePaths(dir, env);
  return { dir, paths, write, git };
}

describe("shQuote", () => {
  it("safely single-quotes special characters and injection attempts", () => {
    expect(shQuote("src/a.test.ts")).toBe("'src/a.test.ts'");
    expect(shQuote("src/it's here.test.ts")).toBe("'src/it'\\''s here.test.ts'");
    expect(shQuote("src/$(rm -rf /);`id`.test.ts")).toBe("'src/$(rm -rf /);`id`.test.ts'");
    expect(shQuote("a\nb.test.ts")).toBe("'a\nb.test.ts'");
  });
});

describe("isRunnableTestFile", () => {
  it("recognizes test files across supported languages", () => {
    expect(isRunnableTestFile("src/foo.test.ts")).toBe(true);
    expect(isRunnableTestFile("src/foo.spec.mjs")).toBe(true);
    expect(isRunnableTestFile("src/__tests__/foo.ts")).toBe(true);
    expect(isRunnableTestFile("pkg/foo_test.go")).toBe(true);
    expect(isRunnableTestFile("app/test_foo.py")).toBe(true);
    expect(isRunnableTestFile("app/foo_test.py")).toBe(true);
    expect(isRunnableTestFile("src/FooTest.java")).toBe(true);
    expect(isRunnableTestFile("src/FooTests.cs")).toBe(true);
    expect(isRunnableTestFile("crates/core/tests/integration.rs")).toBe(true);
    expect(isRunnableTestFile("src/foo.ts")).toBe(false);
    expect(isRunnableTestFile("app/foo.py")).toBe(false);
  });
});

describe("buildTestCommands", () => {
  it("emits shell-quoted commands grouped by runner", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-tests-cmd-"));
    tmpDirs.push(parent);
    fs.writeFileSync(
      path.join(parent, "package.json"),
      JSON.stringify({ name: "x", devDependencies: { vitest: "2.0.0" } }),
    );
    const cmds = buildTestCommands(
      parent,
      ["src/a'b.test.ts", "py/test_one.py", "pkg/sub/a_test.go", "crates/a/tests/t.rs", "net/ATests.cs"],
      "targeted",
    );
    expect(cmds.map((c) => c.runner)).toEqual(["vitest", "pytest", "go", "cargo", "dotnet"]);
    expect(cmds[0]?.command).toBe("pnpm vitest run 'src/a'\\''b.test.ts'");
    expect(cmds[1]?.command).toBe("pytest 'py/test_one.py'");
    expect(cmds[2]?.command).toBe("go test './pkg/sub'");
    expect(cmds[3]?.command).toBe("cargo test");
    expect(cmds[4]?.command).toBe("dotnet test");
  });

  it("uses full-suite commands when scope is full_suite", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-tests-full-"));
    tmpDirs.push(parent);
    fs.writeFileSync(
      path.join(parent, "package.json"),
      JSON.stringify({ name: "x", devDependencies: { jest: "29.0.0" } }),
    );
    const cmds = buildTestCommands(
      parent,
      ["src/a.test.ts", "py/test_one.py", "pkg/a_test.go"],
      "full_suite",
    );
    expect(cmds[0]?.command).toBe("npx jest");
    expect(cmds[1]?.command).toBe("pytest");
    expect(cmds[2]?.command).toBe("go test ./...");
  });
});

describe("buildTestCommands in a monorepo whose root names no runner", () => {
  const files = {
    "package.json": JSON.stringify({ name: "mono", scripts: { test: "turbo test" } }),
    "server/package.json": JSON.stringify({
      scripts: { test: "vitest --config test/vitest.config.mjs" },
      devDependencies: { vitest: "5" },
    }),
    "server/src/a.spec.ts": 'import { it } from "vitest";\n',
    "web/package.json": JSON.stringify({ devDependencies: { vitest: "5", "@playwright/test": "1" } }),
    "web/src/b.test.ts": 'import { it } from "vitest";\n',
    "web/e2e/c.spec.ts": 'import { test } from "@playwright/test";\n',
    "e2e/package.json": JSON.stringify({ devDependencies: { "@playwright/test": "1" } }),
    "e2e/d.spec.ts": 'import { test } from "./fixtures";\n',
    "tools/e.test.js": "",
  };
  const tests = [
    "server/src/a.spec.ts",
    "web/src/b.test.ts",
    "web/e2e/c.spec.ts",
    "e2e/d.spec.ts",
    "tools/e.test.js",
  ];

  it("runs each file with the runner of its package, in that package's folder", () => {
    const { dir } = makeMonorepo(files);
    expect(buildTestCommands(dir, tests, "targeted").map((c) => c.command)).toEqual([
      "node --test 'tools/e.test.js'",
      "(cd 'e2e' && npx playwright test 'd.spec.ts')",
      "(cd 'server' && npx vitest run --config 'test/vitest.config.mjs' 'src/a.spec.ts')",
      "(cd 'web' && npx playwright test 'e2e/c.spec.ts')",
      "(cd 'web' && npx vitest run 'src/b.test.ts')",
    ]);
  });

  it("reads the test script of a package with neither Vitest nor Jest, and never invents a runner", () => {
    const pkg = (test: string, deps = {}) => JSON.stringify({ scripts: { test }, devDependencies: deps });
    // The root has no package.json, like a C# repo with a VS Code extension in a folder.
    const { dir } = makeMonorepo({
      "bun/package.json": pkg("bun test"),
      "bun/a.test.ts": "",
      "ext/package.json": pkg("yarn run unit-test", { mocha: "11", "@vscode/test-cli": "0" }),
      "ext/src/b.test.ts": "",
      "ext/src/c.test.ts": "",
      "mocha/package.json": pkg("mocha --recursive", { mocha: "11" }),
      "mocha/d.test.js": "",
    });
    const all = ["bun/a.test.ts", "ext/src/b.test.ts", "ext/src/c.test.ts", "mocha/d.test.js"];
    expect(buildTestCommands(dir, all, "targeted").map((c) => c.command)).toEqual([
      "(cd 'bun' && bun test 'a.test.ts')",
      "(cd 'ext' && npm test)",
      "(cd 'mocha' && npx mocha 'd.test.js')",
    ]);
  });

  it("keeps the root runner when the root names one, except for Playwright tests", () => {
    const { dir } = makeMonorepo({
      ...files,
      "package.json": JSON.stringify({ name: "mono", devDependencies: { vitest: "5" } }),
    });
    expect(buildTestCommands(dir, tests.slice(0, 3), "targeted").map((c) => c.command)).toEqual([
      "pnpm vitest run 'server/src/a.spec.ts' 'web/src/b.test.ts'",
      "(cd 'web' && npx playwright test 'e2e/c.spec.ts')",
    ]);
  });
});

describe("selectTests & auditSelectiveTests", () => {
  const baseFiles = {
    "package.json": JSON.stringify({
      name: "mono",
      private: true,
      workspaces: ["packages/*"],
      devDependencies: { vitest: "2.0.0" },
    }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "packages/alpha/package.json": JSON.stringify({ name: "@mono/alpha", version: "1.0.0" }),
    "packages/alpha/src/math.ts": "export function add(a: number, b: number): number { return a + b; }\n",
    "packages/alpha/src/math.test.ts":
      'import { add } from "./math.js";\nexport const ok = add(1, 2) === 3;\n',
    "packages/alpha/src/extra.ts": "export function sub(a: number, b: number): number { return a - b; }\n",
    "packages/alpha/src/extra.test.ts":
      'import { sub } from "./extra.js";\nexport const ok = sub(2, 1) === 1;\n',
    "packages/alpha/src/dyn.ts": "export async function load(name: string) { return await import(name); }\n",
    "packages/alpha/src/dyn.test.ts":
      'import { load } from "./dyn.js";\nexport const run = () => load("./x");\n',
    "packages/beta/package.json": JSON.stringify({ name: "@mono/beta", version: "1.0.0" }),
    "packages/beta/src/util.ts": "export function id(x: string): string { return x; }\n",
    "packages/beta/src/util.test.ts": 'import { id } from "./util.js";\nexport const ok = id("a") === "a";\n',
  };

  it("selects direct sibling and transitive consumer tests in targeted mode", async () => {
    const repo = makeMonorepo(baseFiles);
    await heal(repo.paths);
    repo.write(
      "packages/alpha/src/math.ts",
      "export function add(a: number, b: number): number { return a + b + 0; }\n",
    );
    const diff = await reviewWorkingTree(repo.paths, "HEAD");
    const store = openStore(repo.paths.dbPath, {
      overlayPath: repo.paths.overlayPath,
      repo: repo.paths.repo,
    });
    try {
      const res = await selectTests(repo.paths, store, diff, { mode: "safe" });
      expect(res.scope).toBe("targeted");
      expect(res.widened_reason).toBeNull();
      expect(res.selected).toEqual(["packages/alpha/src/math.test.ts"]);
      expect(res.commands[0]?.command).toBe("pnpm vitest run 'packages/alpha/src/math.test.ts'");
      expect(res.selected).not.toContain("packages/beta/src/util.test.ts");
    } finally {
      store.close();
    }
  });

  it("widens surgically to the affected package on dynamic import without widening unrelated workspace", async () => {
    const repo = makeMonorepo(baseFiles);
    await heal(repo.paths);
    repo.write(
      "packages/alpha/src/dyn.ts",
      "export async function load(name: string) { return await import(name.trim()); }\n",
    );
    const diff = await reviewWorkingTree(repo.paths, "HEAD");
    const store = openStore(repo.paths.dbPath, {
      overlayPath: repo.paths.overlayPath,
      repo: repo.paths.repo,
    });
    try {
      const fast = await selectTests(repo.paths, store, diff, { mode: "fast" });
      expect(fast.scope).toBe("targeted");
      expect(fast.doubts.some((d) => d.kind === "dynamic_import")).toBe(true);
      expect(fast.selected).toEqual(["packages/alpha/src/dyn.test.ts"]);

      const safe = await selectTests(repo.paths, store, diff, { mode: "safe" });
      expect(safe.scope).toBe("surgical_package");
      expect(safe.widened_reason).toBe("dynamic_import");
      expect(safe.selected).toContain("packages/alpha/src/dyn.test.ts");
      expect(safe.selected).toContain("packages/alpha/src/math.test.ts");
      expect(safe.selected).toContain("packages/alpha/src/extra.test.ts");
      expect(safe.selected).not.toContain("packages/beta/src/util.test.ts");
    } finally {
      store.close();
    }
  });

  it("widens to full suite when root lockfile changes in safe mode", async () => {
    const repo = makeMonorepo(baseFiles);
    await heal(repo.paths);
    repo.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters: {}\n");
    const diff = await reviewWorkingTree(repo.paths, "HEAD");
    const store = openStore(repo.paths.dbPath, {
      overlayPath: repo.paths.overlayPath,
      repo: repo.paths.repo,
    });
    try {
      const audit = await auditSelectiveTests(repo.paths, store, diff);
      expect(audit.safe_mode.scope).toBe("full_suite");
      expect(audit.safe_mode.widened_reason).toBe("lockfile_change");
      expect(audit.safe_mode.selected).toHaveLength(audit.total_tests);
      expect(audit.safe).toBe(true);
      expect(audit.findings.some((f) => f.includes("lockfile_change"))).toBe(true);
    } finally {
      store.close();
    }
  });

  it("honors explicit coverageMap entries", async () => {
    const repo = makeMonorepo({
      ...baseFiles,
      "packages/alpha/src/orphan.ts": "export const value = 42;\n",
    });
    await heal(repo.paths);
    repo.write("packages/alpha/src/orphan.ts", "export const value = 43;\n");
    const diff = await reviewWorkingTree(repo.paths, "HEAD");
    const store = openStore(repo.paths.dbPath, {
      overlayPath: repo.paths.overlayPath,
      repo: repo.paths.repo,
    });
    try {
      const res = await selectTests(repo.paths, store, diff, {
        mode: "safe",
        coverageMap: { "packages/alpha/src/orphan.ts": ["packages/alpha/src/extra.test.ts"] },
      });
      expect(res.scope).toBe("targeted");
      expect(res.selected).toContain("packages/alpha/src/extra.test.ts");
    } finally {
      store.close();
    }
  });
});
