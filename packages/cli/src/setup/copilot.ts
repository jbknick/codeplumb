/*
 * GitHub Copilot CLI hooks and MCP (docs checked 2026-12):
 * - Hooks, https://docs.github.com/en/copilot/reference/hooks-configuration: JSON files `.github/hooks/*.json`
 *   (repository) and `~/.copilot/hooks/*.json` (user; `$COPILOT_HOME/hooks/` when set), `{ "version": 1, "hooks": {
 *   "<event>": [{ type: "command", bash, powershell, command, cwd, env, timeoutSec }] } }`. Events are camelCase
 *   (`sessionStart`, `postToolUse`, `agentStop`; PascalCase switches the payload to snake_case). `timeoutSec` defaults
 *   to 30 and a timeout fails open, so every CodePlumb hook asks for 5 s and doctor warns when one runs longer.
 *   `agentStop` may answer `{ decision: "block", reason }`, which forces another turn with `reason` as the prompt
 *   (`stop_hook_active` is true on the continued turn; after 8 consecutive blocks the CLI ends the turn anyway).
 *   `sessionStart` and `postToolUse` may answer `{ additionalContext }`.
 * - MCP, https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers:
 *   `~/.copilot/mcp-config.json` `{ "mcpServers": { "<name>": { type, command, args, env, tools } } }`; project
 *   level `.github/mcp.json`. Never `.mcp.json`: Claude Code reads that file for project MCP and `type: "local"` is not a
 *   Claude type, so setup and uninstall leave it alone.
 * Not confirmed from the docs: the `postToolUse` tool names (no matcher is written, so every tool call runs the
 * hook, which passes at once for calls that edit no file) and whether `sessionId` is in every payload.
 */
import path from "node:path";
import {
  type Ctx,
  hookCommand,
  type McpJsonSpec,
  mergeFlatHooksFile,
  type Plan,
  planJsonMcp,
  removeFlatHooksFile,
  removeJsonMcp,
} from "./files.js";

/** A hook must finish well inside Copilot CLI's 30 s fail-open timeout. */
export const COPILOT_HOOK_SECONDS = 5;
export const COPILOT_SPEC: McpJsonSpec = {
  keyPath: ["mcpServers"],
  server: { type: "local", command: "npx", args: ["-y", "codeplumb", "mcp"], tools: ["*"] },
};

export const copilotHome = (ctx: Ctx): string => ctx.env.COPILOT_HOME || path.join(ctx.home, ".copilot");
export const copilotHooksFile = (ctx: Ctx, project: boolean): string =>
  project
    ? path.join(ctx.cwd, ".github", "hooks", "codeplumb.json")
    : path.join(copilotHome(ctx), "hooks", "codeplumb.json");
export const copilotMcpFile = (ctx: Ctx, project: boolean): string =>
  project ? path.join(ctx.cwd, ".github", "mcp.json") : path.join(copilotHome(ctx), "mcp-config.json");

const entry = (ctx: Ctx, name: string): Record<string, unknown> => {
  const command = hookCommand(ctx, name, "copilot");
  // `command` is the cross-platform field and `bash` the macOS/Linux one; both run the same shim. A project hook is a
  // POSIX shell snippet (`command -v`, `exec`), which would not run from the cross-platform field on Windows: `bash` only.
  return ctx.project
    ? { type: "command", bash: command, timeoutSec: COPILOT_HOOK_SECONDS }
    : { type: "command", bash: command, command, timeoutSec: COPILOT_HOOK_SECONDS };
};

export function planCopilot(ctx: Ctx): Plan {
  const hooks = mergeFlatHooksFile(copilotHooksFile(ctx, ctx.project), {
    sessionStart: [entry(ctx, "session-start")],
    postToolUse: [entry(ctx, "post-tool-use")],
    agentStop: [entry(ctx, "stop")],
  });
  const mcp = planJsonMcp(copilotMcpFile(ctx, ctx.project), COPILOT_SPEC);
  return {
    changes: [hooks, mcp].filter((c) => c !== undefined),
    notes: [
      ...(ctx.project
        ? ["Copilot CLI loads project MCP servers and hooks only after you trust the folder."]
        : []),
      `Each hook asks for a ${COPILOT_HOOK_SECONDS} s timeout; Copilot CLI's own 30 s timeout fails open.`,
    ],
  };
}

export function removeCopilot(ctx: Ctx): Plan["changes"] {
  return [false, true]
    .flatMap((project) => [
      removeFlatHooksFile(copilotHooksFile(ctx, project)),
      removeJsonMcp(copilotMcpFile(ctx, project), COPILOT_SPEC, ctx.home, ctx.cwd),
    ])
    .filter((c) => c !== undefined);
}
