/**
 * Each parser on output of its linter. The Biome, clippy and clj-kondo texts are trimmed output of real runs
 * (Biome 2.6, clippy 0.1.100, clj-kondo 2026.10); the others are written to the linters' output code and docs.
 */
import { describe, expect, it } from "vitest";
import { ruleEnabled } from "./eslint.js";
import { LINT_ADAPTERS } from "./index.js";
import { OutputError } from "./types.js";

const span = (line: number) => ({ offset: 0, length: 1, line, column: 1 });

const RECORDED = {
  eslint: {
    stdout: JSON.stringify([
      {
        filePath: "/r/a.ts",
        messages: [
          { ruleId: "no-debugger", severity: 2, message: "No debugger.", line: 3, column: 1 },
          { ruleId: null, severity: 1, message: "File ignored because of a matching ignore pattern." },
        ],
      },
    ]),
    result: { path: "/r/a.ts", line: 3, rule: "no-debugger", message: "No debugger." },
    errors: 0,
  },
  biome: {
    stdout: `{"summary":{"errors":2,"changed":0,"unchanged":2,"diagnosticsNotPrinted":0},"diagnostics":[{"severity":"error","message":"Using == may be unsafe.","category":"lint/suspicious/noDoubleEquals","location":{"path":"a.js","start":{"line":2,"column":7},"end":{"line":2,"column":9}},"advices":[]},{"severity":"error","message":"expected \`,\`","category":"parse","location":{"path":"b.js","start":{"line":1,"column":9},"end":{"line":1,"column":10}},"advices":[]}],"command":"lint"}`,
    result: { path: "a.js", line: 2, rule: "suspicious/noDoubleEquals", message: "Using == may be unsafe." },
    errors: 1,
  },
  oxlint: {
    stdout: JSON.stringify({
      diagnostics: [
        {
          message: "`debugger` statement is not allowed",
          code: "eslint(no-debugger)",
          severity: "error",
          filename: "test.js",
          labels: [{ span: span(5) }],
        },
        { message: "Expected `;`", severity: "error", filename: "bad.js", labels: [{ span: span(3) }] },
      ],
      number_of_files: 2,
    }),
    result: {
      path: "test.js",
      line: 5,
      rule: "eslint/no-debugger",
      message: "`debugger` statement is not allowed",
    },
    errors: 1,
  },
  ruff: {
    stdout: JSON.stringify([
      {
        code: "F401",
        name: "unused-import",
        filename: "/r/a.py",
        location: { row: 1, column: 8 },
        message: "`os` imported but unused",
      },
      {
        code: "invalid-syntax",
        name: "invalid-syntax",
        filename: "/r/b.py",
        location: { row: 1, column: 1 },
        message: "Expected an expression",
      },
    ]),
    result: {
      path: "/r/a.py",
      line: 1,
      rule: "F401",
      alias: "unused-import",
      message: "`os` imported but unused",
    },
    errors: 1,
  },
  "golangci-lint": {
    stdout: JSON.stringify({
      Issues: [
        {
          FromLinter: "errcheck",
          Text: "Error return value is not checked",
          Pos: { Filename: "/r/a.go", Line: 9 },
        },
        { FromLinter: "typecheck", Text: "undefined: x", Pos: { Filename: "/r/b.go", Line: 1 } },
      ],
      Report: { Linters: [] },
    }),
    result: { path: "/r/a.go", line: 9, rule: "errcheck", message: "Error return value is not checked" },
    errors: 1,
  },
  clippy: {
    stdout: [
      `{"reason":"compiler-message","message":{"level":"warning","message":"length comparison to zero","code":{"code":"clippy::len_zero","explanation":null},"spans":[{"file_name":"src/lib.rs","line_start":2,"is_primary":true}]}}`,
      `{"reason":"compiler-artifact","fresh":false}`,
      `{"reason":"build-finished","success":true}`,
      "",
    ].join("\n"),
    result: { path: "src/lib.rs", line: 2, rule: "clippy::len_zero", message: "length comparison to zero" },
    errors: 0,
  },
  "clj-kondo": {
    stdout: `{"findings":[{"end-row":2,"type":"unused-binding","level":"warning","filename":"a.clj","col":10,"end-col":11,"langs":[],"message":"unused binding x","row":2},{"type":"syntax","filename":"b.clj","row":1,"col":1,"message":"Found an opening ( with no matching )","level":"error","langs":[]}],"summary":{"error":1,"warning":1,"files":2}}`,
    result: { path: "a.clj", line: 2, rule: "unused-binding", message: "unused binding x" },
    errors: 1,
  },
} as const;

describe.each(Object.entries(RECORDED))("%s", (tool, recorded) => {
  const adapter = LINT_ADAPTERS[tool as keyof typeof RECORDED];

  it("turns recorded output into findings of one shape", () => {
    const parsed = adapter.parse(recorded.stdout);
    expect(parsed.results).toEqual([recorded.result]);
    expect(parsed.errors).toHaveLength(recorded.errors);
  });

  it("refuses an output shape it does not know", () => {
    for (const other of ["", "Oops", "{}", '{"results":[]}']) {
      expect(() => adapter.parse(other)).toThrow(OutputError);
    }
  });
});

it("reads a run with no findings as clean", () => {
  expect(LINT_ADAPTERS["golangci-lint"].parse('{"Issues":null,"Report":{}}').results).toEqual([]);
  expect(LINT_ADAPTERS.eslint.parse("[]").results).toEqual([]);
});

it("refuses the output of Biome before 2.4 and a failed cargo build is an error", () => {
  const old = `{"summary":{"diagnosticsNotPrinted":0},"diagnostics":[{"category":"lint/a/b","description":"x","location":{"path":{"file":"a.js"},"span":[0,1]}}]}`;
  expect(() => LINT_ADAPTERS.biome.parse(old)).toThrow(OutputError);
  expect(LINT_ADAPTERS.clippy.parse('{"reason":"build-finished","success":false}').errors).toEqual([
    { message: "the build failed" },
  ]);
});

it("matches the names a config may use for a rule", () => {
  const result = { path: "a", line: 1, message: "m" };
  const match = (tool: keyof typeof RECORDED, recorded: string, rule: string) =>
    LINT_ADAPTERS[tool].matches(recorded, { ...result, rule });
  expect(match("biome", "noDebugger", "suspicious/noDebugger")).toBe(true);
  expect(match("oxlint", "no-debugger", "eslint/no-debugger")).toBe(true);
  expect(match("oxlint", "@typescript-eslint/no-explicit-any", "typescript-eslint/no-explicit-any")).toBe(
    true,
  );
  expect(match("oxlint", "react/jsx-key", "eslint-plugin-react/jsx-key")).toBe(true);
  expect(match("oxlint", "jsx-key", "eslint-plugin-react/jsx-key")).toBe(false);
  expect(match("clippy", "len_zero", "clippy::len_zero")).toBe(true);
  expect(match("eslint", "no-debugger", "@x/no-debugger")).toBe(false);
});

// Oxlint before 1.63 printed the long plugin names, later releases print the short ones.
it.each([
  ["@typescript-eslint/no-explicit-any", "typescript-eslint", "typescript"],
  ["typescript-eslint/no-explicit-any", "typescript-eslint", "typescript"],
  ["typescript/no-explicit-any", "typescript-eslint", "typescript"],
  ["react-hooks/rules-of-hooks", "eslint-plugin-react-hooks", "react"],
  ["react/rules-of-hooks", "eslint-plugin-react", "react"],
  ["nextjs/no-img-element", "eslint-plugin-next", "next"],
  ["@next/next/no-img-element", "eslint-plugin-next", "next"],
  ["@next/no-img-element", "eslint-plugin-next", "next"],
  ["jsx_a11y/alt-text", "eslint-plugin-jsx-a11y", "jsx-a11y"],
  ["react_perf/x", "eslint-plugin-react-perf", "react-perf"],
  ["import-x/no-cycle", "eslint-plugin-import", "import"],
])("oxlint: %s names a rule printed with old and new codes", (recorded, before, after) => {
  const name = recorded.slice(recorded.lastIndexOf("/") + 1);
  for (const scope of [before, after]) {
    const [result] = LINT_ADAPTERS.oxlint.parse(
      JSON.stringify({
        diagnostics: [
          { message: "m", code: `${scope}(${name})`, filename: "a.ts", labels: [{ span: span(1) }] },
        ],
        number_of_files: 1,
      }),
    ).results;
    expect(LINT_ADAPTERS.oxlint.matches(recorded, result as never)).toBe(true);
    expect(LINT_ADAPTERS.oxlint.matches(`unicorn/${name}`, result as never)).toBe(false);
  }
});

it("oxlint: a typescript name of a rule Oxlint runs from its core matches the core code", () => {
  const match = (recorded: string, name: string) =>
    LINT_ADAPTERS.oxlint.matches(recorded, { path: "a", line: 1, message: "m", rule: `eslint/${name}` });
  expect(match("@typescript-eslint/no-unused-vars", "no-unused-vars")).toBe(true);
  expect(match("typescript/no-unused-vars", "no-unused-vars")).toBe(true);
  // Not on the list: the plugin's rule and the core rule of that name are two rules.
  expect(match("typescript/no-debugger", "no-debugger")).toBe(false);
  expect(match("@typescript-eslint/no-debugger", "no-debugger")).toBe(false);
});

it("reads the files a linter ignored or counted, and a notebook cell", () => {
  const ignored = [
    {
      filePath: "/r/a.md",
      messages: [{ ruleId: null, message: "File ignored because no matching configuration was supplied." }],
    },
  ];
  expect(LINT_ADAPTERS.eslint.parse(JSON.stringify(ignored)).ignored).toEqual(["/r/a.md"]);
  expect(LINT_ADAPTERS.biome.parse(RECORDED.biome.stdout).checked).toBe(2);
  expect(LINT_ADAPTERS.oxlint.parse(RECORDED.oxlint.stdout).checked).toBe(2);
  expect(LINT_ADAPTERS["clj-kondo"].parse(RECORDED["clj-kondo"].stdout).checked).toBe(2);
  const cell = [{ code: "F401", filename: "/r/a.ipynb", cell: 3, location: { row: 2 }, message: "m" }];
  expect(LINT_ADAPTERS.ruff.parse(JSON.stringify(cell)).results[0]).toMatchObject({ cell: 3, line: 2 });
});

it("reads whether --print-config has a rule on", () => {
  const config = JSON.stringify({ rules: { a: [2], b: [0, {}], c: "off", d: "warn" } });
  expect(["a", "b", "c", "d", "e"].map((r) => ruleEnabled(config, r))).toEqual([
    true,
    false,
    false,
    true,
    false,
  ]);
  expect(ruleEnabled("undefined\n", "a")).toBe(false);
});
