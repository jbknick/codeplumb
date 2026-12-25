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

const all = [...factoryCases, ...pinCases, ...methodCases];

describe("a const holding a factory call, and a constant method list", () => {
  for (const [name, files, want] of all) {
    it(`${name}: built-in adapter`, async () => expect(await read(files, builtIn)).toEqual(want));
    it(`${name}: recipe adapter`, async () => expect(await read(files, recipe)).toEqual(want));
    it(`${name}: both together`, async () => expect(await read(files)).toEqual(want));
  }
});
