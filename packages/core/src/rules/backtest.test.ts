import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backtestForbid } from "./backtest.js";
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

  it("counts changed files the rule's globs match but forbid rules never cover (#392)", () => {
    const r = RulesSchema.parse({
      version: 1,
      forbid: [
        { id: "no-cursor", files: [".cursor/**", "**/*.md"], regex: "secret", message: "m" },
        { id: "src-only", files: ["src/**"], regex: "secret", message: "m" },
      ],
    }).forbid;
    put(".cursor/rules/a.mdc", "secret\n");
    put("docs/a.md", "secret\n");
    put("src/a.ts", "ok\n");
    commit("root");
    const [cursor, srcOnly] = backtestForbid(dir, r, 50);
    expect(cursor?.hits).toEqual([]);
    expect(cursor?.notScanned).toBe(2);
    expect(srcOnly?.notScanned).toBeUndefined();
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
