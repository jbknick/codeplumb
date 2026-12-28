// A git repository for the gate's end-to-end tests (also used by the check run's tests): a copy of
// fixtures/overlay-groups whose base commit holds `.codeplumb/rules.json` and whose head commit carries the given
// files, indexed with the built CLI. The commits have fixed dates, so their hashes are the same every run.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Group } from "../../packages/core/src/index.js";

const root = join(import.meta.dirname, "../..");

export interface GateRepoOptions {
  /** A scratch directory that exists; the repository is made inside it. */
  work: string;
  /** A plugin home with `bin/codeplumb` (scripts/testBundle.ts). */
  home: string;
  /** The `.codeplumb/rules.json` text of the base commit. */
  baseRules: string;
  /** The `.codeplumb/rules.json` text of the head commit, when the head changes the rules. */
  headRules?: string;
  /** More files of the base commit (a CODEOWNERS file, say), by repository-relative path. */
  baseFiles?: Record<string, string>;
  /** Files of the head commit, by repository-relative path. */
  headFiles: Record<string, string>;
  /** The `origin` remote URL (for the repository's name). */
  remote?: string;
}

export interface GateRepo {
  dir: string;
  base: string;
  head: string;
  /** The environment for `codeplumb` run in `dir`. */
  env: Record<string, string>;
}

/** The two groups of the fixture's groups.json as a version 2 rules file whose crossings check is `crossings`. */
export function fixtureRules(crossings: "off" | "warn" | "block"): string {
  const groups = JSON.parse(
    readFileSync(join(root, "fixtures/overlay-groups/groups.json"), "utf8"),
  ) as Group[];
  return `${JSON.stringify({ version: 2, groups, checks: { crossings } }, null, 2)}\n`;
}

/** The head file that makes `totalDue` in Orders call `formatPrice` in Catalog. */
export const INVOICE_EDITED = readFileSync(join(root, "fixtures/overlay-groups/invoice.edited.txt"), "utf8");

export function makeGateRepo(o: GateRepoOptions): GateRepo {
  const dir = join(o.work, "gate-repo");
  const data = join(o.work, "gate-data");
  const home = join(o.work, "gate-home");
  mkdirSync(home, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? "",
    CODEPLUMB_PRECISE: "off",
    HOME: home,
    CLAUDE_PLUGIN_DATA: data,
    CODEPLUMB_CREDENTIALS_FILE: join(o.work, "no-credentials.json"),
  };
  const git = (...args: string[]): string => {
    const r = spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "E2E",
        GIT_AUTHOR_EMAIL: "e2e@example.invalid",
        GIT_COMMITTER_NAME: "E2E",
        GIT_COMMITTER_EMAIL: "e2e@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
    });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (rel: string, text: string): void => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  if (spawnSync("cp", ["-R", join(root, "fixtures/overlay-groups"), dir]).status !== 0) {
    throw new Error("cannot copy the fixture");
  }
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("remote", "add", "origin", o.remote ?? "https://github.com/acme/overlay-groups.git");
  write(".codeplumb/rules.json", o.baseRules);
  for (const [rel, text] of Object.entries(o.baseFiles ?? {})) write(rel, text);
  git("add", "-A", "-f");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  if (o.headRules !== undefined) write(".codeplumb/rules.json", o.headRules);
  for (const [rel, text] of Object.entries(o.headFiles)) write(rel, text);
  git("add", "-A", "-f");
  git("commit", "-q", "-m", "head");
  const head = git("rev-parse", "HEAD");
  const init = spawnSync(join(o.home, "bin/codeplumb"), ["init"], { cwd: dir, encoding: "utf8", env });
  if (init.status !== 0) throw new Error(`codeplumb init failed: ${init.stderr}`);
  return { dir, base, head, env };
}
