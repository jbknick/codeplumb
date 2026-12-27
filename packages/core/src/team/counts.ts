import { type DriftCounts, supports } from "@codeplumb/protocol";
import { markStale, readCatches } from "../catchlog/log.js";
import type { CodePlumbConfig } from "../config/index.js";
import { teamCountsOn } from "../config/team.js";
import { installId } from "../driftcounts/install.js";
import { pruneLedger, repoCounts, writeLedger } from "../driftcounts/ledger.js";
import { serializeDriftCounts } from "../driftcounts/serialize.js";
import { CodePlumbError } from "../errors.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { loadRules } from "../rules/load.js";
import { teamClient } from "./client.js";
import { resolveTeamTarget } from "./resolve.js";

export interface SendCountsOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** The clock in milliseconds. Default `Date.now`. */
  now?: () => number;
}

/** What a send did: the months sent, or why nothing was. */
export type SendCountsResult =
  | { sent: []; skipped: "off" | "no_team" | "no_user_token" }
  | { sent: []; skipped: "protocol"; serverProtocol: number }
  | { sent: { month: string; rows: number }[]; notSent: { month: string; message: string }[] };

/** The previous and the current UTC month of a time, as `YYYY-MM`, in that order. */
export function sendMonths(nowMs: number): [string, string] {
  const d = new Date(nowMs);
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  return [prev.toISOString().slice(0, 7), d.toISOString().slice(0, 7)];
}

/**
 * Sends this machine's counts for the previous and the current UTC month. This is the only code that sends counts; only
 * `codeplumb report send` and `codeplumb team pull` call it (a test checks that no hook or the MCP server imports it).
 * It answers without a request when `team.counts` is not true in the config file, when no team is linked, when there
 * is no signed-in user's token (a CI token does not count) or when the server's protocol is below the counts route.
 * A 400 `invalid` for one month (the server takes only its own current and previous month) is recorded in `notSent`
 * and the other month is still sent; any other failure throws the client's `CodePlumbError`.
 */
export async function sendDriftCounts(
  paths: CodePlumbPaths,
  config: CodePlumbConfig,
  opts: SendCountsOptions = {},
): Promise<SendCountsResult> {
  const env = opts.env ?? process.env;
  if (!teamCountsOn(config)) return { sent: [], skipped: "off" };
  const target = resolveTeamTarget(paths, config, env);
  if (target === null) return { sent: [], skipped: "no_team" };
  if (target.token === null || target.token.startsWith("gct_")) {
    return { sent: [], skipped: "no_user_token" };
  }
  const client = teamClient(paths, target.config, {
    env,
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
  });
  await client.ready();
  const serverProtocol = client.serverProtocol();
  if (!supports(serverProtocol, "POST /v1/repos/:repo/counts")) {
    return { sent: [], skipped: "protocol", serverProtocol };
  }
  const nowMs = (opts.now ?? Date.now)();
  // Like `codeplumb report counts`: keys left open for a day count as stale, so a send and a dry run read the same log.
  markStale(paths.logsDir, nowMs);
  const rules = loadRules(paths.root).rules;
  const install = installId(env);
  const team = { server: target.server, org: target.org };
  const record = (month: string, rows: DriftCounts["rows"]): void => {
    try {
      writeLedger(paths, team, month, rows);
    } catch (err) {
      const why = err instanceof Error && "code" in err ? String(err.code) : "error";
      throw new CodePlumbError("team_config", `The counts ledger could not be written (${why}).`);
    }
  };
  const sent: { month: string; rows: number }[] = [];
  const notSent: { month: string; message: string }[] = [];
  const months = sendMonths(nowMs);
  pruneLedger(paths, team, months[0]);
  for (const month of months) {
    // The log is read again each time: another send from this worktree may have seen more of it.
    const counts = () =>
      repoCounts({ paths, team, month, install, entries: readCatches(paths.logsDir), rules });
    try {
      const first = counts();
      record(month, first.own.rows);
      let payload: DriftCounts = first.total;
      // Another send can run while this request is on its way, and the server keeps the last one it gets: when the
      // sum has changed, send it again, at most 3 times in all.
      for (let tries = 1; ; tries++) {
        await client.sendCounts(paths.repo, payload);
        if (tries === 3) break;
        const now = counts();
        if (serializeDriftCounts(now.total) === serializeDriftCounts(payload)) break;
        record(month, now.own.rows);
        payload = now.total;
      }
      sent.push({ month, rows: payload.rows.length });
    } catch (err) {
      if (err instanceof CodePlumbError && err.answer?.status === 400 && err.answer.error === "invalid") {
        notSent.push({ month, message: err.message });
      } else {
        throw err;
      }
    }
  }
  return { sent, notSent };
}
