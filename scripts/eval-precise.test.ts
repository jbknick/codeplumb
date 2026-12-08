import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { readScip, type ScipDocument } from "../packages/core/src/scip/index.js";
import { readRepos, reposSchema } from "./eval-lib.js";
import { type Dump, frac } from "./eval-packs-score.js";
import {
  checkAuditRoles,
  collectsErrors,
  coverageOf,
  type EdgeScores,
  findScipFiles,
  formatReport,
  langVerdict,
  parsePrecise,
  parseScipLine,
  type RepoResult,
  type RunResult,
  reposOfRole,
  runSetup,
  SCOPES,
  type Scope,
  type ScopeCount,
  SETUP_TIMEOUT_MS,
  type SetupRunner,
  scipFilesOf,
  scopeOf,
  scoreCoverage,
  setupVariants,
  withAuditSection,
} from "./eval-precise.js";
import { emptyBucketCounts } from "./eval-precise-score.js";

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
    expect(c.mapped).toBe(54);
    expect(c.shapes[0]).toEqual(["parameter: the symbol of the graph has another name", 13]);
    expect(c.shapes.reduce((n, [, k]) => n + k, 0)).toBe(16);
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

describe("scopes and stale references", () => {
  it("breaks the fixture's references down by scope; the scopes add up to the legacy numbers", async () => {
    const docs = await fixtureDocuments();
    const c = await scoreCoverage(dumpOf(docs), from(docs), "ts");
    const total = SCOPES.reduce((n, sc) => n + c.scopes[sc].inRepo, 0);
    const mapped = SCOPES.reduce((n, sc) => n + c.scopes[sc].mapped, 0);
    expect(total).toBe(c.inRepo);
    expect(mapped).toBe(c.mapped);
    expect(c.scopes).toMatchInlineSnapshot(`
      {
        "intraSymbol": {
          "inRepo": 15,
          "mapped": 0,
        },
        "members": {
          "inRepo": 5,
          "mapped": 4,
        },
        "moduleData": {
          "inRepo": 19,
          "mapped": 19,
        },
        "namespace": {
          "inRepo": 0,
          "mapped": 0,
        },
        "symbols": {
          "inRepo": 31,
          "mapped": 31,
        },
      }
    `);
    expect(c.staleLostRefs).toBe(0);
  });

  it("classifies by kind, and by descriptor suffix when the kind is 0", () => {
    const sym = (d: string) => `scip-python python pkg 1 ${d}`;
    expect(scopeOf(17, sym("f()."), false)).toBe("symbols");
    expect(scopeOf(15, sym("C#x."), false)).toBe("members");
    expect(scopeOf(61, sym("x."), true)).toBe("moduleData");
    expect(scopeOf(37, sym("f().(a)"), false)).toBe("intraSymbol");
    expect(scopeOf(30, sym("m/"), false)).toBe("namespace");
    expect(scopeOf(0, sym("C#"), false)).toBe("symbols");
    expect(scopeOf(0, sym("C#f()."), false)).toBe("symbols");
    expect(scopeOf(0, sym("C#x."), true)).toBe("members");
    expect(scopeOf(0, sym("x."), false)).toBe("moduleData");
    expect(scopeOf(0, sym("f().(a)"), false)).toBe("intraSymbol");
    expect(scopeOf(0, sym("f().[T]"), false)).toBe("intraSymbol");
    expect(scopeOf(0, sym("m/"), false)).toBe("namespace");
  });

  it("counts references in, or into, documents whose file is not the one indexed", async () => {
    const docs = (await fixtureDocuments()).map((d) => ({ ...d, text: "indexed" }));
    const dump = dumpOf(docs);
    const same = await scoreCoverage(dump, from(docs), "ts", {
      indexMtimeMs: 10,
      read: () => ({ text: "indexed", mtimeMs: 99 }),
    });
    expect(same.staleLostRefs).toBe(0);
    const changed = await scoreCoverage(dump, from(docs), "ts", {
      indexMtimeMs: 10,
      read: () => ({ text: "edited", mtimeMs: 1 }),
    });
    expect(changed.staleLostRefs).toBe(changed.inRepo);
    expect(changed.inRepo).toBe(same.inRepo);
    expect(changed.mapped).toBe(same.mapped);
    const unread = await scoreCoverage(dump, from(docs), "ts", { indexMtimeMs: 10, read: () => undefined });
    expect(unread.staleLostRefs).toBe(0);
  });

  it("prints the scope table and calls the old number legacy coverage", async () => {
    const docs = await fixtureDocuments();
    const coverage = await scoreCoverage(dumpOf(docs), from(docs), "ts");
    const text = formatReport(
      [
        {
          name: "fixture",
          lang: "ts",
          sha: "x",
          runs: [
            {
              run: 1,
              initWallMs: 1,
              initRssBytes: 1,
              loadAvg: [0, 0, 0],
              precise: [],
              scip: null,
              indexerStatus: "ok",
              indexerMs: 1,
              warnings: [],
              coverage,
            },
          ],
        },
      ],
      { machine: "m", node: "n", tools: {}, date: "d" },
      1,
    );
    expect(text).toContain("legacy coverage");
    expect(text).toContain("| Scope | In-repo refs | Mapped | Coverage |");
    for (const sc of SCOPES) expect(text).toContain(`| ${sc} | ${coverage.scopes[sc].inRepo} |`);
    expect(text).toContain("References lost to stale documents (first run): 0");
  });
});

describe("parsers", () => {
  it("reads a partial precise line with its shard count", () => {
    expect(
      parsePrecise("  precise:       ts partial (61200 ms, 3 of 4 shards)\n  precise:       go ok (5 ms)"),
    ).toEqual([
      { lang: "ts", status: "partial", ms: 61200, shards: { ok: 3, total: 4 } },
      { lang: "go", status: "ok", ms: 5 },
    ]);
  });

  it("reads the precise and scip lines of init", () => {
    const text = [
      "  scip:          23 documents, 12 edges, 262 unmapped, 29 other references, 1 stale, 20 member references, 210 external, 52 unmodeled",
      "  precise:       ts ok (4210 ms)",
      "  precise:       go failed (88 ms)",
    ].join("\n");
    expect(parsePrecise(text)).toEqual([
      { lang: "ts", status: "ok", ms: 4210 },
      { lang: "go", status: "failed", ms: 88 },
    ]);
    expect(parseScipLine(text)).toEqual({
      documents: 23,
      edges: 12,
      unmapped: 262,
      otherRefs: 29,
      stale: 1,
      memberRefs: 20,
      external: 210,
      unmodeled: 52,
    });
    // An older line has none of the new fields.
    expect(
      parseScipLine("  scip:          23 documents, 12 edges, 262 unmapped, 29 other references, 1 stale"),
    ).toEqual({ documents: 23, edges: 12, unmapped: 262, otherRefs: 29, stale: 1 });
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
    scopes: Object.fromEntries(SCOPES.map((sc) => [sc, { inRepo: 0, mapped: 0 }])) as Record<
      Scope,
      ScopeCount
    >,
    staleLostRefs: 0,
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

  const edges = (recall = 100, precision = 100, file = 100): EdgeScores => ({
    edgeRecall: frac(recall, 100),
    edgePrecision: frac(precision, 100),
    symbolRecall: frac(100, 100),
    fileCoverage: frac(file, 100),
  });
  const good = (e: EdgeScores | undefined, stale = 0): RunResult => ({
    ...run(cov(100, 100), stale),
    ...(e ? { edges: e } : {}),
  });

  it("meets the legacy bar at 97% with no stale document, on the worst run", () => {
    expect(langVerdict("go", [repo("a", [run(cov(100, 97))])]).legacyMet).toBe(true);
    expect(langVerdict("go", [repo("a", [run(cov(100, 97)), run(cov(100, 96))])]).legacyMet).toBe(false);
    expect(langVerdict("go", [repo("a", [run(cov(100, 100), 1)])]).legacyMet).toBe(false);
  });

  it("meets the new bar, and prints the legacy verdict beside it", () => {
    const v = langVerdict("go", [repo("a", [good(edges(97, 97, 95))])]);
    expect(v.met).toBe(true);
    expect(v.line).toContain("go: MET (recall 97.00% (a), bar 97%; precision 97.00% (a), bar 97%;");
    expect(v.line).toContain("file coverage 95.00% (a), bar 95%; stale 0, bar 0)");
    expect(v.line).toContain("| legacy coverage 100.00%, bar 97%: MET");
  });

  it("misses on each of the four criteria", () => {
    const missed = (e: EdgeScores, stale = 0, extra: RunResult[] = []) =>
      langVerdict("go", [repo("a", [good(e, stale), ...extra])]);
    for (const [label, v] of [
      ["recall", missed(edges(96, 100, 100))],
      ["precision", missed(edges(100, 96, 100))],
      ["file coverage", missed(edges(100, 100, 94))],
      ["stale", missed(edges(), 1)],
    ] as const) {
      expect(v.met, label).toBe(false);
      expect(v.line, label).toContain("go: MISSED (");
    }
    expect(missed(edges(96, 100, 100)).line).toContain("recall 96.00% (a)");
    // the worst run decides
    expect(missed(edges(), 0, [good(edges(90))]).met).toBe(false);
  });

  it("names the worst repo of each score", () => {
    const v = langVerdict("go", [
      repo("a", [good(edges(99, 98, 100))]),
      repo("b", [good(edges(91, 99, 96))]),
    ]);
    expect(v.line).toContain("recall 91.00% (b)");
    expect(v.line).toContain("precision 98.00% (a)");
    expect(v.line).toContain("file coverage 96.00% (b)");
  });

  it("scores a repo whose indexer failed as not met", () => {
    const v = langVerdict("go", [repo("a", [good(edges())]), repo("b", [run(null)])]);
    expect(v.met).toBe(false);
    expect(v.line).toContain("b not run");
  });

  it("reads old result files without the new fields as n/a, not met", () => {
    const old = langVerdict("go", [repo("a", [run(cov(100, 100))])]);
    expect(old.met).toBe(false);
    expect(old.legacyMet).toBe(true);
    expect(old.line).toContain(
      "go: NOT MEASURED (recall n/a, bar 97%; precision n/a, bar 97%; file coverage n/a, bar 95%;",
    );
    expect(old.line).toContain("| legacy coverage 100.00%, bar 97%: MET");
    const text = formatReport(
      [repo("a", [run(cov(100, 100))])],
      { machine: "m", node: "n", tools: {}, date: "d" },
      1,
    );
    expect(text).toContain("edge recall n/a; edge precision n/a");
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
  it("is valid, and covers every language with an indexer by held-out repos", () => {
    for (const l of ["ts", "go", "java", "python", "csharp", "rust"])
      expect(
        repos.filter((r) => r.role === "held-out" && r.lang.includes(l as never)).length,
      ).toBeGreaterThanOrEqual(2);
  });
  it("has one tuning repo per indexer language, pinned to a full SHA", () => {
    const tuning = repos.filter((r) => r.role === "tuning");
    expect(tuning.map((r) => r.lang[0]).sort()).toEqual(["csharp", "go", "java", "python", "rust", "ts"]);
    for (const r of tuning) expect(r.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(new Set(repos.map((r) => r.name)).size).toBe(repos.length);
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

describe("--role and the audit rule", () => {
  const repos = reposSchema.parse(
    JSON.parse(readFileSync(join(here, "../evals/precise/repos.json"), "utf8")),
  ).repos;
  const names = (rs: { name: string }[]) => rs.map((r) => r.name);
  it("selects held-out by default semantics, tuning, or all", () => {
    const held = reposOfRole(repos, "held-out");
    const tuning = reposOfRole(repos, "tuning");
    expect(held.every((r) => r.role === "held-out")).toBe(true);
    expect(tuning.length).toBe(6);
    expect(names(reposOfRole(repos, "all"))).toEqual(names(repos));
    expect(held.length + tuning.length).toBe(repos.length);
  });
  it("refuses --audit on held-out repos unless --audit-held-out is given", () => {
    const held = reposOfRole(repos, "held-out");
    expect(() => checkAuditRoles(held, 5, false)).toThrow(/held-out/);
    expect(() => checkAuditRoles(repos, 5, false)).toThrow(/refused/);
    expect(() => checkAuditRoles(held, 5, true)).not.toThrow();
    expect(() => checkAuditRoles(reposOfRole(repos, "tuning"), 5, false)).not.toThrow();
    expect(() => checkAuditRoles(held, 0, false)).not.toThrow();
  });
  it("the CLI exits 2 on --audit with a held-out repo and on a bad --role", () => {
    const go = (...a: string[]) =>
      spawnSync(process.execPath, ["--import", tsxLoader, join(here, "eval-precise.ts"), ...a], {
        encoding: "utf8",
      });
    expect(go("--role", "nope").status).toBe(2);
    const r = go("--audit", "3", "--report", "x.md", "--only", "django");
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--audit-held-out|no CLI|held-out/);
  });
  it("scores held-out repos only and names the role in the header", () => {
    const run = {
      run: 1,
      initWallMs: 1,
      initRssBytes: 1,
      loadAvg: [0, 0, 0],
      precise: [],
      scip: null,
      indexerStatus: "failed",
      indexerMs: 1,
      warnings: [],
      coverage: null,
    } as unknown as RepoResult["runs"][number];
    const env = { machine: "m", node: "n", tools: {}, date: "d" };
    const text = formatReport(
      [{ name: "t", lang: "go", sha: "x", runs: [run], role: "tuning" }],
      env,
      1,
      "",
      "tuning",
    );
    expect(text).toContain("- Role: tuning");
    expect(text).toContain("nothing is scored");
    expect(text).not.toMatch(/- go:/i);
    expect(formatReport([], env, 1)).toContain("- Role: held-out");
  });
});

describe("adding the human audit to a report", () => {
  const section = "## Human audit\n\n### truth edges (typescript)\n\n1 checked\n";
  it("keeps the existing report and adds the section once, however often it runs", () => {
    const report = "# Precise proof\n\n## Results\n\nsome numbers\n";
    const once = withAuditSection(report, section);
    expect(once).toContain("# Precise proof");
    expect(once).toContain("some numbers");
    expect(once.match(/^## Human audit$/gm)).toHaveLength(1);
    expect(withAuditSection(once, section)).toBe(once);
  });
  it("replaces an old section and keeps what follows it", () => {
    const old = "# R\n\n## Human audit\n\nold\n\n## Notes\n\nkept\n";
    const next = withAuditSection(old, section);
    expect(next).not.toContain("old");
    expect(next).toContain("1 checked");
    expect(next).toContain("## Notes\n\nkept");
    expect(next.match(/^## Human audit$/gm)).toHaveLength(1);
  });
  it("writes the section alone when there is no report yet", () => {
    expect(withAuditSection("", section)).toBe(section);
  });
});

const sha40 = "a".repeat(40);
const oneRepo = (extra: Record<string, unknown>) => ({
  repos: [
    {
      name: "r",
      url: "https://x.test/r.git",
      sha: sha40,
      stack: ["ts"],
      lang: ["ts"],
      role: "held-out",
      ...extra,
    },
  ],
});

describe("repo setup field", () => {
  it("accepts argv lists and none", () => {
    expect(
      reposSchema.safeParse(
        oneRepo({
          setup: [
            ["pnpm", "install"],
            ["echo", "x"],
          ],
        }),
      ).success,
    ).toBe(true);
    expect(reposSchema.safeParse(oneRepo({})).success).toBe(true);
  });
  it("rejects a string, an empty argv, and non-string elements", () => {
    expect(reposSchema.safeParse(oneRepo({ setup: "pnpm install" })).success).toBe(false);
    expect(reposSchema.safeParse(oneRepo({ setup: ["pnpm install"] })).success).toBe(false);
    expect(reposSchema.safeParse(oneRepo({ setup: [[]] })).success).toBe(false);
    expect(reposSchema.safeParse(oneRepo({ setup: [["pnpm", 1]] })).success).toBe(false);
    expect(reposSchema.safeParse(oneRepo({ setup: [[""]] })).success).toBe(false);
  });
  it("evals/precise/repos.json pins n8n's install to the pnpm its package.json asks for", () => {
    const repos = readRepos(join(here, "../evals/precise/repos.json"));
    const n8n = repos.find((r) => r.name === "n8n");
    const fb = repos.find((r) => r.name === "formbricks");
    expect(n8n?.sha).toBe("bac26db0ff582aa01916e4d1467cf4632b2440e4");
    // `packageManager: pnpm@12.4.2`: pnpm 10 switches to it by itself and the downloaded binary is not executable.
    expect(n8n?.setup).toEqual([
      ["npx", "--yes", "pnpm@12.4.2", "install", "--frozen-lockfile", "--ignore-scripts"],
    ]);
    expect(fb?.setup).toEqual([["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"]]);
  });
});

describe("runSetup and setupVariants", () => {
  const repo = {
    name: "r",
    setup: [
      ["pnpm", "install", "--frozen-lockfile"],
      ["node", "b.js"],
    ],
  };
  it("runs each argv without a shell, with the timeout, in the copy", () => {
    const calls: Parameters<SetupRunner>[] = [];
    runSetup(repo, "/scratch/copy", (...a) => {
      calls.push(a);
      return { status: 0 };
    });
    expect(SETUP_TIMEOUT_MS).toBe(30 * 60_000);
    expect(calls).toEqual([
      [
        "pnpm",
        ["install", "--frozen-lockfile"],
        { cwd: "/scratch/copy", timeout: 30 * 60_000, shell: false },
      ],
      ["node", ["b.js"], { cwd: "/scratch/copy", timeout: 30 * 60_000, shell: false }],
    ]);
  });
  it("does nothing without setup", () => {
    runSetup({ name: "r" }, "/c", () => {
      throw new Error("ran");
    });
  });
  it.each([
    ["non-zero exit", { status: 2 }, "exit 2"],
    ["timeout signal", { status: null, signal: "SIGTERM" as const }, "signal SIGTERM"],
    ["spawn error", { status: null, error: new Error("ENOENT") }, "ENOENT"],
  ])("stops and throws at the first failure (%s)", (_n, res, msg) => {
    let n = 0;
    expect(() =>
      runSetup(repo, "/c", () => {
        n++;
        return res;
      }),
    ).toThrow(msg);
    expect(n).toBe(1);
  });
  it("--both-setups yields without and with; plain yields one", () => {
    expect(setupVariants(repo, true)).toEqual([
      { suffix: " (without setup)", setup: false },
      { suffix: " (with setup)", setup: true },
    ]);
    expect(setupVariants(repo, false)).toEqual([{ suffix: "", setup: true }]);
    expect(setupVariants({}, true)).toEqual([{ suffix: "", setup: false }]);
    expect(setupVariants({ setup: [] }, false)).toEqual([{ suffix: "", setup: false }]);
  });
  it("the report lists the setup commands and both variant names", async () => {
    const docs = await fixtureDocuments();
    const coverage = await scoreCoverage(dumpOf(docs), from(docs), "ts");
    const run = {
      run: 1,
      initWallMs: 1,
      initRssBytes: 1,
      loadAvg: [0, 0, 0],
      precise: [],
      scip: null,
      indexerStatus: "ok",
      indexerMs: 1,
      warnings: [],
      coverage,
    } as unknown as RepoResult["runs"][number];
    const text = formatReport(
      [
        { name: "r (without setup)", lang: "ts", sha: "x", runs: [run] },
        { name: "r (with setup)", lang: "ts", sha: "x", runs: [run], setup: repo.setup },
      ],
      { machine: "m", node: "n", tools: {}, date: "d" },
      1,
    );
    expect(text).toContain("### r (without setup) (ts) at x");
    expect(text).toContain("### r (with setup) (ts) at x");
    expect(text).toContain("- `pnpm install --frozen-lockfile`");
    expect(text).toContain("- `node b.js`");
  });
});

describe("scipFilesOf", () => {
  const files = [
    "/d/scip/r/ts.web.scip",
    "/d/scip/r/tsx.scip",
    "/d/scip/r/ts.scip",
    "/d/scip/r/rust.scip",
    "/d/scip/r/ts.api-2.scip",
    "/d/scip/r/ts.log",
    "/d/scip/r/ts.Bad.scip",
  ];
  it("selects <lang>.scip and <lang>.<id>.scip, sorted, and nothing of another language", () => {
    expect(scipFilesOf(files, "ts")).toEqual([
      "/d/scip/r/ts.api-2.scip",
      "/d/scip/r/ts.scip",
      "/d/scip/r/ts.web.scip",
    ]);
    expect(scipFilesOf(files, "rust")).toEqual(["/d/scip/r/rust.scip"]);
    expect(scipFilesOf(files, "go")).toEqual([]);
  });

  it("finds the shard files of a language in a fake data folder, so it is not reported as having no index", () => {
    const data = mkdtempSync(join(tmpdir(), "eval-precise-shards-"));
    try {
      mkdirSync(join(data, "scip", "axum"), { recursive: true });
      for (const n of ["rust.root.scip", "rust.examples.scip", "rust.log"])
        writeFileSync(join(data, "scip", "axum", n), "");
      expect(scipFilesOf(findScipFiles(data), "rust").map((f) => f.slice(data.length + 1))).toEqual([
        "scip/axum/rust.examples.scip",
        "scip/axum/rust.root.scip",
      ]);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});

describe("error bucket report section", () => {
  const env = { machine: "m", node: "n", tools: {}, date: "d" };
  it("prints one table per language from the first run's buckets", () => {
    const c = emptyBucketCounts();
    c["wrong-node"].fp = 2;
    const run: RunResult = {
      run: 1,
      initWallMs: 1,
      initRssBytes: 1,
      loadAvg: [0, 0, 0],
      precise: [],
      scip: null,
      indexerStatus: "ok",
      indexerMs: 1,
      warnings: [],
      coverage: null,
      errorBuckets: c,
    };
    const text = formatReport([{ name: "r", lang: "go", sha: "x", runs: [run] }], env, 1, "", "tuning");
    expect(text).toContain("## Error buckets");
    expect(text).toContain("### go");
    expect(text).toContain("| wrong-node | 2 | 0 | 100.0% |");
    expect(formatReport([], env, 1)).not.toContain("## Error buckets");
  });

  it("buckets only tuning repos, or held-out ones under --audit-held-out", () => {
    expect(collectsErrors("tuning", false)).toBe(true);
    expect(collectsErrors("held-out", false)).toBe(false);
    expect(collectsErrors("held-out", true)).toBe(true);
  });

  it("has no bucket section for a held-out run without buckets", () => {
    const run: RunResult = {
      run: 1,
      initWallMs: 1,
      initRssBytes: 1,
      loadAvg: [0, 0, 0],
      precise: [],
      scip: null,
      indexerStatus: "ok",
      indexerMs: 1,
      warnings: [],
      coverage: null,
    };
    const text = formatReport([{ name: "r", lang: "go", sha: "x", runs: [run], role: "held-out" }], env, 1);
    expect(text).not.toContain("## Error buckets");
  });
});
