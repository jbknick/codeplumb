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

describe("one name bound many times in a function", () => {
  const N = 2_000;
  const lines = (line: (i: number) => string): string =>
    Array.from({ length: N }, (_, i) => line(i)).join("\n");
  it.each([
    ["python", "a.py", `def f():\n${lines((i) => `    P = "/p${i}"\n    use(P)`)}\n`],
    ["rust", "a.rs", `fn f() {\n${lines((i) => `let P = "/p${i}"; use(P);`)}\n}\n`],
    ["csharp", "A.cs", `class A { void F() {\n${lines((i) => `{ var P = "/p${i}"; use(P); }`)}\n} }\n`],
  ])("looks up every use quickly: %s", (_language, path, source) => {
    const { parsed, session } = parse(path, source);
    let uses = 0;
    const ms = elapsed(() => {
      for (let at = source.indexOf("use(P"); at >= 0; at = source.indexOf("use(P", at + 1)) {
        parsed.constant("P", at + 4);
        uses++;
      }
    });
    session.runner.close();
    expect(uses).toBe(N);
    expect(ms).toBeLessThan(10_000);
  });
});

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
