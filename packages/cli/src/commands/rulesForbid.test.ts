import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePaths } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRulesBacktest, runRulesStats } from "./rules.js";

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
      { rule: "no-inner-html", fired: 2, fixed: 1, overridden: 1, disputed: 1 },
    ]);
  });
});
