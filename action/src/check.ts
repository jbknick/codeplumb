// The gate step of the Action (V3T-09), bundled into the release tarball as dist/check.js. It runs in every `mode`:
// `codeplumb check --base <base> --policy-from <base> --json` reads the policy (rules, waivers, baseline) from the BASE
// commit, never from the head, and the job fails when the report has a blocking finding, so the job can be a required
// status check. It fails open: a CodePlumb error is a `neutral` result and exit 0. In `comment` mode it makes no GitHub
// call; it hands two files to the later steps (under $RUNNER_TEMP/codeplumb/): `check.json`, the CLI's report as
// printed, and `gate.json`, the `GateResult` that the comment step renders as its `### Gate` section. In `check` and
// `both` mode it also creates the `CodePlumb` check run (checks.ts, V3T-29) with an annotation per new finding, and
// when no run can be made it prints the findings as workflow commands and writes the job summary. The exit code is the
// gate's own in every case: a check run that fails or cannot be made never changes it.
//
// Everything that comes from the reviewed repository (paths, messages) is untrusted. It reaches the log only through
// `escapeCommand` and `escapeProperty`, so a path holding `%0A::warning::x` stays inside one `::error` line.
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanUntrustedText } from "../../packages/core/src/text/untrusted.js";
import { type ApprovalOutcome, approvalFindings, computeApproval, summaryLine } from "./approval.js";
import { buildAnnotations, buildCheckSummary, type CheckReport, GithubChecks } from "./checks.js";
import { GATE_LIST_MAX, type GateBlockingFinding, type GateResult } from "./comment.js";
import { handOffPath } from "./handoff.js";
import { defaultExec, isForkPullRequest, type RunDeps, readEvent } from "./run.js";
import { teamBoundaries } from "./team.js";
import { tokenWatch, withoutGithubTokens } from "./token.js";

/** The most `::error` lines the gate prints for a failed job, and the most findings printed when no check run was made. */
export const ERROR_LINES_MAX = 50;
/** The most team crossings that become findings. */
const TEAM_FINDINGS_MAX = 200;
const NOTE_PREFIX = "block not applied:";

/** One finding of `codeplumb check --json`. */
export interface GateFinding {
  rule: string;
  check: string;
  path: string;
  line: number;
  message: string;
  key: string;
  level: "error" | "warning" | "note";
  status: "new" | "existing" | "waived";
  note?: string;
}

interface Report {
  policy: string;
  blocking: number;
  existing: number;
  waived: number;
  existingBy: { cycles: number; duplicates: number };
  findings: GateFinding[];
  failed?: string;
}

/** The data of a workflow command: `%`, CR and LF escaped (what the runner reads back). */
export function escapeCommand(text: string): string {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

/** A property of a workflow command: as `escapeCommand`, and `:` and `,` too. */
export function escapeProperty(text: string): string {
  return escapeCommand(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

/** One line, at most 200 characters, with control characters cleaned. */
function oneLine(text: string): string {
  return cleanUntrustedText(text, 200)
    .replace(/[\r\n]+/g, " ")
    .trim();
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function parseFinding(f: unknown): GateFinding | null {
  if (typeof f !== "object" || f === null) return null;
  const o = f as Record<string, unknown>;
  if (
    typeof o.rule !== "string" ||
    typeof o.check !== "string" ||
    typeof o.path !== "string" ||
    typeof o.message !== "string" ||
    typeof o.key !== "string" ||
    typeof o.line !== "number" ||
    !Number.isFinite(o.line)
  )
    return null;
  if (o.level !== "error" && o.level !== "warning" && o.level !== "note") return null;
  if (o.status !== "new" && o.status !== "existing" && o.status !== "waived") return null;
  return {
    rule: o.rule,
    check: o.check,
    path: o.path,
    line: o.line,
    message: o.message,
    key: o.key,
    level: o.level,
    status: o.status,
    ...(typeof o.note === "string" ? { note: o.note } : {}),
  };
}

/**
 * The report of `codeplumb check --json`, read defensively: a finding that fails the check is dropped and counted
 * (one log line), `existingBy` may be absent. Throws with a reason when the text is not a report at all.
 */
function parseReport(raw: unknown, log: (line: string) => void): Report {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error("the report is not an object");
  const o = raw as Record<string, unknown>;
  if (typeof o.failed === "string") {
    return {
      policy: "",
      blocking: 0,
      existing: 0,
      waived: 0,
      existingBy: { cycles: 0, duplicates: 0 },
      findings: [],
      failed: o.failed,
    };
  }
  if (!isCount(o.blocking) || !isCount(o.existing) || !isCount(o.waived) || typeof o.policy !== "string")
    throw new Error("the report lacks its counts or its policy commit");
  if (!Array.isArray(o.findings)) throw new Error("the report has no findings list");
  const findings: GateFinding[] = [];
  let dropped = 0;
  for (const f of o.findings) {
    const p = parseFinding(f);
    if (p === null) dropped++;
    else findings.push(p);
  }
  if (dropped > 0) log(`codeplumb-action: dropped ${dropped} malformed finding(s)`);
  const by = o.existingBy as Record<string, unknown> | null | undefined;
  const existingBy =
    typeof by === "object" && by !== null && isCount(by.cycles) && isCount(by.duplicates)
      ? { cycles: by.cycles, duplicates: by.duplicates }
      : { cycles: 0, duplicates: 0 };
  return {
    policy: o.policy,
    blocking: o.blocking,
    existing: o.existing,
    waived: o.waived,
    existingBy,
    findings,
  };
}

const neutral = (reason: string): GateResult => ({
  conclusion: "neutral",
  title: "CodePlumb could not check this pull request",
  blocking: 0,
  warnings: 0,
  existing: 0,
  waived: 0,
  policy: "",
  blockingFindings: [],
  blockingMore: 0,
  notes: [],
  reason: oneLine(reason),
});

/** The exit code of the gate step for a result: 1 only for `failure`. */
export const gateExitCode = (r: GateResult): 0 | 1 => (r.conclusion === "failure" ? 1 : 0);

function writeFileQuietly(path: string | undefined, text: string, log: (line: string) => void): void {
  if (path === undefined) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  } catch (err) {
    log(
      `codeplumb-action: could not write a hand-off file: ${oneLine(err instanceof Error ? err.message : String(err))}`,
    );
  }
}

export async function runGate(env: NodeJS.ProcessEnv, deps: RunDeps = {}): Promise<GateResult> {
  const exec = deps.exec ?? defaultExec;
  const log = deps.log ?? ((line: string) => console.log(line));
  const cwd = deps.cwd ?? process.cwd();
  const mode = (env.CODEPLUMB_MODE ?? "comment").trim();

  // 1. Base and head, as run() reads them.
  const event = readEvent(env.GITHUB_EVENT_PATH);
  const pr = event.pull_request;
  const baseRef = env.CODEPLUMB_BASE || pr?.base?.sha;
  const headRef = env.CODEPLUMB_HEAD || pr?.head?.sha;
  if (!baseRef || !headRef) {
    throw new Error(
      "no base and head to review: run on a pull_request event, or set the base and head inputs",
    );
  }
  const base: string = baseRef;
  const head: string = headRef;

  // A file left by an earlier run of a job on the same runner is never read as this run's answer.
  const checkPath = handOffPath(env, "check.json");
  const gatePath = handOffPath(env, "gate.json");
  for (const p of [checkPath, gatePath]) {
    if (p === undefined) continue;
    try {
      rmSync(p, { force: true });
    } catch {
      // nothing to remove or no right to: the write below says so if the directory is unusable
    }
  }

  // No child process (the CLI, git) gets the GitHub token or the runtime token.
  const plainEnv: NodeJS.ProcessEnv = withoutGithubTokens(env);
  for (const k of [
    "CODEPLUMB_TEAM_SERVER",
    "CODEPLUMB_TEAM_ORG",
    "CODEPLUMB_TEAM_TOKEN",
    "CODEPLUMB_TEAM_BOUNDARY_CHECK",
  ])
    delete plainEnv[k];

  let result: GateResult;
  let errors: GateFinding[] = [];
  let allFindings: GateFinding[] = [];
  try {
    const earlier = (env.CODEPLUMB_FAILURE ?? "").trim();
    // An earlier step (install, index, embed) already failed and said why: the CLI is not run.
    if (earlier !== "") throw new Error(earlier);
    const bin = env.CODEPLUMB_BIN || (env.CODEPLUMB_HOME ? join(env.CODEPLUMB_HOME, "bin", "codeplumb") : "");
    if (bin === "") throw new Error("CODEPLUMB_HOME is not set: the install step of action.yml sets it");

    // 2a. The code-owner approval for a change to `.codeplumb/` (approval.ts). It reads the base commit's CODEOWNERS and the
    // pull request's reviews, and changes no argument of the CLI below: an approval never makes an added waiver count.
    const prNumber = pr?.number ?? event.number;
    const headSha = (env.CODEPLUMB_HEAD_SHA || "").trim() || head;
    let approval: ApprovalOutcome | undefined;
    if (typeof prNumber === "number" && prNumber > 0) {
      approval = await computeApproval(env, prNumber, {
        exec,
        cwd,
        gitEnv: plainEnv,
        base,
        head,
        headSha,
        author: (env.CODEPLUMB_PR_AUTHOR ?? pr?.user?.login ?? "").trim(),
        fetch: deps.fetch,
        sleep: deps.sleep,
      });
      if (approval.result.status === "unavailable") {
        const reason = escapeCommand(approval.result.reason ?? "unknown error");
        log(
          approval.unavailableOf === "files"
            ? `::warning title=CodePlumb::cannot list the files changed under .codeplumb/ (${reason}); the approval check did not run`
            : approval.unavailableOf === "codeowners"
              ? `::warning title=CodePlumb::cannot read the base commit's CODEOWNERS (${reason}); the approval check did not run`
              : `::warning title=CodePlumb::cannot read the pull request's reviews (${reason}); the approval check did not run`,
        );
      }
    }

    // 2b. The gate: the policy comes from the base commit, never the head.
    const run = await exec(bin, ["check", "--base", base, "--policy-from", base, "--json"], cwd, plainEnv);
    let parsed: unknown;
    try {
      parsed = JSON.parse(run.stdout);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed === "object" && parsed !== null) writeFileQuietly(checkPath, run.stdout, log);
    if (run.code !== 0 && run.code !== 1) {
      const detail = run.stderr.trim().split("\n").slice(-3).join(" ");
      throw new Error(`codeplumb check failed (exit ${run.code})${detail ? `: ${detail}` : ""}`);
    }
    if (parsed === undefined) throw new Error("codeplumb check did not print JSON");
    // 3. The report, read defensively.
    const report = parseReport(parsed, log);
    if (report.failed !== undefined) throw new Error(report.failed);
    const findings = [...report.findings];
    allFindings = findings;

    // 4. Team boundaries (action/src/team.ts): each crossing is a finding; blocking only when the server's mode is
    // `check` and the workflow did not turn the check off.
    const answer = await teamBoundaries(env, {
      exec,
      codeplumb: bin,
      cwd,
      base,
      head,
      plainEnv,
      fork: env.CODEPLUMB_FORK === "true" || isForkPullRequest(pr),
      log,
    });
    let teamBlocking = 0;
    let teamChecked = false;
    if (answer !== null) {
      const blocks =
        answer.mode === "check" && (env.CODEPLUMB_TEAM_BOUNDARY_CHECK ?? "").trim().toLowerCase() !== "off";
      const level = blocks ? "error" : "warning";
      teamChecked = blocks;
      // A crossing the CLI already reports as `boundary` at the same path and line is not added twice, unless the team
      // crossing blocks and the CLI's finding does not: the stricter level is kept, so dedup never turns a block off.
      const key = (f: GateFinding): string => `${f.path}\0${f.line}`;
      const seenAny = new Set(findings.filter((f) => f.check === "boundary").map(key));
      const seenBlocking = new Set(
        findings.filter((f) => f.check === "boundary" && f.status === "new" && f.level === "error").map(key),
      );
      for (const c of answer.crossings.slice(0, TEAM_FINDINGS_MAX)) {
        const line = Math.max(1, c.srcLine);
        const at = `${c.srcPath}\0${line}`;
        if (blocks ? seenBlocking.has(at) : seenAny.has(at)) continue;
        findings.push({
          rule: "codeplumb/team-boundary",
          check: "team-boundary",
          path: c.srcPath,
          line,
          message: `${c.srcGroup} → ${c.dstGroup}: ${c.srcName} uses ${c.dstName}`,
          key: `team-boundary:${c.srcPath}:${c.srcLine}:${c.dstPath}:${c.dstLine}`,
          level,
          status: "new",
        });
        if (blocks) teamBlocking++;
      }
      // A file the gate did not analyze can be either end of a required team boundary crossing, so it blocks too.
      if (blocks) {
        for (const [i, f] of findings.entries()) {
          if (f.check !== "unchecked" || f.status !== "new" || f.level !== "warning") continue;
          findings[i] = { ...f, level: "error" };
          teamBlocking++;
        }
      }
    }

    let approvalBlocking = 0;
    if (approval !== undefined && approval.result.status !== "unavailable") {
      const added = approvalFindings(approval.result, headSha, approval.blocks);
      approvalBlocking = added.filter((f) => f.level === "error").length;
      findings.push(...added);
    }

    errors = findings
      .filter((f) => f.status === "new" && f.level === "error")
      .sort(
        (a, b) =>
          cmp(a.path, b.path) || a.line - b.line || cmp(a.check, b.check) || cmp(a.message, b.message),
      );
    const warnings = findings.filter((f) => f.status === "new" && f.level !== "error").length;
    const notes: string[] = [];
    for (const f of findings) {
      if (f.note?.startsWith(NOTE_PREFIX) && !notes.includes(f.note)) notes.push(f.note);
    }
    const approvalText = approval === undefined ? undefined : summaryLine(approval.result, headSha);
    const common = {
      teamChecked,
      teamBlocking,
      existing: report.existing,
      waived: report.waived,
      policy: report.policy,
      warnings,
      notes,
      ...(approvalText !== undefined ? { approval: approvalText } : {}),
    };
    const listed: GateBlockingFinding[] = errors
      .slice(0, GATE_LIST_MAX)
      .map((f) => ({ path: f.path, line: f.line, check: f.check, message: f.message }));
    if (run.code === 1 || teamBlocking > 0 || approvalBlocking > 0) {
      const cli = run.code === 1 ? report.blocking || errors.length - teamBlocking - approvalBlocking : 0;
      const n = Math.max(1, cli + teamBlocking + approvalBlocking);
      result = {
        conclusion: "failure",
        title: `${n} blocking finding(s)`,
        blocking: n,
        ...common,
        blockingFindings: listed,
        blockingMore: Math.max(0, errors.length - listed.length),
      };
    } else {
      result = {
        conclusion: "success",
        title: findings.length === 0 ? "No findings" : `No blocking findings (${warnings} warnings)`,
        blocking: 0,
        ...common,
        blockingFindings: [],
        blockingMore: 0,
      };
    }
  } catch (err) {
    errors = [];
    allFindings = [];
    result = neutral(err instanceof Error ? err.message : String(err));
    log(`::warning title=CodePlumb::the gate failed open: ${escapeCommand(result.reason ?? "")}`);
  }

  // 5. Hand-off files and output.
  writeFileQuietly(gatePath, `${JSON.stringify(result)}\n`, log);
  const outputs = [`gate-conclusion=${result.conclusion}`];
  const wantsCheck = mode === "check" || mode === "both";
  let checkRunUrl = "";
  if (wantsCheck)
    checkRunUrl = await publishCheckRun(env, deps, { result, findings: allFindings }, head, log);
  if (wantsCheck) outputs.push(`check-run-url=${checkRunUrl}`);
  if (env.GITHUB_OUTPUT) {
    try {
      appendFileSync(env.GITHUB_OUTPUT, `${outputs.join("\n")}\n`);
    } catch {
      // an unwritable output file never changes the result
    }
  }
  log(
    `codeplumb-action: gate ${result.conclusion}: ${result.blocking} blocking, ${result.warnings} warnings`,
  );
  // In check and both mode the check run carries the findings; the ::error lines are for the comment mode only.
  if (!wantsCheck && result.conclusion === "failure") {
    for (const f of errors.slice(0, ERROR_LINES_MAX)) {
      log(
        `::error file=${escapeProperty(f.path)},line=${Math.trunc(f.line)},title=${escapeProperty(`codeplumb/${f.check}`)}::${escapeCommand(f.message)}`,
      );
    }
    if (errors.length > ERROR_LINES_MAX)
      log(`codeplumb-action: and ${errors.length - ERROR_LINES_MAX} more blocking finding(s)`);
  }
  return result;
}

const SHA_RE = /^[0-9a-f]{40}$/i;

/** One bounded line of plain text for a workflow command or a log. */
const reasonLine = (text: string): string => oneLine(text);

/**
 * Creates the check run and returns its URL ("" when none was made). Never throws and never changes the exit code. When
 * no run can be made the findings go to the log as workflow commands and the summary to the job summary.
 */
async function publishCheckRun(
  env: NodeJS.ProcessEnv,
  deps: RunDeps,
  report: CheckReport,
  head: string,
  log: (line: string) => void,
): Promise<string> {
  let reason: string | undefined;
  try {
    const pr = readEvent(env.GITHUB_EVENT_PATH).pull_request;
    const headSha = (env.CODEPLUMB_HEAD_SHA || "").trim() || head;
    const token = env.CODEPLUMB_TOKEN ?? "";
    const repo = env.GITHUB_REPOSITORY ?? "";
    if (!pr && !(env.CODEPLUMB_PR ?? "").trim()) reason = "this run is not for a pull request";
    else if (env.CODEPLUMB_FORK === "true" || isForkPullRequest(pr))
      reason = "pull request from a fork: its token cannot create check runs";
    else if (token === "" || !/^[\w.-]+\/[\w.-]+$/.test(repo))
      reason = "no github-token or repository to create a check run with";
    else if (!SHA_RE.test(headSha)) reason = "the head is not a commit hash";
    else {
      const watch = tokenWatch(token, log);
      watch.start();
      const client = new GithubChecks(
        {
          apiUrl: env.GITHUB_API_URL || "https://api.github.com",
          token,
          repo,
          headSha,
        },
        { fetch: deps.fetch, sleep: deps.sleep, onHeaders: watch.onHeaders },
      );
      const made = await client.publish(report);
      if (made.action === "created") {
        if (made.partial !== undefined) {
          log(
            `::warning title=CodePlumb::The check run was created with ${made.annotations} annotations; adding the rest failed: ${escapeCommand(reasonLine(made.partial))}`,
          );
        }
        // the URL is written to the outputs file: keep it to one plain line
        return /^https?:\/\/[^\s]+$/.test(made.url) ? made.url : "";
      }
      reason = made.reason;
    }
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  fallback(env, report, reasonLine(reason ?? "unknown error"), log);
  return "";
}

/** No check run: the findings as escaped workflow commands, the summary in the job summary, one notice with the reason. */
function fallback(
  env: NodeJS.ProcessEnv,
  report: CheckReport,
  reason: string,
  log: (line: string) => void,
): void {
  const lines = buildAnnotations(report.findings).slice(0, ERROR_LINES_MAX);
  for (const a of lines) {
    const command = a.annotation_level === "failure" ? "error" : "warning";
    log(
      `::${command} file=${escapeProperty(a.path)},line=${a.start_line},title=${escapeProperty(a.title)}::${escapeCommand(a.message)}`,
    );
  }
  if (env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${buildCheckSummary(report)}\n`);
    } catch {
      // an unwritable job summary never changes the result
    }
  }
  log(
    `::notice title=CodePlumb::${escapeCommand(`No check run created (${reason}). The findings are in the job summary.`)}`,
  );
}
