import { afterAll, describe, expect, it } from "vitest";
import { clientsAdapter } from "../adapters/clients.js";
import type { AdapterRunContext } from "../adapters/framework.js";
import type { WorkspaceRecord } from "../types.js";
import { recipeGraph } from "./gate.js";
import { formatPieces } from "./go-requests.js";
import { parseRecipe } from "./load.js";
import { type Graph, indexGraph, makeRepo, pathsFor } from "./testkit.js";

const helperPath = "../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<{ dir: string; cleanup(): Promise<void> }>;
};
const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const GO_MOD = "module example.com/m\n\ngo 1.22\n";

const rule = (
  id: string,
  pattern: unknown,
  emit: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  id,
  language: "go",
  rule: { pattern },
  ...extra,
  emit: { kind: "request", ...emit },
  examples: { match: [], noMatch: [] },
});
const oneArg = (call: string) => ({ context: `func _() { ${call} }`, selector: "call_expression" });
const getRule = rule("get", oneArg("get($URL)"), { method: "=GET", path: "$URL" });

async function sitesOf(
  rules: unknown[],
  files: Record<string, string>,
  helpers: string[] = ["leading-base"],
) {
  const repo = await makeRepo({ "go.mod": GO_MOD, ...files });
  const text = JSON.stringify({ version: 1, helpers, rules });
  const g = await recipeGraph(pathsFor(repo.dir), text);
  return { sites: g.requests ?? [], graph: g, repo };
}
const paths = (s: { paths: unknown[] }[]) => s.map((x) => x.paths);

describe("Go request sites", () => {
  it("a recipe with only request rules gives sites, and no node or edge", async () => {
    const { sites, graph } = await sitesOf([getRule], {
      "a.go": 'package main\n\nfunc load() {\n\tget("/users")\n}\n\nvar top = get("/top")\n',
    });
    expect(sites.map((x) => [x.file, x.line, x.methods, x.paths, x.baseDropped, x.unreadable])).toEqual([
      ["a.go", 4, ["GET"], [["/users"]], false, undefined],
      ["a.go", 7, ["GET"], [["/top"]], false, undefined],
    ]);
    expect(sites[0]?.caller).toContain("load");
    expect(sites[1]?.caller).toContain("#top");
    expect(graph.nodes).toEqual([]);
    expect(graph.edges).toEqual([]);
  });

  it("reads base + path, Sprintf with a leading %s, and other verbs as parameters", async () => {
    const { sites } = await sitesOf([getRule], {
      "a.go": [
        "package main",
        "",
        'import "fmt"',
        "",
        "type C struct{ base string }",
        "",
        'func (c *C) a() { get(c.base + "/x") }',
        'func (c *C) b(id int) { get(fmt.Sprintf("%s/x/%d", c.base, id)) }',
        'func (c *C) d() { id := 4; get(fmt.Sprintf("%s/x/%d", c.base, id)) }',
        'func (c *C) e(name string) { get(fmt.Sprintf("/x/%s/y%%", name)) }',
        'func (c *C) f() { get(os.Getenv("API") + "/x") }',
        "",
      ].join("\n"),
    });
    expect(paths(sites)).toEqual([
      [["/x"]],
      [["/x/", { name: "id", param: true }]],
      [["/x/", { name: "id" }]],
      [["/x/", { name: "name", param: true }, "/y%"]],
      [["/x"]],
    ]);
    expect(sites.map((x) => x.baseDropped)).toEqual([true, true, true, false, true]);
  });

  it("without leading-base a path that does not start with text is unreadable", async () => {
    const { sites } = await sitesOf(
      [getRule],
      { "a.go": 'package main\n\nfunc f(base string) {\n\tget(base + "/x")\n\tget("/y")\n}\n' },
      [],
    );
    expect(sites.map((x) => [x.paths, x.unreadable])).toEqual([
      [[], "path is not text"],
      [[["/y"]], undefined],
    ]);
  });

  it("never reads a wrong path: only a const of this package is text, everything else is a base that is not text", async () => {
    const { sites } = await sitesOf([getRule], {
      "a.go": [
        "package main",
        "",
        'import cfg "example.com/m/cfg"',
        "",
        'const prefix = "/api"',
        'const host = "https://h.example.com"',
        'var mutable = "/mutable"',
        "",
        "func f() {",
        '\tget(prefix + "/a")',
        '\tget(host + "/b")',
        '\tget(mutable + "/c")',
        '\tget(cfg.Base + "/d")',
        '\tget(other + "/e")',
        "}",
        "",
        "func g() {",
        '\tconst prefix = "/local"',
        '\tget(prefix + "/f")',
        "}",
        "",
        "func h(prefix string) {",
        '\tget(prefix + "/g")',
        "}",
        "",
      ].join("\n"),
      "b.go": 'package main\n\nconst other = prefix + "/other"\n',
      "cfg/cfg.go": 'package cfg\n\nconst Base = "/wrong"\n',
    });
    expect(paths(sites)).toEqual([
      [["/api/a"]],
      [["https://h.example.com/b"]],
      [["/c"]],
      [["/d"]],
      [["/api/other/e"]],
      [["/f"]],
      [["/g"]],
    ]);
    expect(sites.map((x) => x.baseDropped)).toEqual([false, false, true, true, false, true, true]);
  });

  it("reads the method from a literal, a net/http constant or a capture, and gives none for a value it cannot read", async () => {
    const m = rule(
      "m",
      { context: "func _() { req($M, $URL) }", selector: "call_expression" },
      {
        method: "$M",
        path: "$URL",
      },
    );
    const { sites } = await sitesOf([m], {
      "a.go": [
        "package main",
        "",
        "func f(verb string) {",
        '\treq("post", "/a")',
        '\treq(http.MethodDelete, "/b")',
        '\treq(verb, "/c")',
        '\treq("get it", "/d")',
        "}",
        "",
      ].join("\n"),
    });
    expect(sites.map((x) => [x.methods, x.unreadable])).toEqual([
      [["POST"], undefined],
      [["DELETE"], undefined],
      [[], "method is not readable"],
      [[], "method is not readable"],
    ]);
  });

  it("a Sprintf it cannot read exactly is unreadable, never a guess", async () => {
    const { sites } = await sitesOf([getRule], {
      "a.go": [
        "package main",
        "",
        'import "fmt"',
        "",
        "func f(a, b string, rest []any) {",
        '\tget(fmt.Sprintf("%[1]s/x", a))',
        '\tget(fmt.Sprintf("%*d/x", 3, 4))',
        '\tget(fmt.Sprintf("%s/x/%s", a))',
        '\tget(fmt.Sprintf("%s/x", rest...))',
        "\tget(fmt.Sprintf(a, b))",
        '\tget(fmt.Sprintf("%s/x", a, b))',
        '\tget(strings.Join([]string{a, "/x"}, ""))',
        "}",
        "",
      ].join("\n"),
    });
    expect(sites.map((x) => x.unreadable)).toEqual(Array(7).fill("path is not text"));
  });

  it("a receiver that fails receiverDecl gives no site, one that passes does, and group 1 is the prefix", async () => {
    const r = rule("client", oneArg("$C.Get($URL)"), {
      method: "=GET",
      path: "$URL",
      receiver: "$C",
      receiverDecl: [
        "\\b{prop}\\s+\\*?http\\.Client\\b",
        String.raw`\b{prop}\s*:?=\s*newClient\("([^"]*)"\)`,
      ],
    });
    const { sites } = await sitesOf([r], {
      "a.go": [
        "package main",
        "",
        'import "net/http"',
        "",
        "type Cache struct{}",
        "",
        "type Svc struct {",
        "\thttp  *http.Client",
        "\tcache *Cache",
        "}",
        "",
        'func (s *Svc) a() { s.http.Get("/a") }',
        'func (s *Svc) b() { s.cache.Get("/b") }',
        'func c(cl *http.Client) { cl.Get("/c") }',
        'func d(cl *Cache) { cl.Get("/d") }',
        'func e() {\n\tcl := newClient("/v1")',
        '\tcl.Get("/e")',
        "}",
        'func f() { http.DefaultClient.Get("/f") }',
        'func g() { unknown.Get("/g") }',
        "",
      ].join("\n"),
    });
    expect(paths(sites)).toEqual([[["/a"]], [["/c"]], [["/v1", "/e"]]]);
  });

  it("two rules on one call give two sites, one per rule", async () => {
    const other = { ...getRule, id: "again", emit: { kind: "request", method: "=PUT", path: "$URL" } };
    const { sites } = await sitesOf([getRule, other], { "a.go": 'package main\n\nfunc f() { get("/x") }\n' });
    expect(sites.map((x) => [x.rule, x.methods, x.order, x.start])).toEqual([
      ["again", ["PUT"], 1, sites[0]?.start],
      ["get", ["GET"], 0, sites[0]?.start],
    ]);
  });

  it("a hostile format string is read in linear time", () => {
    const t = Date.now();
    expect(formatPieces(`%${"0".repeat(200_000)}`)).toBeNull();
    expect(formatPieces(`%${" ".repeat(200_000)}`)).toBeNull();
    expect(formatPieces("%".repeat(100_000))?.length).toBe(1);
    expect(Date.now() - t).toBeLessThan(500);
  });

  it("reads a format: text, verbs, %% and the cases it cannot read", () => {
    expect(formatPieces("%s/x/%d")).toEqual([{ verb: "s" }, "/x/", { verb: "d" }]);
    expect(formatPieces("%-8.3f|%+v|100%%")).toEqual([{ verb: "f" }, "|", { verb: "v" }, "|100%"]);
    expect(formatPieces("%[1]d")).toBeNull();
    expect(formatPieces("%*d")).toBeNull();
    expect(formatPieces("50%")).toBeNull();
  });
});

describe("Go request sites: offsets", () => {
  it("key a site by the call's offset with multi-byte text, CRLF and a BOM before it, three calls on one line", async () => {
    const recipe = {
      version: 1,
      helpers: ["leading-base", "mount-graph", "param-flow", "resolve-names", "const-strings"],
      rules: [
        rule("get", oneArg("$C.Get($URL)"), { method: "=GET", path: "$URL" }),
        {
          id: "handle",
          language: "go",
          uncalled: true,
          rule: { pattern: "$R.HandleFunc($P, $H)" },
          emit: { kind: "endpoint", receiver: "$R", methodInPath: true, path: "$P", handler: "$H" },
          examples: { match: [], noMatch: [] },
        },
      ],
    };
    const client = [
      "\uFEFFpackage main",
      "",
      "// Gr\u00F6\u00DFe \u65E5\u672C\u8A9E \u{1F600} na\u00EFve",
      'import "net/http"',
      "",
      "func f(c *http.Client, base string) {",
      '\tc.Get(base + "/api/a"); c.Get(base + "/api/b"); c.Get("/api/c")',
      "}",
      "",
    ].join("\r\n");
    const server = [
      "package main",
      "",
      'import "net/http"',
      "",
      "func serve(mux *http.ServeMux) {",
      '\tmux.HandleFunc("GET /api/a", h)',
      '\tmux.HandleFunc("GET /api/b", h)',
      "}",
      "func h(w http.ResponseWriter, r *http.Request) {}",
      "",
    ].join("\n");
    const repo = await makeRepo({
      "go.mod": GO_MOD,
      ".codeplumb/recipe.json": JSON.stringify(recipe),
      "a.go": client,
      "s.go": server,
    });
    const g = await recipeGraph(pathsFor(repo.dir), JSON.stringify(recipe));
    const sites = (g.requests ?? []).filter((x) => x.file === "a.go");
    expect(paths(sites)).toEqual([[["/api/a"]], [["/api/b"]], [["/api/c"]]]);
    expect(new Set(sites.map((x) => x.start)).size).toBe(3);
    expect(sites.every((x) => x.line === 7 && x.caller.endsWith("a.go#f"))).toBe(true);
    // Linked: one record per call, though the three share a line.
    const ig = await indexGraph(repo.dir);
    const edges = ig.edges
      .filter((e) => e.kind === "requests")
      .map((e) => [e.dst.split(":").pop(), e.confidence]);
    expect(edges.sort()).toEqual([
      ["GET /api/a", "high"],
      ["GET /api/b", "high"],
    ]);
    expect(ig.nodes.filter((n) => n.kind === "client_call").map((n) => [n.data.reason, n.label])).toEqual([
      ["no_endpoint", "GET /api/c"],
    ]);
  });
});

describe("Go request sites: the fixture", () => {
  const edgesOf = (g: Graph) =>
    g.edges
      .filter((e) => e.kind === "requests")
      .map((e) => [
        e.src.slice(e.src.indexOf("#") + 1),
        e.dst.slice(e.dst.lastIndexOf(":", e.dst.indexOf(" /")) + 1),
        e.confidence,
      ])
      .sort();
  const gapsOf = (g: Graph) =>
    g.nodes
      .filter((n) => n.kind === "client_call")
      .map((n) => [n.data.rule, n.data.reason, n.label])
      .sort();

  it("links the calls of a client to the endpoints of the same module, and records the rest as gaps", async () => {
    const fx = await materializeFixture("go-recipes/client");
    cleanups.push(() => fx.cleanup());
    const g = await indexGraph(fx.dir);
    expect(g.recipeNotes).toEqual([]);
    expect(edgesOf(g)).toEqual([
      ["Client.Create", "POST /api/users", "high"],
      ["Client.List", "GET /api/users", "high"],
      ["Client.Show", "GET /api/users/{id}", "high"],
      ["remove", "DELETE /api/users/{id}", "high"],
    ]);
    expect(gapsOf(g)).toEqual([
      ["recipe", "external_url", "GET https://billing.example.com/api/users"],
      ["recipe", "no_endpoint", "GET /api/missing"],
    ]);
    // `cache.Get(...)` has a receiver that is not an http.Client: no site, no record of any kind.
    expect(g.edges.some((e) => e.kind === "requests" && e.src.endsWith("#Client.Cached"))).toBe(false);
  });
});

describe("Go request rules and the client adapter", () => {
  const ws = (id: string, kind: WorkspaceRecord["kind"], lang?: "go"): WorkspaceRecord => ({
    id,
    name: id,
    dir: id,
    kind,
    frameworks: [],
    deps: [],
    exportsMap: null,
    ...(lang ? { lang } : {}),
  });
  const run = (workspaces: WorkspaceRecord[], files: { path: string; workspaceId: string }[]) => {
    const recipe = parseRecipe(JSON.stringify({ version: 1, helpers: [], rules: [getRule] }));
    return { workspaces, files, recipe } as unknown as AdapterRunContext;
  };

  it("applies to a workspace with Go files the rule covers, and never to a TypeScript package", () => {
    const goWs = ws("ws:r:go", "package", "go");
    const tsWs = ws("ws:r:ts", "package");
    const r = run(
      [goWs, tsWs],
      [
        { path: "svc/a.go", workspaceId: goWs.id },
        { path: "lib/a.ts", workspaceId: tsWs.id },
      ],
    );
    expect(clientsAdapter.appliesTo(goWs, r)).toBe(true);
    expect(clientsAdapter.appliesTo(tsWs, r)).toBe(false);
    expect(clientsAdapter.appliesTo(goWs, run([goWs], [{ path: "svc/a.ts", workspaceId: goWs.id }]))).toBe(
      false,
    );
  });
});
