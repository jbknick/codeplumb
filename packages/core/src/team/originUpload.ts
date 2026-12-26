import { type BugOriginExplanation, type BugOriginReport, LIMITS, UploadRefused } from "@codeplumb/protocol";
import type { CodePlumbConfig } from "../config/index.js";
import { NOT_LINKED_LINE } from "../config/team.js";
import { CodePlumbError } from "../errors.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { teamClient } from "./client.js";
import { resolveTeamTarget } from "./resolve.js";

/** A request to the team server may take this long (a report is at most 64 KiB). */
const UPLOAD_TIMEOUT_MS = 10_000;

/** Why a bug-origin report was not sent. Each code has one line (`reason`) that says what to do or what happened. */
export type OriginUploadCode =
  | "fix_kind"
  | "not_linked"
  | "not_signed_in"
  | "origin_too_large"
  | "team_protocol"
  | "team_unauthorized"
  | "team_forbidden"
  | "team_unreachable"
  | "team_rejected"
  | "not_allowed";

export type OriginUploadResult =
  | { uploaded: true; pr: number }
  | { uploaded: false; code: OriginUploadCode; reason: string };

export interface OriginUploadOptions {
  env?: NodeJS.ProcessEnv;
  /** For tests: the fetch of the team client. */
  fetch?: typeof fetch;
}

const MAX_KIB = LIMITS.bug_origin_request_bytes / 1024;

const failed = (code: OriginUploadCode, reason: string): OriginUploadResult => ({
  uploaded: false,
  code,
  reason,
});

/**
 * One plain line for a failure of the client. Nothing the server wrote is repeated, except its error code, which is
 * one of the protocol's fixed names: a message is data from another machine.
 */
function reasonOf(err: unknown): OriginUploadResult {
  if (err instanceof UploadRefused) {
    return failed("not_allowed", "the report holds a field that could carry source, so nothing was sent");
  }
  if (!(err instanceof CodePlumbError)) {
    return failed("team_rejected", "the report could not be sent");
  }
  switch (err.code) {
    case "origin_too_large":
      return failed(
        "origin_too_large",
        `the report is larger than the ${MAX_KIB} KiB limit, so nothing was sent`,
      );
    case "team_protocol":
      return failed("team_protocol", "the team server does not support bug-origin reports yet");
    case "team_unauthorized":
      return failed("team_unauthorized", "the server did not accept the token; run codeplumb team login");
    case "team_forbidden":
      return failed("team_forbidden", "this token may not upload to this repository");
    case "team_unreachable":
      return failed("team_unreachable", "the team server could not be reached");
    case "team_config":
      return failed("not_linked", NOT_LINKED_LINE);
    default: {
      const status = err.answer?.status;
      const code = err.answer?.error;
      if (status !== undefined && status < 400) {
        return failed("team_rejected", "the server's answer was not valid");
      }
      if (status !== undefined && status >= 500) {
        return failed("team_rejected", `the server answered ${status}`);
      }
      if (code !== undefined) {
        return failed("team_rejected", `the server refused it (${code})`);
      }
      return failed(
        "team_rejected",
        status === undefined ? "the server's answer was not valid" : `the server answered ${status}`,
      );
    }
  }
}

/**
 * Sends the bug-origin report of a fix pull request, with its explanation or `null`, to the linked team server. This
 * is the one place that does it; `codeplumb origin --upload` and `codeplumb_origin_upload` call it. It never throws: a
 * report that is not a pull request's, no linked team, no sign-in, a body over the size limit, a server below the
 * protocol version of the route (no upload request is made) and every failure of the request come back as
 * `{ uploaded: false, code, reason }`.
 */
export async function uploadOriginReport(
  paths: CodePlumbPaths,
  config: CodePlumbConfig,
  upload: { report: BugOriginReport; explanation: BugOriginExplanation | null },
  opts: OriginUploadOptions = {},
): Promise<OriginUploadResult> {
  const { report } = upload;
  if (report.fix.kind !== "pr" || report.fix.pr === null) {
    return failed("fix_kind", "only a pull request's report can be uploaded");
  }
  const env = opts.env ?? process.env;
  try {
    const target = resolveTeamTarget(paths, config, env);
    if (target === null) {
      return failed("not_linked", NOT_LINKED_LINE);
    }
    if (target.token === null) {
      return failed("not_signed_in", "not signed in; run codeplumb team login");
    }
    const client = teamClient(paths, target.config, {
      env,
      timeoutMs: UPLOAD_TIMEOUT_MS,
      ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
    });
    await client.uploadBugOrigin(paths.repo, upload);
    return { uploaded: true, pr: report.fix.pr };
  } catch (err) {
    return reasonOf(err);
  }
}
