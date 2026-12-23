import { describe, expect, it, vi } from "vitest";
import { recipeAdapter } from "../adapters/recipe.js";
import { matchClojure, readClojure, settle } from "./clojure-match.js";
import { matchCommonFiles, parseCommon, regexSession, SETTLE_AT } from "./common.js";
import { recipeGraph, runGate } from "./gate.js";
import { RegexRunner } from "./helpers/bounded-regex.js";
import { runFailure } from "./helpers/text-rules.js";
import { probeSourceFile } from "./probes.js";
import { type ClojureRule, type CommonRecipeRule, CommonRuleSchema, type Recipe } from "./schema.js";
import { indexGraph, makeRepo, pathsFor } from "./testkit.js";

// Limits of the common rules on hostile or unusual input, and what they must not invent.

const rule = (id: string, language: string, pattern: unknown, emit: object, extra: object = {}) => ({
  id,
  language,
  rule: typeof pattern === "string" ? { pattern } : pattern,
  emit,
  examples: { match: [] as string[], noMatch: [] as string[] },
  ...extra,
});
const recipeText = (rules: object[], helpers: string[] = []): string =>
  JSON.stringify({ version: 1, helpers, rules });

async function labelsOf(files: Record<string, string>, rules: object[]): Promise<string[]> {
  const repo = await makeRepo(files);
  const g = await recipeGraph(pathsFor(repo.dir), recipeText(rules));
  return g.nodes.map((n) => n.label).sort();
}

const parse = (path: string, source: string) => {
  const session = regexSession();
  const parsed = parseCommon(path, source, session);
  if (!parsed) throw new Error("not parsed");
  return { parsed, session };
};

const elapsed = (run: () => void): number => {
  const t0 = performance.now();
  run();
  return performance.now() - t0;
};

const fileContext = (path: string, source: string) =>
  ({
    fileId: `file:r:${path}`,
    path,
    source,
    ws: { id: "ws:r:", dir: "", deps: [], frameworks: [] },
    workspaces: [],
    parsed: { imports: [] },
  }) as never;

const CARGO = '[package]\nname = "x"\nversion = "0.1.0"\n';
const PYPROJECT = '[project]\nname = "x"\nversion = "0.1.0"\n';

describe("long concatenations", () => {
  it("indexes a chain of 10,000 terms instead of overflowing the stack", async () => {
    const terms = "+1".repeat(10_000);
    const repo = await makeRepo({
      "pyproject.toml": PYPROJECT,
      "big.py": `q = "SELECT id FROM users"\nx = 1${terms}\n`,
      "ok.py": '@app.get("/h")\ndef h():\n    pass\n',
      ".codeplumb/recipe.json": recipeText(
        [
          rule(
            "get",
            "python",
            { pattern: { context: "@$A.get($P)\ndef f(): pass", selector: "decorator" } },
            { kind: "endpoint", path: "$P" },
          ),
        ],
        ["sql-text"],
      ),
    });
    const g = await indexGraph(repo.dir);
    expect(g.nodes.filter((n) => n.kind === "endpoint").map((n) => n.label)).toEqual(["ALL /h"]);
  }, 30_000);

  it("reads a chain of 2,000 literals once, from its first part", () => {
    const { parsed } = parse("A.java", `class A { String q = "SELECT a FROM t" ${'+ "b"'.repeat(2000)}; }`);
    let strings: { text: string }[] = [];
    // Each literal climbing to the top of its chain took about a minute.
    expect(elapsed(() => (strings = parsed.strings()))).toBeLessThan(5000);
    expect(strings).toHaveLength(1);
    expect(strings[0]?.text).toBe(`SELECT a FROM t${"b".repeat(2000)}`);
  }, 120_000);

  it("keeps the start of a SQL text of 70 parts", () => {
    const { parsed } = parse(
      "A.java",
      `class A { String q = "SELECT a " ${'+ "x "'.repeat(70)}+ "FROM users"; }`,
    );
    expect(parsed.strings()[0]?.text.startsWith("SELECT a ")).toBe(true);
  });
});

describe("Clojure rules that nest", () => {
  const nest = (depth: number): ClojureRule => {
    let r: ClojureRule = { pattern: "zzz" };
    for (let i = 0; i < depth; i++) r = { inside: r };
    return r;
  };

  it("spends the step budget instead of running for seconds", () => {
    const source = `${"(a ".repeat(24)}x${")".repeat(24)}`;
    expect(matchClojure(readClojure(source), nest(24), undefined).error).toBe(
      "the rule takes too many steps on one file",
    );
  }, 60_000);

  it("is refused by the schema past 16 levels, however deep", () => {
    const of = (depth: number) =>
      CommonRuleSchema.safeParse(rule("r", "clojure", nest(depth), { kind: "router" })).success;
    expect(of(15)).toBe(true);
    expect(of(16)).toBe(false);
    expect(of(5000)).toBe(false);
  });
});

describe("regex constraints of a run", () => {
  it("shares one budget over all files", () => {
    const source = Array.from({ length: 3000 }, (_, i) => `(x "${"a".repeat(16)}${i}!")`).join("\n");
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => {
      lines.push(s);
      return true;
    }) as never);
    const runner = new RegexRunner();
    const recipe = {
      version: 1,
      helpers: [],
      rules: [
        rule("bad", "clojure", "(x $P)", { kind: "router" }, { constraints: { P: { regex: "(a+)+$" } } }),
      ],
    } as unknown as Recipe;
    const files = Array.from({ length: 5 }, (_, i) => fileContext(`a${i}.clj`, source));
    const ms = elapsed(() => matchCommonFiles(recipe, files, runner));
    runner.close();
    vi.restoreAllMocks();
    expect(ms).toBeLessThan(2000);
    expect(lines).toEqual(["CodePlumb: recipe rule bad skipped: regex exceeded 100 ms\n"]);
  });

  it("tests an honest rule over many matches inside the budget", () => {
    const recipe = {
      version: 1,
      helpers: [],
      rules: [
        rule(
          "get",
          "clojure",
          "(GET $P)",
          { kind: "endpoint", path: "$P" },
          { constraints: { P: { regex: '^"/' } } },
        ),
      ],
    } as unknown as Recipe;
    const files = Array.from({ length: 500 }, (_, f) =>
      fileContext(`a${f}.clj`, Array.from({ length: 40 }, (_, i) => `(GET "/f${f}/r${i}")`).join("\n")),
    );
    const runner = new RegexRunner();
    const out = matchCommonFiles(recipe, files, runner);
    runner.close();
    expect(out.reduce((n, r) => n + (r.facts?.matches.length ?? 0), 0)).toBe(20_000);
  });

  it("drops only the matches whose text does not match", () => {
    const session = regexSession();
    const matches = ['"/a"', '"b"'].map((text) => ({ rule: { id: "r" }, needs: [{ regex: '^"/', text }] }));
    const r = settle(matches, session);
    session.runner.close();
    expect(r.matches).toEqual([matches[0]]);
  });
});

describe("probes on hostile text", () => {
  it("reads 100,000 spaces after a call name without backtracking", () => {
    const source = `x = 1 # on${" ".repeat(100_000)}\n`;
    const input = {
      ...(fileContext("a.py", source) as object),
      resolver: { resolveSpecifier: () => ({ kind: "none" }) },
    } as never;
    expect(elapsed(() => probeSourceFile(input))).toBeLessThan(2000);
  }, 60_000);
});

describe("constants", () => {
  it("reads a module or class level binding, never a local or a shadowed name", () => {
    const source = `class A {
  static final String TOP = "/top";
  void f() { String path = "/local"; }
  void g(String path) { bus.on(path, h); }
  void k(String TOP) { bus.on(TOP, h); }
  void m() { bus.on(TOP, h); }
}`;
    const { parsed } = parse("A.java", source);
    const at = (text: string) => source.indexOf(text);
    expect(parsed.constant("path", at("bus.on(path"))).toBeUndefined();
    expect(parsed.constant("TOP", at("bus.on(TOP, h); }\n  void m"))).toBeUndefined();
    expect(parsed.constant("TOP", source.lastIndexOf("bus.on(TOP"))).toBe("/top");
  });

  it("does not invent a message or a table name from another function's local", async () => {
    const found = await labelsOf(
      {
        "pyproject.toml": PYPROJECT,
        "a.py": `class S:
    def reg(self, topic):
        bus.subscribe(topic, h)
    def other(self):
        topic = "leaked"
def h(e): pass
`,
      },
      [rule("on", "python", "$B.subscribe($N, $H)", { kind: "message", name: "$N", handler: "$H" })],
    );
    expect(found).toEqual([]);
  });

  it("reads a Clojure def only where no parameter or let has its name", () => {
    const source =
      '(def base "/b")\n(defn f [base] (use base))\n(defn g [] (let [base 1] (use base)))\n(use base)';
    const { parsed } = parse("a.clj", source);
    expect(parsed.constant("base", source.indexOf("(use base)"))).toBeUndefined();
    expect(parsed.constant("base", source.indexOf("(let") + 15)).toBeUndefined();
    expect(parsed.constant("base", source.lastIndexOf("(use base)"))).toBe("/b");
  });
});

describe("files no rule applies to", () => {
  const extract = (path: string, source: string, rules: object[], extra: object) =>
    recipeAdapter.extract?.({
      path,
      source,
      ws: { id: "ws:r:", dir: "", deps: [], frameworks: [] },
      workspaces: [],
      recipe: { recipe: { version: 1, helpers: [], rules, ...extra } },
    } as never);

  it("are neither extracted nor parsed", () => {
    const text = rule("t", "text", { regex: "x" }, { kind: "table", name: "$1" }, { files: ["a.sql"] });
    const sql = { helpers: ["sql-text"], sql: { sqlFiles: ["*.sql"] } };
    for (const path of ["A.java", "a.py", "a.cs", "a.rs", "a.clj"]) {
      expect(extract(path, "x", [text], sql)?.facts).toBeUndefined();
    }
    const recipe = { version: 1, helpers: [], rules: [text] } as unknown as Recipe;
    const runner = new RegexRunner();
    expect(matchCommonFiles(recipe, [fileContext("A.java", "class A {}")], runner)[0]?.facts).toBeUndefined();
    runner.close();
  });
});

describe("Rust attributes", () => {
  it("finds each item of 2,000 attributes without rescanning the file", () => {
    const source = Array.from({ length: 2000 }, (_, i) => `#[get("/a${i}")]\nfn f${i}() {}\n`).join("");
    const { parsed } = parse("a.rs", source);
    const attribute = rule(
      "a",
      "rust",
      { kind: "attribute_item" },
      { kind: "router" },
    ) as unknown as CommonRecipeRule;
    let decls: unknown[] = [];
    // Quadratic in the number of attributes before: about half a minute.
    expect(elapsed(() => (decls = parsed.match(attribute).matches.map((m) => m.decl)))).toBeLessThan(5000);
    expect(decls.filter((d) => d !== null)).toHaveLength(2000);
  }, 120_000);
});

describe("a child written in place", () => {
  it("puts its mount's prefix on what is registered inside it", async () => {
    const rust = await labelsOf(
      {
        "Cargo.toml": CARGO,
        "src/main.rs": `fn app() { Router::new().nest("/inl", Router::new().route("/z", get(zed))); }
fn zed() {}
`,
      },
      [
        rule("nest", "rust", "$R.nest($P, $C)", { kind: "mount", prefix: "$P", child: "$C" }),
        rule("route", "rust", "$R.route($P, get($H))", {
          kind: "endpoint",
          method: "=GET",
          path: "$P",
          handler: "$H",
        }),
      ],
    );
    expect(rust).toEqual(["GET /inl/z"]);
    const python = await labelsOf(
      {
        "pyproject.toml": PYPROJECT,
        "urls.py": 'urlpatterns = [path("shop/", include([path("a/", views.a)]))]\n',
      },
      [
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
      ],
    );
    expect(python).toEqual(["ALL /shop/a"]);
  });

  it("mounts a router handed to a wrapping call", async () => {
    const found = await labelsOf(
      {
        "deps.edn": "{}",
        "src/app.clj": `(ns app)
(defroutes inner (GET "/i" req h))
(defroutes app (context "/w" [] (wrap inner)) (context "/v" [] (wrap (GET "/d" req h))))
`,
      },
      [
        rule("ctx", "clojure", "(context $P $_ $C)", { kind: "mount", prefix: "$P", child: "$C" }),
        rule("get", "clojure", "(GET $P $_ $H)", {
          kind: "endpoint",
          method: "=GET",
          path: "$P",
          handler: "$H",
        }),
      ],
    );
    expect(found).toEqual(["GET /v/d", "GET /w/i"]);
  });
});

describe("a list of class-level prefixes", () => {
  it("gives a path per entry", async () => {
    const found = await labelsOf(
      {
        "pom.xml": "<project/>",
        "A.java": `@RequestMapping({"/v1", "/v2"})
class A {
  @GetMapping({"/a", "/b"})
  String two() { return ""; }
}
`,
      },
      [
        rule(
          "cls",
          "java",
          { pattern: { context: "@RequestMapping($P) class C {}", selector: "annotation" } },
          { kind: "scope", prefix: "$P" },
        ),
        rule(
          "get",
          "java",
          { pattern: { context: "class C { @GetMapping($P) void f() {} }", selector: "annotation" } },
          { kind: "endpoint", method: "=GET", path: "$P" },
        ),
      ],
    );
    expect(found).toEqual(["GET /v1/a", "GET /v1/b", "GET /v2/a", "GET /v2/b"]);
  });
});

describe("Clojure (comment ...)", () => {
  const source = '(comment (GET "/c" req h) (def p "SELECT a FROM t"))\n(GET "/real" req h)\n';

  it("makes nothing in rules", async () => {
    const found = await labelsOf({ "deps.edn": "{}", "src/a.clj": source }, [
      rule("get", "clojure", "(GET $P $_ $H)", {
        kind: "endpoint",
        method: "=GET",
        path: "$P",
        handler: "$H",
      }),
    ]);
    expect(found).toEqual(["GET /real"]);
    expect(
      parse("a.clj", source)
        .parsed.strings()
        .map((s) => s.text),
    ).toEqual(["/real"]);
  });

  it("makes nothing in probes", () => {
    const input = {
      ...(fileContext("a.clj", '(comment (GET "/c" req h))\n') as object),
      resolver: { resolveSpecifier: () => ({ kind: "none" }) },
    } as never;
    expect(probeSourceFile(input)).toEqual([]);
  });
});

describe("gate, drafted rules that pass for something they are not", () => {
  const examples = { match: ["a(b)", "c(d)"], noMatch: ["a", "c"] };
  async function failedOf(files: Record<string, string>, raw: object, http: number[] = []) {
    const repo = await makeRepo(files);
    const probeSites = http.map((line) => ({
      file: Object.keys(files).at(-1) as string,
      line,
      kind: "endpoint",
    }));
    const report = await runGate(pathsFor(repo.dir), recipeText([{ ...raw, examples }]), {
      origin: "model",
      minMatches: 2,
      ...(http.length > 0 ? { probeSites } : {}),
    });
    return report.rules[0]?.failed ?? [];
  }
  const ts = {
    "package.json": '{"name":"a"}',
    "src/a.ts": 'function h() {}\napp.get("/users", h);\napp.get("/orders", h);\n',
  };

  const msg = (language: string, pattern: string, type: string) =>
    rule("m", language, pattern, { kind: "message", name: "$P", type, handler: "$H" });

  it("fails a message rule with an HTTP method as its type, or on calls named after one", async () => {
    expect(await failedOf(ts, msg("typescript", "$A.get($P, $H)", "=GET"), [2, 3])).toContain("scope");
    expect(await failedOf(ts, msg("typescript", "$A.get($P, $H)", "=EVENT"), [2, 3])).toContain("scope");
    expect(await failedOf(ts, msg("typescript", "$A.get($P, $H)", "=GET"))).toContain("scope");
    const mixed = {
      "package.json": '{"name":"a"}',
      "src/a.ts": 'function h() {}\napp.get("/users", h);\napp.post("/orders", h);\nbus.on("x", h);\n',
    };
    expect(await failedOf(mixed, msg("typescript", "$A.$M($P, $H)", "=EVENT"), [2, 3])).toContain("scope");
  }, 60_000);

  it("passes a message rule whose names start with a slash", async () => {
    const chat = {
      "package.json": '{"name":"a"}',
      "src/a.ts": 'function h() {}\napp.command("/ticket", h);\napp.command("/deploy", h);\n',
    };
    const command = msg("typescript", "$A.command($P, $H)", "=COMMAND");
    expect(await failedOf(chat, command, [2, 3])).not.toContain("scope");
    const go = {
      "go.mod": "module a\n",
      "a.go": 'package a\nfunc f(b B) {\n\tb.Handle("/start", h)\n\tb.Handle("/stop", h)\n}\n',
    };
    expect(await failedOf(go, msg("go", "$A.Handle($P, $H)", "=COMMAND"), [3, 4])).not.toContain("scope");
  }, 60_000);

  it("passes names that are not paths", async () => {
    const lsp = {
      "deps.edn": "{}",
      "src/a.clj": '(on "textDocument/hover" h)\n(on :quit h)\n',
    };
    expect(
      await failedOf(lsp, rule("m", "clojure", "(on $N $H)", { kind: "message", name: "$N", handler: "$H" })),
    ).not.toContain("scope");
  }, 30_000);

  it("fails a router rule of a common language that no registration uses", async () => {
    const py = {
      "pyproject.toml": PYPROJECT,
      "a.py": 'app = App()\nx = foo()\ny = bar()\nz = compute(1)\n@app.get("/a")\ndef a(): pass\n',
    };
    const router = rule("r", "python", "$N = $V", { kind: "router", name: "$N" });
    expect(await failedOf(py, router)).toContain("yield");
  }, 30_000);
});

describe("constraint batches", () => {
  it("settles as matches pile up instead of holding every match of the repo", () => {
    const source = Array.from({ length: 400 }, (_, i) => `(GET "/r${i}")`).join("\n");
    const recipe = {
      version: 1,
      helpers: [],
      rules: [
        rule(
          "get",
          "clojure",
          "(GET $P)",
          { kind: "endpoint", path: "$P" },
          { constraints: { P: { regex: '^"/r1' } } },
        ),
      ],
    } as unknown as Recipe;
    const files = Array.from({ length: 30 }, (_, i) => fileContext(`a${i}.clj`, source));
    const pending: number[] = [];
    const runner = new RegexRunner();
    const out = matchCommonFiles(recipe, files, runner, (n) => pending.push(n));
    runner.close();
    expect(pending.length).toBeGreaterThan(1);
    expect(Math.max(...pending)).toBeLessThan(SETTLE_AT + 400);
    expect(pending.reduce((a, b) => a + b, 0)).toBe(12_000);
    // `r1`, `r10` to `r19` and `r100` to `r199`, in every file.
    expect(out.reduce((n, r) => n + (r.facts?.matches.length ?? 0), 0)).toBe(111 * 30);
  });
});

describe("the run's regex budget", () => {
  it("keeps a share for text rules and blames no pattern that never ran", () => {
    const runner = new RegexRunner(100, 450);
    const texts = [`${"a".repeat(30)}!`];
    const runs = [1, 2, 3, 4].map(() => runner.test("(a+)+$", texts));
    const text = runner.run("b(\\d)", "g", "b1 b2");
    const spent = runner.test("x", texts);
    runner.close();
    expect(runs.map((r) => (r.ok ? "ok" : r.reason))).toEqual(["timeout", "timeout", "timeout", "spent"]);
    expect(text.ok && text.matches.length).toBe(2);
    expect(spent.ok).toBe(false);
    if (!spent.ok) expect(runFailure(spent, runner)).toBe("the recipes' regex time for this run was used up");
  });
});

describe("what binds a name in Clojure", () => {
  it("is a parameter vector or a let, not any vector of a function body", () => {
    const source = `(def base "/b")
(defn a [] [[base {:get h}]])
(defn b "doc" {:k 1} [x] (use base))
(defn c ([x] [base]) ([base y] (use base)))
(let [x [base]] [base])
(defmethod m [:k base] [x] [base])
(GET "/x" req [base])
(for [y ys :let [z 1]] [base y])
(fn named [base] (use base))`;
    const { parsed } = parse("a.clj", source);
    const read = (at: string) => parsed.constant("base", source.indexOf(at) + at.indexOf("base"));
    for (const at of [
      "[[base {:get",
      "(use base))\n(defn c",
      "([x] [base",
      "[base])\n(defmethod",
      "[x] [base]",
      "req [base",
      "1]] [base",
    ])
      expect(read(at), at).toBe("/b");
    expect(read("(use base)))\n(let")).toBeUndefined();
    expect(parsed.constant("base", source.lastIndexOf("(use base)"))).toBeUndefined();
  });
});

describe("a constant of the function that uses it", () => {
  const read = (path: string, source: string, name = "P", at = "use(") =>
    parse(path, source).parsed.constant(name, source.indexOf(at));

  it("is read in Rust and C# when declared const", () => {
    expect(read("a.rs", 'fn f() { const P: &str = "/p"; use(P); }')).toBe("/p");
    expect(read("a.rs", 'fn f() { let P = "/p"; use(P); }')).toBeUndefined();
    expect(read("a.rs", 'fn g() { const P: &str = "/p"; } fn f() { use(P); }')).toBeUndefined();
    expect(read("A.cs", 'class A { void F() { const string P = "/p"; use(P); } }')).toBe("/p");
    expect(read("A.cs", 'class A { void F() { string P = "/p"; use(P); } }')).toBeUndefined();
  });

  it("is read in Python when assigned exactly once before the use", () => {
    expect(read("a.py", 'def f():\n    P = "/p"\n    use(P)\n')).toBe("/p");
    expect(read("a.py", 'def f():\n    use(P)\n    P = "/p"\n')).toBeUndefined();
    expect(read("a.py", 'def f():\n    P = "/p"\n    P = "/q"\n    use(P)\n')).toBeUndefined();
    expect(read("a.py", 'def f():\n    P = "/p"\n    P += "/q"\n    use(P)\n')).toBeUndefined();
    expect(read("a.py", 'def f(P):\n    P = "/p"\n    use(P)\n')).toBeUndefined();
    expect(read("a.py", 'def g():\n    P = "/p"\ndef f():\n    use(P)\n')).toBeUndefined();
  });
});

describe("routers handed to a call in a mount", () => {
  const rules = [
    rule("nest", "rust", "$R.nest($P, $C)", { kind: "mount", prefix: "$P", child: "$C" }),
    rule("merge", "rust", "$R.merge($C)", { kind: "mount", child: "$C" }),
    rule("route", "rust", "$R.route($P, get($H))", {
      kind: "endpoint",
      method: "=GET",
      path: "$P",
      handler: "$H",
    }),
  ];
  const routes = async (app: string) =>
    labelsOf(
      {
        "Cargo.toml": CARGO,
        "src/main.rs": `fn admin() -> Router { Router::new().route("/a", get(h)) }
fn shared() -> Router { Router::new().route("/s", get(h)) }
fn app() -> Router { ${app} }
fn h() {}
`,
      },
      rules,
    );

  it("keeps the prefix for one router, or a chain that starts at one", async () => {
    for (const child of ["layer(admin())", "admin().layer(auth)", "admin().with_state(s)"])
      expect(await routes(`Router::new().nest("/x", ${child})`), child).toContain("GET /x/a");
  }, 30_000);

  it("leaves alone a router mounted elsewhere, or one of two", async () => {
    expect(await routes('Router::new().nest("/x", wrap(admin(), shared)).merge(shared())')).toEqual([
      "GET /s",
      "GET /x/a",
    ]);
    expect(await routes('Router::new().nest("/s", shared()).nest("/x", wrap(admin(), shared))')).toEqual([
      "GET /s/s",
      "GET /x/a",
    ]);
    expect(await routes('Router::new().nest("/x", wrap(admin(), shared()))')).toEqual(["GET /a", "GET /s"]);
  }, 30_000);
});
