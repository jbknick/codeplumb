import fs from "node:fs";
import {
  type BasePassBound,
  buildCrossRepoOfHead,
  CROSS_REPO_ACTION_LIMIT_MS,
  CROSS_REPO_UNKNOWN_LINE,
  type CrossRepoFinding,
  type CrossRepoSkip,
  crossRepoEnvSwitch,
  crossRepoKeys,
  crossRepoReason,
  crossRepoSupported,
  findCliBundle,
  loadConfig,
  lookupCrossRepo,
  resolveTeamTarget,
  spawnPassRunner,
  teamClient,
  teamCrossRepoOn,
} from "@codeplumb/core";
import { EXIT_ERROR, EXIT_OK } from "./shared.js";
import type { TeamContext } from "./team.js";

/** What `codeplumb team cross-repo --json` prints. */
export interface TeamCrossRepoResult {
  findings: CrossRepoFinding[];
  /** Set when removed routes were not checked: the store is too large, the check took too long, or too many files. */
  skipped?: CrossRepoSkip;
  /** With `skipped`: a route may have been removed (an indexed file is deleted, or a modified file serves a route). */
  unchecked?: true;
}

/** The line on stderr for a skipped base pass; the Action logs it. */
const SKIPPED_LINE: Record<CrossRepoSkip, string> = {
  large: "removed routes were not checked on this run: the repository is too large",
  slow: "removed routes were not checked on this run: the check took too long",
  many: "removed routes were not checked on this run: this pull request changes too many files",
  unread: "removed routes were not checked on this run: the base could not be compared",
};

/** `--limit-ms` as a number: a whole number of milliseconds above 0; else one stderr line and the default. */
function readLimitMs(raw: number | string | undefined, err: (text: string) => void): number {
  if (raw === undefined) return CROSS_REPO_ACTION_LIMIT_MS;
  const text = String(raw).trim();
  if (/^[1-9]\d{0,9}$/.test(text)) return Number(text);
  err(`--limit-ms must be a whole number of milliseconds above 0; using ${CROSS_REPO_ACTION_LIMIT_MS}\n`);
  return CROSS_REPO_ACTION_LIMIT_MS;
}

/** The limit for each request of the lookup (the protocol handshake and the lookup itself). */
const LOOKUP_TIMEOUT_MS = 10_000;

/**
 * The runner of the base pass: `codeplumb team base-pass` of the CLI bundle that is running (the Action's), in a child
 * of its own process group. Without a bundle (a run from source that was not built) it answers nothing, so the lookup
 * asks about head keys only: the pass is never run in this process, where it could not be stopped.
 */
function basePassChild(ctx: TeamContext): BasePassBound["pass"] {
  const cli = findCliBundle(import.meta.url);
  if (cli === undefined) return () => Promise.resolve(null);
  // The child needs no team token.
  const { CODEPLUMB_TOKEN: _token, ...env } = ctx.env;
  return spawnPassRunner({ cli, root: ctx.paths.root, env, group: true });
}

/**
 * `codeplumb team cross-repo --base <sha> --head <sha> --pr <n> --owner <login> --head-ref <name> --base-branch <name>
 * [--created-at <iso>] [--private] [--json]` (spec section 20, "Endpoint records and the cross-repo lookup"). Builds the
 * pull request's change set the way the upload does (and the endpoints the change removes, from the files at the
 * merge base) and asks the team server which other repositories call or serve
 * the endpoints it holds: one request of at most 200 keys, and none for a server older than protocol 7. Names and
 * pull request numbers of other repositories are in the answer only with `--private` (the asking repository is private
 * and its readers are its own); without it the answer is counts. It is the one place the Action gets the lookup from.
 *
 * It never fails the run for the lookup: every failure (401, 403, 404, 413, 429, 5xx, a timeout, an answer that is too
 * large or malformed) is one plain line on stderr (a fixed phrase, never the token or any text of the answer), an empty
 * list, and exit 0. Exit 1 only when no team is linked or there is no index.
 */
export async function teamCrossRepo(
  ctx: TeamContext,
  opts: {
    base: string;
    head: string;
    pr: number;
    owner: string;
    headRef: string;
    baseBranch: string;
    createdAt?: string;
    names?: boolean;
    json?: boolean;
    /** The caller's time limit for the whole command, in milliseconds (the Action's child limit). */
    limitMs?: number | string;
    /** Starts the base pass; tests give one. By default the CLI bundle next to this one runs it. */
    pass?: BasePassBound["pass"];
  },
): Promise<number> {
  // A monotonic clock: the limit is a span of time, whatever the wall clock does.
  const started = performance.now();
  const config = loadConfig(ctx.paths);
  if (crossRepoEnvSwitch(ctx.env.CODEPLUMB_CROSS_REPO) === "unknown") ctx.err(`${CROSS_REPO_UNKNOWN_LINE}\n`);
  // Switched off (`team.crossRepo: false`, or `CODEPLUMB_CROSS_REPO=off`): no request and no change set built.
  if (!teamCrossRepoOn(config, ctx.env)) {
    if (opts.json === true) ctx.out(`${JSON.stringify({ findings: [] } satisfies TeamCrossRepoResult)}\n`);
    else ctx.out("0 cross-repo lines.\n");
    return EXIT_OK;
  }
  const target = resolveTeamTarget(ctx.paths, config, ctx.env);
  if (target === null || target.token === null) {
    ctx.err("not linked to a team\n");
    return EXIT_ERROR;
  }
  if (!fs.existsSync(ctx.paths.dbPath)) {
    ctx.err("no index here: run codeplumb init first\n");
    return EXIT_ERROR;
  }
  let findings: CrossRepoFinding[] = [];
  let skipped: CrossRepoSkip | undefined;
  let unchecked = false;
  try {
    const client = teamClient(ctx.paths, target.config, {
      env: ctx.env,
      timeoutMs: LOOKUP_TIMEOUT_MS,
      ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }),
    });
    await client.ready();
    // An older server answers nothing here, so nothing is built for it.
    if (crossRepoSupported(client)) {
      const createdAt = opts.createdAt || ctx.env.CODEPLUMB_PR_CREATED_AT || undefined;
      const built = await buildCrossRepoOfHead(
        ctx.paths,
        {
          base: opts.base,
          head: opts.head,
          pr: opts.pr,
          owner: opts.owner,
          head_ref: opts.headRef,
          base_branch: opts.baseBranch,
          ...(createdAt === undefined ? {} : { created_at: createdAt }),
        },
        {
          pass: opts.pass ?? basePassChild(ctx),
          limitMs: readLimitMs(opts.limitMs, (t) => ctx.err(t)),
          startedAt: started,
        },
      );
      if (built.unmoved !== undefined)
        ctx.err(`routes moved from another file were not looked for: ${built.unmoved}\n`);
      skipped = built.skipped;
      unchecked = built.unchecked === true;
      const { keys, possible, removed } = crossRepoKeys(
        built.records,
        built.changed,
        built.base !== null && built.served !== null ? { base: built.base, served: built.served } : undefined,
        { alsoChanged: built.alsoChanged },
      );
      findings = await lookupCrossRepo(client, {
        repo: ctx.paths.repo,
        keys,
        possible,
        removed,
        names: opts.names === true,
      });
    }
  } catch (err) {
    ctx.err(`cross-repo lookup unavailable: ${crossRepoReason(err)}\n`);
    findings = [];
  }
  if (skipped !== undefined) ctx.err(`${SKIPPED_LINE[skipped]}\n`);
  const result: TeamCrossRepoResult = {
    findings,
    ...(skipped === undefined ? {} : { skipped }),
    ...(skipped !== undefined && unchecked ? { unchecked: true as const } : {}),
  };
  if (opts.json === true) ctx.out(`${JSON.stringify(result)}\n`);
  else ctx.out(`${findings.length} cross-repo ${findings.length === 1 ? "line" : "lines"}.\n`);
  return EXIT_OK;
}
