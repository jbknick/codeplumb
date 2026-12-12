// The gate step of the Action (V3T-09), bundled into the release tarball as dist/check.js. It runs in every `mode`:
// `codeplumb check --base <base> --policy-from <base> --json` reads the policy (rules, waivers, baseline) from the BASE
// commit, never from the head, and the job fails when the report has a blocking finding, so the job can be a required
// status check. It fails open: a CodePlumb error is a `neutral` result and exit 0. It makes no GitHub call; it hands
// two files to the later steps (under $RUNNER_TEMP/codeplumb/): `check.json`, the CLI's report as printed, and
// `gate.json`, the `GateResult` that the comment step renders as its `### Gate` section.
//
// Everything that comes from the reviewed repository (paths, messages) is untrusted. It reaches the log only through
// `escapeCommand` and `escapeProperty`, so a path holding `%0A::warning::x` stays inside one `::error` line.
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanUntrustedText } from "../../packages/core/src/text/untrusted.js";
import { GATE_LIST_MAX, type GateBlockingFinding, type GateResult } from "./comment.js";
import { handOffPath } from "./handoff.js";
import { defaultExec, isForkPullRequest, type RunDeps, readEvent } from "./run.js";
import { teamBoundaries } from "./team.js";

/** The most `::error` lines the gate prints for a failed job. */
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

  const plainEnv: NodeJS.ProcessEnv = { ...env };
  for (const k of [
    "CODEPLUMB_TEAM_SERVER",
    "CODEPLUMB_TEAM_ORG",
    "CODEPLUMB_TEAM_TOKEN",
    "CODEPLUMB_TEAM_BOUNDARY_CHECK",
  ])
    delete plainEnv[k];

  let result: GateResult;
  let errors: GateFinding[] = [];
  try {
    const earlier = (env.CODEPLUMB_FAILURE ?? "").trim();
    // An earlier step (install, index, embed) already failed and said why: the CLI is not run.
    if (earlier !== "") throw new Error(earlier);
    const bin = env.CODEPLUMB_BIN || (env.CODEPLUMB_HOME ? join(env.CODEPLUMB_HOME, "bin", "codeplumb") : "");
    if (bin === "") throw new Error("CODEPLUMB_HOME is not set: the install step of action.yml sets it");

    // 2. The gate: the policy comes from the base commit, never the head.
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
    const common = {
      teamChecked,
      teamBlocking,
      existing: report.existing,
      waived: report.waived,
      policy: report.policy,
      warnings,
      notes,
    };
    const listed: GateBlockingFinding[] = errors
      .slice(0, GATE_LIST_MAX)
      .map((f) => ({ path: f.path, line: f.line, check: f.check, message: f.message }));
    if (run.code === 1 || teamBlocking > 0) {
      const cli = run.code === 1 ? report.blocking || errors.length - teamBlocking : 0;
      const n = Math.max(1, cli + teamBlocking);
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
    result = neutral(err instanceof Error ? err.message : String(err));
    log(`::warning title=CodePlumb::the gate failed open: ${escapeCommand(result.reason ?? "")}`);
  }

  // 5. Hand-off files and output: no GitHub call is made here, in any mode.
  writeFileQuietly(gatePath, `${JSON.stringify(result)}\n`, log);
  if (env.GITHUB_OUTPUT) {
    try {
      appendFileSync(env.GITHUB_OUTPUT, `gate-conclusion=${result.conclusion}\n`);
    } catch {
      // an unwritable output file never changes the result
    }
  }
  log(
    `codeplumb-action: gate ${result.conclusion}: ${result.blocking} blocking, ${result.warnings} warnings`,
  );
  if (result.conclusion === "failure") {
    for (const f of errors.slice(0, ERROR_LINES_MAX)) {
      log(
        `::error file=${escapeProperty(f.path)},line=${Math.trunc(f.line)},title=${escapeProperty(`codeplumb/${f.check}`)}::${escapeCommand(f.message)}`,
      );
    }
    if (errors.length > ERROR_LINES_MAX)
      log(`codeplumb-action: and ${errors.length - ERROR_LINES_MAX} more blocking finding(s)`);
  }
  if (mode === "check" || mode === "both") {
    log("::notice title=CodePlumb::check runs need a newer version; showing the gate in the comment");
  }
  return result;
}
