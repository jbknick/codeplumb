import { isManifestPath } from "../lang/index.js";

/**
 * The manifests among `names`, the paths of a tree, that stay inside the folder they are written to. Both separators
 * split a path, since Windows takes either.
 */
export const manifestPaths = (names: readonly string[]): string[] =>
  names.filter((p) => isManifestPath(p) && !p.split(/[\\/]/).includes(".."));
