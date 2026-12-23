import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { recipeAdapter } from "../adapters/recipe.js";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { type ClojureFile, matchClojure, readClojure, settle } from "./clojure-match.js";
import { parseCommon, regexSession, runCommonExamples } from "./common.js";
import { recipeGraph, runGate } from "./gate.js";
import { adoptRecipe, checkRecipeText } from "./index.js";
import { parseRecipe } from "./load.js";
import { type ClojureRule, type CommonRecipeRule, CommonRuleSchema, RuleSchema } from "./schema.js";
import { indexGraph, makeRepo, pathsFor } from "./testkit.js";

const file = (source: string): ClojureFile => readClojure(source);
const found = (
  source: string,
  rule: ClojureRule,
  constraints?: Parameters<typeof matchClojure>[2],
): string[] => {
  const session = regexSession();
  try {
    const f = file(source);
    const r = matchClojure(f, rule, constraints);
    if (r.error) throw new Error(r.error);
    const kept = settle(
      r.matches.map((m) => ({ ...m, rule: { id: "r" } })),
      session,
    );
    return kept.matches.map((m) => source.slice(m.form.s, m.form.e));
  } finally {
    session.runner.close();
  }
};

describe("Clojure patterns", () => {
  const ns =
    "(ns a (:require [jsonrpc.server :as server] [web.core :refer [GET]] [other.server :as other]))\n";

  it("matches a symbol through the file's requires, and no other namespace", () => {
    const rule = { pattern: "(jsonrpc.server/receive-request $N $$$)" };
    expect(
      found(`${ns}(server/receive-request "a") (other/receive-request "b") (receive-request "c")`, rule),
    ).toEqual(['(server/receive-request "a")']);
    // An unqualified pattern symbol takes a qualified code symbol only through `:refer`.
    expect(found(`${ns}(GET "/a") (other/GET "/b")`, { pattern: "(GET $P)" })).toEqual(['(GET "/a")']);
    expect(found(`${ns}(GET "/a")`, { pattern: "(web.core/GET $P)" })).toEqual(['(GET "/a")']);
  });

  it("binds one and several forms, compares repeats, and ignores comments, metadata and commas", () => {
    expect(found('(f ^:a x, ; (f 1 1)\n x) (f 1 2) "(f 3 3)"', { pattern: "(f $A $A)" })).toEqual([
      "(f ^:a x, ; (f 1 1)\n x)",
    ]);
    expect(found("(g 1 2 :k 3) (g :k 3) (g 1)", { pattern: "(g $$$A :k $V)" })).toEqual([
      "(g 1 2 :k 3)",
      "(g :k 3)",
    ]);
    expect(found("[1 2] (1 2) #{1}", { pattern: "[$$$]" })).toEqual(["[1 2]"]);
    expect(found("{:post p :get g} {:put q}", { pattern: "{:get $H}" })).toEqual(["{:post p :get g}"]);
  });

  it("does not look into a quoted form, and walks #() and every reader conditional branch", () => {
    expect(found("'(h 1) (quote (h 2)) #(h %) #?(:clj (h 3) :cljs (h 4))", { pattern: "(h $X)" })).toEqual([
      "#(h %)",
      "(h 3)",
      "(h 4)",
    ]);
  });

  it("applies any, all, not, inside, has and the constraints", () => {
    const src = '(a (b "/x")) (b "y") (b k)';
    expect(found(src, { pattern: "(b $X)", inside: { pattern: "(a $$$)" } })).toEqual(['(b "/x")']);
    expect(found(src, { pattern: "(b $X)", not: { inside: { pattern: "(a $$$)" } } })).toEqual([
      '(b "y")',
      "(b k)",
    ]);
    expect(found(src, { pattern: "(a $$$)", has: { pattern: '"/x"' } })).toEqual(['(a (b "/x"))']);
    expect(found(src, { any: [{ pattern: "(b k)" }, { pattern: '(b "y")' }] })).toEqual(['(b "y")', "(b k)"]);
    expect(found(src, { pattern: "(b $X)" }, { X: { kind: "str", regex: '^"/' } })).toEqual(['(b "/x")']);
    expect(found(src, { pattern: "(b $X)" }, { X: { kind: "sym" } })).toEqual(["(b k)"]);
  });

  it("gives up a regex that runs out of its budget, and a rule that takes too many steps", () => {
    const session = regexSession();
    try {
      const f = file(`(b "${"a".repeat(40)}!")`);
      const r = matchClojure(f, { pattern: "(b $X)" }, { X: { regex: '^"(a+)+$' } });
      const settled = settle(
        r.matches.map((m) => ({ ...m, rule: { id: "r" } })),
        session,
      );
      expect(settled.matches).toEqual([]);
      expect(settled.failed.get("r")).toMatch(/^regex exceeded/);
      const deep = file(`(${"x ".repeat(3000)})`);
      expect(matchClojure(deep, { pattern: "x", inside: { has: { pattern: "y" } } }, undefined).error).toBe(
        "the rule takes too many steps on one file",
      );
    } finally {
      session.runner.close();
    }
  }, 30_000);

  it("rejects an unknown key and a pattern that is not one form", () => {
    const rule = {
      id: "r",
      language: "clojure",
      rule: { pattern: "(f)", stopBy: "end" },
      emit: { kind: "router" },
      examples: { match: [], noMatch: [] },
    };
    expect(CommonRuleSchema.safeParse(rule).success).toBe(false);
    expect(RuleSchema.safeParse({ ...rule, rule: { pattern: "(f)" } }).success).toBe(true);
    const r = runCommonExamples({
      ...rule,
      rule: { pattern: "(f) (g)" },
      examples: { match: ["(f)"], noMatch: [] },
    } as CommonRecipeRule);
    expect(r.error).toBe("a pattern must be one complete form");
  });
});

const rule = (id: string, language: string, pattern: unknown, emit: object, extra: object = {}) => ({
  id,
  language,
  rule: typeof pattern === "string" ? { pattern } : pattern,
  emit,
  examples: { match: [], noMatch: [] },
  ...extra,
});
const recipeText = (rules: object[], helpers: string[] = []): string =>
  JSON.stringify({ version: 1, helpers, rules });

/** The labels of what the recipe adapter makes of these files with these rules, approved or not. */
async function labelsOf(files: Record<string, string>, rules: object[]): Promise<string[]> {
  const repo = await makeRepo(files);
  const g = await recipeGraph(pathsFor(repo.dir), recipeText(rules));
  return g.nodes.map((n) => n.label).sort();
}

const route = rule("route", "rust", "$R.route($P, $H)", {
  kind: "endpoint",
  method: "=GET",
  path: "$P",
  handler: "$H",
});

describe("common rules, what they leave out", () => {
  it("skips a registration on a receiver that is not a known router, and text in comments and strings", async () => {
    const found = await labelsOf(
      {
        "Cargo.toml": '[package]\nname = "x"\nversion = "0.1.0"\n',
        "src/main.rs": `fn app() {
    let r = Router::new();
    r.route("/known", h);
    other.route("/unknown", h);
    // r.route("/comment", h);
    let s = "r.route(\\"/string\\", h)";
}
fn h() {}
`,
      },
      [
        rule("router", "rust", "let $N = Router::new();", { kind: "router", name: "$N" }),
        { ...route, emit: { ...route.emit, receiver: "$R" } },
      ],
    );
    expect(found).toEqual(["GET /known"]);
  });

  it("writes a piece it cannot read as {name}", async () => {
    const found = await labelsOf(
      {
        "Cargo.toml": '[package]\nname = "x"\nversion = "0.1.0"\n',
        "src/main.rs": `const BASE: &str = "/base";
fn app(prefix: &str) {
    r.route(BASE, h);
    r.route(prefix, h);
}
fn h() {}
`,
      },
      [route],
    );
    expect(found).toEqual(["GET /base", "GET /{prefix}"]);
  });
});

describe("test files of the new languages", () => {
  it("give no endpoint and no table", async () => {
    const source =
      'import web\n\napp = web.App()\n\n@app.get("/x")\ndef x():\n    return db.run("SELECT id FROM users")\n';
    const { dir } = await makeRepo({
      "pyproject.toml": '[project]\nname = "x"\nversion = "0.1.0"\n',
      "app/main.py": source.replace("/x", "/real"),
      "app/test_main.py": source.replace("users", "test_rows"),
      "tests/helpers.py": source.replace("users", "test_rows"),
      ".codeplumb/recipe.json": JSON.stringify({
        version: 1,
        helpers: ["sql-text"],
        rules: [
          {
            id: "get",
            language: "python",
            rule: {
              pattern: { context: "@$A.get($P)\ndef f(): pass", selector: "decorator" },
            },
            emit: { kind: "endpoint", path: "$P", method: "=GET" },
            examples: { match: [], noMatch: [] },
          },
          {
            id: "tables",
            language: "text",
            files: ["schema.sql"],
            rule: { regex: "CREATE TABLE (\\w+)" },
            emit: { kind: "table", name: "$1" },
            examples: { match: [], noMatch: [] },
          },
        ],
      }),
      "schema.sql": "CREATE TABLE users (id int);\nCREATE TABLE test_rows (id int);\n",
    });
    const g = await indexGraph(dir);
    expect(g.nodes.filter((n) => n.kind === "endpoint").map((n) => n.label)).toEqual(["GET /real"]);
    expect(g.edges.filter((e) => e.kind === "reads").map((e) => e.dst.split(":").pop())).toEqual(["users"]);
  });
});

describe("message emit in TypeScript and Go", () => {
  const message = (language: string, pattern: string) =>
    rule("on", language, pattern, { kind: "message", name: "$N", type: "=event", handler: "$H" });

  it("keeps the name as written and links the handler; an unreadable name makes nothing", async () => {
    const ts = await labelsOf(
      {
        "package.json": '{"name":"a"}',
        "src/a.ts": `import { NAME } from "./names.js";
function onA() {}
bus.on("a/b.c", onA);
bus.on(NAME, onA);
bus.on(dynamic(), onA);
`,
        "src/names.ts": 'export const NAME = "shared";\n',
      },
      [message("typescript", "bus.on($N, $H)")],
    );
    expect(ts).toEqual(["EVENT a/b.c", "EVENT shared"]);
    const go = await labelsOf(
      {
        "go.mod": "module example.com/a\n\ngo 1.22\n",
        "main.go": `package main

const topic = "orders.created"

func main() {
	bus.On(topic, handle)
	bus.On(name(), handle)
}

func handle() {}
`,
      },
      [message("go", "bus.On($N, $H)")],
    );
    expect(go).toEqual(["EVENT orders.created"]);
  });
});

const CARGO = '[package]\nname = "x"\nversion = "0.1.0"\n';
const CHAIN = `fn app() -> Router {
    Router::new()
        .route("/a", a)
        .route("/b", b)
}
fn a() {}
fn b() {}
fn api() {}
`;

describe("the line of a chained call", () => {
  it("is the line of the called name, for the node and for the gate's site", async () => {
    const repo = await makeRepo({ "Cargo.toml": CARGO, "src/main.rs": CHAIN });
    const paths = pathsFor(repo.dir);
    const text = recipeText([route]);
    const sites = new Map();
    checkRecipeText(paths, text, sites);
    expect(
      sites
        .get("route")
        .map((s: { line: number }) => s.line)
        .sort(),
    ).toEqual([3, 4]);
    await adoptText(repo.dir, paths, text);
    await indexRepo(paths, { layer: "main", adapters: [recipeAdapter] });
    const store = openStore(paths.dbPath);
    try {
      expect(
        store
          .effectiveAdapterNodes()
          .filter((n) => n.kind === "endpoint")
          .map((n) => `${n.label}:${n.data.line}`)
          .sort(),
      ).toEqual(["GET /a:3", "GET /b:4"]);
    } finally {
      store.close();
    }
  });
});

/** Writes the recipe and adopts it as a human's. */
async function adoptText(dir: string, paths: ReturnType<typeof pathsFor>, text: string): Promise<void> {
  mkdirSync(join(dir, ".codeplumb"), { recursive: true });
  const withExamples = JSON.parse(text) as { rules: { examples: unknown }[] };
  for (const r of withExamples.rules) r.examples = { match: ['r.route("/x", h);'], noMatch: ["r.other();"] };
  writeFileSync(join(dir, ".codeplumb/recipe.json"), JSON.stringify(withExamples));
  const adopted = await adoptRecipe(paths);
  expect(adopted.errors).toEqual([]);
  expect(adopted.report.rules.filter((r) => !r.passed)).toEqual([]);
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync(
    "git",
    ["-c", "user.name=a", "-c", "user.email=a@example.invalid", "commit", "-qm", "recipe"],
    { cwd: dir },
  );
}

describe("gate", () => {
  const files = {
    "Cargo.toml": CARGO,
    "src/main.rs": `fn app() -> Router {
    Router::new().nest("/api", api())
}
fn api() -> Router {
    Router::new().route("/a", a)
}
fn other() {
    x.nest("/nothing", missing());
}
fn a() {}
`,
  };
  const nest = (id: string, pattern: string) =>
    rule(id, "rust", pattern, { kind: "mount", prefix: "$P", child: "$C" });
  const examples = { match: ['r.nest("/a", b())'], noMatch: ["r.route(x, y)"] };

  it("counts a mount or a scope by the nodes whose path it is part of", async () => {
    const repo = await makeRepo(files);
    const paths = pathsFor(repo.dir);
    const scope = (id: string, pattern: string) =>
      rule(id, "rust", pattern, { kind: "scope", prefix: "=/s" }, { examples: { match: [], noMatch: [] } });
    const report = async (rules: object[]) =>
      (await runGate(paths, recipeText(rules), { origin: "human", minMatches: 1 })).rules.map((r) => [
        r.id,
        r.emits,
        r.failed.includes("yield"),
      ]);
    expect(await report([{ ...nest("used", "Router::new().nest($P, $C)"), examples }, route])).toEqual([
      ["used", 1, false],
      ["route", 1, false],
    ]);
    expect(await report([{ ...nest("unused", "x.nest($P, $C)"), examples }, route])).toEqual([
      ["unused", 0, true],
      ["route", 1, false],
    ]);
    const scopes = [scope("around", "fn api() -> Router { $$$ }"), scope("nowhere", "fn other() { $$$ }")];
    expect(await report([...scopes, route])).toEqual([
      ["around", 1, false],
      ["nowhere", 0, true],
      ["route", 1, false],
    ]);
  });

  it("does not ask a message rule for probe sites a language does not have", async () => {
    const repo = await makeRepo({
      "Cargo.toml": CARGO,
      "src/main.rs": 'fn app() {\n    bus.on("a", a);\n}\nfn a() {}\n',
    });
    const paths = pathsFor(repo.dir);
    const on = rule(
      "on",
      "rust",
      "$B.on($N, $H)",
      { kind: "message", name: "$N", handler: "$H" },
      {
        examples: { match: ['bus.on("x", f);'], noMatch: ["bus.off();"] },
      },
    );
    const failed = async (probeSites: { file: string; line: number; kind: string }[]) =>
      (await runGate(paths, recipeText([on]), { origin: "human", minMatches: 1, probeSites })).rules[0]
        ?.failed;
    expect(await failed([{ file: "src/main.rs", line: 1, kind: "endpoint" }])).toEqual([]);
    // With a message probe site, a rule that matches outside every one of them fails.
    expect(await failed([{ file: "src/main.rs", line: 4, kind: "message" }])).toEqual(["scope"]);
  });
});

describe("a missing grammar", () => {
  it("is reported by check, matches nothing, and is not drift", async () => {
    const grammar = await import("../lang/engine/grammar.js");
    const spy = vi.spyOn(grammar, "grammarAvailable").mockReturnValue(false);
    try {
      const session = regexSession();
      expect(parseCommon("a.rs", "fn f() {}", session)).toBeNull();
      session.runner.close();
      const r = { ...route, examples: { match: ['r.route("/x", h);'], noMatch: [] } };
      expect(runCommonExamples(r as unknown as CommonRecipeRule).error).toBe(
        "the rust grammar is not available on this platform",
      );
      expect(parseRecipe(recipeText([r])).errors).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("client calls", () => {
  it("never match a message handler, whatever its name looks like", async () => {
    const repo = await makeRepo({
      "package.json": '{"name":"a","dependencies":{"react":"19.0.0","next":"16.0.0"}}',
      "src/a.ts": 'function onA() {}\nbus.on("/api/a", onA);\n',
      "src/client.ts": 'export function call() {\n  return fetch("/api/a");\n}\n',
    });
    const paths = pathsFor(repo.dir);
    const on = rule("on", "typescript", "bus.on($N, $H)", {
      kind: "message",
      name: "$N",
      type: "=get",
      handler: "$H",
    });
    mkdirSync(join(repo.dir, ".codeplumb"), { recursive: true });
    const text = recipeText([{ ...on, examples: { match: ['bus.on("x", f);'], noMatch: ["bus.off();"] } }]);
    writeFileSync(join(repo.dir, ".codeplumb/recipe.json"), text);
    expect((await adoptRecipe(paths)).adopted).toEqual(["on"]);
    execFileSync("git", ["add", "-A"], { cwd: repo.dir });
    execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.invalid", "commit", "-qm", "r"], {
      cwd: repo.dir,
    });
    const g = await indexGraph(repo.dir);
    expect(g.nodes.filter((n) => n.kind === "endpoint").map((n) => n.label)).toEqual(["GET /api/a"]);
    expect(g.edges.filter((e) => e.kind === "requests")).toEqual([]);
  });
});
