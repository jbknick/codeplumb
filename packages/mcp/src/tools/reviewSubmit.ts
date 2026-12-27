import {
  appendCatches,
  type CatchEntry,
  catchKey,
  openCatches,
  openFindings,
  type ReviewFinding,
  readCatches,
  readReview,
  settleReview,
  validateFindings,
} from "@codeplumb/core";
import { z } from "zod";
import { defineTool } from "../tool.js";
import { requireReviewId } from "./reviewClaim.js";

export const JUDGMENT_CHECK = "judgment";

export const reviewSubmitTool = defineTool({
  name: "codeplumb_review_submit",
  description:
    "Rule review only. Submits the findings of a review as {review_id, findings: [{rule_id, path, line, evidence, fix}]} (at most 20; an empty list means the diff follows every rule). " +
    "rule_id must be one of the review's rules, path a file of the diff, line a positive integer, evidence at most 300 characters copied exactly from the diff, and fix a short instruction. " +
    "The whole submit is refused with {rejected: true, reasons} when any finding breaks one of those; fix it and submit again. " +
    "A review that already has findings keeps them: a later submit changes nothing and answers {status: findings, findings, already_has_findings: true}; the findings are resolved by changing the code (a new review) or with codeplumb_review_dispute. " +
    "Accepted: {review_id, status: accepted | findings, findings: [{rule_id, path, line, untrusted_evidence, untrusted_fix}]}. List every finding in your final message; the agent must fix each or dispute it with codeplumb_review_dispute.",
  inputSchema: {
    review_id: z.string().max(64).describe("The 16-character review id"),
    findings: z
      .array(
        z.object({
          rule_id: z.string().describe("The id of the rule the diff breaks"),
          path: z.string().describe("The file of the diff"),
          line: z.number().describe("The line of the file where the problem is"),
          evidence: z.string().describe("Up to 300 characters copied exactly from the diff"),
          fix: z.string().describe("What to change, in one or two sentences"),
        }),
      )
      .max(20)
      .describe("The findings; an empty list when the diff follows every rule"),
  },
  run({ review_id, findings }, { paths }) {
    const id = requireReviewId(review_id);
    const rec = readReview(paths, id);
    if (rec === undefined) return { review_id: id, error: "unknown_review" };
    const asFinding = (f: ReviewFinding) => ({
      rule_id: f.rule_id,
      path: f.path,
      line: f.line,
      untrusted_evidence: f.evidence,
      untrusted_fix: f.fix,
    });
    // Findings already stored are not replaced and the hash is not accepted by a later submit (an empty list included).
    if (rec.status === "findings" && (rec.findings ?? []).length > 0)
      return {
        review_id: id,
        status: rec.status,
        already_has_findings: true,
        findings: openFindings(rec).map(asFinding),
      };
    const v = validateFindings(rec, findings);
    if (!v.ok) return { review_id: id, rejected: true, reasons: v.reasons };
    rec.findings = v.findings;
    const status = settleReview(paths, rec);
    const session = rec.session ?? "";
    try {
      const ts = new Date().toISOString();
      const open = openCatches(readCatches(paths.logsDir, { current: true }));
      const out: CatchEntry[] = [];
      for (const f of v.findings) {
        const key = catchKey(JUDGMENT_CHECK, f.path, f.rule_id);
        if (open.has(`${session}\0${key}`)) continue;
        out.push({
          ts,
          session,
          check: JUDGMENT_CHECK,
          key,
          path: f.path,
          event: "caught",
          reprompted: true,
          rule: f.rule_id,
          // A workspace's one log covers every repo of it (the `fixed` and `stale` lines copy this).
          ...(paths.workspace.file === null ? {} : { repo: rec.repo }),
        });
      }
      // A clean review closes the judgment catches this session still had open.
      if (v.findings.length === 0)
        for (const e of open.values())
          if (e.session === session && e.check === JUDGMENT_CHECK) out.push({ ...e, ts, event: "fixed" });
      appendCatches(paths.logsDir, out);
    } catch {
      // the catch log never fails a review
    }
    return {
      review_id: id,
      status,
      findings: v.findings.map(asFinding),
    };
  },
});
