import { z } from "zod";
import { BugOriginReportSchema } from "./origin.js";
import { BugOriginExplanationSchema, checkExplanation } from "./origin-explain.js";

/**
 * The request of `POST /v1/repos/:repo/bug-origins` (protocol 10): the bug-origin report of a fix pull request and,
 * when a model wrote one, its explanation. A strict object, like every request: an unknown key is an error. The
 * shape is all this schema checks; `checkBugOriginUpload` checks the rules that go across the two parts.
 */
export const BugOriginUploadSchema = z.strictObject({
  report: BugOriginReportSchema,
  explanation: BugOriginExplanationSchema.nullable(),
});

/** What the route answers when it keeps a report. */
export const BugOriginStoredSchema = z.object({ stored: z.literal(true) });

export type BugOriginUpload = z.infer<typeof BugOriginUploadSchema>;
export type BugOriginStored = z.infer<typeof BugOriginStoredSchema>;

/** The error codes of `checkBugOriginUpload`; both are `ERROR_CODES` of the wire API. */
export type BugOriginRefusalCode = "fix_kind" | "explanation_invalid";

/** How many error codes of a failed explanation the refusal names. */
export const BUG_ORIGIN_REFUSAL_CODES = 5;

export type BugOriginUploadCheck =
  | { ok: true }
  | {
      ok: false;
      code: BugOriginRefusalCode;
      message: string;
      /** The first `BUG_ORIGIN_REFUSAL_CODES` codes of `checkExplanation`, for `explanation_invalid`; else empty. */
      explanation_errors: string[];
    };

/**
 * The checks a server makes after the request parses. The report must be for a pull request (`fix.kind` is `pr` and
 * `fix.pr` is set), otherwise `fix_kind`; a range or working-tree report has no pull request to file it under. A
 * non-null explanation must pass `checkExplanation(report, explanation)`, otherwise `explanation_invalid` with the
 * first 5 error codes. Never throws.
 */
export async function checkBugOriginUpload(upload: BugOriginUpload): Promise<BugOriginUploadCheck> {
  const { report, explanation } = upload;
  // `pr === null` is refused by the report schema for a `pr` fix; the test narrows `fix.pr` for callers.
  if (report.fix.kind !== "pr" || report.fix.pr === null) {
    return {
      ok: false,
      code: "fix_kind",
      message: "the report must be for a pull request",
      explanation_errors: [],
    };
  }
  if (explanation !== null) {
    const checked = await checkExplanation(report, explanation);
    if (!checked.ok) {
      const codes = checked.errors.slice(0, BUG_ORIGIN_REFUSAL_CODES).map((e) => e.code);
      return {
        ok: false,
        code: "explanation_invalid",
        message: `the explanation does not belong to the report: ${codes.join(", ")}`,
        explanation_errors: codes,
      };
    }
  }
  return { ok: true };
}
