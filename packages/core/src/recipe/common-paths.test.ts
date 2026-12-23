import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCommon, regexSession } from "./common.js";
import { recipeGraph } from "./gate.js";
import { makeRepo, pathsFor } from "./testkit.js";

// Which path each registration of the common rules gets, and which value each constant has: one row per case. A row
// holds the correct answer; the rows of the "known limits" blocks hold what the engine gives today.

type Files = Record<string, string>;
interface Rule {
  id: string;
  language: string;
  [key: string]: unknown;
}
interface Recipe {
  version: 1;
  helpers: string[];
  rules: Rule[];
  [key: string]: unknown;
}
/** `[name, language, files, recipe, endpoint labels, sorted]` */
type Row = [string, string, Files, Recipe, string[]];

const rule = (id: string, language: string, pattern: unknown, emit: object, extra: object = {}): Rule => ({
  id,
  language,
  rule: typeof pattern === "string" ? { pattern } : pattern,
  emit,
  examples: { match: [], noMatch: [] },
  ...extra,
});
const recipeOf = (rules: Rule[], helpers: string[] = []): Recipe => ({ version: 1, helpers, rules });
const fixture = (language: string): Recipe =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../fixtures/recipe-langs/${language}/.codeplumb/recipe.json`, import.meta.url),
      "utf8",
    ),
  ) as Recipe;
const withRules = (recipe: Recipe, rules: Rule[], without: string[] = []): Recipe => ({
  ...recipe,
  rules: [...recipe.rules.filter((r) => !without.includes(r.id)), ...rules],
});

// Rust, the fixture's rules: `admin()` has GET /a and `shared()` GET /s.

const rs = fixture("rust");
const rsLayer = withRules(rs, [rule("layer", "rust", "$R.layer($M)", { kind: "middleware", handler: "$M" })]);
const rsMount = withRules(rs, [
  rule("mount", "rust", "$R.mount($P, $C)", { kind: "mount", prefix: "$P", child: "$C" }),
]);
const CARGO = "[package]\nname='x'\n";
const rust = (body: string): Files => ({
  "Cargo.toml": CARGO,
  "src/main.rs": `use axum::{routing::get, Router};
fn admin() -> Router { Router::new().route("/a", get(h)) }
fn shared() -> Router { Router::new().route("/s", get(h)) }
async fn h() {}
${body}`,
});
const app = (chain: string): Files => rust(`fn app() -> Router { ${chain} }`);
const nest = (child: string): Files => app(`Router::new().nest("/x", ${child})`);
const unprefixed = ["GET /a", "GET /s"];
const underX = ["GET /s", "GET /x/a"];
const bothUnderX = ["GET /x/a", "GET /x/s"];
const rocket = (child: string): Files => ({
  "Cargo.toml": CARGO,
  "src/main.rs": `#[get("/one")]
fn one() {}
#[get("/two")]
fn two() {}
fn main() { rocket::build().mount("/api", ${child}); }`,
});
const api = ["GET /api/one", "GET /api/two"];

const rustRows: Row[] = [
  ...["layer(admin())", "admin().layer(auth)", "admin().with_state(s)", "wrap(admin())"].map(
    (child): Row => [child, "rust", nest(child), rs, underX],
  ),
  ["two routers combined", "rust", nest("combine(admin(), shared())"), rs, bothUnderX],
  ["two routers, calls", "rust", nest("wrap(admin(), shared())"), rs, bothUnderX],
  [
    "one of two also merged",
    "rust",
    app('Router::new().nest("/x", wrap(admin(), shared)).merge(shared())'),
    rs,
    ["GET /s", ...bothUnderX],
  ],
  [
    "one of two also nested",
    "rust",
    app('Router::new().nest("/s", shared()).nest("/x", wrap(admin(), shared))'),
    rs,
    ["GET /s/s", ...bothUnderX],
  ],
  [
    "the same wrap twice",
    "rust",
    app('Router::new().nest("/v1", wrap(admin())).nest("/v2", wrap(admin()))'),
    rs,
    ["GET /s", "GET /v1/a", "GET /v2/a"],
  ],
  [
    "a wrap and a direct mount",
    "rust",
    app('Router::new().nest("/v1", wrap(admin())).nest("/v2", admin())'),
    rs,
    ["GET /s", "GET /v1/a", "GET /v2/a"],
  ],
  [
    "the app and the test app",
    "rust",
    rust(`fn app() -> Router { Router::new().nest("/x", wrap(admin())) }
#[cfg(test)]
mod tests { use super::*; fn test_app() -> Router { Router::new().nest("/x", wrap(admin())) } }`),
    rs,
    ["GET /s", "GET /x/a", "GET /x/a"],
  ],
  [
    "a wrapper with its own route",
    "rust",
    rust(`fn with_health(r: Router) -> Router { r.route("/health", get(h)) }
fn app() -> Router { Router::new().nest("/x", with_health(admin())) }`),
    rs,
    ["GET /s", "GET /x/a", "GET /x/health"],
  ],
  ...[rsLayer, rs].map(
    (recipe, i): Row => [
      `a wrapper with a layer, ${i === 0 ? "with" : "without"} a middleware rule`,
      "rust",
      rust(`fn with_auth(r: Router) -> Router { r.layer(auth) }
fn app() -> Router { Router::new().nest("/x", with_auth(admin())) }`),
      recipe,
      underX,
    ],
  ),
  [
    "a wrapper that merges",
    "rust",
    rust(`fn with_shared(r: Router) -> Router { r.merge(shared()) }
fn app() -> Router { Router::new().nest("/x", with_shared(admin())) }`),
    rs,
    bothUnderX,
  ],
  [
    "a merge after a chain start",
    "rust",
    app('Router::new().nest("/y", shared().merge(other()))'),
    rs,
    ["GET /a", "GET /y/s"],
  ],
  [
    "merges of wraps",
    "rust",
    rust(`fn api() -> Router { Router::new().merge(wrap(admin())).merge(wrap(shared())) }
fn app() -> Router { Router::new().nest("/api", api()) }`),
    rs,
    ["GET /api/a", "GET /api/s"],
  ],
  [
    "a router's wrapper by name, the router also mounted",
    "rust",
    rust(`fn with_auth(r: Router) -> Router { r.layer(auth) }
fn app() -> Router { Router::new().nest("/x", with_auth(admin)).nest("/y", admin()) }`),
    rsLayer,
    ["GET /s", "GET /x/a", "GET /y/a"],
  ],
  [
    "a router takes a router",
    "rust",
    rust(`fn make_admin(r: Router) -> Router { r.route("/health", get(h)) }
fn app() -> Router { Router::new().nest("/admin", make_admin(shared())) }`),
    rs,
    ["GET /a", "GET /admin/health", "GET /admin/s"],
  ],
  [
    "a router takes its parent",
    "rust",
    rust(`fn make_admin(r: Router) -> Router { r.route("/health", get(h)) }
fn app() -> Router { Router::new().route("/own", get(h)).nest("/admin", make_admin(app())) }`),
    rs,
    ["GET /a", "GET /admin/health", "GET /own", "GET /s"],
  ],
  [
    "two functions that take each other",
    "rust",
    rust(`fn p() -> Router { Router::new().route("/p", get(h)).nest("/q", wrap(q())) }
fn q() -> Router { Router::new().route("/q", get(h)).nest("/p", wrap(p())) }`),
    rs,
    ["GET /a", "GET /p", "GET /q/q", "GET /s"],
  ],
  [
    "a function that takes itself",
    "rust",
    rust(`fn p() -> Router { Router::new().route("/p", get(h)).nest("/q", wrap(p())) }`),
    rs,
    ["GET /a", "GET /p", "GET /s"],
  ],
  [
    "a call that takes an ancestor",
    "rust",
    rust(`fn top() -> Router { Router::new().route("/t", get(h)).nest("/m", mid()) }
fn mid() -> Router { Router::new().route("/m", get(h)).nest("/x", wrap(top(), admin())) }`),
    rs,
    ["GET /m/m", "GET /m/x/a", "GET /s", "GET /t"],
  ],
  [
    "two ways down to one router",
    "rust",
    rust(`fn m1() -> Router { Router::new().nest("/a1", wrap(admin())) }
fn m2() -> Router { Router::new().nest("/a2", wrap(admin())) }
fn app() -> Router { Router::new().nest("/one", w(m1())).nest("/two", w(m2())) }`),
    rs,
    ["GET /one/a1/a", "GET /s", "GET /two/a2/a"],
  ],
  ["decorated functions in a call", "rust", rocket("routes(one, two)"), rsMount, api],
  ["a decorated function by name", "rust", rocket("one"), rsMount, ["GET /api/one", "GET /two"]],
  ["a call of a decorated function", "rust", rocket("one()"), rsMount, ["GET /api/one", "GET /two"]],
];

const rustLimits: Row[] = [
  // At run time GET /x/a is served too.
  [
    "a router's wrapper of a call, the router also mounted",
    "rust",
    rust(`fn with_auth(r: Router) -> Router { r.layer(auth) }
fn app() -> Router { Router::new().nest("/x", with_auth(admin())).nest("/y", admin()) }`),
    rsLayer,
    ["GET /s", "GET /y/a"],
  ],
  // At run time GET /admin/s is served too.
  [
    "a router takes a router that is mounted elsewhere",
    "rust",
    rust(`fn make_admin(r: Router) -> Router { r.route("/health", get(h)) }
fn app() -> Router { Router::new().nest("/admin", make_admin(shared())).nest("/pub", shared()) }`),
    rs,
    ["GET /a", "GET /admin/health", "GET /pub/s"],
  ],
  ["nested a(b(x))", "rust", nest("a(b(admin()))"), rs, unprefixed],
  ["nested a(b(x)) by name", "rust", nest("a(b(admin))"), rs, unprefixed],
  ["a local alias", "rust", app('let r = admin(); Router::new().nest("/x", wrap(r))'), rs, unprefixed],
  [
    "a function that only returns a router",
    "rust",
    rust(`fn api() -> Router { admin() }
fn app() -> Router { Router::new().nest("/x", wrap(api())) }`),
    rs,
    unprefixed,
  ],
  ["admin(state).layer(auth)", "rust", nest("admin(state).layer(auth)"), rs, unprefixed],
  ["a macro of handlers", "rust", rocket("routes![one, two]"), rsMount, ["GET /one", "GET /two"]],
];

// Clojure, the fixture's rules with a `context` mount that takes any child.

const clj = fixture("clojure");
const cljMount: Recipe = {
  ...clj,
  rules: [
    rule("context-mount", "clojure", "(context $P $_ $C)", { kind: "mount", prefix: "$P", child: "$C" }),
    ...clj.rules.slice(1),
  ],
};
const core = (body: string): Files => ({
  "deps.edn": "{}",
  "src/app/core.clj": `(ns app.core (:require [compojure.core :refer [defroutes GET routes context]]))
(defn h [r] r)
(def user-routes (GET "/users" [] h))
(def admin-routes (GET "/admin" [] h))
(defn ping-routes [] (GET "/ping" [] h))
${body}`,
});
const def = (body: string): Files => core(`(def app ${body})`);
const context = (child: string): Files => def(`(context "/api" [] ${child})`);
const users = ["GET /admin", "GET /api/users", "GET /ping"];
const flat = ["GET /admin", "GET /ping", "GET /users"];
const wrapHealth = '(defn wrap-health [r] (routes r (GET "/health" [] h)))';

const clojureRows: Row[] = [
  ...[
    "(wrap-json user-routes)",
    "(wrap-json user-routes {:keywords? true})",
    "(-> user-routes wrap-a wrap-b)",
  ].map((child): Row => [child, "clojure", context(child), cljMount, users]),
  [
    "routes of two",
    "clojure",
    context("(routes user-routes admin-routes)"),
    cljMount,
    ["GET /api/admin", "GET /api/users", "GET /ping"],
  ],
  [
    "routes of three",
    "clojure",
    context("(routes user-routes admin-routes ping-routes)"),
    cljMount,
    ["GET /api/admin", "GET /api/ping", "GET /api/users"],
  ],
  [
    "a call of a function",
    "clojure",
    context("(wrap (ping-routes))"),
    cljMount,
    ["GET /admin", "GET /api/ping", "GET /users"],
  ],
  [
    "a wrap under two contexts",
    "clojure",
    def('(routes (context "/api" [] (wrap-json user-routes)) (context "/v2" [] (wrap-json user-routes)))'),
    cljMount,
    ["GET /admin", "GET /api/users", "GET /ping", "GET /v2/users"],
  ],
  [
    "two apps",
    "clojure",
    core(`(def app (context "/api" [] (wrap-a user-routes)))
(def dev-app (context "/api" [] (wrap-reload user-routes)))`),
    cljMount,
    ["GET /admin", "GET /api/users", "GET /api/users", "GET /ping"],
  ],
  [
    "a fall-through beside the context",
    "clojure",
    def('(routes (context "/api" [] (routes user-routes (ping-routes))) admin-routes)'),
    cljMount,
    ["GET /admin", "GET /api/ping", "GET /api/users"],
  ],
  [
    "contexts in routes",
    "clojure",
    context('(routes (context "/v1" [] user-routes) (context "/v2" [] admin-routes))'),
    cljMount,
    ["GET /api/v1/users", "GET /api/v2/admin", "GET /ping"],
  ],
  [
    "a wrapper with its own route",
    "clojure",
    core(`${wrapHealth}\n(def app (context "/api" [] (wrap-health user-routes)))`),
    cljMount,
    ["GET /admin", "GET /api/health", "GET /api/users", "GET /ping"],
  ],
  [
    "a router's wrapper by name, the router also mounted",
    "clojure",
    core(`${wrapHealth}
(def app (routes (context "/api" [] (wrap-health user-routes)) (context "/v2" [] user-routes)))`),
    cljMount,
    ["GET /admin", "GET /api/health", "GET /api/users", "GET /ping", "GET /v2/users"],
  ],
  [
    "a router and a form written in place",
    "clojure",
    {
      "deps.edn": "{}",
      "src/app.clj": `(ns app)
(defroutes inner (GET "/i" req h))
(defroutes app (context "/w" [] (wrap inner)) (context "/v" [] (wrap (GET "/d" req h))))
`,
    },
    recipeOf([
      rule("ctx", "clojure", "(context $P $_ $C)", { kind: "mount", prefix: "$P", child: "$C" }),
      rule("get", "clojure", "(GET $P $_ $H)", {
        kind: "endpoint",
        method: "=GET",
        path: "$P",
        handler: "$H",
      }),
    ]),
    ["GET /v/d", "GET /w/i"],
  ],
];

const clojureLimits: Row[] = [
  ["nested a(b(x))", "clojure", context("(wrap-a (wrap-b user-routes))"), cljMount, flat],
  ["a local alias", "clojure", context("(let [r user-routes] (wrap r))"), cljMount, flat],
  ["a vector of routers", "clojure", context("(apply routes [user-routes admin-routes])"), cljMount, flat],
  [
    "a mount rule that takes a symbol only",
    "clojure",
    context("(routes user-routes admin-routes)"),
    clj,
    flat,
  ],
];

// Python: FastAPI routers, decorators with no receiver, and Django includes.

const py = fixture("python");
const PYPROJECT = "[project]\nname='x'\n";
const main = (body: string): Files => ({
  "pyproject.toml": PYPROJECT,
  "main.py": `from fastapi import FastAPI, APIRouter
app = FastAPI()
a = APIRouter()
b = APIRouter()
@a.get("/a")
def fa(): pass
@b.get("/b")
def fb(): pass
${body}`,
});
const include = (child: string, prefix = '"/x"') => `app.include_router(${child}, prefix=${prefix})\n`;
const aUnderX = ["GET /b", "GET /x/a"];
const aAlone = ["GET /a", "GET /b"];
const xy = ["GET /b", "GET /x/a", "GET /y/a"];

const bare = recipeOf([
  rule(
    "deco",
    "python",
    { pattern: "get($P)", inside: { kind: "decorator" } },
    {
      kind: "endpoint",
      method: "=GET",
      path: "$P",
    },
  ),
  rule("mnt", "python", "Mount($P, $C)", { kind: "mount", prefix: "$P", child: "$C" }),
]);
const mounted = (child: string): Files => ({
  "pyproject.toml": PYPROJECT,
  "health.py": `@get("/hc")\ndef hc(): pass\n`,
  "main.py": `import health
from health import hc
@get("/one")
def one(): pass
@get("/two")
def two(): pass
routes = [Mount("/x", ${child})]
`,
});
const nothingMounted = ["GET /hc", "GET /one", "GET /two"];
const hcUnderX = ["GET /one", "GET /two", "GET /x/hc"];

const dj = withRules(
  py,
  [
    rule(
      "url-include",
      "python",
      "path($P, $C)",
      { kind: "mount", prefix: "$P", child: "$C" },
      {
        constraints: { C: { regex: "^(include|decorator_include)" } },
      },
    ),
  ],
  ["url-include"],
);
const django = (child: string, imports: string): Files => ({
  "pyproject.toml": PYPROJECT,
  "accounts/__init__.py": "",
  "accounts/views.py": "def lst(r): pass\n",
  "accounts/urls.py": `from django.urls import path
from . import views
urlpatterns = [path("list/", views.lst)]
`,
  "proj/__init__.py": "",
  "proj/urls.py": `from django.urls import path, include
${imports}
urlpatterns = [path("accounts/", ${child})]
`,
});
const accounts = ["ALL /accounts/list"];
const aliased = "from accounts import urls as account_urls";

const factory = `def make():
    r = APIRouter()
    @r.get("/f")
    def ff(): pass
    return r
`;

const pythonRows: Row[] = [
  ["combine(a, b)", "python", main(include("combine(a, b)")), py, ["GET /x/a", "GET /x/b"]],
  ["wrap twice", "python", main(include("wrap(a)") + include("wrap(a)", '"/y"')), py, xy],
  ["wrap and direct", "python", main(include("wrap(a)") + include("a", '"/y"')), py, xy],
  ["the parent among the arguments", "python", main(include("wrap(a, app)")), py, aUnderX],
  ["the same argument twice", "python", main(include("wrap(a, a)")), py, aUnderX],
  [
    "the same mount twice",
    "python",
    main(include("a") + include("a")),
    py,
    ["GET /b", "GET /x/a", "GET /x/a"],
  ],
  [
    "the same wrap twice",
    "python",
    main(include("wrap(a)") + include("wrap(a)")),
    py,
    ["GET /b", "GET /x/a", "GET /x/a"],
  ],
  [
    "a wrapper with its own route",
    "python",
    // `@app.get` registers on the app; `b`, added through the parameter `r`, is not followed.
    main(`def with_health(r):
    @app.get("/h")
    def hh(): pass
    r.include_router(b)
    return r
${include("with_health(a)")}`),
    py,
    ["GET /b", "GET /h", "GET /x/a"],
  ],
  [
    "a router's wrapper by name, the router also mounted",
    "python",
    main(`def with_b(r):
    r.include_router(b)
    return r
${include("with_b(a)")}${include("a", '"/y"')}`),
    py,
    xy,
  ],
  [
    "a constant of the function",
    "python",
    main(`def setup():\n    PRE = "/x"\n    ${include("a", "PRE")}`),
    py,
    aUnderX,
  ],
  [
    "a module constant a nested parameter shares",
    "python",
    main(`PRE = "/m"\ndef setup():\n    ${include("a", "PRE")}    def inner(PRE):\n        pass\n`),
    py,
    ["GET /b", "GET /m/a"],
  ],
  [
    "a dotted constant",
    "python",
    main(`app.prefix = "/m"\n${include("a", "app.prefix")}`),
    py,
    ["GET /b", "GET /m/a"],
  ],
  [
    "a dotted constant in a function",
    "python",
    main(`settings.API = "/api"\ndef setup():\n    ${include("a", "settings.API")}`),
    py,
    ["GET /api/a", "GET /b"],
  ],
  [
    "a global the function only reads",
    "python",
    main(`PRE = "/m"\ndef setup():\n    global PRE\n    ${include("a", "PRE")}`),
    py,
    ["GET /b", "GET /m/a"],
  ],
  [
    "a global another function only reads",
    "python",
    main(`PRE = "/m"\ndef show():\n    global PRE\n    print(PRE)\n${include("a", "PRE")}`),
    py,
    ["GET /b", "GET /m/a"],
  ],
  [
    "a global another function rebinds",
    "python",
    main(`PRE = "/m"\ndef conf(x):\n    global PRE\n    PRE = x\n${include("a", "PRE")}`),
    py,
    ["GET /b", "GET /{PRE}/a"],
  ],
  [
    "decorated functions in a call",
    "python",
    mounted("handlers(one, two)"),
    bare,
    ["GET /hc", "GET /x/one", "GET /x/two"],
  ],
  ["an imported decorated function", "python", mounted("Router(hc)"), bare, hcUnderX],
  ["a module by name", "python", mounted("wrap(health)"), bare, hcUnderX],
  ["a plain string", "python", mounted('wrap("health")'), bare, nothingMounted],
  [
    "a plain string beside a function",
    "python",
    mounted('Static(one, "health")'),
    bare,
    ["GET /hc", "GET /two", "GET /x/one"],
  ],
  ["a plain string alone", "python", mounted('Static("main")'), bare, nothingMounted],
  ["a plain string keyword", "python", mounted('Named(hc, name="health")'), bare, hcUnderX],
  ...['Proxy("health")', 'Blueprint("health", __name__)', 'Blueprint("other", __name__)'].map(
    (child): Row => [child, "python", mounted(child), bare, nothingMounted],
  ),
  ["include of a module alias", "python", django("include(account_urls)", aliased), dj, accounts],
  [
    "include of a dotted module",
    "python",
    django("include(accounts.urls)", "import accounts.urls"),
    dj,
    accounts,
  ],
  ["include of a dotted string", "python", django('include("accounts.urls")', ""), dj, accounts],
  [
    "a list written in place",
    "python",
    {
      "pyproject.toml": PYPROJECT,
      "urls.py": 'urlpatterns = [path("shop/", include([path("a/", views.a)]))]\n',
    },
    recipeOf([
      rule("inc", "python", "path($P, include($C))", { kind: "mount", prefix: "$P", child: "$C" }),
      rule(
        "url",
        "python",
        "path($P, $H)",
        { kind: "endpoint", path: "$P", handler: "$H" },
        {
          constraints: { H: { regex: "^views\\." } },
        },
      ),
    ]),
    ["ALL /shop/a"],
  ],
];

const pythonLimits: Row[] = [
  ["tuple include", "python", django('include((account_urls, "a"))', aliased), dj, ["ALL /list"]],
  ["merge([a, b])", "python", main(include("merge([a, b])")), py, aAlone],
  ["nested a(b(x))", "python", main(include("f(g(a))")), py, aAlone],
  ["a local alias", "python", main(`r = a\n${include("wrap(r)")}`), py, aAlone],
  [
    "a constant from a tuple",
    "python",
    main(`def setup():\n    PRE, Q = "/x", "/y"\n    ${include("a", "PRE")}`),
    py,
    ["GET /b", "GET /{PRE}/a"],
  ],
  [
    "a router a factory returns",
    "python",
    main(`${factory}${include("make()")}`),
    py,
    ["GET /a", "GET /b", "GET /f"],
  ],
];

// Two routers that each take the other have no right answer: the first mount in the file is kept.
pythonLimits.push([
  "two routers that wrap each other",
  "python",
  main(`a.include_router(wrap(app), prefix="/z")\n${include("wrap(a)")}`),
  py,
  aAlone,
]);

// TypeScript's own engine, for the same mounts.

const ts = recipeOf(
  [
    rule("rt", "typescript", "new Hono()", { kind: "router" }),
    rule("get", "typescript", "$A.get($P, $H)", {
      kind: "endpoint",
      receiver: "$A",
      method: "=GET",
      path: "$P",
      handler: "$H",
    }),
    rule("mnt", "typescript", "$A.route($P, $C)", { kind: "mount", parent: "$A", prefix: "$P", child: "$C" }),
  ],
  ["mount-graph"],
);
const hono = (body: string): Files => ({
  "package.json": '{"name":"a","dependencies":{"foo":"1"}}',
  "src/a.ts": `const h = () => 1;
const sub = new Hono();
sub.get("/a", h);
const app = new Hono();
app.route("/x", sub);
${body}`,
});

const typescriptRows: Row[] = [
  ["the same mount twice", "typescript", hono('app.route("/x", sub);\n'), ts, ["GET /x/a", "GET /x/a"]],
  [
    "two apps",
    "typescript",
    hono('const dev = new Hono();\ndev.route("/x", sub);\n'),
    ts,
    ["GET /x/a", "GET /x/a"],
  ],
];

async function endpoints(files: Files, recipe: Recipe): Promise<string[]> {
  const repo = await makeRepo(files);
  const g = await recipeGraph(pathsFor(repo.dir), JSON.stringify(recipe));
  return g.nodes
    .filter((n) => n.kind === "endpoint")
    .map((n) => n.label)
    .sort();
}

const table = (name: string, rows: Row[]) =>
  describe(name, () => {
    it.each(rows)(
      "%s (%s)",
      async (_name, _language, files, recipe, expected) => {
        expect(await endpoints(files, recipe)).toEqual(expected);
      },
      30_000,
    );
  });

table("mount paths", [...rustRows, ...clojureRows, ...pythonRows, ...typescriptRows]);
table("known limits", [...rustLimits, ...clojureLimits, ...pythonLimits]);

it("does not invent a message from another function's local", async () => {
  const repo = await makeRepo({
    "pyproject.toml": PYPROJECT,
    "a.py": `class S:
    def reg(self, topic):
        bus.subscribe(topic, h)
    def other(self):
        topic = "leaked"
def h(e): pass
`,
  });
  const recipe = recipeOf([
    rule("on", "python", "$B.subscribe($N, $H)", { kind: "message", name: "$N", handler: "$H" }),
  ]);
  const g = await recipeGraph(pathsFor(repo.dir), JSON.stringify(recipe));
  expect(g.nodes).toEqual([]);
});

/** `[file, source, value or null for unknown, name, the text the use starts with]` */
type Value = [string, string, string | null, string?, string?];

// The value of `P` where `use(` stands.
const pythonValues: Value[] = [
  ["a.py", 'def f():\n    P = "/p"\n    use(P)\n', "/p"],
  ["a.py", 'def f():\n    use(P)\n    P = "/p"\n', null],
  ["a.py", 'def f():\n    P = "/p"\n    P = "/q"\n    use(P)\n', null],
  ["a.py", 'def f():\n    P = "/p"\n    P += "/q"\n    use(P)\n', null],
  ["a.py", 'def f(P):\n    P = "/p"\n    use(P)\n', null],
  ["a.py", 'def g():\n    P = "/p"\ndef f():\n    use(P)\n', null],
  ["a.py", 'def f():\n    P, Q = "/a", "/b"\n    use(P)\n', null],
  ["a.py", 'def f():\n    P, Q = "ab"\n    use(P)\n', null],
  ["a.py", 'P = "/m"\nP, Q = pair()\nuse(P)\n', null],
  ["a.py", 'def f():\n    P = "/a" if x else "/b"\n    use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    for P in x:\n        use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    for (a, P) in x: use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    for i, P in x: use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    [q, (r, *P)] = x\n    use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    with x as P:\n        use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    with x as (a, P): use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    y = [use(P) for P in z]\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    [use(P) for k, P in x]\n', null],
  ["a.py", 'P = "/m"\nf = lambda P: use(P)\n', null],
  ["a.py", 'P = "/m"\ng = lambda *P: use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f(P="/d"):\n    use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f(P: str):\n    use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f(P: str = "x"): use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f(*P):\n    use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f(**P): use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f(*P: str): use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f(*, P): use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f(x=P): use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef f(x: P): use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef f():\n    if x:\n        P = "/a"\n    use(P)\n', "/a"],
  ["a.py", 'def f():\n    P = "/a"\n    def g():\n        use(P)\n', "/a"],
  [
    "a.py",
    'def f():\n    P = "/a"\n    def g():\n        nonlocal P\n        P = "/b"\n    g()\n    use(P)\n',
    null,
  ],
  ["a.py", 'def f():\n    P = "/a"\n    def g():\n        use(P)\n    P = "/b"\n    g()\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    P.x = "/a"\n    use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef f():\n    P.x += 1\n    use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef f():\n    d[P] = "/a"\n    use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef f():\n    d[P] += x\n    use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef f():\n    class A:\n        P = "/a"\n    use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef f():\n    try: pass\n    except E as P:\n        use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    if (P := g()):\n        use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    (P := g())\n    use(P)\n', null],
  ["a.py", 'P = "/m"\ndef f():\n    use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef f():\n    global P\n    use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef g():\n    global P\n    print(P)\ndef f():\n    use(P)\n', "/m"],
  ["a.py", 'def f():\n    P = "/a"\n    def g():\n        global P\n        print(P)\n    use(P)\n', "/a"],
  ["a.py", 'P = "/m"\ndef g():\n    global P\n    P = "/z"\nuse(P)\n', null],
  ["a.py", 'P = "/m"\ndef g():\n    global P\n    P = x\ndef f():\n    use(P)\n', null],
  ["a.py", 'def g():\n    global P\n    P = "/z"\n    use(P)\n', null],
  ["a.py", 'P: str = "/m"\ndef f():\n    use(P)\n', "/m"],
  ["a.py", 'P: Final = "/m"\nuse(P)\n', "/m"],
  ["a.py", 'if X:\n    P = "/m"\ndef f():\n    use(P)\n', "/m"],
  ["a.py", 'try:\n    P = "/m"\nexcept E:\n    P = "/m"\nuse(P)\n', "/m"],
  ["a.py", 'P = "/m"\n@r.get(use(P))\ndef f(): pass\n', "/m"],
  ["a.py", 'P = "/m"\n@r.get(use(P))\ndef f(P): pass\n', "/m"],
  ["a.py", 'class A:\n    P = "/a"\n    x = use(P)\n', "/a"],
  ["a.py", 'class A:\n    P = "/a"\n    @r.get(use(P))\n    def f(self): pass\n', "/a"],
  ["a.py", 'class A:\n    P = "/a"\n    def f(self, x=use(P)): pass\n', "/a"],
  ["a.py", 'class A:\n    P = "/a"\n    def f(self):\n        use(P)\n', null],
  ["a.py", 'class A:\n    P = "/a"\n    g = lambda s: use(P)\n', null],
  ["a.py", 'P = "/m"\nclass A:\n    P = "/c"\n    def f(self):\n        use(P)\n', "/m"],
  [
    "a.py",
    'def m():\n    class A:\n        P = "/a"\n        @r.get(use(P))\n        def f(self): pass\n',
    "/a",
  ],
  ["a.py", 'P = "/m"\ndef m():\n    class A:\n        @r.get(use(P))\n        def f(self): pass\n', "/m"],
  ["a.py", 'cfg.P = "/a"\nuse(cfg.P)\n', "/a", "cfg.P"],
  ["a.py", 'cfg.P = "/a"\ndef f():\n    use(cfg.P)\n', "/a", "cfg.P"],
  ["a.py", 'cfg.P = "/a"\ncfg.P, x = f()\nuse(cfg.P)\n', null, "cfg.P"],
];

const otherValues: Value[] = [
  ["a.rs", 'const P: &str = "/m";\nfn f() { use(P); }', "/m"],
  ["a.rs", 'fn f() { const P: &str = "/p"; use(P); }', "/p"],
  ["a.rs", 'const P: &str = "/m";\nfn f() { const P: &str = "/i"; use(P); }', "/i"],
  ["a.rs", 'fn f() { let P = "/p"; use(P); }', null],
  ["a.rs", 'fn g() { const P: &str = "/p"; } fn f() { use(P); }', null],
  ["a.rs", 'const P: &str = "/m";\nfn f() { x(|P| use(P)); }', null],
  ["a.rs", 'const P: &str = "/m";\nfn f(P: &str) { use(P); }', null],
  // With a constant `P` in scope, `Some(P)` matches against it and binds nothing.
  ["a.rs", 'const P: &str = "/m";\nfn f() { if let Some(P) = x { use(P); } }', "/m"],
  ["a.rs", 'fn f() { static mut P: &str = "/m"; use(P); }', "/m"],
  ["a.rs", 'fn f() { { const P: &str = "/i"; } use(P); }', null],
  ["a.rs", 'const P: &str = "/m";\nfn f() { { const P: &str = "/i"; } use(P); }', "/m"],
  ["a.rs", 'fn f() { { const P: &str = "/i"; use(P); } { const P: &str = "/j"; } }', "/i"],
  ["A.cs", 'class A { const string P = "/m"; void F() { use(P); } }', "/m"],
  ["A.cs", 'class A { void F() { const string P = "/p"; use(P); } }', "/p"],
  ["A.cs", 'class A { void F() { string P = "/p"; use(P); } }', null],
  ["A.cs", 'class A { const string P = "/m"; void F() { var P = g(); use(P); } }', null],
  ["A.cs", 'class A { const string P = "/m"; void F() { const int P = 3; use(P); } }', null],
  ["A.cs", 'class A { void F() { const string Z = "/z", P = "/p"; use(P); } }', "/p"],
  ["A.cs", 'class A { void F() { const string P = $"{X}/q"; use(P); } }', null],
  ["A.cs", 'const string P = "/p";\nuse(P);', "/p"],
  ["A.cs", 'class A { void F() { const string P = "/p"; void G() { use(P); } } }', "/p"],
  ["A.java", 'class A { static final String P = "/m"; void f() { String P = "/x"; use(P); } }', null],
  ["A.java", 'class A { static final String P = "/m"; void f() { use(P); } }', "/m"],
  ["A.java", 'class A { static final String P = "/m"; void f() { g(P -> use(P)); } }', null],
  ["A.java", 'class A { static final String P = "/m"; void g(String P) { use(P); } }', null],
];

const clojureValue = (body: string, value: string | null, at = "(use base"): Value => [
  "a.clj",
  `(def base "/b")\n${body}`,
  value,
  "base",
  at,
];
const clojureValues: Value[] = [
  ...[
    "(defn a [base] (use base))",
    '(defn- a "d" {:x [1]} [base] (use base))',
    "(defn a ^String [base] (use base))",
    "(defn a [{:keys [base]}] (use base))",
    "(defn a ([base] (use base)))",
    '(GET "/x" [base] (use base))',
    '(GET "/x" {{base :base} :params} (use base))',
    '(GET "/x" base (use base))',
    "(s/defn a [base] (use base))",
    "(s/defn a :- X [base] (use base))",
    "(defmethod m :k name [base] (use base))",
    "(defmethod m [:a :b] [base] (use base))",
    "(fn ([base] (use base)) ([a b] 1))",
    "(fn named [base] (use base))",
    "(loop [base 1] (use base))",
    "(let [base 1] (use base))",
    "(defmacro m [& base] (use base))",
    "(doseq [x xs :when x :let [base 1]] (use base))",
  ].map((body) => clojureValue(body, null)),
  ...[
    '(context "/x" [] (use base))',
    '(ANY "/x" req (use base))',
    "[[base {:get h}] (use base)]",
    "(deftest t (use base))",
    '(defroutes r (GET "/a" [] (use base)))',
    "(defn b [] [[base {:get h}]] (use base))",
    "(let [x [base]] (use base))",
  ].map((body) => clojureValue(body, "/b")),
  clojureValue('(defn b "doc" {:k 1} [x] (use base))', "/b"),
  clojureValue("(defn c ([x] [base]) ([base y] 1))", "/b", "base]) "),
  clojureValue("(for [y ys :let [z 1]] [base y])", "/b", "base y]"),
];

const valueLimits: Value[] = [
  ["a.py", 'def f():\n    P = Q = "/a"\n    use(P)\n', null],
  ["a.py", 'P, Q = "/a", "/b"\nuse(P)\n', null],
  ["a.py", '(P) = "/a"\nuse(P)\n', null],
  ["a.py", 'class A:\n    P = "/a"\ndef f():\n    use(A.P)\n', null, "A.P"],
  // These bind `P` to something else, and the module's value is still read.
  ["a.py", 'P = "/m"\ndef f():\n    from x import P\n    use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef f():\n    match x:\n        case P: use(P)\n', "/m"],
  ["a.py", 'P = "/m"\ndef f():\n    def P(): pass\n    use(P)\n', "/m"],
  ["A.cs", 'class A { void F() { const string P = "/p" + "/q"; use(P); } }', null],
  ["A.cs", 'class A { const string P = "/m"; void F() { x(P => use(P)); } }', "/m"],
  ...[
    "(letfn [(g [base] (use base))] 1)",
    "(reify P (m [base] (use base)))",
    "(defrecord R [base] P (m [_] (use base)))",
    "(extend-type R P (m [base] (use base)))",
    "(deftype R [base] P (m [_] (use base)))",
    '(context "/x" [base] (use base))',
    "(when-some [base x] (use base))",
    "(if-some [base x] (use base))",
    "(as-> x base (use base))",
    "(dotimes [base 3] (use base))",
    "(try x (catch E base (use base)))",
    '(defendpoint GET "/x" [base] (use base))',
    '(with-redefs [base "x"] (use base))',
    "(go-loop [base 1] (use base))",
  ].map((body) => clojureValue(body, "/b")),
  clojureValue("(let [x (use base) base 1] x)", null),
];

const values = (name: string, rows: Value[]) =>
  describe(name, () => {
    it.each(rows)("%s %j is %j", (path, source, value, constant = "P", at = "use(") => {
      const session = regexSession();
      const parsed = parseCommon(path, source, session);
      const found = parsed?.constant(constant, source.indexOf(at));
      session.runner.close();
      expect(found ?? null).toBe(value);
    });
  });

values("constants", [...pythonValues, ...otherValues, ...clojureValues]);
values("known limits of constants", valueLimits);
