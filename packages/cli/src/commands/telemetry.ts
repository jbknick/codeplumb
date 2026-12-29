import { setTelemetry, TELEMETRY_SUMMARY, type TelemetryReason, telemetryStatus } from "@codeplumb/core";
import type { Command } from "commander";
import { EXIT_OK, fail, writeStdout } from "./shared.js";

const WHY: Record<TelemetryReason, string> = {
  on: "on",
  no_key: "off (this build was not made to send any)",
  worker: "off (background worker)",
  env: "off (CODEPLUMB_TELEMETRY)",
  do_not_track: "off (DO_NOT_TRACK)",
  ci: "off (CI)",
  unreadable: "off (~/.codeplumb/telemetry.json cannot be read)",
  opted_out: "off (you opted out)",
  not_asked: "nothing sent yet (you have not been asked)",
};

export function registerTelemetry(program: Command): void {
  const telemetry = program
    .command("telemetry")
    .description("Show, turn on or turn off anonymous usage analytics for this machine");

  telemetry
    .command("status", { isDefault: true })
    .description("Say whether usage analytics are on, why, and what they hold")
    .option("--json", "print JSON")
    .action((opts: { json?: boolean }) => {
      const { on, reason, ask, installId } = telemetryStatus();
      writeStdout(
        opts.json
          ? `${JSON.stringify({ on, reason, ask, install_id: installId ?? null, collects: TELEMETRY_SUMMARY }, null, 2)}\n`
          : `Usage analytics: ${WHY[reason]}\n${installId === undefined ? "" : `Install ID: ${installId}\n`}${TELEMETRY_SUMMARY}\n`,
      );
      process.exitCode = EXIT_OK;
    });

  for (const [name, enabled] of [
    ["on", true],
    ["off", false],
  ] as const) {
    telemetry
      .command(name)
      .description(`Turn usage analytics ${name} for this machine`)
      .action(() => {
        try {
          setTelemetry(enabled);
          writeStdout(`Usage analytics: ${WHY[telemetryStatus().reason]}\n`);
          process.exitCode = EXIT_OK;
        } catch (err) {
          process.exitCode = fail(err);
        }
      });
  }
}
