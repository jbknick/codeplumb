import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
import { describe, expect, it, vi } from "vitest";
import type { Node } from "../parse/ast.js";
import { RECIPE_TEMPLATES } from "../recipe/templates.js";
import { type Graph, indexGraph, makeRepo } from "../recipe/testkit.js";
import { expectProportional } from "../testing/ratio.js";
import { suffixScore } from "./clients.js";
import { urlTexts } from "./requestBase.js";
import { evalUrl, moduleScope } from "./urlEval.js";

// Bases of a request URL (spec section 9): `fixtures/request-bases` has a server with the same routes under `/api` and
// `/v1`, and one client file per form: 1 (a constant), 2 (the environment), 3 (an instance made elsewhere), 4 (a base
// nothing is known of), and the forms that are out of scope.
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../../fixtures/request-bases");
vi.setConfig({ testTimeout: 30_000 });

function readTree(dir = root, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) readTree(p, out);
    else out[relative(root, p).split("\\").join("/")] = readFileSync(p, "utf8");
  }
  return out;
}

/** The recipe a repository adopts from the templates: the server and the three client libraries. */
function recipeText(): string {
  const ts = ["hono", "platform-fetch", "axios", "ky"].flatMap((id) => {
    const t = RECIPE_TEMPLATES.find((x) => x.id === id);
    return t ? [t] : [];
  });
  const list = (key: string) => ts.flatMap((t) => (t.shell[key] as string[] | undefined) ?? []);
  return JSON.stringify({
    version: 1,
    helpers: [...new Set(list("helpers"))],
    passthrough: list("passthrough"),
    rules: ts.flatMap((t) => t.rules),
  });
}

const API = "ep:repo:@rb/api:";
/**
 * One line per record, by caller: `edge <endpoint> <confidence>`, or `gap <reason> <label>` (`<candidates>` for an
 * ambiguous call). The rule that made it is left out, so a template and a built-in rule compare equal.
 */
function records(g: Graph): Map<string, string[]> {
  const caller = (id: string) => id.split("#").pop() ?? id;
  const out = new Map<string, string[]>();
  const add = (c: string, line: string) => out.set(c, [...(out.get(c) ?? []), line].sort());
  for (const e of g.edges)
    if (e.kind === "requests") add(caller(e.src), `edge ${e.dst.replace(API, "")} ${e.confidence}`);
  for (const n of g.nodes)
    if (n.kind === "client_call") {
      const cands = Array.isArray(n.data.candidates)
        ? ` [${(n.data.candidates as string[]).map((c) => c.replace(API, "")).join(", ")}]`
        : "";
      add(caller(String(n.data.caller)), `gap ${String(n.data.reason)} ${n.label}${cands}`);
    }
  return out;
}

const files = readTree();
const withRecipe = { ...files, ".codeplumb/recipe.json": recipeText() };
/**
 * The same repository where the web workspace is a package (no app, no client library): the built-in scan skips it,
 * and only the `request` rules read its calls.
 */
const rulesOnly = {
  ...Object.fromEntries(
    Object.entries(withRecipe).map(([p, text]) => [p.replace(/^apps\/web\//, "packages/web/"), text]),
  ),
  "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n  - "packages/*"\n',
  "packages/web/package.json": JSON.stringify({ name: "@rb/web", version: "1.0.0" }),
};

const builtIn = records(await indexGraph((await makeRepo(files)).dir));
const both = records(await indexGraph((await makeRepo(withRecipe)).dir));
const alone = records(await indexGraph((await makeRepo(rulesOnly)).dir));

const U = "/users";
const AMBIGUOUS_USERS = (m = "GET", p = U) => `gap ambiguous ${m} ${p} [${m} /api/users, ${m} /v1/users]`;

describe("form 1: a base held in a constant", () => {
  const rows: [string, string][] = [
    ["localTemplate", "edge GET /api/users high"],
    ["localConcat", "edge GET /api/users high"],
    ["localParam", "edge GET /api/users/:id high"],
    ["importedTemplate", "edge GET /v1/users high"],
    ["importedConcat", "edge GET /api/users high"],
    ["importedPost", "edge POST /v1/users high"],
    // The name is imported under another name through a barrel that re-exports it.
    ["barrelAlias", "edge GET /v1/reports high"],
    // A constant that holds an absolute URL names another host: never matched by its path.
    ["absolute", "gap external_url GET https://api.example.com/api/users"],
  ];
  it.each(rows)("%s", (name, line) => {
    expect(builtIn.get(name)).toEqual([line]);
  });
});

describe("a name that is not one constant gives no base", () => {
  it("a `let` that is assigned again, a `var` declared twice and a parameter of a callback are unread", () => {
    for (const name of ["reassigned", "boundTwiceVar", "shadowedInner"])
      expect(builtIn.get(name), name).toEqual([AMBIGUOUS_USERS()]);
  });
  it("a constant of the same name in a function, and a constant outside it, are each their own", () => {
    expect(builtIn.get("boundTwice")).toEqual(["edge GET /v1/users high"]);
    expect(builtIn.get("outerTwice")).toEqual(["edge GET /api/users high"]);
  });
  it("a parameter that fills the start of a path is a wrapper's, as before", () => {
    expect(builtIn.get("shadowed")).toEqual(["gap wrapper_body wrapper shadowed"]);
  });
});

describe("form 2: a base built from the environment", () => {
  it("the host is not known and the path that follows is the call's: one endpoint links at high", () => {
    for (const name of ["nonNull", "inlineEnv", "importedEnv", "fallback"])
      expect(builtIn.get(name), name).toHaveLength(1);
    expect(builtIn.get("nonNull")).toEqual(["edge GET /api/users high"]);
    expect(builtIn.get("inlineEnv")).toEqual(["edge GET /api/users high"]);
    expect(builtIn.get("importedEnv")).toEqual(["edge GET /api/orders high"]);
    expect(builtIn.get("cast")).toEqual(["edge GET /v1/users high"]);
    expect(builtIn.get("vite")).toEqual(["edge GET /v1/users high"]);
    expect(builtIn.get("inlineVite")).toEqual(["edge GET /v1/reports high"]);
  });
  it("a path written after the environment part is kept as the prefix", () => {
    expect(builtIn.get("envWithPath")).toEqual(["edge GET /v1/users high"]);
    expect(builtIn.get("envWithPathConcat")).toEqual(["edge GET /v1/users high"]);
  });
  it("the host of a development default is never the base", () => {
    // `?? "http://localhost:3000"`: not an `external_url` gap, the call is the path it writes.
    expect(builtIn.get("fallback")).toEqual(["edge GET /api/users high"]);
    expect(builtIn.get("importedEnv")).toEqual(["edge GET /api/orders high"]);
    // A default that carries a path the environment value may not have: neither prefix is known.
    expect(builtIn.get("fallbackWithPath")).toEqual([AMBIGUOUS_USERS()]);
    // A relative fallback is a base like any other: both alternatives are read, the one that fits links.
    expect(builtIn.get("orFallback")).toEqual(["edge GET /api/users high"]);
  });
});

describe("form 3: an instance made in another file", () => {
  const rows: [string, string][] = [
    ["named", "edge GET /api/users high"],
    ["namedPost", "edge POST /api/users high"],
    ["direct1", "edge GET /api/users/:id high"],
    ["legacy", "edge GET /v1/users high"],
    ["legacyReports", "edge GET /v1/reports high"],
    ["byDefault", "edge GET /v1/users high"],
    ["ky1", "edge GET /api/users high"],
    // The base is a constant (form 1), an environment read with a path (form 2).
    ["constBase", "edge GET /api/users high"],
    ["envBase", "edge GET /v1/users high"],
    // An instance a function returns, called once in another file.
    ["factory", "edge GET /api/users high"],
    ["factoryConst", "edge GET /v1/users high"],
  ];
  it.each(rows)("%s", (name, line) => {
    expect(builtIn.get(name)).toEqual([line]);
  });
  it("a parameter named like an instance is not the instance", () => {
    expect(builtIn.get("shadowedInstance")).toBeUndefined();
  });
});

describe("form 4: a base that cannot be read links by the end of the path, at low", () => {
  it("one endpoint ends with the path: a low edge", () => {
    expect(builtIn.get("calledReports")).toEqual(["edge GET /v1/reports low"]);
    expect(builtIn.get("calledOrders")).toEqual(["edge GET /api/orders low"]);
  });
  it("two prefixes have the path: an ambiguous gap with both, never an edge", () => {
    expect(builtIn.get("called")).toEqual([AMBIGUOUS_USERS()]);
    expect(builtIn.get("calledPost")).toEqual([AMBIGUOUS_USERS("POST")]);
    expect(builtIn.get("opaque")).toEqual([AMBIGUOUS_USERS()]);
    expect(builtIn.get("grown")).toEqual([AMBIGUOUS_USERS()]);
  });
  it("a path that nothing ends with is a no_endpoint gap, and a path that cannot be read stays dynamic", () => {
    expect(builtIn.get("noEndpoint")).toEqual(["gap no_endpoint GET /nothing"]);
    expect(builtIn.get("twoParts")).toEqual(["gap dynamic_url GET <dynamic>"]);
    expect(builtIn.get("unknownMethod")).toEqual(["gap wrapper_body wrapper unknownMethod"]);
    expect(builtIn.get("pathUnread")).toEqual(["gap wrapper_body wrapper pathUnread"]);
  });
});

describe("what is out of scope is not read as a base", () => {
  it("`new URL(path, base)` of a call, and a base of two parts that are not text", () => {
    // An absolute URL is another host; a call that cannot be read as text stays a dynamic_url gap.
    expect(builtIn.get("viaUrl")).toEqual(["gap external_url GET https://api.example.com/users"]);
    expect(builtIn.get("viaUrlConst")).toEqual(["gap dynamic_url GET <dynamic>"]);
    expect(builtIn.get("twoParts")).toEqual(["gap dynamic_url GET <dynamic>"]);
  });
  it("a property of a config object is no base: the call is form 4, never an edge above low", () => {
    expect(builtIn.get("fromConfig")).toEqual([AMBIGUOUS_USERS()]);
    expect(builtIn.get("fromObject")).toEqual([AMBIGUOUS_USERS()]);
  });
  it("a call on an inline factory result is not read", () => {
    expect(builtIn.get("inlineFactory")).toBeUndefined();
  });
});

describe("the built-in reader, the recipe rules and both together give the same records", () => {
  it("both: the records of every call equal the built-in ones", () => {
    expect([...both].sort()).toEqual([...builtIn].sort());
  });
  it("rules alone: each call a rule reads has the records the built-in reader gives it", () => {
    expect([...alone.keys()].sort()).toEqual(
      ["inlineEnv", "inlineVite", "literalGet", "literalMissing", "literalPost"].sort(),
    );
    for (const [name, lines] of alone) expect(lines, name).toEqual(builtIn.get(name));
  });
  it("the calls of the literal file are read as before", () => {
    expect(builtIn.get("literalGet")).toEqual(["edge GET /api/users high"]);
    expect(builtIn.get("literalPost")).toEqual(["edge POST /v1/users high"]);
    expect(builtIn.get("literalMissing")).toEqual(["gap no_endpoint GET /api/nothing"]);
  });
});

describe("matching by the end of a path", () => {
  it("a path matches the last segments of an endpoint path, and only through a literal that is the same", () => {
    expect(suffixScore("/users", "/api/users")).toBe(0);
    expect(suffixScore("/users", "/users")).toBe(0);
    expect(suffixScore("/users/:param", "/api/users/:id")).toBe(1);
    expect(suffixScore("/users/1", "/v1/users/:id")).toBe(1);
    expect(suffixScore("/api/users", "/users")).toBeNull();
    expect(suffixScore("/sers", "/api/users")).toBeNull();
    // Only an endpoint parameter fits: the path names nothing of the endpoint.
    expect(suffixScore("/nothing", "/api/users/:id")).toBeNull();
    expect(suffixScore("/", "/api/users")).toBeNull();
  });
});

describe("the bases of a URL expression", () => {
  const program = (code: string): Node[] =>
    (parseSync("x.ts", code, { sourceType: "module", lang: "ts" }).program as unknown as { body: Node[] })
      .body;
  const read = (code: string, base = false) => {
    const body = program(code);
    const last = body[body.length - 1] as unknown as { expression: Node };
    const alts = evalUrl(last.expression, moduleScope(body.slice(0, -1))) ?? [];
    return urlTexts(alts, base);
  };

  it("an environment read before text is a base of unknown host; its default host is dropped", () => {
    expect(read("`${process.env.A}/v1/users`;")).toEqual([{ text: "/v1/users", full: true, lead: "env" }]);
    expect(read('const B = process.env.A ?? "http://localhost:3000";\n`${B}/api/users`;')).toEqual([
      { text: "/api/users", full: true, lead: "env" },
    ]);
    expect(read('const B = process.env.A || "http://localhost:3000/v1";\n`${B}/users`;')).toEqual([
      { text: "/users", full: true, lead: "unread" },
    ]);
    expect(read('const B = process.env.A ?? "/api";\n`${B}/users`;')).toEqual([
      { text: "/users", full: true, lead: "env" },
      { text: "/api/users", full: true },
    ]);
  });
  it("a part that is not text gives an unread base, and no path after it gives no URL", () => {
    expect(read("declare const f: () => string;\n`${f()}/users`;")).toEqual([
      { text: "/users", full: true, lead: "unread" },
    ]);
    expect(read("declare const f: () => string;\n`${f()}users`;")).toEqual([]);
    expect(read("declare const f: () => string;\nf();")).toEqual([]);
  });
  it("an instance base may be empty after the part that is not text", () => {
    expect(read("process.env.A;", true)).toEqual([{ text: "", full: true, lead: "env" }]);
    expect(read("declare const f: () => string;\nf();", true)).toEqual([
      { text: "", full: true, lead: "unread" },
    ]);
    expect(read('"/api";', true)).toEqual([{ text: "/api", full: true }]);
  });
});

describe("cost", () => {
  /** The URL of `n` calls that go through one imported constant, read as the linker reads each. */
  const reads = (n: number): (() => number) => {
    const exported = moduleScope(program('export const BASE = "/api";\n'));
    const body = program(`import { BASE } from "./base";\n${"fetch(`${BASE}/users`);\n".repeat(n)}`);
    const scope = moduleScope(body, (name) => exported.own(name));
    const exprs = body
      .slice(1)
      .map((s) => (s as unknown as { expression: { arguments: Node[] } }).expression.arguments[0]);
    return () => {
      let found = 0;
      for (const e of exprs) found += urlTexts(evalUrl(e, scope) ?? [], false).length;
      return found;
    };
  };
  const program = (code: string): Node[] =>
    (parseSync("x.ts", code, { sourceType: "module", lang: "ts" }).program as unknown as { body: Node[] })
      .body;

  it("costs time in proportion to the calls of one file (n and 8n)", { timeout: 120_000, retry: 2 }, () => {
    const small = reads(250);
    const big = reads(2000);
    expect(small()).toBe(250);
    expect(big()).toBe(2000);
    expectProportional(small, big, 8);
  });
});

describe("a default is a development host only", () => {
  const dev = (host: string) =>
    urlTexts(
      evalUrl(
        lastExpr(`const B = process.env.A ?? "${host}";\n\`\${B}/v1/users\`;`),
        scopeOf(`const B = process.env.A ?? "${host}";`),
      ) ?? [],
      false,
    );
  it.each([
    "http://localhost:3000",
    "http://localhost",
    "https://127.0.0.1:8443",
    "http://0.0.0.0:80",
    "http://[::1]:8080",
  ])("%s is dropped and the call is an environment base", (host) => {
    expect(dev(host)).toEqual([{ text: "/v1/users", full: true, lead: "env" }]);
  });
  it.each(["https://api.stripe.com", "https://localhost.example.com", "https://api.stripe.com/v1"])(
    "%s is a host the call may request: the environment alternative goes and the URL stays absolute",
    (host) => {
      const t = dev(host);
      expect(t).toHaveLength(1);
      expect(t[0]?.lead).toBeUndefined();
      expect(t[0]?.text.startsWith(host)).toBe(true);
    },
  );
});

function lastExpr(code: string): Node {
  const body = parseSync("x.ts", code, { sourceType: "module", lang: "ts" }).program
    .body as unknown as Node[];
  return (body[body.length - 1] as unknown as { expression: Node }).expression;
}
function scopeOf(code: string) {
  const body = parseSync("x.ts", code, { sourceType: "module", lang: "ts" }).program
    .body as unknown as Node[];
  return moduleScope(body);
}

/** A repository of the given files with the Hono server of `fixtures/request-bases` beside them. */
async function recordsOf(extra: Record<string, string>, server = true): Promise<Map<string, string[]>> {
  const base: Record<string, string> = {
    "package.json": JSON.stringify({ name: "root", private: true }),
    "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n',
    "apps/web/package.json": JSON.stringify({
      name: "@rb/web",
      dependencies: { axios: "^1.7.0", react: "^19.0.0" },
    }),
    ...(server
      ? {
          "apps/api/package.json": JSON.stringify({ name: "@rb/api", dependencies: { hono: "^4.0.0" } }),
          "apps/api/src/app.ts":
            'import { Hono } from "hono";\nexport const app = new Hono();\napp.get("/api/users", (c) => c.json([]));\napp.post("/v1/charges", (c) => c.json({}));\n',
        }
      : {}),
    ...extra,
  };
  return records(await indexGraph((await makeRepo(base)).dir));
}

describe("wrong high edges", () => {
  it("an absolute default for another host stays an external_url gap", async () => {
    const r = await recordsOf({
      "apps/web/src/a.ts": [
        'const STRIPE = process.env.STRIPE_URL ?? "https://api.stripe.com";',
        'export const charge = () => fetch(`${STRIPE}/v1/charges`, { method: "POST" });',
        'const V1 = process.env.STRIPE_URL || "https://api.stripe.com/v1";',
        'export const charge2 = () => fetch(`${V1}/charges`, { method: "POST" });',
      ].join("\n"),
    });
    expect(r.get("charge")).toEqual(["gap external_url POST https://api.stripe.com/v1/charges"]);
    expect(r.get("charge2")).toEqual(["gap external_url POST https://api.stripe.com/v1/charges"]);
  });

  it("a factory with more than one return, or a base from its own parameter, has no readable base", async () => {
    const r = await recordsOf({
      "apps/web/src/lib.ts": [
        'import axios from "axios";',
        'export function makeApi(f: boolean) { if (f) return axios.create({ baseURL: "/v1" }); return axios.create({ baseURL: "/api" }); }',
        'export function makeParam(base = "/api") { return axios.create({ baseURL: base }); }',
        'export function makeOne() { return axios.create({ baseURL: "/api" }); }',
        "export const multi = makeApi(true);",
        'export const param = makeParam("/v1");',
        "export const one = makeOne();",
      ].join("\n"),
      "apps/web/src/use.ts": [
        'import { multi, param, one } from "./lib";',
        'export const m = () => multi.get("/users");',
        'export const p = () => param.get("/users");',
        'export const o = () => one.get("/users");',
      ].join("\n"),
    });
    expect(r.get("m")).toBeUndefined();
    // The default of the parameter is not the base.
    expect(r.get("p")).toEqual(["edge GET /api/users low"]);
    expect(r.get("o")).toEqual(["edge GET /api/users high"]);
  });

  it("an environment base links at high to another workspace and at low to the caller's own", async () => {
    const r = await recordsOf({
      "apps/web/src/a.ts": "export const front = () => fetch(`${import.meta.env.VITE_API_URL}/api/users`);",
      "apps/api/src/b.ts":
        'export const charge = () => fetch(`${process.env.STRIPE_URL}/v1/charges`, { method: "POST" });\nexport const own = () => fetch(`${process.env.SELF_URL}/api/users`);',
    });
    expect(r.get("front")).toEqual(["edge GET /api/users high"]);
    expect(r.get("charge")).toEqual(["edge POST /v1/charges low"]);
    expect(r.get("own")).toEqual(["edge GET /api/users low"]);
    // One workspace that serves the path itself.
    const single = records(
      await indexGraph(
        (
          await makeRepo({
            "package.json": JSON.stringify({
              name: "app",
              dependencies: { hono: "^4.0.0", react: "^19.0.0" },
            }),
            "src/app.ts":
              'import { Hono } from "hono";\nexport const app = new Hono();\napp.get("/api/users", (c) => c.json([]));\nexport const one = () => fetch(`${process.env.API_URL}/api/users`);\n',
          })
        ).dir,
      ),
    );
    expect(single.get("one")).toEqual(["edge ep:repo:.:GET /api/users low"]);
  });

  it("a catch parameter named like an instance is not the instance", async () => {
    const r = await recordsOf({
      "apps/web/src/lib.ts":
        'import axios from "axios";\nexport const api = axios.create({ baseURL: "/api" });',
      "apps/web/src/use.ts":
        'import { api } from "./lib";\nexport const f = () => { try { return 1; } catch (api: any) { return api.get("/users"); } };\nexport const g = () => api.get("/users");',
    });
    expect(r.get("f")).toBeUndefined();
    expect(r.get("g")).toEqual(["edge GET /api/users high"]);
  });

  it("`new URL(path, base)` with an absolute path is matched whole, never by its end", async () => {
    const r = await recordsOf({
      "apps/web/src/a.ts": [
        "const ENV_BASE = process.env.API_URL;",
        "export const abs = (id: string) => fetch(new URL(`/users/${id}`, ENV_BASE));",
        'export const absOk = () => fetch(new URL("/api/users", ENV_BASE));',
      ].join("\n"),
    });
    expect(r.get("abs")).toEqual(["gap no_endpoint GET /users/:param"]);
    expect(r.get("absOk")).toEqual(["edge GET /api/users high"]);
  });
});

describe("a call a request rule covers keeps the better reading", () => {
  const rule = (id: string, pattern: string, emit: Record<string, unknown>) => ({
    id,
    language: "typescript",
    rule: { pattern },
    emit: { kind: "request", ...emit },
    examples: { match: ['fetch("/a")'], noMatch: [] },
  });
  const recipe = {
    ".codeplumb/recipe.json": JSON.stringify({
      version: 1,
      helpers: ["leading-base"],
      rules: [rule("plain", "fetch($URL)", { method: "=GET", path: "$URL" })],
    }),
  };
  const same = async (files: Record<string, string>) => {
    const [builtInOnly, ruled] = [await recordsOf(files), await recordsOf({ ...files, ...recipe })];
    expect([...ruled].sort()).toEqual([...builtInOnly].sort());
    return ruled;
  };

  it("an unreadable or ambiguous rule reading gives way to the built-in edge", async () => {
    const r = await same({
      "apps/web/src/a.ts": [
        "declare const user: { id: string };",
        "export const member = () => fetch(`/api/users/${user.id}`);",
        'export const either = (f: boolean) => fetch(f ? "/api/users" : "/api/users");',
        'export function local() { const url = "/api/users"; return fetch(url); }',
      ].join("\n"),
      "apps/api/src/user.ts": 'import { app } from "./app";\napp.get("/api/users/:id", (c) => c.json({}));\n',
    });
    expect(r.get("member")).toEqual(["edge GET /api/users/:id high"]);
    expect(r.get("either")).toEqual(["edge GET /api/users high"]);
    expect(r.get("local")).toEqual(["edge GET /api/users high"]);
  });

  it("a base that is a constant holding an environment read is an environment base, local or imported", async () => {
    const r = await same({
      "apps/web/src/env.ts": "export const SHARED = process.env.API_URL;\n",
      "apps/web/src/a.ts": [
        'import { SHARED } from "./env";',
        'const BASE = process.env.API_URL ?? "http://localhost:3000";',
        "export const local = () => fetch(`${BASE}/api/users`);",
        "export const imported = () => fetch(`${SHARED}/api/users`);",
      ].join("\n"),
    });
    expect(r.get("local")).toEqual(["edge GET /api/users high"]);
    expect(r.get("imported")).toEqual(["edge GET /api/users high"]);
  });

  it("a factory whose base is a local constant string is read as that string", async () => {
    const r = await same({
      "apps/web/src/lib.ts": [
        'import axios from "axios";',
        'export function makeApi() { const base = "/api"; return axios.create({ baseURL: base }); }',
        "export const one = makeApi();",
      ].join("\n"),
      "apps/web/src/use.ts": 'import { one } from "./lib";\nexport const o = () => one.get("/users");\n',
    });
    expect(r.get("o")).toEqual(["edge GET /api/users high"]);
  });

  it("a local of the name of an environment constant is not that environment base", async () => {
    const env = "const BASE = process.env.API_URL;";
    const call = "fetch(`${BASE}/api/users`)";
    const bodies = {
      destructuredParam: `({ BASE }: any) => ${call}`,
      objectPattern: `(o: any) => { const { BASE } = o; return ${call}; }`,
      arrayPattern: `(o: any) => { const [BASE] = o; return ${call}; }`,
      caught: `() => { try { g(); } catch (BASE) { return ${call}; } }`,
      declaredFunction: `() => { function BASE() {} return ${call}; }`,
    };
    const files = Object.fromEntries(
      Object.entries(bodies).map(([name, body]) => [
        `apps/web/src/${name}.ts`,
        `${env}\nexport const ${name} = ${body};\n`,
      ]),
    );
    const r = await recordsOf({
      ...files,
      ...recipe,
      "apps/web/src/env.ts": "export const SHARED = process.env.API_URL;\n",
      "apps/web/src/rebound.ts":
        'import { SHARED } from "./env";\nexport const rebound = (o: any) => { const { SHARED } = o; return fetch(`${SHARED}/api/users`); };\n',
    });
    for (const name of [...Object.keys(bodies), "rebound"])
      expect(r.get(name)?.join(), name).not.toMatch(/ high$/);
  });
});
