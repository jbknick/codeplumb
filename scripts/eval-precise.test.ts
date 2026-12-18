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
  cargoCompiled,
  checkAuditRoles,
  collectsErrors,
  combinedRole,
  type EdgeScores,
  findScipFiles,
  formatReport,
  JS_PATH,
  jsDocuments,
  jsResults,
  jsView,
  langVerdict,
  parsePrecise,
  parseScipLine,
  type RepoResult,
  type RunResult,
  reposOfRole,
  runSetup,
  SETUP_TIMEOUT_MS,
  type SetupRunner,
  scipFilesOf,
  scoreFiles,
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

describe("scoreFiles on the pnpm-turbo fixture index", () => {
  it("counts the documents that are files of the repo and the files without a document", async () => {
    const docs = await fixtureDocuments();
    const c = await scoreFiles(dumpOf(docs), from(docs), "ts");
    expect(c).toEqual({ documents: docs.length, filesWithoutDocument: 0, filesOfLang: docs.length });
    const dump = dumpOf(docs);
    dump.files = dump.files.slice(1);
    dump.files.push({ id: "extra", path: "not/in/the/index.ts", lang: "typescript" });
    const d = await scoreFiles(dump, from(docs), "ts");
    expect(d.documents).toBe(docs.length - 1);
    expect(d.filesWithoutDocument).toBe(1);
  });

  it("prints no reference coverage in the report", async () => {
    const docs = await fixtureDocuments();
    const coverage = await scoreFiles(dumpOf(docs), from(docs), "ts");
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
    expect(text).not.toMatch(/legacy|in-repo|In-repo/);
    expect(text).toContain(
      `  - documents ${docs.length}, stale n/a; files without a document 0 of ${docs.length}`,
    );
    expect(text).toContain(`| fixture | ts | n/a | n/a | n/a | ${docs.length} (0) | 0 of ${docs.length} |`);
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
  const cov = () => ({ documents: 1, filesWithoutDocument: 0, filesOfLang: 1 });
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
    ...run(cov(), stale),
    ...(e ? { edges: e } : {}),
  });

  it("reads the JavaScript scores of the TypeScript repos as the verdict of js", () => {
    const ts = (name: string, all: EdgeScores, js?: EdgeScores): RepoResult => ({
      name,
      lang: "ts",
      sha: "x",
      runs: [{ ...good(all), ...(js ? { edgesJs: js } : {}) }],
    });
    // "d" has JavaScript files with no edge in the truth: nothing to score, so it is left out.
    const none: EdgeScores = { ...edges(), edgeRecall: frac(0, 0), edgePrecision: frac(0, 0) };
    const repos = [
      ts("a", edges(), edges(98, 99, 100)),
      ts("b", edges(), edges(96, 100, 100)),
      ts("c", edges()),
      ts("d", edges(), none),
    ];
    const js = jsResults(repos);
    expect(js.map((r) => r.name)).toEqual(["a", "b"]);
    const v = langVerdict("ts", js, "js (JavaScript files of the ts repos)");
    expect(v.met).toBe(false);
    expect(v.line).toMatch(
      /^js \(JavaScript files of the ts repos\): MISSED \(recall 96\.00% \(b\), bar 97%; precision 99\.00% \(a\)/,
    );
  });

  it("meets the bar", () => {
    const v = langVerdict("go", [repo("a", [good(edges(97, 97, 95))])]);
    expect(v.met).toBe(true);
    expect(v.line).toContain("go: MET (recall 97.00% (a), bar 97%; precision 97.00% (a), bar 97%;");
    expect(v.line).toMatch(/file coverage 95\.00% \(a\), bar 95%; stale 0, bar 0\)$/);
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
    const old = langVerdict("go", [repo("a", [run(cov())])]);
    expect(old.met).toBe(false);
    expect(old.line).toContain(
      "go: NOT MEASURED (recall n/a, bar 97%; precision n/a, bar 97%; file coverage n/a, bar 95%;",
    );
    const text = formatReport(
      [repo("a", [run(cov())])],
      { machine: "m", node: "n", tools: {}, date: "d" },
      1,
    );
    expect(text).toContain("edge recall n/a; edge precision n/a");
  });

  it("is not met when a repo of the language did not run, and says so", () => {
    const v = langVerdict("go", [repo("a", [run(cov())]), repo("b", [run(null)])]);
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
    // --combine derives the role line from the results (#214).
    expect(combinedRole([{ role: "tuning" }, { role: "tuning" }])).toBe("tuning");
    expect(combinedRole([{}, { role: "held-out" }])).toBe("held-out");
    expect(combinedRole([{ role: "tuning" }, {}])).toBe("all");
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
    const coverage = await scoreFiles(dumpOf(docs), from(docs), "ts");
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

describe("cargoCompiled", () => {
  const tree: Record<string, string> = {
    "Cargo.toml": '[workspace]\nmembers = ["core"]\n',
    "core/Cargo.toml": '[package]\nname = "core"\n\n[[bin]]\nname = "tool"\npath = "tools/tool.rs"\n',
    "core/src/lib.rs":
      'pub mod sys;\nmod inline {\n    mod deep;\n}\n// mod commented;\nconst S: &str = "mod fake;";\n#[path = "odd/place.rs"]\nmod placed;\n',
    "core/src/sys/mod.rs": "#[cfg(windows)]\nmod windows;\n#[cfg(unix)]\nmod unix;\n",
    "core/src/sys/windows.rs": "",
    "core/src/sys/unix.rs": "",
    "core/src/inline/deep.rs": "",
    "core/src/odd/place.rs": "mod child;\n",
    "core/src/odd/child.rs": "",
    "core/src/commented.rs": "",
    "core/src/fake.rs": "",
    "core/src/orphan.rs": "",
    "core/tools/tool.rs": 'include!("generated.rs");\n',
    "core/tools/generated.rs": "",
    "core/tests/it.rs": "",
    "core/tests/ui/fail/bad.rs": "fn main() {}\n",
    "core/examples/demo/main.rs": "",
    "core/build.rs": "",
    "scripts/loose.rs": "",
  };
  const compiled = [...cargoCompiled(Object.keys(tree), (p) => tree[p])].sort();

  it("keeps the files a target reaches, whatever their cfg, and files of no package", () => {
    expect(compiled).toEqual([
      "core/build.rs",
      "core/examples/demo/main.rs",
      "core/src/inline/deep.rs",
      "core/src/lib.rs",
      "core/src/odd/child.rs",
      "core/src/odd/place.rs",
      "core/src/sys/mod.rs",
      "core/src/sys/unix.rs",
      "core/src/sys/windows.rs",
      "core/tests/it.rs",
      "core/tools/generated.rs",
      "core/tools/tool.rs",
      "scripts/loose.rs",
    ]);
  });

  it("leaves out a trybuild case, an orphan and modules named only in a comment or a string", () => {
    for (const f of [
      "core/tests/ui/fail/bad.rs",
      "core/src/orphan.rs",
      "core/src/commented.rs",
      "core/src/fake.rs",
    ]) {
      expect(compiled).not.toContain(f);
    }
  });
});

describe("jsView and jsDocuments", () => {
  it("keeps the edges of JavaScript files, the JavaScript files for coverage, and every definition", async () => {
    const dump = {
      files: [
        { id: "f:a", path: "src/a.ts", lang: "typescript" },
        { id: "f:b", path: "src/b.mjs", lang: "typescript" },
      ],
      symbols: [{ id: "s:y", fileId: "f:b" }],
      edges: [
        { src: "f:a", dst: "s:x", kind: "calls" },
        { src: "f:b", dst: "s:x", kind: "calls" },
        { src: "s:y", dst: "s:x", kind: "calls" },
      ],
    } as unknown as Dump;
    const v = jsView(dump);
    expect(v.edges.edges.map((e) => e.src)).toEqual(["f:b", "s:y"]);
    expect(v.edges.files).toHaveLength(2);
    expect(v.files.files.map((f) => f.path)).toEqual(["src/b.mjs"]);
    expect(JS_PATH.test("x.cjs") && !JS_PATH.test("x.ts")).toBe(true);
    const occ = (roles: number) => ({
      line: 0,
      startCharacter: 0,
      endLine: 0,
      endCharacter: 1,
      symbol: "s",
      roles,
    });
    async function* docs(): AsyncGenerator<ScipDocument> {
      for (const path of ["src/a.ts", "src/b.mjs"])
        yield { path, language: "", positionEncoding: 0, occurrences: [occ(1), occ(0)], symbols: [] };
    }
    const out: ScipDocument[] = [];
    for await (const d of jsDocuments(docs())) out.push(d);
    expect(out.map((d) => [d.path, d.occurrences.map((o) => o.roles)])).toEqual([
      ["src/a.ts", [1]],
      ["src/b.mjs", [1, 0]],
    ]);
  });
});
