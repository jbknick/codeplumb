import {
  type Baseline,
  baselineText,
  cycleComponents,
  cycleKey,
  effectiveImports,
  ensureDataDir,
  FUNCTION_LIKE_KINDS,
  heal,
  loadConfig,
  openStore,
  pathOfFileId,
  refreshWorking,
  resetStaleStore,
  resolvePaths,
  writeBaseline,
} from "@codeplumb/core";
import type { Command } from "commander";
import { toItem } from "../check/run.js";
import { diskCheck, duplicateFindings } from "../hooks/findings.js";
import { EXIT_OK, fail, writeStdout } from "./shared.js";

export const BASELINE_PATH = ".codeplumb/baseline.json";
const PROGRESS_MS = 5000;
const CHUNK = 25;

/**
 * Computes the ratchet baseline of the working tree: the catch-log key of every import cycle and every duplicate, as
 * the gate keys them. Refreshes the index as `codeplumb check` does; writes nothing.
 */
export async function computeBaseline(cwd: string, onProgress?: (done: number, total: number) => void) {
  const paths = resolvePaths(cwd);
  resetStaleStore(paths);
  ensureDataDir(paths);
  await heal(paths);
  await refreshWorking(paths);
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    const config = loadConfig(paths);
    const ids = store.effectiveFiles().map((f) => f.id);
    const cycles = cycleComponents(effectiveImports(store), ids, { maxFiles: Number.POSITIVE_INFINITY }).map(
      (c) => cycleKey(c.map(pathOfFileId)),
    );
    const symbols = store
      .effectiveSymbols({ kind: [...FUNCTION_LIKE_KINDS] })
      .filter((s) => s.exactHash !== "");
    const keep = diskCheck(paths.root, store, config);
    const duplicates: string[] = [];
    // Each symbol is looked up on its own, so the result is that of one `duplicateFindings` call over all of them.
    for (let i = 0; i < symbols.length; i += CHUNK) {
      for (const f of await duplicateFindings(store, symbols.slice(i, i + CHUNK), config, keep))
        duplicates.push(toItem(f).key);
      onProgress?.(Math.min(i + CHUNK, symbols.length), symbols.length);
    }
    const baseline: Baseline = {
      version: 1,
      cycles: [...new Set(cycles)].sort(),
      duplicates: [...new Set(duplicates)].sort(),
    };
    return { root: paths.root, baseline };
  } finally {
    store.close();
  }
}

export function registerBaseline(program: Command): void {
  const baseline = program
    .command("baseline")
    .description("The ratchet baseline: record today's cycles and duplicates so only new ones count");
  baseline
    .command("write")
    .description(
      "Write .codeplumb/baseline.json: the keys of every import cycle and duplicate the repo has now (hashes only). Commit it",
    )
    .option("--dry-run", "print the file's text and write nothing")
    .option("--json", "print a JSON summary")
    .action(async (opts: { dryRun?: boolean; json?: boolean }) => {
      try {
        let last = Date.now();
        const { root, baseline: b } = await computeBaseline(process.cwd(), (done, total) => {
          if (Date.now() - last < PROGRESS_MS) return;
          last = Date.now();
          process.stderr.write(`baseline: ${done}/${total} functions\n`);
        });
        const dry = opts.dryRun === true;
        if (!dry) writeBaseline(root, b);
        const c = b.cycles.length;
        const d = b.duplicates.length;
        if (opts.json) {
          writeStdout(
            `${JSON.stringify({ cycles: c, duplicates: d, file: BASELINE_PATH, written: !dry })}\n`,
          );
        } else if (dry) {
          writeStdout(baselineText(b));
          process.stderr.write(
            `Baseline: ${c} cycle(s), ${d} duplicate(s) would be written to ${BASELINE_PATH}.\n`,
          );
        } else {
          writeStdout(
            `Baseline: ${c} cycle(s), ${d} duplicate(s) written to ${BASELINE_PATH}. Commit it; a pull request that grows it needs a lead's approval.\n`,
          );
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
