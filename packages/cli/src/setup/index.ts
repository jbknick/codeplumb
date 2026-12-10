import fs from "node:fs";
import path from "node:path";
import { shimScript } from "../hooks/install.js";
import { antigravityPluginInstalled, planAntigravity } from "./antigravity.js";
import { planClaude } from "./claude.js";
import { codexFiles, planCodex, removeCodex } from "./codex.js";
import { copilotHooksFile, copilotMcpFile, planCopilot, removeCopilot } from "./copilot.js";
import { detectAll, HARNESS_IDS, type HarnessId } from "./detect.js";
import {
  applyChange,
  type Change,
  type Ctx,
  dropBackup,
  dropStaleBackup,
  type Plan,
  readIfExists,
} from "./files.js";
import { grokFiles, planGrok, removeGrok } from "./grok.js";
import { opencodeConfigFile, opencodePluginFile, planOpencode, removeOpencode } from "./opencode.js";
import { recordAntigravity, recordMcp, setupStateFile } from "./state.js";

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

const removalChanges = (ctx: Ctx): Change[] => [
  ...removeCodex(ctx),
  ...removeGrok(ctx),
  ...removeOpencode(ctx),
  ...removeCopilot(ctx),
];

/** Every file a harness setup edits, user level and project. */
function setupFiles(ctx: Ctx): string[] {
  return [
    ...codexFiles(ctx),
    ...grokFiles(ctx),
    ...[false, true].flatMap((p) => [
      opencodePluginFile(ctx, p),
      opencodeConfigFile(ctx, p),
      copilotHooksFile(ctx, p),
      copilotMcpFile(ctx, p),
    ]),
  ];
}

/**
 * Removes what setup wrote (user level and the current project) and every backup of it. A backup is deleted
 * whatever its bytes, since the file may have changed since (never restored over the user's edits). Once no harness
 * is left set up, the shim and `setup.json` go too.
 */
export function runSetupUninstall(ctx: Ctx): string[] {
  const lines: string[] = [];
  for (const c of removalChanges(ctx)) {
    applyChange({ ...c, before: undefined });
    dropBackup(c.file);
    if (c.mcp) recordMcp(ctx.home, c.file, false);
    lines.push(`cleaned ${c.file}`);
  }
  for (const f of setupFiles(ctx)) dropStaleBackup(f);
  const stillCalls = setupFiles(ctx).some((f) => readIfExists(f)?.includes(".codeplumb/bin/codeplumb"));
  if (removalChanges(ctx).length === 0 && !stillCalls) {
    for (const f of [ctx.shim, setupStateFile(ctx.home)]) {
      if (fs.existsSync(f)) {
        fs.rmSync(f, { force: true });
        lines.push(`removed ${f}`);
      }
    }
  }
  return lines;
}
