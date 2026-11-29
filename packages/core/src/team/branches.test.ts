import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GantryError } from "../errors.js";
import { branchStartedAt, branchTip, defaultBranch, mergeBase } from "./branches.js";

// Temporary git repos with fixed authors and dates, so every sha and time is the same on every run.
const DATES = [
  "2026-01-01T00:00:00Z",
  "2026-01-02T00:00:00Z",
  "2026-01-03T00:00:00Z",
  "2026-01-04T00:00:00Z",
];

let work: string;
let clock = 0;

function git(cwd: string, ...args: string[]): string {
  const date = DATES[Math.min(clock, DATES.length - 1)] as string;
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A commit of one file, dated by `clock`. */
function commit(cwd: string, file: string, text: string, at: number): string {
  clock = at;
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", `edit ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

function repo(name: string): string {
  const dir = join(work, name);
  spawnSync("mkdir", ["-p", dir]);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  return dir;
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "gantry-branches-"));
});
afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("defaultBranch", () => {
  it("uses the hint when one is given, even when origin/HEAD names another branch", () => {
    const dir = repo("hint");
    commit(dir, "a.txt", "a", 0);
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    expect(defaultBranch(dir, "develop")).toBe("develop");
  });

  it("reads the short name of origin/HEAD when there is no hint", () => {
    const dir = repo("origin-head");
    commit(dir, "a.txt", "a", 0);
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    expect(defaultBranch(dir)).toBe("trunk");
    expect(defaultBranch(dir, "")).toBe("trunk");
  });

  it("throws no_default_branch, naming the flag to pass, when there is neither", () => {
    const dir = repo("none");
    commit(dir, "a.txt", "a", 0);
    let caught: unknown;
    try {
      defaultBranch(dir);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GantryError);
    expect(caught).toMatchObject({
      code: "no_default_branch",
      message: "cannot find the default branch: pass --base-branch",
    });
  });
});

describe("mergeBase", () => {
  it("finds the commit where a branch left the base, using origin/<base> when it exists", () => {
    const dir = repo("merge-base");
    const root = commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "-b", "feat/x");
    commit(dir, "b.txt", "b", 1);
    git(dir, "checkout", "-q", "main");
    const advanced = commit(dir, "c.txt", "c", 2);
    // origin/main is further along than the local main, and the merge base is the same either way
    git(dir, "update-ref", "refs/remotes/origin/main", advanced);
    expect(mergeBase(dir, "main", "feat/x")).toBe(root);
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    expect(mergeBase(dir, "main", "feat/x")).toBe(root);
  });

  it("prefers origin/<base> over a stale local base", () => {
    const dir = repo("prefer-origin");
    const root = commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "-b", "feat/x");
    commit(dir, "b.txt", "b", 1);
    const tip = git(dir, "rev-parse", "HEAD");
    // origin/main already contains the branch; the local main is still at the root
    git(dir, "update-ref", "refs/remotes/origin/main", tip);
    expect(mergeBase(dir, "main", "feat/x")).toBe(tip);
    expect(git(dir, "rev-parse", "main")).toBe(root);
  });

  it("returns null when git finds no merge base", () => {
    const dir = repo("no-merge-base");
    commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "--orphan", "unrelated");
    commit(dir, "b.txt", "b", 1);
    expect(mergeBase(dir, "main", "unrelated")).toBeNull();
  });

  it("returns null for a base that does not exist", () => {
    const dir = repo("no-base");
    commit(dir, "a.txt", "a", 0);
    expect(mergeBase(dir, "nope", "main")).toBeNull();
  });
});

describe("branchTip and branchStartedAt", () => {
  it("takes the local branch, else origin/<name>, else nothing", () => {
    const dir = repo("tip");
    commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "-b", "feat/x");
    const tip = commit(dir, "b.txt", "b", 1);
    git(dir, "checkout", "-q", "main");
    expect(branchTip(dir, "feat/x")).toBe(tip);
    git(dir, "update-ref", "refs/remotes/origin/feat/y", tip);
    expect(branchTip(dir, "feat/y")).toBe(tip);
    expect(branchTip(dir, "feat/z")).toBeUndefined();
  });

  it("is the committer time of the first commit after the merge base, in UTC", () => {
    const dir = repo("started");
    const root = commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "-b", "feat/x");
    commit(dir, "b.txt", "b", 1);
    const tip = commit(dir, "c.txt", "c", 2);
    expect(branchStartedAt(dir, root, tip)).toBe("2026-01-02T00:00:00.000Z");
  });

  it("is the tip's committer time when the branch has no commit of its own", () => {
    const dir = repo("started-empty");
    const root = commit(dir, "a.txt", "a", 1);
    expect(branchStartedAt(dir, root, root)).toBe("2026-01-02T00:00:00.000Z");
  });
});
