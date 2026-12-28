// The team boundaries call of the Action (spec section 11, "Action team boundaries section"), shared by the comment
// script (run.ts) and the gate script (check.ts). It asks the installed CLI for the crossings of the team's groups and
// never lets the team token reach any other child or message.
import type { CrossingFinding, CrossRepoLine } from "./comment.js";
import type { Exec, ExecResult } from "./run.js";

/** What `codeplumb team boundaries --json` printed, as far as the Action uses it. */
export interface TeamBoundariesAnswer {
  crossings: CrossingFinding[];
  total: number;
  /** `check` only when the repo's mode says so; a missing or unknown value is `warn`. */
  mode: "warn" | "check";
}

export interface TeamContext {
  exec: Exec;
  /** The `codeplumb` binary. */
  codeplumb: string;
  cwd: string;
  base: string;
  head: string;
  /** The step's environment minus the team values: the child starts from it, so the team token reaches no other child. */
  plainEnv: NodeJS.ProcessEnv;
  /** A pull request from a fork gets no team call. */
  fork: boolean;
  /** Where a warning line goes. */
  log: (line: string) => void;
  /** Wraps the call to log how long it took. */
  timed?: <T>(label: string, f: () => Promise<T>) => Promise<T>;
}

/** The error of a failed child, with the last three lines of its stderr (at most 400 characters). */
export function failure(what: string, r: ExecResult): Error {
  const detail = r.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400);
  return new Error(`${what} failed (exit ${r.code})${detail ? `: ${detail}` : ""}`);
}

/**
 * The crossings that `codeplumb team boundaries --json` printed, or why they cannot be used. The text comes from the
 * team's groups and the repository, so each field is checked to be a string or a number before the comment sees it.
 */
export function parseTeamBoundaries(text: string): TeamBoundariesAnswer {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the answer was not JSON");
  }
  const list = (raw as { crossings?: unknown } | null)?.crossings;
  if (!Array.isArray(list)) throw new Error("the answer has no crossings");
  const strings = ["srcName", "srcPath", "srcGroup", "dstName", "dstPath", "dstGroup"] as const;
  const crossings = list.filter(
    (f): f is CrossingFinding =>
      typeof f === "object" &&
      f !== null &&
      strings.every((k) => typeof (f as Record<string, unknown>)[k] === "string") &&
      typeof (f as Record<string, unknown>).srcLine === "number" &&
      typeof (f as Record<string, unknown>).dstLine === "number",
  );
  const mode = (raw as { boundary_mode?: unknown }).boundary_mode === "check" ? "check" : "warn";
  return { crossings, total: crossings.length, mode };
}

/**
 * Team boundaries: only with the three team values and never for a fork (it has no secrets, and its code is not the
 * team's). The team token goes to the child as CODEPLUMB_TOKEN, the name `codeplumb` reads; the GitHub token is never in
 * that environment. Returns null when the team values are not all set, for a fork, or when the call failed: a failure
 * logs one `::warning title=CodePlumb::team boundaries unavailable: <reason>` line (the token removed) and never throws.
 */
export async function teamBoundaries(
  env: NodeJS.ProcessEnv,
  ctx: TeamContext,
): Promise<TeamBoundariesAnswer | null> {
  const teamServer = env.CODEPLUMB_TEAM_SERVER ?? "";
  const teamOrg = env.CODEPLUMB_TEAM_ORG ?? "";
  const teamToken = env.CODEPLUMB_TEAM_TOKEN ?? "";
  if (teamServer === "" || teamOrg === "" || teamToken === "" || ctx.fork) return null;
  const childEnv: NodeJS.ProcessEnv = { ...ctx.plainEnv };
  childEnv.CODEPLUMB_SERVER = teamServer;
  childEnv.CODEPLUMB_ORG = teamOrg;
  childEnv.CODEPLUMB_TOKEN = teamToken;
  const args = ["team", "boundaries", "--base", ctx.base, "--head", ctx.head, "--json"];
  const call = (): Promise<ExecResult> => ctx.exec(ctx.codeplumb, args, ctx.cwd, childEnv);
  try {
    const teamRun = await (ctx.timed ? ctx.timed("team boundaries", call) : call());
    if (teamRun.code !== 0) throw failure("codeplumb team boundaries", teamRun);
    return parseTeamBoundaries(teamRun.stdout);
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err))
      .split(teamToken)
      .join("***")
      .replace(/[\r\n]+/g, " ")
      .slice(0, 300);
    ctx.log(`::warning title=CodePlumb::team boundaries unavailable: ${reason}`);
    return null;
  }
}

const METHOD_RE = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|\*)$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
const LINES_MAX = 4000;

/**
 * The lines that `codeplumb team cross-repo --json` printed, or why they cannot be used. The text comes from a team
 * server through the CLI, so each field is checked here too: a line that is not exactly one of the two forms is
 * dropped. A line that names a repository is dropped unless `names` is true (the pull request's repository is
 * private); counts are always safe. Nothing here becomes a link.
 */
export function parseTeamCrossRepo(text: string, names: boolean): CrossRepoLine[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the answer was not JSON");
  }
  const list = (raw as { findings?: unknown } | null)?.findings;
  if (!Array.isArray(list)) throw new Error("the answer has no findings");
  const out: CrossRepoLine[] = [];
  for (const f of list.slice(0, LINES_MAX)) {
    if (typeof f !== "object" || f === null) continue;
    const o = f as Record<string, unknown>;
    const role = o.role;
    if (role !== "calls" && role !== "serves") continue;
    if (typeof o.method !== "string" || !METHOD_RE.test(o.method)) continue;
    if (typeof o.path !== "string" || !o.path.startsWith("/") || o.path.length > 4000) continue;
    if (typeof o.possible !== "boolean") continue;
    const base: Omit<CrossRepoLine, "repo" | "main" | "prs" | "repos"> = {
      role,
      method: o.method,
      path: o.path,
      possible: o.possible,
      // Only a `calls` line can be about a removed endpoint, and only the exact value `true` counts.
      ...(role === "calls" && o.removed === true ? { removed: true as const } : {}),
    };
    if (o.repo !== undefined) {
      if (!names || typeof o.repo !== "string" || !REPO_RE.test(o.repo)) continue;
      const prs = o.prs;
      if (
        typeof o.main !== "boolean" ||
        !Array.isArray(prs) ||
        prs.length > 1000 ||
        !prs.every((n) => Number.isInteger(n) && n >= 1)
      )
        continue;
      out.push({ ...base, repo: o.repo, main: o.main, prs: prs as number[] });
    } else if (typeof o.repos === "number" && Number.isInteger(o.repos) && o.repos >= 1) {
      out.push({ ...base, repos: o.repos });
    }
  }
  return out;
}

/** What the lookup needs beyond `TeamContext`: the pull request, as the event names it. */
export interface CrossRepoContext extends TeamContext {
  pr: number;
  owner: string;
  headRef: string;
  baseBranch: string;
  createdAt?: string;
  /** The pull request's repository is private, so its readers are its own: names and numbers may be shown. */
  names: boolean;
  /** A time limit for the child, in milliseconds. The child keeps its base pass inside it (`--limit-ms`). */
  limitMs?: number;
  /**
   * Called with why removed routes were not checked, when the child says so (`skipped` of its answer), and whether a
   * route may have been removed (`unchecked`: the note is then printed even when the section has no other line).
   * `unfinished`: the child was stopped at the Action's limit, so there is no answer at all.
   */
  onSkipped?: (why: CrossRepoSkipped | "unfinished", unchecked: boolean) => void;
}

/**
 * Why the child did not check removed routes: the store is too large, the check took too long, too many files, or the
 * base could not be read.
 */
export type CrossRepoSkipped = "large" | "slow" | "many" | "unread";

/** The `skipped` of the child's answer, only the values it knows; anything else is none. */
export function parseCrossRepoSkipped(text: string): CrossRepoSkipped | undefined {
  try {
    const v = (JSON.parse(text) as { skipped?: unknown } | null)?.skipped;
    return v === "large" || v === "slow" || v === "many" || v === "unread" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The `unchecked` of the child's answer: exactly `true`. */
export function parseCrossRepoUnchecked(text: string): boolean {
  try {
    return (JSON.parse(text) as { unchecked?: unknown } | null)?.unchecked === true;
  } catch {
    return false;
  }
}

/**
 * Callers in other repositories: only with the three team values and never for a fork. The team token goes to the child
 * as CODEPLUMB_TOKEN, as for the other team children. Returns the lines (possibly none), or null when it did not run
 * or failed; a failure is one plain log line (the token removed, no answer text) and never throws. Nothing here fails
 * the job.
 */
export async function teamCrossRepo(
  env: NodeJS.ProcessEnv,
  ctx: CrossRepoContext,
): Promise<CrossRepoLine[] | null> {
  const teamServer = env.CODEPLUMB_TEAM_SERVER ?? "";
  const teamOrg = env.CODEPLUMB_TEAM_ORG ?? "";
  const teamToken = env.CODEPLUMB_TEAM_TOKEN ?? "";
  if (teamServer === "" || teamOrg === "" || teamToken === "" || ctx.fork) return null;
  const childEnv: NodeJS.ProcessEnv = { ...ctx.plainEnv };
  childEnv.CODEPLUMB_SERVER = teamServer;
  childEnv.CODEPLUMB_ORG = teamOrg;
  childEnv.CODEPLUMB_TOKEN = teamToken;
  const args = [
    "team",
    "cross-repo",
    "--base",
    ctx.base,
    "--head",
    ctx.head,
    `--pr=${ctx.pr}`,
    `--owner=${ctx.owner}`,
    `--head-ref=${ctx.headRef}`,
    `--base-branch=${ctx.baseBranch}`,
    ...(ctx.createdAt ? [`--created-at=${ctx.createdAt}`] : []),
    ...(ctx.names ? ["--private"] : []),
    ...(ctx.limitMs === undefined ? [] : [`--limit-ms=${ctx.limitMs}`]),
    "--json",
  ];
  const call = (): Promise<ExecResult> => ctx.exec(ctx.codeplumb, args, ctx.cwd, childEnv, ctx.limitMs);
  try {
    const run = await (ctx.timed ? ctx.timed("team cross-repo", call) : call());
    if (run.timedOut === true) {
      ctx.onSkipped?.("unfinished", true);
      throw new Error("codeplumb team cross-repo timed out");
    }
    if (run.code !== 0) throw failure("codeplumb team cross-repo", run);
    if (run.stderr.trim() !== "")
      ctx.log(
        `codeplumb-action: ${run.stderr.trim().split("\n")[0]?.slice(0, 200)}`.split(teamToken).join("***"),
      );
    const lines = parseTeamCrossRepo(run.stdout, ctx.names);
    const skipped = parseCrossRepoSkipped(run.stdout);
    if (skipped !== undefined) ctx.onSkipped?.(skipped, parseCrossRepoUnchecked(run.stdout));
    return lines;
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err))
      .split(teamToken)
      .join("***")
      .replace(/[\r\n]+/g, " ")
      .slice(0, 300);
    ctx.log(`codeplumb-action: cross-repo lookup unavailable: ${reason}`);
    return null;
  }
}
