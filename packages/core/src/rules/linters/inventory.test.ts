import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LinterEntry, linterInventory } from "./inventory.js";

const calls: string[][] = [];
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const record = <F>(fn: F): F =>
    ((command: unknown, argv: unknown, ...rest: unknown[]) => {
      calls.push([String(command), ...(Array.isArray(argv) ? argv.map(String) : [])]);
      return (fn as (...args: unknown[]) => unknown)(command, argv, ...rest);
    }) as F;
  return {
    ...real,
    spawn: record(real.spawn),
    spawnSync: record(real.spawnSync),
    exec: record(real.exec),
    execSync: record(real.execSync),
    execFile: record(real.execFile),
    execFileSync: record(real.execFileSync),
    fork: record(real.fork),
  };
});

let tmp: string;
let root: string;
let home: string;
let pathDir: string;
let ranMarker: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-linters-")));
  root = path.join(tmp, "repo");
  home = path.join(tmp, "home");
  pathDir = path.join(tmp, "bin");
  ranMarker = path.join(tmp, "ran");
  for (const d of [root, home, pathDir]) fs.mkdirSync(d);
  execFileSync("git", ["init", "-q"], { cwd: root });
  // `git` has to stay findable, as the inventory lists files with it; no linter of this machine may be.
  const git = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((d) => path.join(d, "git"))
    .find((f) => fs.existsSync(f)) as string;
  fs.symlinkSync(git, path.join(pathDir, "git"));
  vi.stubEnv("PATH", pathDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(rel: string, text = ""): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

/** A fake linter: running it would leave a marker. */
function fake(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n: > '${ranMarker}'\n`, { mode: 0o755 });
  return file;
}

const track = (...paths: string[]): void => {
  execFileSync("git", ["add", "-f", "--", ...(paths.length > 0 ? paths : ["."])], { cwd: root });
};

const env = (): NodeJS.ProcessEnv => ({ HOME: home, PATH: pathDir });
const inventory = () => linterInventory(root, { env: env() });
const only = (tool: string): LinterEntry | undefined => inventory().linters.find((l) => l.tool === tool);

describe("linterInventory", () => {
  it.each([
    ["TypeScript", { "src/a.ts": "", ".eslintrc.json": "{}" }, "eslint", "typescript", ".eslintrc.json"],
    ["JavaScript", { "src/a.js": "", "biome.json": "{}" }, "biome", "typescript", "biome.json"],
    ["TSX", { "src/a.tsx": "", ".oxlintrc.json": "{}" }, "oxlint", "typescript", ".oxlintrc.json"],
    ["Go", { "main.go": "package main\n", ".golangci.yml": "" }, "golangci-lint", "go", ".golangci.yml"],
    [
      "Java with Checkstyle",
      { "A.java": "", "pom.xml": "<plugin><artifactId>maven-checkstyle-plugin</artifactId></plugin>" },
      "checkstyle",
      "java",
      "pom.xml",
    ],
    [
      "Java with PMD",
      { "A.java": "", "build.gradle.kts": "plugins {\n  java\n  pmd\n}\n" },
      "pmd",
      "java",
      "build.gradle.kts",
    ],
    [
      "Python",
      { "a.py": "", "pyproject.toml": "[tool.ruff.lint]\nselect = []\n" },
      "ruff",
      "python",
      "pyproject.toml",
    ],
    [
      "C#",
      { "A.cs": "", "A.csproj": '<Project><PackageReference Include="StyleCop.Analyzers" /></Project>' },
      "dotnet-analyzers",
      "csharp",
      "A.csproj",
    ],
    [
      "C# with .editorconfig",
      { "A.cs": "", ".editorconfig": "[*.cs]\ndotnet_diagnostic.CA1000.severity = error\n" },
      "dotnet-analyzers",
      "csharp",
      ".editorconfig",
    ],
    [
      "Rust",
      { "src/lib.rs": "", "Cargo.toml": '[lints.clippy]\nall = "warn"\n' },
      "clippy",
      "rust",
      "Cargo.toml",
    ],
    [
      "Clojure",
      { "a.clj": "", ".clj-kondo/config.edn": "{}" },
      "clj-kondo",
      "clojure",
      ".clj-kondo/config.edn",
    ],
  ])("finds the linter of a %s repo", (_name, files, tool, lang, config) => {
    for (const [rel, text] of Object.entries(files)) write(rel, text as string);
    track();
    expect(inventory()).toEqual({
      languages: [{ lang, files: 1 }],
      linters: [{ tool, langs: [lang], config: [config], declared: true, runnable: false }],
    });
  });

  it.each([
    ["package.json", '{ "devDependencies": { "eslint": "^9.0.0" } }', "eslint"],
    ["package.json", '{ "dependencies": { "@biomejs/biome": "2.0.0" } }', "biome"],
    ["pyproject.toml", '[project]\ndependencies = [\n  "ruff>=0.6",\n]\n', "ruff"],
    ["pyproject.toml", '[dependency-groups]\ndev = ["ruff"]\n', "ruff"],
    ["pyproject.toml", '[tool.poetry.group.dev.dependencies]\nruff = "^0.6"\n', "ruff"],
    ["pyproject.toml", '[project]\ndependencies = [\n  "ruff==0.6.0",\n]\n', "ruff"],
    ["pyproject.toml", '[project]\ndependencies = [\n  "x",\n  "ruff==0.6.0",\n]\n', "ruff"],
    ["pyproject.toml", '[project]\ndependencies = [\n  "x[a]>=1",\n  "ruff==0.6.0",\n]\n', "ruff"],
    [
      "pyproject.toml",
      `[project]\ndependencies = [\n  "x; python_version >= '3'",\n  "ruff==0.6.0",\n]\n`,
      "ruff",
    ],
    ["pyproject.toml", '[project]\ndependencies = ["Ruff>=0.6"]\n', "ruff"],
    ["pyproject.toml", '[tool.poetry.dependencies]\nRuff = "^0.6"\n', "ruff"],
    ["go.mod", "module x\n\ntool github.com/golangci/golangci-lint/v2/cmd/golangci-lint\n", "golangci-lint"],
    ["deps.edn", '{:deps {clj-kondo/clj-kondo {:mvn/version "1"}}}', "clj-kondo"],
  ])("reads a declaration in %s", (file, text, tool) => {
    write(file, text);
    track();
    expect(only(tool)).toEqual({
      tool,
      langs: expect.any(Array),
      config: [],
      declared: true,
      runnable: false,
    });
  });

  it("takes eslintConfig in package.json as config", () => {
    write("package.json", '{ "eslintConfig": {} }');
    track();
    expect(only("eslint")).toMatchObject({ config: ["package.json"], declared: true });
  });

  it("ignores comments, look-alike names and a disabled analyzer", () => {
    write(
      "pyproject.toml",
      '[project]\nkeywords = ["ruff"]\ndependencies = ["ruff-lsp"] # "ruff"\n# [tool.ruff]\n',
    );
    write("Cargo.toml", "# [lints.clippy]\n[lints.rust]\n");
    write("pom.xml", "<!-- <artifactId>maven-pmd-plugin</artifactId> -->");
    write("build.gradle", "// id 'checkstyle'\n");
    write("A.csproj", "<EnableNETAnalyzers>false</EnableNETAnalyzers>");
    write("package.json", "{ not json");
    write("go.mod", "// github.com/golangci/golangci-lint\n");
    track();
    expect(inventory().linters).toEqual([]);
  });

  it.each(["/*\nid 'checkstyle'\n*/\n", "plugins {\n  /* off\n  pmd\n  */\n}\n"])(
    "ignores a plugin in a Gradle block comment: %j",
    (text) => {
      write("build.gradle", text);
      track();
      expect(inventory().linters).toEqual([]);
    },
  );

  it("does not take a glob or a line comment for the start of a Gradle block comment", () => {
    write("build.gradle", "exclude \"**/*.java\" // not /* this\nid 'checkstyle'\n");
    track();
    expect(only("checkstyle")).toMatchObject({ declared: true });
  });

  it("returns the languages of a repo with no linter", () => {
    write("a.ts");
    write("b.js");
    write("c.py");
    write("node_modules/x/index.js");
    write("notes.txt");
    expect(inventory()).toEqual({
      languages: [
        { lang: "python", files: 1 },
        { lang: "typescript", files: 2 },
      ],
      linters: [],
    });
  });

  it("lists each config of a monorepo once, sorted, and reads tracked files only", () => {
    write("packages/b/eslint.config.js");
    write("packages/a/eslint.config.js");
    write("packages/a/package.json", '{ "devDependencies": { "eslint": "9" }, "eslintConfig": {} }');
    write("eslint.config.js");
    write("node_modules/dep/.eslintrc.json", "{}");
    track();
    write("untracked/eslint.config.js");
    expect(only("eslint")?.config).toEqual([
      "eslint.config.js",
      "packages/a/eslint.config.js",
      "packages/a/package.json",
      "packages/b/eslint.config.js",
    ]);
  });

  it("skips a file that is too large or linked out of the repo", () => {
    write("package.json", `{ "devDependencies": { "eslint": "9" }, "x": "${"a".repeat(256 * 1024)}" }`);
    const outside = path.join(tmp, "biome.json");
    fs.writeFileSync(outside, "{}");
    fs.symlinkSync(outside, path.join(root, "biome.json"));
    track();
    expect(inventory().linters).toEqual([]);
  });

  it("takes the nearest local binary before PATH", () => {
    write("packages/a/eslint.config.js");
    track();
    fake(path.join(root, "packages/a/node_modules/.bin"), "eslint");
    fake(pathDir, "eslint");
    expect(only("eslint")).toMatchObject({ binary: "packages/a/node_modules/.bin/eslint", runnable: true });
  });

  it("finds a .venv binary and an unused tool on PATH", () => {
    write("ruff.toml");
    track();
    fake(path.join(root, ".venv/bin"), "ruff");
    const clippy = fake(pathDir, "cargo-clippy");
    expect(only("ruff")).toMatchObject({ binary: ".venv/bin/ruff", runnable: true });
    expect(only("clippy")).toEqual({
      tool: "clippy",
      langs: ["rust"],
      config: [],
      declared: false,
      binary: clippy,
      runnable: true,
    });
  });

  it("never marks a detect-only tool as runnable", () => {
    const binary = fake(pathDir, "pmd");
    expect(only("pmd")).toMatchObject({ binary, runnable: false, declared: false });
  });

  it("ignores a binary that git tracks, directly or through a link", () => {
    write("eslint.config.js");
    write("biome.json", "{}");
    write("ruff.toml");
    fake(path.join(root, "node_modules/.bin"), "eslint");
    fake(path.join(root, "tools"), "biome");
    fs.symlinkSync("../../tools/biome", path.join(root, "node_modules/.bin/biome"));
    fake(path.join(root, "committed-env/bin"), "ruff");
    fs.symlinkSync("committed-env", path.join(root, ".venv"));
    track("eslint.config.js", "biome.json", "ruff.toml", "node_modules/.bin/eslint", "tools", ".venv");
    for (const tool of ["eslint", "biome", "ruff"]) {
      expect(only(tool)).toBeDefined();
      expect(only(tool)).not.toHaveProperty("binary");
    }
  });

  /** Whether this disk opens `node_moduleſ` as `node_modules`, as APFS does. */
  const folds = (): boolean => {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-fold-"));
    try {
      fs.mkdirSync(path.join(probe, "s"));
      return fs.existsSync(path.join(probe, "\u017f"));
    } finally {
      fs.rmSync(probe, { recursive: true, force: true });
    }
  };

  /** Records `rel` in the index under exactly that name, whatever the disk calls the directory. */
  const trackAs = (rel: string): void => {
    const run = (args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const hash = run(["hash-object", "-w", "--", rel]);
    run(["update-index", "--add", "--cacheinfo", `100755,${hash},${rel}`]);
  };

  it.runIf(folds()).each([
    ["a directory the checkout made", false],
    ["a directory that was already there", true],
  ])("ignores a committed binary in %s whose name folds to node_modules", (_name, existed) => {
    write("eslint.config.js");
    track();
    if (existed) fs.mkdirSync(path.join(root, "node_modules"));
    fake(path.join(root, "node_module\u017f/.bin"), "eslint");
    trackAs("node_module\u017f/.bin/eslint");
    expect(only("eslint")).toMatchObject({ runnable: false });
    expect(only("eslint")).not.toHaveProperty("binary");
  });

  it("ignores a tracked binary that PATH points at, and a relative PATH entry", () => {
    write("eslint.config.js");
    fake(path.join(root, "bin"), "eslint");
    track();
    fake(path.join(root, "local"), "eslint");
    const searched = [
      path.join(root, "bin"),
      path.relative(process.cwd(), path.join(root, "local")),
      pathDir,
    ];
    const result = linterInventory(root, { env: { HOME: home, PATH: searched.join(path.delimiter) } });
    expect(result.linters).toHaveLength(1);
    expect(result.linters[0]).not.toHaveProperty("binary");
  });

  it.each([
    [{ "package.json": '{ "packageManager": "yarn@4.0.0" }', "pnpm-lock.yaml": "" }, "yarn"],
    [{ "pnpm-lock.yaml": "" }, "pnpm"],
    [{ "bun.lock": "" }, "bun"],
    [{ "package-lock.json": "{}" }, "npm"],
  ])("names the package manager of %j", (files, manager) => {
    for (const [rel, text] of Object.entries(files)) write(rel, text);
    track();
    expect(inventory().packageManager).toBe(manager);
  });

  it("never throws, and trusts no local binary outside a repository", () => {
    expect(linterInventory(path.join(tmp, "missing"), { env: env() })).toEqual({
      languages: [],
      linters: [],
    });
    write("eslint.config.js");
    fs.rmSync(path.join(root, ".git"), { recursive: true });
    fake(path.join(root, "node_modules/.bin"), "eslint");
    expect(inventory()).toEqual({ languages: [], linters: [] });
  });

  it("returns equal JSON twice and starts nothing but git ls-files", () => {
    write("a.ts");
    write("package.json", '{ "packageManager": "pnpm@10.0.0", "devDependencies": { "eslint": "9" } }');
    write("Cargo.toml", "[workspace.lints.clippy]\n");
    track();
    const eslint = fake(path.join(root, "node_modules/.bin"), "eslint");
    for (const bin of ["cargo", "cargo-clippy", "npm", "pnpm", "ruff"]) fake(pathDir, bin);
    calls.length = 0;
    const first = JSON.stringify(inventory());
    expect(JSON.stringify(inventory())).toBe(first);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.slice(0, 2)).toEqual(["git", "ls-files"]);
    expect(fs.existsSync(ranMarker)).toBe(false);
    // The marker does work: running a fake leaves it.
    spawnSync(eslint);
    expect(fs.existsSync(ranMarker)).toBe(true);
  });
});
