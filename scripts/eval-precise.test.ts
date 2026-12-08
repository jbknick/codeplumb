import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { readScip, type ScipDocument } from "../packages/core/src/scip/index.js";
import { reposSchema } from "./eval-lib.js";
import type { Dump } from "./eval-packs-score.js";
import {
  coverageOf,
  langVerdict,
  parsePrecise,
  parseScipLine,
  type RepoResult,
  type RunResult,
  scoreCoverage,
} from "./eval-precise.js";

const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const here = fileURLToPath(new URL(".", import.meta.url));
const fixture = join(here, "../fixtures/scip/pnpm-turbo.scip");

async function fixtureDocuments(): Promise<ScipDocument[]> {
  const docs: ScipDocument[] = [];
  for await (const it of readScip(fixture)) if (it.kind === "document") docs.push(it.document);
  return docs;
}

/** A dump whose symbols are the definitions of the documents, one-line each, named as the index names them. */
function dumpOf(docs: ScipDocument[], keep: (n: number) => boolean = () => true): Dump {
  const symbols: Dump["symbols"] = [];
  let n = 0;
  docs.forEach((d, i) => {
    for (const o of d.occurrences) {
      if ((o.roles & 1) === 0 || o.symbol.startsWith("local ")) continue;
      const m = /([A-Za-z0-9_$]+)(?:#|\(\)\.|\.|\/)$/.exec(o.symbol);
      if (!m || o.line !== o.endLine || o.startCharacter === o.endCharacter) continue;
      if (!keep(n++)) continue;
      symbols.push({
        id: `s${symbols.length}`,
        fileId: `f${i}`,
        name: m[1] as string,
        kind: "function",
        lang: "typescript",
        startLine: o.line + 1,
        endLine: o.line + 1,
      });
    }
  });
  return {
    files: docs.map((d, i) => ({ id: `f${i}`, path: d.path, lang: "typescript" })),
    symbols,
    edges: [],
  };
}

async function* from(docs: ScipDocument[]) {
  for (const d of docs) yield d;
}

describe("scoreCoverage on the pnpm-turbo fixture index", () => {
  it("maps the references to named definitions and leaves parameters and the like unmapped", async () => {
    const docs = await fixtureDocuments();
    const c = await scoreCoverage(dumpOf(docs), from(docs), "ts");
    expect(c.documents).toBe(docs.length);
    expect(c.inRepo).toBeGreaterThan(0);
    expect(c.inRepo).toBe(70);
    expect(c.mapped).toBe(50);
    expect(c.shapes[0]).toEqual(["parameter: the symbol of the graph has another name", 13]);
    expect(c.shapes.reduce((n, [, k]) => n + k, 0)).toBe(20);
    expect(c.filesWithoutDocument).toBe(0);
    expect(c.filesOfLang).toBe(docs.length);
  });

  it("counts what the graph lacks as unmapped, with the cause", async () => {
    const docs = await fixtureDocuments();
    const full = await scoreCoverage(dumpOf(docs), from(docs), "ts");
    const half = await scoreCoverage(
      dumpOf(docs, (n) => n % 2 === 0),
      from(docs),
      "ts",
    );
    expect(half.inRepo).toBe(full.inRepo);
    expect(half.mapped).toBeLessThan(half.inRepo);
    const lost = half.shapes.reduce((n, [, k]) => n + k, 0);
    expect(half.mapped + lost).toBe(half.inRepo);
    expect(half.shapes.map(([k]) => k)).toContain("term: no symbol of the graph holds the line");
    const f = coverageOf(half);
    expect(f.n).toBe(half.mapped);
    expect(f.d).toBe(half.inRepo);
  });

  it("ignores documents that are not files of the repo and counts files without a document", async () => {
    const docs = await fixtureDocuments();
    const dump = dumpOf(docs);
    dump.files = dump.files.slice(1);
    dump.files.push({ id: "extra", path: "not/in/the/index.ts", lang: "typescript" });
    const c = await scoreCoverage(dump, from(docs), "ts");
    expect(c.documents).toBe(docs.length - 1);
    expect(c.filesWithoutDocument).toBe(1);
  });
});

describe("parsers", () => {
  it("reads the precise and scip lines of init", () => {
    const text = [
      "  scip:          23 documents, 12 edges, 262 unmapped, 29 other references, 1 stale",
      "  precise:       ts ok (4210 ms)",
      "  precise:       go failed (88 ms)",
    ].join("\n");
    expect(parsePrecise(text)).toEqual([
      { lang: "ts", status: "ok", ms: 4210 },
      { lang: "go", status: "failed", ms: 88 },
    ]);
    expect(parseScipLine(text)).toEqual({ documents: 23, edges: 12, unmapped: 262, otherRefs: 29, stale: 1 });
    expect(parseScipLine("nothing")).toBeNull();
  });
});

describe("verdicts", () => {
  const cov = (inRepo: number, mapped: number) => ({
    documents: 1,
    inRepo,
    mapped,
    edgeOccurrences: 0,
    filesWithoutDocument: 0,
    filesOfLang: 1,
    shapes: [] as [string, number][],
    examples: {},
  });
  const run = (coverage: ReturnType<typeof cov> | null, stale = 0): RunResult => ({
    run: 1,
    initWallMs: 1,
    initRssBytes: 1,
    loadAvg: [0, 0, 0],
    precise: [],
    scip: { documents: 1, edges: 0, unmapped: 0, otherRefs: 0, stale },
    indexerStatus: coverage ? "ok" : "failed",
    indexerMs: 1,
    warnings: [],
    coverage,
  });
  const repo = (name: string, runs: RunResult[]): RepoResult => ({ name, lang: "go", sha: "x", runs });

  it("meets the bar at 97% with no stale document, on the worst run", () => {
    expect(langVerdict("go", [repo("a", [run(cov(100, 97))])]).met).toBe(true);
    expect(langVerdict("go", [repo("a", [run(cov(100, 97)), run(cov(100, 96))])]).met).toBe(false);
    expect(langVerdict("go", [repo("a", [run(cov(100, 100), 1)])]).met).toBe(false);
  });

  it("is not met when a repo of the language did not run, and says so", () => {
    const v = langVerdict("go", [repo("a", [run(cov(100, 100))]), repo("b", [run(null)])]);
    expect(v.met).toBe(false);
    expect(v.line).toContain("b not run");
    const none = langVerdict("go", [repo("b", [run(null)])]);
    expect(none.ran).toBe(false);
    expect(none.line).toContain("NOT RUN");
  });
});

describe("evals/precise/repos.json", () => {
  const repos = reposSchema.parse(
    JSON.parse(readFileSync(join(here, "../evals/precise/repos.json"), "utf8")),
  ).repos;
  it("is valid, held-out, and covers every language with an indexer", () => {
    expect(repos.every((r) => r.role === "held-out")).toBe(true);
    for (const l of ["ts", "go", "java", "python", "csharp", "rust"])
      expect(repos.filter((r) => r.lang.includes(l as never)).length).toBeGreaterThanOrEqual(2);
  });
});

describe("pnpm eval:precise", () => {
  it("rejects an unknown argument with exit 2", () => {
    const r = spawnSync(process.execPath, ["--import", tsxLoader, join(here, "eval-precise.ts"), "--nope"], {
      encoding: "utf8",
    });
    expect(r.status).toBe(2);
  });
});
