import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { indexGraph, makeRepo } from "../recipe/testkit.js";
import type { Adapter } from "./framework.js";
import { honoAdapter } from "./hono.js";
import { recipeAdapter } from "./recipe.js";

/**
 * A router a factory returns and a `const` holds (`export const slackRoute = createSlackRoute()`), mounted by that
 * name, keeps its mount prefix; a route registered with a method list held in a constant records those methods.
 * Each case is read by the built-in Hono adapter, by an adopted `hono` template (the recipe of
 * `fixtures/mount-prefixes`), and by both; the three must give the same endpoints, each once.
 */
const root = join(import.meta.dirname, "../../../../fixtures/mount-prefixes");

function readTree(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) readTree(p, out);
    else out[relative(root, p)] = readFileSync(p, "utf8");
  }
  return out;
}

const builtIn = [honoAdapter as Adapter<unknown>];
const recipe = [recipeAdapter as Adapter<unknown>];
const hono = 'import { Hono } from "hono";\n';
const h = "(c) => c.text('x')";
const tree = readTree(root);
const base: Record<string, string> = {
  "package.json": tree["package.json"] as string,
  "pnpm-workspace.yaml": tree["pnpm-workspace.yaml"] as string,
  "apps/api/package.json": tree["apps/api/package.json"] as string,
  ".codeplumb/recipe.json": tree[".codeplumb/recipe.json"] as string,
  ".codeplumb/recipe.lock.json": tree[".codeplumb/recipe.lock.json"] as string,
};

async function read(files: Record<string, string>, adapters?: Adapter<unknown>[]): Promise<string[]> {
  const repo = await makeRepo({
    ...base,
    ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`apps/api/src/${k}`, v])),
  });
  const g = await indexGraph(repo.dir, { adapters });
  return g.nodes
    .filter((n) => n.kind === "endpoint")
    .map((n) => n.label)
    .sort();
}

const factory = (name: string, params: string, exp: boolean, path = "/install"): string =>
  `${hono}${exp ? "export " : ""}function ${name}(${params}) {\n  const slack = new Hono();\n  slack.get("${path}", ${h});\n  return slack;\n}\n`;
const mountApp = (imp: string, name: string, prefix = "/slack"): string =>
  `${hono}${imp}\nconst root = new Hono();\nroot.route("${prefix}", ${name});\n`;
const on = (names: string, call: string): string =>
  `${hono}${names}\nexport const hook = new Hono();\nhook.on(${call}, "/:token", ${h});\n`;
const hookApp = `${hono}import { hook } from "./hook";\nconst root = new Hono();\nroot.route("/hook", hook);\n`;

type Case = [name: string, files: Record<string, string>, want: string[]];

// Reproduction 1: a factory call held in a `const` and mounted by the name.
const factoryCases: Case[] = [
  [
    "factory with an argument",
    {
      "slack.ts": `${factory("createSlackRoute", "config: unknown", true)}const readConfig = () => ({});\nexport const slackRoute = createSlackRoute(readConfig());\n`,
      "app.ts": mountApp('import { slackRoute } from "./slack";', "slackRoute"),
    },
    ["GET /slack/install"],
  ],
  [
    "factory with no argument",
    {
      "slack.ts": `${factory("createSlackRoute", "", true)}export const slackRoute = createSlackRoute();\n`,
      "app.ts": mountApp('import { slackRoute } from "./slack";', "slackRoute"),
    },
    ["GET /slack/install"],
  ],
  [
    "factory that is not exported",
    {
      "slack.ts": `${factory("createSlackRoute", "", false)}export const slackRoute = createSlackRoute();\n`,
      "app.ts": mountApp('import { slackRoute } from "./slack";', "slackRoute"),
    },
    ["GET /slack/install"],
  ],
  [
    "factory in another file than the const",
    {
      "make.ts": factory("createSlackRoute", "", true),
      "slack.ts": `${hono}import { createSlackRoute } from "./make";\nexport const slackRoute = createSlackRoute();\n`,
      "app.ts": mountApp('import { slackRoute } from "./slack";', "slackRoute"),
    },
    ["GET /slack/install"],
  ],
  [
    "const imported through a barrel",
    {
      "slack.ts": `${factory("createSlackRoute", "", true)}export const slackRoute = createSlackRoute();\n`,
      "index.ts": 'export { slackRoute } from "./slack";\n',
      "app.ts": mountApp('import { slackRoute } from "./index";', "slackRoute"),
    },
    ["GET /slack/install"],
  ],
  [
    "const in the file of the mount",
    {
      "app.ts": `${factory("createSlackRoute", "", false)}const slackRoute = createSlackRoute();\nconst root = new Hono();\nroot.route("/slack", slackRoute);\n`,
    },
    ["GET /slack/install"],
  ],
  [
    "const exported under another name",
    {
      "slack.ts": `${factory("createSlackRoute", "", true)}const made = createSlackRoute();\nexport { made as slackRoute };\n`,
      "app.ts": mountApp('import { slackRoute } from "./slack";', "slackRoute"),
    },
    ["GET /slack/install"],
  ],
  [
    "call written in place (already read)",
    {
      "slack.ts": factory("createSlackRoute", "config: unknown", true),
      "app.ts": mountApp('import { createSlackRoute } from "./slack";', "createSlackRoute(1)"),
    },
    ["GET /slack/install"],
  ],
  [
    "the same const mounted twice, at two prefixes",
    {
      "slack.ts": `${factory("createSlackRoute", "", true)}export const slackRoute = createSlackRoute();\n`,
      "app.ts": `${hono}import { slackRoute } from "./slack";\nconst root = new Hono();\nroot.route("/a", slackRoute);\nroot.route("/b", slackRoute);\n`,
    },
    ["GET /a/install", "GET /b/install"],
  ],
];

// Non-goals: today's result is kept (the route keeps the path it has on its own, never a guessed prefix).
const pinCases: Case[] = [
  [
    "a `let`",
    {
      "slack.ts": `${factory("createSlackRoute", "", true)}export let slackRoute = createSlackRoute();\n`,
      "app.ts": mountApp('import { slackRoute } from "./slack";', "slackRoute"),
    },
    ["GET /install"],
  ],
  [
    "a name assigned again",
    {
      "slack.ts": `${factory("createSlackRoute", "", true)}export let slackRoute = createSlackRoute();\nslackRoute = createSlackRoute();\n`,
      "app.ts": mountApp('import { slackRoute } from "./slack";', "slackRoute"),
    },
    ["GET /install"],
  ],
  [
    "a factory with two returns of two routers",
    {
      "slack.ts": `${hono}export function pick(x: boolean) {\n  const a = new Hono();\n  a.get("/a", ${h});\n  const b = new Hono();\n  b.get("/b", ${h});\n  if (x) return a;\n  return b;\n}\nexport const slackRoute = pick(true);\n`,
      "app.ts": mountApp('import { slackRoute } from "./slack";', "slackRoute"),
    },
    ["GET /a", "GET /b"],
  ],
  [
    "two levels of factory call",
    {
      "slack.ts": `${factory("inner", "", false)}export function outer() {\n  return inner();\n}\nexport const slackRoute = outer();\n`,
      "app.ts": mountApp('import { slackRoute } from "./slack";', "slackRoute"),
    },
    ["GET /install"],
  ],
  [
    "a const whose call is a member call",
    {
      "slack.ts": `${hono}const registry = { make: () => new Hono() };\nexport const slackRoute = registry.make();\nslackRoute.get("/install", ${h});\n`,
      "app.ts": mountApp('import { slackRoute } from "./slack";', "slackRoute"),
    },
    [],
  ],
];

// Reproduction 2: a method list held in a constant.
const methodCases: Case[] = [
  [
    "array in the file",
    {
      "hook.ts": on('const METHODS = ["GET", "POST"];', "METHODS"),
      "app.ts": hookApp,
    },
    ["GET /hook/:token", "POST /hook/:token"],
  ],
  [
    "single string in the file",
    { "hook.ts": on('const METHOD = "PUT";', "METHOD"), "app.ts": hookApp },
    ["PUT /hook/:token"],
  ],
  [
    "array `as const`",
    {
      "hook.ts": on('const METHODS = ["GET", "POST"] as const;', "METHODS"),
      "app.ts": hookApp,
    },
    ["GET /hook/:token", "POST /hook/:token"],
  ],
  [
    "array imported",
    {
      "methods.ts": 'export const METHODS = ["GET", "DELETE"] as const;\n',
      "hook.ts": on('import { METHODS } from "./methods";', "METHODS"),
      "app.ts": hookApp,
    },
    ["DELETE /hook/:token", "GET /hook/:token"],
  ],
  [
    "array in lower case and a lower case name",
    {
      "hook.ts": on('const methods = ["get", "post"];', "methods"),
      "app.ts": hookApp,
    },
    ["GET /hook/:token", "POST /hook/:token"],
  ],
  [
    "array written in place (already read)",
    { "hook.ts": on("", '["GET", "POST"]'), "app.ts": hookApp },
    ["GET /hook/:token", "POST /hook/:token"],
  ],
  [
    "a name that is not a constant array (a `let`)",
    { "hook.ts": on('let METHODS = ["GET"];', "METHODS"), "app.ts": hookApp },
    [],
  ],
  [
    "a name that is a call result",
    {
      "hook.ts": on("const pick = () => []; const methods = pick();", "methods"),
      "app.ts": hookApp,
    },
    [],
  ],
  [
    "an array with a name in it",
    { "hook.ts": on('const X = "GET"; const METHODS = [X, "POST"];', "METHODS"), "app.ts": hookApp },
    [],
  ],
  [
    "a name imported from outside the repository",
    { "hook.ts": on('import { METHODS } from "some-package";', "METHODS"), "app.ts": hookApp },
    [],
  ],
];

// A file that holds the const need not import hono: it is read all the same, and no unprefixed copy is left.
const fx = `${hono}export function make() {\n  const app = new Hono();\n  app.get("/x", ${h});\n  return app;\n}\n`;
const named = (n: string): string =>
  `${hono}export function make${n}() {\n  const app${n} = new Hono();\n  app${n}.get("/p${n.toLowerCase()}", ${h});\n  return app${n};\n}\n`;
const noHonoCases: Case[] = [
  [
    "no hono import in the file of the consts: two consts of one factory",
    {
      "f.ts": fx,
      "c.ts": 'import { make } from "./f";\nexport const a = make();\nexport const b = make();\n',
      "app.ts": `${hono}import { a, b } from "./c";\nconst root = new Hono();\nroot.route("/a", a);\nroot.route("/b", b);\n`,
    },
    ["GET /a/x", "GET /b/x"],
  ],
  [
    "no hono import in the file of the const: one const at two prefixes",
    {
      "f.ts": fx,
      "c.ts": 'import { make } from "./f";\nexport const a = make();\n',
      "app.ts": `${hono}import { a } from "./c";\nconst root = new Hono();\nroot.route("/p", a);\nroot.route("/q", a);\n`,
    },
    ["GET /p/x", "GET /q/x"],
  ],
  [
    "no hono import in the file of the const: mounted two levels down",
    {
      "f.ts": fx,
      "c.ts": 'import { make } from "./f";\nexport const sub = make();\n',
      "mid.ts": `${hono}import { sub } from "./c";\nexport const mid = new Hono();\nmid.route("/m", sub);\n`,
      "app.ts": `${hono}import { mid } from "./mid";\nconst root = new Hono();\nroot.route("/a", mid);\n`,
    },
    ["GET /a/m/x"],
  ],
  [
    "a factory that mounts its own const",
    {
      "f.ts": `${hono}import { mine } from "./c";\nexport function make() {\n  const app = new Hono();\n  app.get("/x", ${h});\n  app.route("/self", mine);\n  return app;\n}\n`,
      "c.ts": 'import { make } from "./f";\nexport const mine = make();\n',
      "app.ts": `${hono}import { mine } from "./c";\nconst root = new Hono();\nroot.route("/p", mine);\n`,
    },
    ["GET /p/x"],
  ],
];

// A name bound by a function or block around the mount (or the call) is not the top-level constant.
const shadowTop = `${hono}import { make } from "./f";\nconst slackRoute = make();\nconst other = new Hono();\nother.get("/o", ${h});\nconst root = new Hono();\nroot.route("/ok", slackRoute);\n`;
const shadowCases: Case[] = [
  [
    "a parameter of the same name at the mount",
    {
      "f.ts": fx,
      "app.ts": `${shadowTop}export function mountOther(slackRoute: Hono) {\n  root.route("/wrong", slackRoute);\n}\n`,
    },
    ["GET /ok/x", "GET /o"].sort(),
  ],
  [
    "an inner const of the same name at the mount",
    {
      "f.ts": fx,
      "app.ts": `${shadowTop}export function mountOther() {\n  const slackRoute = other;\n  root.route("/wrong", slackRoute);\n}\n`,
    },
    ["GET /ok/x", "GET /o"].sort(),
  ],
  [
    "a block const, a catch parameter and a loop variable of the same name at the mount",
    {
      "f.ts": fx,
      "app.ts": `${shadowTop}if (root) {\n  const slackRoute = other;\n  root.route("/w1", slackRoute);\n}\ntry {\n  other.get("/t", ${h});\n} catch (slackRoute) {\n  root.route("/w2", slackRoute as never);\n}\nfor (const slackRoute of [other]) root.route("/w3", slackRoute);\n`,
    },
    ["GET /ok/x", "GET /o", "GET /t"].sort(),
  ],
  [
    "a method list name bound again inside a function, and as a parameter",
    {
      "hook.ts": `${hono}const M = ["GET"];\nexport const hook = new Hono();\nhook.on(M, "/ok", ${h});\nfunction f() {\n  const M = ["DELETE"];\n  hook.on(M, "/t", ${h});\n}\nfunction g(M: string[]) {\n  hook.on(M, "/u", ${h});\n}\n`,
      "app.ts": hookApp,
    },
    ["GET /hook/ok"],
  ],
];

// A name with a second top-level binding (only a `.js` file takes one) is no factory function, in either order.
const jsMake = `function make() {\n  const app = new Hono();\n  app.get("/x", ${h});\n  return app;\n}\n`;
const secondBindingCases: Case[] = [
  `var make = 5;\n${jsMake}`,
  `${jsMake}var make = 5;\n`,
  `${jsMake}class make {}\n`,
].map((body, i) => [
  `a factory name with a second top-level binding is not followed (${i + 1})`,
  {
    "f.js": `${hono}${body}export { make };\n`,
    "app.ts": `${hono}import { make } from "./f";\nconst root = new Hono();\nroot.route("/p", make());\n`,
  },
  ["GET /x"],
]);

const shadowImported: Case[] = [
  [
    "an imported const shadowed by a parameter at the mount",
    {
      "f.ts": fx,
      "c.ts": 'import { make } from "./f";\nexport const slack = make();\n',
      "app.ts": `${hono}import { slack } from "./c";\nconst root = new Hono();\nexport function mountIt(slack: Hono) {\n  root.route("/wrong", slack);\n}\n`,
    },
    ["GET /x"],
  ],
  [
    "an imported plain router shadowed by a parameter at the mount (a wrong prefix on main)",
    {
      "f.ts": `${hono}export const slack = new Hono();\nslack.get("/x", ${h});\n`,
      "app.ts": `${hono}import { slack } from "./f";\nconst root = new Hono();\nexport function mountIt(slack: Hono) {\n  root.route("/wrong", slack);\n}\n`,
    },
    ["GET /x"],
  ],
  [
    "a const of the same name only inside a function nested beside the mount does not shadow",
    {
      "f.ts": fx,
      "app.ts": `${hono}import { make } from "./f";\nconst slack = make();\nconst root = new Hono();\nexport function setup() {\n  const helper = () => {\n    const slack = 1;\n    return slack;\n  };\n  root.route("/s", slack);\n  return helper;\n}\n`,
    },
    ["GET /s/x"],
  ],
  [
    "a const exported as the default and imported under another name",
    {
      "f.ts": fx,
      "c.ts": 'import { make } from "./f";\nconst a = make();\nexport default a;\n',
      "app.ts": `${hono}import d from "./c";\nconst root = new Hono();\nroot.route("/d", d);\n`,
    },
    ["GET /d/x"],
  ],
];

// An export alias is a name for an importer only, never for a name of the file that exports it.
const aliasCases: Case[] = [
  [
    "names swapped by export, one mounted in the file and both imported",
    {
      "f.ts": `${named("A")}${named("B")}`,
      "c.ts": `${hono}import { makeA, makeB } from "./f";\nconst a = makeA();\nconst b = makeB();\nexport { a as b, b as a };\nconst root = new Hono();\nroot.route("/localA", a);\n`,
      "app.ts": `${hono}import { a, b } from "./c";\nconst root = new Hono();\nroot.route("/ia", a);\nroot.route("/ib", b);\n`,
    },
    ["GET /ia/pb", "GET /ib/pa", "GET /localA/pa"],
  ],
  [
    "a local name that is no router, exported as another's name",
    {
      "f.ts": named("A"),
      "c.ts": `${hono}import { makeA } from "./f";\nconst a = makeA();\nconst b = {};\nexport { a as b };\nconst root = new Hono();\nroot.route("/wrong", b as never);\n`,
      "app.ts": `${hono}import { b } from "./c";\nconst root = new Hono();\nroot.route("/ok", b);\n`,
    },
    ["GET /ok/pa"],
  ],
];

// A method list written in place and one held in a constant read the same words.
const purgeCases: Case[] = [
  [
    "a word that is no common method, in place and in a constant",
    {
      "hook.ts": `${hono}const L = ["GET", "PURGE"];\nexport const hook = new Hono();\nhook.on(L, "/a", ${h});\nhook.on(["GET", "PURGE"], "/b", ${h});\n`,
      "app.ts": hookApp,
    },
    ["GET /hook/a", "GET /hook/b", "PURGE /hook/a", "PURGE /hook/b"],
  ],
];

const all = [
  ...factoryCases,
  ...pinCases,
  ...methodCases,
  ...noHonoCases,
  ...shadowCases,
  ...shadowImported,
  ...aliasCases,
  ...purgeCases,
  ...secondBindingCases,
];

describe("a const holding a factory call, and a constant method list", () => {
  for (const [name, files, want] of all) {
    it(`${name}: built-in adapter`, async () => expect(await read(files, builtIn)).toEqual(want));
    it(`${name}: recipe adapter`, async () => expect(await read(files, recipe)).toEqual(want));
    it(`${name}: both together`, async () => expect(await read(files)).toEqual(want));
  }
});
