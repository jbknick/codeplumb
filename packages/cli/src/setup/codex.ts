/*
 * Codex CLI hooks and MCP (docs checked 2026-12):
 * - https://developers.openai.com/codex/hooks (now https://learn.chatgpt.com/docs/hooks)
 *   User hooks: `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`); project hooks: `.codex/hooks.json`, loaded only
 *   from trusted project layers. Events `SessionStart`, `PostToolUse`, `Stop`; `matcher` is a regex and Stop ignores it;
 *   `timeout` is in seconds. Non-managed hooks must be reviewed and trusted (`/hooks`), trust is tied to the hook's
 *   hash, so new or changed hooks are skipped until reviewed. Declaring the same hooks in `hooks.json` and
 *   `config.toml` of one layer warns, so only `hooks.json` is written.
 * - MCP: `[mcp_servers.<name>]` in `~/.codex/config.toml` (project: `.codex/config.toml`), written as a delimited block.
 */
import path from "node:path";
import {
  type Ctx,
  type HookEntry,
  hookCommand,
  mergeHooksFile,
  type Plan,
  planTomlMcp,
  removeHooksFile,
  removeTomlMcp,
} from "./files.js";

const handler = (ctx: Ctx, name: string, timeout: number): HookEntry["hooks"] => [
  { type: "command", command: hookCommand(ctx.shim, name, "codex"), timeout },
];

export function codexDir(ctx: Ctx, project: boolean): string {
  return project ? path.join(ctx.cwd, ".codex") : (ctx.env.CODEX_HOME ?? path.join(ctx.home, ".codex"));
}

export function planCodex(ctx: Ctx): Plan {
  const dir = codexDir(ctx, ctx.project);
  const hooks = mergeHooksFile(path.join(dir, "hooks.json"), {
    SessionStart: { hooks: handler(ctx, "session-start", 30) },
    PostToolUse: { matcher: "^(apply_patch|Edit|Write)$", hooks: handler(ctx, "post-tool-use", 5) },
    Stop: { hooks: handler(ctx, "stop", 5) },
  });
  const mcp = planTomlMcp(path.join(dir, "config.toml"));
  return {
    changes: [hooks, mcp].filter((c) => c !== undefined),
    notes: [
      "Codex skips new or changed hooks until you trust them again: start Codex and run /hooks to review and trust the CodePlumb hooks.",
    ],
  };
}

/**
 * Drops the `[hooks.state."<hooksFile>..."]` tables Codex wrote when the user trusted our hooks. A table runs from
 * its header to the next header; one pass over the lines, so it always makes progress.
 */
export function stripCodexTrust(text: string, hooksFile: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of text.split("\n")) {
    const t = line.trimStart();
    if (t.startsWith("[")) skipping = t.startsWith("[hooks.state.") && t.includes(hooksFile);
    if (!skipping) out.push(line);
  }
  return out.join("\n");
}

/** Every file under a Codex dir that uninstall edits. */
export function codexFiles(ctx: Ctx): string[] {
  return [false, true].flatMap((project) => {
    const dir = codexDir(ctx, project);
    return [path.join(dir, "hooks.json"), path.join(dir, "config.toml")];
  });
}

export function removeCodex(ctx: Ctx): Plan["changes"] {
  return [false, true]
    .flatMap((project) => {
      const dir = codexDir(ctx, project);
      const hooksFile = path.join(dir, "hooks.json");
      return [
        removeHooksFile(hooksFile),
        removeTomlMcp(path.join(dir, "config.toml"), (t) => stripCodexTrust(t, hooksFile)),
      ];
    })
    .filter((c) => c !== undefined);
}
