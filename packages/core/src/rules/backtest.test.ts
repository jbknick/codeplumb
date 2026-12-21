import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backtestForbid, backtestRunBudgetMs } from "./backtest.js";
import { RulesSchema } from "./schema.js";

let dir: string;
const g = (...a: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const put = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const commit = (msg: string): string => {
  g("add", "-A");
  g("commit", "-m", msg);
  return g("rev-parse", "HEAD");
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-backtest-")));
  g("init", "-b", "main");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const rules = RulesSchema.parse({
  version: 1,
  forbid: [
    { id: "no-inner-html", files: ["**/*.tsx"], regex: "dangerouslySetInnerHTML", message: "m" },
    { id: "no-todo", files: ["**/*.ts"], regex: "TODO", message: "m" },
  ],
}).forbid;

describe("backtestForbid", () => {
  it("reports the hits of each commit, the root commit against nothing", () => {
    put("src/a.tsx", "export const A = () => <p dangerouslySetInnerHTML={x} />;\n");
    put("src/b.ts", "export const b = 1;\n");
    const c1 = commit("root");
    put("src/b.ts", "export const b = 1;\n// TODO fix\n");
    put("src/a.tsx", "export const A = () => <p dangerouslySetInnerHTML={x} />;\n// edit\n");
    const c2 = commit("edit");
    put(
      "src/a.tsx",
      "export const A = () => <p dangerouslySetInnerHTML={x} />;\n// edit\nconst z = <i dangerouslySetInnerHTML={y} />;\n",
    );
    put(".env", "TODO=1\n");
    const c3 = commit("add");
    const [html, todo] = backtestForbid(dir, rules, 50);
    expect(html).toEqual({
      rule: "no-inner-html",
      commits: 3,
      hits: [
        { sha: c3, path: "src/a.tsx", line: 3 },
        { sha: c1, path: "src/a.tsx", line: 1 },
      ],
      commitsWithHits: 2,
    });
    expect(todo).toEqual({
      rule: "no-todo",
      commits: 3,
      hits: [{ sha: c2, path: "src/b.ts", line: 2 }],
      commitsWithHits: 1,
    });
  });

  it("finds a line of exactly N characters with ^ and no m flag (#391)", () => {
    const r = RulesSchema.parse({
      version: 1,
      forbid: [{ id: "max-20-columns", files: ["**/*.java"], regex: "^.{21}", message: "m" }],
    }).forbid;
    put("A.java", `class A {\n  int x;\n}\n`);
    commit("root");
    put("A.java", `class A {\n  int x;\n  String s = "${"y".repeat(21)}";\n}\n`);
    const c2 = commit("long line");
    const [res] = backtestForbid(dir, r, 50);
    expect(res?.hits).toEqual([{ sha: c2, path: "A.java", line: 3 }]);
    expect(res?.skipped).toBeUndefined();
  });

  it("gives a longer run more regex time, up to a cap", () => {
    expect(backtestRunBudgetMs(50)).toBe(7500);
    expect(backtestRunBudgetMs(1000)).toBe(55_000);
    expect(backtestRunBudgetMs(100_000)).toBe(60_000);
  });

  it("looks only at the last n commits", () => {
    put("src/a.tsx", "dangerouslySetInnerHTML\n");
    commit("root");
    put("src/c.ts", "x\n");
    commit("two");
    const [html] = backtestForbid(dir, rules, 1);
    expect(html?.commits).toBe(1);
    expect(html?.hits).toEqual([]);
  });

  it("skips files over 1 MiB", () => {
    put("src/big.ts", `// TODO\n${"x".repeat(1024 * 1024)}\n`);
    commit("root");
    const [, todo] = backtestForbid(dir, rules, 5);
    expect(todo?.hits).toEqual([]);
  });
});
