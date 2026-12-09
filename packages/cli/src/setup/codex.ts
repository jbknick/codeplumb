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

export function removeCodex(ctx: Ctx): Plan["changes"] {
  return [false, true]
    .flatMap((project) => {
      const dir = codexDir(ctx, project);
      return [removeHooksFile(path.join(dir, "hooks.json")), removeTomlMcp(path.join(dir, "config.toml"))];
    })
    .filter((c) => c !== undefined);
}
