import { existsSync } from "node:fs";
import {
  adoptRecipe,
  checkRecipeFile,
  DEFAULT_NODE_LIMIT,
  type DriftBetween,
  type DriftEntry,
  detectAndSync,
  detectionLines,
  flagText,
  GATE_FIX,
  type GateReport,
  lineDiff,
  listRecipeNodes,
  loadConfig,
  openStore,
  type PromoteResult,
  promoteRecipe,
  RECIPE_NODE_KINDS,
  type RecipeCheck,
  type RecipeNodes,
  readRecipeFile,
  recipeCheckOk,
  recipeDrift,
  recipeDriftBetween,
  recipeStatus,
  recipeStatusText,
  recipeWorkerText,
  rejectRule,
  resolvePaths,
  runGate,
  runRecipeWorker,
} from "@codeplumb/core";
import type { Command } from "commander";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

const PLURAL: Record<(typeof RECIPE_NODE_KINDS)[number], string> = {
  route: "routes",
  endpoint: "endpoints",
  middleware: "middleware",
  table: "tables",
  read: "reads",
  write: "writes",
};

/** The nodes block of the text form: totals, then each kind's entries (`kind label file:line`), bounded per kind. */
export function recipeNodesText(n: RecipeNodes): string[] {
  const lines = [`nodes the index makes from this recipe (at most ${n.limit} of each kind shown):`];
  lines.push(`  ${RECIPE_NODE_KINDS.map((k) => `${n.totals[k]} ${PLURAL[k]}`).join(", ")}`);
  for (const k of RECIPE_NODE_KINDS) {
    const mine = n.entries.filter((e) => e.kind === k);
    for (const e of mine) {
      const at = e.line === null ? e.file : `${e.file}:${e.line}`;
      lines.push(`  ${k} ${e.label}  ${at}${e.in ? `  in ${e.in}` : ""}`);
    }
    if (n.totals[k] > mine.length) {
      lines.push(`  ... ${n.totals[k] - mine.length} more ${PLURAL[k]} (raise --limit to see them)`);
    }
  }
  return lines;
}

/** The text form: one line per rule, a warning line under a rule that matches nothing, then the problems. */
export function recipeCheckText(c: RecipeCheck, nodes?: RecipeNodes): string {
  const lines: string[] = [];
  for (const r of c.rules) {
    const failed = r.examples.failed.length;
    const schema = r.valid ? "schema ok" : "schema FAILED";
    const examples =
      failed > 0
        ? `examples FAILED (${r.examples.passed} passed, ${failed} failed)`
        : `examples ok (${r.examples.passed} passed)`;
    lines.push(`${r.id}: ${schema}, ${examples}, ${r.matches} ${r.matches === 1 ? "match" : "matches"}`);
    for (const f of r.examples.failed) lines.push(`  failed ${f}`);
    if (r.warning) lines.push(`  warning: ${r.warning}`);
  }
  for (const e of c.errors) lines.push(`error: ${e}`);
  if (nodes) lines.push(...recipeNodesText(nodes));
  lines.push(recipeCheckOk(c) ? "recipe ok" : "recipe has problems");
  return `${lines.join("\n")}\n`;
}

/** The text form of the gate: one line per rule, then each failed gate with its fixed fix text. */
export function recipeGateText(r: GateReport): string {
  const lines: string[] = [];
  for (const rule of r.rules) {
    lines.push(
      `${rule.id}: ${rule.passed ? "gate ok" : "gate FAILED"}, ${rule.matches} matches, ${rule.emits} emits`,
    );
    for (const g of rule.failed) lines.push(`  ${g}: ${GATE_FIX[g]}`);
  }
  lines.push(r.rules.every((x) => x.passed) ? "gate ok" : "gate failed");
  return `${lines.join("\n")}\n`;
}

export const RECIPE_CHECK_USAGE =
  "codeplumb recipe check takes one recipe file: `codeplumb recipe check [<file>] [--nodes] [--limit <n>] [--gate [--origin <o>] [--min-matches <n>]] [--json]`. " +
  "It checks the repository of the current directory, so run it from the repo (there is no path to check); " +
  "with no file it reads .codeplumb/recipe.json.";

/** The text form of `recipe adopt`: the gate lines, then what was written. */
export function recipeAdoptText(r: Awaited<ReturnType<typeof adoptRecipe>>): string {
  const lines: string[] = [];
  for (const e of r.errors) lines.push(`error: ${e}`);
  if (r.report.rules.length > 0) lines.push(recipeGateText(r.report).trimEnd());
  for (const id of r.alreadyApproved) lines.push(`${id}: already approved`);
  for (const f of r.flagged ?? []) lines.push(`${f.rule_id}: ${flagText(f)}`);
  if (r.wrote) lines.push(`adopted ${r.adopted.join(", ")} (wrote .codeplumb/recipe.lock.json)`);
  else lines.push("nothing adopted; the lock was not changed");
  return `${lines.join("\n")}\n`;
}

/** The text form of `recipe promote`: what changed (and with --dry-run the diff), or `nothing to promote`. */
export function recipePromoteText(r: PromoteResult): string {
  const lines: string[] = [];
  for (const e of r.errors) lines.push(`error: ${e}`);
  if (r.errors.length > 0) return `${lines.join("\n")}\n`;
  if (r.added.length + r.updated.length === 0) return "nothing to promote\n";
  const verb = r.dryRun ? "would promote" : "promoted";
  if (r.added.length > 0) lines.push(`${verb} ${r.added.length} new: ${r.added.join(", ")}`);
  if (r.updated.length > 0) lines.push(`${verb} ${r.updated.length} updated: ${r.updated.join(", ")}`);
  if (r.dryRun) for (const c of r.changes) lines.push(...lineDiff(c.path, c.before, c.after));
  else for (const c of r.changes) lines.push(`wrote ${c.path}`);
  if (r.unlocked.length > 0)
    lines.push(`not approved yet (run codeplumb recipe adopt): ${r.unlocked.join(", ")}`);
  for (const m of r.unrouted ?? [])
    lines.push(
      `warning: ${m.needed_by.join(", ")} make nothing without the router rule ${m.router}, which is not in the recipe. To add it, put this in "rules" in .codeplumb/recipe.json and run \`codeplumb recipe adopt ${m.router}\`: ${JSON.stringify(m.rule)}`,
    );
  if (r.wrote) lines.push("commit .codeplumb/recipe.json and .codeplumb/recipe.lock.json when ready");
  return `${lines.join("\n")}\n`;
}

/** Text of one drift entry: plain text only; repo-derived words are stripped of control characters. */
export function driftLine(d: DriftEntry): string {
  const clean = (t: string): string => [...t].filter((c) => c >= " " && c !== "\u007f").join("");
  const who = d.rule_id === "" ? "(new candidate)" : d.rule_id === "*" ? "(recipe shell)" : d.rule_id;
  const bits = [`${who} ${d.reason}`];
  if (d.sites > 0) bits.push(`${d.sites} ${d.sites === 1 ? "site" : "sites"}`);
  if (d.untrusted_ref) bits.push(`ref ${clean(d.untrusted_ref)}`);
  if (d.fix) bits.push(`fix ${clean(d.fix)}`);
  if (d.examples && d.examples.length > 0) bits.push(`e.g. ${d.examples.map(clean).join(", ")}`);
  return `drift: ${bits.join(", ")}`;
}

/** The text form of `recipe drift`: one line per signal, or `no drift`. */
export function recipeDriftText(d: DriftEntry[] | DriftBetween): string {
  if (Array.isArray(d)) return d.length === 0 ? "no drift\n" : `${d.map(driftLine).join("\n")}\n`;
  const lines = [
    ...d.introduced.map((e) => `introduced ${driftLine(e)}`),
    ...d.resolved.map((e) => `resolved ${driftLine(e)}`),
  ];
  return lines.length === 0 ? "no drift change\n" : `${lines.join("\n")}\n`;
}

export function registerRecipe(program: Command): void {
  const recipe = program.command("recipe").description("The repository's recipe (.codeplumb/recipe.json)");
  recipe
    .command("check")
    .description(
      "Validate a recipe, run every rule's examples, count each rule's matches in this repo and, with --nodes, list the nodes the index makes from it",
    )
    .argument("[file]", "the recipe to check (default .codeplumb/recipe.json)")
    .option(
      "--nodes",
      "list the routes, endpoints, middleware, tables, reads and writes the index makes (file:line)",
    )
    .option("--limit <n>", `with --nodes: entries shown per kind (default ${DEFAULT_NODE_LIMIT})`)
    .option(
      "--gate",
      "run the recipe gate (schema, examples, engine, matches, yield, unreadable, determinism)",
    )
    .option("--origin <origin>", "with --gate: who wrote the rules, template, model or human (default model)")
    .option("--min-matches <n>", "with --gate: matches a rule needs (default 2)")
    .option(
      "--json",
      "print { rules, errors } as JSON (with --nodes also { nodes }, with --gate the gate report)",
    )
    .allowExcessArguments(true)
    .action(
      async (
        file: string | undefined,
        opts: {
          json?: boolean;
          nodes?: boolean;
          limit?: string;
          gate?: boolean;
          origin?: string;
          minMatches?: string;
        },
        cmd,
      ) => {
        try {
          if (cmd.args.length > 1) {
            process.stderr.write(
              `codeplumb: unexpected extra argument "${cmd.args[1]}". ${RECIPE_CHECK_USAGE}\n`,
            );
            process.exitCode = EXIT_ERROR;
            return;
          }
          let limit = DEFAULT_NODE_LIMIT;
          if (opts.limit !== undefined) {
            limit = Number(opts.limit);
            if (!Number.isInteger(limit) || limit < 1) {
              process.stderr.write(
                `codeplumb: --limit takes a whole number of 1 or more, got "${opts.limit}"\n`,
              );
              process.exitCode = EXIT_ERROR;
              return;
            }
          }
          const paths = resolvePaths(process.cwd());
          if (opts.gate) {
            const origin = opts.origin ?? "model";
            const minMatches = opts.minMatches === undefined ? 2 : Number(opts.minMatches);
            if (origin !== "template" && origin !== "model" && origin !== "human") {
              process.stderr.write(`codeplumb: --origin takes template, model or human, got "${origin}"\n`);
              process.exitCode = EXIT_ERROR;
              return;
            }
            if (!Number.isInteger(minMatches) || minMatches < 0) {
              process.stderr.write(
                `codeplumb: --min-matches takes a whole number, got "${opts.minMatches}"\n`,
              );
              process.exitCode = EXIT_ERROR;
              return;
            }
            const gateText = readRecipeFile(paths, file);
            if (gateText === null) {
              process.stderr.write(`codeplumb: cannot read ${file ?? ".codeplumb/recipe.json"}\n`);
              process.exitCode = EXIT_ERROR;
              return;
            }
            const report = await runGate(paths, gateText, { origin, minMatches });
            writeStdout(opts.json ? `${JSON.stringify(report, null, 2)}\n` : recipeGateText(report));
            process.exitCode = report.rules.every((x) => x.passed) ? EXIT_OK : EXIT_ERROR;
            return;
          }
          const c = checkRecipeFile(paths, file);
          const text = opts.nodes ? readRecipeFile(paths, file) : null;
          const nodes = text === null ? undefined : await listRecipeNodes(paths, text, { limit });
          writeStdout(
            opts.json
              ? `${JSON.stringify(nodes ? { ...c, nodes } : c, null, 2)}\n`
              : recipeCheckText(c, nodes),
          );
          process.exitCode = recipeCheckOk(c) ? EXIT_OK : EXIT_ERROR;
        } catch (err) {
          process.exitCode = fail(err);
        }
      },
    );
  recipe
    .command("adopt")
    .description(
      "Approve the unapproved rules of .codeplumb/recipe.json (or those named) after the gate, by writing .codeplumb/recipe.lock.json",
    )
    .argument("[rule-id...]", "the rules to approve (default every unapproved rule)")
    .option("--json", "print { adopted, unknown, alreadyApproved, wrote, errors, report } as JSON")
    .action(async (ids: string[], opts: { json?: boolean }) => {
      try {
        const r = await adoptRecipe(resolvePaths(process.cwd()), { ruleIds: ids });
        writeStdout(opts.json ? `${JSON.stringify(r, null, 2)}\n` : recipeAdoptText(r));
        const gateFailed = r.report.rules.some((x) => !x.passed);
        process.exitCode = r.errors.length > 0 || gateFailed ? EXIT_ERROR : EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
  recipe
    .command("promote")
    .description(
      "Write the store-approved rules into .codeplumb/recipe.json and their lock entries into .codeplumb/recipe.lock.json (never commits)",
    )
    .option("--dry-run", "print the diff of the two files without writing")
    .option("--json", "print { added, updated, changes, unlocked, wrote, dryRun, errors } as JSON")
    .action((opts: { dryRun?: boolean; json?: boolean }) => {
      try {
        const r = promoteRecipe(resolvePaths(process.cwd()), { dryRun: opts.dryRun });
        writeStdout(opts.json ? `${JSON.stringify(r, null, 2)}\n` : recipePromoteText(r));
        process.exitCode = r.errors.length > 0 ? EXIT_ERROR : EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
  recipe
    .command("reject")
    .description(
      "Mark a proposed rule rejected, or remove an approved rule and its lock entry from the working tree",
    )
    .argument("<rule-id>", "the rule to reject")
    .option("--json", "print { ruleId, rejectedInStore, removed, errors } as JSON")
    .action((ruleId: string, opts: { json?: boolean }) => {
      try {
        const r = rejectRule(resolvePaths(process.cwd()), ruleId);
        const text =
          r.errors.length > 0
            ? `error: ${r.errors.join("; ")}\n`
            : `rejected ${ruleId}${r.rejectedInStore > 0 ? ` (${r.rejectedInStore} stored)` : ""}${r.removed ? " (removed from recipe.json and recipe.lock.json)" : ""}\n`;
        writeStdout(opts.json ? `${JSON.stringify(r, null, 2)}\n` : text);
        process.exitCode = r.errors.length > 0 ? EXIT_ERROR : EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
  recipe
    .command("detect")
    .description(
      "List the probe sites no recipe node covers as candidates and queue them as recipe work (no model call)",
    )
    .option("--json", "print { candidates, explore, added, done } as JSON")
    .action((opts: { json?: boolean }) => {
      try {
        const paths = resolvePaths(process.cwd());
        if (!existsSync(paths.dbPath)) {
          process.stderr.write("codeplumb: no index for this repository; run `codeplumb init` first\n");
          process.exitCode = EXIT_ERROR;
          return;
        }
        const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
        try {
          const r = detectAndSync(store, paths);
          writeStdout(
            opts.json
              ? `${JSON.stringify(r, null, 2)}\n`
              : `${[...detectionLines(r), `${r.candidates.length} candidates, ${r.added} new work items`].join("\n")}\n`,
          );
        } finally {
          store.close();
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
  recipe
    .command("drift")
    .description(
      "List the signals that the approved recipe no longer fits the tree (rule changed, engine changed, failed examples, match drop, uncovered sites, dangling reference, unreadable growth); indexes nothing, no model call",
    )
    .option("--base <ref>", "compare the recipe and lock of this ref with --head")
    .option("--head <ref>", "the other side of the comparison (needs --base)")
    .option(
      "--json",
      "print the drift entries as JSON ({ base, head, introduced, resolved } with --base and --head)",
    )
    .action((opts: { base?: string; head?: string; json?: boolean }) => {
      try {
        if ((opts.base === undefined) !== (opts.head === undefined)) {
          process.stderr.write("codeplumb: --base and --head go together\n");
          process.exitCode = EXIT_ERROR;
          return;
        }
        const paths = resolvePaths(process.cwd());
        if (!existsSync(paths.dbPath)) {
          process.stderr.write("codeplumb: no index for this repository; run `codeplumb init` first\n");
          process.exitCode = EXIT_ERROR;
          return;
        }
        const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
        try {
          const r =
            opts.base !== undefined && opts.head !== undefined
              ? recipeDriftBetween(store, paths, opts.base, opts.head)
              : recipeDrift(store, paths, "working");
          writeStdout(opts.json ? `${JSON.stringify(r, null, 2)}\n` : recipeDriftText(r));
        } finally {
          store.close();
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
  recipe
    .command("status")
    .description("Show the recipe's rules, the work queue and the candidates; read-only")
    .option(
      "--json",
      "print { rules, work, candidates, promoted_pending, flagged?, data_dir, indexed } as JSON",
    )
    .action((opts: { json?: boolean }) => {
      try {
        const s = recipeStatus(resolvePaths(process.cwd()));
        writeStdout(opts.json ? `${JSON.stringify(s, null, 2)}\n` : recipeStatusText(s));
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
  recipe
    .command("work")
    .description(
      "Drive the recipe work queue with the headless worker (claude -p, no tools): author, then reviewer, as two separate processes",
    )
    .option("--headless", "use the headless worker (the only mode of this command)")
    .option("--role <role>", "run one role only: author or reviewer (default both, authors first)")
    .option("--limit <n>", "items per role (default 5)")
    .option("--json", "print the counts and the worker ids as JSON")
    .action(async (opts: { headless?: boolean; role?: string; limit?: string; json?: boolean }) => {
      try {
        if (!opts.headless) {
          process.stderr.write(
            "codeplumb: `recipe work` needs --headless. Agents without a worker run the MCP tools instead (codeplumb_recipe_status, claim, submit, review).\n",
          );
          process.exitCode = EXIT_ERROR;
          return;
        }
        if (opts.role !== undefined && opts.role !== "author" && opts.role !== "reviewer") {
          process.stderr.write(`codeplumb: --role takes author or reviewer, got "${opts.role}"\n`);
          process.exitCode = EXIT_ERROR;
          return;
        }
        let limit: number | undefined;
        if (opts.limit !== undefined) {
          limit = Number(opts.limit);
          if (!Number.isInteger(limit) || limit < 1) {
            process.stderr.write(
              `codeplumb: --limit takes a whole number of 1 or more, got "${opts.limit}"\n`,
            );
            process.exitCode = EXIT_ERROR;
            return;
          }
        }
        const paths = resolvePaths(process.cwd());
        if (!existsSync(paths.dbPath)) {
          process.stderr.write("codeplumb: no index for this repository; run `codeplumb init` first\n");
          process.exitCode = EXIT_ERROR;
          return;
        }
        const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
        try {
          const r = await runRecipeWorker(store, paths, {
            config: loadConfig(paths),
            ...(opts.role === undefined ? {} : { role: opts.role }),
            ...(limit === undefined ? {} : { limit }),
          });
          writeStdout(opts.json ? `${JSON.stringify(r, null, 2)}\n` : recipeWorkerText(r));
        } finally {
          store.close();
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
