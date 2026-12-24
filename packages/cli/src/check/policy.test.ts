import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({ calls: [] as string[][] }));
vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: ((cmd: string, args: string[], ...rest: unknown[]) => {
      spawned.calls.push(args ?? []);
      return (actual.spawnSync as (...a: unknown[]) => unknown)(cmd, args, ...rest);
    }) as typeof actual.spawnSync,
  };
});

import { loadPolicy, POLICY_FILES } from "./policy.js";

let repo: string;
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
const rules = (crossings: string): string =>
  JSON.stringify({ version: 2, groups: [], checks: { crossings } });

let base: string;
let head: string;
beforeEach(() => {
  repo = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-policy-"));
  g("init", "-b", "main");
  put(".codeplumb/rules.json", rules("block"));
  put("CODEOWNERS", "* @lead\n");
  g("add", "-A");
  g("commit", "-m", "base");
  base = g("rev-parse", "HEAD");
  put(".codeplumb/rules.json", rules("warn"));
  g("commit", "-am", "loosen");
  head = g("rev-parse", "HEAD");
  put(".codeplumb/rules.json", rules("off"));
  spawned.calls.length = 0;
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

describe("loadPolicy", () => {
  it("reads rules from the given commit, not the head or the working tree", () => {
    const p = loadPolicy(repo, base);
    expect(p.ref).toBe(base);
    expect(p.rules.checks.crossings).toBe("block");
    expect(p.read("CODEOWNERS")).toBe("* @lead\n");
    expect(p.read("docs/CODEOWNERS")).toBeUndefined();
  });

  it("reads exactly the commit it is given, not its merge-base", () => {
    g("checkout", "-q", "-f", base);
    g("checkout", "-q", "-b", "side");
    put("x.txt", "x");
    g("add", "-A");
    g("commit", "-m", "side");
    expect(loadPolicy(repo, head).rules.checks.crossings).toBe("warn");
    expect(loadPolicy(repo, head).ref).toBe(head);
  });

  it("a missing rules file gives empty rules", () => {
    const root = g("rev-list", "--max-parents=0", "HEAD");
    g("checkout", "-q", "--orphan", "bare");
    g("rm", "-rfq", ".");
    put("a.txt", "a");
    g("add", "-A");
    g("commit", "-m", "bare");
    const p = loadPolicy(repo, g("rev-parse", "HEAD"));
    expect(root).toBeTruthy();
    expect(p.rules.checks).toEqual({
      cycles: "warn",
      duplicates: "warn",
      suppressions: "warn",
      crossings: "warn",
      forbid: "warn",
    });
    expect(p.rulesError).toBeUndefined();
  });

  it("an invalid rules file gives empty rules and a one-line rulesError", () => {
    put(".codeplumb/rules.json", JSON.stringify({ version: 2, checks: { crossings: "nope" } }));
    g("commit", "-am", "bad");
    const sha = g("rev-parse", "HEAD");
    const p = loadPolicy(repo, sha);
    expect(p.rules.checks.crossings).toBe("warn");
    expect(p.rulesError).toMatch(
      new RegExp(`^rules\\.json at ${sha.slice(0, 12)} is invalid: .+; nothing blocks$`),
    );
    expect(p.rulesError).not.toContain("\n");
  });

  it("a rules file too large to read fails instead of reading as absent", () => {
    put(".codeplumb/rules.json", " ".repeat(64 * 1024 * 1024 + 1));
    g("commit", "-am", "huge");
    expect(() => loadPolicy(repo, g("rev-parse", "HEAD"))).toThrow(
      /^\.codeplumb\/rules\.json at [0-9a-f]{12} is too large to read$/,
    );
  });

  it("reads every policy file with one git cat-file call", () => {
    spawned.calls.length = 0;
    const p = loadPolicy(repo, base);
    for (const f of POLICY_FILES) p.read(f);
    const gitCalls = spawned.calls.filter((a) => a.includes("cat-file") || a.includes("show"));
    expect(gitCalls.filter((a) => a.includes("cat-file"))).toHaveLength(1);
    expect(gitCalls.filter((a) => a.includes("show"))).toHaveLength(0);
  });
});
