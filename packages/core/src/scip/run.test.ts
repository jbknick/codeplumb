import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveProjectConfig } from "../config/index.js";
import { dumpGraph, indexRepo } from "../indexer.js";
import { type CodePlumbPaths, ensureDataDir, resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import type { EdgeRecord } from "../types.js";
import { existingScipFiles, INDEXERS, indexerLangOf, runIndexers } from "./index.js";
import { defaultConcurrency, defaultHeapMb, type Shard } from "./run.js";

interface MaterializedFixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const scipFixture = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../fixtures/scip/pnpm-turbo.scip",
);

const temps: string[] = [];
const fixtures: MaterializedFixture[] = [];
// The suite sets CODEPLUMB_PRECISE=off; these tests exercise indexer runs with fakes.
beforeEach(() => {
  vi.stubEnv("CODEPLUMB_PRECISE", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const f of fixtures.splice(0)) await f.cleanup();
});

const tmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};

/** A script that stands for an indexer: it finds `--output <file>` in its arguments and runs `body`. */
function fake(name: string, body: string): string {
  const file = join(tmp("codeplumb-fake-indexer-"), name);
  writeFileSync(
    file,
    `#!/bin/sh\nargs="$*"\nsecond="$2"\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "--output" ]; then out="$2"; fi; shift; done\n${body}\n`,
  );
  chmodSync(file, 0o755);
  return file;
}
const copying = (name: string): string => fake(name, `cp "${scipFixture}" "$out"`);
/** An indexer that must never run: it records a marker file, which a test then expects to be absent. */
const tripwire = (): { bin: string; marker: string } => {
  const marker = join(tmp("codeplumb-tripwire-"), "ran");
  return { bin: fake("scip-typescript", `touch "${marker}"\nexit 9`), marker };
};

async function setup(): Promise<{ fx: MaterializedFixture; paths: CodePlumbPaths }> {
  const fx = await materializeFixture("pnpm-turbo");
  fixtures.push(fx);
  const d = tmp("codeplumb-data-");
  return { fx, paths: resolvePaths(fx.dir, { HOME: join(d, "home"), CLAUDE_PLUGIN_DATA: d }) };
}

const dump = (paths: CodePlumbPaths): ReturnType<typeof dumpGraph> => {
  const s = openStore(paths.dbPath);
  try {
    return dumpGraph(s);
  } finally {
    s.close();
  }
};
const scipEdges = (paths: CodePlumbPaths): number =>
  (dump(paths).edges as EdgeRecord[]).filter((e) => e.source === "scip").length;

describe("the indexer table", () => {
  it("maps language ids and builds each command line", () => {
    expect(indexerLangOf("typescript")).toBe("ts");
    expect(indexerLangOf("go")).toBe("go");
    expect(indexerLangOf("clojure")).toBeUndefined();
    const dir = tmp("codeplumb-table-");
    const c = {
      root: dir,
      repo: "r",
      dataDir: dir,
      files: [],
      packages: [],
      config: { timeoutMs: 1, concurrency: 1 },
      tmpDir: join(dir, ".ts.tmp"),
      out: () => "/o.scip",
    };
    const args = (l: keyof typeof INDEXERS): string[] => {
      const shards = INDEXERS[l].plan(c);
      expect(shards).toHaveLength(1);
      expect(shards[0]?.cwd).toBe(dir);
      expect(shards[0]?.id).toMatch(/^[a-z0-9-]+$/);
      return shards[0]?.args ?? [];
    };
    expect(args("ts")).toEqual(["index", join(dir, ".ts.tmp", "tsconfig.json"), "--output", "/o.scip"]);
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    expect(args("ts")).toEqual(["index", "--output", "/o.scip"]);
    expect(args("go")).toEqual(["index", "--output", "/o.scip"]);
    expect(args("java")).toEqual(["index", "--output", "/o.scip"]);
    expect(args("python")).toEqual(["index", ".", "--project-name", "r", "--output", "/o.scip"]);
    expect(args("rust")).toEqual([
      "scip",
      ".",
      "--output",
      "/o.scip",
      "--config-path",
      join(dir, ".ts.tmp", "rust-analyzer.json"),
    ]);
    expect(args("csharp")).toEqual(["index", "--output", "/o.scip"]);
  });

  it("runs one shard at a time unless the config says otherwise", () => {
    expect(defaultConcurrency()).toBe(1);
  });
});

describe("runIndexers", () => {
  const base = () => ({ root: tmp("codeplumb-root-"), repo: "demo", dataDir: tmp("codeplumb-out-") });

  it("runs the present languages in order and renames the output on success", async () => {
    const warn = vi.fn();
    const o = base();
    const env = { CODEPLUMB_SCIP_TS: copying("ts"), CODEPLUMB_SCIP_GO: copying("go") };
    const r = await runIndexers({ ...o, langs: new Set(["go", "ts"]), env, warn });
    expect(r.runs.map((x) => [x.lang, x.status])).toEqual([
      ["go", "ok"],
      ["ts", "ok"],
    ]);
    expect(r.files.map((f) => f.slice(o.dataDir.length))).toEqual([
      "/scip/demo/ts.scip",
      "/scip/demo/go.scip",
    ]);
    expect(readdirSync(join(o.dataDir, "scip", "demo")).sort()).toEqual(["go.scip", "ts.scip"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports a missing binary without throwing", async () => {
    const warn = vi.fn();
    const r = await runIndexers({
      ...base(),
      langs: new Set(["rust"]),
      env: { CODEPLUMB_SCIP_RUST: "/no/such/rust-analyzer" },
      warn,
    });
    expect(r.runs).toMatchObject([{ lang: "rust", status: "missing" }]);
    expect(r.files).toEqual([]);
    expect(warn).toHaveBeenCalledWith("codeplumb: rust-analyzer not found; rust keeps inferred edges");
  });

  it("reports a non-zero exit and leaves nothing behind", async () => {
    const warn = vi.fn();
    const o = base();
    const r = await runIndexers({
      ...o,
      langs: new Set(["go"]),
      env: { CODEPLUMB_SCIP_GO: fake("scip-go", 'echo partial > "$out"\nexit 3') },
      warn,
    });
    expect(r.runs).toMatchObject([{ lang: "go", status: "failed" }]);
    const log = join(o.dataDir, "scip", "demo", "go.log");
    expect(warn).toHaveBeenCalledWith(
      `codeplumb: scip-go failed (exit 3); go keeps inferred edges (log: ${log})`,
    );
    expect(existsSync(join(o.dataDir, "scip", "demo", "go.scip"))).toBe(false);
    expect(readdirSync(join(o.dataDir, "scip", "demo"))).toEqual(["go.log"]);
  });

  it("keeps only the last 4096 bytes of stderr in the log and never prints them", async () => {
    const warn = vi.fn();
    const o = base();
    await runIndexers({
      ...o,
      langs: new Set(["go"]),
      env: {
        CODEPLUMB_SCIP_GO: fake(
          "scip-go",
          'head -c 10000 /dev/zero | tr "\\0" "a" >&2\necho SECRET-TAIL >&2\nexit 1',
        ),
      },
      warn,
    });
    const text = readFileSync(join(o.dataDir, "scip", "demo", "go.log"), "utf8");
    expect(Buffer.byteLength(text)).toBe(4096);
    expect(text.endsWith("SECRET-TAIL\n")).toBe(true);
    expect(warn.mock.calls.join("")).not.toContain("SECRET-TAIL");
  });

  it("keeps the end of stdout in the log when stderr is empty (Maven prints its errors there)", async () => {
    const o = base();
    await runIndexers({
      ...o,
      langs: new Set(["go"]),
      env: { CODEPLUMB_SCIP_GO: fake("scip-go", "echo '[ERROR] COMPILATION ERROR'\nexit 1") },
      warn: vi.fn(),
    });
    expect(readFileSync(join(o.dataDir, "scip", "demo", "go.log"), "utf8")).toBe(
      "[ERROR] COMPILATION ERROR\n",
    );
  });

  it("classifies a heap or JVM out-of-memory tail and hints at precise.maxHeapMb for ts", async () => {
    const warn = vi.fn();
    const o = base();
    await runIndexers({
      ...o,
      langs: new Set(["ts", "java"]),
      env: {
        CODEPLUMB_SCIP_TS: fake("scip-typescript", 'echo "FATAL ERROR: heap out of memory" >&2\nexit 134'),
        CODEPLUMB_SCIP_JAVA: fake("scip-java", 'echo "java.lang.OutOfMemoryError" >&2\nexit 1'),
      },
      warn,
    });
    const dir = join(o.dataDir, "scip", "demo");
    expect(warn).toHaveBeenCalledWith(
      `codeplumb: scip-typescript failed (out of memory); ts keeps inferred edges (log: ${join(dir, "ts.log")}) Set precise.maxHeapMb to raise the limit.`,
    );
    expect(warn).toHaveBeenCalledWith(
      `codeplumb: scip-java failed (out of memory); java keeps inferred edges (log: ${join(dir, "java.log")})`,
    );
  });

  it("reports a signal and removes the log of an earlier failure on success", async () => {
    const warn = vi.fn();
    const o = base();
    const run = (bin: string) =>
      runIndexers({ ...o, langs: new Set(["go"]), env: { CODEPLUMB_SCIP_GO: bin }, warn });
    await run(fake("scip-go", "kill -TERM $$"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("failed (signal SIGTERM)"));
    const log = join(o.dataDir, "scip", "demo", "go.log");
    expect(existsSync(log)).toBe(true);
    await run(copying("scip-go"));
    expect(existsSync(log)).toBe(false);
    expect(existsSync(join(o.dataDir, "scip", "demo", "go.scip"))).toBe(true);
  });

  it("fails a run that exits 0 without writing an index", async () => {
    const warn = vi.fn();
    const r = await runIndexers({
      ...base(),
      langs: new Set(["go"]),
      env: { CODEPLUMB_SCIP_GO: fake("scip-go", "exit 0") },
      warn,
    });
    expect(r.runs).toMatchObject([{ status: "failed" }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("wrote no index"));
  });

  it("kills an indexer that outlives timeoutMs", async () => {
    const warn = vi.fn();
    const r = await runIndexers({
      ...base(),
      langs: new Set(["go"]),
      timeoutMs: 100,
      env: { CODEPLUMB_SCIP_GO: fake("scip-go", "sleep 30") },
      warn,
    });
    expect(r.runs).toMatchObject([{ lang: "go", status: "failed" }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("timeout after 100 ms"));
  });

  it("indexes a repo with no tsconfig.json through a generated one in the data directory", async () => {
    const o = base();
    const argsFile = join(o.dataDir, "args.txt");
    const copy = join(o.dataDir, "seen-tsconfig.json");
    const writer = fake(
      "scip-typescript",
      `echo "$args" > "${argsFile}"\ncp "$second" "${copy}"\ncp "${scipFixture}" "$out"`,
    );
    const r = await runIndexers({
      ...o,
      langs: new Set(["ts"]),
      env: { CODEPLUMB_SCIP_TS: writer },
      warn: vi.fn(),
    });
    expect(r.runs).toMatchObject([{ lang: "ts", status: "ok" }]);
    const args = readFileSync(argsFile, "utf8").trim().split(" ");
    expect(args[0]).toBe("index");
    expect(args[1]).toBe(join(o.dataDir, "scip", o.repo, ".ts.tmp", "tsconfig.json"));
    expect(args).not.toContain("--infer-tsconfig");
    expect(JSON.parse(readFileSync(copy, "utf8"))).toEqual({
      compilerOptions: { allowJs: true, jsx: "preserve", noEmit: true, skipLibCheck: true },
      include: [`${o.root}/**/*`],
      exclude: [`${o.root}/**/node_modules`, `${o.root}/**/dist`],
    });
    expect(existsSync(join(o.root, "tsconfig.json"))).toBe(false);
  });

  it("gives a repo that has a tsconfig.json plain index --output and leaves the file alone", async () => {
    const p = base();
    writeFileSync(join(p.root, "tsconfig.json"), '{"mine":true}');
    const argsFile = join(p.dataDir, "args.txt");
    const keep = fake("scip-typescript", `echo "$args" > "${argsFile}"\ncp "${scipFixture}" "$out"`);
    await runIndexers({ ...p, langs: new Set(["ts"]), env: { CODEPLUMB_SCIP_TS: keep }, warn: vi.fn() });
    expect(readFileSync(argsFile, "utf8").trim().split(" ").slice(0, 2)).toEqual(["index", "--output"]);
    expect(readFileSync(join(p.root, "tsconfig.json"), "utf8")).toBe('{"mine":true}');
  });

  it("gives the indexer an output name that ends in .scip, as scip-java requires, and leaves no temporary folder", async () => {
    const p = base();
    const strict = fake(
      "scip-java",
      `case "$out" in *.scip) cp "${scipFixture}" "$out" ;; *) echo "unknown output format" >&2; exit 1 ;; esac`,
    );
    const warn = vi.fn();
    const r = await runIndexers({
      ...p,
      langs: new Set(["java"]),
      env: { CODEPLUMB_SCIP_JAVA: strict },
      warn,
    });
    expect(r.runs.map((x) => [x.lang, x.status])).toEqual([["java", "ok"]]);
    expect(warn).not.toHaveBeenCalled();
    expect(readdirSync(join(p.dataDir, "scip", "demo"))).toEqual(["java.scip"]);
  });

  it("lists the indexes already in the data directory", () => {
    const o = base();
    expect(existingScipFiles(o.dataDir, "demo")).toEqual([]);
    mkdirSync(join(o.dataDir, "scip", "demo"), { recursive: true });
    writeFileSync(join(o.dataDir, "scip", "demo", "ts.scip"), "");
    mkdirSync(join(o.dataDir, "scip", "demo", ".go.tmp"), { recursive: true });
    writeFileSync(join(o.dataDir, "scip", "demo", ".go.tmp", "go.scip"), "");
    expect(existingScipFiles(o.dataDir, "demo").map((f) => f.slice(o.dataDir.length))).toEqual([
      "/scip/demo/ts.scip",
    ]);
  });
});

describe("existingScipFiles order", () => {
  it("puts a host shard before its GOOS variants", () => {
    const dataDir = tmp("codeplumb-out-");
    const dir = join(dataDir, "scip", "demo");
    mkdirSync(dir, { recursive: true });
    for (const n of ["go.main-windows", "go.main-linux", "go.other", "go.main", "ts"])
      writeFileSync(join(dir, `${n}.scip`), "");
    expect(existingScipFiles(dataDir, "demo").map((f) => f.slice(dir.length + 1))).toEqual([
      "go.main.scip",
      "go.main-linux.scip",
      "go.main-windows.scip",
      "go.other.scip",
      "ts.scip",
    ]);
  });
});

describe("runIndexers shards", () => {
  const base = () => ({ root: tmp("codeplumb-root-"), repo: "demo", dataDir: tmp("codeplumb-out-") });
  const original = INDEXERS.go.plan;
  afterEach(() => {
    INDEXERS.go.plan = original;
  });
  const shardsOf =
    (...ids: string[]) =>
    (c: Parameters<typeof original>[0]): Shard[] =>
      ids.map((id) => ({ id, cwd: c.root, args: ["index", "--shard", id, "--output", c.out(id)] }));
  /** Fails the shards named in `bad`; the others copy the fixture. */
  const flaky = (bad: string[]): string =>
    fake(
      "scip-go",
      `${bad.map((b) => `case "$args" in *"--shard ${b} "*) echo "boom ${b}" >&2; exit 2;; esac`).join("\n")}\ncp "${scipFixture}" "$out"`,
    );
  const names = (o: { dataDir: string }): string[] => readdirSync(join(o.dataDir, "scip", "demo")).sort();

  it("runs two shards and names each index after its id", async () => {
    INDEXERS.go.plan = shardsOf("a", "b");
    const o = base();
    const warn = vi.fn();
    const r = await runIndexers({
      ...o,
      langs: new Set(["go"]),
      env: { CODEPLUMB_SCIP_GO: flaky([]) },
      warn,
    });
    expect(r.runs).toMatchObject([{ lang: "go", status: "ok", shards: { ok: 2, failed: 0 } }]);
    expect(r.files.map((f) => f.slice(o.dataDir.length))).toEqual([
      "/scip/demo/go.a.scip",
      "/scip/demo/go.b.scip",
    ]);
    expect(names(o)).toEqual(["go.a.scip", "go.b.scip"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps the good shard and writes the log of the failed one (partial)", async () => {
    INDEXERS.go.plan = shardsOf("a", "b");
    const o = base();
    const warn = vi.fn();
    const r = await runIndexers({
      ...o,
      langs: new Set(["go"]),
      env: { CODEPLUMB_SCIP_GO: flaky(["b"]) },
      warn,
    });
    expect(r.runs).toMatchObject([{ lang: "go", status: "partial", shards: { ok: 1, failed: 1 } }]);
    expect(r.files.map((f) => f.slice(o.dataDir.length))).toEqual(["/scip/demo/go.a.scip"]);
    expect(names(o)).toEqual(["go.a.scip", "go.b.log"]);
    expect(readFileSync(join(o.dataDir, "scip", "demo", "go.b.log"), "utf8")).toBe("boom b\n");
    expect(warn).toHaveBeenCalledWith(
      `codeplumb: scip-go failed (exit 2); go shard b keeps inferred edges (log: ${join(o.dataDir, "scip", "demo", "go.b.log")})`,
    );
  });

  it("fails the language when every shard fails, and keeps the earlier indexes", async () => {
    INDEXERS.go.plan = shardsOf("a", "b");
    const o = base();
    const dir = join(o.dataDir, "scip", "demo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "go.scip"), "old");
    const r = await runIndexers({
      ...o,
      langs: new Set(["go"]),
      env: { CODEPLUMB_SCIP_GO: flaky(["a", "b"]) },
      warn: vi.fn(),
    });
    expect(r.runs).toMatchObject([{ lang: "go", status: "failed", shards: { ok: 0, failed: 2 } }]);
    expect(r.files).toEqual([]);
    expect(names(o)).toEqual(["go.a.log", "go.b.log", "go.scip"]);
  });

  it("removes stale indexes of the language only when a shard succeeded", async () => {
    const o = base();
    const dir = join(o.dataDir, "scip", "demo");
    mkdirSync(dir, { recursive: true });
    for (const f of ["go.scip", "go.old.scip", "go.old.log", "ts.scip", "go.log"]) {
      writeFileSync(join(dir, f), "old");
    }
    INDEXERS.go.plan = shardsOf("a", "b");
    await runIndexers({ ...o, langs: new Set(["go"]), env: { CODEPLUMB_SCIP_GO: flaky([]) }, warn: vi.fn() });
    expect(names(o)).toEqual(["go.a.scip", "go.b.scip", "ts.scip"]);
    // One shard back to a single plan: the shard files go and `<lang>.scip` returns.
    INDEXERS.go.plan = shardsOf("main");
    await runIndexers({ ...o, langs: new Set(["go"]), env: { CODEPLUMB_SCIP_GO: flaky([]) }, warn: vi.fn() });
    expect(names(o)).toEqual(["go.scip", "ts.scip"]);
  });

  /** The most shards of the fake that were running at the same time. */
  async function overlap(concurrency: number): Promise<number> {
    INDEXERS.go.plan = shardsOf("a", "b", "c");
    const o = base();
    const running = tmp("codeplumb-running-");
    const seen = join(running, "seen.txt");
    const bin = fake(
      "scip-go",
      `touch "${running}/run.$$"\nls "${running}" | grep -c '^run\\.' >> "${seen}"\nsleep 0.4\nrm "${running}/run.$$"\ncp "${scipFixture}" "$out"`,
    );
    const r = await runIndexers({
      ...o,
      langs: new Set(["go"]),
      concurrency,
      env: { CODEPLUMB_SCIP_GO: bin },
      warn: vi.fn(),
    });
    expect(r.runs).toMatchObject([{ status: "ok", shards: { ok: 3, failed: 0 } }]);
    return Math.max(...readFileSync(seen, "utf8").trim().split("\n").map(Number));
  }

  it("runs one shard at a time with concurrency 1", async () => {
    expect(await overlap(1)).toBe(1);
  });

  it("runs two shards at a time with concurrency 2", async () => {
    expect(await overlap(2)).toBe(2);
  });

  it("gives each shard its own timeout", async () => {
    INDEXERS.go.plan = shardsOf("a", "b");
    const warn = vi.fn();
    const r = await runIndexers({
      ...base(),
      langs: new Set(["go"]),
      timeoutMs: 2000,
      concurrency: 2,
      env: {
        CODEPLUMB_SCIP_GO: fake(
          "scip-go",
          `case "$args" in *"--shard b "*) sleep 30;; esac\ncp "${scipFixture}" "$out"`,
        ),
      },
      warn,
    });
    expect(r.runs).toMatchObject([{ status: "partial", shards: { ok: 1, failed: 1 } }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("go shard b keeps inferred edges"));
  });

  it("rejects a shard id that does not match [a-z0-9-]+", async () => {
    INDEXERS.go.plan = shardsOf("A/b");
    const warn = vi.fn();
    const r = await runIndexers({
      ...base(),
      langs: new Set(["go"]),
      env: { CODEPLUMB_SCIP_GO: flaky([]) },
      warn,
    });
    expect(r.runs).toMatchObject([{ status: "failed" }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("invalid shard id"));
  });
});

describe("precise mode by default", () => {
  it("runs the ts indexer on a full main run and reads its index", async () => {
    const { paths } = await setup();
    vi.stubEnv("CODEPLUMB_SCIP_TS", copying("scip-typescript"));
    const r = await indexRepo(paths, { layer: "main" });
    expect(r.precise?.map((p) => [p.lang, p.status])).toEqual([["ts", "ok"]]);
    expect(existsSync(join(paths.dataDir, "scip", paths.repo, "ts.scip"))).toBe(true);
    expect(r.scip?.edges).toBe(16);
    expect(scipEdges(paths)).toBe(16);
  });

  it("hands the workspace package dirs to the plan", async () => {
    const { paths } = await setup();
    vi.stubEnv("CODEPLUMB_SCIP_TS", copying("scip-typescript"));
    const original = INDEXERS.ts.plan;
    let seen: readonly string[] | undefined;
    INDEXERS.ts.plan = (c) => {
      seen = c.packages;
      return original(c);
    };
    try {
      await indexRepo(paths, { layer: "main" });
    } finally {
      INDEXERS.ts.plan = original;
    }
    const s = openStore(paths.dbPath);
    const dirs = s.listWorkspaces().map((w) => w.dir);
    s.close();
    expect(dirs.length).toBeGreaterThan(0);
    expect([...(seen ?? [])].sort()).toEqual([...dirs].sort());
  });

  it("falls back to inferred edges when the indexer is missing or fails", async () => {
    const { paths } = await setup();
    vi.stubEnv("CODEPLUMB_SCIP_TS", "/no/such/scip-typescript");
    const missing = await indexRepo(paths, { layer: "main" });
    expect(missing.precise).toMatchObject([{ lang: "ts", status: "missing" }]);
    expect(missing.scip).toBeUndefined();
    expect(scipEdges(paths)).toBe(0);
    vi.stubEnv("CODEPLUMB_SCIP_TS", fake("scip-typescript", "exit 1"));
    const failed = await indexRepo(paths, { layer: "main" });
    expect(failed.precise).toMatchObject([{ lang: "ts", status: "failed" }]);
    expect(scipEdges(paths)).toBe(0);
  });

  describe("scip-dotnet DOTNET_ROLL_FORWARD", () => {
    const seen = async (): Promise<string> => {
      const o = { root: tmp("codeplumb-root-"), repo: "demo", dataDir: tmp("codeplumb-out-") };
      const file = join(o.dataDir, "roll.txt");
      const bin = fake(
        "scip-dotnet",
        `printf '%s' "$DOTNET_ROLL_FORWARD" > "${file}"\ncp "${scipFixture}" "$out"`,
      );
      await runIndexers({
        ...o,
        langs: new Set(["csharp"]),
        env: { CODEPLUMB_SCIP_CSHARP: bin },
        warn: vi.fn(),
      });
      return readFileSync(file, "utf8");
    };

    it("sets Major when the variable is unset", async () => {
      vi.stubEnv("DOTNET_ROLL_FORWARD", undefined);
      expect(await seen()).toBe("Major");
    });

    it("keeps a value the parent already sets", async () => {
      vi.stubEnv("DOTNET_ROLL_FORWARD", "LatestMajor");
      expect(await seen()).toBe("LatestMajor");
    });
  });

  describe("a Cargo root that cannot be loaded in place", () => {
    const run = async (body: (root: string) => string) => {
      const o = { root: tmp("codeplumb-root-"), repo: "demo", dataDir: tmp("codeplumb-out-") };
      for (const d of [".", "vendor/dep"]) {
        mkdirSync(join(o.root, d, "src"), { recursive: true });
        writeFileSync(join(o.root, d, "src/lib.rs"), "");
      }
      writeFileSync(join(o.root, "Cargo.toml"), '[workspace]\n[package]\nname = "a"\n');
      writeFileSync(join(o.root, "vendor/dep/Cargo.toml"), '[package]\nname = "dep"\n');
      const warn = vi.fn();
      const r = await runIndexers({
        ...o,
        langs: new Set(["rust"]),
        files: new Map([["rust", ["src/lib.rs", "vendor/dep/src/lib.rs"]]]),
        env: { CODEPLUMB_SCIP_RUST: fake("rust-analyzer", body(o.root)) },
        warn,
      });
      return { ...o, r, warn };
    };

    it("loads a vendored crate the workspace does not list through a link, and leaves no lock file", async () => {
      const { root, dataDir, r, warn } = await run(
        () =>
          `case "$second" in\nvendor/dep) touch vendor/dep/Cargo.lock; echo "error: current package believes it's in a workspace when it's not:" >&2; exit 101;;\nesac\ncp "${scipFixture}" "$out"`,
      );
      expect(r.runs).toMatchObject([{ status: "ok", shards: { ok: 2, failed: 0 } }]);
      expect(r.files).toHaveLength(2);
      expect(warn).not.toHaveBeenCalled();
      expect(realpathSync(join(dataDir, "scip/demo/links/vendor-dep"))).toBe(
        realpathSync(join(root, "vendor/dep")),
      );
      expect(existsSync(join(root, "vendor/dep/Cargo.lock"))).toBe(false);
    });

    it("leaves out a manifest that needs a workspace the repo does not have", async () => {
      const { r, warn } = await run(
        () =>
          `case "$second" in\nvendor/dep) echo 'error inheriting \`edition\` from workspace root manifest' >&2; exit 101;;\nesac\ncp "${scipFixture}" "$out"`,
      );
      expect(r.runs).toMatchObject([{ status: "ok", shards: { ok: 1, failed: 0 }, skipped: 1 }]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "codeplumb: rust shard vendor-dep left out (vendor/dep/Cargo.toml needs a Cargo workspace that is not in this repo); it keeps inferred edges",
      );
    });

    it("still reports any other failure", async () => {
      const { r } = await run(
        () => `case "$second" in\nvendor/dep) echo boom >&2; exit 3;;\nesac\ncp "${scipFixture}" "$out"`,
      );
      expect(r.runs).toMatchObject([{ status: "partial", shards: { ok: 1, failed: 1 } }]);
    });
  });

  describe("rust-analyzer CARGO_TARGET_DIR", () => {
    const seen = async (): Promise<{ dir: string; dataDir: string }> => {
      const o = { root: tmp("codeplumb-root-"), repo: "demo", dataDir: tmp("codeplumb-out-") };
      const file = join(o.dataDir, "cargo.txt");
      mkdirSync(join(o.root, "crates"), { recursive: true });
      writeFileSync(join(o.root, "Cargo.toml"), '[package]\nname = "a"\nversion = "0.1.0"\n');
      const bin = fake(
        "rust-analyzer",
        `printf '%s' "$CARGO_TARGET_DIR" > "${file}"\ncp "${scipFixture}" "$out"`,
      );
      await runIndexers({
        ...o,
        langs: new Set(["rust"]),
        files: new Map([["rust", ["src/lib.rs"]]]),
        env: { CODEPLUMB_SCIP_RUST: bin },
        warn: vi.fn(),
      });
      return { dir: readFileSync(file, "utf8"), dataDir: o.dataDir };
    };

    it("points cargo at a folder under the data dir when the variable is unset", async () => {
      vi.stubEnv("CARGO_TARGET_DIR", undefined);
      const r = await seen();
      expect(r.dir).toBe(join(r.dataDir, "scip", "demo", ".rust.tmp", "cargo-target"));
    });

    it("keeps a value the parent already sets", async () => {
      vi.stubEnv("CARGO_TARGET_DIR", "/somewhere/else");
      expect((await seen()).dir).toBe("/somewhere/else");
    });
  });

  describe("scip-typescript NODE_OPTIONS", () => {
    const seen = async (env: NodeJS.ProcessEnv, maxHeapMb?: number): Promise<string> => {
      const o = { root: tmp("codeplumb-root-"), repo: "demo", dataDir: tmp("codeplumb-out-") };
      const file = join(o.dataDir, "node-options.txt");
      const bin = fake(
        "scip-typescript",
        `printf '%s' "$NODE_OPTIONS" > "${file}"\ncp "${scipFixture}" "$out"`,
      );
      await runIndexers({
        ...o,
        langs: new Set(["ts"]),
        maxHeapMb,
        env: { CODEPLUMB_SCIP_TS: bin, ...env },
        warn: vi.fn(),
      });
      return readFileSync(file, "utf8");
    };

    it("adds the default heap limit sized from the machine's memory", async () => {
      vi.stubEnv("NODE_OPTIONS", "");
      const mb = Math.min(Math.max(4096, Math.floor(os.totalmem() / (2 * 1024 * 1024))), 16384);
      expect(defaultHeapMb()).toBe(mb);
      expect(await seen({})).toBe(`--max-old-space-size=${mb}`);
    });

    it("bounds the default between 4096 and 16384", () => {
      expect(defaultHeapMb(1024 ** 3)).toBe(4096);
      expect(defaultHeapMb(1024 ** 4)).toBe(16384);
    });

    it("uses precise.maxHeapMb and keeps the parent's other options", async () => {
      expect(await seen({ NODE_OPTIONS: "--trace-warnings" }, 8192)).toBe(
        "--trace-warnings --max-old-space-size=8192",
      );
    });

    it("leaves a parent heap flag alone when precise.maxHeapMb is unset, and overrides it when set", async () => {
      expect(await seen({ NODE_OPTIONS: "--max-old-space-size=1234" })).toBe("--max-old-space-size=1234");
      expect(await seen({ NODE_OPTIONS: "--trace-warnings --max-old-space-size=1234" }, 8192)).toBe(
        "--trace-warnings --max-old-space-size=8192",
      );
    });
  });

  it("honors precise.timeoutMs from the config", async () => {
    const { paths } = await setup();
    ensureDataDir(paths);
    saveProjectConfig(paths, { precise: { timeoutMs: 100 } });
    vi.stubEnv("CODEPLUMB_SCIP_TS", fake("scip-typescript", "sleep 30"));
    const r = await indexRepo(paths, { layer: "main" });
    expect(r.precise).toMatchObject([{ lang: "ts", status: "failed" }]);
  });

  it.each([
    ["mode off in the config", true, undefined],
    ["precise: false (--no-precise)", false, false],
  ])("runs nothing with %s", async (_n, viaConfig, flag) => {
    const { paths } = await setup();
    ensureDataDir(paths);
    if (viaConfig) saveProjectConfig(paths, { precise: { mode: "off" } });
    const t = tripwire();
    vi.stubEnv("CODEPLUMB_SCIP_TS", t.bin);
    const r = await indexRepo(paths, { layer: "main", ...(flag === false ? { precise: false } : {}) });
    expect(r.precise).toBeUndefined();
    expect(existsSync(t.marker)).toBe(false);
  });

  it("keeps the edges of files a branch switch touched but did not change, and drops those of a changed file", async () => {
    const { fx, paths } = await setup();
    vi.stubEnv("CODEPLUMB_SCIP_TS", fake("scip-typescript", `cp "${scipFixture}" "$out"`));
    await indexRepo(paths, { layer: "main" });
    const before = scipEdges(paths);
    expect(before).toBeGreaterThan(0);

    const later = new Date(Date.now() + 3_600_000);
    const tracked = execFileSync("git", ["ls-files"], { cwd: fx.dir, encoding: "utf8" })
      .split("\n")
      .filter((f: string) => /\.tsx?$/.test(f));
    for (const f of tracked) utimesSync(join(fx.dir, f), later, later);
    const touched = await indexRepo(paths, { layer: "main", runIndexers: false });
    expect(touched.scip?.stale).toBe(0);
    expect(scipEdges(paths)).toBe(before);

    // The same length and an old modification time: only the content tells.
    const file = join(fx.dir, "apps/web/src/components/PostList.tsx");
    writeFileSync(file, readFileSync(file, "utf8").replace("debounced", "debouncex"));
    utimesSync(file, new Date(0), new Date(0));
    const changed = await indexRepo(paths, { layer: "main", runIndexers: false });
    expect(changed.scip?.stale).toBe(1);
    expect(scipEdges(paths)).toBeLessThan(before);
  });

  it("runs nothing when an index is given explicitly", async () => {
    const { paths } = await setup();
    const t = tripwire();
    vi.stubEnv("CODEPLUMB_SCIP_TS", t.bin);
    const r = await indexRepo(paths, { layer: "main", scip: scipFixture, scipIgnoreMtime: true });
    expect(r.precise).toBeUndefined();
    expect(r.scip?.edges).toBe(16);
    expect(existsSync(t.marker)).toBe(false);
  });

  it("never runs an indexer on the working layer or a targeted run, but reads the indexes already there", async () => {
    const { paths } = await setup();
    vi.stubEnv("CODEPLUMB_SCIP_TS", copying("scip-typescript"));
    await indexRepo(paths, { layer: "main" });
    const t = tripwire();
    vi.stubEnv("CODEPLUMB_SCIP_TS", t.bin);
    const working = await indexRepo(paths, { layer: "working" });
    expect(working.precise).toBeUndefined();
    expect(working.scip).toBeDefined();
    const targeted = await indexRepo(paths, { layer: "main", files: ["apps/web/src/lib/slug.ts"] });
    expect(targeted.precise).toBeUndefined();
    expect(targeted.scip).toBeDefined();
    const staged = await indexRepo(paths, {
      layer: "main",
      sources: new Map([["apps/web/src/lib/slug.ts", "export const x = 1;\n"]]),
    });
    expect(staged.precise).toBeUndefined();
    expect(existsSync(t.marker)).toBe(false);
  });
});
