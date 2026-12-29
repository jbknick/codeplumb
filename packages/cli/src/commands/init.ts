import fs from "node:fs";
import {
  BATCH_SIZE,
  BATCHES_PER_ROUND,
  type CodePlumbPaths,
  cleanUntrustedText,
  detectAndSync,
  detectionLines,
  type Estimate,
  ensureDataDir,
  estimate,
  heal,
  importRules,
  indexCounts,
  indexRepo,
  inferAndWriteRules,
  LONG_CREATE_WAIT_MS,
  loadConfig,
  loadIgnores,
  openStore,
  proposeFromTemplates,
  reattachOverlay,
  rebuildSimilarEdges,
  resetStaleStore,
  SECONDS_PER_FUNCTION_SEQUENTIAL,
  syncBacklog,
  syncTeamDescriptions,
  templateLines,
  writeCatalog,
} from "@codeplumb/core";
import type { Command } from "commander";
import { runEmbed, summaryOf } from "./embed.js";
import { ignoreSummaryLine } from "./ignores.js";
import { importLines } from "./rules.js";
import { EXIT_OK, fail, recipeLines, resolveCliPaths, summaryLines, WORKSPACE_FLAG } from "./shared.js";

/** The same bounds as the MCP server's start-up sync. */
const INIT_SYNC_LIMIT = 2000;
const INIT_SYNC_TIMEOUT_MS = 5000;

const nf = new Intl.NumberFormat("en-US");

/** Estimate block printed by `codeplumb init --estimate` (spec section 10); no model is ever called. */
export function estimateLines(e: Estimate, exportsFirst: boolean): string[] {
  const minutes = (e.toDescribe * SECONDS_PER_FUNCTION_SEQUENTIAL) / 60;
  const time = minutes > 0 && minutes < 1 ? "<1" : nf.format(Math.round(minutes));
  return [
    `Description estimate${exportsFirst ? " (exported and entry-file functions only)" : ""}, no model calls made:`,
    `  function-like:  ${nf.format(e.functionLike)}`,
    `  templated:      ${nf.format(e.templated)}`,
    `  to describe:    ${nf.format(e.toDescribe)}`,
    `  input tokens:   ${nf.format(e.inputTokens)}`,
    `  output tokens:  ${nf.format(e.outputTokens)}`,
    `  batches:        ${nf.format(e.batches)} (${BATCH_SIZE} functions each)`,
    `  rounds:         ${nf.format(e.rounds)} (${BATCHES_PER_ROUND} batches each)`,
    `  sequential headless time: about ${time} min (${SECONDS_PER_FUNCTION_SEQUENTIAL} s per function, measured in M0)`,
  ];
}

export function noteFreshIndex(paths: CodePlumbPaths): void {
  if (fs.existsSync(paths.dbPath)) return;
  process.stderr.write(`codeplumb: no index for this repository in ${paths.dataDir}; building a fresh one\n`);
}

/**
 * Before the backlog is built, fills in the descriptions the team already has (spec section 11, "Description sync"), so
 * the describer is only handed what nobody has described. Best effort and bounded like the MCP start-up sync: with no
 * team, no sign-in or an unreachable server it does nothing, and a failure is one line on stderr, never an error.
 */
export async function syncTeamDescriptionsBeforeBacklog(
  paths: CodePlumbPaths,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    const outcome = await syncTeamDescriptions(paths, loadConfig(paths), {
      env,
      limit: INIT_SYNC_LIMIT,
      timeoutMs: INIT_SYNC_TIMEOUT_MS,
      log: (line) => process.stderr.write(`codeplumb: ${line}\n`),
    });
    if (outcome.status === "done" && outcome.filled > 0) {
      process.stderr.write(`codeplumb: filled ${outcome.filled} descriptions from the team\n`);
    }
  } catch (err) {
    process.stderr.write(
      `codeplumb: description sync skipped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

/** `codeplumb init` after the paths are known: index, heal, team descriptions, backlog, catalog. */
export async function initRepo(
  paths: CodePlumbPaths,
  opts: { estimate?: boolean; exportsFirst?: boolean; embed?: boolean; precise?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  resetStaleStore(paths);
  noteFreshIndex(paths);
  // `indexRepo` opens the store itself: wait here for another process that is creating it.
  ensureDataDir(paths);
  openStore(paths.dbPath, {
    overlayPath: paths.overlayPath,
    repo: paths.repo,
    createWaitMs: LONG_CREATE_WAIT_MS,
  }).close();
  const prof = env.CODEPLUMB_PROFILE === "1";
  const pTimes: [string, number][] = [];
  const mark = <T>(name: string, t0: number, val: T): T => {
    if (prof) pTimes.push([name, Math.round(performance.now() - t0)]);
    return val;
  };
  let t0 = prof ? performance.now() : 0;
  const r = mark(
    "indexRepo",
    t0,
    await indexRepo(paths, { layer: "main", ...(opts.precise === false ? { precise: false } : {}) }),
  );
  for (const line of recipeLines(r)) process.stderr.write(`${line}\n`);
  t0 = prof ? performance.now() : 0;
  await heal(paths);
  mark("heal", t0, undefined);
  t0 = prof ? performance.now() : 0;
  await syncTeamDescriptionsBeforeBacklog(paths, env);
  mark("syncTeamDesc", t0, undefined);
  const store = openStore(paths.dbPath, {
    overlayPath: paths.overlayPath,
    repo: paths.repo,
    createWaitMs: LONG_CREATE_WAIT_MS,
  });
  try {
    t0 = prof ? performance.now() : 0;
    reattachOverlay(store);
    mark("reattachOverlay", t0, undefined);
    t0 = prof ? performance.now() : 0;
    syncBacklog(store, { root: paths.root });
    mark("syncBacklog", t0, undefined);
    t0 = prof ? performance.now() : 0;
    writeCatalog(store, paths);
    mark("writeCatalog", t0, undefined);
    t0 = prof ? performance.now() : 0;
    await rebuildSimilarEdges(store);
    mark("rebuildSimilarEdges", t0, undefined);
    try {
      t0 = prof ? performance.now() : 0;
      const imported = importRules(paths.root, { from: "auto" });
      mark("importRules", t0, undefined);
      if (imported.files.length > 0 || imported.warnings.length > 0) {
        for (const line of importLines(imported)) process.stdout.write(`${line}\n`);
      }
    } catch (e) {
      process.stderr.write(
        `Rule import skipped: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}\n`,
      );
    }
    let rules: ReturnType<typeof inferAndWriteRules> = { inferred: 0, high: 0, written: false };
    try {
      t0 = prof ? performance.now() : 0;
      rules = inferAndWriteRules(store, paths.root);
      mark("inferAndWriteRules", t0, undefined);
    } catch (e) {
      process.stderr.write(
        `Rule inference skipped: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}\n`,
      );
    }
    if (rules.written && rules.inferred > 0) {
      process.stdout.write(
        `Inferred ${rules.inferred} rules (${rules.high} high-confidence). Review: codeplumb rules\n`,
      );
    } else if (rules.invalid !== undefined) {
      process.stdout.write(
        `No rules inferred: ${cleanUntrustedText(rules.invalid, 200).replace(/\s+/g, " ")}; fix it and run init again.\n`,
      );
    } else if (rules.inferred === 0) {
      process.stdout.write(
        "No rules could be inferred: fewer than 2 groups of files to compare, or no imports between them.\n",
      );
    }
    const ignoreFile = loadIgnores(paths.root);
    process.stdout.write(`${ignoreSummaryLine(ignoreFile.ignores)}\n`);
    // Totals of the finished index, read the way `/api/meta` and the estimate read them (spec section 10).
    const totals = { ...r, ...indexCounts(store) };
    for (const line of summaryLines(totals, paths.dataDir)) process.stdout.write(`${line}\n`);
    // Templates first: the request sites a kept rule covers are not queued for an author.
    t0 = prof ? performance.now() : 0;
    const proposal = await proposeFromTemplates(store, paths);
    mark("proposeFromTemplates", t0, undefined);
    t0 = prof ? performance.now() : 0;
    const detected = detectAndSync(store, paths);
    mark("detectAndSync", t0, undefined);
    if (prof) {
      const total = pTimes.reduce((s, [, v]) => s + v, 0);
      const line = [...pTimes]
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}=${v}ms`)
        .join(" ");
      process.stderr.write(`profile[initRepo]: total=${total}ms ${line}\n`);
    }
    for (const line of detectionLines(detected)) process.stdout.write(`${line}\n`);
    for (const line of templateLines(proposal)) process.stdout.write(`${line}\n`);
    if (opts.estimate) {
      const exportsFirst = opts.exportsFirst === true;
      for (const line of estimateLines(estimate(store, { exportsFirst }), exportsFirst)) {
        process.stdout.write(`${line}\n`);
      }
      process.stdout.write(
        `Recipe estimate, no model calls made:\n  candidates:     ${nf.format(detected.candidates.length)}\n  explore:        ${nf.format(detected.explore.length)}\n  new work items: ${nf.format(detected.added)}\n`,
      );
    } else if (opts.embed) {
      // Explicit opt-in: init never embeds on its own (it is deterministic and fast; spec section 11).
      // Never fatal: a missing model leaves the index as it is.
      try {
        const e = await runEmbed(store, paths.root);
        for (const line of summaryOf(e)) process.stdout.write(`${line}\n`);
      } catch (e) {
        process.stderr.write(`codeplumb: embedding skipped: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    }
  } finally {
    store.close();
  }
}

export function registerInit(program: Command): void {
  program
    .command("init")
    .description("Create the data directory and run a full deterministic index of the current repo")
    .option("--estimate", "print function counts and the projected description cost; no model calls")
    .option(
      "--exports-first",
      "with --estimate, count only priority 0-1 functions (exported and entry files)",
    )
    .option(
      "--embed",
      "after indexing, also embed code and descriptions (slow on a large repo; see `codeplumb embed`)",
    )
    .option("--no-precise", "do not run the SCIP indexers (inferred edges only)")
    .option(...WORKSPACE_FLAG)
    .action(
      async (opts: {
        estimate?: boolean;
        exportsFirst?: boolean;
        embed?: boolean;
        precise?: boolean;
        workspace?: string;
      }) => {
        try {
          await initRepo(resolveCliPaths(opts), opts);
          process.exitCode = EXIT_OK;
        } catch (err) {
          process.exitCode = fail(err);
        }
      },
    );
}
