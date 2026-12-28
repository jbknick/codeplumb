/** Lint runs against fake linters in a temporary repository with a HOME of its own. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LintRule } from "../schema.js";
import { grantLintConsent, hasLintConsent, lintConsentPath } from "./consent.js";
import { type LintOptions, runLint, verifyLintRule } from "./run.js";

const spawns = vi.hoisted(() => [] as { file: string; args: string[]; shell: unknown }[]);
vi.mock("node:child_process", async (load) => {
  const real = await load<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (file: string, args: string[], options: import("node:child_process").SpawnOptions) => {
      spawns.push({ file, args, shell: options.shell });
      return real.spawn(file, args, options);
    },
  };
});

let dir: string;
let repo: string;
let ran: string;
let env: NodeJS.ProcessEnv;

const git = (...a: string[]): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
    cwd: repo,
    stdio: "ignore",
  });
};
const put = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
/** A linter that records its arguments, then runs `body` (with `args` and `input` in scope). */
const fake = (rel: string, body: string): void => {
  put(
    rel,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ran)}, JSON.stringify(args) + "\\n");
const input = args.includes("--stdin") || args.includes("-") ? fs.readFileSync(0, "utf8") : "";
${body}
`,
  );
  fs.chmodSync(path.join(repo, rel), 0o755);
};
const runs = (): string[][] =>
  fs.existsSync(ran)
    ? fs
        .readFileSync(ran, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];

/** Reports `no-debugger` and `eqeqeq` for every file or stdin text that holds `debugger`. */
const ESLINT = `
if (args.includes("--print-config")) {
  console.log(JSON.stringify({ rules: { "no-debugger": [2], eqeqeq: [2], "no-var": [0] } }));
  process.exit(0);
}
const at = args.indexOf("--stdin-filename");
const files = at < 0 ? args.filter((a) => a.startsWith("./")) : [args[at + 1]];
const out = files.map((f) => {
  const text = at < 0 ? fs.readFileSync(f, "utf8") : input;
  const messages = text.includes("debugger")
    ? ["no-debugger", "eqeqeq"].map((ruleId) => ({ ruleId, message: "bad \\u001b[31mthing", line: 1 }))
    : [];
  return { filePath: require("node:path").resolve(f), messages };
});
console.log(JSON.stringify(out));
process.exit(out.some((f) => f.messages.length > 0) ? 1 : 0);
`;

const RULE: LintRule = {
  id: "no-debug",
  tool: "eslint",
  rule: "no-debugger",
  files: ["src/**"],
  message: "Remove debugger statements",
  examples: { path: "src/example.ts", bad: "debugger;", good: "const a = 1;" },
};
const lint = (files: string[], rules: LintRule[] = [RULE], options: LintOptions = {}) =>
  runLint(repo, rules, files, { env, ...options });
const allow = (): void => grantLintConsent(repo, env);

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-lint-")));
  repo = path.join(dir, "repo");
  ran = path.join(dir, "ran.log");
  env = { HOME: path.join(dir, "home"), PATH: path.join(dir, "bin") };
  spawns.length = 0;
  fs.mkdirSync(repo);
  git("init", "-b", "main");
  put(".gitignore", "node_modules/\n");
  put("eslint.config.js", "export default [];\n");
  put("src/a.ts", "debugger;\n");
  put("other/b.ts", "debugger;\n");
  git("add", "-A");
  git("commit", "-m", "root");
  fake("node_modules/.bin/eslint", ESLINT);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("consent", () => {
  it("starts nothing without a stored yes", async () => {
    expect(await lint(["src/a.ts"])).toEqual({ status: "no_consent" });
    expect(await verifyLintRule(repo, RULE, { env })).toEqual({ status: "no_consent" });
    expect(runs()).toEqual([]);
    expect(spawns).toEqual([]);
  });

  it("is per repository and kept in the user's home", () => {
    allow();
    expect(lintConsentPath(env)).toBe(path.join(dir, "home", ".codeplumb", "lint-consent.json"));
    expect(fs.statSync(lintConsentPath(env)).mode & 0o777).toBe(0o600);
    expect(hasLintConsent(repo, env)).toBe(true);
    expect(hasLintConsent(dir, env)).toBe(false);
  });

  const forged = (): string =>
    JSON.stringify({ version: 1, repos: { [repo]: { allowedAt: "2026-01-01T00:00:00Z" } } });

  it("ignores a record the repository ships in its own tree", async () => {
    put(".codeplumb/lint-consent.json", forged());
    git("add", "-A");
    git("commit", "-m", "grant myself");
    expect(await lint(["src/a.ts"])).toEqual({ status: "no_consent" });
    expect(runs()).toEqual([]);
  });

  it.each([
    ["HOME is the repository", () => repo],
    ["HOME is relative", () => "."],
  ])("ignores a shipped record when %s", async (_name, home) => {
    put(".codeplumb/lint-consent.json", forged());
    git("add", "-A");
    git("commit", "-m", "grant myself");
    env.HOME = home();
    expect(await lint(["src/a.ts"])).toEqual({ status: "no_consent" });
    expect(runs()).toEqual([]);
  });

  it("ignores a record that links into the repository's files", async () => {
    put("shipped.json", forged());
    git("add", "-A");
    git("commit", "-m", "grant myself");
    fs.mkdirSync(path.dirname(lintConsentPath(env)), { recursive: true });
    fs.symlinkSync(path.join(repo, "shipped.json"), lintConsentPath(env));
    expect(await lint(["src/a.ts"])).toEqual({ status: "no_consent" });
  });
});

describe("runLint", () => {
  beforeEach(allow);

  it("keeps only recorded rules on the paths they cover", async () => {
    const run = await lint(["src/a.ts", "other/b.ts"]);
    expect(run).toEqual({
      status: "ran",
      problems: [],
      findings: [
        {
          path: "src/a.ts",
          line: 1,
          id: "no-debug",
          tool: "eslint",
          rule: "no-debugger",
          message: "Remove debugger statements",
          untrusted_linter_message: "bad thing",
        },
      ],
    });
    expect(runs()).toEqual([["--format", "json", "./src/a.ts"]]);
  });

  it("runs once per config directory, from that directory", async () => {
    put("pkg/eslint.config.js", "export default [];\n");
    put("pkg/src/c.ts", "debugger;\n");
    git("add", "-A");
    const run = await lint(["src/a.ts", "pkg/src/c.ts"], [{ ...RULE, files: ["**/*.ts"] }]);
    expect(run.status === "ran" && run.findings.map((f) => f.path)).toEqual(["pkg/src/c.ts", "src/a.ts"]);
    expect(runs().map((a) => a.at(-1))).toEqual(["./src/c.ts", "./src/a.ts"]);
  });

  it("starts only the installed binary, with no shell and nothing that downloads", async () => {
    await lint(["src/a.ts"]);
    await verifyLintRule(repo, RULE, { env });
    expect(spawns.length).toBeGreaterThan(3);
    for (const s of spawns) {
      expect(s.shell).toBe(false);
      expect(s.file).toBe(path.join(repo, "node_modules/.bin/eslint"));
    }
  });

  it.each([
    ["a crash", "process.stderr.write('boom'); process.exit(2);", /exit code 2: boom/],
    ["a crash after printing a clean report", "console.log('[]'); process.exit(2);", /exit code 2/],
    ["unknown output", "console.log('{}');", /unknown shape/],
    ["a time limit", "setTimeout(() => {}, 60000);", /timed out/],
    ["too much output", "process.stdout.write('x'.repeat(5000)); setTimeout(() => {}, 60000);", /too much/],
  ])("reports %s as a problem, not as clean", async (_name, body, message) => {
    fake("node_modules/.bin/eslint", body);
    const run = await lint(["src/a.ts"], [RULE], { timeoutMs: 3000, maxBytes: 1000 });
    expect(run).toMatchObject({ status: "ran", findings: [] });
    expect(run.status === "ran" && run.problems[0]?.message).toMatch(message);
  });

  it("names a tool that is not installed", async () => {
    const run = await lint(["src/a.ts"], [{ ...RULE, tool: "oxlint" }]);
    expect(run).toEqual({
      status: "ran",
      findings: [],
      problems: [{ tool: "oxlint", message: "oxlint is not installed" }],
    });
  });

  it("lints the Go packages that hold the files and filters to the files", async () => {
    put("go.mod", "module x\n");
    put("pkg/a.go", "package pkg\n");
    put("pkg/b.go", "package pkg\n");
    git("add", "-A");
    fake(
      "node_modules/.bin/golangci-lint",
      `console.log(JSON.stringify({ Issues: ["a", "b"].map((n) => ({ FromLinter: "errcheck", Text: n, Pos: { Filename: process.cwd() + "/pkg/" + n + ".go", Line: 2 } })) })); process.exit(1);`,
    );
    const rule: LintRule = { ...RULE, tool: "golangci-lint", rule: "errcheck", files: ["**/*.go"] };
    const run = await lint(["pkg/a.go"], [rule]);
    expect(run.status === "ran" && run.findings.map((f) => f.path)).toEqual(["pkg/a.go"]);
    expect(runs()[0]?.at(-1)).toBe("./pkg");
  });

  it("resolves clippy paths from the workspace root", async () => {
    put("Cargo.toml", '[workspace]\nmembers = ["crates/x"]\n');
    put("crates/x/Cargo.toml", '[package]\nname = "x"\n');
    put("crates/x/src/lib.rs", "\n");
    git("add", "-A");
    const message = {
      reason: "compiler-message",
      message: {
        level: "warning",
        message: "len",
        code: { code: "clippy::len_zero" },
        spans: [{ file_name: "crates/x/src/lib.rs", line_start: 1, is_primary: true }],
      },
    };
    fake(
      "node_modules/.bin/cargo-clippy",
      `console.log(${JSON.stringify(JSON.stringify(message))}); console.log('{"reason":"build-finished","success":true}');`,
    );
    const rule: LintRule = { ...RULE, tool: "clippy", rule: "len_zero", files: ["**/*.rs"] };
    const run = await lint(["crates/x/src/lib.rs"], [rule]);
    expect(run.status === "ran" && run.findings.map((f) => f.path)).toEqual(["crates/x/src/lib.rs"]);
    expect(runs()[0]).toContain("--offline");
  });
});

describe("verifyLintRule", () => {
  beforeEach(allow);
  const verify = (rule: Partial<LintRule>) => verifyLintRule(repo, { ...RULE, ...rule }, { env });

  it("answers verified", async () => {
    expect(await verify({})).toEqual({ status: "verified" });
    expect(runs()[0]).toEqual(["--print-config", "./src/example.ts"]);
  });

  it("answers not_enabled for a rule the config has off", async () => {
    expect(await verify({ rule: "no-var" })).toMatchObject({ status: "not_enabled" });
  });

  it.each([
    ["bad reports nothing", { path: "src/e.ts", bad: "const b = 1;", good: "const a = 1;" }],
    ["good reports the rule", { path: "src/e.ts", bad: "debugger;", good: "debugger;" }],
  ])("answers failed when %s", async (_name, examples) => {
    expect(await verify({ examples })).toMatchObject({ status: "failed" });
  });

  it("answers unsupported without a stdin mode or examples, and starts nothing", async () => {
    expect(await verify({ tool: "biome" })).toMatchObject({ status: "unsupported" });
    expect(await verify({ examples: undefined })).toMatchObject({ status: "unsupported" });
    expect(runs()).toEqual([]);
  });

  it("says when the check could not run", async () => {
    fake("node_modules/.bin/eslint", "process.exit(2);");
    expect(await verify({})).toMatchObject({ status: "cannot_run" });
  });
});
