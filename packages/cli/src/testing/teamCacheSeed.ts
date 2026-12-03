import { type CodeplumbPaths, type Group, openTeamCache } from "@codeplumb/core";

/**
 * For tests: writes a team cache (`team-cache.db` in the data directory) holding `groups`, as a pull would leave it,
 * the groups' JSON in `team_groups`, the repo in `meta` and, when given, `boundary_mode` in `settings`. No server is involved. Not part of any hook.
 */
export function seedTeamCache(
  paths: CodeplumbPaths,
  groups: Group[],
  repo: string = paths.repo,
  boundaryMode?: "warn" | "check",
): void {
  const cache = openTeamCache(paths);
  try {
    const put = cache.db.prepare("INSERT OR REPLACE INTO team_groups(id, name, spec) VALUES (?, ?, ?)");
    for (const g of groups) put.run(g.id, g.name, JSON.stringify(g));
    cache.db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('repo', ?), ('pulled_at', ?)")
      .run(repo, new Date().toISOString());
    if (boundaryMode !== undefined)
      cache.db
        .prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('boundary_mode', ?)")
        .run(boundaryMode);
  } finally {
    cache.close();
  }
}
