import fs from "node:fs";
import path from "node:path";
import type { Ctx, Plan } from "./files.js";
import { hookEntries, ours, readJson } from "./hooksDoc.js";

/** Antigravity works through `plugin/` (README, Installation, Antigravity); setup writes nothing for it. */
export const ANTIGRAVITY_INSTALL =
  'add {"entries":[{"path":"<clone>","include_only":["plugin"]}]} to ~/.gemini/config/plugins.json (README: Installation, Antigravity)';

/** The Stop command of the plugin's `hooks.json`; it runs from the plugin folder. */
export const ANTIGRAVITY_STOP_COMMAND = "./bin/codeplumb hook stop --host antigravity";

/**
 * Where Antigravity can find the plugin's `hooks.json`, in the order `codeplumb doctor` and `setup` both look: the
 * plugin folders named `codeplumb`, then each `path` of a `plugins.json` entry (global, then the project's) as
 * `<path>/plugin` and as `<path>`. `origin` says who registered the folder: `global` is the person's config under
 * HOME; `project` is `<cwd>/.agents`, or a relative `path`, which resolves against the current directory.
 */
export interface AntigravityRoot {
  root: string;
  origin: "global" | "project";
}

export function antigravityRoots(ctx: Ctx): AntigravityRoot[] {
  const cfg = path.join(ctx.home, ".gemini", "config");
  const local = path.join(ctx.cwd, ".agents");
  const seen = new Map<string, AntigravityRoot>();
  const add = (root: string, origin: AntigravityRoot["origin"]): void => {
    const key = path.resolve(root);
    const known = seen.get(key);
    if (!known) seen.set(key, { root, origin });
    // A folder the person registered stays theirs when the project lists it too.
    else if (origin === "global") known.origin = origin;
  };
  add(path.join(cfg, "plugins", "codeplumb"), "global");
  add(path.join(local, "plugins", "codeplumb"), "project");
  for (const [f, from] of [
    [path.join(cfg, "plugins.json"), "global"],
    [path.join(local, "plugins.json"), "project"],
  ] as const) {
    const doc = readJson(f) as { entries?: { path?: unknown }[] } | undefined;
    for (const e of doc?.entries ?? []) {
      if (typeof e.path === "string") {
        const origin = path.isAbsolute(e.path) ? from : "project";
        add(path.join(e.path, "plugin"), origin);
        add(e.path, origin);
      }
    }
  }
  return [...seen.values()];
}

/** True when a root of `antigravityRoots` holds a `hooks.json` with a CodePlumb hook (what doctor checks). */
export function antigravityPluginInstalled(ctx: Ctx): boolean {
  return antigravityRoots(ctx).some(
    ({ root }) => hookEntries(readJson(path.join(root, "hooks.json"))).filter(ours).length > 0,
  );
}

/**
 * Only for the wording of a message when no hook is found: a `plugins.json` that mentions codeplumb, or a
 * `plugins/codeplumb` folder, means the user tried to register it ("registered but hooks.json not found").
 */
export function antigravityMentioned(ctx: Ctx): boolean {
  const global = path.join(ctx.home, ".gemini", "config");
  const local = path.join(ctx.cwd, ".agents");
  const mentions = (file: string): boolean => {
    try {
      return /codeplumb/i.test(fs.readFileSync(file, "utf8"));
    } catch {
      return false;
    }
  };
  return (
    mentions(path.join(global, "plugins.json")) ||
    mentions(path.join(local, "plugins.json")) ||
    fs.existsSync(path.join(global, "plugins", "codeplumb")) ||
    fs.existsSync(path.join(local, "plugins", "codeplumb"))
  );
}

export function planAntigravity(ctx: Ctx): Plan {
  if (antigravityPluginInstalled(ctx))
    return { changes: [], notes: ["The CodePlumb plugin is registered; nothing to write."] };
  const named = antigravityMentioned(ctx);
  return {
    changes: [],
    notes: [
      named
        ? `The CodePlumb plugin is registered, but its hooks.json was not found (build the clone first, and point the entry at the clone with "include_only": ["plugin"]). ${ANTIGRAVITY_INSTALL}`
        : `The CodePlumb plugin is not registered. Build from a clone, then ${ANTIGRAVITY_INSTALL}`,
    ],
  };
}
