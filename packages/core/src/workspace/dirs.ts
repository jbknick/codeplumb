import { type Dirent, readdirSync } from "node:fs";

let shared: Map<string, Dirent[]> | undefined;

/** The entries of a folder (throws like `readdirSync`); inside `sharingDirs` each folder is read from disk once. */
export function dirEntries(abs: string): Dirent[] {
  const hit = shared?.get(abs);
  if (hit) return hit;
  const entries = readdirSync(abs, { withFileTypes: true });
  shared?.set(abs, entries);
  return entries;
}

/**
 * Runs `fn`, in which every `dirEntries` of the same folder shares one read: each language looks for its own manifests
 * through the whole tree, and an edit hook has no time to read the tree once per language. `fn` must be synchronous.
 */
export function sharingDirs<T>(fn: () => T): T {
  if (shared) return fn();
  shared = new Map();
  try {
    return fn();
  } finally {
    shared = undefined;
  }
}
