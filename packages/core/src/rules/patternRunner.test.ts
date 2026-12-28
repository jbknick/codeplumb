import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegexRunner } from "../recipe/helpers/bounded-regex.js";
import { detectSuppressions } from "../suppress/detect.js";
import { backtestForbid } from "./backtest.js";
import { checkForbidExamples, ForbidRunner, forbidFindings, forbidUses } from "./forbid.js";
import { loadRules, rulesPath, writeRules } from "./load.js";
import { PatternRunner, patternGrammar } from "./patternRunner.js";
import { type ForbidRule, type PatternLang, RulesSchema } from "./schema.js";

const file = (forbid: object[], version = 2) => ({ version, forbid });
const raw = (lang: PatternLang, rule: object, bad: string, good: string) => ({
  id: `no-${lang}`,
  files: ["**"],
  pattern: { lang, rule, examples: { bad: [bad], good: [good] } },
  message: "m",
});
const parse = (r: object): ForbidRule => RulesSchema.parse(file([r])).forbid[0] as ForbidRule;

const CASES: {
  lang: PatternLang;
  ext: string;
  pattern: string;
  bad: string;
  good: string;
  comment: string;
  string: string;
}[] = [
  {
    lang: "ts",
    ext: "ts",
    pattern: "eval($A)",
    bad: "eval(x);",
    good: "evaluate(x);",
    comment: "// eval(x);",
    string: 'const s = "eval(x)";',
  },
  {
    lang: "tsx",
    ext: "tsx",
    pattern: "eval($A)",
    bad: "const a = <p>{eval(x)}</p>;",
    good: "const a = <p>{x}</p>;",
    comment: "// eval(x);",
    string: 'const a = <p title="eval(x)" />;',
  },
  {
    lang: "go",
    ext: "go",
    pattern: "panic($A)",
    bad: "func f() {\n\tpanic(err)\n}",
    good: "func f() {\n\treturn\n}",
    comment: "// panic(err)",
    string: 'var s = "panic(err)"',
  },
  {
    lang: "java",
    ext: "java",
    pattern: "System.exit($A)",
    bad: "class A { void f() { System.exit(1); } }",
    good: "class A { void f() { exit(1); } }",
    comment: "// System.exit(1);",
    string: 'class B { String s = "System.exit(1)"; }',
  },
  {
    lang: "python",
    ext: "py",
    pattern: "eval($A)",
    bad: "eval(x)",
    good: "evaluate(x)",
    comment: "# eval(x)",
    string: 's = "eval(x)"',
  },
  {
    lang: "csharp",
    ext: "cs",
    pattern: "Console.WriteLine($A)",
    bad: "class A { void F() { Console.WriteLine(1); } }",
    good: "class A { void F() { Log(1); } }",
    comment: "// Console.WriteLine(1);",
    string: 'class B { string s = "Console.WriteLine(1)"; }',
  },
  {
    lang: "rust",
    ext: "rs",
    pattern: "$A.unwrap()",
    bad: "fn f() { a.unwrap(); }",
    good: "fn f() { a.ok(); }",
    comment: "// a.unwrap()",
    string: 'const S: &str = "a.unwrap()";',
  },
];

// Generous budgets: these tests are about what matches, not how fast a loaded machine parses.
let runner: ForbidRunner;
let logs: string[];
beforeEach(() => {
  logs = [];
  runner = new ForbidRunner((m) => void logs.push(m), 10_000, 60_000);
});
afterEach(() => runner.close());

const find = (rule: ForbidRule, p: string, text: string, head?: string) =>
  forbidFindings(runner, [rule], p, text, head).map((h) => h.line);

describe("pattern rules in each language", () => {
  it.each(CASES)("$lang matches code and not a comment or a string", (c) => {
    const rule = parse(raw(c.lang, { pattern: c.pattern }, c.bad, c.good));
    expect(checkForbidExamples(rule)).toEqual({ failed: [] });
    expect(find(rule, `a.${c.ext}`, c.bad)).toHaveLength(1);
    expect(find(rule, `a.${c.ext}`, c.good)).toEqual([]);
    expect(find(rule, `a.${c.ext}`, `${c.comment}\n`)).toEqual([]);
    expect(find(rule, `a.${c.ext}`, `${c.string}\n`)).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("names the examples that fail", () => {
    const rule = parse(raw("ts", { pattern: "eval($A)" }, "run(x);", "eval(x);"));
    expect(checkForbidExamples(rule)).toEqual({
      failed: [
        { kind: "bad", example: "run(x);" },
        { kind: "good", example: "eval(x);" },
      ],
    });
  });

  it("reads JavaScript and JSX files with a ts rule, and only the rule's own files", () => {
    const rule = parse(raw("ts", { pattern: "eval($A)" }, "eval(x)", "x"));
    for (const ext of ["ts", "mts", "cts", "js", "mjs", "cjs", "jsx"])
      expect(find(rule, `a.${ext}`, "eval(x);\n"), ext).toEqual([1]);
    for (const ext of ["tsx", "py", "go"]) expect(find(rule, `a.${ext}`, "eval(x)\n"), ext).toEqual([]);
    expect(find(rule, "a.jsx", "const a = <p>{eval(x)}</p>;\n")).toEqual([1]);
    expect(patternGrammar("tsx", "a.ts")).toBeUndefined();
    expect(patternGrammar("python", "a.pyi")).toBe("python");
  });

  // `forbidPattern` gives an empty regex for a rule without `regex` or `imports`, which would match every line.
  it("never falls through to the empty regex", () => {
    const rule = parse(raw("python", { pattern: "eval($A)" }, "eval(x)", "x"));
    expect(find(rule, "a.py", "a = 1\nb = 2\n")).toEqual([]);
    expect(find(rule, "a.txt", "a = 1\n")).toEqual([]);
    expect(forbidUses(runner, [rule], [{ path: "a.py", text: "a = 1\n" }])[0]).toMatchObject({ uses: 0 });
  });

  it("reports a second copy of an existing bad line, not an untouched one", () => {
    const rule = parse(raw("ts", { pattern: "eval($A)" }, "eval(x)", "x"));
    expect(find(rule, "a.ts", "// new\neval(x);\n", "eval(x);\n")).toEqual([]);
    expect(find(rule, "a.ts", "eval(x);\nother();\neval(x);\n", "eval(x);\n")).toEqual([3]);
  });

  it("counts nothing before a rename out of a file the rule does not parse", () => {
    const rule = parse(raw("ts", { pattern: "eval($A)" }, "eval(x)", "x"));
    const hits = forbidFindings(runner, [rule], "a.ts", "eval(x);\n", "eval(x);\n", "a.txt");
    expect(hits.map((h) => h.line)).toEqual([1]);
  });
});

/** A rule that is quadratic in the number literals of a file: minutes on `SLOW_TEXT`. */
const SLOW_RULE = {
  all: [
    { kind: "number" },
    { inside: { stopBy: "end", kind: "program", has: { stopBy: "end", kind: "number", regex: "^9$" } } },
  ],
};
const SLOW_TEXT = `const x = [${"[1,[2,[3,[4,[5]]]]],".repeat(1500)}];\n`;

describe("a pattern that cannot run", () => {
  it("is dropped with one log line when it is over budget, and other rules still run", () => {
    const slow = parse(raw("ts", SLOW_RULE, "9", "x"));
    const fast = parse({ id: "fast", files: ["**"], regex: "const", message: "m" });
    const bounded = new ForbidRunner((m) => void logs.push(m), 1000, 60_000);
    const t0 = performance.now();
    try {
      expect(forbidFindings(bounded, [slow], "a.ts", SLOW_TEXT, undefined)).toEqual([]);
      expect(forbidFindings(bounded, [slow, fast], "a.ts", SLOW_TEXT, undefined)).toHaveLength(1);
    } finally {
      bounded.close();
    }
    expect(performance.now() - t0).toBeLessThan(15_000);
    expect(logs).toEqual(["forbid rule no-ts skipped for this run (timeout)"]);
  });

  it("is unavailable when the grammar or ast-grep itself cannot be loaded", () => {
    const napi = createRequire(import.meta.url).resolve("@ast-grep/napi");
    for (const modules of [
      { napi, grammars: {} },
      { napi: "/no/such/napi.js", grammars: {} },
    ]) {
      const patterns = new PatternRunner(new RegexRunner(10_000, 60_000), modules);
      try {
        expect(patterns.run({ pattern: "panic($A)" }, "go", "package a")).toEqual({
          ok: false,
          reason: "unavailable",
        });
      } finally {
        patterns.close();
      }
    }
  });

  it("is dropped with one log line when ast-grep cannot use it", () => {
    const rule = parse(raw("ts", { kind: "no_such_kind" }, "x", "y"));
    expect(find(rule, "a.ts", "x\n")).toEqual([]);
    expect(find(rule, "b.ts", "x\n")).toEqual([]);
    expect(logs).toEqual(["forbid rule no-ts skipped for this run (invalid)"]);
    expect(checkForbidExamples(rule)).toEqual({ failed: [], error: "invalid" });
  });
});

describe("the rules file", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-pattern-")));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ok = raw("ts", { pattern: "eval($A)" }, "eval(x)", "x");
  const problem = (r: object, version = 2) => {
    fs.mkdirSync(path.join(dir, ".codeplumb"), { recursive: true });
    fs.writeFileSync(rulesPath(dir), JSON.stringify(file([r], version)));
    return loadRules(dir).errors[0] ?? "";
  };

  it("takes exactly one of regex, imports and pattern, and flags only with regex", () => {
    for (const bad of [
      { ...ok, regex: "x" },
      { ...ok, imports: ["moment"] },
      { id: "no-ts", files: ["**"], message: "m" },
      { ...ok, flags: "i" },
    ]) {
      expect(problem(bad)).toContain("(rule no-ts)");
      fs.rmSync(rulesPath(dir));
    }
  });

  it("limits the rule and its examples", () => {
    let deep: object = { kind: "x" };
    for (let i = 0; i < 9; i++) deep = { not: deep };
    const withPattern = (p: object) => ({ ...ok, pattern: { ...ok.pattern, ...p } });
    expect(RulesSchema.safeParse(file([withPattern({ rule: deep })])).success).toBe(true);
    for (const p of [
      { rule: { not: deep } },
      { rule: { pattern: "x".repeat(4000) } },
      { rule: { nope: "x" } },
      { rule: {} },
      { lang: "clojure" },
      { examples: { bad: [], good: ["x"] } },
      { examples: { bad: ["x"], good: ["a", "b", "c", "d"] } },
      { examples: { bad: ["x".repeat(501)], good: ["x"] } },
    ])
      expect(RulesSchema.safeParse(file([withPattern(p)])).success, JSON.stringify(p).slice(0, 80)).toBe(
        false,
      );
    expect(
      RulesSchema.safeParse(file([{ ...ok, pattern: { lang: "ts", examples: ok.pattern.examples } }]))
        .success,
    ).toBe(false);
  });

  it("needs version 2, and writeRules writes it", () => {
    expect(problem(ok, 1)).toContain("needs version 2");
    const rules = RulesSchema.parse(file([ok]));
    writeRules(dir, { ...rules, version: 1 } as never);
    const text = fs.readFileSync(rulesPath(dir), "utf8");
    expect(JSON.parse(text).version).toBe(2);
    expect(JSON.parse(text).forbid[0].pattern).toEqual(ok.pattern);
    writeRules(dir, loadRules(dir).rules);
    expect(fs.readFileSync(rulesPath(dir), "utf8")).toBe(text);
  });

  it("flags a changed or removed pattern as weakening, not a changed example or key order", () => {
    const base = JSON.stringify(file([ok]));
    const hits = (head: object) =>
      detectSuppressions(base, JSON.stringify(file([head])), ".codeplumb/rules.json").map((h) => h.what);
    const changed = "rules.json no-ts pattern changed";
    expect(hits({ ...ok, pattern: { ...ok.pattern, rule: { pattern: "evil($A)" } } })).toEqual([changed]);
    expect(hits({ ...ok, pattern: { ...ok.pattern, lang: "tsx" } })).toEqual([changed]);
    expect(hits({ id: "no-ts", files: ["**"], regex: "eval", message: "m" })).toEqual([changed]);
    expect(
      hits({ ...ok, pattern: { examples: { bad: ["b"], good: ["g"] }, rule: ok.pattern.rule, lang: "ts" } }),
    ).toEqual([]);
  });

  it("backtests a pattern rule, and reports one that could not run", () => {
    const git = (...a: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
        cwd: dir,
        stdio: "ignore",
      });
    git("init", "-q");
    fs.writeFileSync(path.join(dir, "a.ts"), "// eval(x)\neval(x);\n");
    git("add", "-A");
    git("commit", "-qm", "one");
    const good = parse(ok);
    const broken = parse({ ...raw("ts", { kind: "no_such_kind" }, "x", "y"), id: "broken" });
    const [a, b] = backtestForbid(dir, [good, broken]);
    expect(a?.hits.map((h) => h.line)).toEqual([2]);
    expect(b?.skipped).toBe("invalid");
  });
});
