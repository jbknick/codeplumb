import { describe, expect, it } from "vitest";
import type { Dump, DumpEdge, DumpSymbol } from "./eval-packs-score.js";
import { analyzedFiles, calledAt, type KondoTruth, scoreClojure } from "./eval-precise-clojure.js";

/** The 1-based column of `name` in `line` (its first occurrence after `after`). */
const colOf = (line: string, name: string, after = 0): number => line.indexOf(name, after) + 1;

describe("calledAt", () => {
  const at = (src: string, name: string, row = 1, after = 0): boolean => {
    const lines = src.split("\n");
    return calledAt(lines, row, colOf(lines[row - 1] as string, name, after));
  };
  it("is true for the head of a list or of #(...)", () => {
    expect(at("(f x)", "f")).toBe(true);
    expect(at("(map #(g %) xs)", "g")).toBe(true);
    expect(at("(let [a (h 1)] a)", "h")).toBe(true);
  });
  it("is false for an argument, a value in a vector or map, and a name in a string, comment or after a character", () => {
    expect(at("(map f xs)", "f", 1, 1)).toBe(false);
    expect(at("(def t {:k f})", "f", 1, 5)).toBe(false);
    expect(at("(def t [f])", "f", 1, 5)).toBe(false);
    expect(at('(str "(" f)', "f", 1, 4)).toBe(false);
    expect(at("(str \\( f)", "f", 1, 4)).toBe(false);
    expect(at("(a ; (f\n f)", "f", 2)).toBe(false);
  });
  it("is true for a step of a threading macro after the threaded value, not for the value", () => {
    expect(at("(-> x f)", "f")).toBe(true);
    expect(at("(some->> xs (map inc) g)", "g")).toBe(true);
    expect(at("(-> x)", "x")).toBe(false);
  });
  it("reads from the start of the top-level form over several lines", () => {
    const src = '(defn run [x]\n  (str "a\n b(" x)\n  (f x))';
    expect(at(src, "f", 4)).toBe(true);
    expect(at(src, "x", 3)).toBe(false);
  });
});

describe("analyzedFiles", () => {
  it("collects the files that entries of every bucket name", () => {
    const files = analyzedFiles({
      "var-definitions": [{ filename: "a.clj" }],
      "var-usages": [{ filename: "b.clj" }, { name: "x" }],
      "namespace-definitions": [{ filename: "c.cljs" }],
      "namespace-usages": "not a list",
      other: [{ filename: "d.clj" }],
    });
    expect([...files].sort()).toEqual(["a.clj", "b.clj", "c.cljs"]);
    expect(analyzedFiles(undefined).size).toBe(0);
  });
});

describe("scoreClojure", () => {
  const A = [
    "(ns app.a (:require [app.c :as c]))",
    "(declare later)",
    "(defn run [x]",
    "  (-> x c/helper later))",
    "(defn later [y] (c/helper y) (later y))",
    "(def table {:f c/helper})",
  ];
  const C = ["(defn helper [v] v)", "(def secret 1)"];
  const B = ["(ns app.c)", "(defn helper [v] v)"];
  const D = ["(ns app.d (:require [app.c :as c]))", "(defn go [] (c/helper 1))"];
  const text: Record<string, string[]> = { "src/a.clj": A, "src/c.clj": C, "src/b.cljs": B, "src/d.cljs": D };
  const sym = (id: string, fileId: string, name: string, line: number): DumpSymbol => ({
    id,
    fileId,
    name,
    kind: "function",
    lang: "clojure",
    startLine: line,
    endLine: line + (id === "s:run" ? 1 : 0),
  });
  const edge = (src: string, dst: string, kind: string, count = 1): DumpEdge => ({
    src,
    dst,
    kind,
    confidence: "certain",
    count,
    evidence: [],
  });
  const dump = (edges: DumpEdge[]): Dump => ({
    files: [
      { id: "f:a", path: "src/a.clj", lang: "clojure" },
      { id: "f:c", path: "src/c.clj", lang: "clojure" },
      { id: "f:b", path: "src/b.cljs", lang: "clojure" },
      { id: "f:d", path: "src/d.cljs", lang: "clojure" },
      { id: "f:t", path: "src/t.ts", lang: "typescript" },
    ],
    symbols: [
      sym("s:run", "f:a", "run", 3),
      sym("s:later", "f:a", "later", 5),
      sym("s:table", "f:a", "table", 6),
      sym("s:helper", "f:c", "helper", 1),
      sym("s:helper-cljs", "f:b", "helper", 2),
      sym("s:go", "f:d", "go", 2),
      sym("s:ts", "f:t", "ts", 1),
    ],
    edges,
  });
  const u = (
    filename: string,
    row: number,
    from: string,
    fromVar: string | undefined,
    to: string,
    name: string,
    after = 0,
  ) => ({
    filename,
    row,
    "name-row": row,
    "name-col": colOf(text[filename]?.[row - 1] ?? "", `${to === "app.c" ? "c/" : ""}${name}`, after),
    from,
    ...(fromVar ? { "from-var": fromVar } : {}),
    to,
    name,
  });
  const truth: KondoTruth = {
    varDefinitions: [
      { ns: "app.a", name: "later", filename: "src/a.clj", row: 2, "defined-by": "clojure.core/declare" },
      { ns: "app.a", name: "run", filename: "src/a.clj", row: 3 },
      { ns: "app.a", name: "later", filename: "src/a.clj", row: 5 },
      { ns: "app.a", name: "table", filename: "src/a.clj", row: 6 },
      { ns: "app.c", name: "helper", filename: "src/c.clj", row: 1 },
      { ns: "app.c", name: "secret", filename: "src/c.clj", row: 2 },
      { ns: "app.c", name: "helper", filename: "src/b.cljs", row: 2 },
      { ns: "app.d", name: "go", filename: "src/d.cljs", row: 2 },
    ],
    varUsages: [
      { ...u("src/a.clj", 1, "app.a", undefined, "app.c", "helper"), refer: true },
      u("src/a.clj", 4, "app.a", "run", "app.c", "helper"),
      u("src/a.clj", 4, "app.a", "run", "app.a", "later"),
      u("src/a.clj", 5, "app.a", "later", "app.c", "helper"),
      u("src/a.clj", 5, "app.a", "later", "app.a", "later", 20),
      u("src/a.clj", 6, "app.a", "table", "app.c", "helper"),
      u("src/d.cljs", 2, "app.d", "go", "app.c", "helper"),
      u("src/a.clj", 5, "app.a", "later", "clojure.core", "str"),
      u("src/gone.clj", 1, "app.g", undefined, "app.c", "helper"),
    ],
    files: ["src/a.clj", "src/c.clj", "src/b.cljs", "src/d.cljs"],
  };
  const read = (p: string): string | undefined => text[p]?.join("\n");
  const right = [
    edge("s:run", "s:helper", "calls"),
    edge("s:run", "s:later", "calls"),
    edge("s:later", "s:helper", "calls"),
    edge("s:table", "s:helper", "references"),
  ];

  it("scores usages by source, real target, platform and call or value; counts what it leaves out", () => {
    const s = scoreClojure(
      dump([
        ...right,
        // The ClojureScript file uses the ClojureScript helper: this edge to the Clojure one is wrong.
        edge("s:go", "s:helper", "calls"),
        edge("s:ts", "s:helper", "calls"),
        edge("f:a", "f:c", "imports"),
      ]),
      truth,
      read,
    );
    expect(s.recall).toEqual({ n: 4, d: 5 });
    expect(s.precision).toEqual({ n: 4, d: 5 });
    expect([s.external, s.notInGraph]).toEqual([1, 1]);
    // secret has no node; the declare is no definition of its own.
    expect(s.symbolRecall).toEqual({ n: 6, d: 7 });
  });

  it("matches every usage when the graph has the right edges, counted per usage", () => {
    const s = scoreClojure(dump([...right, edge("s:go", "s:helper-cljs", "calls")]), truth, read);
    expect(s.recall).toEqual({ n: 5, d: 5 });
    expect(s.precision).toEqual({ n: 5, d: 5 });
    const twice = scoreClojure(dump([...right, edge("s:go", "s:helper-cljs", "calls", 2)]), truth, read);
    expect(twice.precision).toEqual({ n: 5, d: 6 });
  });

  it("keeps a usage whose source has no node in the truth, unmatched", () => {
    const noGo = dump([...right, edge("s:go", "s:helper-cljs", "calls")]);
    noGo.symbols = noGo.symbols.filter((x) => x.id !== "s:go");
    noGo.edges = right;
    const s = scoreClojure(noGo, truth, read);
    expect(s.recall).toEqual({ n: 4, d: 5 });
    expect(s.precision).toEqual({ n: 4, d: 4 });
  });
});
