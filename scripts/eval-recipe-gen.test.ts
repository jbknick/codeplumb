import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CodePlumbConfig,
  type CodePlumbPaths,
  claimRecipeWork,
  logUsage,
  openStore,
  type RecipeWorkerResult,
  type Store,
} from "../packages/core/src/index.js";
import { readRepos } from "./eval-lib.js";
import {
  addFrac,
  agreement,
  BLIND,
  CAPS,
  costOf,
  FINALS,
  type LifecycleRun,
  leakedNames,
  lifecycleSchema,
  type Measured,
  parseArgs,
  probeRecall,
  readRecipeRepos,
  readTraceInput,
  recipeReposSchema,
  renderMeasured,
  renderTrace,
  reposOfRole,
  runWorkerLoop,
  type TraceInput,
  totals,
  traceLines,
  traceText,
} from "./eval-recipe-gen.js";
import type { Labels } from "./eval-recipes.js";
import { scoreRecipe } from "./eval-recipes.js";

const labels: Labels = {
  repo: "demo",
  sha: "0".repeat(40),
  labeledBy: "test",
  exclude: [],
  notes: [],
  endpoints: [
    { method: "GET", path: "/a", file: "src/a.ts" },
    { method: "GET", path: "/b", file: "src/b.ts" },
  ],
  tables: [{ name: "T", file: "schema.sql" }],
  reads: [{ file: "src/a.ts", table: "T" }],
  writes: [],
};

describe("probeRecall", () => {
  it("counts a labeled site met when its file holds a probe site", () => {
    const p = probeRecall(labels, [
      { file: "src/a.ts", probe: "http-call" },
      { file: "schema.sql", probe: "schema-block" },
    ]);
    expect(p.endpoint).toEqual({ n: 1, d: 2 });
    expect(p.table).toEqual({ n: 1, d: 1 });
    expect(p.read).toEqual({ n: 1, d: 1 });
    expect(p.write).toEqual({ n: 0, d: 0 });
  });
});

const measured = (hit: boolean): Measured => ({
  score: scoreRecipe(labels, hit ? [{ kind: "endpoint", label: "GET /a", file: "src/a.ts", line: 1 }] : []),
  probe: probeRecall(labels, []),
  rules: [],
  dropped: [],
  probeSites: 0,
});

describe("totals", () => {
  it("leaves leaked repos out of recall and precision but not out of probe recall", () => {
    const t = totals({ demo: measured(true), "react-tanstarter": measured(true) }, ["react-tanstarter"]);
    expect(t.recall.endpoint).toEqual({ n: 1, d: 2 });
    expect(t.precision.endpoint).toEqual({ n: 1, d: 1 });
    expect(t.probe.endpoint).toEqual({ n: 0, d: 4 });
    expect(addFrac({ n: 1, d: 2 }, { n: 1, d: 3 })).toEqual({ n: 2, d: 5 });
  });
  it("tags leaked and blind repos in the report", () => {
    expect(renderMeasured("react-tanstarter", measured(true), true)).toContain("leaked");
    expect(renderMeasured("react-tanstarter", measured(true))).not.toContain("leaked");
    expect(renderMeasured("lms-server", measured(true))).toContain("blind labels");
    expect(renderMeasured("formbricks", measured(true))).toContain("M9 caveat");
  });
});

const run = (keys: string[], workItems = 1, tokens = 10): LifecycleRun => ({
  score: scoreRecipe(labels, []),
  rules: [],
  keys,
  workItems,
  modelCalls: 1,
  tokens,
  attempts: 1,
});

describe("lifecycle numbers", () => {
  it("agreement is the least overlap of any two runs", () => {
    expect(agreement([run(["a", "b"])])).toEqual({ n: 1, d: 1 });
    expect(agreement([run(["a", "b"]), run(["a", "b"]), run(["a"])])).toEqual({ n: 1, d: 2 });
    expect(agreement([run([]), run([])])).toEqual({ n: 1, d: 1 });
  });
  it("cost is checked against the caps", () => {
    expect(costOf([run([], 100, 1000), run([], 50, 1000)]).withinCaps).toBe(true);
    expect(costOf([run([], 100), run([], 51)]).withinCaps).toBe(false);
    expect(costOf([run([], 1, CAPS.tokens + 1)]).withinCaps).toBe(false);
  });
  it("the lifecycle file takes up to 3 runs per repo and nothing else", () => {
    const ok = {
      demo: { runs: [{ recipe: "r.json", workItems: 1, modelCalls: 2, tokens: 3, attempts: 4 }] },
    };
    expect(lifecycleSchema.safeParse(ok).success).toBe(true);
    expect(lifecycleSchema.safeParse({ demo: { runs: [] } }).success).toBe(false);
    expect(lifecycleSchema.safeParse({ demo: { runs: [{ recipe: "r" }] } }).success).toBe(false);
  });
});

describe("parseArgs", () => {
  it("reads options and rejects unknown ones", () => {
    expect(parseArgs(["--only", "a", "b", "--run-lifecycle", "2", "--item-cap", "9"])).toMatchObject({
      only: ["a", "b"],
      runLifecycle: 2,
      itemCap: 9,
      tokenCap: 250_000,
    });
    expect(() => parseArgs(["--nope"])).toThrow();
    expect(() => parseArgs(["--run-lifecycle", "x"])).toThrow();
  });
  it("--role defaults to held-out and takes tuning, held-out or all", () => {
    expect(parseArgs([]).role).toBe("held-out");
    expect(parseArgs(["--role", "tuning"]).role).toBe("tuning");
    expect(parseArgs(["--role", "all"]).role).toBe("all");
    expect(() => parseArgs(["--role", "dev"])).toThrow();
  });
  it("--trace needs --run-lifecycle", () => {
    expect(parseArgs(["--run-lifecycle", "1", "--trace", "t.jsonl"]).trace).toBe("t.jsonl");
    expect(() => parseArgs(["--trace", "t.jsonl"])).toThrow();
  });
});

describe("evals/recipes/repos.json", () => {
  const repos = readRecipeRepos();
  it("is valid and names the eight labeled repos", () => {
    expect(repos.map((r) => r.name).sort()).toEqual([
      "backend_bm",
      "blog-api",
      "formbricks",
      "golang-gin-realworld-example-app",
      "lms-server",
      "node-express-realworld-example-app",
      "react-tanstarter",
      "water-go",
    ]);
    expect(
      reposOfRole(repos, "tuning")
        .map((r) => r.name)
        .sort(),
    ).toEqual(["backend_bm", "water-go"]);
    expect(reposOfRole(repos, "held-out")).toHaveLength(6);
    expect(leakedNames(repos).sort()).toEqual(["golang-gin-realworld-example-app", "react-tanstarter"]);
  });
  it("pins the same url and sha as the corpus", () => {
    const corpus = readRepos();
    for (const r of repos) {
      const c = corpus.find((x) => x.name === r.name);
      expect(c, r.name).toBeDefined();
      expect({ url: c?.url, sha: c?.sha }).toEqual({ url: r.url, sha: r.sha });
    }
  });
  it("rejects a bad role, a short sha, an extra key and a duplicate", () => {
    const one = { name: "a", url: "https://x/a.git", sha: "0".repeat(40), role: "held-out" };
    expect(recipeReposSchema.safeParse({ repos: [one] }).success).toBe(true);
    expect(recipeReposSchema.safeParse({ repos: [{ ...one, role: "dev" }] }).success).toBe(false);
    expect(recipeReposSchema.safeParse({ repos: [{ ...one, sha: "abc" }] }).success).toBe(false);
    expect(recipeReposSchema.safeParse({ repos: [{ ...one, extra: 1 }] }).success).toBe(false);
    expect(recipeReposSchema.safeParse({ repos: [one, one] }).success).toBe(false);
  });
  it("every repo labeled without CodePlumb is in BLIND, and no other (#212)", () => {
    const blind = repos
      .map((r) => r.name)
      .filter((n) => {
        const { labeledBy } = JSON.parse(readFileSync(resolve(`evals/recipes/${n}.labels.json`), "utf8")) as {
          labeledBy: string;
        };
        return labeledBy.includes("WITHOUT CodePlumb");
      });
    expect([...BLIND].sort()).toEqual(blind.sort());
  });
  it("--role filters by role", () => {
    const mixed = [
      { ...(repos[0] as (typeof repos)[number]), name: "t", role: "tuning" as const },
      { ...(repos[0] as (typeof repos)[number]), name: "h", role: "held-out" as const },
    ];
    expect(reposOfRole(mixed, "tuning").map((r) => r.name)).toEqual(["t"]);
    expect(reposOfRole(mixed, "held-out").map((r) => r.name)).toEqual(["h"]);
    expect(reposOfRole(mixed, "all").map((r) => r.name)).toEqual(["t", "h"]);
    expect(reposOfRole(repos, "all")).toHaveLength(repos.length);
  });
});

const input = (over: Partial<TraceInput>): TraceInput => ({
  items: [],
  rules: [],
  gaps: [],
  dismissed: [],
  calls: {},
  tokens: {},
  errored: [],
  ...over,
});
const draft = (target: string, over: Record<string, unknown> = {}) => ({
  id: `draft:demo:${target}`,
  task: "draft",
  target,
  status: "pending",
  attempts: 0,
  lastError: null,
  reasons: JSON.stringify({ probe: "http-call", sites: 4 }),
  ...over,
});

describe("traceLines", () => {
  it("a gate that failed again at approval is gate_failed, and an unreviewed rule is budget", () => {
    const lines = traceLines(
      "demo",
      input({
        items: [draft("shape:aa", { status: "done" }), draft("shape:bb", { status: "done" })],
        rules: [
          {
            ruleId: "r1",
            revision: 1,
            state: "proposed",
            candidate: "shape:aa",
            review: JSON.stringify({
              outcome: "proposed",
              why: "gate_failed",
              wrong: 0,
              unsure: 1,
              missed: 0,
            }),
          },
          { ruleId: "r2", revision: 1, state: "proposed", candidate: "shape:bb", review: null },
        ],
      }),
    );
    expect(lines.map((l) => [l.final, l.gates, l.review])).toEqual([
      ["gate_failed", ["approval_gate"], { wrong: 0, unsure: 1, missed: 0 }],
      ["budget", [], null],
    ]);
  });
  it("a draft whose rule review gave no answer is error, not budget (#213)", () => {
    const [l] = traceLines(
      "demo",
      input({
        items: [
          draft("shape:aa", { status: "done" }),
          { ...draft("rule:r1@1"), id: "review:demo:r1", task: "review", status: "claimed" },
        ],
        rules: [{ ruleId: "r1", revision: 1, state: "proposed", candidate: "shape:aa", review: null }],
        errored: ["review:demo:r1"],
      }),
    );
    expect(l?.final).toBe("error");
  });
  it("a rule sent back for revision is not a final rejection", () => {
    const [l] = traceLines(
      "demo",
      input({
        items: [draft("shape:aa")],
        rules: [
          {
            ruleId: "r1",
            revision: 1,
            state: "rejected",
            candidate: "shape:aa",
            review: JSON.stringify({ outcome: "draft", wrong: 3, unsure: 0, missed: 0 }),
          },
        ],
      }),
    );
    expect(l?.final).toBe("budget");
  });
  it("carries no rule text and no source: only the named fields", () => {
    const [l] = traceLines(
      "demo",
      input({
        items: [
          draft("explore:apps/web", { reasons: JSON.stringify({ probes: ["a", "b"], sites: [1, 2, 3] }) }),
        ],
      }),
    );
    expect(Object.keys(l as object).sort()).toEqual(
      ["attempts", "final", "gates", "key", "probe", "repo", "review", "sites", "tokens"].sort(),
    );
    expect(l).toMatchObject({ probe: "a,b", sites: 3 });
  });
  it("renders a table of final states and failed gate checks", () => {
    const text = renderTrace("demo", [
      {
        repo: "demo",
        key: "k",
        probe: "p",
        sites: 1,
        attempts: 3,
        final: "gate_failed",
        gates: ["examples", "min_matches"],
        review: null,
        tokens: 1,
      },
      {
        repo: "demo",
        key: "j",
        probe: "p",
        sites: 1,
        attempts: 3,
        final: "gate_failed",
        gates: ["examples"],
        review: null,
        tokens: 1,
      },
    ]);
    expect(text).toMatch(/gate_failed\s+2/);
    expect(text).toMatch(/examples\s+2/);
    expect(text).toMatch(/min_matches\s+1/);
    expect(traceText([])).toBe("");
  });
});

// ---- a fake worker over a real queue: no model, no indexer ----

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function seeded(): Store {
  const dir = mkdtempSync(join(tmpdir(), "recipe-gen-trace-"));
  dirs.push(dir);
  const store = openStore(join(dir, "db.sqlite"), { repo: "demo" });
  const targets = ["a1", "a2", "a3", "a4", "a5", "a6"];
  targets.forEach((t, i) => {
    store.db
      .prepare(
        "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status) VALUES (?, 'demo', 'draft', ?, ?, ?, 'pending')",
      )
      .run(
        `draft:demo:shape:${t}`,
        `shape:${t}`,
        JSON.stringify({ probe: "http-call", sites: 10 - i }),
        10 - i,
      );
  });
  return store;
}

const none = (): RecipeWorkerResult => ({
  outcome: "done",
  drafted: 0,
  accepted: 0,
  rejected: 0,
  skipped: 0,
  reviewed: 0,
  approved: 0,
  revised: 0,
  rejectedRules: 0,
  failedCalls: 0,
  workers: {},
});
const spend = (store: Store, task: "recipe.draft" | "recipe.review", n: number): void =>
  logUsage(store, {
    task,
    model: "m",
    effort: "low",
    functions: 1,
    inputTokens: n,
    outputTokens: 0,
    source: "worker",
  });

/** Plays the author and the reviewer by the target: a1 approved, a2 gate, a3 rejected, a4 gap, a5 error, a6 not reached. */
const fakeWorker = async (
  store: Store,
  _paths: CodePlumbPaths,
  opts: { role?: string },
): Promise<RecipeWorkerResult> => {
  const out = none();
  if (opts.role === "author") {
    const item = claimRecipeWork(store, { workerId: "fa", role: "author" });
    if (!item) return out;
    out.drafted = 1;
    const db = store.db;
    const set = db.prepare(
      "UPDATE recipe_work SET status = ?, attempts = ?, last_error = ?, claimed_by = NULL WHERE id = ?",
    );
    const propose = (rule: string): void => {
      db.prepare(
        "INSERT INTO recipe_rules(repo, rule_id, revision, state, origin, candidate, drafted_by) VALUES ('demo', ?, 1, 'proposed', 'model', ?, 'fa')",
      ).run(rule, item.target);
      db.prepare(
        "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status) VALUES (?, 'demo', 'review', ?, '{}', 0, 'pending')",
      ).run(`review:demo:${rule}@1`, `rule:${rule}@1`);
      set.run("done", 0, null, item.id);
      spend(store, "recipe.draft", 10);
    };
    if (item.target === "shape:a1" || item.target === "shape:a3")
      propose(item.target === "shape:a1" ? "ok" : "bad");
    else if (item.target === "shape:a2") {
      for (let i = 0; i < 3; i++) spend(store, "recipe.draft", 10);
      set.run("failed", 3, "examples,min_matches", item.id);
    } else if (item.target === "shape:a4") {
      store.setMeta("recipe:gaps:demo", JSON.stringify(["a4"]));
      set.run("done", 0, null, item.id);
      spend(store, "recipe.draft", 10);
    } else {
      spend(store, "recipe.draft", 0);
      db.prepare("UPDATE recipe_work SET status = 'pending', claimed_by = NULL WHERE id = ?").run(item.id);
      out.failedCalls = 1;
    }
    return out;
  }
  const item = claimRecipeWork(store, { workerId: "fr", role: "reviewer" });
  if (!item) return out;
  out.reviewed = 1;
  spend(store, "recipe.review", 5);
  const id = /^rule:(.+)@1$/.exec(item.target)?.[1] as string;
  const approved = id === "ok";
  const review = JSON.stringify({
    outcome: approved ? "approved" : "rejected",
    wrong: approved ? 0 : 4,
    unsure: 1,
    missed: 0,
  });
  store.db
    .prepare("UPDATE recipe_rules SET state = ?, review = ? WHERE rule_id = ?")
    .run(approved ? "approved" : "rejected", review, id);
  store.db.prepare("UPDATE recipe_work SET status = 'done', claimed_by = NULL WHERE id = ?").run(item.id);
  return out;
};

describe("a fake lifecycle run", () => {
  it("writes one line per draft item and covers every final value", async () => {
    const store = seeded();
    const loop = await runWorkerLoop(
      store,
      {} as CodePlumbPaths,
      {} as CodePlumbConfig,
      { items: 50, tokens: 10_000 },
      fakeWorker as never,
      true,
    );
    expect(loop.ended).toBe("a worker call gave no answer");
    const lines = traceLines("demo", readTraceInput(store, loop.log));
    store.close();
    expect(lines.map((l) => [l.key, l.final])).toEqual([
      ["shape:a1", "approved"],
      ["shape:a2", "gate_failed"],
      ["shape:a3", "review_rejected"],
      ["shape:a4", "cannot_express"],
      ["shape:a5", "error"],
      ["shape:a6", "budget"],
    ]);
    expect(new Set(lines.map((l) => l.final))).toEqual(new Set(FINALS));
    const by = Object.fromEntries(lines.map((l) => [l.key, l]));
    expect(by["shape:a2"]).toMatchObject({
      gates: ["examples", "min_matches"],
      attempts: 3,
      tokens: 30,
      review: null,
    });
    expect(by["shape:a1"]).toMatchObject({
      attempts: 1,
      tokens: 15,
      review: { wrong: 0, unsure: 1, missed: 0 },
      probe: "http-call",
      sites: 10,
    });
    expect(by["shape:a3"]?.review).toEqual({ wrong: 4, unsure: 1, missed: 0 });
    // Each line is one JSON object on its own line.
    const text = traceText(lines);
    expect(text.trimEnd().split("\n")).toHaveLength(6);
    expect(
      text
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l).final),
    ).toEqual(lines.map((l) => l.final));
  });
});
