import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planGo } from "./plan-go.js";
import type { PlanContext } from "./run.js";

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A tree of the given files (path to text); `.go` files are the indexed ones. */
function plan(files: Record<string, string>, goos: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "codeplumb-plan-go-"));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const tmpDir = join(root, ".go.tmp");
  const c: PlanContext = {
    root,
    repo: "r",
    dataDir: root,
    files: Object.keys(files).filter((f) => f.endsWith(".go")),
    packages: [],
    config: { timeoutMs: 1, concurrency: 1 },
    tmpDir,
    out: (id) => join(tmpDir, id, "go.scip"),
  };
  return { c, shards: planGo(c, goos) };
}

const mod = "module example.com/m\n";

describe("planGo", () => {
  it("keeps today's arguments for one root module", () => {
    const { c, shards } = plan({ "go.mod": mod, "a.go": "", "pkg/b.go": "" });
    expect(shards).toEqual([
      { id: "main", cwd: c.root, args: ["index", "--output", c.out("main")], files: 2 },
    ]);
  });

  it("keeps today's arguments when no go.mod is found", () => {
    const { c, shards } = plan({ "a.go": "" });
    expect(shards.map((s) => s.args)).toEqual([["index", "--output", c.out("main")]]);
  });

  it("plans one shard per nested module with --module-root", () => {
    const { c, shards } = plan({
      "go.mod": mod,
      "a.go": "",
      "tools/go.mod": mod,
      "tools/x.go": "",
      "tools/y.go": "",
      "docs/go.mod": mod,
      "docs/z.go": "",
    });
    expect(shards).toEqual([
      { id: "root", cwd: c.root, args: ["index", "--module-root", ".", "--output", c.out("root")], files: 1 },
      {
        id: "docs",
        cwd: c.root,
        args: ["index", "--module-root", "docs", "--output", c.out("docs")],
        files: 1,
      },
      {
        id: "tools",
        cwd: c.root,
        args: ["index", "--module-root", "tools", "--output", c.out("tools")],
        files: 2,
      },
    ]);
  });

  it("plans a shard for a module that is not at the repo root", () => {
    const { shards } = plan({ "svc/go.mod": mod, "svc/a.go": "", "other/go.mod": mod, "other/b.go": "" });
    expect(shards.map((s) => s.args.slice(0, 3))).toEqual([
      ["index", "--module-root", "other"],
      ["index", "--module-root", "svc"],
    ]);
  });

  it("excludes vendor modules", () => {
    const { c, shards } = plan({
      "go.mod": mod,
      "a.go": "",
      "vendor/dep/go.mod": mod,
      "vendor/dep/d.go": "",
    });
    expect(shards).toEqual([
      { id: "main", cwd: c.root, args: ["index", "--output", c.out("main")], files: 2 },
    ]);
  });

  it("adds a GOOS shard per module after the host shards, with the env set", () => {
    const { c, shards } = plan({ "go.mod": mod, "a.go": "", "tools/go.mod": mod, "tools/x.go": "" }, [
      "linux",
      "windows",
    ]);
    expect(shards.map((s) => [s.id, s.env])).toEqual([
      ["root", undefined],
      ["tools", undefined],
      ["root-linux", { GOOS: "linux" }],
      ["tools-linux", { GOOS: "linux" }],
      ["root-windows", { GOOS: "windows" }],
      ["tools-windows", { GOOS: "windows" }],
    ]);
    expect(shards[3]?.args).toEqual(["index", "--module-root", "tools", "--output", c.out("tools-linux")]);
  });

  it("adds GOOS shards to a single module with the plain arguments", () => {
    const { c, shards } = plan({ "go.mod": mod, "a.go": "" }, ["windows", "windows"]);
    expect(shards).toEqual([
      { id: "main", cwd: c.root, args: ["index", "--output", c.out("main")], files: 1 },
      {
        id: "main-windows",
        cwd: c.root,
        args: ["index", "--output", c.out("main-windows")],
        env: { GOOS: "windows" },
        files: 1,
      },
    ]);
  });
});
