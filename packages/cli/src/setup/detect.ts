import fs from "node:fs";
import path from "node:path";
import type { Ctx } from "./files.js";

export const HARNESS_IDS = ["claude", "codex", "antigravity", "grok"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

/** Binary names and config dirs (under HOME) that mean a harness is installed. */
const SIGNS: Record<HarnessId, { bins: string[]; dirs: string[] }> = {
  claude: { bins: ["claude"], dirs: [".claude"] },
  codex: { bins: ["codex"], dirs: [".codex"] },
  antigravity: {
    bins: ["agy", "antigravity"],
    dirs: [path.join(".gemini", "config"), ".gemini/antigravity"],
  },
  grok: { bins: ["grok"], dirs: [".grok"] },
};

function onPath(bin: string, env: NodeJS.ProcessEnv): boolean {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {
      // not here
    }
  }
  return false;
}

/** A harness is detected when its binary is on PATH or its config dir exists. */
export function detect(ctx: Ctx, id: HarnessId): boolean {
  const s = SIGNS[id];
  return s.bins.some((b) => onPath(b, ctx.env)) || s.dirs.some((d) => fs.existsSync(path.join(ctx.home, d)));
}

export const detectAll = (ctx: Ctx): HarnessId[] => HARNESS_IDS.filter((id) => detect(ctx, id));
