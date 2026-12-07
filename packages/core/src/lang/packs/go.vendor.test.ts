import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { dumpGraph, indexRepo } from "../../indexer.js";
import { resolvePaths } from "../../paths/index.js";
import { openStore } from "../../store/index.js";
import type { EdgeRecord, FileRecord, WorkspaceRecord } from "../../types.js";

interface MaterializedFixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../test/helpers/fixture.js";
const { materializeFixture, materializeFiles } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
  materializeFiles: (files: Record<string, string>) => Promise<MaterializedFixture>;
};

const cleanups: (() => void | Promise<void>)[] = [];
afterAll(async () => {
  for (const c of cleanups) await c();
});

async function graphOf(
  dir: string,
): Promise<{ files: string[]; workspaces: { name: string; dir: string }[]; edges: EdgeRecord[] }> {
  const data = mkdtempSync(join(tmpdir(), "codeplumb-data-"));
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const paths = resolvePaths(dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  await indexRepo(paths, { layer: "main" });
  const s = openStore(paths.dbPath);
  try {
    const g = dumpGraph(s);
    return {
      files: (g.files as FileRecord[]).map((f) => f.path),
      workspaces: (g.workspaces as WorkspaceRecord[]).map((w) => ({ name: w.name, dir: w.dir })),
      edges: g.edges as EdgeRecord[],
    };
  } finally {
    s.close();
  }
}

describe("go vendor/ and go.work on fixtures/go-basic", () => {
  it("indexes no file under vendor/ and makes both go.work use-dirs workspaces", async () => {
    const fx = await materializeFixture("go-basic");
    cleanups.push(() => fx.cleanup());
    const g = await graphOf(fx.dir);
    expect(g.files.filter((p) => p.startsWith("vendor/") || p.includes("/vendor/"))).toEqual([]);
    expect(g.files).toContain("cmd/server/main.go");
    expect(g.workspaces.map((w) => w.dir).sort()).toEqual([".", "tools"]);
  });
});

describe("go vendored calls", () => {
  it("gives a call into a vendored package no in-repo edge", async () => {
    const fx = await materializeFiles({
      "go.mod": "module example.com/m\n\ngo 1.22\n",
      "main.go": 'package main\n\nimport "example.com/dep"\n\nfunc run() int {\n\treturn dep.Vendored()\n}\n',
      "vendor/modules.txt": "# example.com/dep v1.0.0\n## explicit\nexample.com/dep\n",
      "vendor/example.com/dep/dep.go": "package dep\n\nfunc Vendored() int {\n\treturn 1\n}\n",
    });
    cleanups.push(() => fx.cleanup());
    const g = await graphOf(fx.dir);
    expect(g.files.some((p) => p.includes("vendor/"))).toBe(false);
    expect(g.edges.filter((e) => e.kind === "calls")).toEqual([]);
    expect(g.edges.some((e) => e.dst.includes("Vendored") || e.dst.includes("vendor/"))).toBe(false);
  });
});

describe("go.work with nested modules", () => {
  it("makes a use-dir with its own go.mod two levels down a workspace", async () => {
    const fx = await materializeFiles({
      "go.work": "go 1.22\n\nuse (\n\t./services/billing/api\n\t./libs/util\n)\n",
      "services/billing/api/go.mod": "module example.com/billing/api\n\ngo 1.22\n",
      "services/billing/api/main.go": "package main\n\nfunc main() {}\n",
      "libs/util/go.mod": "module example.com/util\n\ngo 1.22\n",
      "libs/util/util.go": "package util\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n",
    });
    cleanups.push(() => fx.cleanup());
    const g = await graphOf(fx.dir);
    const byDir = Object.fromEntries(g.workspaces.map((w) => [w.dir, w.name]));
    expect(byDir["services/billing/api"]).toBe("example.com/billing/api");
    expect(byDir["libs/util"]).toBe("example.com/util");
    expect(g.files).toContain("services/billing/api/main.go");
    expect(g.files).toContain("libs/util/util.go");
  });
});
