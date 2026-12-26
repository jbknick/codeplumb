import { execFileSync } from "node:child_process";
import { defaultGroups } from "../overlay/defaults.js";
import { effectiveGroups } from "../overlay/repo.js";
import type { Store } from "../store/index.js";
import { computeHealth } from "./compute.js";
import { sizeLimitOfCheckout } from "./sizes.js";
import type { HealthSnapshot } from "./types.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A git committer date (`%cI`, any offset) as `YYYY-MM-DDTHH:MM:SSZ` in UTC. */
export function toUtcSeconds(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) throw new Error(`unreadable commit date: ${iso}`);
  return `${t.toISOString().slice(0, 19)}Z`;
}

/**
 * The health snapshot of the checkout in `cwd`: the commit's hash and committer date come from git, the repo name
 * from the ids the store carries. Reads only; nothing is written to the store.
 * With `opts.shared` only what every checkout of the commit has is used: the default groups and no local dismissals,
 * never the user's own overlay (an upload uses this, so a private group or dismissal never reaches a server).
 */
export function healthOfCheckout(store: Store, cwd: string, opts: { shared?: boolean } = {}): HealthSnapshot {
  const sha = git(cwd, ["rev-parse", "HEAD"]);
  const committedAt = toUtcSeconds(git(cwd, ["show", "-s", "--format=%cI", "HEAD"]));
  const shared = opts.shared === true;
  return computeHealth(store, shared ? defaultGroups(store.effectiveFiles()) : effectiveGroups(store), {
    repo: store.repo(),
    sha,
    committedAt,
    maxLines: sizeLimitOfCheckout(cwd).maxLines,
    ...(shared ? { ignoreDismissals: true } : {}),
  });
}
