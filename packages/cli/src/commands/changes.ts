import fs from "node:fs";
import {
  addCrossRepo,
  type ChangesAnswer,
  CROSS_REPO_UNKNOWN_LINE,
  changesFromCache,
  cleanChanges,
  cliPassOption,
  crossRepoEnvSwitch,
  crossRepoText,
  currentBranch,
  openStore,
  openTeamCache,
  ownChangeSet,
  type PassRunner,
  readChangeSetsFull,
  resolvePaths,
  storeResolver,
  targetKind,
} from "@codeplumb/core";
import type { Command } from "commander";
import { openFresh, table } from "./lookup.js";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";
import { formatAge } from "./team.js";

export const NO_TEAM_CACHE = "No team cache. Run codeplumb team status --pull.";
const NO_OWN_CHANGE = "No open change for this branch. Run codeplumb changes <path> to ask about a file.";

export interface ChangesContext {
  cwd: string;
  out(text: string): void;
  err(text: string): void;
  /** For tests: the clock of the cache's age, in milliseconds. */
  now?: number;
  /** For tests: the environment (team settings) and the `fetch` of the one cross-repo lookup. */
  env?: NodeJS.ProcessEnv;
  /** For tests: the runner of the removed-route pass (default: this CLI's bundle as a child process). */
  pass?: PassRunner;
  fetch?: typeof fetch;
}

/** What a person reads: one row per change that touches the target, then one line per collision among them. */
export function changesText(a: ChangesAnswer & { cache_age_s: number | null }): string {
  const lines: string[] = [];
  if (a.changes.length === 0) {
    lines.push(
      a.target === null
        ? "No other open change collides with this branch."
        : `No open change touches ${a.target}.`,
    );
  } else {
    lines.push(
      table(
        ["TOUCHES", "HEAD_REF", "OWNER", "STATE"],
        a.changes.map((c) => [c.touches, c.ref, c.owner, c.state]),
      ).trimEnd(),
    );
  }
  if (a.collisions.length > 0) {
    lines.push("");
    for (const c of a.collisions) {
      const more = c.nodes_total > c.nodes.length ? ` (and ${c.nodes_total - c.nodes.length} more)` : "";
      lines.push(`${c.tier} ${c.a} ${c.b}: ${c.nodes.join(", ")}${more}`);
    }
  }
  const cross = crossRepoText(a.cross_repo);
  if (cross.length > 0) lines.push("", ...cross);
  if (a.changes_total > a.changes.length || a.collisions_total > a.collisions.length)
    lines.push("", `${a.changes_total} changes and ${a.collisions_total} collisions in all.`);
  if (a.cache_age_s !== null) lines.push("", `Team data pulled ${formatAge(a.cache_age_s)} ago.`);
  return `${lines.join("\n")}\n`;
}

/**
 * `codeplumb changes [target]`: reads the team cache and the local index. With no target it also makes one network
 * call, the cross-repo lookup for the branch's own change (3 seconds; `addCrossRepo`), which a failure leaves empty
 * and never turns into another exit code. Exit 0 with an answer, 1 with no cache, an unknown pull request or a target
 * that is no node.
 */
export async function runChanges(
  ctx: ChangesContext,
  target: string | undefined,
  opts: { json?: boolean },
): Promise<number> {
  const json = (value: unknown): void => ctx.out(`${JSON.stringify(value, null, 2)}\n`);
  const paths = resolvePaths(ctx.cwd);
  const cache = openTeamCache(paths, { readonly: true });
  if (cache === undefined) {
    ctx.err(`${NO_TEAM_CACHE}\n`);
    if (opts.json) json({ error: "no_team" });
    return EXIT_ERROR;
  }
  try {
    // Only a function or a file needs the local index; `pr:<n>` and the current branch answer without it.
    const kind = targetKind(target);
    const store = kind === "own" || kind === "pr" ? undefined : (await openFresh(ctx.cwd)).store;
    try {
      const base = changesFromCache({
        root: paths.root,
        cache,
        ...(target === undefined ? {} : { target }),
        ...(store === undefined ? {} : { resolve: storeResolver(store, paths.root) }),
        ...(ctx.now === undefined ? {} : { now: ctx.now }),
      });
      let answer = base;
      if (!("error" in base) && kind === "own") {
        // The own branch only: the local index may be missing, and then there is nothing to look up.
        const own =
          store ??
          (fs.existsSync(paths.dbPath)
            ? openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo })
            : undefined);
        try {
          if (crossRepoEnvSwitch((ctx.env ?? process.env).CODEPLUMB_CROSS_REPO) === "unknown")
            ctx.err(`${CROSS_REPO_UNKNOWN_LINE}\n`);
          if (own !== undefined)
            answer = cleanChanges(
              await addCrossRepo(base, {
                paths,
                ...(ctx.pass === undefined
                  ? cliPassOption(import.meta.url, paths.root, ctx.env)
                  : { pass: ctx.pass }),
                store: own,
                cache,
                ...(ctx.env === undefined ? {} : { env: ctx.env }),
                ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }),
                log: (line) => ctx.err(`${line}\n`),
              }),
            );
        } finally {
          if (own !== store) own?.close();
        }
      }
      if ("error" in answer) {
        ctx.err(
          answer.error === "no_open_change"
            ? `no open change for ${answer.target}\n`
            : `No node found for '${answer.target}'\n`,
        );
        if (opts.json) json(answer);
        return EXIT_ERROR;
      }
      if (opts.json) json(answer);
      else if (kind === "own" && answer.changes.length === 0 && !hasOwnChange(cache, paths.root)) {
        const cross = crossRepoText(answer.cross_repo);
        ctx.out(`${[NO_OWN_CHANGE, ...(cross.length > 0 ? ["", ...cross] : [])].join("\n")}\n`);
      } else ctx.out(changesText(answer));
      return EXIT_OK;
    } finally {
      store?.close();
    }
  } finally {
    cache.close();
  }
}

function hasOwnChange(cache: NonNullable<ReturnType<typeof openTeamCache>>, root: string): boolean {
  return ownChangeSet(readChangeSetsFull(cache), currentBranch(root)) !== undefined;
}

export function registerChanges(program: Command): void {
  program
    .command("changes")
    .description(
      "Which open changes of the team touch a function, a file or a pull request, and which collide",
    )
    .argument("[target]", "node id, path:line, a file path or pr:<number> (default: the current branch)")
    .option("--json", "print JSON")
    .action(async (target: string | undefined, opts: { json?: boolean }) => {
      try {
        process.exitCode = await runChanges(
          { cwd: process.cwd(), out: writeStdout, err: (t) => process.stderr.write(t) },
          target,
          opts,
        );
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
