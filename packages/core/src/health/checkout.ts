import { execFileSync } from "node:child_process";
import { effectiveGroups } from "../overlay/repo.js";
import type { Store } from "../store/index.js";
import { computeHealth } from "./compute.js";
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
 */
export function healthOfCheckout(store: Store, cwd: string): HealthSnapshot {
  const sha = git(cwd, ["rev-parse", "HEAD"]);
  const committedAt = toUtcSeconds(git(cwd, ["show", "-s", "--format=%cI", "HEAD"]));
  return computeHealth(store, effectiveGroups(store), { repo: store.repo(), sha, committedAt });
}
