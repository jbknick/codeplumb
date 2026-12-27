import {
  CodePlumbError,
  type CodePlumbPaths,
  type DriftCounts,
  installId,
  type LedgerTeam,
  loadConfig,
  loadRules,
  markStale,
  readCatches,
  repoCounts,
  resolvePaths,
  resolveTeamSettings,
  type SendCountsResult,
  sendDriftCounts,
  serializeDriftCounts,
  teamCountsOn,
} from "@codeplumb/core";
import type { Command } from "commander";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
/** A bad option value (as opposed to a failure of the command). */
const EXIT_USAGE = 2;

/** The rows of the text report: these four always, then `imports` and `other` when one of their numbers is above 0. */
const ALWAYS = ["crossings", "cycles", "duplicates", "suppressions"] as const;
const SOMETIMES = ["imports", "other"] as const;

const line = (
  check: string,
  caught: number | string,
  fixed: number | string,
  stale: number | string,
): string =>
  check.padEnd(14) + String(caught).padStart(6) + String(fixed).padStart(7) + String(stale).padStart(7);

/** The text report of `codeplumb report counts`: the table, then the footer line. Every number sums the payload's rows. */
export function formatCounts(payload: DriftCounts, countsOn: boolean): string {
  const sum = (check: string, event: string): number =>
    payload.rows.reduce((n, r) => (r.check === check && r.event === event ? n + r.count : n), 0);
  const rows = [...ALWAYS, ...SOMETIMES]
    .map((check) => ({
      check,
      caught: sum(check, "caught"),
      fixed: sum(check, "fixed"),
      stale: sum(check, "stale"),
    }))
    .filter(
      (r) => (ALWAYS as readonly string[]).includes(r.check) || r.caught > 0 || r.fixed > 0 || r.stale > 0,
    );
  const state = countsOn ? "on" : "off";
  return `${[
    line("CHECK", "CAUGHT", "FIXED", "STALE"),
    ...rows.map((r) => line(r.check, r.caught, r.fixed, r.stale)),
    `Month: ${payload.month}. Local counts are ${state} for this machine (team.counts). Nothing is sent by this command.`,
  ].join("\n")}\n`;
}

/** Everything `report send` needs from outside, so a test can run it against the fake server with no process. */
export interface ReportContext {
  paths: CodePlumbPaths;
  env: NodeJS.ProcessEnv;
  out(text: string): void;
  err(text: string): void;
  fetch?: typeof fetch;
  now?: () => number;
}

/** The one line a skipped send prints (stdout), or null when counts were sent. */
export function skippedLine(result: SendCountsResult): string | null {
  if (!("skipped" in result)) return null;
  switch (result.skipped) {
    case "off":
      return "counts are off (team.counts): nothing sent";
    case "no_team":
      return "counts: not sent (no team is linked)";
    case "no_user_token":
      return "counts: not sent (needs a signed-in user: codeplumb team login)";
    case "protocol":
      return `counts: not sent (server protocol ${result.serverProtocol})`;
  }
}

/** `codeplumb report send [--json]`: sends the previous and the current month's counts when `team.counts` is on. */
export async function reportSend(ctx: ReportContext, opts: { json?: boolean }): Promise<number> {
  try {
    const result = await sendDriftCounts(ctx.paths, loadConfig(ctx.paths), {
      env: ctx.env,
      ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }),
      ...(ctx.now === undefined ? {} : { now: ctx.now }),
    });
    if (opts.json === true) {
      ctx.out(`${JSON.stringify(result, null, 2)}\n`);
      return EXIT_OK;
    }
    const skipped = skippedLine(result);
    if (skipped !== null) {
      ctx.out(`${skipped}\n`);
      return EXIT_OK;
    }
    if ("notSent" in result) {
      // Each month's line, in month order: the sent ones on stdout, the refused ones on stderr.
      const months = [...result.sent.map((s) => s.month), ...result.notSent.map((n) => n.month)].sort();
      for (const month of months) {
        const sent = result.sent.find((s) => s.month === month);
        if (sent !== undefined) ctx.out(`sent ${month}: ${sent.rows} rows\n`);
        else ctx.err(`not sent ${month}: ${result.notSent.find((n) => n.month === month)?.message}\n`);
      }
    }
    return EXIT_OK;
  } catch (err) {
    if (err instanceof CodePlumbError) {
      ctx.err(`codeplumb: ${err.message}\n`);
      return EXIT_ERROR;
    }
    throw err;
  }
}

/** The linked team, or none when the settings cannot be read: the local counts are shown either way. */
function linkedTeam(config: ReturnType<typeof loadConfig>): LedgerTeam {
  try {
    return resolveTeamSettings(config);
  } catch {
    return {};
  }
}

export function registerReport(program: Command): void {
  const report = program.command("report").description("Local reports built from the catch log (no network)");
  report
    .command("counts")
    .description(
      "This month's counts of what the turn-end check caught; --dry-run prints exactly the bytes a send would use. Nothing is sent",
    )
    .option("--month <YYYY-MM>", "the UTC month (default: this month)")
    .option("--dry-run", "print the compact JSON request body and nothing else")
    .option("--json", "print the payload as JSON")
    .action((opts: { month?: string; dryRun?: boolean; json?: boolean }) => {
      try {
        const month = opts.month ?? new Date().toISOString().slice(0, 7);
        if (!MONTH.test(month)) {
          process.stderr.write("codeplumb: --month must be YYYY-MM\n");
          process.exitCode = EXIT_USAGE;
          return;
        }
        const paths = resolvePaths(process.cwd());
        const config = loadConfig(paths);
        const countsOn = teamCountsOn(config);
        markStale(paths.logsDir);
        const entries = readCatches(paths.logsDir);
        const plain = opts.dryRun !== true && opts.json !== true;
        // What a send would hold: this worktree's log and what the other worktrees of the repo left at their sends.
        const { total: payload } = repoCounts({
          paths,
          team: linkedTeam(config),
          month,
          // The table shows no install id, so a plain run does not create the id file.
          install: plain ? "0".repeat(16) : installId(),
          entries,
          rules: loadRules(paths.root).rules,
        });
        if (plain) {
          writeStdout(formatCounts(payload, countsOn));
        } else {
          if (!countsOn) process.stderr.write("team.counts is off: nothing is sent\n");
          writeStdout(
            opts.dryRun === true
              ? `${serializeDriftCounts(payload)}\n`
              : `${JSON.stringify(payload, null, 2)}\n`,
          );
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
  report
    .command("send")
    .description(
      "Send last month's and this month's counts to the linked team server (only when team.counts is on)",
    )
    .option("--json", "print the result as JSON")
    .action(async (opts: { json?: boolean }) => {
      try {
        process.exitCode = await reportSend(
          {
            paths: resolvePaths(process.cwd()),
            env: process.env,
            out: writeStdout,
            err: (text) => process.stderr.write(text),
          },
          opts,
        );
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
