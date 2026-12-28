import os from "node:os";
import { NotAGitRepoError, resolvePaths } from "@codeplumb/core";
import type { Command } from "commander";
import { runLive } from "../doctor/canary.js";
import { runStaticChecks } from "../doctor/checks.js";
import { runDepChecks } from "../doctor/deps.js";
import { runIndexChecks } from "../doctor/index-checks.js";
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
    .option(
      "--deps",
      "check only the precise-mode indexers this repo needs, each with a pinned install command",
    )
    .option("--json", "print the results as JSON")
    .action(async (opts: { harness?: string; live?: boolean; json?: boolean; deps?: boolean }) => {
      try {
        if (opts.deps) {
          let results: ReturnType<typeof runDepChecks>;
          try {
            results = runDepChecks(resolvePaths(process.cwd(), process.env), process.env);
          } catch (err) {
            if (!(err instanceof NotAGitRepoError)) throw err;
            process.stderr.write(`codeplumb: ${err.message}\n`);
            process.exitCode = 1;
            return;
          }
          writeStdout(opts.json ? reportJson(results) : formatReport(results));
          process.exitCode = exitCodeOf(results);
          return;
        }
        const home = process.env.HOME || os.homedir();
        const ctx = makeCtx(process.env, process.cwd(), home);
        const ids = opts.harness === undefined ? [...HARNESS_IDS] : parseHarnesses(opts.harness);
        const results = runStaticChecks(ids, { ctx });
        try {
          results.push(...runIndexChecks(resolvePaths(process.cwd(), process.env)));
        } catch (err) {
          if (!(err instanceof NotAGitRepoError)) throw err; // outside a repository there is no index
        }
        if (opts.live) results.push(...(await runLive(ids, { ctx })));
        writeStdout(opts.json ? reportJson(results) : formatReport(results));
        process.exitCode = exitCodeOf(results);
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
