// The team boundaries call of the Action (spec section 11, "Action team boundaries section"), shared by the comment
// script (run.ts) and the gate script (check.ts). It asks the installed CLI for the crossings of the team's groups and
// never lets the team token reach any other child or message.
import type { CrossingFinding } from "./comment.js";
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
