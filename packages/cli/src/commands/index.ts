import path from "node:path";
import {
  dumpGraph,
  ensureDataDir,
  indexCounts,
  indexRepo,
  type Layer,
  LONG_CREATE_WAIT_MS,
  openStore,
  reattachOverlay,
  rebuildSimilarEdges,
  resetStaleStore,
} from "@codeplumb/core";
import type { Command } from "commander";
import { noteFreshIndex } from "./init.js";
import {
  EXIT_ERROR,
  EXIT_OK,
  fail,
  recipeLines,
  resolveCliPaths,
  summaryLines,
  WORKSPACE_FLAG,
  writeStdout,
} from "./shared.js";

export function registerIndex(program: Command): void {
  program
    .command("index")
    .description("Run the deterministic index; --dump prints the sorted graph as JSON")
    .option("--files <paths...>", "re-index only these repo-relative files")
    .option("--layer <layer>", "main or working", "main")
    .option("--dump", "print the sorted graph JSON on stdout (summary goes to stderr)")
    .option(
      "--scip <file...>",
      "read call and type edges from these SCIP indexes (one per language) for the files they cover",
    )
    .option("--no-precise", "do not run the SCIP indexers or read their indexes for this run")
    .option(...WORKSPACE_FLAG)
    .action(
      async (opts: {
        files?: string[];
        layer: string;
        dump?: boolean;
        scip?: string[];
        precise?: boolean;
        workspace?: string;
      }) => {
        try {
          if (opts.layer !== "main" && opts.layer !== "working") {
            process.stderr.write(`codeplumb: --layer must be "main" or "working"\n`);
            process.exitCode = EXIT_ERROR;
            return;
          }
          const paths = resolveCliPaths(opts);
          resetStaleStore(paths);
          if (opts.layer === "main" && !opts.files) noteFreshIndex(paths);
          ensureDataDir(paths);
          const store = openStore(paths.dbPath, {
            overlayPath: paths.overlayPath,
            repo: paths.repo,
            createWaitMs: LONG_CREATE_WAIT_MS,
          });
          try {
            const r = await indexRepo(paths, {
              layer: opts.layer as Layer,
              files: opts.files,
              store,
              ...(opts.precise === false ? { precise: false } : {}),
              ...(opts.scip?.length ? { scip: opts.scip.map((f) => path.resolve(f)) } : {}),
            });
            reattachOverlay(store);
            // Re-indexing a file deletes its main-layer edges, similar_to included; rebuild them as init does
            // (a targeted run only touched this repo, so only pairs with a symbol of it are rewritten, as in heal).
            if (opts.layer === "main") {
              await rebuildSimilarEdges(store, opts.files ? { repo: paths.repo } : {});
            }
            if (!opts.files) for (const line of recipeLines(r)) process.stderr.write(`${line}\n`);
            // A full run reports what the index now holds, as init does; a targeted run, what it wrote.
            const totals = opts.layer === "main" && !opts.files ? { ...r, ...indexCounts(store) } : r;
            if (opts.dump) {
              for (const line of summaryLines(totals, paths.dataDir)) process.stderr.write(`${line}\n`);
              writeStdout(`${JSON.stringify(dumpGraph(store), null, 2)}\n`);
            } else {
              for (const line of summaryLines(totals, paths.dataDir)) process.stdout.write(`${line}\n`);
            }
          } finally {
            store.close();
          }
          process.exitCode = EXIT_OK;
        } catch (err) {
          process.exitCode = fail(err);
        }
      },
    );
}
