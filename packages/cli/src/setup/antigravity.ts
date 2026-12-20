import path from "node:path";
import type { Ctx, Plan } from "./files.js";
import { hookEntries, ours, readJson } from "./hooksDoc.js";

/** Antigravity works through `plugin/` (README, Installation, Antigravity); setup writes nothing for it. */
export const ANTIGRAVITY_INSTALL =
  'add {"entries":[{"path":"<clone>","include_only":["plugin"]}]} to ~/.gemini/config/plugins.json (README: Installation, Antigravity)';

/**
 * Where Antigravity can find the plugin's `hooks.json`, in the order `codeplumb doctor` and `setup` both look: the
 * plugin folders named `codeplumb`, then each `path` of a `plugins.json` entry (global, then the project's) as
 * `<path>/plugin` and as `<path>`. `entry` is true for a root a `plugins.json` entry named.
 */
export function antigravityRoots(ctx: Ctx): { root: string; entry: boolean }[] {
  const cfg = path.join(ctx.home, ".gemini", "config");
  const seen = new Set<string>();
  const roots: { root: string; entry: boolean }[] = [];
  const add = (root: string, entry: boolean): void => {
    const key = path.resolve(root);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ root, entry });
  };
  add(path.join(cfg, "plugins", "codeplumb"), false);
  add(path.join(ctx.cwd, ".agents", "plugins", "codeplumb"), false);
  for (const f of [path.join(cfg, "plugins.json"), path.join(ctx.cwd, ".agents", "plugins.json")]) {
    const doc = readJson(f) as { entries?: { path?: unknown }[] } | undefined;
    for (const e of doc?.entries ?? []) {
      if (typeof e.path === "string") {
        add(path.join(e.path, "plugin"), true);
        add(e.path, true);
      }
    }
  }
  return roots;
}

/** True when a root of `antigravityRoots` holds a `hooks.json` with a CodePlumb hook (what doctor checks). */
export function antigravityPluginInstalled(ctx: Ctx): boolean {
  return antigravityRoots(ctx).some(
    ({ root }) => hookEntries(readJson(path.join(root, "hooks.json"))).filter(ours).length > 0,
  );
}

export function planAntigravity(ctx: Ctx): Plan {
  if (antigravityPluginInstalled(ctx))
    return { changes: [], notes: ["The CodePlumb plugin is registered; nothing to write."] };
  const named = antigravityRoots(ctx).some((r) => r.entry);
  return {
    changes: [],
    notes: [
      named
        ? `A plugins.json entry exists, but no CodePlumb hooks.json was found at its path (build the clone first, and point the entry at the clone with "include_only": ["plugin"]). ${ANTIGRAVITY_INSTALL}`
        : `The CodePlumb plugin is not registered. Build from a clone, then ${ANTIGRAVITY_INSTALL}`,
    ],
  };
}
