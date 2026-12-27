import { afterAll, describe, expect, it, vi } from "vitest";
import { clientsAdapter } from "../adapters/clients.js";
import type { AdapterRunContext } from "../adapters/framework.js";
import { expectProportional } from "../testing/ratio.js";
import type { WorkspaceRecord } from "../types.js";
import { recipeGraph } from "./gate.js";
import { formatPieces } from "./go-requests.js";
import { parseRecipe } from "./load.js";
import { type Graph, indexGraph, makeRepo, pathsFor } from "./testkit.js";

// The recipe's regexes run under a wall-clock budget (100 ms a job, 400 ms a run) that drops sites on a busy machine.
// No test here is about that budget, so the runner gets one that a busy machine does not reach.
vi.mock("./helpers/bounded-regex.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./helpers/bounded-regex.js")>();
  return {
    ...real,
    RegexRunner: class extends real.RegexRunner {
      constructor() {
        super(60_000, 600_000);
      }
    },
  };
});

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

  it("joins the receiver's prefix with one slash at the seam", async () => {
    const get = (name: string) =>
      rule(name, oneArg(`$R.${name}($URL)`), {
        method: "=GET",
        path: "$URL",
        receiver: "$R",
        receiverDecl: ['NewClient\\("([^"]*)"\\)'],
      });
    const { sites } = await sitesOf([get("Get")], {
      "a.go": [
        "package main",
        "func load() {",
        '\ta := NewClient("/api")',
        '\tb := NewClient("/api/")',
        '\ta.Get("users")',
        '\tb.Get("/users")',
        "}",
        "",
      ].join("\n"),
    });
    expect(paths(sites)).toEqual([[["/api/", "users"]], [["/api/users"]]]);
  });

  it("two rules on one call give two sites, one per rule", async () => {
    const other = { ...getRule, id: "again", emit: { kind: "request", method: "=PUT", path: "$URL" } };
    const { sites } = await sitesOf([getRule, other], { "a.go": 'package main\n\nfunc f() { get("/x") }\n' });
    expect(sites.map((x) => [x.rule, x.methods, x.order, x.start])).toEqual([
      ["again", ["PUT"], 1, sites[0]?.start],
      ["get", ["GET"], 0, sites[0]?.start],
    ]);
  });

  it("a hostile format string is read in linear time", { timeout: 120_000, retry: 2 }, () => {
    const shapes = [
      (n: number) => `%${"0".repeat(n)}`,
      (n: number) => `%${" ".repeat(n)}`,
      (n: number) => "%".repeat(n),
    ];
    expect(formatPieces(shapes[0]?.(200_000) as string)).toBeNull();
    expect(formatPieces(shapes[1]?.(200_000) as string)).toBeNull();
    expect(formatPieces(shapes[2]?.(100_000) as string)?.length).toBe(1);
    for (const shape of shapes)
      expectProportional(
        () => formatPieces(shape(25_000)),
        () => formatPieces(shape(200_000)),
        8,
      );
  });

  it("reads a format: text, verbs, %% and the cases it cannot read", () => {
    expect(formatPieces("%s/x/%d")).toEqual([{ verb: "s" }, "/x/", { verb: "d" }]);
    expect(formatPieces("%-8.3f|%+v|100%%")).toEqual([
      { verb: "f", flagged: true },
      "|",
      { verb: "v", flagged: true },
      "|100%",
    ]);
    expect(formatPieces("%5s/%.2s/%s")).toEqual([
      { verb: "s", flagged: true },
      "/",
      { verb: "s", flagged: true },
      "/",
      { verb: "s" },
    ]);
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

const SHADOW_FILE = [
  "package main",
  "",
  "import (",
  '\t"fmt"',
  '\t"net/http"',
  ")",
  "",
  'const Base = "/pkg"',
  "",
  "type S string",
  "",
  "func sw(v int) {",
  "\tswitch v {",
  "\tcase 1:",
  '\t\tBase := "/s"',
  '\t\tget(Base + "/1")',
  "\t}",
  "}",
  "func ifInit() {",
  '\tif Base := f(); Base != "" {',
  '\t\tget(Base + "/2")',
  "\t}",
  "}",
  "func rng(xs []string) {",
  "\tfor _, Base := range xs {",
  '\t\tget(Base + "/3")',
  "\t}",
  "}",
  "func res() (Base string) {",
  '\tget(Base + "/4")',
  "\treturn",
  "}",
  "func sel(ch chan int) {",
  "\tselect {",
  "\tdefault:",
  '\t\tconst Base = "/x"',
  '\t\tget(Base + "/5")',
  "\t}",
  "}",
  'func (Base S) recv() { get(string(Base) + "/6") }',
  'func (Base S) recv2() { get(Base + "/6b") }',
  "func nestedVar(ok bool) {",
  "\tif ok {",
  "\t\tvar Base = f()",
  "\t\t_ = Base",
  "\t}",
  '\tget(Base + "/7")',
  "}",
  "func nestedConst(ok bool) {",
  "\tif ok {",
  '\t\tconst Base = "/n"',
  "\t}",
  '\tget(Base + "/8")',
  "}",
  "func tsw(v any) {",
  "\tswitch Base := v.(type) {",
  "\tcase string:",
  '\t\tget(Base + "/9")',
  "\t}",
  "}",
  "func lit() {",
  '\tg := func(Base string) { get(Base + "/10") }',
  "\t_ = g",
  "}",
  "func litResult() {",
  '\tg := func() (Base string) { get(Base + "/11"); return }',
  "\t_ = g",
  "}",
  "func litOuter() {",
  "\tg := func(Base string) {}",
  "\t_ = g",
  '\tget(Base + "/12")',
  "}",
  "func label() {",
  "Base:",
  "\tfor {",
  "\t\tbreak Base",
  "\t}",
  '\tget(Base + "/13")',
  "}",
  "func sprintf() {",
  '\tget(fmt.Sprintf("%s/14", Base))',
  "}",
  "var _ = http.MethodGet",
  "",
].join("\n");

describe("Go request sites: a local name shadows a package constant", () => {
  it("reads a package constant only when the enclosing function declares no name like it", async () => {
    const { sites } = await sitesOf([getRule], { "a.go": SHADOW_FILE });
    const byTag = new Map(
      sites.map((x) => [JSON.stringify(x.paths).match(/\/(\d+b?)"/)?.[1] ?? "?", x] as const),
    );
    const dropped = (tag: string) => {
      const x = byTag.get(tag);
      return [x?.paths, x?.baseDropped];
    };
    expect(dropped("1")).toEqual([[["/1"]], true]);
    expect(dropped("2")).toEqual([[["/2"]], true]);
    expect(dropped("3")).toEqual([[["/3"]], true]);
    expect(dropped("4")).toEqual([[["/4"]], true]);
    expect(dropped("5")).toEqual([[["/5"]], true]);
    expect(dropped("6b")).toEqual([[["/6b"]], true]);
    expect(dropped("7")).toEqual([[["/7"]], true]);
    expect(dropped("8")).toEqual([[["/8"]], true]);
    expect(dropped("9")).toEqual([[["/9"]], true]);
    expect(dropped("10")).toEqual([[["/10"]], true]);
    expect(dropped("11")).toEqual([[["/11"]], true]);
    expect(dropped("12")).toEqual([[["/12"]], true]);
    // A label is not a value: the constant is still read. So is the one in a function that declares nothing like it.
    expect(dropped("13")).toEqual([[["/pkg/13"]], false]);
    expect(dropped("14")).toEqual([[["/pkg/14"]], false]);
  });

  it("a method receiver, and a call that is not a plain name, are not read as the constant", async () => {
    const { sites } = await sitesOf([getRule], { "a.go": SHADOW_FILE });
    // `string(Base) + "/6"` is a call: its first part is not text, so it is dropped as a base.
    const six = sites.find((x) => JSON.stringify(x.paths) === '[["/6"]]');
    expect(six?.baseDropped).toBe(true);
  });

  it("a closure-local name fails receiverDecl instead of passing on the outer parameter's declaration", async () => {
    const r = rule("client", oneArg("$C.Get($URL)"), {
      method: "=GET",
      path: "$URL",
      receiver: "$C",
      receiverDecl: ["\\b{prop}\\s+\\*?http\\.Client\\b"],
    });
    const { sites } = await sitesOf([r], {
      "a.go": [
        "package main",
        "",
        'import "net/http"',
        "",
        "type Cache struct{}",
        "",
        "func f(c *http.Client) {",
        "\tg := func() {",
        "\t\tc := newCache()",
        '\t\tc.Get("/inner")',
        "\t}",
        "\t_ = g",
        '\tc.Get("/outer")',
        "}",
        "",
      ].join("\n"),
    });
    expect(paths(sites)).toEqual([[["/outer"]]]);
  });
});

describe("Go request sites: more than one file declares a constant", () => {
  it("a name declared by two files of the directory (build tags) is not text", async () => {
    const { sites } = await sitesOf([getRule], {
      "t_linux.go": '//go:build linux\n\npackage main\n\nconst Tag = "/linux"\n',
      "t_windows.go": '//go:build windows\n\npackage main\n\nconst Tag = "/windows"\n',
      "u.go": 'package main\n\nconst One = "/one"\n\nfunc f() {\n\tget(Tag + "/t")\n\tget(One + "/u")\n}\n',
    });
    expect(paths(sites)).toEqual([[["/t"]], [["/one/u"]]]);
    expect(sites.map((x) => x.baseDropped)).toEqual([true, false]);
  });
});

describe("Go request sites: Sprintf flags and string escapes", () => {
  it("reads a bare %s and %v as text, and an argument with flags, width or precision as a value", async () => {
    const { sites } = await sitesOf([getRule], {
      "a.go": [
        "package main",
        "",
        'import "fmt"',
        "",
        'const Base = "/pkg"',
        "",
        "func f() {",
        '\tget(fmt.Sprintf("%s/a", Base))',
        '\tget(fmt.Sprintf("%v/b", Base))',
        '\tget(fmt.Sprintf("%5s/x", Base))',
        '\tget(fmt.Sprintf("%.2s/y", Base))',
        '\tget(fmt.Sprintf("%-s/z", Base))',
        '\tget(fmt.Sprintf("/w/%5s", Base))',
        "}",
        "",
      ].join("\n"),
    });
    expect(paths(sites)).toEqual([
      [["/pkg/a"]],
      [["/pkg/b"]],
      [["/x"]],
      [["/y"]],
      [["/z"]],
      [["/w/", { name: "Base" }]],
    ]);
    expect(sites.map((x) => x.baseDropped)).toEqual([false, false, true, true, true, false]);
  });

  it("a constant with no value repeats the string of the one before it", async () => {
    const { sites } = await sitesOf(
      [getRule],
      {
        "a.go": [
          "package main",
          "",
          "const (",
          '	X = "/grp"',
          "	Y",
          "	Z = iota",
          "	W",
          ")",
          "",
          "func f() {",
          '	get(Y + "/r")',
          '	get(W + "/q")',
          "}",
          "",
        ].join("\n"),
      },
      [],
    );
    expect(paths(sites)).toEqual([[["/grp/r"]], []]); // `W` follows `Z = iota`: not a plain string, so it is not read
  });

  it("decodes \\x, \\u, \\U and octal escapes, and makes bytes that are not UTF-8 unreadable", async () => {
    const { sites } = await sitesOf(
      [getRule],
      {
        "a.go": [
          "package main",
          "",
          "func f() {",
          '\tget("\\x2fhex")',
          '\tget("\\u002fu")',
          '\tget("\\U0000002fU")',
          '\tget("\\057oct")',
          '\tget("/t\\ta")',
          '\tget("\\xff/bad")',
          "}",
          "",
        ].join("\n"),
      },
      [],
    );
    expect(paths(sites)).toEqual([[["/hex"]], [["/u"]], [["/U"]], [["/oct"]], [["/t\ta"]], []]);
    expect(sites[5]?.unreadable).toBe("path is not text");
  });
});

describe("Go request sites: time", () => {
  const recvRule = rule("client", oneArg("$C.Get($URL)"), {
    method: "=GET",
    path: "$URL",
    receiver: "$C",
    receiverDecl: ["\\b{prop}\\s+\\*?http\\.Client\\b"],
  });
  const head = ["package main", "", 'import "net/http"', "", "type S struct{ http *http.Client }", ""];
  const shapes: Record<string, { rules: unknown[]; src: (n: number) => string }> = {
    "identifier calls in one function": {
      rules: [getRule],
      src: (n) =>
        [
          "package main",
          "",
          'const Base = "/pkg"',
          "",
          "func f() {",
          ...Array.from({ length: n }, (_, i) => `\tget(Base + "/x${i}")`),
          "}",
          "",
        ].join("\n"),
    },
    "one-line functions": {
      rules: [getRule],
      src: (n) =>
        [
          "package main",
          "",
          'const Base = "/pkg"',
          "",
          ...Array.from({ length: n }, (_, i) => `func f${i}() { get(Base + "/y${i}") }`),
          "",
        ].join("\n"),
    },
    "receiver calls in one method": {
      rules: [recvRule],
      src: (n) =>
        [
          ...head,
          "func (s *S) f() {",
          ...Array.from({ length: n }, (_, i) => `\ts.http.Get("/z${i}")`),
          "}",
          "",
        ].join("\n"),
    },
    "one-line methods with receiver calls": {
      rules: [recvRule],
      src: (n) =>
        [
          ...head,
          ...Array.from({ length: n }, (_, i) => `func (s *S) m${i}() { s.http.Get("/w${i}") }`),
          "",
        ].join("\n"),
    },
  };

  // The time of a run is compared with the time of one four times the size, not with a clock: a run that costs
  // O(n^2) takes about 16 times as long, and a slow or busy machine slows both runs alike. Linear code measures
  // a ratio near 3, so the bound of 12 times (plus 500 ms) leaves room for a noisy machine and still sits under
  // the 16 times of a quadratic run. A single sample can still be hit by a pause (garbage collection, another
  // process taking the CPU), so the test is retried twice; a real quadratic run fails every attempt.
  it("four times the sites take far less than sixteen times as long, in every shape", {
    timeout: 120_000,
    retry: 2,
  }, async () => {
    const once = async (rules: unknown[], src: string, n: number): Promise<number> => {
      const t = performance.now();
      const { sites } = await sitesOf(rules, { "a.go": src });
      const ms = performance.now() - t;
      expect(sites.length).toBe(n);
      return ms;
    };
    for (const [name, shape] of Object.entries(shapes)) {
      const n = 500;
      await sitesOf(shape.rules, { "a.go": shape.src(50) }); // warm-up
      // The two sizes are timed in turns, so a load that comes and goes slows both alike; the best of each is kept.
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let k = 0; k < 3; k++) {
        small = Math.min(small, await once(shape.rules, shape.src(n), n));
        large = Math.min(large, await once(shape.rules, shape.src(4 * n), 4 * n));
      }
      if (process.env.GO_TIME_LOG)
        console.log(name, Math.round(small), Math.round(large), (large / small).toFixed(2));
      expect(large, `${name}: ${Math.round(small)} ms, then ${Math.round(large)} ms`).toBeLessThan(
        12 * small + 500,
      );
    }
  });

  it("a receiver read from a struct field is the same with one site and with many", async () => {
    const { sites } = await sitesOf([recvRule], {
      "a.go": shapes["one-line methods with receiver calls"]?.src(3) ?? "",
    });
    expect(paths(sites)).toEqual([[["/w0"]], [["/w1"]], [["/w2"]]]);
  });
});
