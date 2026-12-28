// The possible causes of a bug fix for the pull request comment (spec section 11, "Possible causes section"). On a
// pull request that looks like a fix (`fixEvidence`: its title, a bug label, or a closed issue with one;
// the input `origin-bug-labels` names the bug labels) the
// Action asks the installed CLI for `codeplumb origin --pr <n> ... --json`, which reads this checkout's git history and
// index. It makes no network call but the one GitHub lookup of the pull request's labels and closing issues, and it
// sends nothing anywhere.
//
// It never fails the Action: a lookup that fails, a CLI that exits non-zero or runs out of time, or an answer that does
// not parse is one warning line and no section. A pull request that is not a fix costs one GraphQL read and nothing
// else. The pull request's title and everything in the report are untrusted text; this file only passes them on as
// data (an argument of a child started without a shell, a field of a parsed report) and the comment renders them.
//
// The report is also left in `$RUNNER_TEMP/codeplumb-origin.json` (exactly the JSON the CLI printed, which parses with
// `BugOriginReportSchema`), so a later step of the same run reads it instead of computing it again.
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type FixEvidence, fixEvidence } from "../../packages/core/src/team/fix.js";
import { cleanUntrustedText } from "../../packages/core/src/text/untrusted.js";
import { type BugOriginReport, BugOriginReportSchema } from "../../packages/protocol/src/origin.js";
import { fetchPullFacts, graphqlUrl } from "./github.js";
import type { Exec, PullRequestPayload } from "./run.js";

/** What `detectOrigin` found for a pull request that looks like a fix. */
export interface OriginResult {
  /** Why the pull request counts as a fix; never empty. */
  evidence: FixEvidence[];
  /** The CLI's report, or null when it could not be computed (`note` says why). */
  report: BugOriginReport | null;
  /** Set only with no report: `needs fetch-depth: 0` for a shallow checkout. */
  note?: typeof SHALLOW_NOTE;
}

/** The note of a shallow checkout (the CLI's `shallow_clone` error). */
export const SHALLOW_NOTE = "needs fetch-depth: 0";

/** The file the report is left in, under `$RUNNER_TEMP`. */
export const ORIGIN_FILE = "codeplumb-origin.json";
/**
 * The time the lookup of the pull request's labels may take (one GraphQL call and its retries): the Action's own limit.
 */
export const LOOKUP_LIMIT_MS = 15_000;
/**
 * The time the CLI child may take in all (opening the index and the history phase): the Action's own limit, 2 minutes.
 * The child leads its own process group, which is killed when the limit passes.
 */
export const ORIGIN_LIMIT_MS = 120_000;
/**
 * Passed to the CLI as `--max-seconds`: the time its history phase may take (the CLI accepts 1 to 600; its default is
 * 120). When it passes, the CLI still prints a report and counts the skipped history in `limits.history_skipped`.
 */
export const ORIGIN_MAX_SECONDS = 60;
/** The time each of the two git calls before the CLI may take: the Action's own limit. */
export const GIT_LIMIT_MS = 10_000;
/** The largest answer read from the child, in characters (a report is far smaller). */
const MAX_REPORT_CHARS = 1024 * 1024;

const PR_RE = /^[1-9]\d{0,8}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const SHALLOW_RE = /needs the full git history/;

export interface OriginDeps {
  exec: Exec;
  /** The `codeplumb` binary. */
  codeplumb: string;
  cwd: string;
  /** The environment of the child: the step's environment without any token and without the team values. */
  childEnv: NodeJS.ProcessEnv;
  /** The event payload (`GITHUB_EVENT_PATH`), already read. */
  event: { pull_request?: PullRequestPayload };
  log: (line: string) => void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Called with the headers of the GitHub answer (the token check). */
  onHeaders?: (headers: Headers) => void;
  /** Overrides `LOOKUP_LIMIT_MS` (tests). */
  lookupLimitMs?: number;
  /** Overrides `ORIGIN_LIMIT_MS` (tests). */
  limitMs?: number;
  /** Overrides `GIT_LIMIT_MS` (tests). */
  gitLimitMs?: number;
}

/** `$RUNNER_TEMP/codeplumb-origin.json`, or undefined when the runner sets no `RUNNER_TEMP`. */
export function originFilePath(env: NodeJS.ProcessEnv): string | undefined {
  const dir = (env.RUNNER_TEMP ?? "").trim();
  return dir === "" ? undefined : join(dir, ORIGIN_FILE);
}

/** One plain line of untrusted text: no control characters, no line breaks, cut to 200 characters. */
const oneLine = (text: string): string => cleanUntrustedText(text, 200);

/**
 * The label names of the input `origin-bug-labels` (commas or line breaks between them), in lower case. A value that
 * names no label counts as the default, `bug`.
 */
function bugLabelSet(value: string | undefined): Set<string> {
  const names = (value ?? "")
    .split(/[,\n]/)
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");
  return new Set(names.length === 0 ? ["bug"] : names);
}

const warn = (reason: string): string =>
  `::warning title=CodePlumb::Possible causes of the bug are not shown: ${oneLine(reason)}`;

/**
 * The text of a regular file of at most `MAX_REPORT_CHARS * 4` bytes, or null. A pipe, a directory or a device (also
 * one swapped in after the check) is refused: the file is opened without waiting and read up to the cap only.
 */
function readRegularFile(path: string): string | null {
  const cap = MAX_REPORT_CHARS * 4;
  let fd: number | undefined;
  try {
    if (!statSync(path).isFile()) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(cap + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    return total > cap ? null : buf.toString("utf8", 0, total);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The report in the file, when it is a report of this pull request at this head; otherwise null. */
export function readReport(path: string | undefined, pr: number, head: string): BugOriginReport | null {
  if (path === undefined) return null;
  try {
    const text = readRegularFile(path);
    if (text === null) return null;
    const parsed = BugOriginReportSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return null;
    const { fix } = parsed.data;
    return fix.kind === "pr" && fix.pr === pr && fix.head === head ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Whether `HEAD` is the pull request's head, or a merge commit that has it as a parent (the default `pull_request` checkout). */
async function checkoutKind(deps: OriginDeps, head: string): Promise<"head" | "merge" | "other"> {
  const r = await deps.exec(
    "git",
    ["rev-list", "--parents", "-n", "1", "HEAD"],
    deps.cwd,
    deps.childEnv,
    deps.gitLimitMs ?? GIT_LIMIT_MS,
  );
  if (r.timedOut)
    throw new Error(`git did not answer in ${Math.round((deps.gitLimitMs ?? GIT_LIMIT_MS) / 1000)} s`);
  if (r.code !== 0) throw new Error("git could not read HEAD");
  const [self, ...parents] = r.stdout.trim().split(/\s+/);
  if (self === head) return "head";
  return parents.includes(head) ? "merge" : "other";
}

/**
 * The possible causes of this pull request, or null when it is not a fix, the input `origin` is `off`, this is not a
 * `pull_request` event, or anything went wrong (a warning line says what). Never throws. A fix pull request on a
 * shallow checkout gets `{ evidence, report: null, note }`. Runs the CLI at most once per run: a report already in
 * `$RUNNER_TEMP/codeplumb-origin.json` for this pull request and head is read instead.
 */
export async function detectOrigin(env: NodeJS.ProcessEnv, deps: OriginDeps): Promise<OriginResult | null> {
  const file = originFilePath(env);
  const clear = (): void => {
    // A report left by an earlier job on the same runner is never taken for this run's.
    if (file === undefined) return;
    try {
      rmSync(file, { force: true });
    } catch {
      // nothing to remove, or no right to
    }
  };
  try {
    return await detect(env, deps, file, clear);
  } catch (err) {
    clear();
    deps.log(warn(err instanceof Error ? err.message : String(err)));
    return null;
  }
}

async function detect(
  env: NodeJS.ProcessEnv,
  deps: OriginDeps,
  file: string | undefined,
  clear: () => void,
): Promise<OriginResult | null> {
  const input = (env.CODEPLUMB_ORIGIN ?? "").trim().toLowerCase();
  if (input === "off") {
    clear();
    return null;
  }
  const pr = deps.event.pull_request;
  const number = pr?.number;
  const baseSha = pr?.base?.sha;
  const headSha = pr?.head?.sha;
  // Only a `pull_request` run: the checkout of any other event is not the pull request's.
  if (
    env.GITHUB_EVENT_NAME !== "pull_request" ||
    number === undefined ||
    !PR_RE.test(String(number)) ||
    baseSha === undefined ||
    headSha === undefined ||
    !SHA_RE.test(baseSha) ||
    !SHA_RE.test(headSha)
  ) {
    clear();
    return null;
  }
  const token = env.CODEPLUMB_TOKEN ?? "";
  const repo = env.GITHUB_REPOSITORY ?? "";
  if (token === "" || repo === "") {
    clear();
    return null;
  }

  // The lookup of the labels and closing issues: one GraphQL call under its own time limit.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), deps.lookupLimitMs ?? LOOKUP_LIMIT_MS);
  const doFetch = deps.fetch ?? fetch;
  let facts: Awaited<ReturnType<typeof fetchPullFacts>>;
  try {
    facts = await fetchPullFacts(
      { graphqlUrl: graphqlUrl(env), token, repo, pr: number },
      {
        fetch: (url, init) => doFetch(url, { ...init, signal: abort.signal }),
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
        ...(deps.onHeaders === undefined ? {} : { onHeaders: deps.onHeaders }),
      },
    );
  } catch (err) {
    clear();
    const reason = abort.signal.aborted
      ? "the pull request lookup timed out"
      : `the pull request lookup failed (${err instanceof Error ? err.message : String(err)})`;
    deps.log(warn(reason));
    return null;
  } finally {
    clearTimeout(timer);
  }
  // The title is the one the event carried when this run started; the lookup's is the fallback.
  const title = typeof pr?.title === "string" ? pr.title : facts.title;
  // `fixEvidence` knows the one label `bug`, so each label is handed to it as `bug` or as nothing.
  const bugLabels = bugLabelSet(env.CODEPLUMB_ORIGIN_BUG_LABELS);
  const asBug = (labels: string[]): string[] =>
    labels.map((l) => (bugLabels.has(l.toLowerCase()) ? "bug" : ""));
  const evidence = fixEvidence({
    title,
    labels: asBug(facts.labels),
    closes: facts.closes.map((issue) => ({ labels: asBug(issue.labels) })),
  });
  if (evidence.length === 0) {
    clear();
    return null;
  }

  const earlier = readReport(file, number, headSha);
  if (earlier !== null) return { evidence, report: earlier };
  clear();

  // A shallow clone cannot answer (and hides the merge commit's parents), so it gets the note before anything else.
  const shallow = await deps.exec(
    "git",
    ["rev-parse", "--is-shallow-repository"],
    deps.cwd,
    deps.childEnv,
    deps.gitLimitMs ?? GIT_LIMIT_MS,
  );
  if (shallow.timedOut)
    throw new Error(`git did not answer in ${Math.round((deps.gitLimitMs ?? GIT_LIMIT_MS) / 1000)} s`);
  if (shallow.code === 0 && shallow.stdout.trim() === "true")
    return { evidence, report: null, note: SHALLOW_NOTE };
  const checkout = await checkoutKind(deps, headSha);
  if (checkout === "other") {
    deps.log(warn("the checkout is neither the pull request's head nor a merge of it"));
    return null;
  }
  // Arguments, never a shell command line: the title is data. `--title=<text>` keeps a title that starts with `-` a value.
  const cleanTitle = cleanUntrustedText(title, 200);
  const args = [
    "origin",
    "--pr",
    String(number),
    "--base",
    baseSha,
    "--head",
    headSha,
    ...(cleanTitle === "" ? [] : [`--title=${cleanTitle}`]),
    "--max-seconds",
    String(ORIGIN_MAX_SECONDS),
    ...(checkout === "merge" ? ["--head-is-checkout"] : []),
    "--json",
  ];
  const limit = deps.limitMs ?? ORIGIN_LIMIT_MS;
  const run = await deps.exec(deps.codeplumb, args, deps.cwd, deps.childEnv, limit);
  if (run.timedOut) {
    deps.log(warn(`codeplumb origin did not finish in ${Math.round(limit / 1000)} s`));
    return null;
  }
  if (run.code !== 0) {
    if (SHALLOW_RE.test(run.stderr)) return { evidence, report: null, note: SHALLOW_NOTE };
    const detail = run.stderr.trim().split("\n").slice(-1).join(" ");
    deps.log(warn(`codeplumb origin failed (exit ${run.code})${detail === "" ? "" : `: ${detail}`}`));
    return null;
  }
  if (run.stdout.length > MAX_REPORT_CHARS) {
    deps.log(warn("codeplumb origin printed more than the report limit"));
    return null;
  }
  let report: BugOriginReport;
  try {
    const parsed = BugOriginReportSchema.safeParse(JSON.parse(run.stdout));
    if (!parsed.success) throw new Error("not a report");
    report = parsed.data;
  } catch {
    deps.log(warn("codeplumb origin did not print a bug-origin report"));
    return null;
  }
  if (report.fix.kind !== "pr" || report.fix.pr !== number) {
    deps.log(warn("codeplumb origin printed the report of another pull request"));
    return null;
  }
  if (file !== undefined) {
    try {
      // `wx`: never through a link someone left at that name (the file was removed just above).
      writeFileSync(file, run.stdout, { flag: "wx" });
    } catch (err) {
      deps.log(
        `codeplumb-action: bug-origin report not left for later steps: ${oneLine(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }
  return { evidence, report };
}
