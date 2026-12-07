import { DEFAULT_GROUP_PREFIX } from "../overlay/defaults.js";
import { matchAny } from "../overlay/select.js";
import type { Group } from "../overlay/types.js";

/** What a selector other than a glob needs to know about the file. */
export interface FileNodeInfo {
  id?: string;
  workspace?: string;
}

const depthOf = (g: Group): number => g.id.split("/").length;

/**
 * The groups in the order a file is matched against them: user groups as given, then default groups with the deepest
 * directory first (ties by id).
 */
export function matchOrder(groups: readonly Group[]): Group[] {
  const user = groups.filter((g) => !g.id.startsWith(DEFAULT_GROUP_PREFIX));
  const defaults = groups
    .filter((g) => g.id.startsWith(DEFAULT_GROUP_PREFIX))
    .sort((a, b) => depthOf(b) - depthOf(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return [...user, ...defaults];
}

/**
 * The id of the one group a file belongs to, or null. A file belongs to the first group that matches it, user
 * groups first, then the deepest default directory, so groups never overlap. `node` adds the file's id and
 * workspace for groups that select by them.
 */
export function groupOfFile(groups: Group[], file: string, node: FileNodeInfo = {}): string | null {
  return groupOfFileOrdered(matchOrder(groups), file, node);
}

/** `groupOfFile` over groups already put in `matchOrder`; lets a caller sort once for many files. */
export function groupOfFileOrdered(
  ordered: readonly Group[],
  file: string,
  node: FileNodeInfo = {},
): string | null {
  const n = {
    id: node.id ?? file,
    kind: "file",
    path: file,
    ...(node.workspace !== undefined ? { workspace: node.workspace } : {}),
  };
  for (const g of ordered) if (matchAny(g.selectors, n)) return g.id;
  return null;
}
