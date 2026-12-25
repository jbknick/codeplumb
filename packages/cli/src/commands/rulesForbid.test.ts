import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePaths } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatRuleStats, runRulesBacktest, runRulesStats } from "./rules.js";

let dir: string;
let repo: string;
let out: string;
const g = (...a: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const put = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const RULE = { id: "no-inner-html", files: ["**/*.tsx"], regex: "dangerouslySetInnerHTML", message: "no" };

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-rules-forbid-")));
  vi.stubEnv("HOME", path.join(dir, "home"));
  vi.stubEnv("CLAUDE_PLUGIN_DATA", path.join(dir, "data"));
  repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  g("init", "-b", "main");
  put(".codeplumb/rules.json", JSON.stringify({ version: 1, forbid: [RULE] }));
  put("src/a.tsx", "const a = 1;\n");
  g("add", "-A");
  g("commit", "-m", "root");
  put("src/a.tsx", "const a = <p dangerouslySetInnerHTML={x} />;\n");
  g("add", "-A");
  g("commit", "-m", "bad");
  out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => {
    out += String(c);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("codeplumb rules backtest", () => {
  it("--rule prints rule, commits, hits and commitsWithHits as JSON", () => {
    expect(runRulesBacktest({ rule: "no-inner-html", json: true }, repo)).toBe(0);
    const j = JSON.parse(out);
    expect(Object.keys(j).sort()).toEqual(["commits", "commitsWithHits", "hits", "rule"]);
    expect(j).toMatchObject({ rule: "no-inner-html", commits: 2, commitsWithHits: 1 });
    expect(j.hits).toEqual([{ sha: g("rev-parse", "HEAD"), path: "src/a.tsx", line: 1 }]);
  });

  it("--file takes one rule as JSON text or as a file, and --commits limits the walk", () => {
    runRulesBacktest({ file: JSON.stringify(RULE), commits: "1", json: true }, repo);
    expect(JSON.parse(out)).toMatchObject({ commits: 1, commitsWithHits: 1 });
    out = "";
    put("r.json", JSON.stringify({ ...RULE, regex: "const a = 1" }));
    runRulesBacktest({ file: path.join(repo, "r.json"), json: true }, repo);
    expect(JSON.parse(out)).toMatchObject({ commits: 2, commitsWithHits: 1 });
  });

  it("refuses an unknown rule, an invalid rule and a bad --commits", () => {
    expect(() => runRulesBacktest({ rule: "nope" }, repo)).toThrow("Unknown forbid rule");
    expect(() => runRulesBacktest({ file: JSON.stringify({ ...RULE, regex: "(" }) }, repo)).toThrow(
      "not a forbid rule",
    );
    expect(() => runRulesBacktest({ rule: "no-inner-html", commits: "0" }, repo)).toThrow("--commits");
    expect(() => runRulesBacktest({}, repo)).toThrow("--rule");
  });
});

describe("codeplumb rules stats", () => {
  it("prints a rules-file error on stderr and exits non-zero, like the other subcommands", async () => {
    const { Command } = await import("commander");
    const { registerRules } = await import("./rules.js");
    fs.mkdirSync(path.join(repo, ".codeplumb"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".codeplumb", "rules.json"),
      JSON.stringify({
        version: 2,
        forbid: [{ id: "bad", files: ["src/**"], regex: "x", imports: ["moment"], message: "m" }],
      }),
    );
    expect(() => runRulesStats({ json: true }, repo)).toThrow(/bad/);
    let err = "";
    vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => {
      err += String(c);
      return true;
    });
    vi.spyOn(process, "cwd").mockReturnValue(repo);
    const saved = process.exitCode;
    try {
      await registerAndRun(Command, registerRules, ["stats"]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = saved;
    }
    expect(err).toMatch(/^codeplumb: .*bad.*rules\.json/m);
    expect(out).not.toContain("No forbid rules");
  });

  it("counts a fixture catch log and lists silent rules with zeros", () => {
    const logs = resolvePaths(repo).logsDir;
    fs.mkdirSync(logs, { recursive: true });
    const e = (event: string, key: string, rule = "no-inner-html") =>
      JSON.stringify({
        ts: "2026-12-01T00:00:00Z",
        session: "s",
        check: "forbid",
        key,
        path: "a",
        event,
        reprompted: true,
        rule,
      });
    fs.writeFileSync(
      path.join(logs, "catches.jsonl"),
      `${[e("caught", "k1"), e("fixed", "k1"), e("caught", "k2"), e("disputed", "k2")].join("\n")}\n`,
    );
    expect(runRulesStats({ json: true }, repo)).toBe(0);
    expect(JSON.parse(out)).toEqual([
      {
        rule: "no-inner-html",
        fired: 2,
        fixed: 1,
        overridden: 1,
        disputed: 1,
        uses: 1,
        files: 1,
        timed_out: false,
      },
    ]);
  });

  it("counts the uses a rule still has: 3 uses in 2 files, in the table and the JSON", () => {
    put(
      ".codeplumb/rules.json",
      JSON.stringify({ version: 1, forbid: [RULE], judgment: [{ id: "j", files: ["**"], text: "t" }] }),
    );
    put("src/a.tsx", "<p dangerouslySetInnerHTML={x} />\n<p dangerouslySetInnerHTML={y} />\n");
    put("src/b.tsx", "<p dangerouslySetInnerHTML={z} />\n");
    put("src/c.tsx", "const clean = 1;\n");
    put("src/notes.md", "dangerouslySetInnerHTML\n"); // outside the rule's globs
    put("node_modules/pkg/x.tsx", "dangerouslySetInnerHTML\n"); // excluded
    put("dist/y.tsx", "dangerouslySetInnerHTML\n"); // excluded
    expect(runRulesStats({ json: true }, repo)).toBe(0);
    const rows = JSON.parse(out);
    expect(rows).toEqual([
      { rule: "j", fired: 0, fixed: 0, overridden: 0, disputed: 0 },
      {
        rule: "no-inner-html",
        fired: 0,
        fixed: 0,
        overridden: 0,
        disputed: 0,
        uses: 3,
        files: 2,
        timed_out: false,
      },
    ]);
    out = "";
    runRulesStats({}, repo);
    const lines = out.trim().split("\n");
    expect(lines[0]).toMatch(/RULE\s+FIRED\s+FIXED\s+OVERRIDDEN\s+DISPUTED\s+USES\s+FILES/);
    expect(lines.find((l) => l.startsWith("no-inner-html"))).toMatch(/0\s+0\s+0\s+0\s+3\s+2$/);
    expect(lines.find((l) => l.startsWith("j "))).toMatch(/0\s+0\s+0\s+0\s+-\s+-$/);
  });

  it("counts an imports rule and prints nothing new without a forbid rule", () => {
    put(
      ".codeplumb/rules.json",
      JSON.stringify({
        version: 2,
        forbid: [{ id: "no-moment", files: ["src/**"], imports: ["moment"], message: "m" }],
      }),
    );
    put("src/a.ts", 'import m from "moment";\n');
    runRulesStats({ json: true }, repo);
    expect(JSON.parse(out)[0]).toMatchObject({ rule: "no-moment", uses: 1, files: 1, timed_out: false });
    out = "";
    put(
      ".codeplumb/rules.json",
      JSON.stringify({ version: 1, judgment: [{ id: "j", files: ["**"], text: "t" }] }),
    );
    runRulesStats({}, repo);
    expect(out).not.toMatch(/USES|FILES/);
    out = "";
    runRulesStats({ json: true }, repo);
    expect(JSON.parse(out)).toEqual([{ rule: "j", fired: 0, fixed: 0, overridden: 0, disputed: 0 }]);
  });

  it("a catastrophic pattern times out end to end: - in the table, null in the JSON, the other rule keeps its numbers", {
    timeout: 30_000,
  }, () => {
    put(
      ".codeplumb/rules.json",
      JSON.stringify({
        version: 1,
        forbid: [
          { id: "slow", files: ["src/**"], regex: "(a+)+$", message: "m" },
          { id: "fast", files: ["src/**"], regex: "TODO", message: "m" },
        ],
      }),
    );
    put("src/a.ts", `${"a".repeat(30)}!\n// TODO\n`);
    runRulesStats({ json: true }, repo);
    const rows = JSON.parse(out);
    expect(rows.find((r: { rule: string }) => r.rule === "slow")).toMatchObject({
      uses: null,
      files: null,
      timed_out: true,
    });
    expect(rows.find((r: { rule: string }) => r.rule === "fast")).toMatchObject({
      uses: 1,
      files: 1,
      timed_out: false,
    });
    out = "";
    runRulesStats({}, repo);
    const lines = out.trim().split("\n");
    expect(lines.find((l) => l.startsWith("slow"))).toMatch(/-\s+-$/);
    expect(lines.find((l) => l.startsWith("fast"))).toMatch(/1\s+1$/);
  });

  it("shows - for a rule that timed out", () => {
    const row = { fired: 0, fixed: 0, overridden: 0, disputed: 0 };
    const text = formatRuleStats([
      { rule: "slow", ...row, uses: null, files: null, timed_out: true },
      { rule: "fast", ...row, uses: 4, files: 2, timed_out: false },
    ]);
    expect(text.split("\n").find((l) => l.startsWith("slow"))).toMatch(/-\s+-$/);
    expect(text.split("\n").find((l) => l.startsWith("fast"))).toMatch(/4\s+2$/);
  });
});

async function registerAndRun(
  Command: typeof import("commander").Command,
  registerRules: typeof import("./rules.js").registerRules,
  args: string[],
): Promise<void> {
  const program = new Command().exitOverride();
  registerRules(program);
  await program.parseAsync(["node", "codeplumb", "rules", ...args]);
}
