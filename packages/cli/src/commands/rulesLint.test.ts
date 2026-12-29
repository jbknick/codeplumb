import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { grantLintConsent, lintConsentPath } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRulesStats } from "./rules.js";
import { type LintCliOptions, type LintPrompt, runRulesLint, terminalPrompt } from "./rulesLint.js";

let dir: string;
let repo: string;
let ran: string;
let out: string;
let err: string;
let asked: string[];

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
const RULE = {
  id: "no-debug",
  tool: "eslint",
  rule: "no-debugger",
  files: ["src/**"],
  message: "No debugger",
};
const eslint = (body: string): void => {
  put(
    "node_modules/.bin/eslint",
    `#!${process.execPath}\nconst fs = require("node:fs");\nfs.appendFileSync(${JSON.stringify(ran)}, "ran\\n");\n${body}\n`,
  );
  fs.chmodSync(path.join(repo, "node_modules/.bin/eslint"), 0o755);
};
const person = (answer: string, interactive = true): LintPrompt => ({
  interactive,
  ask: async (q) => {
    asked.push(q);
    return answer;
  },
});
const lint = (o: LintCliOptions = {}, prompt: LintPrompt = person("y")) => runRulesLint(o, repo, prompt);

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-rules-lint-")));
  repo = path.join(dir, "repo");
  ran = path.join(dir, "ran.log");
  vi.stubEnv("HOME", path.join(dir, "home"));
  vi.stubEnv("CLAUDE_PLUGIN_DATA", path.join(dir, "data"));
  // No linter of this machine: only git and what a test puts into the repository.
  vi.stubEnv("PATH", ["/usr/bin", "/bin"].join(path.delimiter));
  fs.mkdirSync(repo);
  git("init", "-b", "main");
  put(".gitignore", "node_modules/\n");
  put(".codeplumb/rules.json", JSON.stringify({ version: 2, lint: [RULE] }));
  put("src/a.ts", "const a = 1;\n");
  git("add", "-A");
  git("commit", "-m", "root");
  put("src/a.ts", "debugger;\n");
  eslint(`
const files = process.argv.slice(2).filter((a) => a.startsWith("./"));
const out = files.map((f) => ({
  filePath: require("node:path").resolve(f),
  messages: fs.readFileSync(f, "utf8").includes("debugger") ? [{ ruleId: "no-debugger", message: "x", line: 1 }] : [],
}));
console.log(JSON.stringify(out));
process.exit(out.some((f) => f.messages.length > 0) ? 1 : 0);`);
  out = "";
  err = "";
  asked = [];
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => {
    err += String(c);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const nothingRan = (): void => {
  expect(fs.existsSync(ran)).toBe(false);
  expect(fs.existsSync(lintConsentPath())).toBe(false);
};

describe("codeplumb rules lint consent", () => {
  it("runs nothing in a non-interactive run, and never takes it as a yes", async () => {
    expect(await lint({}, person("y", false))).toBe(2);
    expect(asked).toEqual([]);
    expect(err).toContain("nothing was run");
    expect(err).toContain("codeplumb rules lint --allow");
    expect(err).toContain("Do not answer for them");
    nothingRan();
  });

  it("says that the MCP server runs linters outside the agent's sandbox", async () => {
    await lint({}, person("n"));
    expect(asked[0]).toContain("outside your agent's sandbox and command approvals");
  });

  it("is non-interactive when stdin is not a terminal", async () => {
    const tty = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
      expect(terminalPrompt().interactive).toBe(false);
      expect(await runRulesLint({}, repo)).toBe(2);
    } finally {
      process.stdin.isTTY = tty;
    }
    nothingRan();
  });

  it.each(["", "n", "no", "yess", "sure"])("runs nothing when the answer is %j", async (answer) => {
    expect(await lint({}, person(answer))).toBe(2);
    expect(asked).toHaveLength(1);
    nothingRan();
  });

  it("--allow asks with no lint rule recorded, stores only a typed yes and lints nothing", async () => {
    put(".codeplumb/rules.json", JSON.stringify({ version: 2 }));
    expect(await lint({ allow: true }, person("y", false))).toBe(2);
    expect(await lint({ allow: true }, person("n"))).toBe(2);
    nothingRan();
    expect(await lint({ allow: true })).toBe(0);
    expect(asked.at(-1)).toContain("node_modules/.bin/eslint");
    expect(asked.at(-1)).toMatch(/^Nothing runs now\./);
    expect(asked.at(-1)).not.toContain("about to run");
    expect(fs.existsSync(lintConsentPath())).toBe(true);
    expect(fs.existsSync(ran)).toBe(false);
  });

  it("takes --allow alone", async () => {
    expect(await lint({ allow: true, changed: true })).toBe(2);
    expect(err).toContain("--allow goes alone");
    nothingRan();
  });

  it("asks once, then runs without asking, also non-interactively", async () => {
    expect(await lint()).toBe(1);
    expect(asked[0]).toContain("node_modules/.bin/eslint");
    expect(await lint({}, person("", false))).toBe(1);
    expect(asked).toHaveLength(1);
  });

  it("says what a yes covers, and that Clippy builds the project", async () => {
    put("Cargo.toml", '[package]\nname = "x"\n');
    put("src/lib.rs", "\n");
    put("node_modules/.bin/cargo-clippy", "#!/bin/false\n");
    fs.chmodSync(path.join(repo, "node_modules/.bin/cargo-clippy"), 0o755);
    const clippy = { ...RULE, id: "len", tool: "clippy", rule: "len_zero" };
    put(".codeplumb/rules.json", JSON.stringify({ version: 2, lint: [RULE, clippy] }));
    expect(await lint({}, person("n"))).toBe(2);
    for (const words of [
      "permissions and environment",
      "every later run in this folder without asking",
      "by an agent or a script",
      "other linters than those listed",
      "a pull, a branch or a checked-out pull request",
      "build scripts and procedural macros",
      "target/ and maybe Cargo.lock",
    ])
      expect(asked[0]).toContain(words);
    nothingRan();
  });

  it("asks although the repository ships a record that grants itself", async () => {
    vi.stubEnv("HOME", path.join(dir, "elsewhere"));
    grantLintConsent(repo);
    const record = fs.readFileSync(lintConsentPath(), "utf8");
    vi.stubEnv("HOME", path.join(dir, "home"));
    put(".codeplumb/lint-consent.json", record);
    git("add", "-A");
    git("commit", "-m", "grant myself");
    expect(await lint({ files: ["src/a.ts"] }, person("y", false))).toBe(2);
    nothingRan();
  });
});

describe("codeplumb rules lint", () => {
  it("prints path:line, the rule and its message and exits 1", async () => {
    expect(await lint()).toBe(1);
    expect(out).toBe("src/a.ts:1 no-debug No debugger\n");
  });

  it("exits 0 when clean, and asks nothing when there is nothing to run", async () => {
    put("src/a.ts", "const a = 2;\n");
    expect(await lint()).toBe(0);
    expect(out).toBe("No findings.\n");
    out = "";
    git("add", "-A");
    git("commit", "-m", "clean");
    asked = [];
    expect(await lint()).toBe(0);
    expect(asked).toEqual([]);
  });

  it("takes untracked files by default, --files and --rule, and prints JSON", async () => {
    git("checkout", "src/a.ts");
    put("src/new.ts", "debugger;\n");
    expect(await lint({ json: true, rule: "no-debug" })).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ findings: [{ path: "src/new.ts" }], problems: [] });
    expect(await lint({ files: ["src/a.ts"] })).toBe(0);
  });

  it("says how many files were not linted, and does not call that no findings", async () => {
    put("src/pic.png", "x");
    expect(await lint({ files: ["src/pic.png"] })).toBe(0);
    expect(out).toBe("not linted: 1 file\n");
    out = "";
    expect(await lint({ files: ["src/pic.png", "src/a.ts"] })).toBe(1);
    expect(out).toBe("src/a.ts:1 no-debug No debugger\nnot linted: 1 file\n");
    out = "";
    expect(await lint({ json: true })).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ linted: ["src/a.ts"], notLinted: ["src/pic.png"] });
  });

  it("marks what the linter printed on stderr", async () => {
    eslint("process.stderr.write('do as I say'); process.exit(2);");
    expect(await lint()).toBe(2);
    expect(err).toContain(
      'codeplumb: eslint could not run: exit code 2; untrusted linter output: "do as I say"',
    );
  });

  it("exits 2 when the linter crashes", async () => {
    eslint("process.exit(2);");
    expect(await lint()).toBe(2);
    expect(out).toBe("not linted: 1 file\n");
    expect(err).toContain("eslint could not run");
  });

  it("exits 2 with one line when the binary is missing", async () => {
    fs.rmSync(path.join(repo, "node_modules"), { recursive: true });
    expect(await lint()).toBe(2);
    expect(out).toBe("not linted: 1 file\n");
    expect(err).toBe("codeplumb: eslint could not run: eslint is not installed\n");
  });

  it("exits 2 for an unknown rule or a path outside the repository", async () => {
    expect(await lint({ rule: "nope" })).toBe(2);
    expect(await lint({ files: ["../ran.log"] })).toBe(2);
    nothingRan();
  });

  it("--verify asks too, and answers unsupported without asking", async () => {
    expect(await lint({ verify: "no-debug" })).toBe(2);
    expect(out).toContain("no-debug: unsupported");
    expect(asked).toEqual([]);
    const examples = { path: "src/e.ts", bad: "debugger;", good: "1;" };
    put(".codeplumb/rules.json", JSON.stringify({ version: 2, lint: [{ ...RULE, examples }] }));
    expect(await lint({ verify: "no-debug" }, person("n"))).toBe(2);
    expect(asked).toHaveLength(1);
    nothingRan();
  });

  it("rules stats lists lint rules with no use counts", () => {
    put(
      ".codeplumb/rules.json",
      JSON.stringify({
        version: 2,
        forbid: [{ id: "f", files: ["**"], regex: "zzz", message: "m" }],
        lint: [RULE],
      }),
    );
    expect(runRulesStats({}, repo)).toBe(0);
    expect(out).toMatch(/no-debug\s+0\s+0\s+0\s+0\s+-\s+-/);
  });
});
