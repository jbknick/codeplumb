import { loadConfig, teamOriginUploadOn, uploadOriginReport } from "@codeplumb/core";
import { checkBugOriginUpload } from "@codeplumb/protocol";
import { z } from "zod";
import { defineTool } from "../tool.js";
import { loadExplained, loadReport } from "./originStore.js";

export const originUploadTool = defineTool({
  name: "codeplumb_origin_upload",
  description:
    "Sends the bug-origin report of a fix pull request to the linked team server, so the team can see it. Only when the person asked for it. Call codeplumb_origin first (with pr) and pass its report_id; the report must be for a pull request, not a range or the working tree. " +
    "It sends the stored report with its explanation when codeplumb_origin_explain stored one, else the report alone: pull request titles, file paths, function names, numbers and shas, and the explanation text; no source. This is the only request the tool makes, and it makes none when the report is over the size limit (64 KiB), no team is linked, nobody is signed in or the server does not support the route. " +
    "Returns {uploaded: true}, or {error, message} with error one of origin_report_not_found (run codeplumb_origin again), fix_kind, not_linked, not_signed_in, origin_too_large, team_protocol, team_unauthorized, team_forbidden, team_unreachable, team_rejected, not_allowed. A failure changes nothing; do not retry in a loop.",
  inputSchema: {
    report_id: z
      .string()
      .regex(/^[0-9a-f]{64}$/, "64 lowercase hex digits")
      .describe("report_id from codeplumb_origin"),
  },
  async run(args, { paths, env }) {
    let config: ReturnType<typeof loadConfig>;
    try {
      config = loadConfig(paths);
    } catch {
      return { error: "not_linked", message: "the settings could not be read" };
    }
    // The server leaves the tool out when it starts with the switch off; this catches a switch turned off since.
    if (!teamOriginUploadOn(config))
      return {
        error: "not_allowed",
        message: "not_allowed: the upload tool is switched off (team.originUpload)",
      };
    const explained = loadExplained(paths, args.report_id);
    const report = explained?.report ?? loadReport(paths, args.report_id);
    if (report === undefined)
      return {
        error: "origin_report_not_found",
        message: "origin_report_not_found: run codeplumb_origin again",
      };
    // An explanation the server would refuse is not sent: the plain report goes, as when none was stored.
    const explanation =
      explained !== undefined &&
      (await checkBugOriginUpload({ report, explanation: explained.explanation })).ok
        ? explained.explanation
        : null;
    let result: Awaited<ReturnType<typeof uploadOriginReport>>;
    try {
      result = await uploadOriginReport(paths, config, { report, explanation }, { env });
    } catch {
      return { error: "not_linked", message: "the settings could not be read" };
    }
    return result.uploaded ? { uploaded: true } : { error: result.code, message: result.reason };
  },
});
