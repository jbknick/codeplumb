import {
  CodePlumbError,
  type LandingOrderAnswer,
  landingOrder,
  loadConfig,
  openTeamCache,
  pullTeamCache,
  readChangeSetsFull,
  readTeamFeatures,
  resolveTeamTarget,
} from "@codeplumb/core";
import { EXIT_ERROR, EXIT_OK } from "./shared.js";
import type { TeamContext } from "./team.js";

/** The limit for the pull, every page included (spec section 11). */
const PULL_TIMEOUT_MS = 5000;

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

function readable({ available, pulls }: LandingOrderAnswer): string {
  if (!available) return "The landing order is not available for this repository.\n";
  const waiting = pulls.filter((p) => p.waits_for.length > 0);
  if (waiting.length === 0) return "No open pull request waits for another.\n";
  return waiting.map((p) => `#${p.pr} waits for ${p.waits_for.map((b) => `#${b.pr}`).join(", ")}\n`).join("");
}

/**
 * `codeplumb team landing-order [--json]` (spec sections 10 and 11): pulls the repo's change sets once (5 seconds, into
 * the team cache) and prints `landingOrder` of them: the sets as the server has them, with their real opening dates. It
 * needs a linked team and no index. Exit 1 with one stderr line when no team is linked or the pull fails. The token is
 * never printed.
 */
export async function teamLandingOrder(ctx: TeamContext, opts: { json?: boolean }): Promise<number> {
  const target = resolveTeamTarget(ctx.paths, loadConfig(ctx.paths), ctx.env);
  if (target === null || target.token === null) {
    ctx.err("not linked to a team\n");
    return EXIT_ERROR;
  }
  try {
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
    const answer = landingOrder(readChangeSetsFull(cache), readTeamFeatures(cache));
    cache?.close();
    ctx.out(opts.json === true ? `${JSON.stringify(answer)}\n` : readable(answer));
    return EXIT_OK;
  } catch (err) {
    const text = err instanceof CodePlumbError ? `${err.code}: ${err.message}` : (err as Error).message;
    ctx.err(`${oneLine(text).split(target.token).join("***")}\n`);
    return EXIT_ERROR;
  }
}
