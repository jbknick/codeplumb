import { Lang, parse } from "@ast-grep/napi";
import { describe, expect, it, vi } from "vitest";
import { honoAdapter } from "../adapters/hono.js";
import { recipeAdapter } from "../adapters/recipe.js";
import type { WorkspaceRecord } from "../types.js";
import { checkRecipeText, recipeCheckOk } from "./check.js";
import { findRule, rulesFor, runExamples, typedConstructorPattern } from "./engine.js";
import { recipeGraph } from "./gate.js";
import { findFunction } from "./helpers/call-return.js";
import { parseRecipe } from "./load.js";
import type { RecipeRule } from "./schema.js";
import { adaptersRecipeText, endpointLabels, indexGraph, makeRepo, pathsFor } from "./testkit.js";

const rule = (over: Partial<RecipeRule> = {}): RecipeRule => ({
  id: "get-route",
  language: "typescript",
  rule: { pattern: "$APP.get($P, $$$H)" },
  emit: { kind: "endpoint", receiver: "$APP", method: "=GET", path: "$P", handler: "$$$H" },
  examples: { match: ["app.get('/a', h)"], noMatch: ["app.post('/a', h)"] },
  ...over,
});

describe("rule examples", () => {
  it("pass when every match snippet matches and no noMatch snippet does", () => {
    expect(runExamples(rule())).toEqual({ passed: 2, failed: [] });
  });

  it("fail with the snippet named: a match snippet that gives no match, a noMatch snippet that does", () => {
    const r = runExamples(
      rule({ examples: { match: ["app.post('/a', h)"], noMatch: ["app.get('/a', h)"] } }),
    );
    expect(r.passed).toBe(0);
    expect(r.failed).toHaveLength(2);
    expect(r.failed[0]).toContain("match: no match in");
    expect(r.failed[1]).toContain("noMatch: matched");
  });

  it("read JSX with the TSX grammar", () => {
    const jsx = rule({
      rule: { pattern: "<Route path={$P} />" },
      examples: { match: ["<Route path={base} />"], noMatch: ["<Other />"] },
    });
    expect(runExamples(jsx).failed).toEqual([]);
  });

  it("report an ast-grep rule the grammar rejects", () => {
    const r = runExamples(rule({ rule: { kind: "no_such_node_kind" } }));
    expect(r.error).toBeDefined();
  });
});

describe("a constructor pattern and type arguments", () => {
  const router = rule({
    id: "app",
    rule: { pattern: "new Hono($$$A)" },
    emit: { kind: "router" },
    examples: { match: ["const app = new Hono();"], noMatch: ["const m = new Map();"] },
  });
  const texts = (src: string, r: Pick<RecipeRule, "rule" | "constraints"> = router): string[] =>
    findRule(r, parse(Lang.TypeScript, src).root()).nodes.map((n) => n.text());

  it("reads `new Hono<...>()` like `new Hono()`, nested generics and arguments included", () => {
    const src = [
      "const a = new Hono();",
      "const b = new Hono<Env>();",
      "const c = new Hono<{ Bindings: Env; Variables: { user: Map<string, Array<number>> } }>({ strict: false });",
      "const d = new Map<string, number>();",
    ].join("\n");
    expect(texts(src)).toEqual([
      "new Hono()",
      "new Hono<Env>()",
      "new Hono<{ Bindings: Env; Variables: { user: Map<string, Array<number>> } }>({ strict: false })",
    ]);
  });

  it("keeps the captures of the arguments, and the examples of the rule pass", () => {
    const withArgs = rule({
      rule: { pattern: "new Hono($$$A)" },
      examples: { match: ["new Hono<E>({ a: 1 })"], noMatch: ["new Elysia<E>()"] },
    });
    expect(runExamples(withArgs).failed).toEqual([]);
    const hit = findRule(withArgs, parse(Lang.TypeScript, "new Hono<E>({ a: 1 }, 2)").root()).nodes[0];
    expect(hit?.getMultipleMatches("A").filter((n) => n.isNamed()).length).toBe(2);
  });

  it("builds a variant only for a pattern that is one `new` expression without type arguments", () => {
    expect(typedConstructorPattern("new Hono($$$A)")).toBe("new Hono<$$$_>($$$A)");
    expect(typedConstructorPattern("new ns.Hono($A)")).toBe("new ns.Hono<$$$_>($A)");
    expect(typedConstructorPattern("new Hono<Env>($$$A)")).toBeNull();
    expect(typedConstructorPattern("$APP.get($P, $$$H)")).toBeNull();
    expect(typedConstructorPattern("new Hono($$$A).basePath($B)")).toBeNull();
    expect(typedConstructorPattern("new Hono")).toBeNull();
  });

  it("widens a rule with constraints: they read the captures, which the variant keeps", () => {
    const constrained = { rule: { pattern: "new Hono($A)" }, constraints: { A: { kind: "object" } } };
    expect(
      texts(
        "new Hono<Env>({ a: 1 }); new Hono<Env>(x); new Hono({ b: 2 }); new Hono(y);",
        constrained as never,
      ),
    ).toEqual(["new Hono<Env>({ a: 1 })", "new Hono({ b: 2 })"]);
  });

  it("does not widen a rule that is more than the pattern", () => {
    const constrained = { rule: { pattern: "new Hono($$$A)", inside: { kind: "program" } } };
    expect(texts("const b = new Hono<Env>();", constrained as never)).toEqual([]);
  });
});

describe("which rules apply to a file", () => {
  const ws = (deps: string[]): WorkspaceRecord => ({
    id: "ws:a",
    name: "a",
    dir: ".",
    kind: "app",
    frameworks: [],
    deps,
    exportsMap: null,
  });
  const recipe = parseRecipe(
    JSON.stringify({
      version: 1,
      helpers: [],
      rules: [
        rule({ id: "any" }),
        rule({ id: "hono-only", when: { dependency: ["hono"] } }),
        rule({ id: "routes-dir", files: ["**/routes/**"] }),
      ],
    }),
  ).recipe;

  it("filters by the workspace's dependencies and by the files globs", () => {
    if (!recipe) throw new Error("recipe did not load");
    const ids = (deps: string[], path: string) => rulesFor(recipe, ws(deps), path).map((r) => r.id);
    expect(ids([], "src/a.ts")).toEqual(["any"]);
    expect(ids(["hono"], "src/a.ts")).toEqual(["any", "hono-only"]);
    expect(ids([], "src/routes/a.ts")).toEqual(["any", "routes-dir"]);
  });
});

describe("recipe check on a repository", () => {
  it("counts matches per rule, warns on zero and never fails on it", async () => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "app", version: "0.0.0", dependencies: { hono: "^4.0.0" } }),
      "src/app.ts": `import { Hono } from "hono";\nexport const app = new Hono();\napp.get("/a", () => 1);\n`,
    });
    const text = adaptersRecipeText();
    const c = checkRecipeText(pathsFor(repo.dir), text);
    expect(recipeCheckOk(c)).toBe(true);
    const by = (id: string) => c.rules.find((r) => r.id === id);
    expect(by("hono-app")?.matches).toBe(1);
    expect(by("hono-app")?.warning).toBeUndefined();
    expect(by("hono-mount")?.matches).toBe(0);
    expect(by("hono-mount")?.warning).toMatch(/matches nothing/);
    // The TanStack rules need the dependency in a workspace; this one has none, so they match nothing too.
    expect(by("tanstack-file-route")?.warning).toBeDefined();
  });

  it("is not ok when a rule is invalid, an example fails, or there is nothing to read", async () => {
    const repo = await makeRepo({ "package.json": JSON.stringify({ name: "app", version: "0.0.0" }) });
    const paths = pathsFor(repo.dir);
    expect(recipeCheckOk(checkRecipeText(paths, "not json"))).toBe(false);
    const bad = JSON.parse(adaptersRecipeText());
    bad.rules[0].examples.match.push("nothing here");
    const c = checkRecipeText(paths, JSON.stringify(bad));
    expect(recipeCheckOk(c)).toBe(false);
    expect(c.rules.find((r) => r.id === "hono-app")?.examples.failed).toHaveLength(1);
  });
});

describe("file routes from the routes directory the project configures", () => {
  it("reads routesDirectory from tsr.config.json and maps files by the TanStack convention", async () => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({
        name: "web",
        version: "0.0.0",
        dependencies: { "@tanstack/react-router": "^1.0.0" },
      }),
      ".codeplumb/recipe.json": adaptersRecipeText(),
      "tsr.config.json": JSON.stringify({ routesDirectory: "./app/pages" }),
      "app/pages/__root.tsx": `export const Route = createRootRoute({ component: Root });\nfunction Root() { return null; }\n`,
      "app/pages/posts.$id.tsx": `export const Route = createFileRoute("/posts/$id")({ component: Post });\nfunction Post() { return null; }\n`,
      // Outside the configured directory: a file that calls createFileRoute is not a route.
      "src/routes/ignored.tsx": `export const Route = createFileRoute("/ignored")({});\n`,
    });
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    const routes = g.nodes.filter((n) => n.kind === "route");
    expect(routes.map((n) => n.data.routeId).sort()).toEqual(["/posts/$id", "__root__"]);
    expect(routes.find((n) => n.data.routeId === "/posts/$id")?.data.urlPath).toBe("/posts/$id");
    expect(g.edges.filter((e) => e.kind === "contains" && e.src.startsWith("route:"))).toHaveLength(1);
  });
});

describe("file endpoints from a Next.js app router", () => {
  it("makes one endpoint per exported method, with the path from the folder and the export as handler", async () => {
    const methods = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS";
    const mk = (id: string, pattern: string) => ({
      id,
      language: "typescript",
      files: ["**/app/**/route.ts"],
      rule: { pattern },
      constraints: { M: { regex: `^(${methods})$` } },
      emit: { kind: "fileEndpoint", convention: "next-app-router", method: "$M" },
      examples: { match: [], noMatch: [] },
    });
    const recipe = {
      version: 1,
      helpers: [],
      rules: [
        {
          ...mk("a", "export async function $M($$$A) { $$$B }"),
          examples: {
            match: ["export async function GET(r) { return 1; }"],
            noMatch: ["export async function get(r) { return 1; }"],
          },
        },
        mk("b", "export function $M($$$A) { $$$B }"),
        mk("c", "export const $M = $$$V"),
        {
          ...mk("d", "$M"),
          rule: { pattern: "$M", kind: "identifier", inside: { kind: "export_specifier" } },
        },
      ],
    };
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "web", version: "0.0.0" }),
      ".codeplumb/recipe.json": JSON.stringify(recipe),
      "app/api/a/(g)/[id]/[...rest]/[[...opt]]/route.ts": `export async function GET(r: Request) { return 1; }\nexport function POST() { return 2; }\nexport const DELETE = async () => 3;\nfunction put() {}\nexport { put as PUT };\nexport function helper() {}\n`,
      "app/api/b/route.ts": `async function PATCH() {}\nasync function TRACE() {}\nexport { PATCH, TRACE };\n`,
      "app/api/c/route.ts": `export { shared as GET } from "../../../lib/handler";\n`,
      "lib/handler.ts": `export const shared = () => 1;\n`,
      "app/page.ts": `export function GET() {}\n`,
    });
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(g.recipeNotes.filter((n) => !n.includes("no lock file"))).toEqual([]);
    const labels = endpointLabels(g);
    expect(labels).toContain("GET /api/a/:id/*rest/*opt?");
    expect(labels).toContain("POST /api/a/:id/*rest/*opt?");
    expect(labels).toContain("DELETE /api/a/:id/*rest/*opt?");
    expect(labels).toContain("PATCH /api/b");
    expect(labels.some((l) => l.includes("helper") || l === "GET /")).toBe(false);
    const get = g.nodes.find((n) => n.label === "GET /api/a/:id/*rest/*opt?");
    expect(get?.data).toMatchObject({ method: "GET", path: "/api/a/:id/*rest/*opt?", handler: "GET" });
    expect(g.edges.filter((e) => e.kind === "handles" && e.src === get?.id)).toHaveLength(1);
    const handlerOf = (label: string) =>
      g.edges
        .find((e) => e.kind === "handles" && e.src === g.nodes.find((n) => n.label === label)?.id)
        ?.dst.split("#")[1];
    expect(handlerOf("PUT /api/a/:id/*rest/*opt?")).toBe("put");
    expect(handlerOf("GET /api/c")).toBe("shared");
  });
});

describe("file endpoints from a Next.js pages router", () => {
  const rule = (id: string, body: unknown, method: string | undefined, constraints?: unknown) => ({
    id,
    language: "typescript",
    files: ["**/pages/api/**/*.ts"],
    rule: body,
    ...(constraints ? { constraints } : {}),
    emit: { kind: "fileEndpoint", convention: "next-pages-api", ...(method ? { method } : {}) },
    examples: { match: [], noMatch: [] },
  });
  const recipe = JSON.stringify({
    version: 1,
    helpers: [],
    rules: [
      rule(
        "keys",
        {
          pattern: { context: "({ $M: $V })", selector: "pair" },
          inside: {
            kind: "object",
            inside: {
              kind: "arguments",
              inside: { kind: "call_expression", inside: { kind: "export_statement" } },
            },
          },
        },
        "$M",
        { M: { regex: "^(GET|POST)$" } },
      ),
      rule("handler", { pattern: "export default async function $F($$$A) { $$$B }" }, undefined),
      rule(
        "reexport",
        { kind: "export_statement", has: { kind: "export_clause", regex: "default" } },
        undefined,
      ),
    ],
  });

  it("makes an endpoint per method key, or one for all methods, handled by the default export", async () => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "web", version: "0.0.0" }),
      ".codeplumb/recipe.json": recipe,
      "src/pages/api/scores/[id].ts": `export default withMiddlewares({ GET: route({ fn: async () => 1 }), POST: route({ fn: async () => 2 }), auth: 1 });\n`,
      "src/pages/api/health/index.ts": `export default async function handler(req, res) { return 1; }\n`,
      "src/pages/api/prompts.ts": `export { promptsHandler as default } from "../../lib/prompts.js";\n`,
      "src/pages/api/v2/prompts.ts": `export { default } from "../prompts.js";\n`,
      "src/lib/prompts.ts": `export async function promptsHandler(req, res) { return 1; }\n`,
      "src/pages/home.ts": `export default async function home(req, res) { return 1; }\n`,
    });
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g).sort()).toEqual([
      "ALL /api/health",
      "ALL /api/prompts",
      "ALL /api/v2/prompts",
      "GET /api/scores/:id",
      "POST /api/scores/:id",
    ]);
    const handles = g.edges.filter((e) => e.kind === "handles").map((e) => e.dst.replace(/^.*#/, ""));
    expect(handles.sort()).toEqual(["default", "default", "handler", "promptsHandler", "promptsHandler"]);
  });

  it("reads an app with its own package.json that no workspace list names", async () => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "root", version: "0.0.0" }),
      ".codeplumb/recipe.json": recipe,
      "demo/web/package.json": JSON.stringify({ name: "demo", version: "0.0.0" }),
      "demo/web/pages/api/a.ts": `export default async function handler(req, res) { return 1; }\n`,
      "docs/pages/api/b.ts": `export default async function handler(req, res) { return 1; }\n`,
    });
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["ALL /api/a"]);
  });
});

describe("request sites", () => {
  const pkg = JSON.stringify({ name: "web", version: "0.0.0" });
  const requestRule = (id: string, pattern: string, emit: Record<string, unknown>) => ({
    id,
    language: "typescript",
    rule: { pattern },
    emit: { kind: "request", ...emit },
    examples: { match: [], noMatch: [] },
  });
  const sitesOf = async (rules: unknown[], files: Record<string, string>, helpers: string[] = []) => {
    const repo = await makeRepo({
      "package.json": pkg,
      ".codeplumb/recipe.json": JSON.stringify({ version: 1, helpers, rules }),
      ...files,
    });
    const text = JSON.stringify({ version: 1, helpers, rules });
    const g = await recipeGraph(pathsFor(repo.dir), text);
    return { sites: g.requests ?? [], graph: g };
  };
  const fetchRule = requestRule("plain", "fetch($URL, $$$REST)", { method: "=GET", path: "$URL" });
  const fetchOne = requestRule("plain", "fetch($URL)", { method: "=GET", path: "$URL" });

  it("finds a literal path, with the method, the line and the enclosing symbol, and makes no node or edge", async () => {
    const { sites, graph } = await sitesOf([fetchOne], {
      "src/a.ts": 'export function load() {\n  return fetch("/users");\n}\nfetch("/top");\n',
    });
    expect(sites.map((x) => [x.file, x.line, x.methods, x.paths, x.baseDropped, x.unreadable])).toEqual([
      ["src/a.ts", 2, ["GET"], [["/users"]], false, undefined],
      ["src/a.ts", 4, ["GET"], [["/top"]], false, undefined],
    ]);
    expect(sites[0]?.caller).toContain("load");
    expect(sites[1]?.caller).toMatch(/^file:/);
    expect(graph.nodes).toEqual([]);
    expect(graph.edges).toEqual([]);
  });

  it("reads a template with an environment base only with the leading-base helper", async () => {
    const files = {
      "src/a.ts": "export const f = (id: string) => fetch(`${process.env.API}/users/${id}`);\n",
    };
    const without = await sitesOf([fetchOne], files);
    expect(without.sites).toHaveLength(1);
    expect(without.sites[0]?.paths).toEqual([]);
    expect(without.sites[0]?.unreadable).toBe("path is not text");
    expect(without.sites[0]?.baseDropped).toBe(false);

    const withHelper = await sitesOf([fetchOne], files, ["leading-base"]);
    expect(withHelper.sites).toHaveLength(1);
    expect(withHelper.sites[0]?.paths).toEqual([["/users/", { name: "id", param: true }]]);
    expect(withHelper.sites[0]?.baseDropped).toBe(true);
    expect(withHelper.sites[0]?.unreadable).toBeUndefined();
  });

  it("keeps a template that starts with text as it is, with or without the helper", async () => {
    const files = { "src/a.ts": "export const f = (id: string) => fetch(`/users/${id}`);\n" };
    for (const helpers of [[], ["leading-base"]]) {
      const { sites } = await sitesOf([fetchOne], files, helpers);
      expect(sites[0]?.paths).toEqual([["/users/", { name: "id", param: true }]]);
      expect(sites[0]?.baseDropped).toBe(false);
    }
  });

  it("counts an instance call only when the receiver's declaration matches, and joins the prefix", async () => {
    const rule = requestRule("instance-get", "$API.get($PATH, $$$REST)", {
      method: "=GET",
      path: "$PATH",
      receiver: "$API",
      receiverDecl: ["makeClient\\(\\{[^}]*baseURL:\\s*[\"']([^\"']*)"],
    });
    const { sites } = await sitesOf([rule], {
      "src/a.ts": [
        "declare function makeClient(o: object): { get(p: string, o?: object): unknown };",
        'const api = makeClient({ baseURL: "/api" });',
        "const map = new Map<string, string>();",
        'export const a = api.get("/users", {});',
        'export const b = map.get("/x", 1);',
        "",
      ].join("\n"),
    });
    expect(sites.map((x) => [x.line, x.paths])).toEqual([[4, [["/api", "/users"]]]]);
  });

  it("joins a prefix and a path with one slash at the seam: adds a missing one, collapses a doubled one", async () => {
    const rule = requestRule("instance-get", "$API.get($PATH)", {
      method: "=GET",
      path: "$PATH",
      receiver: "$API",
      receiverDecl: ["\\b{prop}\\s*=\\s*makeClient\\(\\{[^}]*baseURL:\\s*[\"']([^\"']*)"],
    });
    const { sites } = await sitesOf([rule], {
      "src/a.ts": [
        "declare function makeClient(o: object): { get(p: string): unknown };",
        'const api = makeClient({ baseURL: "/api" });',
        'const slashed = makeClient({ baseURL: "/api/" });',
        'export const a = api.get("users");',
        'export const b = slashed.get("users");',
        'export const c = api.get("/users");',
        'const root = makeClient({ baseURL: "/" });',
        'const abs = makeClient({ baseURL: "https://h.example/" });',
        'const none = makeClient({ baseURL: "" });',
        'export const d = slashed.get("/users");',
        'export const e = root.get("/users");',
        'export const f = abs.get("/users");',
        'export const g = none.get("/users");',
        'export const h = root.get("users");',
        "export const i = (id: string) => slashed.get(`/users/${id}`);",
        "",
      ].join("\n"),
    });
    expect(sites.map((x) => [x.line, x.paths])).toEqual([
      [4, [["/api/", "users"]]],
      [5, [["/api/", "users"]]],
      [6, [["/api", "/users"]]],
      // A prefix that ends in a slash and a path that starts with one: one slash, not two.
      [10, [["/api/users"]]],
      [11, [["/users"]]],
      [12, [["https://h.example/users"]]],
      // An empty prefix is no join.
      [13, [["/users"]]],
      [14, [["/", "users"]]],
      [15, [["/api/users/", { name: "id", param: true }]]],
    ]);
  });

  it("gives two sites for two rules on one line, and one for a rule that matches the line twice", async () => {
    const second = requestRule("again", "fetch($URL, $$$REST)", { method: "=POST", path: "$URL" });
    const { sites } = await sitesOf([fetchRule, second], {
      "src/a.ts": 'fetch("/a", { x: 1 });\n',
    });
    expect(sites.map((x) => [x.rule, x.line, x.methods])).toEqual([
      ["again", 1, ["POST"]],
      ["plain", 1, ["GET"]],
    ]);
    const nested = await sitesOf([fetchRule], { "src/a.ts": 'fetch("/a", fetch("/b"));\n' });
    expect(nested.sites).toHaveLength(1);
  });

  it("reads a string method upper-cased, and a method that is not text as unreadable", async () => {
    const rule = requestRule("by-method", "send($M, $URL)", { method: "$M", path: "$URL" });
    const { sites } = await sitesOf([rule], { "src/a.ts": 'send("post", "/a");\nsend(m, "/b");\n' });
    expect(sites[0]?.methods).toEqual(["POST"]);
    expect(sites[0]?.unreadable).toBeUndefined();
    expect(sites[1]?.methods).toEqual([]);
    expect(sites[1]?.unreadable).toBe("method is not readable");
  });

  describe("constants", () => {
    const consts = {
      "src/c.ts": 'export const API = "/api/v1";\nexport const USERS = "/api/users";\n',
    };
    const imp = 'import { API, USERS, MISSING } from "./c";\n';

    it("reads an imported constant as the base of a template, with or without the helper", async () => {
      const files = { ...consts, "src/a.ts": `${imp}fetch(\`\${API}/users\`);\n` };
      for (const helpers of [[], ["leading-base"]]) {
        const { sites } = await sitesOf([fetchOne], files, helpers);
        expect(sites[0]?.paths).toEqual([["/api/v1/users"]]);
        expect(sites[0]?.baseDropped).toBe(false);
        expect(sites[0]?.unreadable).toBeUndefined();
      }
    });

    it("reads an imported constant as the whole path", async () => {
      const files = { ...consts, "src/a.ts": `${imp}fetch(USERS);\n` };
      for (const helpers of [[], ["leading-base"]]) {
        const { sites } = await sitesOf([fetchOne], files, helpers);
        expect(sites[0]?.paths).toEqual([["/api/users"]]);
        expect(sites[0]?.baseDropped).toBe(false);
      }
    });

    it("drops an imported name the reader cannot resolve only with the helper", async () => {
      const files = { ...consts, "src/a.ts": `${imp}fetch(\`\${MISSING}/users\`);\n` };
      const without = await sitesOf([fetchOne], files);
      expect(without.sites[0]?.unreadable).toBe("path is not text");
      expect(without.sites[0]?.baseDropped).toBe(false);
      const withHelper = await sitesOf([fetchOne], files, ["leading-base"]);
      expect(withHelper.sites[0]?.paths).toEqual([["/users"]]);
      expect(withHelper.sites[0]?.baseDropped).toBe(true);
    });
  });

  // A client library makes the built-in reader scan the workspace too.
  const clientPkg = JSON.stringify({ name: "web", version: "0.0.0", dependencies: { axios: "1.0.0" } });

  it("covers the call inside a matched await or parenthesized expression: one record, not two", async () => {
    for (const [pattern, code] of [
      ["await fetch($URL)", 'export async function f() {\n  await fetch("/api/users");\n}\n'],
      ["(fetch($URL))", 'export const f = () => (fetch("/api/users"));\n'],
    ] as const) {
      const wrapped = {
        ...requestRule("wrapped", pattern, { method: "=POST", path: "$URL" }),
        examples: { match: [code], noMatch: [] },
      };
      const repo = await makeRepo({
        "package.json": clientPkg,
        ".codeplumb/recipe.json": JSON.stringify({ version: 1, helpers: [], rules: [wrapped] }),
        "src/a.ts": code,
      });
      const g = await indexGraph(repo.dir);
      const records = g.nodes.filter((n) => n.kind === "client_call");
      // Only the rule reads POST: a "GET /api/users" record would be the built-in reader's, not replaced.
      expect(
        records.map((n) => n.label),
        pattern,
      ).toEqual(["POST /api/users"]);
    }
  });

  it("gives one record when two rules match a call and the await around it", async () => {
    const awaited = requestRule("awaited", "await fetch($URL)", { method: "=POST", path: "$URL" });
    const examples = { match: ['await fetch("/api/users")'], noMatch: [] };
    const repo = await makeRepo({
      "package.json": clientPkg,
      ".codeplumb/recipe.json": JSON.stringify({
        version: 1,
        helpers: [],
        rules: [
          { ...fetchOne, examples },
          { ...awaited, examples },
        ],
      }),
      "src/a.ts": 'export async function f() {\n  await fetch("/api/users");\n}\n',
    });
    const g = await indexGraph(repo.dir);
    expect(g.nodes.filter((n) => n.kind === "client_call").map((n) => n.label)).toEqual(["GET /api/users"]);
  });

  it("reads the method from a captured member name, and none from a variable or a computed member", async () => {
    const member = requestRule("member", "api.$M($URL)", { method: "$M", path: "$URL" });
    const { sites } = await sitesOf([member], {
      "src/a.ts": 'declare const api: any, verb: string;\napi.get("/x");\napi[verb]("/y");\n',
    });
    expect(sites.map((x) => [x.line, x.methods])).toEqual([[2, ["GET"]]]);

    const bound = requestRule("bound", "send($M, $URL)", { method: "$M", path: "$URL" });
    const { sites: unread } = await sitesOf([bound], {
      "src/a.ts": 'declare const verb: string;\nsend(verb, "/x");\n',
    });
    expect(unread.map((x) => [x.methods, x.unreadable])).toEqual([[[], "method is not readable"]]);
  });

  it("does not read a concatenated path", async () => {
    const files = { "src/a.ts": 'const API_URL = "/api";\nfetch(API_URL + "/users");\n' };
    for (const helpers of [[], ["leading-base"]]) {
      const { sites } = await sitesOf([fetchOne], files, helpers);
      expect(sites).toHaveLength(1);
      expect(sites[0]?.paths).toEqual([]);
      expect(sites[0]?.unreadable).toBe("path is not text");
    }
  });

  it("skips a rule whose receiverDecl regex is invalid or over budget, like a data-access rule", async () => {
    const files = {
      "src/a.ts": 'declare const api: { get(p: string): unknown };\nexport const a = api.get("/users");\n',
    };
    const make = (receiverDecl: string[]) =>
      requestRule("bad-decl", "$API.get($PATH)", {
        method: "=GET",
        path: "$PATH",
        receiver: "$API",
        receiverDecl,
      });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const pattern of ["(", "(a+)+$"]) {
        const { sites } = await sitesOf([make([pattern])], files);
        expect(sites).toEqual([]);
      }
      expect(stderr.mock.calls.some((c) => String(c[0]).includes("recipe rule bad-decl skipped"))).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  });

  it("reads the enclosing class for a this.client receiver", async () => {
    const rule = requestRule("this-get", "$API.get($PATH)", {
      method: "=GET",
      path: "$PATH",
      receiver: "$API",
      receiverDecl: ["\\b{prop}\\s*=\\s*makeClient\\(\\{[^}]*baseURL:\\s*[\"']([^\"']*)"],
    });
    const { sites } = await sitesOf([rule], {
      "src/a.ts": [
        "declare function makeClient(o: object): { get(p: string): unknown };",
        "export class Svc {",
        '  client = makeClient({ baseURL: "/api" });',
        '  load() { return this.client.get("/users"); }',
        '  other() { return this.nope.get("/x"); }',
        "}",
        "",
      ].join("\n"),
    });
    expect(sites.map((x) => [x.line, x.paths])).toEqual([[4, [["/api", "/users"]]]]);
  });
});

describe("an imported constant whose name the file also binds", () => {
  it("is still the mount prefix, in both readers", async () => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "app", version: "0.0.0", dependencies: { hono: "^4.0.0" } }),
      ".codeplumb/recipe.json": adaptersRecipeText(),
      "src/p.ts": 'export const PREFIX = "/api";\n',
      "src/app.ts": [
        'import { Hono } from "hono";',
        'import { PREFIX } from "./p";',
        "const sub = new Hono();",
        'sub.get("/x", (c) => c.text("x"));',
        "export const app = new Hono();",
        "app.route(PREFIX, sub);",
        "export const other = (PREFIX: string) => PREFIX;",
        "",
      ].join("\n"),
    });
    for (const adapters of [[honoAdapter], [recipeAdapter]]) {
      const g = await indexGraph(repo.dir, { adapters: adapters as never });
      expect(g.nodes.filter((n) => n.kind === "endpoint").map((n) => n.label)).toEqual(["GET /api/x"]);
    }
  });
});

describe("findFunction", () => {
  it("reads the top level only: exported forms found, a name declared twice or only nested is none", () => {
    const root = parse(
      Lang.TypeScript,
      [
        "function a() {}",
        "const b = () => 1;",
        "const c = 5;",
        "function a() { return 2; }",
        "export const d = function () {};",
        "export function e() {}",
        "export default function f() {}",
        "function outer() { const g = () => 1; function h() {} }",
        "function sig(x: string): void;",
        "function sig(x?: string): void {}",
        "function t() {}",
        "function w() { const t = () => 2; }",
        "var i = 5;",
        "function i() {}",
        "function j() {}",
        "var j = 5;",
        "function k() {}",
        "class k {}",
      ].join("\n"),
    ).root();
    for (const name of ["i", "j", "k"]) expect(findFunction(root, name), name).toBeNull();
    expect(findFunction(root, "a")).toBeNull();
    expect(findFunction(root, "b")?.text()).toBe("() => 1");
    expect(findFunction(root, "c")).toBeNull();
    expect(findFunction(root, "d")?.text()).toBe("function () {}");
    expect(findFunction(root, "e")?.text()).toBe("function e() {}");
    expect(findFunction(root, "f")?.text()).toBe("function f() {}");
    expect(findFunction(root, "g")).toBeNull();
    expect(findFunction(root, "h")).toBeNull();
    expect(findFunction(root, "sig")?.text()).toBe("function sig(x?: string): void {}");
    expect(findFunction(root, "t")?.text()).toBe("function t() {}");
    expect(findFunction(root, "missing")).toBeNull();
  });
});

describe("a path written as an enum member", () => {
  const controllers = JSON.stringify({
    version: 1,
    helpers: ["const-strings", "mount-graph"],
    rules: [
      rule({
        id: "controller",
        rule: {
          kind: "class_declaration",
          all: [
            {
              any: [
                { has: { kind: "decorator", pattern: "@Controller($B)" } },
                {
                  inside: {
                    kind: "export_statement",
                    has: { kind: "decorator", pattern: "@Controller($B)" },
                  },
                },
              ],
            },
            { has: { field: "name", pattern: "$CLASS" } },
          ],
        },
        emit: { kind: "router", base: "$B" },
        examples: { match: ["@Controller('a')\nclass A {}"], noMatch: ["class A {}"] },
      }),
      rule({
        id: "get",
        rule: {
          kind: "method_definition",
          all: [
            { follows: { kind: "decorator", pattern: "@Get($P)" } },
            { has: { field: "name", pattern: "$H" } },
          ],
          inside: {
            kind: "class_declaration",
            stopBy: "end",
            has: { field: "name", pattern: "$CLASS" },
          },
        },
        emit: { kind: "endpoint", receiver: "$CLASS", method: "=GET", path: "$P", handler: "$H" },
        examples: { match: ["class A { @Get('x') x() {} }"], noMatch: ["class A { x() {} }"] },
      }),
    ],
  });
  const controller = (base: string, path = "':id'") =>
    `import { RouteKey } from "./enum";\n@Controller(${base})\nexport class C {\n  @Get(${path})\n  get() {}\n}\n`;

  it("reads the member's text, and keeps a member that is no string as a piece with a reason", async () => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "api" }),
      ".codeplumb/recipe.json": controllers,
      "src/enum.ts":
        "export enum RouteKey {\n  Asset = 'assets',\n  Detail = ':id/detail',\n  Count = 1,\n}\n",
      "src/imported.ts": controller("RouteKey.Asset"),
      "src/path.ts": controller("'users'", "RouteKey.Detail"),
      "src/template.ts": controller("`v2/${RouteKey.Asset}`"),
      "src/local.ts": `enum Local {\n  Tag = "local",\n}\n${controller("Local.Tag")}`,
      "src/number.ts": controller("RouteKey.Count"),
    });
    const g = await indexGraph(repo.dir, { layer: "working" });
    expect(endpointLabels(g)).toEqual([
      "GET /assets/:id",
      "GET /local/:id",
      "GET /users/:id/detail",
      "GET /v2/assets/:id",
      "GET /{RouteKey.Count}/:id",
    ]);
    const unread = g.nodes.filter((n) => n.label.includes("{"));
    expect(unread.map((n) => (n.data as { reason?: string }).reason)).toEqual([
      "path is not a literal or const string",
    ]);
  });
});

describe("a router held in a class field", () => {
  it("is what this.<field> means in the class, when the class gives the field a value once", async () => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "app", version: "0.0.0", dependencies: { hono: "^4.0.0" } }),
      ".codeplumb/recipe.json": adaptersRecipeText(),
      "src/server.ts": [
        'import { Hono } from "hono";',
        "export class Server {",
        "  private app: Hono;",
        "  private admin = new Hono();",
        "  constructor() {",
        "    this.app = new Hono();",
        "    this.setup();",
        "  }",
        "  private setup() {",
        '    this.app.get("/", (c) => c.text("x"));',
        '    [1].forEach(() => this.app.post("/execute", (c) => c.text("x")));',
        '    this.admin.get("/users", (c) => c.text("x"));',
        '    this.app.route("/admin", this.admin);',
        // `this` of a plain function is not the server.
        '    (function (this: any) { this.app.get("/other", (c: any) => c.text("x")); })();',
        "  }",
        "}",
        "export class Cache {",
        "  app = new Map<string, number>();",
        '  read() { return this.app.get("/cached"); }',
        "}",
        "export class Swapped {",
        "  app = new Hono();",
        '  swap(next: Hono) { this.app = next; this.app.get("/swapped", (c) => c.text("x")); }',
        "}",
        "",
      ].join("\n"),
    });
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] as never });
    expect(endpointLabels(g)).toEqual(["GET /", "GET /admin/users", "POST /execute"]);
  });
});
