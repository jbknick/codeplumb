import os from "node:os";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { makeCtx, parseHarnesses, runSetup, SetupWriteError } from "../setup/index.js";
import { EXIT_ERROR, EXIT_OK, fail } from "./shared.js";

// Bundled to plugin/dist/cli.js, so this file is the CLI the shim must point at.
const cliPath = fileURLToPath(import.meta.url);

export function registerSetup(program: Command): void {
  program
    .command("setup")
    .description(
      "Set up the hooks and MCP server for every detected harness (Claude Code, Codex CLI, Antigravity, Grok Build, OpenCode, Copilot CLI)",
    )
    .option(
      "--harness <list>",
      "comma-separated harnesses: claude, codex, antigravity, grok, opencode, copilot (default: every detected one)",
    )
    .option("--dry-run", "print the planned file writes and change nothing")
    .option("--project", "write project-level config in the current directory instead of user-level")
    .action((opts: { harness?: string; dryRun?: boolean; project?: boolean }) => {
      try {
        const home = process.env.HOME || os.homedir();
        const ctx = makeCtx(process.env, process.cwd(), home, opts.project === true);
        const lines = runSetup(ctx, {
          harnesses: opts.harness === undefined ? undefined : parseHarnesses(opts.harness),
          dryRun: opts.dryRun === true,
          project: opts.project === true,
          cliPath,
        });
        process.stdout.write(`${lines.join("\n")}\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        if (err instanceof SetupWriteError) {
          for (const line of err.lines) process.stderr.write(`codeplumb: ${line}\n`);
          process.exitCode = EXIT_ERROR;
        } else process.exitCode = fail(err);
      }
    });
}
