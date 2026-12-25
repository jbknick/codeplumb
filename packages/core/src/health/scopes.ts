import { parseWorkspaceId } from "../ids.js";
import type { Store } from "../store/index.js";

/** The ids of the workspaces of `repo`: the workspace scopes of a health snapshot and of the file sizes. */
export function repoWorkspaceIds(store: Store, repo: string): Set<string> {
  return new Set(
    store
      .listWorkspaces()
      .filter((w) => parseWorkspaceId(w.id)?.repo === repo)
      .map((w) => w.id),
  );
}
