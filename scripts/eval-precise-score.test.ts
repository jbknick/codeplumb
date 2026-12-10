import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { mapScip, readScip, type ScipDocument } from "../packages/core/src/scip/index.js";
import type { Dump } from "./eval-packs-score.js";
import {
  type AuditSite,
  type BucketContext,
  bucketErrors,
  buildAuditSample,
  descriptors,
  drawSample,
  ERROR_BUCKETS,
  emptyBucketCounts,
  formatAudit,
  formatAuditResult,
  formatBucketTables,
  initializerIsFunction,
  isInvocation,
  mergedDocuments,
  parseAuditResult,
  scoreEdges,
  toNewlineLines,
  wilson,
} from "./eval-precise-score.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const fixture = join(here, "../fixtures/scip/pnpm-turbo.scip");
const fixtureRoot = join(here, "../fixtures/pnpm-turbo");

async function* from(docs: ScipDocument[]) {
  for (const d of docs) yield d;
}

const sym = (path: string, descriptor: string) => `scip-typescript npm pkg 1.0 \`${path}\`/${descriptor}`;
const TARGET = sym("src/b.ts", "target().");
const KIND = sym("src/b.ts", "Kind#");

const sources: Record<string, string> = {
  "src/a.ts": [
    "export function caller() {",
    "  target();",
    "}",
    "export function other() {",
    "  let k: Kind;",
    "  target();",
    "}",
    "target();",
  ].join("\n"),
  "src/b.ts": ["export function target() {", "  target();", "}", "", "export class Kind {}"].join("\n"),
};

const occ = (
  line: number,
  start: number,
  end: number,
  symbol: string,
  roles = 0,
  enclosing?: [number, number, number, number],
) => ({
  line,
  startCharacter: start,
  endLine: line,
  endCharacter: end,
  symbol,
  roles,
  ...(enclosing ? { enclosing } : {}),
});

function documents(withEnclosing: boolean): ScipDocument[] {
  const e = <T>(v: T): T | undefined => (withEnclosing ? v : undefined);
  return [
    {
      path: "src/a.ts",
      language: "TypeScript",
      positionEncoding: 2,
      symbols: [
        { symbol: sym("src/a.ts", "caller()."), kind: 17, displayName: "caller" },
        { symbol: sym("src/a.ts", "other()."), kind: 17, displayName: "other" },
      ],
      occurrences: [
        occ(0, 16, 22, sym("src/a.ts", "caller()."), 1, e([0, 0, 2, 1])),
        occ(1, 2, 8, TARGET),
        occ(3, 16, 21, sym("src/a.ts", "other()."), 1, e([3, 0, 6, 1])),
        occ(4, 9, 13, KIND),
        occ(5, 2, 8, TARGET),
        occ(7, 0, 6, TARGET),
        occ(4, 6, 7, "local 1"),
      ],
    },
    {
      path: "src/b.ts",
      language: "TypeScript",
      positionEncoding: 2,
      symbols: [
        { symbol: TARGET, kind: 17, displayName: "target" },
        { symbol: KIND, kind: 7, displayName: "Kind" },
      ],
      occurrences: [
        occ(0, 16, 22, TARGET, 1, e([0, 0, 2, 1])),
        occ(1, 2, 8, TARGET),
        occ(4, 13, 17, KIND, 1, e([4, 0, 4, 19])),
        occ(1, 2, 8, "scip-typescript npm lodash 4.0 `x`/map()."),
      ],
    },
  ];
}

const dump = (edges: Dump["edges"]): Dump => ({
  files: [
    { id: "fa", path: "src/a.ts", lang: "typescript" },
    { id: "fb", path: "src/b.ts", lang: "typescript" },
  ],
  symbols: [
    {
      id: "caller",
      fileId: "fa",
      name: "caller",
      kind: "function",
      lang: "typescript",
      startLine: 1,
      endLine: 3,
    },
    {
      id: "other",
      fileId: "fa",
      name: "other",
      kind: "function",
      lang: "typescript",
      startLine: 4,
      endLine: 7,
    },
    {
      id: "target",
      fileId: "fb",
      name: "target",
      kind: "function",
      lang: "typescript",
      startLine: 1,
      endLine: 3,
    },
    { id: "Kind", fileId: "fb", name: "Kind", kind: "class", lang: "typescript", startLine: 5, endLine: 5 },
  ],
  edges,
});

const edge = (src: string, dst: string, kind: string, count = 1): Dump["edges"][number] => ({
  src,
  dst,
  kind,
  confidence: "high",
  count,
  evidence: [],
  source: "scip",
});

const graph = [
  edge("caller", "target", "calls"), // correct
  edge("other", "Kind", "calls"), // wrong kind: the truth is a type reference
  edge("fa", "target", "calls"), // the file-level reference
  // missing: other -> target
];

describe("scoreEdges on a hand-built dump", () => {
  for (const withEnclosing of [true, false]) {
    it(`counts a correct, a wrong-kind and a missing edge, a file-level one, and ignores a self reference (${withEnclosing ? "enclosing_range" : "syntax tree"})`, async () => {
      const s = await scoreEdges(dump(graph), from(documents(withEnclosing)), "ts", (p) => sources[p]);
      expect(s.truth).toBe(4);
      expect(s.graph).toBe(3);
      expect(s.recall).toEqual({ n: 2, d: 4 });
      expect(s.precision).toEqual({ n: 2, d: 3 });
      expect(s.byClass.invoke).toEqual({ truth: 3, graph: 3, matched: 2 });
      expect(s.byClass.type).toEqual({ truth: 1, graph: 0, matched: 0 });
      expect(s.byClass.value).toEqual({ truth: 0, graph: 0, matched: 0 });
      expect(s.outOfScope.self).toBe(1);
      expect(s.outOfScope.external).toBe(1);
      expect(s.srcFromTree).toEqual(withEnclosing ? { n: 0, d: 4 } : { n: 4, d: 4 });
      expect(s.symbolRecall).toEqual({ n: 4, d: 4 });
    });
  }

  it("scores a graph that equals the truth at 100% and ignores non-scip edges", async () => {
    const full = [...graph.slice(0, 1), edge("other", "Kind", "references_type"), graph[2] as never];
    full.push(edge("other", "target", "calls"));
    full.push({ ...edge("other", "Kind", "calls", 9), source: "ast" });
    const s = await scoreEdges(dump(full), from(documents(true)), "ts", (p) => sources[p]);
    expect(s.recall).toEqual({ n: 4, d: 4 });
    expect(s.precision).toEqual({ n: 4, d: 4 });
  });

  it("caps a triple at min(truth, graph)", async () => {
    const s = await scoreEdges(
      dump([edge("caller", "target", "calls", 5)]),
      from(documents(true)),
      "ts",
      (p) => sources[p],
    );
    expect(s.recall).toEqual({ n: 1, d: 4 });
    expect(s.precision).toEqual({ n: 1, d: 5 });
  });
});

describe("scoreEdges on an index written in two shards", () => {
  it("scores a reference whose definition is in the other shard, and lets the first document of a path win", async () => {
    const [a, b] = documents(true) as [ScipDocument, ScipDocument];
    // Shard 1 holds the definitions (src/b.ts); shard 2 holds the references (src/a.ts) and a copy of src/b.ts.
    const merged = mergedDocuments([from([b]), from([a, { ...b, occurrences: [] }])]);
    const full = [...graph.slice(0, 1), edge("other", "Kind", "references_type")];
    full.push(edge("other", "target", "calls"), graph[2] as never);
    const s = await scoreEdges(dump(full), merged, "ts", (p) => sources[p]);
    expect(s.truth).toBe(4);
    expect(s.recall).toEqual({ n: 4, d: 4 });
    expect(s.precision).toEqual({ n: 4, d: 4 });
    const alone = await scoreEdges(dump(full), from([a]), "ts", (p) => sources[p]);
    expect(alone.truth).toBe(0); // the references do not score without the shard that defines their target
  });
});

describe("scoreEdges when two packages share a name and version", () => {
  it("resolves a symbol both define to the definition in the reference's own package", async () => {
    // Two copies of the package (a copied package.json): the same symbols, defined once in each.
    const apps = ["apps/one", "apps/two"];
    const docs = apps.flatMap((app) => documents(true).map((d) => ({ ...d, path: `${app}/${d.path}` })));
    const text = Object.fromEntries(
      apps.flatMap((app) => Object.entries(sources).map(([p, t]) => [`${app}/${p}`, t] as const)),
    );
    const base = dump([]);
    const twice: Dump = {
      files: apps.flatMap((app) =>
        base.files.map((f) => ({ ...f, id: `${app}:${f.id}`, path: `${app}/${f.path}` })),
      ),
      symbols: apps.flatMap((app) =>
        base.symbols.map((n) => ({ ...n, id: `${app}:${n.id}`, fileId: `${app}:${n.fileId}` })),
      ),
      edges: apps.flatMap((app) => [
        edge(`${app}:caller`, `${app}:target`, "calls"),
        edge(`${app}:other`, `${app}:Kind`, "references_type"),
        edge(`${app}:other`, `${app}:target`, "calls"),
        edge(`${app}:fa`, `${app}:target`, "calls"),
      ]),
    };
    const s = await scoreEdges(twice, from(docs), "ts", (p) => text[p]);
    expect(s.recall).toEqual({ n: 8, d: 8 });
    expect(s.precision).toEqual({ n: 8, d: 8 });
  });
});

describe("scoreEdges definition kinds", () => {
  it("counts a StaticMethod (80) definition as callable and a StaticProperty (81) one as not", async () => {
    const src = ["class A {", "  static run() {}", "  static flag = 1;", "}"].join("\n");
    const run = sym("src/s.ts", "A#run().");
    const flag = sym("src/s.ts", "A#flag.");
    const docs: ScipDocument[] = [
      {
        path: "src/s.ts",
        language: "TypeScript",
        positionEncoding: 2,
        symbols: [
          { symbol: run, kind: 80, displayName: "run" },
          { symbol: flag, kind: 81, displayName: "flag" },
        ],
        occurrences: [occ(1, 9, 12, run, 1), occ(2, 9, 13, flag, 1)],
      },
    ];
    const node = (name: string, startLine: number) => ({
      id: name,
      fileId: "fs",
      name,
      kind: "method",
      lang: "typescript",
      startLine,
      endLine: startLine,
    });
    const d: Dump = {
      files: [{ id: "fs", path: "src/s.ts", lang: "typescript" }],
      symbols: [node("run", 2), node("flag", 3)],
      edges: [],
    };
    const s = await scoreEdges(d, from(docs), "ts", () => src);
    // Only the StaticMethod is an S1 definition; the StaticProperty is not counted.
    expect(s.symbolRecall).toEqual({ n: 1, d: 1 });
  });

  it("counts a class property whose initializer is a function as callable, as the parser makes it a method", async () => {
    const src = ["class A {", "  run = <T>(x: T): T => x;", "  size = 1;", "}", "new A().run(1);"].join("\n");
    const owner = sym("src/s.ts", "A#");
    const run = sym("src/s.ts", "A#run.");
    const size = sym("src/s.ts", "A#size.");
    const docs: ScipDocument[] = [
      {
        path: "src/s.ts",
        language: "TypeScript",
        positionEncoding: 2,
        symbols: [
          { symbol: owner, kind: 7, displayName: "A" },
          { symbol: run, kind: 41, displayName: "run" },
          { symbol: size, kind: 41, displayName: "size" },
        ],
        occurrences: [
          occ(0, 6, 7, owner, 1),
          occ(1, 2, 5, run, 1),
          occ(2, 2, 6, size, 1),
          occ(4, 8, 11, run, 0),
        ],
      },
    ];
    const node = (name: string, kind: string, startLine: number, endLine: number) => ({
      id: name,
      fileId: "fs",
      name,
      kind,
      lang: "typescript",
      startLine,
      endLine,
    });
    const d: Dump = {
      files: [{ id: "fs", path: "src/s.ts", lang: "typescript" }],
      symbols: [node("A", "class", 1, 4), node("A.run", "method", 2, 2)],
      edges: [edge("fs", "A.run", "calls")],
    };
    const s = await scoreEdges(d, from(docs), "ts", () => src);
    // `run` is S1 with its own node (the call from the file matches); `size` stays a member of A.
    expect(s.symbolRecall).toEqual({ n: 2, d: 2 });
    expect(s.byClass.invoke).toEqual({ truth: 1, graph: 1, matched: 1 });
  });
});

describe("scoreEdges members (S2)", () => {
  const src = ["class A {", "  size: number;", "}", "function use(a: A) {", "  return a.size;", "}"].join(
    "\n",
  );
  const owner = sym("src/s.ts", "A#");
  const field = sym("src/s.ts", "A#size.");
  const docs = (): ScipDocument[] => [
    {
      path: "src/s.ts",
      language: "TypeScript",
      positionEncoding: 2,
      symbols: [
        { symbol: owner, kind: 7, displayName: "A" },
        { symbol: field, kind: 15, displayName: "size" },
      ],
      occurrences: [occ(0, 6, 7, owner, 1), occ(1, 2, 6, field, 1), occ(4, 11, 15, field, 0)],
    },
  ];
  const node = (name: string, kind: string, startLine: number, endLine: number) => ({
    id: name,
    fileId: "fs",
    name,
    kind,
    lang: "typescript",
    startLine,
    endLine,
  });
  const dump = (edges: Dump["edges"]): Dump => ({
    files: [{ id: "fs", path: "src/s.ts", lang: "typescript" }],
    symbols: [node("A", "class", 1, 3), node("use", "function", 4, 6)],
    edges,
  });

  it("takes a read of a field as a type edge to the owning type", async () => {
    const s = await scoreEdges(dump([edge("use", "A", "references_type")]), from(docs()), "ts", () => src);
    expect(s.truth).toBe(1);
    expect(s.byClass.type).toEqual({ truth: 1, graph: 1, matched: 1 });
    expect(s.outOfScope.S2).toBe(0);
    expect(s.recall).toEqual({ n: 1, d: 1 });
  });

  it("leaves a field with no owning type definition out of scope", async () => {
    const d = docs();
    (d[0] as ScipDocument).occurrences = (d[0] as ScipDocument).occurrences.filter((o) => o.symbol !== owner);
    const s = await scoreEdges(dump([]), from(d), "ts", () => src);
    expect(s.truth).toBe(0);
    expect(s.outOfScope.S2).toBe(1);
  });

  it("gives a property of a parameter's type literal no owner: it is no member of the class", async () => {
    const a = ["class A {", "  find({ id }: { id: string }) {}", "}"].join("\n");
    const b = ["function use(x: A) {", "  x.find({ id: 'x' });", "}"].join("\n");
    const cls = sym("src/a.ts", "A#");
    const find = sym("src/a.ts", "A#find().");
    const prop = sym("src/a.ts", "A#find().(`{ id }`)typeLiteral3:id.");
    const d: ScipDocument[] = [
      {
        path: "src/a.ts",
        language: "TypeScript",
        positionEncoding: 2,
        symbols: [
          { symbol: cls, kind: 7, displayName: "A" },
          { symbol: find, kind: 26, displayName: "find" },
          { symbol: prop, kind: 41, displayName: "id" },
        ],
        occurrences: [occ(0, 6, 7, cls, 1), occ(1, 2, 6, find, 1), occ(1, 17, 19, prop, 1)],
      },
      {
        path: "src/b.ts",
        language: "TypeScript",
        positionEncoding: 2,
        symbols: [],
        occurrences: [occ(1, 4, 8, find, 0), occ(1, 11, 13, prop, 0)],
      },
    ];
    const at = (name: string, kind: string, fileId: string, startLine: number, endLine: number) => ({
      id: name,
      fileId,
      name,
      kind,
      lang: "typescript",
      startLine,
      endLine,
    });
    const graph: Dump = {
      files: [
        { id: "fa", path: "src/a.ts", lang: "typescript" },
        { id: "fb", path: "src/b.ts", lang: "typescript" },
      ],
      symbols: [
        at("A", "class", "fa", 1, 3),
        at("A.find", "method", "fa", 2, 2),
        at("use", "function", "fb", 1, 3),
      ],
      edges: [edge("use", "A.find", "calls")],
    };
    const s = await scoreEdges(graph, from(d), "ts", (path) => (path === "src/a.ts" ? a : b));
    // Only the call is truth; `id` would otherwise be a type edge from `use` to A.
    expect(s.recall).toEqual({ n: 1, d: 1 });
    expect(s.outOfScope.S2).toBe(1);
  });
});

describe("isInvocation", () => {
  const call = (
    line: string,
    name: string,
    lang: Parameters<typeof isInvocation>[4],
    next = "",
    path = "",
  ) => {
    const at = line.indexOf(name);
    return isInvocation([line, next], 0, at, at + name.length, lang, path);
  };
  it("reads the call rules of each language", () => {
    expect(call("x = f(1)", "f", "ts")).toBe(true);
    expect(call("x = f<T>(1)", "f", "ts")).toBe(true);
    expect(call("x = f", "f", "ts")).toBe(false);
    expect(call("x = new Foo", "Foo", "ts")).toBe(true);
    expect(call("x = new Foo<T>()", "Foo", "java")).toBe(true);
    expect(call("x = f[int](1)", "f", "go")).toBe(true);
    expect(call("x = f::<u8>(1)", "f", "rust")).toBe(true);
    expect(call("vec![1]", "vec", "rust")).toBe(true);
    expect(call("println!(x)", "println", "rust")).toBe(true);
    expect(call("@app.route", "route", "python")).toBe(true);
    expect(call("x = route", "route", "python")).toBe(false);
    expect(call("  foo", "foo", "ts", "    (1)")).toBe(true);
    expect(call("  foo", "foo", "ts", "    bar")).toBe(false);
    expect(call("return <Foo />", "Foo", "ts", "", "a.tsx")).toBe(true);
    expect(call("const a: Array<Foo>", "Foo", "ts", "", "a.tsx")).toBe(false);
    // A closing tag, also right after JSX text; a comparison is no tag.
    expect(call("<Foo>Edit profile</Foo>", "Foo", "ts", "", "a.tsx")).toBe(true);
    expect(call("x = a<Foo", "Foo", "ts", "", "a.tsx")).toBe(false);
  });

  it("reads Python decorators and Rust patterns", () => {
    // The decorator calls the last name of its path: `prop` is read, `setter` is called.
    expect(call("@prop.setter", "prop", "python")).toBe(false);
    expect(call("@prop.setter", "setter", "python")).toBe(true);
    expect(call("x = Widget[int](3)", "Widget", "python")).toBe(true);
    for (const line of [
      "let Foo(v) = m;",
      "if let Some(Foo(v)) = x {",
      "fn f(Foo(m): Foo<T>) {",
      "Foo(r) => r,",
    ]) {
      expect(call(line, "Foo", "rust"), line).toBe(false);
    }
    expect(call("let m = Foo(2.0);", "Foo", "rust")).toBe(true);
  });
});

describe("scoreEdges on the pnpm-turbo fixture index", () => {
  it("scores the edges mapScip writes for it (recorded numbers)", async () => {
    const docs: ScipDocument[] = [];
    for await (const it of readScip(fixture)) if (it.kind === "document") docs.push(it.document);
    const files: Dump["files"] = [];
    const symbols: Dump["symbols"] = [];
    const text = new Map<string, string>();
    for (const d of docs) {
      let src: string;
      try {
        src = readFileSync(join(fixtureRoot, d.path), "utf8");
      } catch {
        continue;
      }
      if (d.path.endsWith(".gen.ts")) continue;
      text.set(d.path, src);
      const fileId = `f${files.length}`;
      files.push({ id: fileId, path: d.path, lang: "typescript" });
      const lines = src.split("\n");
      const kinds = new Map(d.symbols.map((s) => [s.symbol, s.kind]));
      for (const o of d.occurrences) {
        if ((o.roles & 1) === 0 || o.symbol.startsWith("local ")) continue;
        const k = kinds.get(o.symbol) ?? 0;
        if (![7, 11, 17, 21, 26, 55].includes(k) || o.line !== o.endLine) continue;
        const name = lines[o.line]?.slice(o.startCharacter, o.endCharacter) ?? "";
        let depth = 0;
        let end = o.line;
        for (let i = o.line; i < Math.min(lines.length, o.line + 400); i++) {
          for (const c of lines[i] ?? "") depth += c === "{" ? 1 : c === "}" ? -1 : 0;
          end = i;
          if (depth <= 0 && (i > o.line || /[{;]/.test(lines[i] ?? ""))) break;
        }
        symbols.push({
          id: `s${symbols.length}`,
          fileId,
          name,
          kind:
            k === 7 ? "class" : k === 21 ? "interface" : k === 11 ? "enum" : k === 55 ? "type" : "function",
          lang: "typescript",
          startLine: o.line + 1,
          endLine: end + 1,
        });
      }
    }
    // The graph: what mapScip writes for these symbols.
    const bySym = new Map<string, Dump["symbols"]>();
    for (const s of symbols) bySym.set(s.fileId, [...(bySym.get(s.fileId) ?? []), s]);
    const result = await mapScip(
      fixture,
      (p) => {
        const f = files.find((x) => x.path === p);
        if (!f) return undefined;
        return {
          id: f.id,
          source: text.get(p) as string,
          contentHash: "",
          mtimeMs: 0,
          symbols: (bySym.get(f.id) ?? []).map((s) => ({
            id: s.id,
            name: s.name,
            kind: s.kind as never,
            startLine: s.startLine,
            endLine: s.endLine,
          })),
        };
      },
      { ignoreMtime: true },
    );
    const edges: Dump["edges"] = [...result.edges.values()].flat().map((e) => ({
      src: e.src,
      dst: e.dst,
      kind: e.kind,
      confidence: e.confidence,
      count: e.count,
      evidence: e.evidence,
      source: "scip",
    }));
    const d: Dump = { files, symbols, edges };
    const s = await scoreEdges(d, from(docs), "ts", (p) => text.get(p));
    // Recorded: every edge matches. The import statements are out of scope (58 occurrences), and the 4 value
    // references at file level are `references` edges from the file.
    expect(s.recall).toEqual({ n: 16, d: 16 });
    expect(s.precision).toEqual({ n: 16, d: 16 });
    expect(s.byClass.invoke).toEqual({ truth: 12, graph: 12, matched: 12 });
    expect(s.byClass.value).toEqual({ truth: 4, graph: 4, matched: 4 });
    expect(s.outOfScope.import).toBe(58);
    expect(s.srcFromTree).toEqual({ n: 4, d: 16 });
  });
});

describe("the human audit", () => {
  const sites: AuditSite[] = Array.from({ length: 50 }, (_, i) => ({
    path: "a.ts",
    line: i + 1,
    src: `s${i}`,
    dst: `d${i}`,
    cls: "invoke" as const,
  }));

  it("draws the same sample for the same seed, a different one for another, without repeats", () => {
    const a = drawSample(sites, 10, 7);
    expect(drawSample(sites, 10, 7)).toEqual(a);
    expect(drawSample(sites, 10, 8)).not.toEqual(a);
    expect(new Set(a.map((x) => x.line)).size).toBe(10);
    expect(drawSample(sites, 100, 7)).toHaveLength(50);
    expect(sites[0]?.line).toBe(1);
  });

  it("computes the Wilson interval: 0 of 100 has an upper bound of about 3.7%", () => {
    const w = wilson(0, 100);
    expect(w.lower).toBe(0);
    expect(w.upper).toBeCloseTo(0.037, 3);
    expect(w.upper).toBeLessThan(0.04);
    expect(wilson(1, 200).upper).toBeLessThan(0.03);
    const half = wilson(50, 100);
    expect(half.lower).toBeCloseTo(0.4038, 3);
    expect(half.upper).toBeCloseTo(0.5962, 3);
    expect(wilson(0, 0)).toEqual({ lower: 0, upper: 1 });
  });

  it("writes a checklist and reads the checked file back", () => {
    const sample = buildAuditSample("repo", "ts", { truth: sites, graph: sites.slice(0, 5) }, 4, 1, () =>
      Array.from({ length: 60 }, (_, i) => `  line ${i + 1}`).join("\n"),
    );
    expect(sample.truth).toHaveLength(4);
    expect(sample.graph).toHaveLength(4);
    const text = formatAudit([sample]);
    expect(text).toContain("## repo (ts)");
    expect(text).toContain("### truth edges (4 of 50)");
    expect(text.match(/^- \[ \] /gm)).toHaveLength(8);
    expect(text).toMatch(/- \[ \] `a\.ts:\d+` \| line \d+ \| s\d+ -> d\d+ \(invoke\)/);
    let n = 0;
    const checked = text.replace(/^- \[ \]/gm, () => (n++ === 2 ? "- [!]" : "- [x]"));
    const tallies = parseAuditResult(checked);
    expect(tallies).toEqual([
      { lang: "ts", kind: "truth", correct: 3, wrong: 1, unchecked: 0 },
      { lang: "ts", kind: "graph", correct: 4, wrong: 0, unchecked: 0 },
    ]);
    const section = formatAuditResult(tallies);
    expect(section).toContain("| ts | graph edges | 4 | 0 | 0.00% |");
    expect(section).toContain("| ts | truth edges | 4 | 1 | 25.00% |");
  });
});

describe("descriptors: quoted names inside brackets and parentheses", () => {
  const full = (d: string): string => `scip-typescript npm @acme/web 0.0.0 ${d}`;
  const last = (d: string) => descriptors(full(d))?.at(-1);
  it("reads a closer inside a quoted name in parentheses", () => {
    expect(last("f().(`a)b`)")).toEqual({ name: "a)b", suffix: "parameter" });
  });
  it("reads a closer inside a quoted name in brackets", () => {
    expect(last("impl#[`T]`]")).toEqual({ name: "T]", suffix: "typeParameter" });
  });
  it("reads a doubled backtick as one backtick", () => {
    expect(last("f().(`a``)b`)")).toEqual({ name: "a`)b", suffix: "parameter" });
  });
  it("gives undefined for an unterminated quote or a quote not followed by the closer", () => {
    expect(descriptors(full("f().(`a)b)"))).toBeUndefined();
    expect(descriptors(full("f().(`ab`x"))).toBeUndefined();
  });
});

describe("error buckets", () => {
  const site = (
    path: string,
    line: number,
    srcId: string,
    dstId: string,
    cls: AuditSite["cls"] = "invoke",
    extra: Partial<AuditSite> = {},
  ): AuditSite => ({ path, line, src: srcId, dst: dstId, srcId, dstId, cls, ...extra });
  const ctx: BucketContext = {
    hasDocument: (p) => p !== "unindexed.ts",
    isStale: (p) => p === "stale.ts",
    hasNode: (id) => !id.startsWith("scip:"),
  };
  const bucketsOf = (truth: AuditSite[], graph: AuditSite[]) => {
    const e = bucketErrors(truth, graph, ctx);
    return { fp: e.fp.map((x) => x.bucket), fn: e.fn.map((x) => x.bucket), e };
  };

  it("puts a file without a document or with a stale one first", () => {
    const r = bucketsOf(
      [site("unindexed.ts", 1, "a", "scip:x"), site("stale.ts", 2, "a", "b")],
      [site("stale.ts", 3, "a", "c")],
    );
    expect(r.fn).toEqual(["stale-or-unindexed", "stale-or-unindexed"]);
    expect(r.fp).toEqual(["stale-or-unindexed"]);
  });

  it("calls a truth edge whose target is no node of the graph a missing node", () => {
    const r = bucketsOf([site("a.ts", 1, "a", "scip:pkg b().")], []);
    expect(r.fn).toEqual(["missing-node"]);
    expect(bucketsOf([], [site("a.ts", 1, "a", "scip:b")]).fp).toEqual(["other"]);
  });

  it("calls the same occurrence with another source or target a wrong node, on both sides", () => {
    const r = bucketsOf([site("a.ts", 5, "a", "b")], [site("a.ts", 5, "a", "c")]);
    expect(r.fn).toEqual(["wrong-node"]);
    expect(r.fp).toEqual(["wrong-node"]);
  });

  it("calls the same source and target with another class an edge-kind error", () => {
    const r = bucketsOf([site("a.ts", 5, "a", "b", "invoke")], [site("a.ts", 9, "a", "b", "value")]);
    expect(r.fn).toEqual(["edge-kind"]);
    expect(r.fp).toEqual(["edge-kind"]);
  });

  it("leaves the rest in other, and does not count matched edges", () => {
    const r = bucketsOf(
      [site("a.ts", 1, "a", "b"), site("a.ts", 2, "a", "c")],
      [site("a.ts", 1, "a", "b"), site("a.ts", 7, "x", "y", "type")],
    );
    expect(r.fn).toEqual(["other"]);
    expect(r.fp).toEqual(["other"]);
  });

  it("gives every error of a mixed list exactly one bucket, weighted by the excess count", () => {
    const truth = [
      site("unindexed.ts", 1, "a", "b"),
      site("a.ts", 2, "a", "scip:z"),
      site("a.ts", 3, "a", "b"),
      site("a.ts", 4, "a", "c", "invoke"),
      site("a.ts", 6, "a", "d"),
      site("a.ts", 6, "a", "d"),
      site("a.ts", 8, "a", "e"),
    ];
    const graph = [
      site("a.ts", 3, "a", "q"),
      site("a.ts", 4, "a", "c", "value"),
      site("a.ts", 6, "a", "d", "invoke", { count: 1 }),
      site("a.ts", 20, "a", "f", "invoke", { count: 3 }),
    ];
    const { e } = bucketsOf(truth, graph);
    expect(e.fn.map((x) => x.bucket)).toEqual([
      "stale-or-unindexed",
      "missing-node",
      "wrong-node",
      "edge-kind",
      "other",
      "other",
    ]);
    expect(e.fp.map((x) => [x.bucket, x.weight])).toEqual([
      ["wrong-node", 1],
      ["edge-kind", 1],
      ["other", 3],
    ]);
    const sum = ERROR_BUCKETS.reduce((n, b) => n + e.counts[b].fp + e.counts[b].fn, 0);
    expect(sum).toBe(e.fp.reduce((n, x) => n + x.weight, 0) + e.fn.reduce((n, x) => n + x.weight, 0));
    expect(e.counts.other).toEqual({ fp: 3, fn: 2 });
  });

  it("lists bucketed false positives and false negatives in the audit file, apart from the checkboxes", () => {
    const truth = [site("a.ts", 1, "a", "scip:s", "invoke", { symbol: "pkg s()." })];
    const graph = [site("a.ts", 2, "x", "y")];
    const errors = bucketErrors(truth, graph, ctx);
    const sample = buildAuditSample("repo", "ts", { truth, graph }, 5, 1, () => "line", errors);
    expect(sample.buckets).toEqual(errors.counts);
    const text = formatAudit([sample]);
    expect(text).toContain("### false positives by bucket (1 of 1)");
    expect(text).toContain("- other | `a.ts:2` | symbol (none) | graph x -> y | x -> y (invoke)");
    expect(text).toContain("- missing-node | `a.ts:1` | symbol pkg s(). | graph a -> scip:s");
    expect(parseAuditResult(text.replace(/^- \[ \]/gm, "- [x]"))).toEqual([
      { lang: "ts", kind: "truth", correct: 1, wrong: 0, unchecked: 0 },
      { lang: "ts", kind: "graph", correct: 1, wrong: 0, unchecked: 0 },
    ]);
  });

  it("prints one table per language with shares", () => {
    const c = emptyBucketCounts();
    c.other.fp = 3;
    c["edge-kind"].fn = 1;
    const out = formatBucketTables([["go", c]]).join("\n");
    expect(out).toContain("### go");
    expect(out).toContain("| other | 3 | 0 | 75.0% |");
    expect(out).toContain("| edge-kind | 0 | 1 | 25.0% |");
  });

  it("scoreEdges returns the buckets when sites are collected", async () => {
    const docs: ScipDocument[] = [];
    for await (const it of readScip(fixture)) if (it.kind === "document") docs.push(it.document);
    const dump: Dump = { files: [], symbols: [], edges: [] };
    const score = await scoreEdges(dump, from(docs), "ts", () => undefined, true);
    expect(score.errors?.fp).toEqual([]);
    expect(score.errors?.fn).toEqual([]);
  });

  it("scores the same whether or not sites are collected", async () => {
    const docs: ScipDocument[] = [];
    for await (const it of readScip(fixture)) if (it.kind === "document") docs.push(it.document);
    const dump: Dump = { files: [], symbols: [], edges: [] };
    const off = await scoreEdges(dump, from(docs), "ts", () => undefined, false);
    const on = await scoreEdges(dump, from(docs), "ts", () => undefined, true);
    expect(off.errors).toBeUndefined();
    expect(on.errors).toBeDefined();
    expect([off.precision, off.recall, off.symbolRecall]).toEqual([on.precision, on.recall, on.symbolRecall]);
  });
});

describe("initializerIsFunction", () => {
  const fn = (src: string): boolean => {
    const lines = src.split("\n");
    const end = (lines[0] as string).indexOf("X") + 1;
    return initializerIsFunction(lines, 0, end);
  };

  it("reads a type annotation with its brackets, and finds no initializer after a property that has none", () => {
    expect(fn("  X: Handler = () => 1;")).toBe(true);
    expect(fn("const X: (a: number) => void = (a) => {};")).toBe(true);
    expect(fn("  X: {\n    a: string\n  } = () => 1")).toBe(true);
    expect(fn("  X: A\n    | B = () => 1")).toBe(true);
    expect(fn("  X?: () => void")).toBe(false);
    // An interface member: the `=` of a later line belongs to another statement.
    expect(fn("  X: string\n  password: string\n}\nconst f = () => 1")).toBe(false);
    expect(fn("  X: string;\n  run = () => 1")).toBe(false);
  });

  it("reads arrow functions with a return type whose brackets hold a semicolon", () => {
    expect(
      fn("export const X = ({\n  id,\n}: {\n  id: string;\n}): Promise<{\n  data: T[];\n  meta: M;\n}> => {"),
    ).toBe(true);
    expect(fn("const X = (a: number): number => a;")).toBe(true);
    expect(fn("const X = (a: number): number; const y = () => 1;")).toBe(false);
  });

  it("reads a React component wrapper around a function as a function, two wrappers deep at most", () => {
    expect(fn("const X = React.forwardRef<HTMLButtonElement, Props>(\n  ({ a }, ref) => {")).toBe(true);
    expect(fn("const X = memo(function Inner() {")).toBe(true);
    expect(fn("const X = memo(forwardRef((p, ref) => null));")).toBe(true);
    expect(fn("const X = memo(memo(memo(() => null)));")).toBe(false);
    // Any other call returns whatever it returns: a mock (`vi.fn(() => 1)`) is no function definition.
    expect(fn("const X = vi.fn(async () => 1);")).toBe(false);
    expect(fn("const X = makeStore({ a: 1 });")).toBe(false);
    expect(fn("const X = other;")).toBe(false);
  });
});

describe("toNewlineLines", () => {
  const doc = (line: number, start: number, end: number): ScipDocument => ({
    path: "a",
    language: "",
    positionEncoding: 0,
    occurrences: [{ line, startCharacter: start, endLine: line, endCharacter: end, symbol: "s", roles: 0 }],
    symbols: [],
  });

  it("moves a TypeScript position after U+2028 onto the line split at newline", () => {
    // `x\u2028y` then `call()`: the TypeScript compiler counts three lines, the graph two.
    const d = doc(1, 0, 1);
    toNewlineLines(d, "x\u2028y\ncall()\n", "ts");
    expect(d.occurrences[0]).toMatchObject({ line: 0, startCharacter: 2, endCharacter: 3 });
    const e = doc(2, 0, 4);
    toNewlineLines(e, "x\u2028y\ncall()\n", "ts");
    expect(e.occurrences[0]).toMatchObject({ line: 1, startCharacter: 0, endCharacter: 4 });
  });

  it("moves a Python position after a lone CR, and leaves Go and CRLF as they are", () => {
    const d = doc(2, 4, 8);
    toNewlineLines(d, "# a\rb\ndef f(): pass\r\n", "python");
    expect(d.occurrences[0]).toMatchObject({ line: 1, startCharacter: 4, endCharacter: 8 });
    const g = doc(1, 0, 1);
    toNewlineLines(g, "// a\rb\nx\n", "go");
    expect(g.occurrences[0]).toMatchObject({ line: 1, startCharacter: 0 });
    const crlf = doc(1, 0, 1);
    toNewlineLines(crlf, "a\r\nb\r\n", "ts");
    expect(crlf.occurrences[0]).toMatchObject({ line: 1, startCharacter: 0 });
  });
});
