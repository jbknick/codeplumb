import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** One commit: file edits, then a message. A `null` file text deletes the file. */
export interface CommitSpec {
  /** Names the commit in `History.shas`. */
  label: string;
  message: string;
  /** Files to write (path to text) or delete (path to `null`). */
  files?: Record<string, string | null>;
  /** `git mv old new` before `files` is applied (the content edit after a rename goes in `files`). */
  renames?: Record<string, string>;
  /**
   * Submodule entries to set (path to the commit id it points at) or remove (path to `null`). Only the gitlink is
   * recorded, over an empty directory, as in a checkout that did not initialize the submodule.
   */
  submodules?: Record<string, string | null>;
  /** Committer and author date as `git` reads it, for example `2026-03-01T10:00:00+0200`. Default: one day per step. */
  date?: string;
}

/** A real merge commit (`Merge pull request #N from <from>`, the title as the body) of a side branch of commits. */
export interface MergeSpec {
  label: string;
  merge: { pr: number; from: string; title: string; commits: CommitSpec[] };
  date?: string;
}

export type HistoryStep = CommitSpec | MergeSpec;

export interface History {
  dir: string;
  /** The full sha of each labeled commit (a merge commit under its own label). */
  shas: Record<string, string>;
  git(args: string[]): string;
  cleanup(): void;
}

const DAY = 24 * 3600;
const START = Date.UTC(2026, 0, 1) / 1000;

/**
 * Builds a temporary git repository on branch `main` from `steps`, in order (a merge step needs an earlier commit). No network and no global git config is
 * read. Every commit gets a fixed, increasing date unless the step sets one, so the history is the same on each run.
 */
export function buildHistory(steps: readonly HistoryStep[]): History {
  const dir = mkdtempSync(join(tmpdir(), "codeplumb-origin-"));
  let tick = 0;
  const nextDate = (): string => `${START + ++tick * DAY} +0000`;
  const run = (args: string[], date?: string): string =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
      },
    }).trim();
  const shas: Record<string, string> = {};
  const commit = (c: CommitSpec): void => {
    for (const [from, to] of Object.entries(c.renames ?? {})) {
      mkdirSync(dirname(join(dir, to)), { recursive: true });
      run(["mv", from, to]);
    }
    for (const [path, sha] of Object.entries(c.submodules ?? {})) {
      if (sha !== null) continue;
      run(["update-index", "--force-remove", path]);
      rmSync(join(dir, path), { recursive: true, force: true });
    }
    for (const [path, text] of Object.entries(c.files ?? {})) {
      const file = join(dir, path);
      if (text === null) {
        rmSync(file, { force: true });
      } else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
      }
    }
    run(["add", "-A"]);
    for (const [path, sha] of Object.entries(c.submodules ?? {})) {
      if (sha === null) continue;
      mkdirSync(join(dir, path), { recursive: true });
      run(["update-index", "--add", "--cacheinfo", `160000,${sha},${path}`]);
    }
    run(["commit", "--allow-empty", "-q", "-m", c.message], c.date ?? nextDate());
    shas[c.label] = run(["rev-parse", "HEAD"]);
  };

  run(["init", "-q", "-b", "main"]);
  run(["config", "commit.gpgsign", "false"]);
  run(["config", "core.autocrlf", "false"]);
  for (const [i, step] of steps.entries()) {
    if (!("merge" in step)) {
      commit(step);
      continue;
    }
    const { pr, from, title, commits } = step.merge;
    const branch = `side-${i}`;
    run(["checkout", "-q", "-b", branch]);
    for (const c of commits) commit(c);
    run(["checkout", "-q", "main"]);
    run(
      ["merge", "--no-ff", "-q", "-m", `Merge pull request #${pr} from ${from}`, "-m", title, branch],
      step.date ?? nextDate(),
    );
    run(["branch", "-q", "-D", branch]);
    shas[step.label] = run(["rev-parse", "HEAD"]);
  }
  return {
    dir,
    shas,
    git: (args) => run(args),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
