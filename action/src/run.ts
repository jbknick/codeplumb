// The Action's script (issue #282), bundled into the release tarball as dist/action.js. It runs after the install and
// index steps of action.yml: it asks the installed CLI for the review and the duplicates of the pull request, builds
// the comment and posts it. No model calls. It fails open: a CodePlumb error (a failed install, index, embed or review,
// or a review that is not JSON) is logged as a warning and the comment says that the analysis failed and why; a comment
// that cannot be posted never fails the job either, the body goes to the job summary instead. Only a misconfigured
// workflow (no base and head to review) fails the job, and a repo whose team set the boundary mode to `check`: a pull
// request that crosses a team boundary fails the job after the comment is posted (`finishRun`). That failure is a
// returned result, never a thrown error, so it prints no `::error` line and posts no failure comment.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  buildBoundarySummary,
  buildComment,
  buildFailureComment,
  type CollisionFinding,
  type CommentInput,
  type CrossingFinding,
  type DuplicatesJson,
  type GateResult,
  type LandingOrder,
  landingWarning,
  parseGateResult,
  type ReviewJson,
} from "./comment.js";
import { type CommentResult, GithubComments } from "./github.js";
import { handOffPath } from "./handoff.js";
import { detectOrigin } from "./origin.js";
import { findOverlap } from "./overlap.js";
import { buildRecipeState, NO_RECIPE, parseDrift } from "./recipe.js";
import { failure, teamBoundaries, teamCrossRepo } from "./team.js";
import { tokenWatch, withoutGithubTokens } from "./token.js";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The time limit passed and the child was killed. */
  timedOut?: true;
}
/** `env` replaces the child's whole environment; without it the child inherits this process's. */
export type Exec = (
  file: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
) => Promise<ExecResult>;

/**
 * Runs a program and collects its output; a program that cannot start is a result with code 127, not a throw. With a
 * time limit the child leads its own process group, which is killed when the limit passes (git's helpers go with it).
 */
export const defaultExec: Exec = (file, args, cwd, env, timeoutMs) =>
  new Promise((resolve) => {
    const limited = timeoutMs !== undefined;
    const child = spawn(file, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      ...(env ? { env } : {}),
      ...(limited ? { detached: true } : {}),
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    if (limited) {
      timer = setTimeout(() => {
        timedOut = true;
        // SIGTERM lets git remove its lock files; whatever is left after that is killed.
        kill("SIGTERM");
        timer = setTimeout(() => {
          kill("SIGKILL");
          child.stdout.destroy();
          child.stderr.destroy();
        }, 500);
      }, timeoutMs);
    }
    const done = (result: ExecResult): void => {
      clearTimeout(timer);
      resolve(timedOut ? { ...result, timedOut: true } : result);
    };
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", (e) => done({ code: 127, stdout: "", stderr: String(e.message) }));
    child.on("close", (code) =>
      done({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }),
    );
  });

export interface RunDeps {
  exec?: Exec;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Where log lines go (workflow commands such as `::notice::` are lines of stdout). */
  log?: (line: string) => void;
  /** Milliseconds clock for the timings in the log. */
  now?: () => number;
  cwd?: string;
  /** The time limit of the open pull request lookup (`overlap.ts`); 20 s without it. */
  overlapLimitMs?: number;
  /** The time limit of the cross-repo child; 180 s without it. */
  crossRepoLimitMs?: number;
  /** The time limit of the possible causes lookup of a fix (`origin.ts`); 15 s without it. */
  originLookupLimitMs?: number;
  /** The time limit of the possible causes child (`origin.ts`); 2 minutes without it. */
  originLimitMs?: number;
}

export interface RunResult {
  /** `created` or `updated` when a comment was posted, `summary` when the body went to the job summary. */
  comment: "created" | "updated" | "summary";
  url: string;
  body: string;
  /** Why no comment was posted, when `comment` is `summary`. */
  reason?: string;
  /**
   * The boundary check of the repo: `failed` when its mode is `check` and the pull request crosses a team boundary,
   * `passed` when the mode is `check` and it does not, `off` otherwise (mode `warn`, the input `off`, a fork, no team
   * values, or a pull that failed). `finishRun` turns it into the summary, the output and the exit code.
   */
  boundaryCheck: BoundaryCheck;
  /** The crossings behind a `failed` check, in the order the CLI printed them. Empty otherwise. */
  boundaryCrossings: CrossingFinding[];
  /**
   * The collisions of this pull request with the other open change sets, as `codeplumb team collisions --json` printed
   * them (all tiers, in its order), for the upload step to hand over. Empty when they were not asked for, the pull
   * failed or the run is a fork's.
   */
  collisions: CollisionFinding[];
}

export type BoundaryCheck = "passed" | "failed" | "off";

export interface PullRequestPayload {
  number?: number;
  /** Untrusted text: the pull request's title. */
  title?: string;
  base?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
  user?: { login?: string } | null;
  created_at?: string;
}
export interface EventPayload {
  pull_request?: PullRequestPayload;
  number?: number;
  /** The repository the event is for; `private` decides who may be named in the cross-repo sections. */
  repository?: { private?: unknown; visibility?: unknown } | null;
}

/**
 * Whether the pull request's readers are the repository's own: the event says `private` is the boolean `true` and, when
 * it carries `visibility`, that is `private` (an `internal` repository is readable by a whole enterprise). Anything
 * else, a missing value included, is public.
 */
export function repositoryIsPrivate(event: EventPayload): boolean {
  const repo = event.repository;
  if (repo?.private !== true) return false;
  return repo.visibility === undefined || repo.visibility === "private";
}

/**
 * The time the cross-repo child (a change set build, its base pass and one lookup) may take. The child is told this
 * limit and keeps its base pass inside it (`codeplumb team cross-repo --limit-ms`), so a slow pass costs the check of
 * removed routes and never the section.
 */
const CROSS_REPO_LIMIT_MS = 180_000;
/**
 * The values of `CODEPLUMB_CROSS_REPO` (trimmed, lower case) that skip the lookup. The Action does not import core, so
 * this is its own copy of `CROSS_REPO_OFF_VALUES` (`packages/core/src/config/team.ts`); a test keeps the two equal.
 */
export const CROSS_REPO_OFF: ReadonlySet<string> = new Set([
  "off",
  "false",
  "no",
  "n",
  "0",
  "disable",
  "disabled",
  "none",
]);

const PR_RE = /^[1-9]\d{0,8}$/;

export function readEvent(path: string | undefined): EventPayload {
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as EventPayload;
  } catch {
    return {};
  }
}

/**
 * The input `team-hint` (issue #431): `off`, trimmed and in any case, hides the CodePlumb Team line. Any other value
 * is on, and anything but `on` or empty logs one notice (the value itself is never printed).
 */
export function teamHintInput(value: string | undefined, log: (line: string) => void): boolean {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "off") return false;
  if (v !== "" && v !== "on") log("::notice title=CodePlumb::team-hint must be on or off; using on");
  return true;
}

/**
 * The input `landing-order`: `off`, `warn` (the default) or `block`, trimmed and in any case. Any other value counts as
 * `warn` and logs one notice (the value itself is never printed).
 */
export function landingOrderInput(value: string | undefined, log: (line: string) => void): LandingOrder {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "off" || v === "block") return v;
  if (v !== "" && v !== "warn")
    log("::notice title=CodePlumb::landing-order must be off, warn or block; using warn");
  return "warn";
}

/** Whether the comment shows the CodePlumb Team line under the overlap section: never with `off`, the three team values, a fork or mode check. */
export function teamHintShown(parts: {
  on: boolean;
  teamsSet: boolean;
  fork: boolean;
  check: boolean;
}): boolean {
  return parts.on && !parts.teamsSet && !parts.fork && !parts.check;
}

/** A pull request whose head lives in another repository (or in a deleted one) is a fork's. */
export function isForkPullRequest(pr: PullRequestPayload | undefined): boolean {
  if (!pr) return false;
  const head = pr.head?.repo?.full_name;
  const base = pr.base?.repo?.full_name;
  return head === undefined || base === undefined || head.toLowerCase() !== base.toLowerCase();
}

const TIERS = new Set(["direct", "potential", "reachable"]);

const optional = (v: unknown, type: "string" | "boolean"): boolean => v === undefined || typeof v === type;

/**
 * The collisions and session owners that `codeplumb team collisions --json` printed, or why they cannot be used. A row
 * with a missing or wrong field is dropped, so nothing reads a missing field. An older CLI prints no `owners`.
 */
function parseTeamCollisions(text: string): { list: CollisionFinding[]; owners: Map<string, string> } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the answer was not JSON");
  }
  const answer = raw as { collisions?: unknown; owners?: unknown } | null;
  if (!Array.isArray(answer?.collisions)) throw new Error("the answer has no collisions");
  const list = answer.collisions.filter((c): c is CollisionFinding => {
    if (typeof c !== "object" || c === null) return false;
    const o = c as Record<string, unknown>;
    return (
      typeof o.a === "string" &&
      typeof o.b === "string" &&
      typeof o.tier === "string" &&
      TIERS.has(o.tier) &&
      Array.isArray(o.nodes) &&
      o.nodes.every((n) => typeof n === "string") &&
      typeof o.nodes_total === "number" &&
      optional(o.own, "boolean") &&
      optional(o.land_first, "string") &&
      optional(o.land_first_reason, "string")
    );
  });
  const owners = new Map<string, string>();
  if (typeof answer.owners === "object" && answer.owners !== null)
    for (const [id, owner] of Object.entries(answer.owners))
      if (typeof owner === "string") owners.set(id, owner);
  return { list, owners };
}

/** The most collisions the hand-over file (and so the upload) carries; the rest is counted in `collisions_total`. */
export const COLLISIONS_FILE_MAX = 50;

/**
 * Where the comment step leaves the collisions it computed for the upload step: `$RUNNER_TEMP/codeplumb/collisions.json`
 * (`action/src/upload.ts` names the same path), or undefined when the runner sets no `RUNNER_TEMP`.
 */
function collisionsFilePath(env: NodeJS.ProcessEnv): string | undefined {
  const dir = (env.RUNNER_TEMP ?? "").trim();
  return dir === "" ? undefined : join(dir, "codeplumb", "collisions.json");
}

/** Writes `text` to a file named by an environment variable of the Actions runtime (summary, outputs). */
function append(path: string | undefined, text: string): void {
  if (path) appendFileSync(path, text);
}

/**
 * The gate step's result (`gate.json`), or null when there is none (an older tarball, or the step did not run) or the
 * file cannot be read: that logs one line and leaves the comment without a gate section.
 */
function readGate(env: NodeJS.ProcessEnv, log: (line: string) => void): GateResult | null {
  const path = handOffPath(env, "gate.json");
  if (path === undefined || !existsSync(path)) return null;
  let gate: GateResult | null = null;
  try {
    gate = parseGateResult(readFileSync(path, "utf8"));
  } catch {
    gate = null;
  }
  if (gate === null) log("codeplumb-action: gate.json unreadable, no gate section");
  return gate;
}

export async function run(env: NodeJS.ProcessEnv, deps: RunDeps = {}): Promise<RunResult> {
  const exec = deps.exec ?? defaultExec;
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? (() => Date.now());
  const cwd = deps.cwd ?? process.cwd();
  const codeplumbBin = env.CODEPLUMB_BIN;
  if (!codeplumbBin) throw new Error("CODEPLUMB_BIN is not set: the install step of action.yml sets it");
  const codeplumb: string = codeplumbBin;

  const event = readEvent(env.GITHUB_EVENT_PATH);
  const pr = event.pull_request;
  const prNumber = pr?.number ?? event.number;
  const baseRef = env.CODEPLUMB_BASE || pr?.base?.sha;
  const headRef = env.CODEPLUMB_HEAD || pr?.head?.sha;
  if (!baseRef || !headRef) {
    throw new Error(
      "no base and head to review: run on a pull_request event, or set the base and head inputs",
    );
  }
  const base: string = baseRef;
  const head: string = headRef;

  // Every child but the team one starts with the step's environment minus the team values, so the team token only
  // ever reaches the one child that talks to the team server. No child gets the GitHub token or the runtime token,
  // except the one `git fetch` of the overlap section (overlap.ts).
  const plainEnv: NodeJS.ProcessEnv = withoutGithubTokens(env);
  for (const k of [
    "CODEPLUMB_TEAM_SERVER",
    "CODEPLUMB_TEAM_ORG",
    "CODEPLUMB_TEAM_TOKEN",
    "CODEPLUMB_TEAM_BOUNDARY_CHECK",
  ])
    delete plainEnv[k];

  // One token check per run, started before the first GitHub call: the overlap lookup, else the comment.
  let watch: ReturnType<typeof tokenWatch> | undefined;
  const watchToken = (token: string): ReturnType<typeof tokenWatch> => {
    if (watch === undefined) {
      watch = tokenWatch(token, log);
      watch.start();
    }
    return watch;
  };

  const timed = async <T>(label: string, f: () => Promise<T>): Promise<T> => {
    const t0 = now();
    try {
      return await f();
    } finally {
      log(`codeplumb-action: ${label} took ${now() - t0} ms`);
    }
  };

  // The boundary check applies only when the team asked for it on the server (mode `check`) and the workflow did not
  // turn it off (`team-boundary-check: off`). Anything that goes wrong before the answer is known leaves it `off`.
  const checkAllowed = (env.CODEPLUMB_TEAM_BOUNDARY_CHECK ?? "").trim().toLowerCase() !== "off";
  const teamHintOn = teamHintInput(env.CODEPLUMB_TEAM_HINT, log);
  const landingOrder = landingOrderInput(env.CODEPLUMB_LANDING_ORDER, log);
  let boundaryCheck: BoundaryCheck = "off";
  let boundaryCrossings: CrossingFinding[] = [];
  let collisions: CollisionFinding[] = [];
  // Whether `collisions` is an answer (possibly an empty one) and not "unknown": only an answer is handed to the upload.
  let collisionsKnown = false;
  // A file left by an earlier run of a job on the same runner is never read as this run's answer.
  const handOver = collisionsFilePath(env);
  if (handOver !== undefined) {
    try {
      rmSync(handOver, { force: true });
    } catch {
      // nothing to remove or no right to: the write below says so if the directory is unusable
    }
  }

  let body: string;
  try {
    const earlier = (env.CODEPLUMB_FAILURE ?? "").trim();
    // An earlier step of action.yml (install, index, embed) already failed and said why.
    if (earlier !== "") throw new Error(earlier);
    body = await analyse();
  } catch (err) {
    boundaryCheck = "off";
    boundaryCrossings = [];
    collisions = [];
    collisionsKnown = false;
    const reason = err instanceof Error ? err.message : String(err);
    log(
      `::warning title=CodePlumb::The analysis failed, the comment says so: ${reason.replace(/[\r\n]+/g, " ")}`,
    );
    body = buildFailureComment(reason);
  }

  async function analyse(): Promise<string> {
    const reviewRun = await timed("review", () =>
      exec(codeplumb, ["review", `${base}...${head}`, "--json"], cwd, plainEnv),
    );
    if (reviewRun.code !== 0) throw failure("codeplumb review", reviewRun);
    let review: ReviewJson;
    try {
      review = JSON.parse(reviewRun.stdout) as ReviewJson;
    } catch {
      throw new Error("codeplumb review did not print JSON");
    }

    let duplicates: DuplicatesJson | null = null;
    let duplicatesError: string | undefined;
    const dupRun = await timed("duplicates", () =>
      exec(codeplumb, ["duplicates", "--since", base, "--json"], cwd, plainEnv),
    );
    if (dupRun.code !== 0) {
      duplicatesError = failure("codeplumb duplicates", dupRun).message;
    } else {
      try {
        duplicates = JSON.parse(dupRun.stdout) as DuplicatesJson;
      } catch {
        duplicatesError = "codeplumb duplicates did not print JSON";
      }
    }
    if (duplicatesError !== undefined) {
      log(`::warning title=CodePlumb::${duplicatesError.replace(/[\r\n]+/g, " ")}`);
    }

    // Team boundaries (action/src/team.ts): only with the three team values and never for a fork; a failure is one
    // warning line and leaves the section out.
    let teamBoundariesInput: CommentInput["teamBoundaries"];
    let statusLine: CommentInput["boundaryCheck"];
    const teamServer = env.CODEPLUMB_TEAM_SERVER ?? "";
    const teamOrg = env.CODEPLUMB_TEAM_ORG ?? "";
    const teamToken = env.CODEPLUMB_TEAM_TOKEN ?? "";
    const answer = await teamBoundaries(env, {
      exec,
      codeplumb,
      cwd,
      base,
      head,
      plainEnv,
      fork: isForkPullRequest(pr),
      log,
      timed,
    });
    if (answer !== null) {
      teamBoundariesInput = { crossings: answer.crossings, total: answer.total };
      if (checkAllowed && answer.mode === "check") {
        statusLine = answer.total > 0 ? "failed" : "passed";
        boundaryCheck = statusLine;
        boundaryCrossings = statusLine === "failed" ? answer.crossings : [];
      }
    }

    // Collisions: the same gate as the team section, and only for a pull request whose number, head branch, base
    // branch and author the event names (the CLI builds this pull request's change set from them). The answer is the
    // comment's section and a list kept for the upload step. It fails open: no answer is no section, and one plain log
    // line (not a warning, the team section already warns).
    let collisionInput: CommentInput["collisions"];
    const prNumberOk = prNumber !== undefined && PR_RE.test(String(prNumber));
    const headBranch = pr?.head?.ref ?? "";
    const baseBranch = pr?.base?.ref ?? "";
    const author = pr?.user?.login ?? "";
    // The own change set uses the range the upload step sends (the event's commits), not a custom `base` or `head` input.
    const eventBase = pr?.base?.sha || base;
    const eventHead = pr?.head?.sha || head;
    if (
      teamServer !== "" &&
      teamOrg !== "" &&
      teamToken !== "" &&
      !isForkPullRequest(pr) &&
      prNumberOk &&
      headBranch !== "" &&
      baseBranch !== "" &&
      author !== ""
    ) {
      const childEnv: NodeJS.ProcessEnv = { ...plainEnv };
      childEnv.CODEPLUMB_SERVER = teamServer;
      childEnv.CODEPLUMB_ORG = teamOrg;
      childEnv.CODEPLUMB_TOKEN = teamToken;
      try {
        const collisionRun = await timed("team collisions", () =>
          exec(
            codeplumb,
            [
              "team",
              "collisions",
              "--base",
              eventBase,
              "--head",
              eventHead,
              `--pr=${prNumber}`,
              `--owner=${author}`,
              `--head-ref=${headBranch}`,
              `--base-branch=${baseBranch}`,
              ...(pr?.created_at ? [`--created-at=${pr.created_at}`] : []),
              "--json",
            ],
            cwd,
            childEnv,
          ),
        );
        if (collisionRun.code !== 0) throw failure("codeplumb team collisions", collisionRun);
        const found = parseTeamCollisions(collisionRun.stdout);
        collisions = found.list;
        collisionsKnown = true;
        collisionInput = { list: collisions, owners: found.owners, pr: prNumber as number, landingOrder };
      } catch (err) {
        const reason = (err instanceof Error ? err.message : String(err))
          .split(teamToken)
          .join("***")
          .replace(/[\r\n]+/g, " ")
          .slice(0, 300);
        log(`codeplumb-action: team collisions unavailable: ${reason}`);
      }
    }

    // Callers in other repositories: the same gate as collisions. Names and pull request numbers only when the event says
    // the repository is private (a missing or non-boolean value counts as public), else counts. It fails open: no answer
    // is no section and one plain log line.
    let crossRepoInput: CommentInput["crossRepo"];
    let crossRepoSkipped: CommentInput["crossRepoSkipped"];
    let crossRepoUnchecked = false;
    if (
      teamServer !== "" &&
      teamOrg !== "" &&
      teamToken !== "" &&
      !CROSS_REPO_OFF.has((env.CODEPLUMB_CROSS_REPO ?? "").trim().toLowerCase()) &&
      !isForkPullRequest(pr) &&
      prNumberOk &&
      headBranch !== "" &&
      baseBranch !== "" &&
      author !== ""
    ) {
      const found = await teamCrossRepo(env, {
        exec,
        codeplumb,
        cwd,
        base: eventBase,
        head: eventHead,
        plainEnv,
        fork: false,
        log,
        timed,
        pr: prNumber as number,
        owner: author,
        headRef: headBranch,
        baseBranch,
        ...(pr?.created_at ? { createdAt: pr.created_at } : {}),
        names: repositoryIsPrivate(event),
        limitMs: deps.crossRepoLimitMs ?? CROSS_REPO_LIMIT_MS,
        onSkipped: (why, unchecked) => {
          crossRepoSkipped = why;
          crossRepoUnchecked = unchecked;
        },
      });
      if (found !== null) crossRepoInput = found;
    }

    // Other open pull requests on the same files (overlap.ts), only for a comment that will be posted. Also beside a
    // collisions answer, which covers indexed code only.
    let overlap: CommentInput["overlap"];
    if (
      (env.CODEPLUMB_MODE ?? "") !== "check" &&
      !isForkPullRequest(pr) &&
      prNumberOk &&
      baseBranch !== "" &&
      env.CODEPLUMB_TOKEN &&
      env.GITHUB_REPOSITORY
    ) {
      overlap = await findOverlap({
        env,
        exec,
        cwd,
        plainEnv,
        token: env.CODEPLUMB_TOKEN,
        repo: env.GITHUB_REPOSITORY,
        pr: Number(prNumber),
        baseBranch,
        base,
        head,
        log,
        fetch: deps.fetch,
        sleep: deps.sleep,
        onHeaders: watchToken(env.CODEPLUMB_TOKEN).onHeaders,
        limitMs: deps.overlapLimitMs,
      });
    }

    // The recipe state: the drift between the two commits plus the recipe and lock files read from git, never from
    // disk. Nothing here can fail the job: a drift that cannot run leaves the state to the files alone.
    const gitShow = async (ref: string, file: string): Promise<string | null> => {
      const r = await exec("git", ["show", `${ref}:${file}`], cwd, plainEnv);
      return r.code === 0 ? r.stdout : null;
    };
    const headRecipe = await gitShow(head, ".codeplumb/recipe.json");
    let recipe = NO_RECIPE;
    if (headRecipe !== null && headRecipe.trim() !== "") {
      const driftRun = await timed("recipe drift", () =>
        exec(codeplumb, ["recipe", "drift", "--base", base, "--head", head, "--json"], cwd, plainEnv),
      );
      const drift = driftRun.code === 0 ? parseDrift(driftRun.stdout) : null;
      if (drift === null)
        log("codeplumb-action: recipe drift unavailable; the recipe section uses the files only");
      recipe = buildRecipeState(
        {
          headRecipe,
          headLock: await gitShow(head, ".codeplumb/recipe.lock.json"),
          baseLock: await gitShow(base, ".codeplumb/recipe.lock.json"),
        },
        drift,
      );
    }
    // The possible causes of a bug fix (origin.ts): only for a pull request that looks like a fix, only when a comment
    // will be posted. It never throws and never changes the exit code: a failure is one warning line and no section.
    let origin: CommentInput["origin"];
    if ((env.CODEPLUMB_MODE ?? "") !== "check") {
      const token = env.CODEPLUMB_TOKEN ?? "";
      const t0 = now();
      const found = await detectOrigin(env, {
        exec,
        codeplumb,
        cwd,
        childEnv: plainEnv,
        event,
        log,
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
        onHeaders: (headers) => {
          if (token !== "") watchToken(token).onHeaders(headers);
        },
        ...(deps.originLookupLimitMs === undefined ? {} : { lookupLimitMs: deps.originLookupLimitMs }),
        ...(deps.originLimitMs === undefined ? {} : { limitMs: deps.originLimitMs }),
      });
      if (found !== null) {
        origin = found;
        log(`codeplumb-action: possible causes took ${now() - t0} ms`);
      }
    }
    const gate = readGate(env, log);
    return buildComment({
      review,
      duplicates,
      duplicatesError,
      recipe,
      embed: /^(1|true|yes)$/i.test(env.CODEPLUMB_EMBED ?? ""),
      version: env.CODEPLUMB_VERSION,
      teamBoundaries: teamBoundariesInput,
      ...(statusLine === undefined ? {} : { boundaryCheck: statusLine }),
      ...(collisionInput === undefined ? {} : { collisions: collisionInput }),
      ...(crossRepoInput === undefined ? {} : { crossRepo: crossRepoInput }),
      ...(crossRepoSkipped === undefined ? {} : { crossRepoSkipped, crossRepoUnchecked }),
      ...(gate === null ? {} : { gate }),
      ...(overlap === undefined ? {} : { overlap }),
      ...(origin === undefined ? {} : { origin }),
      teamHint: teamHintShown({
        on: teamHintOn,
        teamsSet: teamServer !== "" && teamOrg !== "" && teamToken !== "",
        fork: isForkPullRequest(pr),
        check: (env.CODEPLUMB_MODE ?? "") === "check",
      }),
    });
  }

  // Never fails the job: a warning annotation that names the changes to merge first, by number only.
  if (collisionsKnown && landingOrder === "warn") {
    const warning = landingWarning(collisions, prNumber as number);
    if (warning !== null) log(warning);
  }

  // The upload step reads this file (`codeplumb upload --collisions`): the list the comment's section was taken from,
  // all tiers, the first 50 in the CLI's order, with the full count. No file means "unknown", not "none". A file that
  // cannot be written is one plain log line and never changes the comment or the exit code.
  if (collisionsKnown && handOver !== undefined) {
    try {
      mkdirSync(dirname(handOver), { recursive: true });
      writeFileSync(
        handOver,
        `${JSON.stringify({ collisions: collisions.slice(0, COLLISIONS_FILE_MAX), collisions_total: collisions.length })}\n`,
      );
    } catch (err) {
      const reason = (err instanceof Error ? err.message : String(err))
        .replace(/[\r\n]+/g, " ")
        .slice(0, 300);
      log(`codeplumb-action: collisions not handed to the upload step: ${reason}`);
    }
  }

  let result: CommentResult;
  if (prNumber === undefined || !PR_RE.test(String(prNumber))) {
    result = { action: "skipped", reason: "this run is not for a pull request" };
  } else if (isForkPullRequest(pr)) {
    result = { action: "skipped", reason: "pull request from a fork: its token cannot comment" };
  } else if (!env.CODEPLUMB_TOKEN || !env.GITHUB_REPOSITORY) {
    result = { action: "skipped", reason: "no github-token or repository to comment with" };
  } else {
    const { onHeaders } = watchToken(env.CODEPLUMB_TOKEN);
    const client = new GithubComments(
      {
        apiUrl: env.GITHUB_API_URL || "https://api.github.com",
        token: env.CODEPLUMB_TOKEN,
        repo: env.GITHUB_REPOSITORY,
        pr: prNumber,
      },
      { fetch: deps.fetch, sleep: deps.sleep, onHeaders },
    );
    result = await timed("comment", () => client.upsert(body));
  }

  let out: RunResult;
  if (result.action === "skipped") {
    log(`::notice title=CodePlumb::No comment posted (${result.reason}). The review is in the job summary.`);
    append(env.GITHUB_STEP_SUMMARY, `${body}\n`);
    out = {
      comment: "summary",
      url: "",
      body,
      reason: result.reason,
      boundaryCheck,
      boundaryCrossings,
      collisions,
    };
  } else {
    log(`codeplumb-action: comment ${result.action} (${result.url})`);
    out = { comment: result.action, url: result.url, body, boundaryCheck, boundaryCrossings, collisions };
  }
  append(env.GITHUB_OUTPUT, `comment=${out.comment}\ncomment-url=${out.url}\n`);
  return out;
}

/**
 * What the job does after the comment is posted: for a repo on boundary mode `check` it sets the output
 * `boundary-check` (`passed` or `failed`; unset when the check does not apply), and for a failed check writes the
 * `## Boundary check failed` section to the job summary and returns the exit code 1. Every other run returns 0, and so does a failed check when the gate step already failed the job for it (a readable
 * `gate.json` that failed after evaluating team boundaries in check mode itself). It is
 * a returned result and not a thrown error, so the entry point prints no `::error` line for it and no failure comment
 * is posted: the comment is already up when this runs.
 */
export function finishRun(result: RunResult, env: NodeJS.ProcessEnv, log: (line: string) => void): 0 | 1 {
  if (result.boundaryCheck === "off") return 0;
  append(env.GITHUB_OUTPUT, `boundary-check=${result.boundaryCheck}\n`);
  if (result.boundaryCheck === "passed") return 0;
  // The job is already failed by the gate step (check.ts) only when that step evaluated team boundaries in check mode
  // itself and failed. If its own team call failed, or it did not fail, this check still decides.
  const gatePath = handOffPath(env, "gate.json");
  const gateChecked = gatePath !== undefined && existsSync(gatePath) && gateCoversBoundary(gatePath);
  const summary = env.GITHUB_STEP_SUMMARY;
  const started =
    summary !== undefined && summary !== "" && existsSync(summary) && statSync(summary).size > 0;
  append(summary, `${started ? "\n" : ""}${buildBoundarySummary(result.boundaryCrossings)}`);
  const n = result.boundaryCrossings.length;
  log(
    `codeplumb-action: boundary check failed: ${n} ${n === 1 ? "crossing" : "crossings"} of a team boundary (listed in the job summary)`,
  );
  return gateChecked ? 0 : 1;
}

/** Whether a `gate.json` is a failure that evaluated team boundaries in check mode; unreadable counts as no. */
function gateCoversBoundary(path: string): boolean {
  try {
    const g = parseGateResult(readFileSync(path, "utf8"));
    return g !== null && g.conclusion === "failure" && g.teamChecked === true;
  } catch {
    return false;
  }
}
