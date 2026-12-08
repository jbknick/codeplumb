import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planCsharp } from "./plan-csharp.js";
import type { PlanContext } from "./run.js";

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A tree of the given files (path to text). */
function plan(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "codeplumb-plan-csharp-"));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const tmpDir = join(root, ".csharp.tmp");
  const c: PlanContext = {
    root,
    repo: "r",
    dataDir: root,
    files: Object.keys(files).filter((f) => f.endsWith(".cs")),
    packages: [],
    config: { timeoutMs: 1, concurrency: 1 },
    tmpDir,
    out: (id) => join(tmpDir, id, "csharp.scip"),
  };
  return { c, shards: planCsharp(c) };
}

const slnx = (...paths: string[]) =>
  `<Solution>\n${paths.map((p) => `  <Project Path="${p}" />`).join("\n")}\n</Solution>`;
const sln = (...paths: string[]) =>
  paths
    .map((p, i) => `Project("{FAE04EC0}") = "P${i}", "${p.replace(/\//g, "\\")}", "{G${i}}"\nEndProject`)
    .join("\n");

describe("planCsharp", () => {
  it("is today's single shard for one solution at the repo root", () => {
    const { c, shards } = plan({ "A.slnx": slnx("src/A/A.csproj"), "src/A/A.csproj": "", "src/A/X.cs": "" });
    expect(shards).toEqual([
      { id: "main", cwd: c.root, args: ["index", "--output", c.out("main")], files: 1 },
    ]);
  });

  it("is a single path-named shard for no solution and one project outside the repo root", () => {
    const { c, shards } = plan({ "src/A/A.csproj": "", "src/A/X.cs": "" });
    expect(shards).toEqual([
      {
        id: "src-a-a",
        cwd: c.root,
        args: ["index", "src/A/A.csproj", "--output", c.out("src-a-a")],
        files: 1,
      },
    ]);
  });

  it("is a single shard when no solution or project exists", () => {
    const { shards } = plan({ "X.cs": "" });
    expect(shards.map((s) => s.id)).toEqual(["main"]);
  });

  it("makes one shard per solution, rooted at the repo, with the solution as an argument", () => {
    const { c, shards } = plan({
      "Clean.Architecture.slnx": slnx("src/Core/Core.csproj"),
      "MinimalClean/Minimal.slnx": slnx("MinimalClean/src/M/M.csproj"),
      "sample/Sample.sln": sln("src/S/S.csproj"),
      "src/Core/Core.csproj": "",
      "src/Core/A.cs": "",
      "src/Core/B.cs": "",
      "MinimalClean/MinimalClean/src/M/M.csproj": "",
      "MinimalClean/MinimalClean/src/M/D.cs": "",
      "sample/src/S/S.csproj": "",
      "sample/src/S/C.cs": "",
    });
    expect(shards.map((s) => s.id)).toEqual(["clean-architecture", "minimalclean-minimal", "sample-sample"]);
    expect(shards.map((s) => s.args.slice(0, 2))).toEqual([
      ["index", "Clean.Architecture.slnx"],
      ["index", "MinimalClean/Minimal.slnx"],
      ["index", "sample/Sample.sln"],
    ]);
    expect(shards.every((s) => s.cwd === c.root)).toBe(true);
    expect(shards[0]?.args.at(-1)).toBe(c.out("clean-architecture"));
    expect(shards.map((s) => s.files)).toEqual([2, 1, 1]);
  });

  it("gives a project no solution lists a shard of its own", () => {
    const { shards } = plan({
      "A.slnx": slnx("src/A/A.csproj"),
      "src/A/A.csproj": "",
      "src/A/X.cs": "",
      "tools/T/T.csproj": "",
      "tools/T/Y.cs": "",
    });
    expect(shards.map((s) => [s.id, s.args[1], s.files])).toEqual([
      ["a", "A.slnx", 1],
      ["tools-t-t", "tools/T/T.csproj", 1],
    ]);
  });

  it("keeps ids unique when two targets share a name", () => {
    const { shards } = plan({
      "a/App.csproj": "",
      "a/X.cs": "",
      "b/App.csproj": "",
      "b/Y.cs": "",
    });
    expect(new Set(shards.map((s) => s.id)).size).toBe(2);
    for (const s of shards) expect(s.id).toMatch(/^[a-z0-9-]+$/);
  });
});
