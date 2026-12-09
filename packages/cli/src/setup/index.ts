import fs from "node:fs";
import path from "node:path";
import { shimScript } from "../hooks/install.js";
import { antigravityPluginInstalled, planAntigravity } from "./antigravity.js";
import { planClaude } from "./claude.js";
import { planCodex, removeCodex } from "./codex.js";
import { planCopilot, removeCopilot } from "./copilot.js";
import { detectAll, HARNESS_IDS, type HarnessId } from "./detect.js";
import {
  applyChange,
  type Change,
  type Ctx,
  dropBackupIfRestored,
  type Plan,
  readIfExists,
} from "./files.js";
import { planGrok, removeGrok } from "./grok.js";
import { planOpencode, removeOpencode } from "./opencode.js";
import { recordAntigravity, recordMcp } from "./state.js";

export { HARNESS_IDS, type HarnessId };

export interface SetupOptions {
  /** Harnesses to set up; every detected one when empty. */
  harnesses?: HarnessId[];
  dryRun?: boolean;
  project?: boolean;
  /** Path of the CLI bundle the shim runs. */
  cliPath: string;
  nodePath?: string;
}

/** Harnesses whose hooks call the `~/.codeplumb/bin/codeplumb` shim. */
const SHIM_HARNESSES = new Set<HarnessId>(["codex", "grok", "opencode", "copilot"]);

const PLANNERS: Record<HarnessId, (ctx: Ctx) => Plan> = {
  claude: planClaude,
  codex: planCodex,
  antigravity: planAntigravity,
  grok: planGrok,
  opencode: planOpencode,
  copilot: planCopilot,
};

export function makeCtx(env: NodeJS.ProcessEnv, cwd: string, home: string, project = false): Ctx {
  return { home, cwd, project, env, shim: path.join(home, ".codeplumb", "bin", "codeplumb") };
}

export function parseHarnesses(list: string): HarnessId[] {
  const ids = list
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of ids) {
    if (!(HARNESS_IDS as readonly string[]).includes(id))
      throw new Error(`unknown harness "${id}"; choose from ${HARNESS_IDS.join(", ")}`);
  }
  return ids as HarnessId[];
}

/** Sets up the chosen harnesses and returns the lines to print. Dry run touches nothing. */
export function runSetup(ctx: Ctx, opts: SetupOptions): string[] {
  const ids = opts.harnesses && opts.harnesses.length > 0 ? opts.harnesses : detectAll(ctx);
  const lines: string[] = [];
  if (ids.length === 0)
    return [
      "No supported harness detected (claude, codex, antigravity, grok, opencode, copilot). Use --harness to pick one.",
    ];
  const needsShim = ids.some((id) => SHIM_HARNESSES.has(id));
  const shimText = shimScript(opts.nodePath ?? process.execPath, opts.cliPath);
  if (needsShim && readIfExists(ctx.shim) !== shimText) {
    lines.push(`${opts.dryRun ? "would write" : "wrote"} ${ctx.shim}`);
    if (!opts.dryRun) {
      fs.mkdirSync(path.dirname(ctx.shim), { recursive: true });
      fs.writeFileSync(ctx.shim, shimText, { mode: 0o755 });
      fs.chmodSync(ctx.shim, 0o755);
    }
  }
  for (const id of ids) {
    const plan = PLANNERS[id](ctx);
    lines.push(`${id}:`);
    if (plan.changes.length === 0 && SHIM_HARNESSES.has(id)) lines.push("  already set up, no changes");
    for (const c of plan.changes) {
      lines.push(`  ${opts.dryRun ? "would write" : "wrote"} ${c.file}`);
      if (!opts.dryRun) {
        applyChange(c);
        if (c.mcp) recordMcp(ctx.home, c.file, true);
      }
    }
    for (const n of plan.notes) lines.push(`  ${n}`);
    if (id === "antigravity" && !opts.dryRun && antigravityPluginInstalled(ctx)) recordAntigravity(ctx.home);
  }
  return lines;
}

/** Removes what setup wrote (user level and the current project), restoring the backed-up files. */
export function runSetupUninstall(ctx: Ctx): string[] {
  const changes: Change[] = [
    ...removeCodex(ctx),
    ...removeGrok(ctx),
    ...removeOpencode(ctx),
    ...removeCopilot(ctx),
  ];
  const lines: string[] = [];
  for (const c of changes) {
    applyChange({ ...c, before: undefined });
    dropBackupIfRestored(c.file);
    if (c.mcp) recordMcp(ctx.home, c.file, false);
    lines.push(`cleaned ${c.file}`);
  }
  return lines;
}
