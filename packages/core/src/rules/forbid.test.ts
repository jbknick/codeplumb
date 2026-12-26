import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cpuMs, expectProportional } from "../testing/ratio.js";
import { FORBID_FILTER_MAX_LINE, ForbidRunner, forbidFindings, forbidUses, rulesMatching } from "./forbid.js";
import { loadRules, rulesPath, writeRules } from "./load.js";
import { RulesSchema } from "./schema.js";

const rule = RulesSchema.parse({
  version: 1,
  forbid: [
    { id: "no-inner-html", files: ["**/*.tsx"], regex: "dangerouslySetInnerHTML", message: "Do not use it" },
  ],
  judgment: [{ id: "keep-small", files: ["src/**"], text: "Keep components small." }],
});
const forbid = rule.forbid;

let runner: ForbidRunner;
beforeEach(() => {
  runner = new ForbidRunner();
});
afterEach(() => runner.close());

const find = (path: string, text: string, head?: string) => forbidFindings(runner, forbid, path, text, head);

describe("forbidFindings", () => {
  it("reports a match on an added line, with the rule id, path and line", () => {
    const head = "const a = 1;\n";
    const text = "const a = 1;\nconst b = <p dangerouslySetInnerHTML={x} />;\n";
    expect(find("src/a.tsx", text, head)).toEqual([
      { rule: "no-inner-html", path: "src/a.tsx", line: 2, message: "Do not use it" },
    ]);
  });

  it("reports nothing for an unchanged line, and for a file the globs do not match", () => {
    const t = "const b = <p dangerouslySetInnerHTML={x} />;\n";
    expect(find("src/a.tsx", `// note\n${t}`, t)).toEqual([]);
    expect(find("src/a.ts", t, undefined)).toEqual([]);
  });

  it("counts a second copy of an existing bad line", () => {
    const t = "items.push(<p dangerouslySetInnerHTML={x} />);\n";
    expect(find("src/a.tsx", `${t}other();\n${t}`, t)).toEqual([
      { rule: "no-inner-html", path: "src/a.tsx", line: 3, message: "Do not use it" },
    ]);
  });

  it("a new file has no HEAD text: every match counts", () => {
    expect(find("src/n.tsx", "dangerouslySetInnerHTML\ndangerouslySetInnerHTML\n", undefined)).toHaveLength(
      2,
    );
  });

  it("anchors ^ and $ to a line without the m flag (#391)", () => {
    const rules = RulesSchema.parse({
      version: 1,
      forbid: [
        { id: "long", files: ["**/*.java"], regex: "^.{11}$", message: "m" },
        { id: "todo-end", files: ["**/*.java"], regex: "TODO$", message: "m" },
      ],
    }).forbid;
    const text = "short\nexactly 11c\nsay TODO\nTODO later\n";
    expect(forbidFindings(runner, rules, "A.java", text, undefined)).toEqual([
      { rule: "long", path: "A.java", line: 2, message: "m" },
      { rule: "todo-end", path: "A.java", line: 3, message: "m" },
    ]);
  });

  it("attributes a multi-line match to the line of its start", () => {
    const rules = RulesSchema.parse({
      version: 1,
      forbid: [{ id: "multi", files: ["**/*.ts"], regex: "foo\\(\\s*bar", flags: "s", message: "m" }],
    }).forbid;
    expect(forbidFindings(runner, rules, "a.ts", "x;\nfoo(\n  bar)\n", "x;\n")).toEqual([
      { rule: "multi", path: "a.ts", line: 2, message: "m" },
    ]);
  });

  it("a regex that times out finds nothing, is dropped for the run and is logged once", () => {
    const logs: string[] = [];
    const slow = new ForbidRunner((m) => logs.push(m), 50, 200);
    const rules = RulesSchema.parse({
      version: 1,
      forbid: [{ id: "slow", files: ["**/*.ts"], regex: "(a+)+$", message: "m" }],
    }).forbid;
    const text = `${"a".repeat(40)}!\n`;
    try {
      expect(forbidFindings(slow, rules, "a.ts", text, undefined)).toEqual([]);
      expect(forbidFindings(slow, rules, "b.ts", text, undefined)).toEqual([]);
    } finally {
      slow.close();
    }
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("slow");
  });

  it("starts no worker when no rule matches the path", () => {
    const spy = new ForbidRunner();
    let started = false;
    const get = spy.get.bind(spy);
    spy.get = () => {
      started = true;
      return get();
    };
    forbidFindings(spy, forbid, "src/a.ts", "dangerouslySetInnerHTML", undefined);
    spy.close();
    expect(started).toBe(false);
  });
});

describe("rulesMatching", () => {
  it("returns the forbid and judgment rules whose files match", () => {
    expect(rulesMatching(rule, "src/a.tsx").forbid.map((r) => r.id)).toEqual(["no-inner-html"]);
    expect(rulesMatching(rule, "src/a.tsx").judgment.map((r) => r.id)).toEqual(["keep-small"]);
    expect(rulesMatching(rule, "lib/a.ts")).toEqual({ forbid: [], judgment: [] });
  });
});

describe("forbid and judgment in rules.json", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-forbid-"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (v: unknown) => {
    fs.mkdirSync(path.join(root, ".codeplumb"), { recursive: true });
    fs.writeFileSync(rulesPath(root), JSON.stringify(v));
  };

  it("round-trips, and leaves out empty lists and the default checks.forbid", () => {
    writeRules(root, rule);
    const j = JSON.parse(fs.readFileSync(rulesPath(root), "utf8"));
    expect(Object.keys(j)).toEqual(["version", "groups", "forbid", "judgment", "checks"]);
    expect(j.checks.forbid).toBeUndefined();
    expect(loadRules(root).rules).toEqual(rule);
    writeRules(root, { ...rule, forbid: [], judgment: [], checks: { ...rule.checks, forbid: "off" } });
    const k = JSON.parse(fs.readFileSync(rulesPath(root), "utf8"));
    expect(Object.keys(k)).toEqual(["version", "groups", "checks"]);
    expect(k.checks.forbid).toBe("off");
    expect(loadRules(root).rules.checks.forbid).toBe("off");
  });

  it("keeps use and imports through writeRules and loadRules", () => {
    const r = RulesSchema.parse({
      version: 2,
      forbid: [
        {
          id: "no-moment",
          files: ["src/**"],
          imports: ["moment", "@scope/pkg"],
          message: "m",
          use: "formatDate",
        },
        { id: "no-x", files: ["src/**"], regex: "x", message: "m", use: "y" },
      ],
    });
    writeRules(root, r);
    const j = JSON.parse(fs.readFileSync(rulesPath(root), "utf8"));
    expect(j.forbid[0].regex).toBeUndefined();
    expect(loadRules(root).errors).toEqual([]);
    expect(loadRules(root).rules).toEqual(r);
    // a version 1 value that carries either field is written as version 2
    writeRules(root, { ...r, version: 1 });
    expect(loadRules(root).rules.version).toBe(2);
  });

  it("accepts the lists in a version 2 file", () => {
    put({ version: 2, forbid: [{ id: "x", files: ["a"], regex: "q", message: "m" }] });
    expect(loadRules(root).errors).toEqual([]);
    expect(loadRules(root).rules.forbid).toHaveLength(1);
  });

  const bad = (v: unknown): string => {
    put(v);
    return loadRules(root).errors.join("");
  };
  const ok = { id: "r1", files: ["a"], regex: "q", message: "m" };

  it("rejects an entry and names the rule id", () => {
    expect(bad({ version: 1, forbid: [{ ...ok, regex: "(" }] })).toContain("rule r1");
    expect(bad({ version: 1, forbid: [{ ...ok, flags: "g" }] })).toContain("rule r1");
    expect(bad({ version: 1, forbid: [{ ...ok, files: [] }] })).toContain("rule r1");
    expect(bad({ version: 1, forbid: [{ ...ok, message: "x".repeat(201) }] })).toContain("rule r1");
    expect(bad({ version: 1, judgment: [{ id: "j1", files: ["a"], text: "x".repeat(2001) }] })).toContain(
      "rule j1",
    );
  });

  it("rejects a duplicate id across both lists, a bad id and a missing id", () => {
    expect(bad({ version: 1, forbid: [ok], judgment: [{ id: "r1", files: ["a"], text: "t" }] })).toContain(
      "duplicate rule id",
    );
    expect(bad({ version: 1, forbid: [{ ...ok, id: "Bad_Id" }] })).toContain("forbid.0.id");
    expect(bad({ version: 1, forbid: [{ files: ["a"], regex: "q", message: "m" }] })).toContain(
      "forbid.0.id",
    );
  });

  it("rejects more than 200 rules in a list", () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ ...ok, id: `r${i}` }));
    expect(bad({ version: 1, forbid: many })).toContain("forbid");
  });
});

describe("use and imports", () => {
  const base = { id: "no-moment", files: ["src/**"], message: "moment is being removed." };
  const parse = (forbid: unknown[], version = 2) => RulesSchema.safeParse({ version, forbid });
  const imports = RulesSchema.parse({
    version: 2,
    forbid: [{ ...base, imports: ["moment"], use: "formatDate from packages/ui/src/date.ts" }],
  }).forbid;
  let r: ForbidRunner;
  beforeEach(() => {
    r = new ForbidRunner();
  });
  afterEach(() => r.close());
  const hits = (text: string, head?: string) => forbidFindings(r, imports, "src/a.ts", text, head);

  it("schema: use with regex, imports alone; both, neither and flags with imports are refused", () => {
    expect(parse([{ ...base, regex: "x", use: "y" }]).success).toBe(true);
    expect(parse([{ ...base, imports: ["moment"] }]).success).toBe(true);
    expect(parse([{ ...base, regex: "x", imports: ["moment"] }]).success).toBe(false);
    expect(parse([base]).success).toBe(false);
    expect(parse([{ ...base, imports: ["moment"], flags: "i" }]).success).toBe(false);
    expect(parse([{ ...base, imports: [] }]).success).toBe(false);
    expect(parse([{ ...base, imports: Array.from({ length: 21 }, (_, i) => `m${i}`) }]).success).toBe(false);
    expect(parse([{ ...base, regex: "x", use: "" }]).success).toBe(false);
    expect(parse([{ ...base, regex: "x", use: "y".repeat(201) }]).success).toBe(false);
  });

  it("schema: either field in a version 1 file is refused", () => {
    expect(parse([{ ...base, regex: "x", use: "y" }], 1).success).toBe(false);
    expect(parse([{ ...base, imports: ["moment"] }], 1).success).toBe(false);
    expect(parse([{ ...base, regex: "x" }], 1).success).toBe(true);
  });

  it("matches the import forms of the package and its subpaths", () => {
    for (const line of [
      'import m from "moment";',
      "const m = require('moment');",
      'const l = await import("moment/locale/de");',
      'import "moment";',
      'export { a } from "moment";',
    ])
      expect(hits(`${line}\n`, undefined), line).toHaveLength(1);
  });

  it("matches type-only, export-all, import-equals and multi-line forms", () => {
    for (const text of [
      'import type { T } from "moment";\n',
      'export * from "moment";\n',
      'export type { T } from "moment";\n',
      'import m = require("moment");\n',
      'import {\n  a,\n  b,\n} from "moment";\n',
      'const m = require (\n  "moment",\n);\n',
      'const l = import(\n  "moment/locale/de");\n',
    ])
      expect(hits(text, undefined), text).toHaveLength(1);
  });

  it("matches a backtick dynamic import and a comment inside the parentheses", () => {
    for (const line of [
      "const m = await import(`moment`);",
      "const m = require(`moment/locale/de`);",
      'const m = await import(/* webpackChunkName: "m" */ "moment");',
      "const m = require( /* x */ 'moment' );",
      'const m = import(\n  /* a */ "moment");',
    ])
      expect(hits(`${line}\n`, undefined), line).toHaveLength(1);
  });

  it("is no hit on a method call, a comment, or a string that holds the words", () => {
    for (const line of [
      'const b = Buffer.from("moment");',
      'Array.from("moment");',
      "const a = obj.from('moment');",
      'const a = x?.from("moment");',
      "const a = $from('moment');",
      "const a = my_require('moment');",
      '// import m from "moment";',
      '  // from "moment"',
      '/* import m from "moment"; */',
      '/**\n * import m from "moment";\n */',
      'const x = 1; // import m from "moment"',
      "const s = \"migrated from 'moment' to dayjs\";",
      "const s = 'import m from \"moment\"';",
      'vi.mock("moment");',
      "jest.mock('moment', () => ({}));",
    ])
      expect(hits(`${line}\n`, undefined), line).toEqual([]);
  });

  it("still hits an import after a string or a comment on the same line", () => {
    for (const line of [
      'const a = "x"; import("moment");',
      'import /* c */ m from "moment";',
      '/* c */ import m from "moment";',
    ])
      expect(hits(`${line}\n`, undefined), line).toHaveLength(1);
  });

  it("hits a spread require and refuses one, two-dot and optional-chain method calls", () => {
    for (const line of ['const o = { ...require("moment") };', 'fn(...require("moment"));'])
      expect(hits(`${line}\n`, undefined), line).toHaveLength(1);
    for (const line of [
      'a.require("moment");',
      'x?.require("moment");',
      'x..require("moment");',
      'const a = $require("moment");',
    ])
      expect(hits(`${line}\n`, undefined), line).toEqual([]);
  });

  it("a regex literal before the import does not hide it", () => {
    for (const line of [
      'const re = /\\//g; const n = require("moment");',
      "const re = /'/; const m = require('moment');",
      'const re = /"/g; const m = require("moment");',
    ])
      expect(hits(`${line}\n`, undefined), line).toHaveLength(1);
  });

  it("a long line is not filtered: an odd quote early does not hide a later require", () => {
    const line = `const q = "it's"; ${"a(); ".repeat(100)}const s = 'x; const m = require('moment');`;
    expect(line.length).toBeGreaterThan(FORBID_FILTER_MAX_LINE);
    expect(hits(`${line}\n`, undefined)).toHaveLength(1);
    const many = `var q = '; ${Array.from({ length: 120 }, () => 'require("moment");').join(" ")}`;
    expect(forbidUses(r, imports, [{ path: "src/a.ts", text: many }])[0]?.uses).toBe(120);
  });

  it("does not hit on moment-timezone or a relative path that ends in the name", () => {
    for (const line of [
      'import t from "moment-timezone";',
      'import t from "./moment";',
      'import t from "../lib/moment";',
      "const m = import(`moment-timezone`);",
    ])
      expect(hits(`${line}\n`, undefined), line).toEqual([]);
  });

  it("generates a linear pattern: a long line of keywords costs in proportion", {
    timeout: 120_000,
    retry: 2,
  }, () => {
    const line = (n: number) => `${"import(/* ".repeat(n)}\n${"from ".repeat(n)}\n`;
    const run = (n: number) => () => {
      const rr = new ForbidRunner();
      try {
        forbidFindings(rr, imports, "src/a.ts", line(n), undefined);
      } finally {
        rr.close();
      }
    };
    expectProportional(run(200), run(1600), 8);
  });

  it("a long whitespace run after a keyword neither times the rule out nor hides a later import", {
    timeout: 120_000,
    retry: 2,
  }, () => {
    const textOf = (lead: string, n: number) =>
      `${lead}${Array.from({ length: n }, () => " \n").join("")}\nimport m from "moment";\n`;
    for (const lead of ["// from", "// import", "// require", "export { a } from", "export * from"]) {
      const text = textOf(lead, 25_000);
      const logs: string[] = [];
      const runner = new ForbidRunner((m) => logs.push(m));
      try {
        const found = forbidFindings(runner, imports, "src/a.ts", text, undefined);
        expect(logs, lead).toEqual([]);
        expect(
          found.map((f) => f.line),
          lead,
        ).toEqual([text.split("\n").length - 1]);
      } finally {
        runner.close();
      }
      // The quadratic pattern needed seconds for this input: the run costs no more than a linear path over an eighth of it.
      const run = (t: string) => () => {
        const rr = new ForbidRunner();
        try {
          forbidFindings(rr, imports, "src/a.ts", t, undefined);
        } finally {
          rr.close();
        }
      };
      expectProportional(run(textOf(lead, 3_125)), run(text), 8);
    }
  });

  it("does not match a longer name, another quote pair, or the word in a comment", () => {
    for (const line of [
      'import t from "moment-timezone";',
      'import t from "momentum";',
      "// we dropped moment, see https://momentjs.com",
      "const moment = 1;",
      "const s = `moment`;",
      "import t from \"moment';",
    ])
      expect(hits(`${line}\n`, undefined), line).toEqual([]);
  });

  it("escapes the specifier, and a scoped name works the same way", () => {
    const rules = RulesSchema.parse({
      version: 2,
      forbid: [{ ...base, imports: ["@scope/pkg", "a.b"] }],
    }).forbid;
    const run = (t: string) => forbidFindings(r, rules, "src/a.ts", t, undefined);
    expect(run('import x from "@scope/pkg/sub";\n')).toHaveLength(1);
    expect(run('import x from "aXb";\n')).toEqual([]);
    expect(run('import x from "a.b";\n')).toHaveLength(1);
  });

  it("odd specifiers compile, match as plain text and run in the bounded runner", () => {
    const rules = RulesSchema.parse({
      version: 2,
      forbid: [{ ...base, imports: ["$lib/x", "pkg-with.dots", "@scope/pkg"] }],
    }).forbid;
    const run = (t: string) => forbidUses(r, rules, [{ path: "src/a.ts", text: t }])[0];
    const ok = run(
      [
        'import a from "$lib/x";',
        "import b from `pkg-with.dots/sub.path`;",
        'import c from "@scope/pkg";',
        'import d from "pkg-withXdots";',
        'import e from "$lib/xy";',
        '// import f from "$lib/x";',
      ].join("\n"),
    );
    expect(ok).toEqual({ rule: "no-moment", uses: 3, files: 1, timedOut: false });
  });

  it("counts an imports rule the way the check reports it: comments and method calls are not uses", () => {
    const text = 'import m from "moment";\n// import m from "moment";\nBuffer.from("moment");\n';
    const [row] = forbidUses(r, imports, [{ path: "src/a.ts", text }]);
    expect(row?.uses).toBe(1);
    expect(hits(text, undefined).map((h) => h.line)).toEqual([1]);
  });

  it("reports the use text on a new use, and nothing for a use already at the base", () => {
    const text = 'const a = 1;\nimport m from "moment";\n';
    expect(hits(text, "const a = 1;\n")).toEqual([
      {
        rule: "no-moment",
        path: "src/a.ts",
        line: 2,
        message: "moment is being removed.",
        use: "formatDate from packages/ui/src/date.ts",
      },
    ]);
    expect(hits(`// x\n${text}`, text)).toEqual([]);
  });
});

describe("forbidUses", () => {
  const rules = RulesSchema.parse({
    version: 2,
    forbid: [
      { id: "html", files: ["**/*.tsx"], regex: "dangerouslySetInnerHTML", message: "m" },
      { id: "no-moment", files: ["src/**"], imports: ["moment"], message: "m" },
    ],
  }).forbid;
  const uses = (files: { path: string; text: string }[], r = rules, run = runner) =>
    forbidUses(run, r, files);

  it("counts uses and files per rule, and only in files the rule's globs match", () => {
    const rows = uses([
      { path: "src/a.tsx", text: "<p dangerouslySetInnerHTML={x} />\n<p dangerouslySetInnerHTML={y} />\n" },
      { path: "src/b.tsx", text: "<p dangerouslySetInnerHTML={x} />\n" },
      { path: "src/c.tsx", text: "const clean = 1;\n" },
      { path: "lib/d.ts", text: "// dangerouslySetInnerHTML\n" },
    ]);
    expect(rows[0]).toEqual({ rule: "html", uses: 3, files: 2, timedOut: false });
  });

  it("counts an imports rule through the same path as a regex rule", () => {
    const imp = rules.slice(1);
    const asRegex = RulesSchema.parse({
      version: 1,
      forbid: [{ id: "no-moment", files: ["src/**"], regex: imp[0] ? 'from "moment"' : "", message: "m" }],
    }).forbid;
    const files = [
      { path: "src/a.ts", text: 'import m from "moment";\nconst x = require("moment/locale/de");\n' },
      { path: "src/b.ts", text: 'import t from "moment-timezone";\n' },
    ];
    expect(uses(files, imp)).toEqual([{ rule: "no-moment", uses: 2, files: 1, timedOut: false }]);
    // the same function the turn-end check uses sees the same lines
    expect(
      forbidFindings(runner, imp, "src/a.ts", files[0]?.text ?? "", undefined).map((h) => h.line),
    ).toEqual([1, 2]);
    expect(uses(files.slice(0, 1), asRegex)[0]).toMatchObject({ uses: 1, files: 1 });
  });

  it("a rule that times out has no numbers and the other rules still do", () => {
    const rs = RulesSchema.parse({
      version: 1,
      forbid: [
        { id: "slow", files: ["**/*.ts"], regex: "(a+)+$", message: "m" },
        { id: "fast", files: ["**/*.ts"], regex: "TODO", message: "m" },
      ],
    }).forbid;
    const slow = new ForbidRunner(undefined, 50, 2000);
    try {
      const rows = forbidUses(slow, rs, [
        { path: "a.ts", text: `${"a".repeat(40)}!\n// TODO\n` },
        { path: "b.ts", text: "// TODO\n" },
      ]);
      expect(rows).toEqual([
        { rule: "slow", uses: 0, files: 0, timedOut: true },
        { rule: "fast", uses: 2, files: 2, timedOut: false },
      ]);
    } finally {
      slow.close();
    }
  });

  it("2,000 small files with 5 rules take time in proportion to the work", {
    timeout: 120_000,
    retry: 2,
  }, () => {
    const five = RulesSchema.parse({
      version: 1,
      forbid: ["TODO", "FIXME", "console\\.log", "debugger", "XXX"].map((regex, i) => ({
        id: `r${i}`,
        files: ["**/*.ts"],
        regex,
        message: "m",
      })),
    }).forbid;
    const make = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        path: `src/f${i}.ts`,
        text: `const a = ${i};\n// TODO ${i}\nconsole.log(a);\n`,
      }));
    const run = (n: number): number => {
      const r = new ForbidRunner(undefined, 2000, 60_000);
      const files = make(n);
      const t = cpuMs();
      try {
        const rows = forbidUses(r, five, files);
        expect(rows.filter((x) => x.timedOut)).toEqual([]);
      } finally {
        r.close();
      }
      return cpuMs() - t;
    };
    run(20); // starts the worker
    let small = Number.POSITIVE_INFINITY;
    let big = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      small = Math.min(small, run(500));
      big = Math.min(big, run(2000));
    }
    // 4 times the files takes about 4 times as long (a quadratic path takes 16 times): 6 times plus 100 ms leaves room
    // for a busy machine, which slows the small run too.
    expect(big, `small ${small.toFixed(1)} ms, big ${big.toFixed(1)} ms`).toBeLessThanOrEqual(
      small * 6 + 100,
    );
    const last = new ForbidRunner(undefined, 2000, 60_000);
    try {
      const rows = forbidUses(last, five, make(2000));
      expect(rows.filter((x) => x.timedOut)).toEqual([]);
      expect(rows[0]).toMatchObject({ uses: 2000, files: 2000, timedOut: false });
      expect(rows[2]).toMatchObject({ uses: 2000 });
    } finally {
      last.close();
    }
  });
});
