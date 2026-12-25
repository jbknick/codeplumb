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
import { afterAll, describe, expect, it } from "vitest";
import { dumpGraph, indexRepo } from "../indexer.js";
import { resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import { RegexRunner } from "./helpers/bounded-regex.js";
import { RECIPE_TEMPLATES } from "./templates.js";
import { type Graph, indexGraph, makeRepo } from "./testkit.js";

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
    // The base comes from the environment: the instance rule does not match, the built-in gap stays.
    expect(ruleOf(g, "envBase")).toEqual(["instance/dynamic_url"]);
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
    expect(ruleOf(g, "envBase")).toEqual(["instance/dynamic_url"]);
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
    // Only the two calls with an environment base change: a dynamic_url gap becomes a link.
    expect(diff(baseline, withRules).map((r) => r.split(" ")[1])).toEqual(["fromEnv", "fromVite"]);
    expect(diff(withRules, baseline).map((r) => r.split(" ")[1])).toEqual(["fromEnv", "fromVite"]);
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

  it("runs every receiverDecl pattern on hostile text inside the time budget", () => {
    expect(decls.length).toBeGreaterThan(0);
    const runner = new RegexRunner();
    const hostile = [
      `${"api = axios.create({ ".repeat(3000)}`,
      `${"api ".repeat(20000)}= ky.create(`,
      `api: ${"x ".repeat(40000)}`,
      `const api = axios.create({${" ".repeat(60000)}`,
      `const api = ky.create({ ${"a".repeat(60000)}`,
      `const api = axios.create({ baseURL: "${"/a".repeat(30000)}`,
      `${"api = ky.create(".repeat(4000)} prefixUrl`,
      `${"api = axios.create(".repeat(4000)} baseURL`,
    ];
    try {
      for (const [id, re] of decls) {
        for (const text of hostile) {
          const t0 = performance.now();
          const r = runner.run(re.replaceAll("{prop}", "api"), "s", text, true);
          expect(r.ok, `${id} on ${text.slice(0, 20)}`).toBe(true);
          expect(performance.now() - t0, id).toBeLessThan(100);
        }
      }
    } finally {
      runner.close();
    }
  });
});
