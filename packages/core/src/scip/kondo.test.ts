import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dumpGraph, indexRepo } from "../indexer.js";
import { resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import type { EdgeRecord } from "../types.js";
import {
  clojureCallAt,
  KONDO_MAX_ENTRIES,
  kondoSourcePaths,
  manifestPaths,
  mapKondo,
  normalizeAnalysis,
  parseKondoOutput,
  readKondoCache,
  runKondo,
  writeKondoCache,
} from "./kondo.js";

interface MaterializedFixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

/** The analysis of clj-kondo on `fixtures/clojure-basic`, recorded from `clj-kondo` 2026.10.26 (run from the fixture folder). */
const recorded = join(dirname(fileURLToPath(import.meta.url)), "testdata", "clojure-basic.kondo.json");

const temps: string[] = [];
const fixtures: MaterializedFixture[] = [];
beforeEach(() => {
  // The suite sets CODEPLUMB_PRECISE=off; these tests run the Clojure path with a fake clj-kondo.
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
function fake(body: string): string {
  const file = join(tmp("codeplumb-fake-kondo-"), "clj-kondo");
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}
const printing = (file = recorded, exit = 0): string => fake(`cat "${file}"\nexit ${exit}`);

describe("reading the analysis", () => {
  it("reads the recorded analysis of the fixture", () => {
    const a = parseKondoOutput(readFileSync(recorded, "utf8"));
    expect(a?.varDefinitions.length).toBeGreaterThan(20);
    expect(
      a?.varUsages.some((u) => u.name === "circle" && u.to === "acme.core.shapes" && u.fromVar === "run"),
    ).toBe(true);
    expect(a?.nsUsages.some((n) => n.from === "acme.app.main" && n.to === "acme.core.shapes")).toBe(true);
    expect(a?.nsDefinitions.map((d) => d.name)).toContain("acme.core.util");
  });

  it("returns null for text that is not a JSON object, and empty lists for the wrong shapes", () => {
    for (const bad of [
      "",
      "{",
      '{"analysis":',
      "[]",
      "null",
      "42",
      '"x"',
      "\u0000\u0001�",
      "{}}",
      "[[[[[[[[",
    ]) {
      expect(parseKondoOutput(bad)).toBeNull();
    }
    for (const odd of [
      {},
      { analysis: 3 },
      { analysis: [] },
      { analysis: { "var-usages": "no" } },
      null,
      7,
    ]) {
      expect(normalizeAnalysis(odd)).toEqual({
        varDefinitions: [],
        varUsages: [],
        nsDefinitions: [],
        nsUsages: [],
      });
    }
  });

  it("skips entries with a missing, mistyped, negative, fractional or oversized field", () => {
    const a = normalizeAnalysis({
      analysis: {
        "var-definitions": [
          { ns: "a", name: "ok", filename: "a.clj", row: 1 },
          { ns: "a", name: "no-row", filename: "a.clj" },
          { ns: "a", name: "neg", filename: "a.clj", row: -1 },
          { ns: "a", name: "frac", filename: "a.clj", row: 1.5 },
          { ns: 1, name: "num-ns", filename: "a.clj", row: 1 },
          { ns: "a", name: "x".repeat(5000), filename: "a.clj", row: 1 },
          "string",
          null,
          [1, 2],
        ],
        "var-usages": [{ from: "a", to: "b", name: "f", filename: "a.clj", row: 3, "from-var": 5 }],
      },
    });
    expect(a.varDefinitions.map((d) => d.name)).toEqual(["ok"]);
    expect(a.varUsages).toEqual([{ from: "a", to: "b", name: "f", filename: "a.clj", row: 3 }]);
  });

  it("reads a large analysis in bounded time and caps the entries per list", () => {
    const n = 300_000;
    const usages = Array.from({ length: n }, (_, i) => ({
      from: "a",
      "from-var": `v${i % 100}`,
      to: "b",
      name: `f${i % 1000}`,
      filename: "a.clj",
      row: i,
    }));
    const text = JSON.stringify({ analysis: { "var-usages": usages } });
    const t0 = performance.now();
    const a = parseKondoOutput(text);
    expect(a?.varUsages).toHaveLength(n);
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(KONDO_MAX_ENTRIES).toBeGreaterThanOrEqual(n);
    const big = normalizeAnalysis({
      analysis: { "namespace-usages": new Array(KONDO_MAX_ENTRIES + 10).fill(0) },
    });
    expect(big.nsUsages).toHaveLength(0);
  });

  it("does not take long on pathological text", () => {
    const t0 = performance.now();
    for (const s of [
      "[".repeat(200_000),
      `{"analysis":{"var-usages":[${"{".repeat(100_000)}`,
      `"${"\\".repeat(200_001)}`,
    ]) {
      try {
        parseKondoOutput(s);
      } catch {
        // a stack overflow of the JSON parser would be a bug; parseKondoOutput must not throw
        throw new Error("parseKondoOutput threw");
      }
    }
    expect(performance.now() - t0).toBeLessThan(5_000);
  });
});

describe("a call or a use as a value", () => {
  /** Whether the first `f` (the name, as a whole word) in the source is called. */
  const called = (src: string, name = "f"): boolean => {
    const lines = src.split("\n");
    const row = lines.findIndex((l) => new RegExp(`(^|[^\\w-])${name}($|[^\\w-])`).test(l));
    const col = (lines[row] as string).search(new RegExp(`(?<![\\w-])${name}(?![\\w-])`)) + 1;
    return clojureCallAt(lines, row + 1, col);
  };

  it("calls a name that heads a list, also in an anonymous function, a syntax quote or a constructor", () => {
    expect(called("(defn g [x]\n  (f x))")).toBe(true);
    expect(called("(map #(f %) xs)")).toBe(true);
    expect(called("(defmacro m [x] `(f ~x))")).toBe(true);
    expect(called("(defn g [] (f. 1))", "f.")).toBe(true);
  });

  it("calls the steps of a threading macro after its first argument", () => {
    expect(called("(-> x\n    f\n    (g 1))")).toBe(true);
    expect(called("(some->> x f)")).toBe(true);
    expect(called("(-> f g)")).toBe(false);
  });

  it("takes a var passed or read as a value as a reference", () => {
    expect(called("(map f xs)")).toBe(false);
    expect(called("(update-in m [:a] f)")).toBe(false);
    expect(called("(def handler #'f)")).toBe(false);
    expect(called('(str "(f" f)')).toBe(false);
    expect(called("(defn g [] ; (f\n  f)")).toBe(false);
  });
});

describe("the caller of a usage", () => {
  it("is the defmethod that holds it, since clj-kondo names no from-var there, and else the file", () => {
    const analysis = normalizeAnalysis({
      analysis: {
        "namespace-definitions": [{ name: "a", filename: "a.clj", row: 1 }],
        "var-definitions": [
          { ns: "a", name: "greet", filename: "a.clj", row: 2 },
          { ns: "a", name: "handle", filename: "a.clj", row: 3 },
        ],
        "var-usages": [
          { from: "a", to: "a", name: "greet", filename: "a.clj", row: 5 },
          { from: "a", to: "a", name: "greet", filename: "a.clj", row: 9 },
        ],
      },
    });
    const symbol = (name: string, kind: string, startLine: number, endLine: number) => ({
      id: `sym:${name}`,
      name,
      kind,
      startLine,
      endLine,
    });
    const symbols = [
      symbol("greet", "function", 2, 2),
      symbol("handle", "function", 3, 3),
      symbol('handle."hi"', "method", 4, 6),
    ] as unknown as Parameters<typeof mapKondo>[1] extends ReadonlyMap<string, { symbols: infer S }>
      ? S
      : never;
    const { edges } = mapKondo(analysis, new Map([["a.clj", { id: "file:a", symbols }]]));
    expect((edges.get("file:a") ?? []).map((e) => [e.src, e.dst, e.kind])).toEqual([
      ["file:a", "sym:greet", "calls"],
      ['sym:handle."hi"', "sym:greet", "calls"],
    ]);
  });
});

describe("a row with more than one top-level form", () => {
  const lines = [
    "(ns a)",
    "(defn greet [x] x)",
    '(defmethod handle "x" [_]',
    "  (greet 1)) (greet 2)",
    '(defmethod handle "b1" [_] (greet 3)) (greet 4) (defmethod handle "b2" [_] (greet 5))',
  ];
  const symbol = (name: string, startLine: number, endLine: number) => ({
    id: `sym:${name}`,
    name,
    kind: name === "greet" ? "function" : "method",
    startLine,
    endLine,
  });
  const symbols = [
    symbol("greet", 2, 2),
    symbol('handle."x"', 3, 4),
    symbol('handle."b1"', 5, 5),
    symbol('handle."b2"', 5, 5),
  ] as unknown as Parameters<typeof mapKondo>[1] extends ReadonlyMap<string, { symbols: infer S }>
    ? S
    : never;
  const callersOf = (usages: [number, number | undefined][]) => {
    const analysis = normalizeAnalysis({
      analysis: {
        "namespace-definitions": [{ name: "a", filename: "a.clj", row: 1 }],
        "var-definitions": [{ ns: "a", name: "greet", filename: "a.clj", row: 2 }],
        "var-usages": usages.map(([row, col]) => ({
          from: "a",
          to: "a",
          name: "greet",
          filename: "a.clj",
          row,
          ...(col ? { col } : {}),
        })),
      },
    });
    const { edges } = mapKondo(analysis, new Map([["a.clj", { id: "file:a", symbols, lines }]]));
    return (edges.get("file:a") ?? []).map((e) => [e.src, e.count]).sort();
  };
  const col = (row: number, n: number) => (lines[row - 1] as string).indexOf(`(greet ${n})`) + 1;

  it("places a usage by its column in the form that holds it", () => {
    expect(
      callersOf([
        [4, col(4, 1)],
        [4, col(4, 2)],
        [5, col(5, 3)],
        [5, col(5, 4)],
        [5, col(5, 5)],
      ]),
    ).toEqual([
      ["file:a", 2],
      ['sym:handle."b1"', 1],
      ['sym:handle."b2"', 1],
      ['sym:handle."x"', 1],
    ]);
  });

  it("keeps the file as the caller when there is no column to choose by", () => {
    expect(callersOf([[5, undefined]])).toEqual([["file:a", 1]]);
  });
});

describe("a defmethod inside another form, on a row with more than one", () => {
  it("is found by its row", () => {
    for (const row2 of [
      '(do (defmethod handle "d" [_] (greet 1))) (println 1)',
      '#?(:clj (defmethod handle "d" [_] (greet 1))) #?(:cljs (println 1))',
    ]) {
      const analysis = normalizeAnalysis({
        analysis: {
          "namespace-definitions": [{ name: "a", filename: "a.clj", row: 1 }],
          "var-definitions": [{ ns: "a", name: "greet", filename: "a.clj", row: 1 }],
          "var-usages": [
            {
              from: "a",
              to: "a",
              name: "greet",
              filename: "a.clj",
              row: 2,
              col: row2.indexOf("(greet") + 1,
            },
          ],
        },
      });
      const symbols = [
        { id: "sym:greet", name: "greet", kind: "function", startLine: 1, endLine: 1 },
        { id: "sym:d", name: 'handle."d"', kind: "method", startLine: 2, endLine: 2 },
      ] as never;
      const lines = ["(defn greet [x] x)", row2];
      const { edges } = mapKondo(analysis, new Map([["a.clj", { id: "file:a", symbols, lines }]]));
      expect(
        edges.get("file:a")?.map((e) => e.src),
        row2,
      ).toEqual(["sym:d"]);
    }
  });
});

describe("a large literal beside a defmethod", () => {
  it("does not overflow the call stack", () => {
    const row = `(def d [${"1 ".repeat(200_000)}]) (defmethod h :a [_] (greet 1))`;
    const analysis = normalizeAnalysis({
      analysis: {
        "namespace-definitions": [{ name: "a", filename: "a.clj", row: 1 }],
        "var-definitions": [{ ns: "a", name: "greet", filename: "a.clj", row: 1 }],
        "var-usages": [
          { from: "a", to: "a", name: "greet", filename: "a.clj", row: 2, col: row.indexOf("(greet") + 1 },
        ],
      },
    });
    const symbols = [
      { id: "sym:greet", name: "greet", kind: "function", startLine: 1, endLine: 1 },
      { id: "sym:h", name: "h.:a", kind: "method", startLine: 2, endLine: 2 },
    ] as never;
    const lines = ["(defn greet [x] x)", row];
    const { edges } = mapKondo(analysis, new Map([["a.clj", { id: "file:a", symbols, lines }]]));
    expect(edges.get("file:a")?.map((e) => e.src)).toEqual(["sym:h"]);
  });
});

describe("source paths", () => {
  it("reads :paths of deps.edn and :source-paths of project.clj, and ignores escaping paths", () => {
    expect(manifestPaths("deps.edn", '{:paths ["src" "resources"] :deps {}}')).toEqual(["src", "resources"]);
    expect(
      manifestPaths("project.clj", '(defproject a/b "1" :source-paths ["s"] :test-paths ["t"])'),
    ).toEqual(["s", "t"]);
    expect(manifestPaths("deps.edn", "{:paths")).toEqual([]);
    const root = tmp("codeplumb-kondo-paths-");
    mkdirSync(join(root, "lib"), { recursive: true });
    writeFileSync(join(root, "deps.edn"), '{:paths ["lib" "../outside" "/etc" "missing"]}');
    expect(kondoSourcePaths(root, [])).toEqual(["lib"]);
  });

  it("drops a path with a segment that starts with a dash", () => {
    const root = tmp("codeplumb-kondo-dash-");
    for (const d of ["-x", "a/-y", "ok"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "deps.edn"), '{:paths ["-x" "a/-y" "ok"]}');
    expect(kondoSourcePaths(root, [])).toEqual(["ok"]);
    expect(kondoSourcePaths(root, ["-x"])).toEqual(["ok"]);
  });

  it("drops a folder that is a symlink to a place outside the repo", () => {
    const root = tmp("codeplumb-kondo-link-");
    const outside = tmp("codeplumb-kondo-outside-");
    mkdirSync(join(root, "test"), { recursive: true });
    symlinkSync(outside, join(root, "src"));
    expect(kondoSourcePaths(root, [])).toEqual(["test"]);
  });

  it("adds Leiningen's default test folder when project.clj sets only :source-paths", () => {
    expect(manifestPaths("project.clj", '(defproject a/b "1" :source-paths ["s"])')).toEqual(["s", "test"]);
    const root = tmp("codeplumb-kondo-lein-");
    for (const d of ["s", "test"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "project.clj"), '(defproject a/b "1" :source-paths ["s"])');
    expect(kondoSourcePaths(root, [])).toEqual(["project.clj", "s", "test"]);
  });

  it("reads every alias's :extra-paths of deps.edn, bb.edn and shadow-cljs.edn", () => {
    const deps =
      '{:paths ["src"] :aliases {:test {:extra-paths ["test"]} :dev {:extra-paths ["dev" "env/dev"]}}}';
    expect(manifestPaths("deps.edn", deps)).toEqual(["src", "test", "dev", "env/dev"]);
    expect(manifestPaths("bb.edn", '{:paths ["script"]}')).toEqual(["script"]);
    expect(manifestPaths("shadow-cljs.edn", '{:source-paths ["src/main" "src/test"]}')).toEqual([
      "src/main",
      "src/test",
    ]);
    const root = tmp("codeplumb-kondo-aliases-");
    for (const d of ["src", "test", "dev"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "deps.edn"), deps);
    expect(kondoSourcePaths(root, [])).toEqual(["dev", "src", "test"]);
  });

  it("falls back to src and test, per workspace folder", () => {
    const root = tmp("codeplumb-kondo-paths-");
    for (const d of ["src", "test", "app/src", "app/other"]) mkdirSync(join(root, d), { recursive: true });
    expect(kondoSourcePaths(root, ["app", "../bad"])).toEqual(["app/src", "src", "test"]);
    expect(kondoSourcePaths(tmp("codeplumb-kondo-empty-"), [])).toEqual([]);
  });
});

describe("running clj-kondo", () => {
  const base = { root: tmpdir(), paths: ["src"] };

  it("is missing when the binary does not exist", async () => {
    const r = await runKondo({ ...base, env: { CODEPLUMB_SCIP_CLOJURE: "/no/such/clj-kondo" } });
    expect(r).toEqual({ kind: "missing" });
  });

  it("parses stdout, and accepts the exit code 2 or 3 clj-kondo uses for lint findings", async () => {
    for (const exit of [0, 2, 3]) {
      const r = await runKondo({ ...base, env: { CODEPLUMB_SCIP_CLOJURE: printing(recorded, exit) } });
      expect(r.kind).toBe("ok");
    }
  });

  it("treats an exit code other than 0, 2 and 3, or a signal, as a failure even with parsable output", async () => {
    const r = await runKondo({ ...base, env: { CODEPLUMB_SCIP_CLOJURE: printing(recorded, 1) } });
    expect(r).toEqual({ kind: "failed", reason: "exit 1" });
    const sig = await runKondo({
      ...base,
      env: { CODEPLUMB_SCIP_CLOJURE: fake(`cat "${recorded}"\nkill -9 $$`) },
    });
    expect(sig).toEqual({ kind: "failed", reason: "signal SIGKILL" });
  });

  it("passes the documented arguments, with no shell", async () => {
    const out = join(tmp("codeplumb-kondo-args-"), "args");
    const bin = fake(`printf '%s\\n' "$@" > "${out}"\necho '{"analysis":{}}'`);
    await runKondo({ root: tmpdir(), paths: ["a b", "$(x)"], env: { CODEPLUMB_SCIP_CLOJURE: bin } });
    const args = readFileSync(out, "utf8").split("\n");
    expect(args.slice(0, 6)).toEqual(["--lint", "a b", "$(x)", "--parallel", "--cache", "false"]);
    expect(args[6]).toBe("--config");
    expect(args[7]).toContain(":format :json");
    expect(args[7]).toContain(":analysis {:arglists true}");
  });

  it("fails on garbled output, a crash, a timeout and an output over the cap", async () => {
    const run = (body: string, extra: object = {}) =>
      runKondo({ ...base, env: { CODEPLUMB_SCIP_CLOJURE: fake(body) }, ...extra });
    expect(await run("echo 'not json'")).toEqual({ kind: "failed", reason: "unreadable output" });
    expect(await run("echo boom >&2\nexit 1")).toEqual({ kind: "failed", reason: "exit 1" });
    expect(await run("echo 'java.lang.OutOfMemoryError' >&2\nexit 1")).toEqual({
      kind: "failed",
      reason: "out of memory",
    });
    const slow = await run("sleep 30", { timeoutMs: 200 });
    expect(slow).toEqual({ kind: "failed", reason: "timeout after 200 ms" });
    const loud = await run("yes '[[[[' | head -c 5000000", { maxOutputBytes: 100_000 });
    expect(loud.kind).toBe("failed");
    expect(loud.kind === "failed" && loud.reason).toContain("output over");
  });

  it("round-trips the cache and ignores a damaged one", () => {
    const data = tmp("codeplumb-kondo-cache-");
    const analysis = parseKondoOutput(readFileSync(recorded, "utf8"));
    if (!analysis) throw new Error("recorded analysis unreadable");
    writeKondoCache(data, "r", { hashes: { "a.clj": "h" }, analysis });
    const back = readKondoCache(data, "r");
    expect(back?.hashes).toEqual({ "a.clj": "h" });
    expect(back?.analysis).toEqual(analysis);
    expect(readKondoCache(data, "other")).toBeNull();
    writeFileSync(join(data, "scip", "r", "clojure.kondo.json"), "{garbled");
    expect(readKondoCache(data, "r")).toBeNull();
  });
});

interface Out {
  edges: EdgeRecord[];
  warnings: string[];
  runs: unknown;
}

async function indexFixture(env: string | undefined): Promise<Out & { dir: string; data: string }> {
  const fx = await materializeFixture("clojure-basic");
  fixtures.push(fx);
  const data = tmp("codeplumb-kondo-data-");
  if (env !== undefined) vi.stubEnv("CODEPLUMB_SCIP_CLOJURE", env);
  const warnings: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((s) => {
    warnings.push(String(s));
    return true;
  });
  const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  const summary = await indexRepo(paths, { layer: "main" });
  const s = openStore(paths.dbPath);
  try {
    const g = dumpGraph(s);
    return {
      edges: g.edges as EdgeRecord[],
      warnings,
      runs: (summary as { precise?: unknown }).precise,
      dir: fx.dir,
      data,
    };
  } finally {
    s.close();
  }
}

const short = (id: string): string => id.replace(/^(sym|file|ws):[^:]+:/, "");
const pair = (e: EdgeRecord): string => `${short(e.src)} -> ${short(e.dst)}`;

describe("indexing fixtures/clojure-basic with a recorded analysis", () => {
  it("writes precise calls, references and imports edges and keeps the rest", async () => {
    const r = await indexFixture(printing());
    const precise = r.edges.filter((e) => e.source === "scip");
    const calls = precise.filter((e) => e.kind === "calls");
    expect(calls.every((e) => e.confidence === "high")).toBe(true);
    const callPairs = calls.map(pair);
    expect(callPairs).toContain("app/src/acme/app/main.clj#run -> core/src/acme/core/shapes.clj#circle");
    expect(callPairs).toContain("app/src/acme/app/main.clj#run -> core/src/acme/core/util.cljc#clamp");
    expect(callPairs).toContain("app/src/acme/app/main.clj#-main -> app/src/acme/app/main.clj#run");
    expect(callPairs).toContain("app/src/acme/app/main.clj#run -> core/src/acme/core/shapes.clj#Shape.area");
    expect(callPairs).toContain("app/src/acme/app/main.clj#run -> app/src/acme/app/report.clj#print-report");
    // A var used as a value (no arity: the protocol `Shape` named in `(defrecord Circle [r] Shape ...)`) is a
    // reference, not a call; a referred name (`:refer [describe]` in report.clj's ns form) is an import and makes none.
    const refs = precise.filter((e) => e.kind === "references").map(pair);
    expect(refs).toContain("core/src/acme/core/shapes.clj -> core/src/acme/core/shapes.clj#Shape");
    expect(callPairs.some((p) => p.endsWith("#Shape"))).toBe(false);
    expect([...callPairs, ...refs].some((p) => p.startsWith("app/src/acme/app/report.clj ->"))).toBe(false);
    const imports = precise.filter((e) => e.kind === "imports").map(pair);
    expect(imports).toContain("app/src/acme/app/main.clj -> core/src/acme/core/shapes.clj");
    expect(imports).toContain("app/src/acme/app/main.clj -> app/src/acme/app/report.clj");
    expect(imports).toContain("ui/src/acme/ui/view.cljs -> core/src/acme/core/util.cljc");
    expect(imports.some((p) => p.includes("clojure.test"))).toBe(false);
    // `contains` and workspace edges are not replaced.
    expect(r.edges.some((e) => e.kind === "contains")).toBe(true);
    expect(r.edges.some((e) => e.kind === "depends_on")).toBe(true);
    expect(r.runs).toEqual([expect.objectContaining({ lang: "clojure", status: "ok" })]);
    expect(r.warnings.join("")).toBe("");
  });

  it("reads the cached analysis on a run that starts no indexer, and skips a changed file", async () => {
    const first = await indexFixture(printing());
    const paths = resolvePaths(first.dir, { HOME: join(first.data, "home"), CLAUDE_PLUGIN_DATA: first.data });
    // A targeted run never starts clj-kondo (the fake would be a missing binary here) and reads the cache.
    vi.stubEnv("CODEPLUMB_SCIP_CLOJURE", "/no/such/clj-kondo");
    await indexRepo(paths, { layer: "main", runIndexers: false });
    const s = openStore(paths.dbPath);
    try {
      const calls = (dumpGraph(s).edges as EdgeRecord[]).filter(
        (e) => e.source === "scip" && e.kind === "calls",
      );
      expect(calls.length).toBeGreaterThan(0);
    } finally {
      s.close();
    }
    // The file changes: its hash no longer matches the cache, so it keeps its inferred edges.
    writeFileSync(
      join(first.dir, "app/src/acme/app/main.clj"),
      `${readFileSync(join(first.dir, "app/src/acme/app/main.clj"), "utf8")}\n;; edit\n`,
    );
    await indexRepo(paths, { layer: "main", runIndexers: false });
    const s2 = openStore(paths.dbPath);
    try {
      const edges = dumpGraph(s2).edges as EdgeRecord[];
      const fromMain = edges.filter(
        (e) => e.kind === "calls" && short(e.src).startsWith("app/src/acme/app/main.clj#"),
      );
      expect(fromMain.length).toBeGreaterThan(0);
      expect(fromMain.every((e) => e.source !== "scip")).toBe(true);
    } finally {
      s2.close();
    }
  });

  it("keeps the resolver's edges with one line when clj-kondo is missing, and when it fails", async () => {
    const inferred = await indexFixture("/no/such/clj-kondo");
    expect(inferred.edges.some((e) => e.source === "scip")).toBe(false);
    expect(inferred.edges.some((e) => e.kind === "calls")).toBe(true);
    expect(inferred.warnings.join("")).toContain(
      "codeplumb: clj-kondo not found; clojure keeps inferred edges",
    );
    expect(inferred.runs).toEqual([expect.objectContaining({ lang: "clojure", status: "missing" })]);
    const failing = await indexFixture(fake("echo 'garbage'\nexit 0"));
    expect(failing.edges.some((e) => e.source === "scip")).toBe(false);
    expect(failing.edges.some((e) => e.kind === "calls")).toBe(true);
    expect(failing.warnings.join("")).toContain(
      "clj-kondo failed (unreadable output); clojure keeps inferred edges",
    );
  });
});

const realKondo = spawnSync("clj-kondo", ["--version"], { encoding: "utf8" }).status === 0;

describe.skipIf(!realKondo)("with clj-kondo on PATH", () => {
  it("produces precise edges on fixtures/clojure-basic", async () => {
    const r = await indexFixture(undefined);
    const calls = r.edges.filter((e) => e.source === "scip" && e.kind === "calls").map(pair);
    expect(calls).toContain("app/src/acme/app/main.clj#run -> core/src/acme/core/shapes.clj#circle");
    expect(r.edges.some((e) => e.source === "scip" && e.kind === "imports")).toBe(true);
    expect(r.runs).toEqual([expect.objectContaining({ lang: "clojure", status: "ok" })]);
  });
});
