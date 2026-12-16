import picomatch from "picomatch";
import { trimEndChars } from "../text/trim.js";

/**
 * A predicate over repo-relative posix directory paths for a list of globs (`apps/*\/src/features/*`, `packages/*`).
 * Dot directories match, like file discovery. An empty list matches nothing.
 */
export function dirGlobMatcher(globs: readonly string[]): (dir: string) => boolean {
  const ms = globs.map((g) => picomatch(trimEndChars(g, "/"), { dot: true }));
  return (dir) => ms.some((m) => m(dir));
}
