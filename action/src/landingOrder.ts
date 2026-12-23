// The landing order check (issue #433): with `landing-order: block` the Action does this and nothing else. It lists the
// open pull requests, asks the installed CLI who waits for whom (`codeplumb team landing-order`) and keeps one check run
// named `CodePlumb landing order` on each head commit: red while a pull request on it waits. Every run recomputes every open pull
// request from live state, so the job runs one at a time (a concurrency group); only runs that can write enter it (the
// job's condition), so a replaced pending run loses nothing. The check must never stay pending or red because of
// CodePlumb: every open pull request's current head commit gets one, `neutral` when it cannot be judged.
//
// It never fails the job. Everything from the server or GitHub is untrusted: numbers and shas are checked before they
// go into a URL, names reach a check run only through `code()`, and none of it goes into a workflow command.
import type { LandingBlocker, LandingPull } from "../../packages/core/src/team/landingOrder.js";
import { landingReason, sharedCode } from "./comment.js";
import { ApiError, githubRequest } from "./github.js";
import { isForkPullRequest } from "./run.js";
import { tokenWatch, withoutGithubTokens } from "./token.js";
import { defaultUploadExec, type UploadExec } from "./upload.js";

/** The name of the check run, the one branch protection requires. */
export const LANDING_CHECK_NAME = "CodePlumb landing order";

const PER_PAGE = 100;
const MAX_PAGES = 10;
const PARALLEL = 5;
/** The most blockers missing from a list of more than one page that are read one by one. */
const MAX_READS = 20;
const REQUEST_TIMEOUT_MS = 15_000;
/** The most blockers a summary lists. */
const LISTED = 20;
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface LandingDeps {
  exec?: UploadExec;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  cwd?: string;
}

export interface LandingCheck {
  conclusion: "failure" | "success" | "neutral";
  title: string;
  summary: string;
}

/** The newest check run of this name on a head. */
export interface ExistingCheck {
  id: number;
  conclusion: string;
  title: string;
  summary: string;
}

/** What the CLI answered; null when the team server could not be asked. */
export type LandingState = { available: boolean; waits: Map<number, LandingBlocker[]> } | null;

const neutral = (title: string, summary: string): LandingCheck => ({ conclusion: "neutral", title, summary });
const UNCHECKED = "Could not check the landing order";
const UNREACHABLE = neutral(
  UNCHECKED,
  "CodePlumb could not ask the team server. This does not block merging, and the next run checks again.",
);
const UNKNOWN = neutral(
  UNCHECKED,
  "The team server has no change set for this pull request. This does not block merging.",
);
const NOT_RUN = neutral(UNCHECKED, "This run could not check. This does not block merging.");
const UNAVAILABLE = neutral(
  "Landing order is not available for this repository",
  "The team server does not offer the landing order for this repository. This does not block merging.",
);
const FORK = neutral(
  "Landing order is not checked for pull requests from forks",
  "This does not block merging.",
);
const CLEAR: LandingCheck = {
  conclusion: "success",
  title: "Nothing to wait for",
  summary: "No open pull request of another person has to land before this one.",
};

const STRICTNESS = { failure: 0, success: 1, neutral: 2 } as const;

const listed = (prs: string[]): string =>
  prs.length < 2 ? (prs[0] ?? "") : `${prs.slice(0, -1).join(", ")} and ${prs.at(-1)}`;

/**
 * The red check of a pull request that waits for `blockers` (not empty, lowest number first). `who` names it: its
 * number when the commit has more than one pull request, since all of them show the one check.
 */
export function waitingCheck(blockers: LandingBlocker[], who = "this pull request"): LandingCheck {
  const names = blockers.map((b) => `#${b.pr}`);
  const title =
    names.length <= 2
      ? `Waiting for ${listed(names)}`
      : `Waiting for ${names[0]}, ${names[1]} and ${names.length - 2} more`;
  const lines = blockers.slice(0, LISTED).map((b) => {
    const shared = sharedCode(b).text || "the same code";
    const reason = landingReason(b.reason, "other");
    return `- #${b.pr} and ${who} both change ${shared}. Land #${b.pr} first${reason === "" ? "" : ` (${reason})`}.`;
  });
  if (blockers.length > LISTED) lines.push(`- and ${blockers.length - LISTED} more`);
  const one = names.length === 1 ? names[0] : undefined;
  lines.push(
    "",
    `This check updates when ${one ?? "one of them"} closes. If ${one ?? "it"} has a merge conflict when it closes, re-run the \`landing-order\` job of the latest workflow run. A repository admin can merge anyway.`,
  );
  return { conclusion: "failure", title, summary: lines.join("\n") };
}

/** The check a pull request should have. */
export function wantedCheck(pr: number, state: LandingState, fork: boolean, who?: string): LandingCheck {
  if (fork) return FORK;
  if (state === null) return UNREACHABLE;
  if (!state.available) return UNAVAILABLE;
  const blockers = state.waits.get(pr);
  if (blockers === undefined) return UNKNOWN;
  return blockers.length === 0 ? CLEAR : waitingCheck(blockers, who);
}

const isNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 999_999_999;

/** What `codeplumb team landing-order --json` printed; a row that is not well formed is left out. */
export function parseLandingOrder(text: string): NonNullable<LandingState> {
  const raw = JSON.parse(text) as { available?: unknown; pulls?: unknown } | null;
  if (typeof raw?.available !== "boolean" || !Array.isArray(raw.pulls)) {
    throw new Error("codeplumb team landing-order did not print a landing order");
  }
  const waits = new Map<number, LandingBlocker[]>();
  for (const p of raw.pulls as Partial<LandingPull>[]) {
    if (!isNumber(p?.pr) || !Array.isArray(p.waits_for)) continue;
    waits.set(
      p.pr,
      p.waits_for.filter(
        (b) =>
          isNumber(b?.pr) &&
          b.pr !== p.pr &&
          Array.isArray(b.nodes) &&
          b.nodes.every((n) => typeof n === "string") &&
          typeof b.nodes_total === "number" &&
          typeof b.reason === "string",
      ),
    );
  }
  return { available: raw.available, waits };
}

interface OpenPull {
  number: number;
  sha: string;
  fork: boolean;
  draft: boolean;
  base: string;
  updated: string;
}

interface ApiPull {
  number?: unknown;
  state?: unknown;
  draft?: unknown;
  updated_at?: unknown;
  head?: { sha?: unknown; repo?: { full_name?: string } | null };
  base?: { ref?: unknown; repo?: { full_name?: string } | null };
}

interface ApiRun {
  id?: unknown;
  name?: unknown;
  conclusion?: unknown;
  output?: { title?: unknown; summary?: unknown } | null;
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

export async function runLandingOrder(env: NodeJS.ProcessEnv, deps: LandingDeps = {}): Promise<void> {
  const exec = deps.exec ?? defaultUploadExec;
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const out = deps.log ?? ((line: string) => console.log(line));
  const val = (name: string): string => (env[name] ?? "").trim();
  const token = val("CODEPLUMB_TOKEN");
  const teamToken = val("CODEPLUMB_TEAM_TOKEN");
  const log = (line: string): void =>
    out([token, teamToken].reduce((t, s) => (s === "" ? t : t.split(s).join("***")), line));
  const warn = (line: string): void => log(`::warning title=CodePlumb::${line}`);
  /** A reason from the server or GitHub: one plain log line, never a workflow command. */
  const detail = (what: string, reason: unknown): void => {
    const message = reason instanceof Error ? reason.message : String(reason);
    // `##[` is the runner's old command form, read anywhere in a line.
    const line = message.replace(/\s+/g, " ").replaceAll("##[", "## [").trim().slice(0, 300);
    log(`codeplumb-action: ${what}: ${line}`);
  };

  if (val("CODEPLUMB_EVENT") !== "pull_request") {
    log("::notice title=CodePlumb::landing-order: block works on pull_request events only; nothing done");
    return;
  }
  const repo = val("GITHUB_REPOSITORY");
  const headRepo = val("CODEPLUMB_HEAD_REPO");
  if (headRepo.toLowerCase() !== repo.toLowerCase()) {
    log("pull request from a fork: landing order not checked; the next run updates the others");
    return;
  }
  if (token === "" || !REPO_RE.test(repo)) {
    warn("landing order not checked: no github-token or repository");
    return;
  }

  const watch = tokenWatch(token, log);
  watch.start();
  const api = (val("GITHUB_API_URL") || "https://api.github.com").replace(/\/+$/, "");
  const timed: typeof fetch = (input, init) =>
    doFetch(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const request = (method: string, path: string, body?: unknown): Promise<Response> =>
    githubRequest(timed, sleep, token, method, `${api}/repos/${repo}${path}`, body, watch.onHeaders);

  /**
   * The error's message. Reading a head's check runs needs `checks: read`, which the permission hint then names; this
   * job needs `checks: write`, so that hint is left out.
   */
  const reason = (err: unknown): string =>
    (err instanceof Error ? err.message : String(err)).replace(/; the token lacks checks=read:.*/s, "");

  let denied = false;
  /** A check run call that failed: a 403 is one warning that names the permission, then the plain reason. */
  const refused = (what: string, err: unknown, otherwise?: string): void => {
    if (err instanceof ApiError && err.status === 403) {
      if (!denied) warn('a landing order check was refused: add "checks: write" to the job\'s permissions');
      denied = true;
    } else if (otherwise !== undefined) {
      warn(otherwise);
    }
    detail(what, reason(err));
  };

  let limited = false;
  /** Whether `err` is GitHub's rate limit, which stops the step; it warns once. */
  const stops = (err: unknown): boolean => {
    if (!(err instanceof ApiError) || !err.rateLimited) return false;
    if (!limited) {
      warn(
        "GitHub's rate limit was reached; the landing order checks not reached keep their last state until the next run",
      );
      detail("rate limit", reason(err));
    }
    limited = true;
    return true;
  };

  /**
   * Makes the newest check run of this name on the head say `wanted`. A run that cannot be updated (another app's, or
   * gone) is replaced by a new one of our own, which is then the newest.
   */
  const publish = async (sha: string, wanted: LandingCheck): Promise<void> => {
    const query = `check_name=${encodeURIComponent(LANDING_CHECK_NAME)}&per_page=100`;
    const res = await request("GET", `/commits/${sha}/check-runs?${query}`);
    const found = (await res.json()) as { check_runs?: ApiRun[] };
    let existing: ExistingCheck | undefined;
    for (const r of found.check_runs ?? []) {
      if (r.name !== LANDING_CHECK_NAME || typeof r.id !== "number" || !Number.isSafeInteger(r.id)) continue;
      if (r.id <= (existing?.id ?? 0)) continue;
      existing = {
        id: r.id,
        conclusion: text(r.conclusion),
        title: text(r.output?.title),
        summary: text(r.output?.summary),
      };
    }
    if (
      existing?.conclusion === wanted.conclusion &&
      existing.title === wanted.title &&
      existing.summary === wanted.summary
    ) {
      return;
    }
    const fields = {
      status: "completed",
      conclusion: wanted.conclusion,
      output: { title: wanted.title, summary: wanted.summary },
    };
    if (existing) {
      try {
        await request("PATCH", `/check-runs/${existing.id}`, fields);
        return;
      } catch (err) {
        if (!(err instanceof ApiError) || err.rateLimited || ![403, 404, 422].includes(err.status)) throw err;
      }
    }
    await request("POST", "/check-runs", { name: LANDING_CHECK_NAME, head_sha: sha, ...fields });
  };

  /** When nothing can be computed, the run's own head still gets a check, as far as the token allows. */
  const ownUnchecked = async (): Promise<void> => {
    const sha = val("CODEPLUMB_HEAD_SHA");
    if (!SHA_RE.test(sha)) return;
    try {
      await publish(sha, NOT_RUN);
    } catch (err) {
      if (!stops(err)) refused("check run of this pull request", err);
    }
  };

  const server = val("CODEPLUMB_TEAM_SERVER");
  const org = val("CODEPLUMB_TEAM_ORG");
  if (server === "" || org === "" || teamToken === "") {
    warn("landing order not checked: team-server, team-org and team-token are all needed");
    await ownUnchecked();
    return;
  }

  // 1. The open pull requests.
  const pulls: OpenPull[] = [];
  let pages = 0;
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await request("GET", `/pulls?state=open&per_page=${PER_PAGE}&page=${page}`);
      pages = page;
      for (const p of (await res.json()) as ApiPull[]) {
        const sha = text(p.head?.sha);
        if (!isNumber(p.number) || !SHA_RE.test(sha)) continue;
        const fork = isForkPullRequest({
          head: { repo: { full_name: p.head?.repo?.full_name } },
          base: { repo: { full_name: p.base?.repo?.full_name } },
        });
        pulls.push({
          number: p.number,
          sha,
          fork,
          draft: p.draft === true,
          base: text(p.base?.ref),
          updated: text(p.updated_at),
        });
      }
      if (!/rel="next"/.test(res.headers.get("link") ?? "")) break;
    }
  } catch (err) {
    if (stops(err)) return;
    warn(
      err instanceof ApiError && err.status === 403
        ? 'landing order not checked: add "pull-requests: read" to the job\'s permissions'
        : "landing order not checked: the open pull requests could not be listed",
    );
    detail("pull request list", err);
    await ownUnchecked();
    return;
  }

  // 2. Who waits for whom. The CLI is asked twice before the server counts as unreachable.
  let state: LandingState = null;
  const childEnv = withoutGithubTokens(env);
  for (const name of ["CODEPLUMB_TEAM_SERVER", "CODEPLUMB_TEAM_ORG", "CODEPLUMB_TEAM_TOKEN"]) {
    delete childEnv[name];
  }
  childEnv.CODEPLUMB_SERVER = server;
  childEnv.CODEPLUMB_ORG = org;
  childEnv.CODEPLUMB_TOKEN = teamToken;
  for (let attempt = 1; attempt <= 2 && state === null; attempt++) {
    try {
      const run = await exec(
        val("CODEPLUMB_BIN") || "codeplumb",
        ["team", "landing-order", "--json"],
        deps.cwd ?? process.cwd(),
        childEnv,
      );
      if (run.code !== 0) throw new Error(run.stderr.trim() || `exit ${run.code}`);
      state = parseLandingOrder(run.stdout);
    } catch (err) {
      if (attempt < 2) continue;
      warn("could not ask the team server for the landing order, so no pull request is blocked");
      detail("team landing-order", err);
    }
  }

  // A check run belongs to a commit, so pull requests with the same head commit share one: group them, forks included.
  // Within a group, forks last and then by number, so that the same member speaks for it in every run.
  const commits = new Map<string, OpenPull[]>();
  for (const p of [...pulls].sort((a, b) => Number(a.fork) - Number(b.fork) || a.number - b.number)) {
    commits.set(p.sha, [...(commits.get(p.sha) ?? []), p]);
  }
  // The run's own commit first, then those on which a pull request waits, then the rest; the most recently updated
  // first in each.
  const own = Number(val("CODEPLUMB_PR"));
  const isOwn = (group: OpenPull[]): boolean => group.some((p) => p.number === own);
  const rank = (group: OpenPull[]): number =>
    isOwn(group) ? 0 : group.some((p) => (state?.waits.get(p.number)?.length ?? 0) > 0) ? 1 : 2;
  const updated = (group: OpenPull[]): string =>
    group
      .map((p) => p.updated)
      .sort()
      .at(-1) ?? "";
  const inOrder = (groups: OpenPull[][]): OpenPull[][] =>
    [...groups].sort((a, b) => rank(a) - rank(b) || updated(b).localeCompare(updated(a)));

  // 3. Blockers that cannot land here: closed, a draft, on another base branch, or with the same head commit (the two
  // share one check, so a red one would hold both). A blocker can be closed on GitHub and
  // still open on the server (GitHub starts no run when a pull request with a merge conflict closes). One that is
  // missing from a list of more than one page may only have moved between pages, so it is read by number; unread, it
  // stays.
  const open = new Map(pulls.map((p) => [p.number, p]));
  const read = new Map<number, { closed: boolean; draft: boolean; base: string; sha: string } | undefined>();
  /** Drops those blockers of these pull requests; false when the rate limit stops the step. */
  const resolve = async (waiting: OpenPull[]): Promise<boolean> => {
    if (state === null) return true;
    for (const pull of waiting.filter((p) => !p.fork)) {
      const blockers = state.waits.get(pull.number);
      if (blockers === undefined) continue;
      for (const b of blockers) {
        if (pages === 1 || open.has(b.pr) || read.has(b.pr) || read.size >= MAX_READS) continue;
        read.set(b.pr, undefined);
        try {
          const p = (await (await request("GET", `/pulls/${b.pr}`)).json()) as ApiPull;
          read.set(b.pr, {
            closed: p.state === "closed",
            draft: p.draft === true,
            base: text(p.base?.ref),
            sha: text(p.head?.sha),
          });
        } catch (err) {
          if (stops(err)) return false;
          detail(`pull request #${b.pr}`, err);
        }
      }
      state.waits.set(
        pull.number,
        blockers.filter((b) => {
          const at = open.get(b.pr) ?? read.get(b.pr);
          if (at === undefined) return pages > 1;
          if ("closed" in at && at.closed) return false;
          return !at.draft && at.base === pull.base && at.sha !== pull.sha;
        }),
      );
    }
    return true;
  };

  // 4. One check run per head commit, with the strictest result of the pull requests on it.
  const one = async (group: OpenPull[]): Promise<void> => {
    const [first] = group as [OpenPull];
    const [wanted] = group
      .map((p) => wantedCheck(p.number, state, p.fork, group.length > 1 ? `#${p.number}` : undefined))
      .sort((a, b) => STRICTNESS[a.conclusion] - STRICTNESS[b.conclusion]) as [LandingCheck];
    try {
      await publish(first.sha, wanted);
    } catch (err) {
      if (stops(err)) return;
      const other = `the landing order check of #${first.number} could not be updated`;
      refused(`check run of #${first.number}`, err, other);
    }
  };
  // The run's own commit is resolved and written before the blockers of others are read.
  const groups = [...commits.values()];
  const mine = groups.find(isOwn);
  if (mine !== undefined) {
    if (!(await resolve(mine))) return;
    await one(mine);
  }
  const others = groups.filter((group) => group !== mine);
  if (limited || !(await resolve(inOrder(others).flat()))) return;
  const queue = inOrder(others);
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (!limited) {
        const group = queue.shift();
        if (group === undefined) return;
        await one(group);
      }
    }),
  );
}
