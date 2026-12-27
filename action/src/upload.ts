// The upload step of the Action. It runs after the index and the comment steps of action.yml and sends what a team
// server needs: the graph of the default branch after a push, a pull request's change set on its events, a close call
// when the pull request closes. It decides from the event values in the environment, runs the installed CLI
// (`codeplumb upload`) and nothing else. A pull request from a fork uploads nothing. With `team-branches: push` a push to
// another branch uploads that branch as an in-progress change set (unless it has an open pull request, which one call
// to the GitHub API settles), and deleting the branch closes it. It fails open: an upload that does not work is one
// warning line, never a failed job. The team token is only ever passed to the CLI through the child's environment;
// it is never part of an argument or of a log line. The GitHub token goes to api.github.com and nowhere else.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cleanUntrustedText } from "../../packages/core/src/text/untrusted.js";
import { handOffPath } from "./handoff.js";
import { originFilePath, readReport } from "./origin.js";
import type { ExecResult } from "./run.js";
import { withoutGithubTokens } from "./token.js";

/**
 * Like `Exec` in run.ts, with the environment of the child: the CLI reads the team settings from it. With `timeoutMs`
 * the child is killed when the time passes, and the result has `timedOut: true`.
 */
export type UploadExec = (
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
) => Promise<ExecResult>;

export interface UploadDeps {
  exec?: UploadExec;
  /** For the one pull request lookup; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  log?: (line: string) => void;
  cwd?: string;
}

/** Runs a program with this environment; a program that cannot start is a result with code 127, not a throw. */
export const defaultUploadExec: UploadExec = (file, args, cwd, env, timeoutMs) =>
  new Promise((resolve) => {
    const limited = timeoutMs !== undefined;
    // With a limit the child leads its own process group, which is killed at the limit, so a helper that inherited the
    // pipes cannot outlive it. Without one the call is exactly as it always was.
    const child = spawn(file, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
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
        kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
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

const PR_RE = /^[1-9]\d{0,8}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The lookup is a courtesy: a slow answer is the same as no answer, and the branch is uploaded. */
const LOOKUP_TIMEOUT_MS = 10_000;
const SHA_RE = /^[0-9a-f]{40}$/;
/** `codeplumb upload`'s exit code for a 402 (`EXIT_REFUSED` in the CLI): the last stderr line ends with the server's message. */
const EXIT_REFUSED = 3;

export interface UploadResult {
  /**
   * What happened: the CLI ran and exited 0, nothing was sent (on purpose, or the server refused it with a 402: one
   * notice), or the upload failed (one warning).
   */
  outcome: "uploaded" | "skipped" | "failed";
}

/** The environment names the CLI reads its settings from; the child gets them on top of the step's environment. */
const CHILD_NAMES = [
  "CODEPLUMB_SERVER",
  "CODEPLUMB_ORG",
  "CODEPLUMB_TOKEN",
  "CODEPLUMB_PR_OWNER",
  "CODEPLUMB_PR_TITLE",
  "CODEPLUMB_PR_HEAD_REF",
  "CODEPLUMB_PR_BASE_BRANCH",
  "CODEPLUMB_PR_CREATED_AT",
] as const;

/** The time the report upload of a fix pull request may take in all. */
export const ORIGIN_UPLOAD_LIMIT_MS = 60_000;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Whether the branch has an open pull request: one call to `GET /repos/<repo>/pulls?head=<owner>:<branch>&state=open`
 * with the GitHub token. Any failure (no token, no answer, a status other than 200, a body that is not a list) is
 * `false`, so the branch is uploaded anyway. The token goes to api.github.com only: the URL is built here from a
 * checked `owner/name`, never from the environment.
 */
async function hasOpenPullRequest(
  env: NodeJS.ProcessEnv,
  branch: string,
  doFetch: typeof fetch,
  githubToken: string,
): Promise<boolean> {
  const repo = (env.GITHUB_REPOSITORY ?? "").trim();
  if (githubToken === "" || !REPO_RE.test(repo)) return false;
  const owner = repo.slice(0, repo.indexOf("/"));
  const url = `https://api.github.com/repos/${repo}/pulls?head=${encodeURIComponent(owner)}:${encodeURIComponent(branch)}&state=open`;
  try {
    const res = await doFetch(url, {
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "codeplumb-action",
      },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (res.status !== 200) return false;
    const body: unknown = await res.json();
    return Array.isArray(body) && body.length > 0;
  } catch {
    return false;
  }
}

export async function runUpload(env: NodeJS.ProcessEnv, deps: UploadDeps = {}): Promise<UploadResult> {
  const exec = deps.exec ?? defaultUploadExec;
  const log = deps.log ?? ((line: string) => console.log(line));
  const cwd = deps.cwd ?? process.cwd();
  const token = env.CODEPLUMB_TOKEN ?? "";
  const githubToken = (env.GITHUB_TOKEN ?? "").trim();
  const scrub = (text: string): string =>
    [token, githubToken].reduce((t, secret) => (secret === "" ? t : t.split(secret).join("***")), text);
  const say = (line: string): void => log(scrub(line));
  const val = (name: string): string => (env[name] ?? "").trim();
  const warn = (reason: string): UploadResult => {
    say(`::warning title=CodePlumb::upload failed: ${oneLine(reason)}`);
    return { outcome: "failed" };
  };

  try {
    const event = val("CODEPLUMB_EVENT");
    const action = val("CODEPLUMB_EVENT_ACTION");
    const skip = (line: string): UploadResult => {
      say(line);
      return { outcome: "skipped" };
    };

    let args: string[];
    // Set for a pull request event that sends a change set: its number and head commit, for the bug-origin report.
    let reportFor: { number: number; head: string } | undefined;
    if (event === "pull_request") {
      // 1. A pull request from another repository (or from a deleted one) never uploads.
      const headRepo = val("CODEPLUMB_HEAD_REPO").toLowerCase();
      if (headRepo === "" || headRepo !== val("GITHUB_REPOSITORY").toLowerCase()) {
        return skip("fork: upload skipped");
      }
      const number = val("CODEPLUMB_PR");
      const head = val("CODEPLUMB_PR_HEAD_SHA");
      if (action === "closed") {
        // 4. A close needs no index, so the failed index does not stop it.
        if (!PR_RE.test(number) || !SHA_RE.test(head)) {
          return warn("the event has no pull request number and head commit");
        }
        args = ["upload", "--pr", number, "--head", head, "--close"];
        if (val("CODEPLUMB_PR_MERGED") === "true") args.push("--merged");
      } else if (action === "opened" || action === "synchronize" || action === "reopened") {
        // 3.
        if (val("CODEPLUMB_INDEX_FAILED") !== "") return skip("upload skipped: the index failed");
        const base = val("CODEPLUMB_PR_BASE_SHA");
        if (!PR_RE.test(number) || !SHA_RE.test(base) || !SHA_RE.test(head)) {
          return warn("the event has no pull request number, base commit and head commit");
        }
        args = ["upload", "--pr", number, "--base", base, "--head", head];
        // The comment step leaves the collisions it computed here (`action/src/run.ts` writes the same path); no file
        // means they are unknown, so the upload carries none.
        const dir = val("RUNNER_TEMP");
        const collisionsFile = dir === "" ? "" : join(dir, "codeplumb", "collisions.json");
        if (collisionsFile !== "" && existsSync(collisionsFile)) args.push("--collisions", collisionsFile);
        // The gate step leaves its report here (`action/src/check.ts`, also when it fails the job); its counts ride along
        // with the change set. No file means no gate ran, so the upload carries none.
        const checkFile = handOffPath(env, "check.json");
        if (checkFile !== undefined && existsSync(checkFile)) args.push("--counts", checkFile);
        reportFor = { number: Number(number), head };
      } else {
        return skip(`upload skipped: pull request action ${action} does not upload`);
      }
    } else if (event === "push") {
      // 2. The default branch uploads as the snapshot; origin/HEAD is usually unset in CI, so the Action checks from
      //    the event. Another branch uploads as an in-progress change set only with `team-branches: push`.
      const branch = val("CODEPLUMB_REF_NAME");
      const def = val("CODEPLUMB_DEFAULT_BRANCH");
      const isBranch = val("GITHUB_REF").startsWith("refs/heads/");
      const branchUpload =
        val("CODEPLUMB_BRANCHES") === "push" && branch !== "" && def !== "" && branch !== def && isBranch;
      if (!branchUpload && (branch === "" || branch !== def || !isBranch)) {
        return skip(`upload skipped: push to ${branch} is not the default branch (${def})`);
      }
      if (val("CODEPLUMB_INDEX_FAILED") !== "") return skip("upload skipped: the index failed");
      if (branchUpload) {
        // A run with no team token (a fork's run has none) sends nothing.
        if (token === "") return skip("upload skipped: no team token");
        // 2a. A pull request for the branch has its own change set, which covers it.
        if (await hasOpenPullRequest(env, branch, deps.fetch ?? fetch, githubToken)) {
          return skip(`upload skipped: branch ${branch} has an open pull request`);
        }
        args = ["upload", "--branch", branch, "--base-branch", def];
      } else {
        args = ["upload", "--force-main"];
        if (val("CODEPLUMB_TEAM_RULE_USES").toLowerCase() === "on") args.push("--rule-uses");
      }
    } else if (
      event === "delete" &&
      val("CODEPLUMB_BRANCHES") === "push" &&
      val("CODEPLUMB_REF_TYPE") === "branch"
    ) {
      // 2b. A deleted branch closes its change set. Nothing was indexed, and no checkout of the branch exists.
      const ref = val("CODEPLUMB_EVENT_REF");
      if (token === "") return skip("upload skipped: no team token");
      if (ref === "") return warn("the delete event names no branch");
      args = ["upload", "--branch", ref, "--close"];
    } else {
      // 5.
      return skip(`upload skipped: event ${event} does not upload`);
    }

    const home = val("CODEPLUMB_HOME");
    if (home === "") return warn("CODEPLUMB_HOME is not set");
    // The CLI talks to the team server only: no GitHub token and no runtime token, and CODEPLUMB_TOKEN is the team token.
    const childEnv: NodeJS.ProcessEnv = withoutGithubTokens(env);
    for (const name of CHILD_NAMES) if (env[name] !== undefined) childEnv[name] = env[name];
    if (env.CODEPLUMB_TOKEN !== undefined) childEnv.CODEPLUMB_TOKEN = env.CODEPLUMB_TOKEN;
    const r = await exec(`${home}/bin/codeplumb`, args, cwd, childEnv);
    for (const line of r.stdout.split("\n")) if (line.trim() !== "") say(`codeplumb-upload: ${line.trim()}`);
    if (r.code === 0) {
      if (reportFor !== undefined && val("CODEPLUMB_ORIGIN").toLowerCase() !== "off") {
        await uploadOriginReport(env, reportFor, { exec, cwd, home, childEnv, say });
      }
      return { outcome: "uploaded" };
    }
    const lines = r.stderr
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "");
    const last = lines[lines.length - 1] ?? `codeplumb upload exited with code ${r.code}`;
    if (r.code === EXIT_REFUSED) {
      // `%` is the workflow command escape, so the server's text cannot start one of its own.
      const message = oneLine(scrub(last)).replace(/^team_rejected: /, "");
      say(`::notice title=CodePlumb::not uploaded: ${message.replaceAll("%", "%25")}`);
      return { outcome: "skipped" };
    }
    return warn(scrub(last));
  } catch (err) {
    return warn(scrub(err instanceof Error ? err.message : String(err)));
  }
}

/**
 * After the change set upload: sends the bug-origin report of a fix pull request, when the comment step left one for
 * this pull request and head in `$RUNNER_TEMP` (`origin.ts`). It reads that file; it never builds the report. The
 * CLI (`codeplumb origin --pr <n> --report <file> --upload`) does the send, with the child environment of the change
 * set upload and a time limit, and checks the version of the server before any request. Nothing is sent without a
 * report, and nothing here throws or changes the result of the upload: the one line it writes says that the report
 * was uploaded, or that it was not and why. The CLI's stdout (the report) is never logged; of its stderr only the
 * last line is read, and it holds a fixed reason of the client.
 */
async function uploadOriginReport(
  env: NodeJS.ProcessEnv,
  fix: { number: number; head: string },
  run: {
    exec: UploadExec;
    cwd: string;
    home: string;
    childEnv: NodeJS.ProcessEnv;
    say: (line: string) => void;
  },
): Promise<void> {
  try {
    const file = originFilePath(env);
    if (file === undefined || readReport(file, fix.number, fix.head) === null) return;
    const args = ["origin", "--pr", String(fix.number), "--report", file, "--head", fix.head, "--upload"];
    const r = await run.exec(
      `${run.home}/bin/codeplumb`,
      args,
      run.cwd,
      run.childEnv,
      ORIGIN_UPLOAD_LIMIT_MS,
    );
    const fail = (reason: string): void =>
      run.say(
        `::warning title=CodePlumb::bug-origin report not uploaded: ${cleanUntrustedText(reason, 200).replaceAll("%", "%25")}`,
      );
    if (r.timedOut === true) return fail(`it did not finish in ${ORIGIN_UPLOAD_LIMIT_MS / 1000} s`);
    const last =
      r.stderr
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== "")
        .pop() ?? "";
    const sent = /^report uploaded \(PR #([1-9]\d{0,8})\)$/.exec(last);
    if (r.code === 0 && sent !== null) {
      run.say(`codeplumb-upload: bug-origin report uploaded (PR #${sent[1]})`);
      return;
    }
    const why = /^report not uploaded: (.+)$/.exec(last);
    if (r.code === 0 && why?.[1] !== undefined) return fail(why[1]);
    fail(r.code === 0 ? "the CLI gave no answer" : `the CLI exited with code ${r.code}`);
  } catch {
    run.say("::warning title=CodePlumb::bug-origin report not uploaded: unexpected error");
  }
}
