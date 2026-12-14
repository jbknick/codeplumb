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
  hasOurRaw,
  type Plan,
  readIfExists,
} from "./files.js";
import { grokFiles, planGrok, removeGrok } from "./grok.js";
import { opencodeConfigFile, opencodePluginFile, planOpencode, removeOpencode } from "./opencode.js";
import { plannedStateText, recordMcp, setupStateFile } from "./state.js";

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

/** Setup could not write some files; one line per file, and nothing was written for the ones before the check. */
export class SetupWriteError extends Error {
  constructor(readonly lines: string[]) {
    super(lines.join("\n"));
    this.name = "SetupWriteError";
  }
}

/** Why `file` cannot be created or replaced (permission, read-only folder), or undefined when it can. */
function unwritable(file: string): string | undefined {
  try {
    if (fs.existsSync(file)) {
      fs.accessSync(file, fs.constants.W_OK);
      fs.accessSync(path.dirname(file), fs.constants.W_OK | fs.constants.X_OK);
      return undefined;
    }
    let dir = path.dirname(file);
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return undefined;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return `${e.code ?? "error"}: ${e.message.split("\n")[0]}`;
  }
}

/** Sets up the chosen harnesses and returns the lines to print. Dry run touches nothing. */
export function runSetup(ctx: Ctx, opts: SetupOptions): string[] {
  const ids = opts.harnesses && opts.harnesses.length > 0 ? opts.harnesses : detectAll(ctx);
  const lines: string[] = [];
  if (ids.length === 0)
    return [
      "No supported harness detected (claude, codex, antigravity, grok, opencode, copilot). Use --harness to pick one.",
    ];
  // Project hooks call `codeplumb` from PATH, and nothing is written under HOME (the shim and state go with user scope).
  const needsShim = !ctx.project && ids.some((id) => SHIM_HARNESSES.has(id));
  const shimText = shimScript(opts.nodePath ?? process.execPath, opts.cliPath);
  const writeShim = needsShim && readIfExists(ctx.shim) !== shimText;
  // Plan every harness first: a malformed config stops setup before anything is written.
  const plans = ids.map((id) => ({ id, plan: PLANNERS[id](ctx) }));
  const changes = plans.flatMap((p) => p.plan.changes);
  const mcpFiles = changes.filter((c) => c.mcp).map((c) => c.file);
  const antigravity = !ctx.project && ids.includes("antigravity") && antigravityPluginInstalled(ctx);
  const recordsState = antigravity || mcpFiles.length > 0;
  // User scope keeps its state under HOME; `--project` keeps it in the project, never in HOME.
  const stateRoot = ctx.project ? ctx.cwd : ctx.home;
  const stateFile = setupStateFile(stateRoot);
  // The project's own record holds paths relative to the project, so it never carries a home path.
  const recorded = (files: string[]): string[] =>
    ctx.project ? files.map((f) => path.relative(ctx.cwd, f)) : files;
  const stateText = recordsState
    ? plannedStateText(stateRoot, { antigravity, mcpFiles: recorded(mcpFiles) })
    : undefined;
  const writeState = stateText !== undefined && readIfExists(stateFile) !== stateText;
  const verb = opts.dryRun ? "would write" : "wrote";
  if (!opts.dryRun) {
    const targets = [
      ...(writeShim ? [ctx.shim] : []),
      ...changes.map((c) => c.file),
      ...(writeState ? [stateFile] : []),
    ];
    const bad = targets.flatMap((f) => {
      const why = unwritable(f);
      return why === undefined ? [] : [`cannot write ${f} (${why})`];
    });
    if (bad.length > 0) throw new SetupWriteError(bad);
  }
  if (writeShim) {
    lines.push(`${verb} ${ctx.shim}`);
    if (!opts.dryRun) {
      fs.mkdirSync(path.dirname(ctx.shim), { recursive: true });
      fs.writeFileSync(ctx.shim, shimText, { mode: 0o755 });
      fs.chmodSync(ctx.shim, 0o755);
    }
  }
  const failed: string[] = [];
  const appliedMcp: string[] = [];
  for (const { id, plan } of plans) {
    lines.push(`${id}:`);
    if (plan.changes.length === 0 && SHIM_HARNESSES.has(id)) lines.push("  already set up, no changes");
    for (const c of plan.changes) {
      lines.push(`  ${verb} ${c.file}`);
      if (opts.dryRun) continue;
      try {
        applyChange(c);
        if (c.mcp) appliedMcp.push(c.file);
      } catch (err) {
        failed.push(
          `cannot write ${c.file} (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`,
        );
      }
    }
    for (const n of plan.notes) lines.push(`  ${n}`);
  }
  if (failed.length > 0) {
    // Remember the MCP entries that did get written, so uninstall can still remove them.
    if (!opts.dryRun && (antigravity || appliedMcp.length > 0)) {
      const partial = plannedStateText(stateRoot, { antigravity, mcpFiles: recorded(appliedMcp) });
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, partial);
    }
    throw new SetupWriteError(failed);
  }
  if (writeState) {
    lines.push(`state:`, `  ${verb} ${stateFile}`);
    if (!opts.dryRun) {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, stateText as string);
    }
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
    if (c.mcp) {
      recordMcp(ctx.home, c.file, false);
      recordMcp(ctx.cwd, path.relative(ctx.cwd, c.file), false);
    }
    lines.push(`cleaned ${c.file}`);
  }
  for (const f of setupFiles(ctx)) dropStaleBackup(f);
  const stillCalls = setupFiles(ctx).some((f) => hasOurRaw(readIfExists(f) ?? ""));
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
