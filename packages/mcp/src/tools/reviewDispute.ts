import { appendCatches, catchKey, isAccepted, openFindings, readReview, settleReview } from "@codeplumb/core";
import { z } from "zod";
import { InvalidInputError } from "../envelope.js";
import { defineTool } from "../tool.js";
import { requireReviewId } from "./reviewClaim.js";
import { JUDGMENT_CHECK } from "./reviewSubmit.js";

export const reviewDisputeTool = defineTool({
  name: "codeplumb_review_dispute",
  description:
    "Rule review: the agent that was asked to fix a finding calls this when the finding is wrong, instead of changing code. " +
    "Takes {review_id, rule_id, path, reason} (reason: why the finding does not apply, 1 to 500 characters) and marks the finding of that rule in that file as resolved; it is logged to the local catch log as disputed. " +
    "When every finding of the review is resolved the review is accepted and the turn-end check passes. " +
    "Answers {review_id, status, open} or {error: unknown_review | no_such_finding}.",
  inputSchema: {
    review_id: z.string().max(64).describe("The 16-character review id"),
    rule_id: z.string().max(64).describe("The rule id of the finding"),
    path: z.string().max(500).describe("The file of the finding"),
    reason: z.string().max(500).describe("Why the finding does not apply"),
  },
  run({ review_id, rule_id, path, reason }, { paths }) {
    const id = requireReviewId(review_id);
    const rec = readReview(paths, id);
    if (rec === undefined) return { review_id: id, error: "unknown_review" };
    const hits = (rec.findings ?? []).filter((f) => f.rule_id === rule_id && f.path === path);
    if (reason.trim() === "") throw new InvalidInputError("reason must not be blank");
    if (hits.length === 0) return { review_id: id, error: "no_such_finding" };
    for (const f of hits) f.disputed = true;
    const status = settleReview(paths, rec);
    appendCatches(paths.logsDir, [
      {
        ts: new Date().toISOString(),
        session: rec.session ?? "",
        check: JUDGMENT_CHECK,
        key: catchKey(JUDGMENT_CHECK, path, rule_id),
        path,
        event: "disputed",
        reprompted: false,
        rule: rule_id,
        ...(paths.workspace.file === null ? {} : { repo: rec.repo }),
      },
    ]);
    return { review_id: id, status, open: openFindings(rec).length, accepted: isAccepted(paths, rec.hash) };
  },
});
