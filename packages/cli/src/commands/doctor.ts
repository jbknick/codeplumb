import os from "node:os";
import type { Command } from "commander";
import { runLive } from "../doctor/canary.js";
import { runStaticChecks } from "../doctor/checks.js";
import { exitCodeOf, formatReport, reportJson } from "../doctor/report.js";
import { HARNESS_IDS } from "../setup/detect.js";
import { makeCtx, parseHarnesses } from "../setup/index.js";
import { fail, writeStdout } from "./shared.js";

export function registerDoctor(program: Command): void {
  program
    .command("doctor")
    .description(
      "Check that each harness's hooks are set up, trusted and fire (Claude Code, Codex CLI, Antigravity, Grok Build, OpenCode, Copilot CLI); exits 1 on any FAIL",
    )
    .option("--harness <list>", "comma-separated harnesses to check (default: all)")
    .option("--live", "also run each installed harness headless in a temp repo and prove its hooks fire")
    .option("--json", "print the results as JSON")
    .action(async (opts: { harness?: string; live?: boolean; json?: boolean }) => {
      try {
        const home = process.env.HOME || os.homedir();
        const ctx = makeCtx(process.env, process.cwd(), home);
        const ids = opts.harness === undefined ? [...HARNESS_IDS] : parseHarnesses(opts.harness);
        const results = runStaticChecks(ids, { ctx });
        if (opts.live) results.push(...(await runLive(ids, { ctx })));
        writeStdout(opts.json ? reportJson(results) : formatReport(results));
        process.exitCode = exitCodeOf(results);
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
