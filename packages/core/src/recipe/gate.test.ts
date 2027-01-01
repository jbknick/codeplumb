import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkRecipeText, type MatchSite } from "./check.js";
import {
  GATE_FIX,
  GATE_NAMES,
  type GateGraph,
  type GateOptions,
  type GateReport,
  graphHash,
  recipeGraph,
  runGate,
} from "./gate.js";
import { makeRepo, pathsFor } from "./testkit.js";

const helperPath = "../../test/helpers/fixture.js";
interface Materialized {
  dir: string;
  cleanup(): Promise<void>;
}
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<Materialized>;
};

type Json = Record<string, unknown>;
interface Fx {
  dir: string;
  recipe: Json;
  text: string;
}
const open: Materialized[] = [];
afterAll(async () => {
  for (const f of open.splice(0)) await f.cleanup();
});
async function load(name: string): Promise<Fx> {
  const fx = await materializeFixture(name);
  open.push(fx);
  const text = readFileSync(join(fx.dir, ".codeplumb/recipe.json"), "utf8");
  return { dir: fx.dir, recipe: JSON.parse(text) as Json, text };
}

const rulesOf = (r: Json): Json[] => r.rules as Json[];
const ruleOf = (r: Json, id: string): Json => rulesOf(r).find((x) => x.id === id) as Json;
const withRules = (r: Json, rules: Json[]): string => JSON.stringify({ ...r, rules });
const only = (rep: GateReport, id: string) => {
  const r = rep.rules.find((x) => x.id === id);
  if (!r) throw new Error(`no report for ${id}`);
  return r;
};
const MODEL: GateOptions = { origin: "model", minMatches: 2 };

const NEVER = {
  id: "never",
  language: "typescript",
  rule: { pattern: "neverCalledAnywhere($A)" },
  emit: { kind: "endpoint", receiver: "$A", method: "=GET", path: "=/x", handler: "$A" },
  examples: {
    match: ["neverCalledAnywhere(1)", "neverCalledAnywhere(2)"],
    noMatch: ["calledSomewhere(1)", "other(2)"],
  },
};

describe("recipe gate on fixtures/adapters", () => {
  let fx: Fx;
  let paths: ReturnType<typeof pathsFor>;
  beforeAll(async () => {
    fx = await load("adapters");
    paths = pathsFor(fx.dir);
  });

  it("a good rule passes every gate and reports its matches, emits and nodes", async () => {
    const rep = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["hono-route"] });
    const r = only(rep, "hono-route");
    expect(r.failed).toEqual([]);
    expect(r.passed).toBe(true);
    expect(r.matches).toBeGreaterThanOrEqual(2);
    expect(r.emits).toBeGreaterThanOrEqual(r.matches / 2);
    expect(r.nodes.endpoint).toBeGreaterThan(0);
    expect(r.unreadable).toBe(0);
    expect(rep.nodesHash).toMatch(/^[0-9a-f]{64}$/);
    const again = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["hono-route"] });
    expect(again.nodesHash).toBe(rep.nodesHash);
  });

  it("schema: a rule that fails its schema, repeats an id, or has a bad adapter label fails", async () => {
    const bad = { ...ruleOf(fx.recipe, "hono-app"), rule: { pattern: 42 } };
    const rep = await runGate(paths, withRules(fx.recipe, [bad]), { ...MODEL, ruleIds: ["hono-app"] });
    expect(only(rep, "hono-app").failed).toEqual(["schema"]);

    const dup = [ruleOf(fx.recipe, "hono-app"), ruleOf(fx.recipe, "hono-app")];
    expect(only(await runGate(paths, withRules(fx.recipe, dup), MODEL), "hono-app").failed).toContain(
      "schema",
    );

    const taken = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["hono-app"], takenIds: ["hono-app"] });
    expect(only(taken, "hono-app").failed).toContain("schema");

    const labeled = {
      ...ruleOf(fx.recipe, "hono-app"),
      emit: { kind: "router", data: { adapter: "Not A Label" } },
    };
    const text = withRules(fx.recipe, [labeled]);
    expect(only(await runGate(paths, text, { ...MODEL, ruleIds: ["hono-app"] }), "hono-app").failed).toEqual([
      "schema",
    ]);
    // the label is checked for a model-written rule only
    const human = await runGate(paths, text, { origin: "human", minMatches: 2, ruleIds: ["hono-app"] });
    expect(only(human, "hono-app").failed).not.toContain("schema");
  });

  it("examples: 2 and 2 are needed (1 and 1 for a human rule) and all must pass", async () => {
    const one = {
      ...ruleOf(fx.recipe, "hono-app"),
      examples: { match: ["const app = new Hono();"], noMatch: ["const m = new Map();"] },
    };
    const text = withRules(
      fx.recipe,
      rulesOf(fx.recipe).map((r) => (r.id === "hono-app" ? one : r)),
    );
    expect(
      only(await runGate(paths, text, { ...MODEL, ruleIds: ["hono-app"] }), "hono-app").failed,
    ).toContain("examples");
    const human = await runGate(paths, text, { origin: "human", minMatches: 2, ruleIds: ["hono-app"] });
    expect(only(human, "hono-app").failed).toEqual([]);
    const wrong = { ...one, examples: { match: ["const x = 1;"], noMatch: ["const m = new Map();"] } };
    const failing = await runGate(paths, withRules(fx.recipe, [wrong]), {
      origin: "human",
      minMatches: 2,
      ruleIds: ["hono-app"],
    });
    expect(only(failing, "hono-app").failed).toContain("examples");
  });

  it("engine: a rule ast-grep rejects fails", async () => {
    const broken = {
      ...ruleOf(fx.recipe, "hono-app"),
      id: "broken",
      rule: { pattern: "new Hono($$$A)", regex: "(" },
    };
    const rep = await runGate(paths, withRules(fx.recipe, [broken]), { ...MODEL, ruleIds: ["broken"] });
    expect(only(rep, "broken").failed).toContain("engine");
  });

  it("min_matches: a rule that matches nothing fails, unless it is human", async () => {
    const text = withRules(fx.recipe, [...rulesOf(fx.recipe), NEVER]);
    expect(only(await runGate(paths, text, { ...MODEL, ruleIds: ["never"] }), "never").failed).toContain(
      "min_matches",
    );
    const human = await runGate(paths, text, { origin: "human", minMatches: 2, ruleIds: ["never"] });
    expect(only(human, "never").failed).not.toContain("min_matches");
  });

  it("min_matches: a router needs one match, another rule needs two", async () => {
    const sites = new Map<string, MatchSite[]>();
    checkRecipeText(paths, fx.text, sites);
    const n = (id: string): number => sites.get(id)?.length ?? 0;
    // hono-app has at least one match; asking for more than it has fails an endpoint rule but not a router rule
    const rep = await runGate(paths, fx.text, {
      origin: "model",
      minMatches: n("hono-route") + 1,
      ruleIds: ["hono-app", "hono-route"],
    });
    expect(only(rep, "hono-route").failed).toContain("min_matches");
    expect(only(rep, "hono-app").failed).not.toContain("min_matches");
  });

  it("coverage: the rules must cover 80% of the candidate sites", async () => {
    const sites = new Map<string, MatchSite[]>();
    checkRecipeText(paths, fx.text, sites);
    const route = sites.get("hono-route") ?? [];
    expect(route.length).toBeGreaterThan(0);
    const good = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["hono-route"], candidateSites: route });
    expect(only(good, "hono-route").failed).not.toContain("coverage");
    const far = route.map((s) => ({ file: s.file, line: s.line + 1000 }));
    const bad = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["hono-route"], candidateSites: far });
    expect(only(bad, "hono-route").failed).toContain("coverage");
    // four of five covered is exactly 80%
    const four = [...route.slice(0, 4), { file: "nowhere.ts", line: 1 }];
    if (route.length >= 4) {
      const edge = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["hono-route"], candidateSites: four });
      expect(only(edge, "hono-route").failed).not.toContain("coverage");
    }
  });

  it("scope: at most half of the matches may lie outside probe sites of the same kind", async () => {
    const sites = new Map<string, MatchSite[]>();
    checkRecipeText(paths, fx.text, sites);
    const route = (sites.get("hono-route") ?? []).map((s) => ({ ...s, kind: "endpoint" }));
    const good = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["hono-route"], probeSites: route });
    expect(only(good, "hono-route").failed).not.toContain("scope");
    const wrongKind = route.map((s) => ({ ...s, kind: "table" }));
    const bad = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["hono-route"], probeSites: wrongKind });
    expect(only(bad, "hono-route").failed).toContain("scope");
  });

  it("yield: matches that emit nothing fail", async () => {
    const noisy = {
      id: "noisy-get",
      language: "typescript",
      rule: { pattern: "$A.get($$$B)" },
      emit: { kind: "endpoint", receiver: "$A", method: "=GET", path: "=/noise", handler: "$A" },
      examples: { match: ["cache.get(1)", "cache.get(2)"], noMatch: ["cache.set(1)", "other(2)"] },
    };
    const text = withRules(fx.recipe, [...rulesOf(fx.recipe), noisy]);
    const rep = await runGate(paths, text, { ...MODEL, ruleIds: ["noisy-get"] });
    const r = only(rep, "noisy-get");
    expect(r.matches).toBeGreaterThan(0);
    expect(r.failed).toContain("yield");
  });

  it("yield: a rule that records nothing still fails beside an approved twin", async () => {
    const noisy = {
      id: "noisy-get",
      language: "typescript",
      rule: { pattern: "$A.get($$$B)" },
      emit: { kind: "endpoint", receiver: "$A", method: "=GET", path: "=/noise", handler: "$A" },
      examples: { match: ["cache.get(1)", "cache.get(2)"], noMatch: ["cache.set(1)", "other(2)"] },
    };
    const text = withRules(fx.recipe, [...rulesOf(fx.recipe), { ...noisy, id: "noisy-twin" }, noisy]);
    const rep = await runGate(paths, text, { ...MODEL, ruleIds: ["noisy-get"], approvedIds: ["noisy-twin"] });
    expect(only(rep, "noisy-get").failed).toContain("yield");
  });

  it("unreadable: a table rule of readable names passes", async () => {
    const rep = await runGate(paths, fx.text, {
      origin: "human",
      minMatches: 2,
      ruleIds: ["drizzle-table-sqlite"],
    });
    const r = only(rep, "drizzle-table-sqlite");
    expect(r.nodes.table).toBeGreaterThan(0);
    expect(r.failed).toEqual([]);
  });

  it("conflict: a node another approved rule makes differently fails; the same node passes", async () => {
    const g = await recipeGraph(paths, fx.text);
    const withoutRule = await recipeGraph(
      paths,
      withRules(
        fx.recipe,
        rulesOf(fx.recipe).filter((r) => r.id !== "hono-route"),
      ),
    );
    const mine = g.nodes.find((n) => !withoutRule.nodes.some((o) => o.id === n.id));
    expect(mine).toBeDefined();
    const same = [
      { id: mine?.id ?? "", label: mine?.label ?? "", kind: mine?.kind ?? "", file: mine?.file ?? "" },
    ];
    const ok = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["hono-route"], otherNodes: same });
    expect(only(ok, "hono-route").failed).not.toContain("conflict");
    const differs = [{ ...same[0], label: "something else" }] as typeof same;
    const bad = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["hono-route"], otherNodes: differs });
    expect(only(bad, "hono-route").failed).toContain("conflict");
  });
});

describe("recipe gate with a fake run", () => {
  const recipe = {
    version: 1,
    helpers: [],
    rules: [{ ...NEVER, id: "r1", rule: { pattern: "$A.x($B)" } }],
  };
  const text = JSON.stringify(recipe);
  const node = (id: string, unreadable: boolean): GateGraph["nodes"][number] => ({
    id,
    kind: "table",
    label: id,
    file: "a.ts",
    unreadable,
    rules: ["r1"],
  });
  const files = { "a.ts": "foo.x(1);\nfoo.x(2);\nfoo.x(3);\n", "package.json": '{"name":"a"}' };

  it("unreadable: more than 20% of the emitted nodes with a reason fails", async () => {
    const repo = await makeRepo(files);
    const paths = pathsFor(repo.dir);
    const run =
      (bad: number) =>
      async (_p: unknown, t: string): Promise<GateGraph> =>
        JSON.parse(t).rules.length === 0
          ? { nodes: [], edges: [] }
          : { nodes: Array.from({ length: 10 }, (_, i) => node(`n${i}`, i < bad)), edges: [] };
    const opts = { origin: "human" as const, minMatches: 1 };
    const ok = await runGate(paths, text, opts, { graph: run(2) });
    expect(only(ok, "r1").failed).not.toContain("unreadable");
    expect(only(ok, "r1").unreadable).toBeCloseTo(0.2);
    const bad = await runGate(paths, text, opts, { graph: run(3) });
    expect(only(bad, "r1").failed).toContain("unreadable");
  });

  it("determinism: two runs with different nodes fail every rule; equal runs pass", async () => {
    const repo = await makeRepo(files);
    const paths = pathsFor(repo.dir);
    const opts = { origin: "human" as const, minMatches: 1 };
    let calls = 0;
    const flaky = async (): Promise<GateGraph> => ({ nodes: [node(`n${calls++}`, false)], edges: [] });
    const bad = await runGate(paths, text, opts, { graph: flaky });
    expect(only(bad, "r1").failed).toContain("determinism");
    const steady = async (): Promise<GateGraph> => ({ nodes: [node("n", false)], edges: [] });
    const ok = await runGate(paths, text, opts, { graph: steady });
    expect(only(ok, "r1").failed).not.toContain("determinism");
    expect(graphHash({ nodes: [node("b", false), node("a", false)], edges: [] })).toBe(
      graphHash({ nodes: [node("a", false), node("b", false)], edges: [] }),
    );
  });

  it("scope: a match in a file the built-in excludes leave out fails", async () => {
    const repo = await makeRepo({
      "package.json": '{"name":"a"}',
      "a.ts": "export {};\n",
      "dist/schema.sql": "CREATE TABLE users (id int);\nCREATE TABLE posts (id int);\n",
    });
    const rule = {
      id: "sql-tables",
      language: "text",
      files: ["dist/*.sql"],
      rule: { regex: "CREATE TABLE (\\w+)" },
      emit: { kind: "table", name: "$1" },
      examples: { match: ["CREATE TABLE a (id int)", "CREATE TABLE b (id int)"], noMatch: ["x", "y"] },
    };
    const paths = pathsFor(repo.dir);
    const t = JSON.stringify({ version: 1, helpers: [], rules: [rule] });
    const rep = await runGate(paths, t, { ...MODEL, ruleIds: ["sql-tables"] });
    expect(only(rep, "sql-tables").failed).toContain("scope");
    const fine = JSON.stringify({ version: 1, helpers: [], rules: [{ ...rule, files: ["db/*.sql"] }] });
    expect(
      only(await runGate(paths, fine, { ...MODEL, ruleIds: ["sql-tables"] }), "sql-tables").failed,
    ).not.toContain("scope");
  });
});

describe("recipe gate on fixtures/go-recipes", () => {
  it("Go rules pass the gate", async () => {
    const fx = await load("go-recipes/nethttp");
    const paths = pathsFor(fx.dir);
    const rep = await runGate(paths, fx.text, { ...MODEL, ruleIds: ["mux-handle-func"] });
    expect(only(rep, "mux-handle-func").failed).toEqual([]);
    expect(only(rep, "mux-handle-func").nodes.endpoint).toBeGreaterThan(0);
    const human = await runGate(paths, fx.text, { origin: "human", minMatches: 2, ruleIds: ["mux"] });
    expect(only(human, "mux").failed).toEqual([]);
  });

  it("a Go rule with one example each fails examples for a model rule", async () => {
    const fx = await load("go-recipes/nethttp");
    const rep = await runGate(pathsFor(fx.dir), fx.text, { ...MODEL, ruleIds: ["mux"] });
    expect(only(rep, "mux").failed).toEqual(["examples"]);
  });
});

describe("recipe gate: emits per rule id", () => {
  const sqlRule = (id: string, regex: string) => ({
    id,
    language: "text",
    files: ["db/*.sql"],
    rule: { regex },
    emit: { kind: "table", name: "$1" },
    examples: { match: ["CREATE TABLE a (id int)", "CREATE TABLE b (id int)"], noMatch: ["x", "y"] },
  });
  const files = {
    "package.json": '{"name":"a"}',
    "a.ts": "export {};\n",
    "db/schema.sql": "CREATE TABLE users (id int);\nCREATE TABLE posts (id int);\n",
  };
  const human = { origin: "human" as const, minMatches: 1 };
  const twoRules = JSON.stringify({
    version: 1,
    helpers: [],
    rules: [sqlRule("all-tables", "CREATE TABLE (\\w+)"), sqlRule("users-only", "CREATE TABLE (users)\\b")],
  });

  it("a node two rules of the recipe make is counted for both", async () => {
    const repo = await makeRepo(files);
    const paths = pathsFor(repo.dir);
    const rep = await runGate(paths, twoRules, human);
    expect(only(rep, "all-tables").emits).toBe(2);
    expect(only(rep, "users-only").emits).toBe(1);
    expect(only(rep, "users-only").failed).not.toContain("yield");
  });

  it("conflict: same-id nodes of two rules in one recipe that another rule makes differently fail both", async () => {
    const repo = await makeRepo(files);
    const paths = pathsFor(repo.dir);
    const g = await recipeGraph(paths, twoRules);
    const users = g.nodes.find((n) => n.label === "users");
    expect(users?.rules).toEqual(["all-tables", "users-only"]);
    const other = [{ id: users?.id ?? "", label: "elsewhere", kind: "table", file: users?.file ?? "" }];
    const rep = await runGate(paths, twoRules, { ...human, otherNodes: other });
    expect(only(rep, "all-tables").failed).toContain("conflict");
    expect(only(rep, "users-only").failed).toContain("conflict");
    const clean = await runGate(paths, twoRules, human);
    expect(only(clean, "all-tables").failed).not.toContain("conflict");
  });

  it("a fake run credits a node to every rule id it carries", async () => {
    const repo = await makeRepo({ ...files, "a.ts": "foo.x(1);\nfoo.x(2);\nfoo.x(3);\n" });
    const paths = pathsFor(repo.dir);
    const text = JSON.stringify({
      version: 1,
      helpers: [],
      rules: [
        { ...NEVER, id: "first", rule: { pattern: "$A.x($B)" } },
        { ...NEVER, id: "second", rule: { pattern: "$A.x($B)" } },
      ],
    });
    const graph = async (): Promise<GateGraph> => ({
      nodes: [
        { id: "n", kind: "table", label: "n", file: "a.ts", unreadable: false, rules: ["first", "second"] },
      ],
      edges: [],
    });
    const rep = await runGate(paths, text, human, { graph });
    expect(only(rep, "first").emits).toBe(1);
    expect(only(rep, "second").emits).toBe(1);
  });

  it("yield: one edge that stands for many matches counts each of them, and no other match", async () => {
    const repo = await makeRepo({
      ...files,
      "a.ts": "foo.x(1);\nfoo.x(2);\nfoo.x(3);\nfoo.x(4);\nfoo.x(5);\n",
    });
    const text = JSON.stringify({
      version: 1,
      helpers: [],
      rules: [{ ...NEVER, id: "first", rule: { pattern: "$A.x($B)" } }],
    });
    const graph = (at: string[]) => async (): Promise<GateGraph> => ({
      nodes: [],
      edges: [{ key: "e", kind: "read", rules: ["first"], at }],
    });
    const run = async (at: string[]) =>
      only(await runGate(pathsFor(repo.dir), text, human, { graph: graph(at) }), "first");
    const good = await run(["a.ts:1", "a.ts:2", "a.ts:3"]);
    expect(good.emits).toBe(1);
    expect(good.failed).not.toContain("yield");
    expect((await run(["a.ts:1", "a.ts:2", "b.ts:3"])).failed).toContain("yield");
  });

  it("yield: matches in test files are not held against a rule, but cannot pass it alone", async () => {
    const calls = "foo.x(1);\nfoo.x(2);\nfoo.x(3);\n";
    const text = JSON.stringify({
      version: 1,
      helpers: [],
      rules: [{ ...NEVER, id: "first", rule: { pattern: "$A.x($B)" } }],
    });
    const graph = (at: string[]) => async (): Promise<GateGraph> => ({
      nodes: [],
      edges: at.length > 0 ? [{ key: "e", kind: "read", rules: ["first"], at }] : [],
    });
    const repo = await makeRepo({ ...files, "a.ts": "foo.x(1);\n", "a.test.ts": calls });
    const run = async (at: string[]) =>
      only(await runGate(pathsFor(repo.dir), text, human, { graph: graph(at) }), "first");
    const good = await run(["a.ts:1"]);
    expect(good.matches).toBe(4);
    expect(good.failed).not.toContain("yield");
    expect((await run([])).failed).toContain("yield");
  });

  it("yield: a Next.js route file's endpoints are credited to their rule", async () => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "web", dependencies: { next: "15.0.0" } }),
      "app/api/a/route.ts": "export async function GET() {\n  return new Response();\n}\n",
      "app/api/b/route.ts": "export async function POST() {\n  return new Response();\n}\n",
    });
    const text = JSON.stringify({
      version: 1,
      helpers: [],
      rules: [
        {
          id: "next-route",
          language: "typescript",
          files: ["**/route.ts"],
          rule: { pattern: "export async function $M($$$A) { $$$B }" },
          emit: { kind: "fileEndpoint", convention: "next-app-router", method: "$M" },
          examples: {
            match: ["export async function GET() { return 1; }"],
            noMatch: ["async function GET() { return 1; }"],
          },
        },
      ],
    });
    const r = only(await runGate(pathsFor(repo.dir), text, human), "next-route");
    expect(r.matches).toBe(2);
    expect(r.nodes.endpoint).toBe(2);
    expect(r.failed).not.toContain("yield");
  });
});

describe("GATE_FIX", () => {
  it("has a fixed text for every gate and never holds code or rule text", () => {
    for (const g of GATE_NAMES) {
      expect(GATE_FIX[g].length).toBeGreaterThan(10);
      expect(GATE_FIX[g]).not.toMatch(/[`{}$]/);
    }
  });
});

describe("recipe gate on a request rule", () => {
  const request = {
    id: "plain-request",
    language: "typescript",
    rule: { pattern: "fetch($URL)" },
    emit: { kind: "request", method: "=GET", path: "$URL" },
    examples: {
      match: ["fetch('/a')", "fetch('/b')"],
      noMatch: ["load('/a')", "send('/b')"],
    },
  };
  const textOf = (helpers: string[] = []): string =>
    JSON.stringify({ version: 1, helpers, rules: [request] });
  const repoOf = async (calls: string[]) => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "web", version: "0.0.0" }),
      "src/a.ts": `${calls.join("\n")}\n`,
    });
    return pathsFor(repo.dir);
  };

  it("passes when the paths are readable, and reports the sites as its emits", async () => {
    const paths = await repoOf(['fetch("/a");', 'fetch("/b");', 'fetch("/c");']);
    const rep = await runGate(paths, textOf(), MODEL);
    const r = only(rep, "plain-request");
    expect(r.failed).toEqual([]);
    expect(r.matches).toBe(3);
    expect(r.emits).toBe(3);
    expect(r.nodes).toEqual({ request: 3 });
    expect(r.unreadable).toBe(0);
  });

  it("fails unreadable when most paths cannot be read, and the helper makes them readable", async () => {
    const paths = await repoOf([
      "fetch(`${process.env.API}/a`);",
      "fetch(`${process.env.API}/b`);",
      "fetch(`${process.env.API}/c`);",
      'fetch("/d");',
    ]);
    const bad = only(await runGate(paths, textOf(), MODEL), "plain-request");
    expect(bad.failed).toContain("unreadable");
    expect(bad.failed).toContain("yield");
    expect(bad.unreadable).toBe(0.75);
    const good = only(await runGate(paths, textOf(["leading-base"]), MODEL), "plain-request");
    expect(good.failed).toEqual([]);
    expect(good.emits).toBe(4);
  });

  it("is deterministic and not scoped by probe sites", async () => {
    const paths = await repoOf(['fetch("/a");', 'fetch("/b");']);
    const a = await runGate(paths, textOf(), {
      ...MODEL,
      probeSites: [{ file: "src/a.ts", line: 1, kind: "table" }],
    });
    expect(only(a, "plain-request").failed).toEqual([]);
    const b = await runGate(paths, textOf(), MODEL);
    expect(b.nodesHash).toBe(a.nodesHash);
  });
});

describe("recipe gate: a call the receiver check rejected is no match for the yield", () => {
  const rule = (receiverDecl: string[] | undefined): Json => ({
    id: "client-get",
    language: "typescript",
    rule: { pattern: "$R.get($URL)" },
    emit: {
      kind: "request",
      method: "=GET",
      path: "$URL",
      receiver: "$R",
      ...(receiverDecl ? { receiverDecl } : {}),
    },
    examples: {
      match: ["api.get('/a')", "api.get('/b')"],
      noMatch: ["load('/a')", "send('/b')"],
    },
  });
  const DECL = ['(?:^|[\\s,.]){prop}\\s*=\\s*mkClient\\("([^"]*)"\\)'];
  const textOf = (r: Json): string => JSON.stringify({ version: 1, helpers: [], rules: [r] });
  const noise = [
    "const params = new URLSearchParams();",
    "const headers = new Headers();",
    "const lookup = new Map<string, string>();",
    "const form = new FormData();",
    'params.get("a");',
    'headers.get("b");',
    'lookup.get("c");',
    'form.get("d");',
  ];
  const repoOf = async (lines: string[]) => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "web", version: "0.0.0" }),
      "src/a.ts": `${lines.join("\n")}\n`,
    });
    return pathsFor(repo.dir);
  };

  it("keeps the rule when the calls on its client make records and the rest are other objects", async () => {
    const paths = await repoOf([
      'const api = mkClient("/base");',
      'api.get("/a");',
      'api.get("/b");',
      'api.get("/c");',
      ...noise,
    ]);
    const r = only(await runGate(paths, textOf(rule(DECL)), MODEL), "client-get");
    expect(r.failed).toEqual([]);
    expect(r.emits).toBe(3);
    expect(r.rejected).toBe(4);
  });

  it("drops a rule that has no receiverDecl and matches calls it cannot read", async () => {
    const paths = await repoOf([
      'const api = mkClient("/base");',
      'api.get("/a");',
      'api.get("/b");',
      "params.get(a);",
      "headers.get(b);",
      "lookup.get(c);",
      "form.get(d);",
    ]);
    const r = only(await runGate(paths, textOf(rule(undefined)), MODEL), "client-get");
    expect(r.failed).toContain("yield");
    expect(r.matches).toBe(6);
    expect(r.rejected).toBe(0);
  });

  it("drops a rule whose receivers are accepted but whose paths cannot be read", async () => {
    const paths = await repoOf([
      'const api = mkClient("/base");',
      "api.get(`${a}`);",
      "api.get(`${b}`);",
      "api.get(`${c}`);",
      ...noise,
    ]);
    const r = only(await runGate(paths, textOf(rule(DECL)), MODEL), "client-get");
    expect(r.failed).toContain("yield");
    expect(r.emits).toBe(0);
    expect(r.rejected).toBe(4);
  });

  it("drops a rule when every receiver is rejected", async () => {
    const paths = await repoOf([...noise]);
    const r = only(await runGate(paths, textOf(rule(DECL)), MODEL), "client-get");
    expect(r.failed).toContain("yield");
  });
});

describe("the calls a receiver check turned away, per rule", () => {
  it("counts each rule's calls and leaves out a rule whose check was skipped", async () => {
    const { rejectedCounts } = await import("./helpers/receiver-check.js");
    const keys = new Set(["a\0f1\x001", "a\0f1\x002", "a\0f2\x001", "b\0f1\x001"]);
    expect(rejectedCounts(keys, new Set())).toEqual({ a: 3, b: 1 });
    expect(rejectedCounts(keys, new Set(["a"]))).toEqual({ b: 1 });
  });
});
