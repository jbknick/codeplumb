import {
  type CatchSummary,
  markStale,
  parseSince,
  plainText,
  readCatches,
  resolvePaths,
  summarize,
} from "@codeplumb/core";
import type { Command } from "commander";
import { table } from "./lookup.js";
import { EXIT_OK, fail, writeStdout } from "./shared.js";

/** The text report of `codeplumb stats` (paths are local only). */
export function formatStats(s: CatchSummary): string {
  if (s.total.caught === 0) return "No catches logged yet.\n";
  const pct = (n: number): string => `${n}%`;
  const rows = [...s.checks, { check: "total", ...s.total }].map((c) => [
    plainText(c.check),
    String(c.caught),
    String(c.fixed),
    pct(c.fixRate),
    String(c.reprompted),
  ]);
  const top = s.topPaths.map((p) => `  ${p.caught}  ${plainText(p.path)}`).join("\n");
  return `${table(["CHECK", "CAUGHT", "FIXED", "FIX RATE", "RE-PROMPTED"], rows)}\nFirst catch: ${s.firstCatch}\nTop paths:\n${top}\n`;
}

export function registerStats(program: Command): void {
  program
    .command("stats")
    .description("What the turn-end check caught and how much the agent fixed (local catch log, no network)")
    .option("--since <window>", "7d, 30d, <n>d or all", "7d")
    .option("--json", "print JSON")
    .action((opts: { since: string; json?: boolean }) => {
      try {
        const since = parseSince(opts.since);
        const { logsDir } = resolvePaths(process.cwd());
        const entries = readCatches(logsDir);
        markStale(logsDir, Date.now(), entries);
        const summary = summarize(entries, since);
        writeStdout(opts.json ? `${JSON.stringify(summary, null, 2)}\n` : formatStats(summary));
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
