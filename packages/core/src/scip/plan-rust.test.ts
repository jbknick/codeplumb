import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planRust } from "./plan-rust.js";
import type { PlanContext } from "./run.js";

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A tree of the given manifests (path to text); every other path is an empty `.rs` file. */
function plan(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "codeplumb-plan-rust-"));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const rs = Object.keys(files).filter((f) => f.endsWith(".rs"));
  const tmpDir = join(root, ".rust.tmp");
  const c: PlanContext = {
    root,
    repo: "r",
    dataDir: root,
    files: rs,
    packages: [],
    config: { timeoutMs: 1, concurrency: 1 },
    tmpDir,
    out: (id) => join(tmpDir, id, "rust.scip"),
  };
  return { c, shards: planRust(c) };
}

const pkg = (name: string) => `[package]\nname = "${name}"\n`;

describe("planRust", () => {
  it("is today's single shard for one workspace at the repo root", () => {
    const { c, shards } = plan({
      "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
      "crates/a/Cargo.toml": pkg("a"),
      "crates/a/src/lib.rs": "",
      "crates/b/Cargo.toml": pkg("b"),
      "crates/b/src/lib.rs": "",
    });
    expect(shards).toEqual([
      { id: "main", cwd: c.root, args: ["scip", ".", "--output", c.out("main")], files: 2 },
    ]);
  });

  it("is today's single shard when no manifest is found", () => {
    const { shards } = plan({ "src/lib.rs": "" });
    expect(shards.map((s) => s.args.slice(0, 2))).toEqual([["scip", "."]]);
  });

  it("plans a shard for an examples workspace next to the root workspace", () => {
    const { c, shards } = plan({
      "Cargo.toml": '[workspace]\nmembers = ["axum", "axum-core"]\n',
      "axum/Cargo.toml": pkg("axum"),
      "axum/src/lib.rs": "",
      "axum-core/Cargo.toml": pkg("axum-core"),
      "axum-core/src/lib.rs": "",
      "examples/Cargo.toml": '[workspace]\nmembers = ["*"]\nresolver = "2"\n',
      "examples/hello/Cargo.toml": pkg("hello"),
      "examples/hello/src/main.rs": "",
      "examples/todos/Cargo.toml": pkg("todos"),
      "examples/todos/src/main.rs": "",
    });
    expect(shards).toEqual([
      { id: "root", cwd: c.root, args: ["scip", ".", "--output", c.out("root")], files: 2 },
      { id: "examples", cwd: c.root, args: ["scip", "examples", "--output", c.out("examples")], files: 2 },
    ]);
  });

  it("makes a stray package under no members glob a root, and honours exclude", () => {
    const { shards } = plan({
      "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/old"]\n',
      "crates/a/Cargo.toml": pkg("a"),
      "crates/a/src/lib.rs": "",
      "crates/old/Cargo.toml": pkg("old"),
      "crates/old/src/lib.rs": "",
      "tools/gen/Cargo.toml": pkg("gen"),
      "tools/gen/src/main.rs": "",
    });
    expect(shards.map((s) => [s.id, s.args[1], s.files])).toEqual([
      ["root", ".", 1],
      ["crates-old", "crates/old", 1],
      ["tools-gen", "tools/gen", 1],
    ]);
  });

  it("never reads a manifest under target/", () => {
    const { shards } = plan({
      "Cargo.toml": pkg("a"),
      "src/lib.rs": "",
      "target/pkg/Cargo.toml": pkg("gen"),
      "target/pkg/src/lib.rs": "",
    });
    expect(shards.map((s) => s.id)).toEqual(["main"]);
  });

  it("keeps a repo with one root below the repo root as one shard of that root", () => {
    const { shards } = plan({ "rust/Cargo.toml": pkg("a"), "rust/src/lib.rs": "" });
    expect(shards.map((s) => [s.id, s.args[1]])).toEqual([["rust", "rust"]]);
  });
});
