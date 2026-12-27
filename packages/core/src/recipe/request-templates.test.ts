import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Lang, parse } from "@ast-grep/napi";
import { afterAll, describe, expect, it, vi } from "vitest";
import { dumpGraph, indexRepo } from "../indexer.js";
import { resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import { expectProportional } from "../testing/ratio.js";
import { detectAndSync } from "./detect.js";
import { RegexRunner } from "./helpers/bounded-regex.js";
import { adoptRecipe, rejectRule } from "./promote.js";
import { proposedRecipeText, proposeFromTemplates, RECIPE_TEMPLATES, templateLines } from "./templates.js";
import { type Graph, indexGraph, makeRepo, pathsFor } from "./testkit.js";

// The recipe's regexes run under a wall-clock budget (100 ms a job, 600 ms for the completed jobs of a run) that drops
// rules on a busy machine. No test here reads that budget from the defaults, so they are long; a test that names a
// budget still gets the one it names.
vi.mock("./helpers/bounded-regex.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./helpers/bounded-regex.js")>();
  return {
    ...real,
    CompletedBudget: class extends real.CompletedBudget {
      constructor(limit = 600_000) {
        super(limit);
      }
    },
    RegexRunner: class extends real.RegexRunner {
      constructor(job = 60_000, run = 600_000) {
        super(job, run);
      }
    },
  };
});

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "../../../../fixtures");

function readTree(root: string, dir = root, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) readTree(root, p, out);
    else out[relative(root, p).split("\\").join("/")] = readFileSync(p, "utf8");
  }
  return out;
}
const withoutRecipe = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).filter(([p]) => !p.startsWith(".codeplumb/")));

const cleanups: (() => void)[] = [];
afterAll(() => {
  for (const c of cleanups.splice(0)) c();
});

/**
 * One line per record the client matcher made: a `requests` edge (`edge <caller> -> <endpoint> <where>`) or a gap
 * (`gap <caller> <reason> <label>`). The rule that made it is left out, so a template and a built-in rule compare equal.
 */
function records(g: Graph): string[] {
  const caller = (id: string): string => id.split("#").pop() ?? id;
  return [
    ...g.edges
      .filter((e) => e.kind === "requests")
      .map((e) => `edge ${caller(e.src)} -> ${e.dst} ${e.confidence} ${e.evidence.join(",")}`),
    ...g.nodes
      .filter((n) => n.kind === "client_call")
      .map((n) => `gap ${caller(String(n.data.caller))} ${String(n.data.reason)} ${n.label}`),
  ].sort();
}
/** Calls that have more than one record: an edge counted twice, or two gap nodes for one caller, line and label. */
function doubled(g: Graph): string[] {
  const seen = new Map<string, number>();
  for (const n of g.nodes.filter((x) => x.kind === "client_call")) {
    const key = `${String(n.data.caller)} ${String(n.data.file)}:${String(n.data.line)} ${n.label}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const edges = g.edges.filter((e) => e.kind === "requests" && e.count > 1).map((e) => `${e.src} ${e.dst}`);
  return [...[...seen].filter(([, n]) => n > 1).map(([k]) => k), ...edges];
}
const ruleOf = (g: Graph, caller: string): string[] =>
  g.nodes
    .filter((n) => n.kind === "client_call" && String(n.data.caller).endsWith(`#${caller}`))
    .map((n) => `${String(n.data.rule)}/${String(n.data.reason)}`);
const diff = (a: string[], b: string[]): string[] => {
  const rest = [...b];
  const out: string[] = [];
  for (const x of a) {
    const i = rest.indexOf(x);
    if (i < 0) out.push(x);
    else rest.splice(i, 1);
  }
  return out;
};
const on = (rs: string[], caller: string): string[] =>
  rs.filter((r) => r.split(" ")[1] === caller).map((r) => r.replace(/^(edge|gap) \S+ /, "$1 "));

describe("axios template on fixtures/requests-axios", () => {
  const files = readTree(join(fixtures, "requests-axios"));
  const API = "ep:repo:@rq/api:";

  it("records the calls the template covers, including an instance that is not exported", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    const rs = records(g);
    const f = "apps/web/src/features/users.ts";
    expect(on(rs, "listUsers")).toEqual([`edge -> ${API}GET /api/users high ${f}:4`]);
    expect(on(rs, "getUser")).toEqual([`edge -> ${API}GET /api/users/:id high ${f}:5`]);
    expect(on(rs, "createUser")).toEqual([`edge -> ${API}POST /api/users high ${f}:6`]);
    expect(on(rs, "saveUser")).toEqual([`edge -> ${API}PUT /api/users/:id high ${f}:7`]);
    expect(on(rs, "patchUser")).toEqual([`edge -> ${API}PATCH /api/users/:id high ${f}:8`]);
    expect(on(rs, "removeUser")).toEqual([`edge -> ${API}DELETE /api/users/:id high ${f}:9`]);
    expect(on(rs, "viaRequest")).toEqual([`edge -> ${API}POST /api/users high ${f}:10`]);
    // No endpoint, a path the rule reads.
    expect(on(rs, "missing")).toEqual(["gap no_endpoint GET /api/nothing"]);
    expect(ruleOf(g, "missing")).toEqual(["recipe/no_endpoint"]);
    // The instances that are not exported: a const and a class property.
    expect(on(rs, "getOrder")).toEqual([
      `edge -> ${API}GET /api/orders/:id high apps/web/src/features/orders.ts:6`,
    ]);
    expect(on(rs, "Orders.list")).toEqual([
      `edge -> ${API}GET /api/orders/:id high apps/web/src/features/orders.ts:12`,
    ]);
  });

  it("leaves what a rule cannot read to the built-in rules: environment base, nested config, a dynamic path", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    // The base comes from the environment: the instance rule does not match, the built-in rules link the call by its path.
    expect(ruleOf(g, "envBase")).toEqual([]);
    expect(on(records(g), "envBase")).toEqual([
      `edge -> ${API}GET /api/users low apps/web/src/features/users.ts:13`,
    ]);
    expect(ruleOf(g, "dynamic")).not.toContain("recipe/dynamic_url");
    // A relative call on the default axios import (`axios.defaults.baseURL` could be set anywhere): not a rule's.
    expect(ruleOf(g, "all").filter((r) => r.startsWith("recipe/"))).toEqual(
      Array(7).fill("recipe/external_url"),
    );
    // A method named `get` on a Map is no request.
    expect(records(g).filter((r) => r.split(" ")[1] === "lookup")).toEqual([]);
    // An absolute URL is the same `external_url` gap, never a link.
    expect(on(records(g), "external")).toEqual(["gap external_url GET https://api.example.com/users"]);
  });

  it("makes one record per call, and the built-in records of the other calls are unchanged", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    const withRules = records(g);
    const baseline = records(await indexGraph((await makeRepo(withoutRecipe(files))).dir));
    // A call a rule covers has one record, not one from the rule and one from a built-in rule.
    expect(doubled(g)).toEqual([]);
    // The calls on the two instances that are not exported are the only difference (a gap node is one per rule and
    // label, so two gaps with one label count once).
    const once = (rs: string[]): string[] => [...new Set(rs)];
    expect(diff(once(baseline), once(withRules))).toEqual([]);
    expect(
      diff(once(withRules), once(baseline))
        .map((r) => r.split(" ")[1])
        .sort(),
    ).toEqual(["Orders.list", "getOrder"]);
  });
});

describe("ky template on fixtures/requests-ky", () => {
  const files = readTree(join(fixtures, "requests-ky"));
  const API = "ep:repo:@rq/api:";

  it("joins prefixUrl with and without a trailing slash, and records an instance that is not exported", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    const rs = records(g);
    const f = "apps/web/src/features/users.ts";
    expect(on(rs, "listUsers")).toEqual([`edge -> ${API}GET /api/users high ${f}:4`]);
    expect(on(rs, "saveUser")).toEqual([`edge -> ${API}PUT /api/users/:id high ${f}:7`]);
    expect(on(rs, "removeUser")).toEqual([`edge -> ${API}DELETE /api/users/:id high ${f}:9`]);
    expect(on(rs, "getOrder")).toEqual([
      `edge -> ${API}GET /api/orders/:id high apps/web/src/features/orders.ts:6`,
    ]);
    expect(on(rs, "missing")).toEqual(["gap no_endpoint GET /api/nothing"]);
    expect(ruleOf(g, "missing")).toEqual(["recipe/no_endpoint"]);
    // The default ky import: a path relative to the page, and an absolute URL.
    expect(on(rs, "defaults")).toEqual([`edge -> ${API}GET /api/users high ${f}:15`]);
    expect(on(rs, "external")).toEqual(["gap external_url GET https://api.example.com/users"]);
  });

  it("leaves what a rule cannot read to the built-in rules", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    // The prefix comes from the environment, and `extend` keeps the parent's prefix: the built-in rules read them.
    expect(ruleOf(g, "envBase")).toEqual([]);
    expect(on(records(g), "envBase")).toEqual([
      `edge -> ${API}GET /api/users low apps/web/src/features/users.ts:12`,
    ]);
    expect(on(records(g), "viaExtend")).toEqual([
      `edge -> ${API}GET /api/users/:id high apps/web/src/features/users.ts:13`,
    ]);
    expect(records(g).filter((r) => r.split(" ")[1] === "lookup")).toEqual([]);
  });

  it("makes one record per call, and the built-in records of the other calls are unchanged", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    const withRules = records(g);
    const baseline = records(await indexGraph((await makeRepo(withoutRecipe(files))).dir));
    expect(doubled(g)).toEqual([]);
    expect(diff(baseline, withRules)).toEqual([]);
    expect(diff(withRules, baseline).map((r) => r.split(" ")[1])).toEqual(["getOrder"]);
  });
});

describe("platform-fetch template on fixtures/requests-fetch", () => {
  const files = readTree(join(fixtures, "requests-fetch"));
  const API = "ep:repo:@rq/api:";

  it("reads fetch with a method, an environment base, and leaves the other calls to the built-in rules", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    const rs = records(g);
    const f = "apps/web/src/features/users.ts";
    expect(on(rs, "createUser")).toEqual([`edge -> ${API}POST /api/users high ${f}:3`]);
    expect(on(rs, "removeUser")).toEqual([`edge -> ${API}DELETE /api/users/:id high ${f}:4`]);
    // A base from the environment is dropped by `leading-base`, as the recipe of `fixtures/linking-repos/web` does.
    expect(on(rs, "fromEnv")).toEqual([`edge -> ${API}GET /api/users high ${f}:5`]);
    expect(on(rs, "fromVite")).toEqual([`edge -> ${API}GET /api/orders/:id high ${f}:6`]);
    expect(on(rs, "external")).toEqual(["gap external_url GET https://api.example.com/users"]);
    // Not text, a base that is a parameter, a method that is not text, an init that is not an object: not the rule's.
    for (const name of ["dynamic", "withParam", "withMethodVar", "withInit"]) {
      expect(
        ruleOf(g, name).filter((r) => r.startsWith("recipe/")),
        name,
      ).toEqual([]);
    }
    // `client.fetch(...)` is a call of a method, not the global function.
    expect(on(rs, "other")).toEqual([]);
  });

  it("does not cover a fetch that a file declares itself, and makes no second record", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    // The built-in rule still records it (it does not look at scope); the rule leaves it alone.
    expect(ruleOf(g, "local").filter((r) => r.startsWith("recipe/"))).toEqual([]);
    const withRules = records(g);
    expect(doubled(g)).toEqual([]);
    const baseline = records(await indexGraph((await makeRepo(withoutRecipe(files))).dir));
    expect(withRules.length).toBe(baseline.length);
    // The two calls with an environment base are read the same way with and without the rules.
    expect(diff(baseline, withRules)).toEqual([]);
    expect(diff(withRules, baseline)).toEqual([]);
  });
});

describe("parity with the built-in rules on fixtures/linking and fixtures/linking-repos", () => {
  const axios = RECIPE_TEMPLATES.find((t) => t.id === "axios");
  const ky = RECIPE_TEMPLATES.find((t) => t.id === "ky");
  const addTemplates = (text: string | undefined): string => {
    const recipe = JSON.parse(text ?? '{"version":1,"helpers":[],"rules":[]}') as {
      helpers: string[];
      rules: unknown[];
    };
    return JSON.stringify({
      ...recipe,
      rules: [...recipe.rules, ...(axios?.rules ?? []), ...(ky?.rules ?? [])],
    });
  };
  const without = (files: Record<string, string>, prefix = ""): Record<string, string> => {
    // The fixture's own lock does not list the template rules: the recipe is read as a plain, unlocked one.
    const copy = { ...files };
    delete copy[`${prefix}.codeplumb/recipe.lock.json`];
    return copy;
  };

  it("fixtures/linking: the same records, rule names aside", async () => {
    const files = readTree(join(fixtures, "linking"));
    const plain = without(files);
    const withTemplates = {
      ...plain,
      ".codeplumb/recipe.json": addTemplates(files[".codeplumb/recipe.json"]),
    };
    const a = await indexGraph((await makeRepo(plain)).dir);
    const b = await indexGraph((await makeRepo(withTemplates)).dir);
    expect(records(b)).toEqual(records(a));
    // The rules did make records: the instance calls of same-origin.ts are theirs.
    const own = b.nodes.filter((n) => n.kind === "client_call" && n.data.rule === "recipe").length;
    const inA = a.nodes.filter((n) => n.kind === "client_call" && n.data.rule === "recipe").length;
    expect(own).toBeGreaterThan(inA);
  });

  it("fixtures/linking-repos web: the same outcomes as the built-in rules", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeplumb-reqtpl-"));
    const data = mkdtempSync(join(tmpdir(), "codeplumb-reqtpl-data-"));
    cleanups.push(() => {
      rmSync(root, { recursive: true, force: true });
      rmSync(data, { recursive: true, force: true });
    });
    const run = async (name: string, templates: boolean): Promise<Graph> => {
      const dir = join(root, name);
      for (const repo of ["web", "users-api", "billing"]) {
        cpSync(join(fixtures, "linking-repos", repo), join(dir, repo), { recursive: true });
        if (repo === "web") {
          const recipePath = join(dir, repo, ".codeplumb/recipe.json");
          rmSync(join(dir, repo, ".codeplumb/recipe.lock.json"), { force: true });
          if (templates) writeFileSync(recipePath, addTemplates(readFileSync(recipePath, "utf8")));
        }
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: join(dir, repo), stdio: "ignore" });
        git("init", "-q", "-b", "main");
        git("add", "-A", "-f");
        git(
          "-c",
          "user.name=f",
          "-c",
          "user.email=f@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-qm",
          "x",
        );
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "codeplumb-workspace.json"),
        JSON.stringify({ repos: ["web", "users-api", "billing"].map((r) => ({ path: `./${r}`, repo: r })) }),
      );
      const paths = resolvePaths(join(dir, "web"), {
        HOME: join(data, name),
        CLAUDE_PLUGIN_DATA: join(data, name),
      });
      for (const repo of ["users-api", "billing", "web"]) {
        await indexRepo(
          resolvePaths(join(dir, repo), { HOME: join(data, name), CLAUDE_PLUGIN_DATA: join(data, name) }),
          {
            layer: "main",
          },
        );
      }
      const store = openStore(paths.dbPath, { repo: paths.repo });
      try {
        const g = dumpGraph(store);
        return { nodes: (g.adapterNodes ?? []) as Graph["nodes"], edges: g.edges as Graph["edges"] };
      } finally {
        store.close();
      }
    };
    const a = records(await run("plain", false));
    const b = records(await run("templates", true));
    expect(b).toEqual(a);
    expect(a.filter((r) => r.startsWith("edge viaAxios") || r.startsWith("edge viaKy"))).toHaveLength(2);
  });
});

describe("template regular expressions", () => {
  const decls = RECIPE_TEMPLATES.flatMap((t) =>
    t.rules.flatMap((r) =>
      ((r.emit as { receiverDecl?: string[] }).receiverDecl ?? []).map(
        (re) => [`${t.id}/${String(r.id)}`, re] as const,
      ),
    ),
  );

  // A linear pattern costs about 8 times as much on a text 8 times as long, on any machine; a backtracking one costs
  // 64 times or more. `r.ok` says that the runner finishes each pattern on the full text at all.
  it("runs every receiverDecl pattern on hostile text inside the time budget", {
    timeout: 120_000,
    retry: 2,
  }, () => {
    expect(decls.length).toBeGreaterThan(0);
    const runner = new RegexRunner(10_000, 600_000);
    /** The hostile texts, each repeated part `1 / divisor` as often. */
    const hostile = (divisor: number): string[] => {
      const x = (part: string, n: number): string => part.repeat(n / divisor);
      return [
        `${x("api = axios.create({ ", 3000)}`,
        `${x("api ", 20000)}= ky.create(`,
        `api: ${x("x ", 40000)}`,
        `const api = axios.create({${x(" ", 60000)}`,
        `const api = ky.create({ ${x("a", 60000)}`,
        `const api = axios.create({ baseURL: "${x("/a", 30000)}`,
        `${x("api = ky.create(", 4000)} prefixUrl`,
        `${x("api = axios.create(", 4000)} baseURL`,
        // The whole-value and spread checks of the base: a long config after the literal, many spreads, a value that never closes.
        `const api = axios.create({ baseURL: "/a", ${x("x: 1, ", 20000)}`,
        `const api = ky.create({ prefixUrl: "/a", ${x("...a, ", 10000)}`,
        `const api = axios.create({ ${x("...a, ", 10000)}baseURL: "/a" }`,
        `const api = axios.create({ ${x("baseURL ", 8000)}`,
        `const api = ky.create({ prefixUrl: "${x("/a", 30000)}" + `,
      ];
    };
    const full = hostile(1);
    const eighth = hostile(8);
    try {
      // Several rules share a pattern; each distinct one is run once.
      for (const [re, id] of new Map(decls.map(([id, re]) => [re, id]))) {
        const source = re.replaceAll("{prop}", "api");
        const rx = new RegExp(source, "sd");
        for (const text of full)
          expect(runner.run(source, "s", text, true).ok, `${id} on ${text.slice(0, 20)}`).toBe(true);
        expectProportional(
          () => eighth.map((text) => rx.exec(text)),
          () => full.map((text) => rx.exec(text)),
          8,
        );
      }
    } finally {
      runner.close();
    }
  });
});

/** The template rules of the given templates as one recipe, the way `init` writes them once adopted. */
function templateRecipe(...ids: string[]): string {
  const ts = RECIPE_TEMPLATES.filter((t) => ids.includes(t.id));
  const helpers = [...new Set(ts.flatMap((t) => (t.shell.helpers as string[] | undefined) ?? []))];
  return JSON.stringify({ version: 1, helpers, rules: ts.flatMap((t) => t.rules) });
}

const REQUESTS_PKG = {
  root: '{ "name": "x", "private": true }',
  workspace: 'packages:\n  - "apps/*"\n',
  web: '{ "name": "@rq/web", "private": true, "type": "module", "dependencies": { "axios": "^1.7.0", "ky": "^1.0.0" } }',
  api: '{ "name": "@rq/api", "private": true, "type": "module", "dependencies": { "hono": "^4.0.0" } }',
};
const SERVER = `import { Hono } from "hono";
const users = new Hono();
users.get("/users", (c) => c.json([]));
users.post("/users", (c) => c.json({}));
users.get("/v2/users", (c) => c.json([]));
users.get("/v1/charges", (c) => c.json([]));
export const app = new Hono();
app.route("/api", users);
app.get("/users", (c) => c.json([]));
app.get("/v1/charges", (c) => c.json([]));
`;

/**
 * The records of a web workspace (files under `apps/web/src/`) and a Hono server, with the built-in rules alone and
 * with the request templates adopted. The test of every case below: where the built-in rules gave a record, the
 * template does not give a different one.
 */
async function sideBySide(
  web: Record<string, string>,
  api: Record<string, string> = {},
  templates: string[] = ["platform-fetch", "axios", "ky"],
): Promise<{ base: string[]; tpl: string[]; baseGraph: Graph; tplGraph: Graph }> {
  const files: Record<string, string> = {
    "package.json": REQUESTS_PKG.root,
    "pnpm-workspace.yaml": REQUESTS_PKG.workspace,
    "apps/web/package.json": REQUESTS_PKG.web,
    "apps/api/package.json": REQUESTS_PKG.api,
    "apps/api/src/app.ts": SERVER,
    ...Object.fromEntries(Object.entries(api).map(([k, v]) => [`apps/api/src/${k}`, v])),
    ...Object.fromEntries(Object.entries(web).map(([k, v]) => [`apps/web/src/${k}`, v])),
  };
  const baseGraph = await indexGraph((await makeRepo(files)).dir);
  const tplGraph = await indexGraph(
    (await makeRepo({ ...files, ".codeplumb/recipe.json": templateRecipe(...templates) })).dir,
  );
  return { base: records(baseGraph), tpl: records(tplGraph), baseGraph, tplGraph };
}
/** The record lines of one caller, without its name. */
const of = (rs: string[], caller: string): string[] => on(rs, caller);

describe("a template does not replace a record the built-in rules made correctly", () => {
  const API = "ep:repo:@rq/api:";

  it("a fetch that the file imports or declares is not the platform fetch", async () => {
    const wrapper = 'export const fetch = (p: string) => globalThis.fetch("/api" + p);\n';
    const f = (name: string, head: string, call = 'fetch("/users")') =>
      `${head}\nexport const ${name} = () => ${call};\n`;
    const web: Record<string, string> = {
      "features/myfetch.ts": wrapper,
      "features/myfetchd.ts": "const f = (p: string) => globalThis.fetch(`/api${p}`);\nexport default f;\n",
      "features/named.ts": f("named", 'import { fetch } from "./myfetch";'),
      "features/namedMethod.ts": f(
        "namedMethod",
        'import { fetch } from "./myfetch";',
        'fetch("/users", { method: "POST" })',
      ),
      "features/renamed.ts": f(
        "renamed",
        'import { fetch as nodeFetch } from "./myfetch";',
        'nodeFetch("/users")',
      ),
      "features/aliased.ts": f("aliased", 'import { fetch as fetch } from "./myfetch";'),
      "features/dflt.ts": f("dflt", 'import fetch from "./myfetchd";'),
      "features/ns.ts": f("ns", 'import * as fetch from "./myfetchd";'),
      "features/req.ts": f("req", 'const { fetch } = require("./myfetch");'),
      "features/reqAlias.ts": f("reqAlias", 'const { wrapped: fetch } = require("./myfetch");'),
      "features/reqWhole.ts": f("reqWhole", 'const fetch = require("./myfetch");'),
      "features/local.ts": f("local", "function fetch(p: string) { return globalThis.fetch(`/api${p}`); }"),
      "features/param.ts": 'export const param = (fetch: typeof globalThis.fetch) => fetch("/users");\n',
      "features/inner.ts":
        'export const inner = () => { const fetch = (p: string) => globalThis.fetch("/api" + p); return fetch("/users"); };\n',
      // The control: the platform fetch, read by the template.
      "features/plain.ts": f("plain", ""),
    };
    const { base, tpl, tplGraph } = await sideBySide(web);
    for (const name of [
      "named",
      "namedMethod",
      "renamed",
      "aliased",
      "dflt",
      "ns",
      "req",
      "reqAlias",
      "reqWhole",
      "local",
      "param",
      "inner",
    ]) {
      expect(of(tpl, name), name).toEqual(of(base, name));
      expect(
        ruleOf(tplGraph, name).filter((r) => r.startsWith("recipe/")),
        name,
      ).toEqual([]);
    }
    // The imported wrapper adds "/api": the record is the built-in one, and it is the right one.
    expect(of(tpl, "named")).toEqual([`edge -> ${API}GET /api/users high apps/web/src/features/named.ts:2`]);
    expect(of(tpl, "namedMethod")).toEqual(of(base, "namedMethod"));
    // `fetch` as the platform function is still the template's: `/users` is read as it is written.
    expect(of(tpl, "plain")).toEqual([`edge -> ${API}GET /users high apps/web/src/features/plain.ts:2`]);
  });

  const libs = (decl: string, call: string) =>
    `import axios from "axios";\nimport ky from "ky";\nconst VERSION = "/v2";\nconst common = { baseURL: "/api" };\ndeclare const flag: boolean;\ndeclare function getBase(): string;\n${decl}\n${call}\n`;

  it("an instance whose base is more than one string literal is left to the built-in rules", async () => {
    const cases: [string, string, string][] = [
      [
        "concat",
        'export const inst = axios.create({ baseURL: "/api" + VERSION });',
        'export const concat = () => inst.get("/users");',
      ],
      [
        "concatAfter",
        'export const inst2 = axios.create({ baseURL: VERSION + "/api" });',
        'export const concatAfter = () => inst2.get("/users");',
      ],
      [
        "tplSub",
        "export const inst3 = axios.create({ baseURL: `/api${VERSION}` });",
        'export const tplSub = () => inst3.get("/users");',
      ],
      [
        "called",
        "export const inst4 = axios.create({ baseURL: getBase() });",
        'export const called = () => inst4.get("/users");',
      ],
      [
        "cond",
        'export const inst5 = axios.create({ baseURL: flag ? "/api" : "/api/v2" });',
        'export const cond = () => inst5.get("/users");',
      ],
      [
        "spread",
        "export const inst6 = axios.create({ ...common });",
        'export const spread = () => inst6.get("/users");',
      ],
      [
        "spreadAfter",
        'export const inst7 = axios.create({ baseURL: "/api", ...common });',
        'export const spreadAfter = () => inst7.get("/users");',
      ],
      [
        "spreadBefore",
        'export const inst8 = axios.create({ ...common, baseURL: "/x" });',
        'export const spreadBefore = () => inst8.get("/users");',
      ],
      [
        "spreadOnly",
        "export const inst9 = axios.create({ ...common, timeout: 1 });",
        'export const spreadOnly = () => inst9.get("/users");',
      ],
      [
        "kyConcat",
        'export const k1 = ky.create({ prefixUrl: "/api" + VERSION });',
        'export const kyConcat = () => k1.get("users");',
      ],
      [
        "kyTpl",
        "export const k2 = ky.create({ prefixUrl: `/api${VERSION}` });",
        'export const kyTpl = () => k2.get("users");',
      ],
      [
        "kyCalled",
        "export const k3 = ky.create({ prefixUrl: getBase() });",
        'export const kyCalled = () => k3.get("users");',
      ],
      [
        "kySpread",
        "export const k4 = ky.create({ ...common });",
        'export const kySpread = () => k4.get("users");',
      ],
      [
        "kySpreadAfter",
        'export const k5 = ky.create({ prefixUrl: "/api", ...common });',
        'export const kySpreadAfter = () => k5.get("users");',
      ],
      [
        "kyNone",
        "export const k6 = ky.create({ timeout: 1 });",
        'export const kyNone = () => k6.get("users");',
      ],
    ];
    const web = Object.fromEntries(
      cases.map(([name, decl, call]) => [`features/${name}.ts`, libs(decl, call)]),
    );
    const { base, tpl, tplGraph } = await sideBySide(web);
    for (const [name] of cases) {
      expect(of(tpl, name), name).toEqual(of(base, name));
      expect(
        ruleOf(tplGraph, name).filter((r) => r.startsWith("recipe/")),
        name,
      ).toEqual([]);
    }
    // The built-in rules read the concatenation, so a wrong template record would have shown against them.
    expect(of(base, "concat")).toEqual([
      `edge -> ${API}GET /api/v2/users high apps/web/src/features/concat.ts:8`,
    ]);
    expect(of(base, "kyConcat")).toEqual([
      `edge -> ${API}GET /api/v2/users high apps/web/src/features/kyConcat.ts:8`,
    ]);
  });

  it("an instance that is not exported and whose base is not one literal gets no record from a template either", async () => {
    const web = {
      "features/local.ts": `import axios from "axios";
import ky from "ky";
const VERSION = "/v2";
const a = axios.create({ baseURL: "/api" + VERSION });
const b = axios.create({ ...{ baseURL: "/api" } });
const c = ky.create({ prefixUrl: "/api" + VERSION });
export const concat = () => a.get("/users");
export const spread = () => b.get("/users");
export const kyConcat = () => c.get("users");
`,
    };
    const { tpl } = await sideBySide(web);
    for (const name of ["concat", "spread", "kyConcat"]) expect(of(tpl, name), name).toEqual([]);
  });

  it("an instance whose base is the whole literal is read, whatever else its config holds", async () => {
    const web = {
      "features/ok.ts": `import axios from "axios";
import ky from "ky";
const a = axios.create({ timeout: 1, baseURL: "/api", headers: "x" });
const b = axios.create({ baseURL: "/api", timeout: 1, });
const c = axios.create({ baseURL: "/api" });
const d = ky.create({ timeout: 1, prefixUrl: "/api" });
export const one = () => a.get("/users");
export const two = () => b.get("/users");
export const three = () => c.get("/users");
export const four = () => d.get("users");
`,
    };
    const { tpl } = await sideBySide(web);
    for (const [name, line] of [
      ["one", 7],
      ["two", 8],
      ["three", 9],
      ["four", 10],
    ] as const)
      expect(of(tpl, name), name).toEqual([
        `edge -> ${API}GET /api/users high apps/web/src/features/ok.ts:${line}`,
      ]);
  });

  it("pins what a template reads in server code: an environment base is read without its base (specified)", async () => {
    // This is the behavior the spec asks for, so a later change is a decision: once adopted, `platform-fetch` has no
    // `when`, so it runs in every workspace, and `leading-base` drops a base that comes from the environment. A call
    // in server code that is made to another service is read as a path of this repository.
    const api = {
      "upstream.ts": `export const callStripe = () => fetch(\`\${process.env.STRIPE_URL}/v1/charges\`);
export const callAuth = () => fetch(\`\${process.env.AUTH_URL}/users\`, { method: "PUT" });
`,
    };
    const { base, tpl } = await sideBySide({}, api);
    // Built-in rules: the same. The host of an environment base is not known, and this workspace serves the path
    // itself, so the call may be to another service: the edge is `low`.
    expect(of(base, "callStripe")).toEqual([`edge -> ${API}GET /v1/charges low apps/api/src/upstream.ts:1`]);
    expect(of(base, "callAuth")).toEqual(["gap no_endpoint PUT /users"]);
    // Template: the path after the base is read. It links to this repository's endpoint of the same path, or is a
    // call to an endpoint that does not exist.
    expect(of(tpl, "callStripe")).toEqual([`edge -> ${API}GET /v1/charges low apps/api/src/upstream.ts:1`]);
    expect(of(tpl, "callAuth")).toEqual(["gap no_endpoint PUT /users"]);
  });

  it("an instance declared inside a function is not the `api` of a module-level Map, before or after it", async () => {
    // `receiverDecl` reads the declaration of the name in the functions and blocks around the call (spec section 5), so
    // the instance of `make` is not what `early` and `late` call: both use the Map.
    const web = {
      "features/scope.ts": `import axios from "axios";
function make() { const api = axios.create({ baseURL: "/api" }); return api; }
export const early = () => api.get("/users");
const api = new Map<string, string>();
export const late = () => api.get("/users");
export const used = make;
`,
    };
    const { tpl } = await sideBySide(web);
    expect(of(tpl, "early")).toEqual([]);
    expect(of(tpl, "late")).toEqual([]);
  });
});

describe("the shadow check of platform-fetch does not search the whole file for each call", () => {
  const rules = RECIPE_TEMPLATES.find((t) => t.id === "platform-fetch")?.rules ?? [];
  const rule = (id: string) => rules.find((r) => r.id === id)?.rule as Record<string, unknown>;
  const calls = (n: number, per: number): string => {
    const one = (i: number) => `fetch("/api/u${i}", { method: "POST" });`;
    if (per === 0) return Array.from({ length: n }, (_, i) => one(i)).join("\n");
    const fns: string[] = [];
    for (let f = 0; f < n / per; f++)
      fns.push(
        `function f${f}() {\n${Array.from({ length: per }, (_, i) => one(f * per + i)).join("\n")}\n}`,
      );
    return fns.join("\n");
  };
  const time = (src: string, id: string): { ms: number; n: number } => {
    const root = parse(Lang.TypeScript, src).root();
    const t0 = performance.now();
    const n = root.findAll({ rule: rule(id) as never }).length;
    return { ms: performance.now() - t0, n };
  };

  /** The best of three runs of each of `runs`, taken in turns after one warm-up of each, in ms. */
  const bestOf3 = (runs: (() => number)[]): number[] => {
    for (const r of runs) r();
    const best = runs.map(() => Number.POSITIVE_INFINITY);
    for (let round = 0; round < 3; round++)
      runs.forEach((r, i) => {
        best[i] = Math.min(best[i] as number, r());
      });
    return best as number[];
  };
  const runOf = (make: (n: number) => string, id: string, m: number, count: (n: number) => number) => () => {
    const r = time(make(m), id);
    expect(r.n).toBe(count(m));
    return r.ms;
  };
  /**
   * Guards against a rule that reads the whole file for each call: 4 times the input must cost less than `factor` times
   * as long, plus a second for noise; a loaded machine slows both sizes alike, and each size is the best of three runs
   * taken in turns. A whole-file scan grows with the square of the input: about 16 times for 4 times the input, measured
   * 15.6 to 17.6 times. Calls in functions of 50 are not linear either: each call reads the direct children of the file
   * (n / 50 of them), so 4 times the input costs about 9 to 12 times as much, which is why that layout can only use a
   * `factor` of 16 and cannot tell the two apart. The layout of functions of 500 calls grows about 4 times (its file has
   * few children), so a `factor` of 8 separates it from a whole-file scan.
   */
  const expectNoWholeFileScan = (
    make: (n: number) => string,
    id: string,
    n: number,
    count: (n: number) => number,
    factor = 16,
  ) => {
    const [small, large] = bestOf3([runOf(make, id, n, count), runOf(make, id, 4 * n, count)]) as [
      number,
      number,
    ];
    expect(large).toBeLessThan(factor * small + 1000);
  };
  const flaky = { timeout: 120_000, retry: 2 };

  // The check reads the statements of the enclosing blocks and of the file, not the whole file for each call. Calls in
  // functions of 50 are not linear (each call reads the n / 50 direct children of the file, so 4 times the input costs
  // about 12 times as much); the layout of functions of 500 is the one that tells a whole-file scan apart. A flat file of
  // thousands of top-level statements, and a file of thousands of exported functions each making a readable `fetch`
  // call, are quadratic (spec section 5 gives the figures): they get no timing assertion here.
  it("calls in functions of 50 do not scan the whole file at 2,500 and 10,000 calls", flaky, () => {
    const make = (n: number) => calls(n, 50);
    expectNoWholeFileScan(make, "fetch-method", 2500, (n) => n);
  });

  it(
    "calls in functions of 500 grow about 4 times for 4 times the input, which a whole-file scan does not",
    flaky,
    () => {
      expectNoWholeFileScan(
        (n) => calls(n, 500),
        "fetch-method",
        2500,
        (n) => n,
        8,
      );
    },
  );

  it("fetch-get is as cheap as fetch-method", flaky, () => {
    const post = (n: number) => calls(n, 50);
    const get = (n: number) => post(n).replaceAll(', { method: "POST" }', "");
    const [method, getMs] = bestOf3([
      runOf(post, "fetch-method", 2500, (n) => n),
      runOf(get, "fetch-get", 2500, (n) => n),
    ]) as [number, number];
    expect(getMs).toBeLessThan(3 * method + 1000);
  });

  it(
    "exported functions whose URL is a call or a name are skipped before the shadow check (1,000 and 4,000 functions)",
    flaky,
    () => {
      const exported = (n: number, url: (i: number) => string, opts: boolean) =>
        Array.from(
          { length: n },
          (_, i) =>
            `export function f${i}() { return fetch(${url(i)}${opts ? ', { method: "POST" }' : ""}); }`,
        ).join("\n");
      for (const [id, opts] of [
        ["fetch-method", true],
        ["fetch-get", false],
      ] as const) {
        for (const url of [
          (i: number) => `u${i}()`,
          (i: number) => `base${i}`,
          (i: number) => `BASE + "/x${i}"`,
        ])
          expectNoWholeFileScan(
            (n) => exported(n, url, opts),
            id,
            1000,
            () => 0,
          );
      }
    },
  );

  it("finds the shadows in the same files", () => {
    const body = calls(20, 0);
    for (const head of [
      'import { fetch } from "./x";',
      "function fetch() {}",
      'const { fetch } = require("x");',
    ])
      expect(time(`${head}\n${body}`, "fetch-method").n, head).toBe(0);
    expect(time(body, "fetch-method").n).toBe(20);
  });
});

describe("hono-openapi template on fixtures/openapi-routes", () => {
  const files = readTree(join(fixtures, "openapi-routes"));
  const API = "ep:repo:@oa/api:";
  const endpoints = (g: Graph): string[] =>
    g.nodes
      .filter((n) => n.kind === "endpoint")
      .map((n) => n.id.slice(API.length))
      .sort();

  it("every createRoute route that is registered in its file is an endpoint with its method and path", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    // Inline (`app.openapi(createRoute({...}), h)`): GET /users. Declared apart and registered in the same file:
    // POST /users, GET /users/{id}, and the two routes of the sub app, under its mount prefix. A plain route next to
    // them is read by `openapi-route-plain`. The `{id}` segment is kept as written: the linker reads `{name}` and
    // `:name` alike.
    expect(endpoints(g)).toEqual([
      "GET /admin/stats",
      "GET /health",
      "GET /users",
      "GET /users/search",
      "GET /users/{id}",
      "POST /admin/purge/{scope}",
      "POST /users",
      "PUT /users/{id}",
    ]);
    // One node per route: no rule made a second one.
    expect(g.nodes.filter((n) => n.kind === "endpoint").length).toBe(8);
    expect(new Set(g.nodes.filter((n) => n.kind === "endpoint").map((n) => n.id)).size).toBe(8);
  });

  it("leaves out a route that is never registered, and a route declared in another file (a limit)", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    const got = endpoints(g).join("\n");
    // `unused` is declared and never given to `.openapi(...)`.
    expect(got).not.toContain("/internal/unused");
    // `listOrders` and `getOrder` are declared in orders.ts and registered in app.ts: one match cannot read both files.
    expect(got).not.toContain("/orders");
  });

  it("client calls link to the endpoints, and the calls to the routes it leaves out are gaps", async () => {
    const g = await indexGraph((await makeRepo(files)).dir);
    const rs = records(g);
    const f = "apps/web/src/calls.ts";
    expect(on(rs, "listUsers")).toEqual([`edge -> ${API}GET /users high ${f}:1`]);
    expect(on(rs, "getUser")).toEqual([`edge -> ${API}GET /users/{id} high ${f}:2`]);
    expect(on(rs, "createUser")).toEqual([`edge -> ${API}POST /users high ${f}:3`]);
    expect(on(rs, "adminStats")).toEqual([`edge -> ${API}GET /admin/stats high ${f}:6`]);
    expect(on(rs, "purge")).toEqual([`edge -> ${API}POST /admin/purge/{scope} high ${f}:7`]);
    expect(on(rs, "health")).toEqual([`edge -> ${API}GET /health high ${f}:8`]);
    expect(on(rs, "listOrders")).toEqual(["gap no_endpoint GET /orders"]);
    expect(on(rs, "removeInternal")).toEqual(["gap no_endpoint DELETE /internal/unused"]);
    expect(doubled(g)).toEqual([]);
  });

  it("a repo with approved Hono rules is still offered hono-openapi", async () => {
    const stripped = Object.fromEntries(Object.entries(files).filter(([p]) => !p.startsWith(".codeplumb/")));
    const repo = await makeRepo(stripped);
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" });
    // Approve the Hono template's rules, as a repo that ran `init` on Hono code before would have.
    const hono = RECIPE_TEMPLATES.find((t) => t.id === "hono");
    mkdirSync(join(repo.dir, ".codeplumb"), { recursive: true });
    writeFileSync(
      join(repo.dir, ".codeplumb/recipe.json"),
      JSON.stringify({ ...hono?.shell, rules: hono?.rules }),
    );
    expect((await adoptRecipe(paths)).wrote).toBe(true);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const got = await proposeFromTemplates(store, paths);
      // The `hono` template is skipped (its rules are approved); `hono-openapi` is keyed on `@hono/zod-openapi`.
      expect(Object.keys(got.proposed).sort()).toEqual(["hono-openapi", "platform-fetch"]);
      // This fixture has no `Hono` app, so the Hono rules adopted above failed the gate and none is approved: nothing
      // is left out as a duplicate.
      expect(got.proposed["hono-openapi"]).toEqual([
        "openapi-app",
        "openapi-mount",
        "openapi-route-plain",
        "openapi-route-inline",
        "openapi-route-inline-hook",
        "openapi-route-declared",
        "openapi-route-declared-hook",
      ]);
    } finally {
      store.close();
    }
  });

  it("its same-file rule reads every route of a file of hundreds, declared before or beside their registration", {
    timeout: 120_000,
    retry: 2,
  }, () => {
    const rules = RECIPE_TEMPLATES.find((t) => t.id === "hono-openapi")?.rules ?? [];
    const declared = rules.find((r) => r.id === "openapi-route-declared")?.rule as never;
    const decl = (i: number) =>
      `const r${i} = createRoute({ method: "get", path: "/u${i}/{id}", responses: {} });`;
    const reg = (i: number) => `app.openapi(r${i}, (c) => c.json({}));`;
    const head =
      'import { createRoute, OpenAPIHono } from "@hono/zod-openapi";\nconst app = new OpenAPIHono();\n';
    const layouts = (n: number) => {
      const range = Array.from({ length: n }, (_, i) => i);
      return {
        beside: head + range.map((i) => `${decl(i)}\n${reg(i)}`).join("\n"),
        "all declared, then all registered": `${head + range.map(decl).join("\n")}\n${range.map(reg).join("\n")}`,
        "never registered": head + range.map(decl).join("\n"),
      };
    };
    const run = (src: string): { ms: number; n: number } => {
      const root = parse(Lang.TypeScript, src).root();
      const t0 = performance.now();
      const n = root.findAll({ rule: declared }).length;
      return { ms: performance.now() - t0, n };
    };
    const n = 500;
    for (const [name, src] of Object.entries(layouts(n)))
      expect(run(src).n, name).toBe(name === "never registered" ? 0 : n);
    // Beside their registration the rule does not look at the later statements, so it gets a ratio test: 4 times the
    // input costs less than 16 times as long, plus a second for noise, each size the best of three runs in turns after
    // one warm-up. The other two layouts look at all the later statements of the block for each route (quadratic: spec
    // section 5 gives the figures) and get none.
    const runs = [n, 4 * n].map((m) => () => run(layouts(m).beside).ms);
    for (const r of runs) r();
    const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
    for (let round = 0; round < 3; round++)
      runs.forEach((r, i) => {
        best[i] = Math.min(best[i] as number, r());
      });
    expect(best[1]).toBeLessThan(16 * (best[0] as number) + 1000);
  });
});

describe("hono-openapi next to the hono template, and on OpenAPIHono apps alone", () => {
  const root = {
    "package.json": '{ "name": "x", "private": true }',
    "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n',
  };
  const pkg = (deps: string) => `{ "name": "@m/api", "private": true, "dependencies": { ${deps} } }`;
  const HONO = '"hono": "^4.0.0"';
  const OA = '"@hono/zod-openapi": "^0.18.0"';
  const route = (method: string, path: string) =>
    `createRoute({ method: "${method}", path: "${path}", responses: {} })`;
  const API = "ep:repo:@m/api:";

  /** What `init` does with the templates, then what the next index says, on a repo made of `files`. */
  async function initThenIndex(files: Record<string, string>) {
    const repo = await makeRepo({ ...root, ...files });
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    let proposed: Record<string, string[]>;
    let adopted: string[];
    let failed: string[];
    try {
      ({ proposed } = await proposeFromTemplates(store, paths));
      mkdirSync(join(repo.dir, ".codeplumb"), { recursive: true });
      writeFileSync(join(repo.dir, ".codeplumb/recipe.json"), proposedRecipeText(store) as string);
      const r = await adoptRecipe(paths);
      expect(r.wrote).toBe(true);
      adopted = r.adopted;
      failed = r.report.rules.filter((g) => !g.passed).map((g) => g.id);
      repo.git(["add", "-A"]);
      repo.git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "recipe"]);
    } finally {
      store.close();
    }
    const graph = await indexGraph(repo.dir);
    const endpoints = graph.nodes
      .filter((n) => n.kind === "endpoint")
      .map((n) => n.id.slice(API.length))
      .sort();
    return { proposed, adopted, failed, endpoints, notes: graph.recipeNotes, graph };
  }

  const plainApp = `import { Hono } from "hono";
export const users = new Hono();
users.get("/list", (c) => c.json([]));
export const app = new Hono();
app.get("/health", (c) => c.text("ok"));
app.route("/users", users);
`;
  const oaApp = `import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
export const items = new OpenAPIHono();
items.openapi(${route("get", "/all")}, (c) => c.json([]));
items.get("/plain", (c) => c.text("ok"));
export const oa = new OpenAPIHono();
oa.openapi(${route("post", "/things")}, (c) => c.json({}), (result, c) => c.json(result));
oa.get("/ping", (c) => c.text("pong"));
oa.route("/items", items);
`;

  it("Hono and OpenAPIHono apps with both templates: one mount rule, adopt passes, every route is there once, the next index is quiet", async () => {
    const r = await initThenIndex({
      "apps/api/package.json": pkg(`${HONO}, ${OA}`),
      "apps/api/src/plain.ts": plainApp,
      "apps/api/src/oa.ts": oaApp,
    });
    const all = Object.values(r.proposed).flat();
    expect(all.filter((id) => id.endsWith("-mount"))).toEqual(["hono-mount"]);
    // The plain-route rule of hono-openapi is the `hono-route` rule: left out as well.
    expect(all).not.toContain("openapi-route-plain");
    expect(r.failed).toEqual([]);
    expect(r.adopted).toEqual(expect.arrayContaining(["hono-mount", "hono-route", "openapi-app"]));
    expect(r.notes.filter((n) => n.includes("not applied"))).toEqual([]);
    // The mount prefixes of both kinds of app, and each route once.
    expect(r.endpoints).toEqual([
      "GET /health",
      "GET /items/all",
      "GET /items/plain",
      "GET /ping",
      "GET /users/list",
      "POST /things",
    ]);
    expect(new Set(r.graph.nodes.map((n) => n.id)).size).toBe(r.graph.nodes.length);
  });

  it("two workspaces, one on hono and one on @hono/zod-openapi: each gets the mount and plain-route rules it needs, each route once, the web call links", async () => {
    const r = await initThenIndex({
      "apps/h/package.json": '{ "name": "@m/h", "private": true, "dependencies": { "hono": "^4.0.0" } }',
      "apps/h/src/plain.ts": plainApp,
      "apps/api/package.json": pkg(OA),
      "apps/api/src/oa.ts": oaApp.replace('"/items"', '"/oa"'),
      "apps/web/package.json": '{ "name": "@m/web", "private": true }',
      "apps/web/src/calls.ts": 'export const get = () => fetch("/oa/all");\n',
    });
    const all = Object.values(r.proposed).flat();
    // Neither mount rule makes the other one redundant: each one runs where the other does not.
    expect(all).toEqual(
      expect.arrayContaining(["hono-mount", "hono-route", "openapi-mount", "openapi-route-plain"]),
    );
    expect(r.failed).toEqual([]);
    expect(r.notes.filter((n) => n.includes("not applied"))).toEqual([]);
    const ids = r.graph.nodes.filter((n) => n.kind === "endpoint").map((n) => n.id.replace(/^ep:repo:/, ""));
    expect(ids.sort()).toEqual([
      "@m/api:GET /oa/all",
      "@m/api:GET /oa/plain",
      "@m/api:GET /ping",
      "@m/api:POST /things",
      "@m/h:GET /health",
      "@m/h:GET /users/list",
    ]);
    expect(new Set(r.graph.nodes.map((n) => n.id)).size).toBe(r.graph.nodes.length);
    expect(
      r.graph.edges.filter((e) => e.kind === "requests").map((e) => `${e.src.split("#").pop()} -> ${e.dst}`),
    ).toEqual(["get -> ep:repo:@m/api:GET /oa/all"]);
  });

  it("after hono-mount is rejected, a second init does not propose it again, and openapi-mount is tried and dropped by the gate", async () => {
    const repo = await makeRepo({
      ...root,
      "apps/api/package.json": pkg(`${HONO}, ${OA}`),
      "apps/api/src/plain.ts": plainApp,
      "apps/api/src/oa.ts": oaApp,
    });
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const first = await proposeFromTemplates(store, paths);
      expect(Object.values(first.proposed).flat()).toContain("hono-mount");
      expect(Object.values(first.proposed).flat()).not.toContain("openapi-mount");
      expect(rejectRule(paths, "hono-mount").rejectedInStore).toBe(1);
      const second = await proposeFromTemplates(store, paths);
      // The rejected rule stays rejected, and no longer holds the coverage: openapi-mount is tried on the workspace that
      // declares @hono/zod-openapi. Run alone (the app rule that finds the sub app is a stored proposal, not part of
      // the gated text) it makes no record, so the gate drops it with `yield`. Pinned: a rejected rule does not make a
      // different rule skipped, and the gate decides what replaces it.
      expect(Object.values(second.proposed).flat()).not.toContain("hono-mount");
      expect(second.proposed["hono-openapi"] ?? []).not.toContain("openapi-mount");
      expect(second.droppedWhy.find((d) => d.rule === "openapi-mount")?.failed).toEqual(["yield"]);
      expect(second.droppedWhy.some((d) => d.rule === "hono-mount")).toBe(false);
      // A third run has nothing new.
      expect((await proposeFromTemplates(store, paths)).proposed).toEqual({});
    } finally {
      store.close();
    }
  });

  it("a repo with only OpenAPIHono apps gets a working mount rule and its plain routes", async () => {
    const r = await initThenIndex({
      "apps/api/package.json": pkg(OA),
      "apps/api/src/oa.ts": oaApp,
    });
    expect(r.proposed["hono-openapi"]).toEqual(
      expect.arrayContaining(["openapi-app", "openapi-mount", "openapi-route-plain"]),
    );
    expect(r.failed).toEqual([]);
    expect(r.notes.filter((n) => n.includes("not applied"))).toEqual([]);
    expect(r.endpoints).toEqual(["GET /items/all", "GET /items/plain", "GET /ping", "POST /things"]);
    expect(new Set(r.graph.nodes.map((n) => n.id)).size).toBe(r.graph.nodes.length);
  });

  it("a second init proposes nothing more, and the left-out rule is not proposed on the second run either", async () => {
    const repo = await makeRepo({
      ...root,
      "apps/api/package.json": pkg(`${HONO}, ${OA}`),
      "apps/api/src/plain.ts": plainApp,
      "apps/api/src/oa.ts": oaApp,
    });
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const first = await proposeFromTemplates(store, paths);
      expect(first.proposed["hono-openapi"]).not.toContain("openapi-mount");
      const again = await proposeFromTemplates(store, paths);
      expect(again.proposed).toEqual({});
      expect(templateLines(again).filter((l) => l.includes("openapi-mount"))).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("rules approved before are not proposed again under another name", async () => {
    const files = {
      ...root,
      "apps/api/package.json": pkg(`${HONO}, ${OA}`),
      "apps/api/src/plain.ts": plainApp,
      "apps/api/src/oa.ts": oaApp,
    };
    const repo = await makeRepo(files);
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" });
    const hono = RECIPE_TEMPLATES.find((t) => t.id === "hono");
    mkdirSync(join(repo.dir, ".codeplumb"), { recursive: true });
    writeFileSync(
      join(repo.dir, ".codeplumb/recipe.json"),
      JSON.stringify({ ...hono?.shell, rules: hono?.rules }),
    );
    expect((await adoptRecipe(paths)).adopted).toEqual(expect.arrayContaining(["hono-mount", "hono-route"]));
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const got = await proposeFromTemplates(store, paths);
      expect(got.proposed["hono-openapi"]).toEqual(
        expect.arrayContaining(["openapi-app", "openapi-route-inline"]),
      );
      expect(got.proposed["hono-openapi"]).not.toContain("openapi-mount");
      expect(got.proposed["hono-openapi"]).not.toContain("openapi-route-plain");
      expect(got.dropped).not.toContain("openapi-mount");
    } finally {
      store.close();
    }
  });

  it("the openapi route rules read a validation hook as a third argument, inline and declared, once each", async () => {
    const r = await initThenIndex({
      "apps/api/package.json": pkg(OA),
      "apps/api/src/oa.ts": `import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
export const app = new OpenAPIHono();
const hook = (result, c) => c.json(result);
app.openapi(${route("get", "/a")}, (c) => c.json({}));
app.openapi(${route("get", "/b")}, (c) => c.json({}), hook);
const c = ${route("post", "/c")};
app.openapi(c, (x) => x.json({}));
const d = ${route("post", "/d")};
app.openapi(d, (x) => x.json({}), hook);
const e = ${route("put", "/e")};
app.openapi(e, (x) => x.json({}), (result, y) => y.json(result));
`,
    });
    expect(r.endpoints).toEqual(["GET /a", "GET /b", "POST /c", "POST /d", "PUT /e"]);
    expect(new Set(r.graph.nodes.map((n) => n.id)).size).toBe(r.graph.nodes.length);
  });
});

describe("a template instance rule is kept when other objects share its method name", () => {
  const pkg = (deps: string) => `{ "name": "@t/web", "private": true, "dependencies": { ${deps} } }`;
  const base = {
    "package.json": '{ "name": "x", "private": true }',
    "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n',
  };
  const others = `
export function readers(searchParams: URLSearchParams, headers: Headers, map: Map<string, string>, formData: FormData) {
  return [searchParams.get("page"), headers.get("accept"), map.get("key"), formData.get("file")];
}
`;
  async function proposed(files: Record<string, string>): Promise<{ kept: string[]; why: string[] }> {
    const repo = await makeRepo({ ...base, ...files });
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const got = await proposeFromTemplates(store, paths);
      return { kept: Object.values(got.proposed).flat(), why: templateLines(got) };
    } finally {
      store.close();
    }
  }

  it("keeps ky-instance-get: three calls on the instance beside four on other objects", async () => {
    const got = await proposed({
      "apps/web/package.json": pkg('"ky": "^1.7.0"'),
      "apps/web/src/calls.ts": `import ky from "ky";
const api = ky.create({ prefixUrl: "https://example.test/api" });
export const a = () => api.get("users");
export const b = () => api.get("orders");
export const c = () => api.get("items");
${others}`,
    });
    expect(got.kept).toContain("ky-instance-get");
    expect(got.why.some((l) => l.includes("ky-instance-get dropped"))).toBe(false);
  });

  it("keeps axios-instance-get: two calls on an instance that is not exported beside three on the default import", async () => {
    const got = await proposed({
      "apps/web/package.json": pkg('"axios": "^1.7.0"'),
      "apps/web/src/calls.ts": `import axios from "axios";
const api = axios.create({ baseURL: "https://example.test/api" });
export const a = () => api.get("/users");
export const b = () => api.get("/orders");
export const c = () => axios.get("/x");
export const d = () => axios.get("/y");
export const e = () => axios.get("/z");
${others}`,
    });
    expect(got.kept).toContain("axios-instance-get");
  });

  describe("the sites a kept rule holds against the candidate detector", () => {
    const axiosCalls = `import axios from "axios";
const api = axios.create({ baseURL: "https://example.test/api" });
export const a = () => api.get("/users");
export const b = () => api.get("/orders");
export const c = () => api.get("/items");
`;
    const localCalls = `const client = makeClient();
export const a = () => client.get("/one");
export const b = () => client.get("/two");
export const c = () => client.get("/three");
`;
    async function open(file: string) {
      const repo = await makeRepo({
        ...base,
        "apps/web/package.json": pkg('"axios": "^1.7.0"'),
        "apps/web/src/calls.ts": file,
      });
      const paths = pathsFor(repo.dir);
      await indexRepo(paths, { layer: "main" });
      const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
      const requests = () => detectAndSync(store, paths).candidates.filter((c) => c.probe === "http-request");
      const edit = async (text: string) => {
        writeFileSync(join(repo.dir, "apps/web/src/calls.ts"), text);
        repo.git(["add", "-A"]);
        repo.git(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "edit"]);
        await indexRepo(paths, { layer: "main" });
      };
      return { repo, paths, store, requests, edit };
    }

    it("are covered while the rule is proposed, and open again once it is rejected", async () => {
      const t = await open(axiosCalls);
      try {
        expect(await proposeFromTemplates(t.store, t.paths)).toMatchObject({
          proposed: { axios: ["axios-instance-get"] },
        });
        expect(t.requests()).toEqual([]);
        expect(rejectRule(t.paths, "axios-instance-get").rejectedInStore).toBe(1);
        expect(t.requests().map((c) => c.sites)).toEqual([3]);
      } finally {
        t.store.close();
      }
    });

    it("do not hide other calls when the file is rewritten: the lines are not the rule's any more", async () => {
      const t = await open(axiosCalls);
      try {
        await proposeFromTemplates(t.store, t.paths);
        expect(t.requests()).toEqual([]);
        await t.edit(localCalls);
        expect(t.requests().map((c) => c.sites)).toEqual([3]);
        // A later proposal reads the file again: the rule matches nothing now and holds nothing.
        await proposeFromTemplates(t.store, t.paths);
        expect(t.requests().map((c) => c.sites)).toEqual([3]);
      } finally {
        t.store.close();
      }
    });

    it("an edit that only moves the covered calls leaves them open until the next proposal, then covered again", async () => {
      const t = await open(axiosCalls);
      try {
        await proposeFromTemplates(t.store, t.paths);
        await t.edit(`// one\n// two\n// three\n${axiosCalls}`);
        // The file changed, so the held lines are not trusted: the detector sees the three calls.
        expect(t.requests().map((c) => c.sites)).toEqual([3]);
        await proposeFromTemplates(t.store, t.paths);
        expect(t.requests()).toEqual([]);
      } finally {
        t.store.close();
      }
    });

    it("are released when the rule is adopted: its own records cover them", async () => {
      const t = await open(axiosCalls);
      try {
        await proposeFromTemplates(t.store, t.paths);
        expect(t.requests()).toEqual([]);
        const text = proposedRecipeText(t.store) as string;
        mkdirSync(join(t.repo.dir, ".codeplumb"), { recursive: true });
        writeFileSync(join(t.repo.dir, ".codeplumb/recipe.json"), text);
        expect((await adoptRecipe(t.paths)).adopted).toContain("axios-instance-get");
        await t.edit(axiosCalls);
        // Committed with its lock and indexed: the hold is gone and the `requests` edges cover the three calls.
        expect(t.requests()).toEqual([]);
      } finally {
        t.store.close();
      }
    });
  });

  it("still drops the rule when nothing in the repository is its instance", async () => {
    const got = await proposed({
      "apps/web/package.json": pkg('"ky": "^1.7.0"'),
      "apps/web/src/calls.ts": `import ky from "ky";\n${others}`,
    });
    expect(got.kept).not.toContain("ky-instance-get");
  });
});

describe("init says which template rules the gate dropped", () => {
  const pkg = (deps: string) => `{ "name": "@t/web", "private": true, "dependencies": { ${deps} } }`;
  const base = {
    "package.json": '{ "name": "x", "private": true }',
    "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n',
  };
  async function lines(files: Record<string, string>): Promise<{ lines: string[]; dropped: string[] }> {
    const repo = await makeRepo({ ...base, ...files });
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const got = await proposeFromTemplates(store, paths);
      return { lines: templateLines(got), dropped: got.dropped };
    } finally {
      store.close();
    }
  }

  it("names every rule of a template for the repository's own dependency that proposed nothing", async () => {
    // The base comes from the environment: the one call matches `axios-instance-get` and makes no record (its base is
    // not a literal), and no other axios rule matches. Without these lines the repo would hear nothing.
    const got = await lines({
      "apps/web/package.json": pkg('"axios": "^1.7.0"'),
      "apps/web/src/calls.ts": `import axios from "axios";
const api = axios.create({ baseURL: process.env.API_URL });
export const list = () => api.get("/users");
`,
    });
    expect(got.lines).toEqual([
      "recipe template: axios, rule axios-instance-get dropped: yield (1 match, 0 records, at least half of the matches must make one)",
      "recipe template: axios, rule axios-instance-delete dropped: min_matches (0 matches, at least 1 needed)",
      "recipe template: axios, rule axios-instance-head dropped: min_matches (0 matches, at least 1 needed)",
      "recipe template: axios, rule axios-instance-options dropped: min_matches (0 matches, at least 1 needed)",
      "recipe template: axios, rule axios-instance-post dropped: min_matches (0 matches, at least 1 needed)",
      "recipe template: 10 more rules dropped",
    ]);
    // The same rules that no `fetch` call needs are not named: `platform-fetch` is offered to every repository.
    expect(got.dropped).toEqual(expect.arrayContaining(["fetch-get", "fetch-method"]));
    expect(got.lines.some((l) => l.includes("fetch-"))).toBe(false);
  });

  it("names at most five dropped rules and counts the rest", () => {
    const droppedWhy = Array.from({ length: 8 }, (_, i) => ({
      rule: `r${i}`,
      template: "t",
      failed: ["yield" as const],
      matches: 2,
      emits: 0,
      named: true,
    }));
    const lines = templateLines({ proposed: {}, dropped: droppedWhy.map((d) => d.rule), droppedWhy });
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe(
      "recipe template: t, rule r0 dropped: yield (2 matches, 0 records, at least half of the matches must make one)",
    );
    expect(lines[5]).toBe("recipe template: 3 more rules dropped");
  });

  it("lists the drops that matched before the drops with no match, each group in its order", () => {
    const d = (rule: string, matches: number) => ({
      rule,
      template: "t",
      failed: [matches > 0 ? ("yield" as const) : ("min_matches" as const)],
      matches,
      emits: 0,
      named: true,
    });
    const droppedWhy = [d("z0", 0), d("z1", 0), d("m0", 2), d("z2", 0), d("m1", 4), d("z3", 0), d("z4", 0)];
    const lines = templateLines({ proposed: {}, dropped: droppedWhy.map((x) => x.rule), droppedWhy });
    expect(lines.map((l) => l.match(/rule (\S+) dropped/)?.[1] ?? l)).toEqual([
      "m0",
      "m1",
      "z0",
      "z1",
      "z2",
      "recipe template: 2 more rules dropped",
    ]);
  });
});
