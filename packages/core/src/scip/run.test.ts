import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
import { defaultHeapMb } from "./run.js";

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
    const c = { root: dir, repo: "r", out: "/o.scip", tmpDir: join(dir, ".ts.tmp") };
    expect(INDEXERS.ts.args(c)).toEqual([
      "index",
      join(dir, ".ts.tmp", "tsconfig.json"),
      "--output",
      "/o.scip",
    ]);
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    expect(INDEXERS.ts.args(c)).toEqual(["index", "--output", "/o.scip"]);
    expect(INDEXERS.go.args(c)).toEqual(["index", "--output", "/o.scip"]);
    expect(INDEXERS.java.args(c)).toEqual(["index", "--output", "/o.scip"]);
    expect(INDEXERS.python.args(c)).toEqual(["index", ".", "--project-name", "r", "--output", "/o.scip"]);
    expect(INDEXERS.rust.args(c)).toEqual(["scip", ".", "--output", "/o.scip"]);
    expect(INDEXERS.csharp.args(c)).toEqual(["index", "--output", "/o.scip"]);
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

describe("precise mode by default", () => {
  it("runs the ts indexer on a full main run and reads its index", async () => {
    const { paths } = await setup();
    vi.stubEnv("CODEPLUMB_SCIP_TS", copying("scip-typescript"));
    const r = await indexRepo(paths, { layer: "main" });
    expect(r.precise?.map((p) => [p.lang, p.status])).toEqual([["ts", "ok"]]);
    expect(existsSync(join(paths.dataDir, "scip", paths.repo, "ts.scip"))).toBe(true);
    expect(r.scip?.edges).toBe(12);
    expect(scipEdges(paths)).toBe(12);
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

    it("leaves a parent that already sets the flag alone", async () => {
      expect(await seen({ NODE_OPTIONS: "--max-old-space-size=1234" }, 8192)).toBe(
        "--max-old-space-size=1234",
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

  it("runs nothing when an index is given explicitly", async () => {
    const { paths } = await setup();
    const t = tripwire();
    vi.stubEnv("CODEPLUMB_SCIP_TS", t.bin);
    const r = await indexRepo(paths, { layer: "main", scip: scipFixture, scipIgnoreMtime: true });
    expect(r.precise).toBeUndefined();
    expect(r.scip?.edges).toBe(12);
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
