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
  return { c, shards: planGo(c, goos, { goos: "darwin", goarch: "arm64", host: true }) };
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

  describe("files the host build excludes", () => {
    const files = {
      "go.mod": mod,
      "a.go": "package m\n",
      "sys/sys_unix.go": "//go:build unix\n\npackage sys\n",
      "sys/sys_windows.go": "package sys\n",
      "sys/notify_linux.go": "package sys\n",
      "it/it_test.go": "//go:build integration && !race\n\npackage it\n",
      "gen/gen.go": "//go:build ignore\n\npackage main\n",
      "old/old.go": "// +build linux,amd64 freebsd\n\npackage old\n",
    };

    it("adds one pass per operating system or tag set, over only the packages that hold such files", () => {
      const { c, shards } = plan(files);
      expect(shards).toEqual([
        { id: "main", cwd: c.root, args: ["index", "--output", c.out("main")], files: 7 },
        {
          id: "main-linux",
          cwd: c.root,
          args: ["index", "--output", c.out("main-linux"), "./sys"],
          env: { GOOS: "linux" },
          files: 3,
        },
        {
          id: "main-linux-amd64",
          cwd: c.root,
          args: ["index", "--output", c.out("main-linux-amd64"), "./old"],
          env: { GOOS: "linux", GOARCH: "amd64" },
          files: 1,
        },
        {
          id: "main-tags",
          cwd: c.root,
          args: ["index", "--output", c.out("main-tags"), "./it"],
          env: { GOFLAGS: expect.stringMatching(/(^| )-tags=integration$/) },
          files: 1,
        },
        {
          id: "main-windows",
          cwd: c.root,
          args: ["index", "--output", c.out("main-windows"), "./sys"],
          env: { GOOS: "windows" },
          files: 3,
        },
      ]);
    });

    it("adds no pass for an operating system a precise.goos pass already builds", () => {
      const { shards } = plan(files, ["windows", "linux"]);
      // `linux,amd64` still needs its own pass: the precise.goos passes keep the host architecture.
      expect(shards.map((s) => s.id)).toEqual([
        "main",
        "main-windows",
        "main-linux",
        "main-linux-amd64",
        "main-tags",
      ]);
    });

    it("gives a nested module's pass its module root and package paths relative to it", () => {
      const { c, shards } = plan({
        "go.mod": mod,
        "a.go": "package m\n",
        "tools/go.mod": mod,
        "tools/internal/tools.go": "//go:build tools\n\npackage tools\n",
      });
      expect(shards.at(-1)).toEqual({
        id: "tools-tags",
        cwd: c.root,
        args: ["index", "--module-root", "tools", "--output", c.out("tools-tags"), "./internal"],
        env: { GOFLAGS: expect.stringMatching(/(^| )-tags=tools$/) },
        files: 1,
      });
    });
  });

  it("leaves out the go.mod of a project template, and runs no other pass for it", () => {
    const { shards } = plan(
      {
        "go.mod": "module example.com/a\n",
        "main.go": "package main\n",
        "tpl/api/go.mod": "module {{projectName}}/api\n\ngo 1.26\n",
        "tpl/api/main.go": "package main\n",
        "tpl/api/x_windows.go": "package main\n",
      },
      ["linux"],
    );
    expect(shards.filter((s) => s.id.startsWith("tpl")).map((s) => [s.id, s.skip])).toEqual([
      ["tpl-api", "tpl/api/go.mod is a template: its module path is not a Go module path"],
    ]);
    expect(shards.find((s) => s.id === "root")?.skip).toBeUndefined();
  });
});
