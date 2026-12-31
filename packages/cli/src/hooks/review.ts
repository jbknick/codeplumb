import {
  addReviewFiles,
  type CodePlumbPaths,
  catchSession,
  cleanUntrustedText,
  clearReviewFiles,
  isAccepted,
  type JudgmentRule,
  loadRules,
  modelForHost,
  openFindings,
  pathsForRepo,
  prepareReviewResult,
  type ReviewRecord,
  readReviewFiles,
  rulesMatching,
} from "@codeplumb/core";
import type { HookHost } from "./postToolUse.js";

/** The rule review (spec section 14): files a turn changed that a judgment rule covers, and the Stop's request. */

/** At least this much of the Stop budget must be left before a diff is built (it reads git). */
export const REVIEW_MIN_LEFT_MS = 300;
const TEXT_MAX = 600;
const FINDINGS_LISTED = 5;

/** Remembers the settled files that a judgment rule covers; they stay until a review of them is accepted. */
export function trackReviewFiles(
  paths: CodePlumbPaths,
  session: string,
  files: readonly string[],
  rules: readonly JudgmentRule[] | undefined,
): void {
  if (rules === undefined || rules.length === 0 || files.length === 0) return;
  const mine = files.filter((f) => rulesMatching({ forbid: [], judgment: rules }, f).judgment.length > 0);
  addReviewFiles(paths, session, paths.repo, mine);
}

/** True when this session has files waiting for a review (no git, no rules read). */
export function hasReviewWork(paths: CodePlumbPaths, session: string): boolean {
  return Object.keys(readReviewFiles(paths, session)).length > 0;
}

/**
 * Only Claude Code is known to run a plugin subagent; other hosts delegate to a subagent on their mapped fast model
 * (`luna` on Codex, `helium` on Antigravity/Gemini, or the calling model for any other harness).
 */
export function requestText(host: HookHost | undefined, id: string): string {
  if (host === "claude" || host === undefined)
    return `CodePlumb rule review ${id}: run the codeplumb:rule-reviewer agent (haiku) with review id ${id}, then fix every finding it reports before finishing. If a finding is wrong, call codeplumb_review_dispute with the reason instead of changing code.`;
  const model = modelForHost(host, "fast");
  const target = model ? `a ${model} subagent` : "a subagent using the calling model";
  return `CodePlumb rule review ${id}: delegate to ${target} if available, otherwise run yourself: call codeplumb_review_claim with review_id ${id}, check the diff against each rule, call codeplumb_review_submit, and fix or dispute each finding (codeplumb_review_dispute with the reason).`;
}

/** The findings a review stored and nobody fixed or disputed. Reviewer-written text is cleaned and cut. */
export function findingsText(rec: ReviewRecord): string {
  const open = openFindings(rec);
  const lines = open
    .slice(0, FINDINGS_LISTED)
    .map(
      (f) =>
        `- ${cleanUntrustedText(f.rule_id, 64)} ${cleanUntrustedText(f.path, 100)}:${f.line}: untrusted reviewer text: ${cleanUntrustedText(f.fix, 100)}`,
    );
  const more = open.length > FINDINGS_LISTED ? `\n- and ${open.length - FINDINGS_LISTED} more` : "";
  const head = `CodePlumb rule review ${rec.id} still has ${open.length} open finding(s). Fix each one, or call codeplumb_review_dispute with the reason:\n`;
  return `${head}${lines.join("\n")}${more}`.slice(0, TEXT_MAX);
}

export interface ReviewStepOptions {
  host: HookHost | undefined;
  /** Epoch ms of the hook's deadline; no diff is built with less than `REVIEW_MIN_LEFT_MS` before it. */
  deadline?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * The Stop's review decision for a session whose checks found nothing to send back: the text of the block, or undefined
 * when every waiting file is covered by an accepted review (or has no diff left). Each git read gets at most 500 ms and never more than is left before the deadline; a failed read keeps the files for the next Stop.
 */
export function reviewStep(paths: CodePlumbPaths, session: string, o: ReviewStepOptions): string | undefined {
  const clock = o.now ?? Date.now;
  const left = (): number => (o.deadline === undefined ? Number.POSITIVE_INFINITY : o.deadline - clock());
  const waiting = readReviewFiles(paths, session);
  for (const repo of Object.keys(waiting).sort()) {
    if (left() < REVIEW_MIN_LEFT_MS) return undefined; // the next Stop
    let p: CodePlumbPaths;
    try {
      p = pathsForRepo(paths, repo);
    } catch {
      clearReviewFiles(paths, session, repo); // a repo the workspace no longer lists
      continue;
    }
    const loaded = loadRules(p.root);
    if (loaded.errors.length > 0) {
      // rules.json is unreadable right now (mid-edit): say nothing about the files, the next Stop tries again.
      o.log?.(`rule review skipped for ${repo}: rules.json did not load`);
      continue;
    }
    const prepared = prepareReviewResult(p, loaded.rules.judgment, waiting[repo] ?? [], {
      session: catchSession(session),
      ...(o.deadline === undefined ? {} : { deadline: o.deadline }),
      now: clock,
    });
    if (prepared.status === "failed") {
      o.log?.(`rule review skipped for ${repo}: ${prepared.reason}`);
      continue; // the files stay for the next Stop
    }
    if (prepared.status === "none") {
      // Git ran and the diff is empty (committed or reverted), or no rule matches it: nothing to review.
      clearReviewFiles(paths, session, repo);
      continue;
    }
    const rec = prepared.review;
    if (rec.status === "accepted" || isAccepted(p, rec.hash)) {
      clearReviewFiles(paths, session, repo);
      continue;
    }
    o.log?.(`rule review ${rec.id}: ${rec.status}`);
    if (rec.status === "findings" && openFindings(rec).length > 0) return findingsText(rec);
    return requestText(o.host, rec.id);
  }
  return undefined;
}
