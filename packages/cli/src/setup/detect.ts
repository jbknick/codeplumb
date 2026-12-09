import fs from "node:fs";
import path from "node:path";
import type { Ctx } from "./files.js";

export const HARNESS_IDS = ["claude", "codex", "antigravity", "grok", "opencode", "copilot"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

/** Binary names and config dirs (under HOME) that mean a harness is installed. */
export const SIGNS: Record<HarnessId, { bins: string[]; dirs: string[] }> = {
  claude: { bins: ["claude"], dirs: [".claude"] },
  codex: { bins: ["codex"], dirs: [".codex"] },
  antigravity: {
    bins: ["agy", "antigravity"],
    dirs: [path.join(".gemini", "config"), ".gemini/antigravity"],
  },
  grok: { bins: ["grok"], dirs: [".grok"] },
  opencode: { bins: ["opencode"], dirs: [path.join(".config", "opencode")] },
  copilot: { bins: ["copilot"], dirs: [".copilot"] },
};

/** The executable `bin` resolves to on the env's PATH. */
export function findOnPath(bin: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return path.join(dir, bin);
    } catch {
      // not here
    }
  }
  return undefined;
}

const onPath = (bin: string, env: NodeJS.ProcessEnv): boolean => findOnPath(bin, env) !== undefined;

/** A harness is detected when its binary is on PATH or its config dir exists. */
export function detect(ctx: Ctx, id: HarnessId): boolean {
  const s = SIGNS[id];
  return s.bins.some((b) => onPath(b, ctx.env)) || s.dirs.some((d) => fs.existsSync(path.join(ctx.home, d)));
}

export const detectAll = (ctx: Ctx): HarnessId[] => HARNESS_IDS.filter((id) => detect(ctx, id));
