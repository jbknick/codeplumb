import os from "node:os";
import path from "node:path";
import { resetStaleStore, resolvePaths } from "@codeplumb/core";
import type { Command } from "commander";
import {
  pruneEmptyDirs,
  purgeHome,
  purgeList,
  purgeTarget,
  removeDataDir,
  uninstallHooksInWorkspace,
} from "../hooks/install.js";
import { makeCtx, runSetupUninstall } from "../setup/index.js";
import { EXIT_OK, fail } from "./shared.js";

export function registerUninstall(program: Command): void {
  program
    .command("uninstall")
    .description(
      "Remove CodePlumb's git hooks from every repo of the workspace, what `setup` wrote, and its data directory",
    )
    .option("--keep-data", "keep the index and logs")
    .option(
      "--purge",
      "also delete all of ~/.codeplumb (every repo's index, models, config), after listing it",
    )
    .action((opts: { keepData?: boolean; purge?: boolean }) => {
      try {
        if (opts.purge && opts.keepData) throw new Error("--purge and --keep-data contradict each other");
        const home = process.env.HOME || os.homedir();
        const purge = opts.purge ? purgeTarget(home) : undefined;
        const paths = resolvePaths(process.cwd());
        resetStaleStore(paths);
        for (const w of uninstallHooksInWorkspace(paths).flatMap((r) => r.warnings)) {
          process.stderr.write(`codeplumb: ${w}\n`);
        }
        for (const line of runSetupUninstall(makeCtx(process.env, process.cwd(), home))) {
          process.stdout.write(`${line}\n`);
        }
        if (purge) {
          process.stdout.write(`Deleting ${purge}:\n${purgeList(purge).join("\n")}\n`);
          purgeHome(purge);
        } else if (!opts.keepData) {
          removeDataDir(paths);
          pruneEmptyDirs(path.join(home, ".codeplumb"));
        }
        process.stdout.write(`Uninstalled CodePlumb${opts.keepData ? " (data kept)" : ""}\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
