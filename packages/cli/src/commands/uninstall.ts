import { resetStaleStore, resolvePaths } from "@codeplumb/core";
import type { Command } from "commander";
import { removeDataDir, uninstallHooksInWorkspace } from "../hooks/install.js";
import { EXIT_OK, fail } from "./shared.js";

export function registerUninstall(program: Command): void {
  program
    .command("uninstall")
    .description(
      "Remove Codeplumb's git hooks from every repo of the workspace and delete its data directory",
    )
    .option("--keep-data", "keep the index and logs")
    .action((opts: { keepData?: boolean }) => {
      try {
        const paths = resolvePaths(process.cwd());
        resetStaleStore(paths);
        uninstallHooksInWorkspace(paths);
        if (!opts.keepData) removeDataDir(paths);
        process.stdout.write(`Uninstalled Codeplumb${opts.keepData ? " (data kept)" : ""}\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
