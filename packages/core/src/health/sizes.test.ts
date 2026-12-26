import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import type { Group } from "../overlay/types.js";
import { type CodePlumbPaths, resolvePaths } from "../paths/index.js";
import { countLines } from "../rules/size.js";
import { openStore, type Store } from "../store/index.js";
import { computeFileSizes, scopeKey, sizeLimitOfCheckout } from "./sizes.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** `n` lines of source, each a one-line exported constant, ending in a newline. */
const lines = (n: number, tag: string): string =>
  `${Array.from({ length: n }, (_, i) => `export const ${tag}${i} = ${i};`).join("\n")}\n`;

const G: Group = { id: "area-lib", name: "Lib", selectors: [{ type: "glob", glob: "lib/**" }], mayUse: null };

function makeRepo(files: Record<string, string>): { dir: string; paths: CodePlumbPaths } {
  const parent = mkdtempSync(join(tmpdir(), "codeplumb-sizes-"));
  const data = mkdtempSync(join(tmpdir(), "codeplumb-sizes-data-"));
  dirs.push(parent, data);
  const dir = join(parent, "synth");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "synth" }));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["add", "-A"], { cwd: dir });
  return { dir, paths: resolvePaths(dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data }) };
}

function withStore<T>(paths: CodePlumbPaths, fn: (s: Store) => T): T {
  const s = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    return fn(s);
  } finally {
    s.close();
  }
}

const REPO_KEY = (repo: string): string => scopeKey({ kind: "repo", id: repo });

describe("file sizes: the indexer records lines", () => {
  it("writes the size check's line count for every file it reads, and nothing else changes", async () => {
    const big = lines(700, "big");
    const { paths } = makeRepo({
      "src/big.ts": big,
      "src/small.ts": lines(50, "small"),
      "src/crlf.ts": "export const a = 1;\r\nexport const b = 2;\r\n",
    });
    await indexRepo(paths, { layer: "main" });
    withStore(paths, (s) => {
      const by = new Map(s.effectiveFiles().map((f) => [f.path, f.lines]));
      expect(by.get("src/big.ts")).toBe(countLines(big));
      expect(by.get("src/big.ts")).toBe(700);
      expect(by.get("src/small.ts")).toBe(50);
      expect(by.get("src/crlf.ts")).toBe(2);
    });
  });

  it("repository scope: a 700-line and a 50-line file give large_files 1 and max_file_lines 700", async () => {
    const { paths } = makeRepo({ "src/big.ts": lines(700, "big"), "src/small.ts": lines(50, "small") });
    await indexRepo(paths, { layer: "main" });
    withStore(paths, (s) => {
      const m = computeFileSizes(s, [], { repo: paths.repo, maxLines: 600 }).get(REPO_KEY(paths.repo));
      expect(m).toEqual({ large_files: 1, max_file_lines: 700 });
    });
  });

  it("a scope with a counted file that has no recorded line count has no entry, until it is indexed again", async () => {
    const { dir, paths } = makeRepo({
      "src/big.ts": lines(700, "big"),
      "src/small.ts": lines(50, "small"),
      "lib/other.ts": lines(10, "other"),
    });
    await indexRepo(paths, { layer: "main" });
    const sizes = (s: Store) => computeFileSizes(s, [G], { repo: paths.repo, maxLines: 600 });
    // One file with no count: the repo scope and its workspace send nothing, not zeros and not a partial number.
    withStore(paths, (s) => s.db.prepare("UPDATE files SET lines = NULL WHERE path = 'src/small.ts'").run());
    withStore(paths, (s) => {
      const m = sizes(s);
      expect(m.has(REPO_KEY(paths.repo))).toBe(false);
      expect([...m.keys()].some((k) => k.startsWith("workspace\n"))).toBe(false);
      // The group of the file that has its count is complete.
      expect(m.get(scopeKey({ kind: "group", id: "area-lib" }))).toEqual({
        large_files: 0,
        max_file_lines: 10,
      });
    });
    // An edit and a new index of the file give it a count again.
    writeFileSync(join(dir, "src/small.ts"), lines(60, "small"));
    await indexRepo(paths, { layer: "main", files: ["src/small.ts"] });
    withStore(paths, (s) => {
      expect(sizes(s).get(REPO_KEY(paths.repo))).toEqual({ large_files: 1, max_file_lines: 700 });
    });
    writeFileSync(join(dir, "src/big.ts"), lines(701, "big"));
    await indexRepo(paths, { layer: "main", files: ["src/big.ts"] });
    withStore(paths, (s) => {
      expect(sizes(s).get(REPO_KEY(paths.repo))).toEqual({ large_files: 1, max_file_lines: 701 });
    });
  });

  it("a manifest or another file with no recognized language neither counts nor makes a scope incomplete", async () => {
    const { paths } = makeRepo({ "src/a.ts": lines(20, "a") });
    await indexRepo(paths, { layer: "main" });
    withStore(paths, (s) => {
      for (const [path, n] of [
        ["package.json", undefined],
        ["pom.xml", undefined],
        ["Cargo.toml", 700],
      ] as const) {
        s.replaceFile(
          "main",
          {
            id: `file:${paths.repo}:${path}`,
            path,
            lang: "typescript",
            workspaceId: null,
            contentHash: path,
            mtimeMs: 0,
            deleted: false,
            ...(n === undefined ? {} : { lines: n }),
          },
          [],
          [],
        );
      }
      expect(computeFileSizes(s, [], { repo: paths.repo, maxLines: 600 }).get(REPO_KEY(paths.repo))).toEqual({
        large_files: 0,
        max_file_lines: 20,
      });
      // A source file with no count still takes both keys away.
      s.db.prepare("UPDATE files SET lines = NULL WHERE path = 'src/a.ts'").run();
      expect(computeFileSizes(s, [], { repo: paths.repo, maxLines: 600 }).has(REPO_KEY(paths.repo))).toBe(
        false,
      );
    });
  });

  it("a test file with no line count does not make its scope incomplete", async () => {
    const { paths } = makeRepo({ "src/a.ts": lines(20, "a"), "src/a.test.ts": lines(20, "t") });
    await indexRepo(paths, { layer: "main" });
    withStore(paths, (s) => s.db.prepare("UPDATE files SET lines = NULL WHERE path = 'src/a.test.ts'").run());
    withStore(paths, (s) => {
      expect(computeFileSizes(s, [], { repo: paths.repo, maxLines: 600 }).get(REPO_KEY(paths.repo))).toEqual({
        large_files: 0,
        max_file_lines: 20,
      });
    });
  });

  it("leaves out test and generated files, counts the largest file under the limit, and splits by workspace and group", async () => {
    const { paths } = makeRepo({
      "lib/a.ts": lines(300, "a"),
      "lib/a.test.ts": lines(900, "t"),
      "lib/gen/__generated__/x.ts": lines(900, "g"),
      "lib/b.ts": lines(650, "b"),
      "app/c.ts": lines(120, "c"),
    });
    await indexRepo(paths, { layer: "main" });
    withStore(paths, (s) => {
      const sizes = computeFileSizes(s, [G], { repo: paths.repo, maxLines: 600 });
      expect(sizes.get(REPO_KEY(paths.repo))).toEqual({ large_files: 1, max_file_lines: 650 });
      expect(sizes.get(scopeKey({ kind: "group", id: "area-lib" }))).toEqual({
        large_files: 1,
        max_file_lines: 650,
      });
      // No file over the limit: max_file_lines is still the largest counted file, not 0.
      const high = computeFileSizes(s, [G], { repo: paths.repo, maxLines: 1000 });
      expect(high.get(REPO_KEY(paths.repo))).toEqual({ large_files: 0, max_file_lines: 650 });
      // A scope with no counted file is 0 and 0.
      const none = computeFileSizes(
        s,
        [{ ...G, id: "nothing", selectors: [{ type: "glob", glob: "zzz/**" }] }],
        {
          repo: paths.repo,
          maxLines: 600,
        },
      );
      expect(none.get(scopeKey({ kind: "group", id: "nothing" }))).toEqual({
        large_files: 0,
        max_file_lines: 0,
      });
      expect([...sizes.keys()].filter((k) => k.startsWith("workspace\n")).length).toBeGreaterThan(0);
    });
  });

  it("the limit is the rules file's size.maxLines (default 600), whether or not checks.size is on", async () => {
    const { dir } = makeRepo({});
    expect(sizeLimitOfCheckout(dir).maxLines).toBe(600); // no rules file
    mkdirSync(join(dir, ".codeplumb"), { recursive: true });
    writeFileSync(
      join(dir, ".codeplumb/rules.json"),
      JSON.stringify({ version: 2, groups: [], size: { maxLines: 200 } }),
    );
    // `checks.size` is not set: the limit still comes from the file.
    expect(sizeLimitOfCheckout(dir).maxLines).toBe(200);
  });
});
