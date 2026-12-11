// The check run of the Action (V3T-29): with `mode: check` or `both` the gate's result shows as one GitHub check run
// named `CodePlumb` on the head commit, each new finding an annotation on its file and line, with a summary. It needs
// `checks: write` and nothing else: no `contents: write`, no `pull-requests: write`. A check run that cannot be made
// (a fork's read-only token, a refused token, no network) is a result, `skipped`, never a thrown error; the caller then
// puts the findings in the job log and the job summary. Everything that comes from the reviewed repository (paths,
// messages) is untrusted: annotation text goes through `cleanUntrustedText`, summary text through `code()`.
import { cleanUntrustedText } from "../../packages/core/src/text/untrusted.js";
import { code, type GateResult, MAX_BODY } from "./comment.js";
import { ApiError, type GithubClientOptions, type GithubTarget, githubRequest, REFUSED } from "./github.js";

/** The name of the check run. */
export const CHECK_NAME = "CodePlumb";
/** GitHub accepts at most this many annotations in one request. */
export const ANNOTATIONS_PER_REQUEST = 50;
/** The most annotations one check run gets (4 requests); the summary counts the rest. */
export const ANNOTATIONS_MAX = 200;
/** An annotation's message is cut to this many characters. */
export const ANNOTATION_MESSAGE_MAX = 600;
/** The most findings each list of the summary holds. */
export const SUMMARY_LIST_MAX = 20;
const NOTE_LIST_MAX = 10;

/** The part of a finding the check run reads (`GateFinding` of check.ts fits it). */
export interface CheckFinding {
  path: string;
  line: number;
  check: string;
  message: string;
  level: "error" | "warning" | "note";
  status: "new" | "existing" | "waived";
}

/** What the gate knows when it publishes: its result and every finding of the report. */
export interface CheckReport {
  result: GateResult;
  findings: CheckFinding[];
}

export interface Annotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: "failure" | "warning";
  title: string;
  message: string;
}

export type CheckRunResult =
  | {
      action: "created";
      id: number;
      url: string;
      /** How many annotations the run holds. */
      annotations: number;
      /** Set when an update after the first request failed: the run exists, with fewer annotations. */
      partial?: string;
    }
  | { action: "skipped"; reason: string };

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const lineOf = (n: number): number => Math.max(1, Math.trunc(Number.isFinite(n) ? n : 1));

/** The new findings that annotate (errors, then warnings; each in path then line order), all of them, uncapped. */
function annotated(findings: CheckFinding[]): CheckFinding[] {
  const order = (a: CheckFinding, b: CheckFinding): number =>
    cmp(a.path, b.path) ||
    lineOf(a.line) - lineOf(b.line) ||
    cmp(a.check, b.check) ||
    cmp(a.message, b.message);
  const fresh = findings.filter((f) => f.status === "new" && (f.level === "error" || f.level === "warning"));
  return [
    ...fresh.filter((f) => f.level === "error").sort(order),
    ...fresh.filter((f) => f.level === "warning").sort(order),
  ];
}

/** The number of findings that would annotate, before the 200 cap. */
export function annotatableCount(findings: CheckFinding[]): number {
  return annotated(findings).length;
}

/**
 * One annotation per new finding, at most `ANNOTATIONS_MAX`. Existing (baseline) and waived findings are counted in the
 * summary, never annotated. The path is the finding's own, the text is cleaned and cut.
 */
export function buildAnnotations(findings: CheckFinding[]): Annotation[] {
  return annotated(findings)
    .slice(0, ANNOTATIONS_MAX)
    .map((f) => {
      const line = lineOf(f.line);
      return {
        path: f.path,
        start_line: line,
        end_line: line,
        annotation_level: f.level === "error" ? ("failure" as const) : ("warning" as const),
        title: cleanUntrustedText(`codeplumb/${f.check}`, 255),
        message: cleanUntrustedText(f.message, ANNOTATION_MESSAGE_MAX) || "-",
      };
    });
}

const plural = (n: number): string => (n === 1 ? "finding" : "findings");

/** The check run's summary (Markdown), at most `MAX_BODY` characters. Repo text appears only inside code spans. */
export function buildCheckSummary(report: CheckReport): string {
  const { result, findings } = report;
  const lines = [`## CodePlumb: ${result.blocking} blocking, ${result.warnings} warnings`, ""];
  if (result.conclusion === "neutral") {
    lines.push(
      `CodePlumb could not check this pull request: ${code(result.reason ?? "unknown error", 200)}`,
      "",
      "The pull request itself is not affected.",
    );
    return capBody(lines);
  }
  lines.push(`Policy from ${code(result.policy.slice(0, 7))} (the base commit).`);
  if (result.existing > 0)
    lines.push("", `${result.existing} existing ${plural(result.existing)} allowed by the baseline.`);
  if (result.waived > 0) lines.push("", `${result.waived} waived.`);
  if (result.approval !== undefined) lines.push("", "### Approval", "", result.approval);
  const all = annotated(findings);
  const list = (heading: string, level: "error" | "warning"): void => {
    const own = all.filter((f) => f.level === level);
    if (own.length === 0) return;
    lines.push("", heading, "");
    for (const f of own.slice(0, SUMMARY_LIST_MAX)) {
      lines.push(
        `- ${code(`${f.path}:${lineOf(f.line)}`)} ${code(`codeplumb/${f.check}`, 80)}: ${code(f.message)}`,
      );
    }
    const more = own.length - SUMMARY_LIST_MAX;
    if (more > 0) lines.push(`- and ${more} more`);
  };
  list("### Blocking", "error");
  list("### Warnings", "warning");
  if (all.length > ANNOTATIONS_MAX) {
    lines.push("", `${ANNOTATIONS_MAX} of ${all.length} findings are annotated; the rest are counted above.`);
  }
  if (result.notes.length > 0) {
    lines.push("", "### Not blocking yet", "");
    for (const n of result.notes.slice(0, NOTE_LIST_MAX)) lines.push(`- ${code(n)}`);
    if (result.notes.length > NOTE_LIST_MAX) lines.push(`- and ${result.notes.length - NOTE_LIST_MAX} more`);
  }
  return capBody(lines);
}

function capBody(lines: string[]): string {
  const text = `${lines.join("\n")}\n`;
  return text.length <= MAX_BODY ? text : `${text.slice(0, MAX_BODY - 1)}\n`;
}

export interface CheckTarget extends Omit<GithubTarget, "pr"> {
  /** The commit the check run is attached to. */
  headSha: string;
}

interface ApiRun {
  id: number;
  html_url?: string;
}

/**
 * A refusal reason as one plain line. A 401 or 403 that names the permission (githubRequest adds `the token lacks ...:
 * add "..." to the job's permissions`) keeps it; any other refusal says what a check run needs.
 */
function refusal(err: ApiError): string {
  if (REFUSED.has(err.status)) {
    const hint = err.message.includes("to the job's permissions")
      ? ""
      : `; add "checks: write" to the job's permissions`;
    return `the token cannot create check runs (${err.message}${hint})`;
  }
  return err.message;
}

export class GithubChecks {
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onHeaders: ((headers: Headers) => void) | undefined;

  constructor(
    private readonly target: CheckTarget,
    opts: GithubClientOptions = {},
  ) {
    this.doFetch = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.onHeaders = opts.onHeaders;
  }

  private url(path: string): string {
    return `${this.target.apiUrl.replace(/\/+$/, "")}/repos/${this.target.repo}/check-runs${path}`;
  }

  private request(method: string, url: string, body: unknown): Promise<Response> {
    return githubRequest(this.doFetch, this.sleep, this.target.token, method, url, body, this.onHeaders);
  }

  /**
   * Creates the completed check run with the first 50 annotations, then adds the next 50 with PATCH requests, up to
   * `ANNOTATIONS_MAX`. Never throws: it returns `skipped` with the reason when no run could be made. A failed PATCH
   * leaves the run in place (`partial` says why).
   */
  async publish(report: CheckReport): Promise<CheckRunResult> {
    const annotations = buildAnnotations(report.findings);
    const title = cleanUntrustedText(report.result.title, 200) || CHECK_NAME;
    const summary = buildCheckSummary(report);
    const output = (batch: Annotation[]) => ({ title, summary, annotations: batch });
    let id: number;
    let url: string;
    try {
      const res = await this.request("POST", this.url(""), {
        name: CHECK_NAME,
        head_sha: this.target.headSha,
        status: "completed",
        conclusion: report.result.conclusion,
        output: output(annotations.slice(0, ANNOTATIONS_PER_REQUEST)),
      });
      const run = (await res.json()) as ApiRun;
      if (typeof run.id !== "number")
        return { action: "skipped", reason: "GitHub did not return the check run" };
      id = run.id;
      url = typeof run.html_url === "string" ? run.html_url : "";
    } catch (err) {
      return { action: "skipped", reason: err instanceof ApiError ? refusal(err) : errorText(err) };
    }
    let sent = Math.min(annotations.length, ANNOTATIONS_PER_REQUEST);
    let partial: string | undefined;
    try {
      while (sent < annotations.length) {
        const batch = annotations.slice(sent, sent + ANNOTATIONS_PER_REQUEST);
        await this.request("PATCH", this.url(`/${id}`), { output: output(batch) });
        sent += batch.length;
      }
    } catch (err) {
      partial = err instanceof ApiError ? err.message : errorText(err);
    }
    return { action: "created", id, url, annotations: sent, ...(partial !== undefined ? { partial } : {}) };
  }
}

function errorText(err: unknown): string {
  return cleanUntrustedText(err instanceof Error ? err.message : String(err), 200);
}
