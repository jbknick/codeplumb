// The code-owner approval check of the gate (V3T-11). A pull request that changes any file under `.codeplumb/` needs an
// approving review, on its current head, from a user who owns `.codeplumb/` in the BASE commit's CODEOWNERS. The owners
// come from the base, never from the head, so a pull request cannot make itself an owner. The approval never makes a
// waiver count: only the base commit's waivers.json counts, so this module passes nothing to `codeplumb check`.
//
// Logins, paths and owner tokens are untrusted text. They reach a message through `cleanUntrustedText` and a summary
// through `code()`.
import { cleanUntrustedText } from "../../packages/core/src/text/untrusted.js";
import {
  CODEOWNERS_MAX_BYTES,
  CODEOWNERS_PATHS,
  type CodeownersRule,
  isUserOwner,
  ownersOf,
  parseCodeowners,
} from "./codeowners.js";
import { code } from "./comment.js";
import { ApiError, githubRequest } from "./github.js";
import type { Exec } from "./run.js";

/** The directory whose changes need a code owner's approval. */
export const POLICY_DIR = ".codeplumb/";
/** At most this many review pages (100 reviews each) are read. */
export const REVIEW_PAGES_MAX = 30;
/** At most this many owner logins are named in a message. */
const OWNERS_LISTED = 5;

/** The exact warning for a team or email owner, which the workflow token cannot resolve. */
export const UNVERIFIABLE_MESSAGE =
  "cannot verify team owners; require code owner review in branch protection";
/** The summary line when the reviews could not be read. */
export const NOT_CHECKED_LINE = "Approval not checked: the reviews could not be read.";
/** The summary line when the base commit's CODEOWNERS could not be read. */
export const CODEOWNERS_NOT_CHECKED_LINE =
  "Approval not checked: the base CODEOWNERS file could not be read.";

/** The part of a pull request review the check reads. */
export interface Review {
  user: { login: string } | null;
  state: string;
  commit_id: string;
}

export type ApprovalStatus =
  | "not-needed"
  | "approved"
  | "missing"
  | "unverifiable"
  | "no-owner"
  | "no-codeowners"
  | "unavailable";

export interface ApprovalResult {
  status: ApprovalStatus;
  /** The changed files under `.codeplumb/`, sorted. */
  files: string[];
  /** For `approved`: the owners whose approval counted (`@login`, lower case). */
  approvedBy: string[];
  /** For `missing` and `unverifiable`: the owners that could approve, as written in CODEOWNERS. */
  owners: string[];
  /** For `no-codeowners`: a CODEOWNERS file exists but is over 3 MB and was not read. */
  oversized?: boolean;
  /** For `no-owner`: the first changed file without an owner. */
  noOwnerPath?: string;
  /** For `unavailable`: why, in one line of at most 200 characters. */
  reason?: string;
  /** For `unavailable`: what could not be read. */
  unavailableOf?: "reviews" | "files" | "codeowners";
}

const login = (s: string): string => s.replace(/^@/, "").toLowerCase();
const uniqueSorted = (xs: string[]): string[] => [...new Set(xs)].sort();
const oneLine = (text: string): string =>
  cleanUntrustedText(text, 200)
    .replace(/[\r\n]+/g, " ")
    .trim();

/**
 * The verdict, pure. Per login, the latest review that is `APPROVED`, `CHANGES_REQUESTED` or `DISMISSED` decides
 * (`COMMENTED` and `PENDING` are ignored, and so is a review with no user). A login approves when that review is
 * `APPROVED` and was made on `headSha`. The author never counts. A file is satisfied when one of its user owners
 * approves. Precedence: no-codeowners, missing, unverifiable, no-owner, approved. `codeownersFound` is false when the
 * base commit has no CODEOWNERS file at all (default true): approval cannot be established, so it is `no-codeowners`.
 */
export function evaluateApproval(input: {
  files: string[];
  rules: readonly CodeownersRule[];
  codeownersFound?: boolean;
  /** A CODEOWNERS file exists at the base but is over the size limit and was not read. */
  codeownersOversized?: boolean;
  reviews: readonly Review[];
  headSha: string;
  author: string;
}): ApprovalResult {
  const files = [...input.files].sort();
  if (files.length === 0) return { status: "not-needed", files, approvedBy: [], owners: [] };
  if (input.codeownersFound === false)
    return {
      status: "no-codeowners",
      files,
      approvedBy: [],
      owners: [],
      ...(input.codeownersOversized === true ? { oversized: true } : {}),
    };
  const decisive = new Map<string, Review>();
  for (const r of input.reviews) {
    if (r.user === null || typeof r.user.login !== "string") continue;
    if (r.state !== "APPROVED" && r.state !== "CHANGES_REQUESTED" && r.state !== "DISMISSED") continue;
    decisive.set(login(r.user.login), r);
  }
  const author = login(input.author);
  const head = input.headSha.toLowerCase();
  const approving = new Set<string>();
  for (const [who, r] of decisive) {
    if (who !== author && r.state === "APPROVED" && String(r.commit_id).toLowerCase() === head)
      approving.add(who);
  }
  const missing: string[] = [];
  const unverifiable: string[] = [];
  const approvedBy: string[] = [];
  let noOwnerPath: string | undefined;
  for (const file of files) {
    const owners = ownersOf(input.rules, file);
    if (owners.length === 0) {
      noOwnerPath ??= file;
      continue;
    }
    const users = owners.filter(isUserOwner);
    const hit = users.filter((o) => approving.has(login(o)));
    if (hit.length > 0) {
      approvedBy.push(...hit.map((o) => `@${login(o)}`));
      continue;
    }
    if (users.length === owners.length) missing.push(...users);
    else unverifiable.push(...owners);
  }
  const result = (status: ApprovalStatus, extra: Partial<ApprovalResult> = {}): ApprovalResult => ({
    status,
    files,
    approvedBy: uniqueSorted(approvedBy),
    owners: [],
    ...extra,
  });
  if (missing.length > 0) {
    const others = unverifiable.length > 0 ? unverifiable : [];
    return result("missing", { owners: asked([...missing, ...others], author) });
  }
  if (unverifiable.length > 0) return result("unverifiable", { owners: asked(unverifiable, author) });
  if (noOwnerPath !== undefined) return result("no-owner", { noOwnerPath });
  return result("approved");
}

/** The owners to name, in order of first appearance and without the author unless nobody else is left. */
function asked(owners: string[], author: string): string[] {
  const unique = [...new Set(owners)];
  const rest = unique.filter((o) => login(o) !== author || !isUserOwner(o));
  return rest.length > 0 ? rest : unique;
}

/** Wraps one untrusted token as an inline code span. */
type Wrap = (text: string) => string;
const plainSpan: Wrap = (s) => `\`${cleanUntrustedText(s, 80)}\``;

function ownerList(owners: string[], wrap: Wrap): string {
  const shown = owners.slice(0, OWNERS_LISTED).map(wrap).join(", ");
  const more = owners.length - OWNERS_LISTED;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/**
 * The one line for a result, `undefined` when none is wanted (`not-needed`). `wrap` makes the code spans: the finding's
 * message uses plain spans, the summary uses `code()`.
 */
export function approvalLine(result: ApprovalResult, head: string, wrap: Wrap): string | undefined {
  const h = head.slice(0, 7);
  switch (result.status) {
    case "not-needed":
      return undefined;
    case "approved":
      return `Approved by ${ownerList(result.approvedBy, wrap)} on ${wrap(h)}.`;
    case "missing":
      return `${POLICY_DIR} changed: needs an approving review on ${wrap(h)} from a code owner of it: ${ownerList(result.owners, wrap)}`;
    case "unverifiable":
      return UNVERIFIABLE_MESSAGE;
    case "no-owner":
      return `no code owner for ${wrap(result.noOwnerPath ?? POLICY_DIR)} in the base CODEOWNERS; add a line such as ${wrap("/.codeplumb/ @<lead>")}`;
    case "no-codeowners":
      return result.oversized === true
        ? `${POLICY_DIR} changed, but the base CODEOWNERS file is over 3 MB and was not read, so approval cannot be established; shrink it and keep a line such as ${wrap("/.codeplumb/ @<lead>")}`
        : `${POLICY_DIR} changed, but the base commit has no CODEOWNERS file, so approval cannot be established; add one with a line such as ${wrap("/.codeplumb/ @<lead>")}`;
    case "unavailable":
      return result.unavailableOf === "codeowners" ? CODEOWNERS_NOT_CHECKED_LINE : NOT_CHECKED_LINE;
  }
}

/** The line for `### Approval` of the check run's summary and of the comment's gate section. */
export const summaryLine = (result: ApprovalResult, head: string): string | undefined =>
  approvalLine(result, head, (s) => code(s, 80));

/** A finding of the approval, in the shape the gate adds to the report. */
export interface ApprovalFinding {
  rule: "codeplumb/approval";
  check: "approval";
  path: string;
  line: 1;
  message: string;
  key: string;
  level: "error" | "warning";
  status: "new";
}

/**
 * The findings for a result. `blocks` is whether the base's policy blocks anything: a missing approval is then an
 * `error`, otherwise a `warning`. A team or email owner cannot be resolved with the workflow token, so the approval
 * does not count: the exact warning is always added, and where the policy blocks, a finding at `error` as well.
 */
export function approvalFindings(result: ApprovalResult, head: string, blocks: boolean): ApprovalFinding[] {
  const path = result.files[0] ?? POLICY_DIR;
  const make = (key: string, message: string, level: "error" | "warning"): ApprovalFinding => ({
    rule: "codeplumb/approval",
    check: "approval",
    path,
    line: 1,
    message,
    key,
    level,
    status: "new",
  });
  const level = blocks ? "error" : "warning";
  const out: ApprovalFinding[] = [];
  if (result.status === "missing") {
    const text = approvalLine(result, head, plainSpan);
    if (text !== undefined) out.push(make("approval", text, level));
  } else if (result.status === "unverifiable") {
    if (blocks) {
      const text = approvalLine({ ...result, status: "missing" }, head, plainSpan);
      if (text !== undefined) out.push(make("approval", text, "error"));
    }
    out.push(make(blocks ? "approval:team-owners" : "approval", UNVERIFIABLE_MESSAGE, "warning"));
  } else if (result.status === "no-codeowners") {
    const text = approvalLine(result, head, plainSpan);
    if (text !== undefined) out.push(make("approval", text, level));
  } else if (result.status === "no-owner") {
    const text = approvalLine(result, head, plainSpan);
    if (text !== undefined) out.push(make("approval", text, "warning"));
  }
  return out;
}

/**
 * Whether the base's rules.json blocks anything: `version: 2` and any `checks.*` or any group `mode` equal to
 * `block`. Text that is not such a file is false.
 */
export function blocksAnything(rulesText: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(rulesText);
  } catch {
    return false;
  }
  if (typeof raw !== "object" || raw === null) return false;
  const o = raw as Record<string, unknown>;
  if (o.version !== 2) return false;
  const checks = o.checks;
  if (typeof checks === "object" && checks !== null && Object.values(checks).includes("block")) return true;
  if (Array.isArray(o.groups))
    return o.groups.some(
      (g) => typeof g === "object" && g !== null && (g as { mode?: unknown }).mode === "block",
    );
  return false;
}

/** The files that differ between the base and the head under `.codeplumb/`, sorted. Throws when git fails. */
export async function changedPolicyFiles(
  exec: Exec,
  cwd: string,
  env: NodeJS.ProcessEnv,
  base: string,
  head: string,
): Promise<string[]> {
  const r = await exec(
    "git",
    ["diff", "--name-only", "-z", "--no-renames", `${base}...${head}`, "--", POLICY_DIR],
    cwd,
    env,
  );
  if (r.code !== 0) {
    const detail = r.stderr.trim().split("\n").slice(-1).join(" ");
    throw new Error(`git diff failed (exit ${r.code})${detail ? `: ${detail}` : ""}`);
  }
  return r.stdout
    .split("\0")
    .filter((f) => f !== "")
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The text of `path` at `ref`, or undefined when it does not exist there. */
async function showAt(
  exec: Exec,
  cwd: string,
  env: NodeJS.ProcessEnv,
  ref: string,
  path: string,
): Promise<string | undefined> {
  const r = await exec("git", ["show", `${ref}:${path}`], cwd, env);
  return r.code === 0 ? r.stdout : undefined;
}

/** Whether `path` exists in `ref`'s tree. Throws on any git failure, so an error is never read as an absent file. */
async function pathExists(
  exec: Exec,
  cwd: string,
  env: NodeJS.ProcessEnv,
  ref: string,
  path: string,
): Promise<boolean> {
  const r = await exec("git", ["ls-tree", "--full-tree", "--name-only", "-z", ref, "--", path], cwd, env);
  if (r.code !== 0) {
    const detail = r.stderr.trim().split("\n").slice(-1).join(" ");
    throw new Error(`git ls-tree failed (exit ${r.code})${detail ? `: ${detail}` : ""}`);
  }
  return r.stdout.split("\0").includes(path);
}

/**
 * The CODEOWNERS rules of the base commit: the first of the three places that exists and is at most 3 MB. `found` is
 * false when none is usable; `oversized` then says a file exists that was over the limit. Throws when git fails for any
 * reason other than the path being absent.
 */
export async function loadBaseCodeownersFile(
  exec: Exec,
  cwd: string,
  env: NodeJS.ProcessEnv,
  base: string,
): Promise<{ found: boolean; oversized: boolean; rules: CodeownersRule[] }> {
  let oversized = false;
  for (const path of CODEOWNERS_PATHS) {
    if (!(await pathExists(exec, cwd, env, base, path))) continue;
    const text = await showAt(exec, cwd, env, base, path);
    if (text === undefined) throw new Error(`git show failed for ${path} at the base commit`);
    if (Buffer.byteLength(text) > CODEOWNERS_MAX_BYTES) {
      oversized = true;
      continue;
    }
    return { found: true, oversized: false, rules: parseCodeowners(text).rules };
  }
  return { found: false, oversized, rules: [] };
}

/** The CODEOWNERS rules of the base commit, empty when there is no file. */
export async function loadBaseCodeowners(
  exec: Exec,
  cwd: string,
  env: NodeJS.ProcessEnv,
  base: string,
): Promise<CodeownersRule[]> {
  return (await loadBaseCodeownersFile(exec, cwd, env, base)).rules;
}

export interface ReviewsTarget {
  apiUrl: string;
  token: string;
  /** `owner/name`. */
  repo: string;
  pr: number;
}

export interface ReviewsOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** The pull request's reviews, following `Link: rel="next"` for at most `REVIEW_PAGES_MAX` pages. Throws on any error. */
export async function listReviews(target: ReviewsTarget, opts: ReviewsOptions = {}): Promise<Review[]> {
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const api = target.apiUrl.replace(/\/+$/, "");
  const origin = new URL(api).origin;
  let url: string | undefined = `${api}/repos/${target.repo}/pulls/${target.pr}/reviews?per_page=100`;
  const out: Review[] = [];
  for (let page = 0; url !== undefined && page < REVIEW_PAGES_MAX; page++) {
    const res = await githubRequest(doFetch, sleep, target.token, "GET", url);
    const body: unknown = await res.json();
    if (!Array.isArray(body)) throw new Error("GitHub did not return a list of reviews");
    for (const r of body) {
      if (typeof r !== "object" || r === null) continue;
      const o = r as Record<string, unknown>;
      const user = o.user;
      const who =
        typeof user === "object" && user !== null && typeof (user as { login?: unknown }).login === "string"
          ? { login: (user as { login: string }).login }
          : null;
      out.push({ user: who, state: String(o.state ?? ""), commit_id: String(o.commit_id ?? "") });
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
    // a next link to another host never receives the token
    url = next?.startsWith(`${origin}/`) ? next : undefined;
  }
  return out;
}

export interface ApprovalContext {
  exec: Exec;
  cwd: string;
  /** The environment for `git`: the step's, without the GitHub token. */
  gitEnv: NodeJS.ProcessEnv;
  base: string;
  head: string;
  /** The head commit the review must be on. */
  headSha: string;
  author: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface ApprovalOutcome {
  result: ApprovalResult;
  /** For `unavailable`: what could not be read, the pull request's reviews or the changed files. */
  unavailableOf?: "reviews" | "files" | "codeowners";
  /** Whether the base's rules.json blocks anything. */
  blocks: boolean;
}

/**
 * Computes the approval for a pull request. It is independent of the CLI run. It never throws: anything that goes wrong
 * is an `unavailable` result with the reason. It reads reviews only when `.codeplumb/` changed.
 */
export async function computeApproval(
  env: NodeJS.ProcessEnv,
  prNumber: number,
  ctx: ApprovalContext,
): Promise<ApprovalOutcome> {
  const unavailable = (
    reason: string,
    of: "reviews" | "files" | "codeowners" = "reviews",
  ): ApprovalOutcome => ({
    result: {
      status: "unavailable",
      files: [],
      approvedBy: [],
      owners: [],
      reason: oneLine(reason),
      unavailableOf: of,
    },
    blocks: false,
    unavailableOf: of,
  });
  try {
    let files: string[];
    try {
      files = await changedPolicyFiles(ctx.exec, ctx.cwd, ctx.gitEnv, ctx.base, ctx.head);
    } catch (err) {
      return unavailable(err instanceof Error ? err.message : String(err), "files");
    }
    if (files.length === 0)
      return { result: { status: "not-needed", files, approvedBy: [], owners: [] }, blocks: false };
    const rulesText = (await showAt(ctx.exec, ctx.cwd, ctx.gitEnv, ctx.base, ".codeplumb/rules.json")) ?? "";
    const blocks = blocksAnything(rulesText);
    let owners: Awaited<ReturnType<typeof loadBaseCodeownersFile>>;
    try {
      owners = await loadBaseCodeownersFile(ctx.exec, ctx.cwd, ctx.gitEnv, ctx.base);
    } catch (err) {
      return unavailable(err instanceof Error ? err.message : String(err), "codeowners");
    }
    // Without a usable CODEOWNERS file approval cannot be established, whatever the reviews say, so the verdict does not
    // wait for (or depend on) reading them.
    if (!owners.found) {
      return {
        result: evaluateApproval({
          files,
          rules: [],
          codeownersFound: false,
          codeownersOversized: owners.oversized,
          reviews: [],
          headSha: ctx.headSha,
          author: ctx.author,
        }),
        blocks,
      };
    }
    const { rules } = owners;
    const token = env.CODEPLUMB_TOKEN ?? "";
    const repo = env.GITHUB_REPOSITORY ?? "";
    if (token === "" || !/^[\w.-]+\/[\w.-]+$/.test(repo))
      return unavailable("no github-token or repository to read reviews with");
    let reviews: Review[];
    try {
      reviews = await listReviews(
        { apiUrl: env.GITHUB_API_URL || "https://api.github.com", token, repo, pr: prNumber },
        { fetch: ctx.fetch, sleep: ctx.sleep },
      );
    } catch (err) {
      return unavailable(err instanceof ApiError || err instanceof Error ? err.message : String(err));
    }
    return {
      result: evaluateApproval({
        files,
        rules,
        codeownersFound: true,
        reviews,
        headSha: ctx.headSha,
        author: ctx.author,
      }),
      blocks,
    };
  } catch (err) {
    return unavailable(err instanceof Error ? err.message : String(err));
  }
}
