import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CodePlumbError } from "../errors.js";
import {
  branchStartedAt,
  branchTip,
  currentBaseBranch,
  currentBranch,
  defaultBranch,
  hasUncommittedEdits,
  mergeBase,
  resolveDefaultBranch,
} from "./branches.js";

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
  work = mkdtempSync(join(tmpdir(), "codeplumb-branches-"));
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
    expect(caught).toBeInstanceOf(CodePlumbError);
    expect(caught).toMatchObject({
      code: "no_default_branch",
      message: "cannot find the default branch: pass --base-branch",
    });
  });
});

describe("resolveDefaultBranch", () => {
  it("prefers origin/HEAD when set", () => {
    const dir = repo("resolve-origin");
    commit(dir, "a.txt", "a", 0);
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    expect(resolveDefaultBranch(dir)).toBe("trunk");
  });

  it("falls back to main when origin/HEAD is unset", () => {
    const dir = repo("resolve-main");
    commit(dir, "a.txt", "a", 0);
    expect(resolveDefaultBranch(dir)).toBe("main");
  });

  it("falls back to master when neither origin/HEAD nor main exists", () => {
    const dir = join(work, "resolve-master");
    spawnSync("mkdir", ["-p", dir]);
    git(dir, "init", "-q", "-b", "master");
    git(dir, "config", "commit.gpgsign", "false");
    commit(dir, "a.txt", "a", 0);
    expect(resolveDefaultBranch(dir)).toBe("master");
  });
});

describe("hasUncommittedEdits", () => {
  it("returns false for a clean tree and true for untracked or modified files", () => {
    const dir = repo("dirty-check");
    commit(dir, "a.txt", "a", 0);
    expect(hasUncommittedEdits(dir)).toBe(false);
    writeFileSync(join(dir, "b.txt"), "new");
    expect(hasUncommittedEdits(dir)).toBe(true);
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

describe("currentBranch", () => {
  it("is the short name of the checked-out branch", () => {
    const dir = repo("current");
    commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "-b", "feat/x");
    expect(currentBranch(dir)).toBe("feat/x");
  });

  it("is null when HEAD is detached", () => {
    const dir = repo("detached");
    const sha = commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "--detach", sha);
    expect(currentBranch(dir)).toBeNull();
  });

  it("is null when the directory is not a git repo or has no commit", () => {
    const empty = repo("no-commit");
    expect(currentBranch(empty)).toBeNull();
    expect(currentBranch(work)).toBeNull();
  });
});

describe("currentBaseBranch", () => {
  const sets = [
    { head_ref: "feat/other", base_branch: "main", source: "pr" as const },
    { head_ref: "feat/x", base_branch: "release/1", source: "pr" as const },
  ];

  it("takes the base branch of the cached change set for the current branch, ahead of origin HEAD", () => {
    const dir = repo("base-cached");
    commit(dir, "a.txt", "a", 0);
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    git(dir, "checkout", "-q", "-b", "feat/x");
    expect(currentBaseBranch(dir, sets)).toBe("release/1");
  });

  it("prefers the pull request over a branch change set of the same head, in either order", () => {
    const dir = repo("base-pr-first");
    commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "-b", "feat/x");
    const pr = { head_ref: "feat/x", base_branch: "release/1", source: "pr" as const };
    const branch = { head_ref: "feat/x", base_branch: "main", source: "branch" as const };
    expect(currentBaseBranch(dir, [branch, pr])).toBe("release/1");
    expect(currentBaseBranch(dir, [pr, branch])).toBe("release/1");
    expect(currentBaseBranch(dir, [branch])).toBe("main");
  });

  it("does not depend on the order of the sets: a pull request first, then the lowest id", () => {
    const dir = repo("base-order");
    commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "-b", "feat/x");
    const a = {
      id: "cs:branch:o/r:a",
      head_ref: "feat/x",
      base_branch: "release/1",
      source: "branch" as const,
    };
    const b = { id: "cs:branch:o/r:b", head_ref: "feat/x", base_branch: "main", source: "branch" as const };
    expect(currentBaseBranch(dir, [a, b])).toBe("release/1");
    expect(currentBaseBranch(dir, [b, a])).toBe("release/1");
    const pr2 = { id: "cs:pr:o/r#2", head_ref: "feat/x", base_branch: "next", source: "pr" as const };
    const pr10 = { id: "cs:pr:o/r#10", head_ref: "feat/x", base_branch: "main", source: "pr" as const };
    expect(currentBaseBranch(dir, [b, pr2, a, pr10])).toBe("main");
    expect(currentBaseBranch(dir, [pr2, pr10, b])).toBe("main");
  });

  it("takes the branch from the caller when it gives one, and a null branch means detached", () => {
    const dir = repo("base-given-branch");
    commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "-b", "feat/x");
    expect(currentBaseBranch(dir, sets, "feat/other")).toBe("main");
    expect(currentBaseBranch(dir, sets, null)).toBeNull();
  });

  it("falls back to the default branch (origin HEAD) when no change set is for the current branch", () => {
    const dir = repo("base-origin");
    commit(dir, "a.txt", "a", 0);
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    git(dir, "checkout", "-q", "-b", "feat/unknown");
    expect(currentBaseBranch(dir, sets)).toBe("trunk");
    expect(currentBaseBranch(dir, [])).toBe("trunk");
  });

  it("uses origin HEAD when HEAD is detached, even if a change set has an empty head_ref", () => {
    const dir = repo("base-detached");
    const sha = commit(dir, "a.txt", "a", 0);
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    git(dir, "checkout", "-q", "--detach", sha);
    expect(currentBaseBranch(dir, [{ head_ref: "", base_branch: "main", source: "pr" }])).toBe("trunk");
  });

  it("is null when there is neither a change set nor a default branch", () => {
    const dir = repo("base-none");
    commit(dir, "a.txt", "a", 0);
    git(dir, "checkout", "-q", "-b", "feat/unknown");
    expect(currentBaseBranch(dir, sets)).toBeNull();
  });
});
