import fs from "node:fs";
import path from "node:path";
import type { Ctx, Plan } from "./files.js";

/** Antigravity works through `plugin/` (README, Installation, Antigravity); setup writes nothing for it. */
export const ANTIGRAVITY_INSTALL =
  'add {"entries":[{"path":"<clone>","include_only":["plugin"]}]} to ~/.gemini/config/plugins.json (README: Installation, Antigravity)';

function mentions(file: string): boolean {
  try {
    return /codeplumb/i.test(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

export function antigravityPluginInstalled(ctx: Ctx): boolean {
  const global = path.join(ctx.home, ".gemini", "config");
  const local = path.join(ctx.cwd, ".agents");
  return (
    mentions(path.join(global, "plugins.json")) ||
    mentions(path.join(local, "plugins.json")) ||
    fs.existsSync(path.join(global, "plugins", "codeplumb")) ||
    fs.existsSync(path.join(local, "plugins", "codeplumb"))
  );
}

export function planAntigravity(ctx: Ctx): Plan {
  return {
    changes: [],
    notes: antigravityPluginInstalled(ctx)
      ? ["The CodePlumb plugin is registered; nothing to write."]
      : [`The CodePlumb plugin is not registered. Build from a clone, then ${ANTIGRAVITY_INSTALL}`],
  };
}
