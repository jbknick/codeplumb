import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectSuppressions } from "../suppress/detect.js";
import { buildRuleUseRecords } from "../team/ruleUses.js";
import { backtestForbid } from "./backtest.js";
import { checkForbidExamples, ForbidRunner, forbidFindings, forbidUses } from "./forbid.js";
import { loadRules, rulesPath, writeRules } from "./load.js";
import { PATTERN_CHILD_SOURCE, PatternRunner, patternGrammar } from "./patternRunner.js";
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
  runner = new ForbidRunner((m) => void logs.push(m), 10_000, 60_000, 60_000);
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

  it("gives the right line after CJK text", () => {
    const rule = parse(raw("ts", { pattern: "eval($A)" }, "eval(x)", "x"));
    const text = `const s = "${"漢字".repeat(20)}";\nconst t = "漢字"; eval(x);\n`;
    expect(find(rule, "a.ts", text)).toEqual([2]);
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
    const bounded = new ForbidRunner((m) => void logs.push(m), 1000, 60_000, 60_000);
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
      const patterns = new PatternRunner(10_000, 60_000, 60_000, modules);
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

const napiPath = createRequire(import.meta.url).resolve("@ast-grep/napi");
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (done: () => boolean): Promise<void> => {
  while (!done()) await new Promise((r) => setTimeout(r, 20));
};

describe("time limits and the child process", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-pattern-child-"));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
  /** A stand-in for `@ast-grep/napi`: `body` runs when it is loaded, with the real module as `napi`. */
  const shim = (body: string): string => {
    const file = path.join(tmp, "napi.cjs");
    fs.writeFileSync(file, `const napi = require(${JSON.stringify(napiPath)});\n${body}\n`);
    return file;
  };

  it("leaves regex rules their time when pattern rules have used theirs", () => {
    const slow = parse(raw("ts", SLOW_RULE, "9", "x"));
    const other = parse({ ...raw("ts", SLOW_RULE, "9", "x"), id: "slow-two" });
    const regex = parse({ id: "re", files: ["**"], regex: "const", message: "m" });
    const bounded = new ForbidRunner(undefined, 600, 1000, 60_000);
    try {
      forbidFindings(bounded, [slow, other], "a.ts", SLOW_TEXT, undefined);
      expect(forbidFindings(bounded, [regex], "b.ts", "const a;\n", undefined)).toHaveLength(1);
    } finally {
      bounded.close();
    }
  });

  it("drops the remaining pattern rules once the startup allowance is spent", () => {
    // Loading never ends, so only the allowance can.
    const napi = shim("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);");
    const patterns = new PatternRunner(10_000, 60_000, 200, { napi, grammars: {} });
    try {
      for (let i = 0; i < 2; i++)
        expect(patterns.run({ pattern: "a" }, "TypeScript", "a")).toEqual({ ok: false, reason: "timeout" });
      expect(patterns.startupLeftMs).toBe(0);
    } finally {
      patterns.close();
    }
    const none = new ForbidRunner((m) => void logs.push(m), 100, 400, 0);
    const rules = ["one", "two"].map((id) => parse({ ...raw("ts", { pattern: "a" }, "a", "b"), id }));
    expect(forbidFindings(none, rules, "a.ts", "a\n", undefined)).toEqual([]);
    none.close();
    expect(logs).toEqual([
      "forbid rule one skipped for this run (timeout)",
      "forbid rule two skipped for this run (timeout)",
    ]);
  });

  it("counts every restart against the one startup allowance", () => {
    const patterns = new PatternRunner(50, 60_000, 60_000);
    try {
      expect(patterns.run(SLOW_RULE, "TypeScript", SLOW_TEXT)).toEqual({ ok: false, reason: "timeout" });
      const first = patterns.startupLeftMs;
      expect(first).toBeLessThan(60_000);
      expect(patterns.run(SLOW_RULE, "TypeScript", SLOW_TEXT)).toEqual({ ok: false, reason: "timeout" });
      expect(patterns.startupLeftMs).toBeLessThan(first);
    } finally {
      patterns.close();
    }
  });

  it("starts a new child after one died, in a job or between jobs", async () => {
    const napi = shim(
      `module.exports = { ...napi, parse: (l, t) => (t === "die" ? process.exit(1) : napi.parse(l, t)) };`,
    );
    const patterns = new PatternRunner(30_000, 90_000, 90_000, { napi, grammars: {} });
    const run = (text: string) => patterns.run({ pattern: "a" }, "TypeScript", text);
    try {
      expect(run("die")).toEqual({ ok: false, reason: "unavailable" });
      expect(patterns.childPid).toBe(0);
      expect(run("a")).toEqual({ ok: true, matches: [0] });
      const pid = patterns.childPid;
      process.kill(pid, "SIGKILL");
      await until(() => patterns.childPid !== pid);
      expect(run("a")).toEqual({ ok: true, matches: [0] });
      expect(patterns.childPid).not.toBe(pid);
    } finally {
      patterns.close();
    }
  });

  it("ends a child stuck in a match when its parent is killed", async () => {
    // A parent like the runner: it starts the child, sends it a job of many minutes, and says the child's pid.
    const job = {
      rule: SLOW_RULE,
      grammar: "TypeScript",
      text: `const x = [${"[1,[2,[3,[4,[5]]]]],".repeat(6000)}];\n`,
      max: 10,
    };
    const script = path.join(tmp, "parent.cjs");
    fs.writeFileSync(
      script,
      `const { spawn } = require("node:child_process");
const modules = ${JSON.stringify(JSON.stringify({ napi: napiPath, grammars: {} }))};
const child = spawn(process.execPath, ["-e", ${JSON.stringify(PATTERN_CHILD_SOURCE)}, modules, String(process.pid)],
  { stdio: ["ignore", "ignore", "ignore", "ipc"] });
child.on("message", () => child.send(${JSON.stringify(job)}, () => process.stdout.write(child.pid + "\\n")));
`,
    );
    const parent = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
    const pid = await new Promise<number>((resolve) => parent.stdout.once("data", (d) => resolve(Number(d))));
    try {
      // Let the child read the job and enter the native call.
      await new Promise((r) => setTimeout(r, 1000));
      expect(alive(pid)).toBe(true);
      parent.kill("SIGKILL");
      const t0 = Date.now();
      await until(() => !alive(pid) || Date.now() - t0 > 5000);
      expect(alive(pid)).toBe(false);
    } finally {
      parent.kill("SIGKILL");
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("ends a child whose parent is already gone when it starts", async () => {
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    // The timer keeps the child alive, so only the watchdog can end it.
    const modules = JSON.stringify({ napi: shim("setInterval(() => {}, 1000);"), grammars: {} });
    const child = spawn(process.execPath, ["-e", PATTERN_CHILD_SOURCE, modules, String(gone)], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const signal = await new Promise((resolve) => child.once("exit", (_code, sig) => resolve(sig)));
    expect(signal).toBe("SIGKILL");
  });

  it("tells a rule that cannot run from one that timed out", () => {
    const broken = parse({ ...raw("ts", { kind: "no_such_kind" }, "x", "y"), id: "broken" });
    const rows = forbidUses(runner, [broken], [{ path: "a.ts", text: "x\n" }]);
    expect(rows).toEqual([{ rule: "broken", uses: 0, files: 0, timedOut: false, skipped: "invalid" }]);
    expect(buildRuleUseRecords(rows)).toEqual({
      records: [],
      drops: { bad_id: 0, timed_out: 0, not_run: 1, over_limit: 0 },
    });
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
