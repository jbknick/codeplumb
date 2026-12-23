import fs from "node:fs";
import {
  buildChangeSetOfHead,
  CodePlumbError,
  collisions,
  loadConfig,
  openTeamCache,
  pullTeamCache,
  readChangeSetsFull,
  readTeamFeatures,
  resolveTeamTarget,
  visibleCollisions,
} from "@codeplumb/core";
import type { Collision } from "@codeplumb/protocol";
import { EXIT_ERROR, EXIT_OK } from "./shared.js";
import type { TeamContext } from "./team.js";

/** What `codeplumb team collisions --json` prints: the collisions of this pull request (`visibleCollisions`), `a` below `b`. */
export interface TeamCollisionsResult {
  collisions: Collision[];
  /** The owner of each listed change whose source is `session`, by change set id. */
  owners: Record<string, string>;
}

/** The limit for the pull, every page included (spec section 11). */
const PULL_TIMEOUT_MS = 5000;

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * `codeplumb team collisions --base <sha> --head <sha> --pr <n> --owner <login> --head-ref <name> --base-branch <name>
 * [--created-at <iso>] [--json]` (spec sections 10, 11 and 14). Builds the pull request's own change set from the index as it is (the head
 * checkout, indexed by the caller), pulls the repo's other change sets from the team server (one pull, 5 seconds, into
 * the team cache), and computes `collisions` for the pull request against all of them. The pull's copy of this pull
 * request, if any, is dropped by id first. It is the one place the Action gets collisions from, and it only warns: exit
 * 0 with or without collisions, 1 when no team is linked, the pull fails or times out, or the index or the diff cannot
 * be read. The token is never printed.
 */
export async function teamCollisions(
  ctx: TeamContext,
  opts: {
    base: string;
    head: string;
    pr: number;
    owner: string;
    headRef: string;
    baseBranch: string;
    /** When the pull request was opened (env `CODEPLUMB_PR_CREATED_AT`); without either, now. */
    createdAt?: string;
    json?: boolean;
  },
): Promise<number> {
  const config = loadConfig(ctx.paths);
  const target = resolveTeamTarget(ctx.paths, config, ctx.env);
  if (target === null || target.token === null) {
    ctx.err("not linked to a team\n");
    return EXIT_ERROR;
  }
  try {
    if (!fs.existsSync(ctx.paths.dbPath)) {
      ctx.err("no index here: run codeplumb init first\n");
      return EXIT_ERROR;
    }
    const pulled = await pullTeamCache(ctx.paths, target.config, {
      env: ctx.env,
      timeoutMs: PULL_TIMEOUT_MS,
      ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }),
      ...(ctx.now === undefined ? {} : { now: ctx.now }),
    });
    if (pulled.status === "failed" || pulled.status === "skipped") {
      throw new CodePlumbError(
        "team_unreachable",
        pulled.error ?? "The team server could not be asked for the open change sets.",
      );
    }
    const cache = openTeamCache(ctx.paths, { readonly: true });
    const cached = readChangeSetsFull(cache);
    const features = readTeamFeatures(cache);
    cache?.close();

    // The same rule as `codeplumb upload --created-at`: it decides which of a tie is the older.
    const createdAt = opts.createdAt || ctx.env.CODEPLUMB_PR_CREATED_AT || undefined;
    const own = (
      await buildChangeSetOfHead(ctx.paths, {
        base: opts.base,
        head: opts.head,
        pr: opts.pr,
        owner: opts.owner,
        head_ref: opts.headRef,
        base_branch: opts.baseBranch,
        ...(createdAt === undefined ? {} : { created_at: createdAt }),
      })
    ).changeSet;

    const others = cached.filter((c) => c.id !== own.id);
    const found = visibleCollisions(collisions([...others, own], { only: own.id }), features);
    const listed = new Set(found.flatMap((c) => [c.a, c.b]));
    const owners = Object.fromEntries(
      others.filter((c) => c.source === "session" && listed.has(c.id)).map((c) => [c.id, c.owner]),
    );
    const result: TeamCollisionsResult = { collisions: found, owners };
    if (opts.json === true) ctx.out(`${JSON.stringify(result)}\n`);
    else if (found.length === 0) ctx.out("No other open change collides with this pull request.\n");
    else {
      const direct = found.filter((c) => c.tier === "direct").length;
      ctx.out(`${found.length} in total, ${direct} direct.\n`);
    }
    return EXIT_OK;
  } catch (err) {
    const text = err instanceof CodePlumbError ? `${err.code}: ${err.message}` : (err as Error).message;
    ctx.err(`${oneLine(text).split(target.token).join("***")}\n`);
    return EXIT_ERROR;
  }
}
