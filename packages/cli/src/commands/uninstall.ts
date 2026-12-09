import os from "node:os";
import { resetStaleStore, resolvePaths } from "@codeplumb/core";
import type { Command } from "commander";
import { removeDataDir, uninstallHooksInWorkspace } from "../hooks/install.js";
import { makeCtx, runSetupUninstall } from "../setup/index.js";
import { EXIT_OK, fail } from "./shared.js";

export function registerUninstall(program: Command): void {
  program
    .command("uninstall")
    .description(
      "Remove CodePlumb's git hooks from every repo of the workspace, what `setup` wrote, and its data directory",
    )
    .option("--keep-data", "keep the index and logs")
    .action((opts: { keepData?: boolean }) => {
      try {
        const paths = resolvePaths(process.cwd());
        resetStaleStore(paths);
        uninstallHooksInWorkspace(paths);
        const home = process.env.HOME || os.homedir();
        for (const line of runSetupUninstall(makeCtx(process.env, process.cwd(), home))) {
          process.stdout.write(`${line}\n`);
        }
        if (!opts.keepData) removeDataDir(paths);
        process.stdout.write(`Uninstalled CodePlumb${opts.keepData ? " (data kept)" : ""}\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
