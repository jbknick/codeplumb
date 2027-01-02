import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planRust, type RustOs } from "./plan-rust.js";
import type { PlanContext } from "./run.js";

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The rust-analyzer configuration the plan writes (for a target pass, `os`). */
const cfg = (c: PlanContext, os?: RustOs): string =>
  join(c.tmpDir, os ? `rust-analyzer-${os}.json` : "rust-analyzer.json");

/** The plan for a tree of the given files (path to text), on a macOS host unless `host` says otherwise. */
function plan(files: Record<string, string>, host: RustOs = "macos") {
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
  // `cargo.argsFor` is a function, so each test compares the rest; here it must agree with the arguments of the shard.
  const shards = planRust(c, host).map(({ cargo, ...shard }) => {
    expect(cargo?.argsFor(cargo.dir)).toEqual(shard.args);
    return shard;
  });
  return { c, shards };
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
      {
        id: "main",
        cwd: c.root,
        args: ["scip", ".", "--output", c.out("main"), "--config-path", cfg(c)],
        files: 2,
      },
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
      {
        id: "root",
        cwd: c.root,
        args: ["scip", ".", "--output", c.out("root"), "--config-path", cfg(c)],
        files: 2,
      },
      {
        id: "examples",
        cwd: c.root,
        args: ["scip", "examples", "--output", c.out("examples"), "--config-path", cfg(c)],
        files: 2,
      },
    ]);
  });

  it("makes a stray package under no members glob a root, and honors exclude", () => {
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

  it("turns every Cargo feature on through a configuration in the run's temporary folder", () => {
    const { c, shards } = plan({ "Cargo.toml": '[package]\nname = "a"\n', "src/main.rs": "" });
    expect(shards[0]?.args.slice(-2)).toEqual(["--config-path", cfg(c)]);
    expect(JSON.parse(readFileSync(cfg(c), "utf8"))).toEqual({ cargo: { features: "all" } });
  });

  describe("target passes", () => {
    const tree = (sys: string) => ({
      "Cargo.toml": pkg("a"),
      "src/lib.rs": "pub mod sys;\n",
      "src/sys/mod.rs": sys,
      "src/sys/windows.rs": "",
    });

    it("adds a Windows pass after the host's when a file names cfg(windows)", () => {
      const { c, shards } = plan(tree("#[cfg(windows)]\nmod windows;\n"));
      expect(shards.map((s) => s.id)).toEqual(["main", "main-windows"]);
      expect(shards[1]).toEqual({
        id: "main-windows",
        cwd: c.root,
        args: ["scip", ".", "--output", c.out("main-windows"), "--config-path", cfg(c, "windows")],
        files: 1,
      });
      expect(JSON.parse(readFileSync(cfg(c, "windows"), "utf8"))).toEqual({
        cargo: { features: "all", target: "x86_64-pc-windows-msvc" },
      });
    });

    it("adds no pass for a cfg the host already compiles, or a word outside a cfg", () => {
      expect(plan(tree("#[cfg(unix)]\nmod unix;\n// runs on windows too\n")).shards.map((s) => s.id)).toEqual(
        ["main"],
      );
      expect(plan(tree('#[cfg(target_os = "macos")]\nmod mac;\n')).shards.map((s) => s.id)).toEqual(["main"]);
    });

    it("adds a Linux pass for target_os = linux, and for unix on a Windows host", () => {
      const linux = '#[cfg(any(target_os = "linux", target_os = "android"))]\nmod linux;\n';
      expect(plan(tree(linux)).shards.map((s) => s.id)).toEqual(["main", "main-linux"]);
      expect(plan(tree("#[cfg(unix)]\nmod unix;\n"), "windows").shards.map((s) => s.id)).toEqual([
        "main",
        "main-linux",
      ]);
      expect(plan(tree("if cfg!(windows) {}\n"), "linux").shards.map((s) => s.id)).toEqual([
        "main",
        "main-windows",
      ]);
    });

    it("adds the pass to the root whose files name the target", () => {
      const { shards } = plan({
        "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
        "crates/a/Cargo.toml": pkg("a"),
        "crates/a/src/lib.rs": "#[cfg(windows)]\nmod w;\n",
        "examples/Cargo.toml": '[workspace]\nmembers = ["*"]\n',
        "examples/hello/Cargo.toml": pkg("hello"),
        "examples/hello/src/main.rs": "fn main() {}\n",
      });
      expect(shards.map((s) => s.id)).toEqual(["root", "root-windows", "examples"]);
    });
  });
});
