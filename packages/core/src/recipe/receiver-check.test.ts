import { Lang, parse } from "@ast-grep/napi";
import { describe, expect, it, vi } from "vitest";
import type { AdapterFileContext } from "../adapters/framework.js";
import { expectProportional } from "../testing/ratio.js";
import { CompletedBudget, type RegexResult, RegexRunner } from "./helpers/bounded-regex.js";
import { ReceiverCheck } from "./helpers/receiver-check.js";
import { ReceiverDecls } from "./helpers/receiver-decl.js";
import { runFailure } from "./helpers/text-rules.js";
import { RECIPE_TEMPLATES } from "./templates.js";
import { indexGraph, makeRepo } from "./testkit.js";

// The test of the shared ceiling gives the budget of an index run a small limit and watches the jobs; the other tests
// leave `probe.limit` alone and get the real budget.
const probe = vi.hoisted(() => ({
  limit: undefined as number | undefined,
  budgets: [] as unknown[],
  results: [] as { ok: boolean }[],
}));
vi.mock("./helpers/bounded-regex.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./helpers/bounded-regex.js")>();
  class Budget extends real.CompletedBudget {
    constructor(limit?: number) {
      super(limit ?? probe.limit);
      probe.budgets.push(this);
    }
  }
  class Runner extends real.RegexRunner {
    override run(...args: Parameters<InstanceType<typeof real.RegexRunner>["run"]>) {
      const r = super.run(...args);
      if (probe.limit !== undefined && args[4]?.completed) probe.results.push(r);
      return r;
    }
  }
  return { ...real, CompletedBudget: Budget, RegexRunner: Runner };
});

// The receiver check of request rules (`receiverDecl`, spec section 5): one verdict per declaration, scope by
// ancestor, one declaration index per file, whatever the load of the machine.

const axiosRules = RECIPE_TEMPLATES.find((t) => t.id === "axios")?.rules ?? [];
const recipe = JSON.stringify({ version: 1, helpers: [], rules: axiosRules });
const base = {
  "package.json": '{ "name": "x", "private": true, "dependencies": { "axios": "^1.7.0" } }',
  ".codeplumb/recipe.json": recipe,
};
const INSTANCE = 'const api = axios.create({ baseURL: "/api" });';

/** `<caller> <rule>/<reason> <label>` of the gaps and `<caller> edge` of the links the recipe rules made. */
async function sitesOf(files: Record<string, string>): Promise<string[]> {
  const g = await indexGraph((await makeRepo({ ...base, ...files })).dir);
  const caller = (id: string): string => id.split("#").pop() ?? id;
  return [
    ...g.nodes
      .filter((n) => n.kind === "client_call" && String(n.data.rule).startsWith("recipe"))
      .map((n) => `${caller(String(n.data.caller))} ${String(n.data.reason)} ${n.label}`),
    ...g.edges.filter((e) => e.kind === "requests").map((e) => `${caller(e.src)} edge ${e.dst}`),
  ].sort();
}

describe("one verdict per declaration", () => {
  it("10,000 calls on a Map in 100 files do not stop the real call after them from being read", async () => {
    const files: Record<string, string> = {};
    for (let f = 0; f < 100; f++)
      files[`src/decoy${String(f).padStart(3, "0")}.ts`] =
        `const cache = new Map<string, string>();\nexport function d${f}() {\n${'  cache.get("/k");\n'.repeat(100)}}\n`;
    files["src/zreal.ts"] =
      `import axios from "axios";\n${INSTANCE}\nexport function real() { return api.get("/users"); }\n`;
    expect(await sitesOf(files)).toEqual(["real no_endpoint GET /api/users"]);
  }, 120_000);

  it("2,000 calls on one instance give 2,000 sites", async () => {
    const calls = Array.from({ length: 2000 }, (_, i) => `  api.get("/orders/${i}");`).join("\n");
    const files = {
      "src/many.ts": `import axios from "axios";\n${INSTANCE}\nexport function many() {\n${calls}\n}\n`,
    };
    expect((await sitesOf(files)).length).toBe(2000);
  }, 120_000);

  /** Every receiver of `.get("/k")` in the sources, checked with the axios patterns; the jobs that reached the runner. */
  function jobsFor(sources: string[]): { jobs: number; found: number; calls: number } {
    const real = new RegexRunner();
    let jobs = 0;
    const counting = {
      run: (...args: Parameters<RegexRunner["run"]>) => {
        jobs++;
        return real.run(...args);
      },
    } as unknown as RegexRunner;
    const check = new ReceiverCheck(() => counting, new CompletedBudget(60_000));
    const patterns = (axiosRules[0]?.emit as { receiverDecl?: string[] } | undefined)?.receiverDecl ?? [];
    let found = 0;
    let calls = 0;
    try {
      sources.forEach((src, i) => {
        const root = parse(Lang.TypeScript, src).root();
        const file = { fileId: `f${i}.ts` } as AdapterFileContext;
        const decls = new ReceiverDecls({ rootOf: () => root, fileOf: () => undefined });
        for (const c of root.findAll('$R.get("/k")')) {
          calls++;
          const recv = c.getMatch("R");
          const decl = recv ? decls.of(file, recv) : null;
          if (decl && check.check(patterns, decl).status === "hit") found++;
        }
      });
    } finally {
      real.close();
    }
    return { jobs, found, calls };
  }

  it("is one job per pattern and declaration text, not per call", () => {
    // 2,000 calls on one instance: the first pattern matches it, one job.
    const one = `${INSTANCE}\nexport function f() {\n${'  api.get("/k");\n'.repeat(2000)}}\n`;
    expect(jobsFor([one])).toEqual({ jobs: 1, found: 2000, calls: 2000 });
    // 10,000 calls on a Map in 100 files (the same declaration text in each): both patterns once.
    const decoy = (f: number) =>
      `const cache = new Map<string, string>();\nexport function d${f}() {\n${'  cache.get("/k");\n'.repeat(100)}}\n`;
    const decoys = Array.from({ length: 100 }, (_, f) => decoy(f));
    expect(jobsFor(decoys)).toEqual({ jobs: 2, found: 0, calls: 10_000 });
    // The real call after them still gets its verdict.
    const real = `${INSTANCE}\nexport function real() { return api.get("/k"); }\n`;
    expect(jobsFor([...decoys, real])).toEqual({ jobs: 3, found: 1, calls: 10_001 });
  });
});

describe("the run budget of the receiver check", () => {
  it("completed jobs are not charged to a small run budget, and are when charged normally", () => {
    // The runner reads the clock before and after each job: here every job takes exactly 1,000 ms, whatever the
    // machine does. The budgets are far above a real job, so no job times out.
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => {
      now += 1000;
      return now;
    });
    const free = new RegexRunner(10_000, 10_000);
    const charged = new RegexRunner(10_000, 10_000);
    const budget = new CompletedBudget(60_000);
    try {
      const results = (r: RegexRunner, opts: { completed?: CompletedBudget }) =>
        Array.from({ length: 20 }, (_, i) => r.run("b", "s", `${"a".repeat(200)}b${i}`, true, opts).ok);
      expect(results(free, { completed: budget })).toEqual(Array(20).fill(true));
      expect(budget.spentMs).toBeGreaterThan(0);
      // Ten jobs of 1,000 ms use up the run budget; the rest are refused.
      expect(results(charged, {})).toEqual([...Array(10).fill(true), ...Array(10).fill(false)]);
    } finally {
      clock.mockRestore();
      free.close();
      charged.close();
    }
  });

  it("completed jobs have a ceiling of their own, named in the message, shared by the runners that use it", () => {
    const a = new RegexRunner(100, 400);
    const b = new RegexRunner(100, 400);
    const budget = new CompletedBudget(30);
    try {
      const hostile = `${"a".repeat(24)}!`;
      let last: RegexResult | undefined;
      for (let i = 0; i < 100_000 && (!last || last.ok); i++)
        last = a.run("(a+)+$", "s", `${hostile}${i}`, true, { completed: budget });
      expect(last).toMatchObject({ ok: false, reason: "timeout", limit: "run", limitMs: 30 });
      expect(runFailure(last as never, a)).toBe("regex exceeded 30 ms for the run");
      // The other runner has none of it left either, and runs no job.
      expect(b.run("b", "s", "b", true, { completed: budget })).toMatchObject({ ok: false, limitMs: 30 });
    } finally {
      a.close();
      b.close();
    }
  });

  it("a request rule and a data-access rule share one ceiling: the second runs no job after the first used it up", async () => {
    const request = structuredClone(axiosRules[0]) as Record<string, unknown>;
    (request.emit as { receiverDecl: string[] }).receiverDecl = ["(a+)+$"];
    const read = {
      id: "read-find",
      language: "typescript",
      rule: { pattern: "$R.find($$$A)" },
      emit: { kind: "read", receiver: "$R", receiverDecl: ["(a+)+$"] },
      examples: { match: ["x.find();"], noMatch: [] },
    };
    const decls = Array.from({ length: 2000 }, (_, i) => `const c${i} = "aaaaaaaaaaaaaaaaa!";`).join("\n");
    const calls = Array.from({ length: 2000 }, (_, i) => `  c${i}.get("/x");\n  c${i}.find();`).join("\n");
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string | Uint8Array) => {
      lines.push(String(s));
      return true;
    }) as never);
    probe.limit = 50;
    probe.budgets.length = 0;
    probe.results.length = 0;
    try {
      const repo = await makeRepo({
        ...base,
        ".codeplumb/recipe.json": JSON.stringify({ version: 1, helpers: [], rules: [request, read] }),
        "src/many.ts": `import axios from "axios";\n${decls}\nexport function many() {\n${calls}\n}\n`,
      });
      const g = await indexGraph(repo.dir);
      // Both rules are skipped, each with the one limit that was hit (the ceiling is 50 ms here, a job's own is 100 ms).
      const skipped = lines.filter((l) => l.includes("skipped"));
      expect(skipped).toEqual([
        `CodePlumb: recipe rule ${String(request.id)} skipped: regex exceeded 50 ms for the run\n`,
        "CodePlumb: recipe rule read-find skipped: regex exceeded 50 ms for the run\n",
      ]);
      // One budget for the run. The jobs that completed are all before the first refusal: none ran after it.
      expect(probe.budgets).toHaveLength(1);
      const first = probe.results.findIndex((r) => !r.ok);
      expect(first).toBeGreaterThanOrEqual(0);
      expect(probe.results.slice(first).some((r) => r.ok)).toBe(false);
      expect(
        g.nodes.filter((n) => n.kind === "client_call" && String(n.data.rule).startsWith("recipe")),
      ).toEqual([]);
    } finally {
      probe.limit = undefined;
      vi.restoreAllMocks();
    }
  }, 120_000);
});

describe("a declaration counts only in the scopes around the use", () => {
  it("an instance declared in another function is not the `api` of an import", async () => {
    const sites = await sitesOf({
      "src/store.ts": "export const api = new Map<string, string>();\n",
      "src/use.ts": `import axios from "axios";
import { api } from "./store";
export function real() { const api = axios.create({ baseURL: "/api" }); return api.get("/users"); }
export function notHttp() { return api.get("/users"); }
`,
    });
    expect(sites).toEqual(["real no_endpoint GET /api/users"]);
  });

  it("a top-level instance still serves every function, and a nearer declaration shadows it", async () => {
    const sites = await sitesOf({
      "src/use.ts": `import axios from "axios";
${INSTANCE}
export const a = () => api.get("/a");
export function b() { return api.get("/b"); }
export class C { m() { return api.get("/c"); } }
export function shadowedByParam(api: Map<string, string>) { return api.get("/p"); }
export function shadowedByLocal() { const api = new Map<string, string>(); return api.get("/l"); }
export function shadowedInBlock() { { const api = new Map<string, string>(); api.get("/blk"); } return api.get("/after"); }
export const shadowedByArrow = (api) => api.get("/arrow");
export function loop() { for (const api of [new Map()]) api.get("/for"); }
`,
    });
    expect(sites).toEqual(
      [
        "a no_endpoint GET /api/a",
        "b no_endpoint GET /api/b",
        "C.m no_endpoint GET /api/c",
        "shadowedInBlock no_endpoint GET /api/after",
      ].sort(),
    );
  });
});

describe("the declaration lookup", () => {
  const source = (n: number): string =>
    `import axios from "axios";\n${INSTANCE}\nexport function f() {\n${'  api.get("/k");\n'.repeat(n)}}\n`;
  /** Reads the receiver of every `.get("/k")` call of a file of n calls, with the index of a fresh run. */
  const lookups = (n: number): (() => number) => {
    const root = parse(Lang.TypeScript, source(n)).root();
    const calls = root.findAll('$R.get("/k")');
    const file = { fileId: "f.ts" } as AdapterFileContext;
    expect(calls.length).toBe(n);
    return () => {
      const deps = { rootOf: () => root, fileOf: () => undefined };
      const decls = new ReceiverDecls(deps);
      let found = 0;
      for (const c of calls) {
        const recv = c.getMatch("R");
        if (recv && decls.of(file, recv)) found++;
      }
      return found;
    };
  };

  it("costs time in proportion to the calls of one file (n and 8n)", { timeout: 120_000, retry: 2 }, () => {
    const small = lookups(250);
    const big = lookups(2000);
    expect(small()).toBe(250);
    expect(big()).toBe(2000);
    expectProportional(small, big, 8);
  });
});

describe("the limit named in the message", () => {
  it("a job that runs out of its own 100 ms says so, a run that runs out of 400 ms says that", () => {
    const hostile = `${"a".repeat(100_000)}!`;
    const job = new RegexRunner(50, 5000);
    const r1 = job.run("(a+)+$", "gm", hostile);
    job.close();
    expect(r1).toMatchObject({ ok: false, reason: "timeout" });
    expect(runFailure(r1 as never, job)).toBe("regex exceeded 50 ms");
    const run = new RegexRunner(60, 90);
    const r2 = run.run("(a+)+$", "gm", hostile);
    const r3 = run.run("(a+)+$", "gm", hostile);
    run.close();
    expect(r2).toMatchObject({ ok: false });
    expect(runFailure(r3 as never, run)).toBe("regex exceeded 90 ms for the run");
  });
});
