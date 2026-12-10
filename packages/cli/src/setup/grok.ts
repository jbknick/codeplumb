/*
 * Grok Build hooks and MCP (docs checked 2026-12):
 * - Terminal UI, https://docs.x.ai/build/features/hooks (now https://docs.grok.com/build/features/hooks)
 *   Hooks: `~/.grok/hooks/*.json` and `<project>/.grok/hooks/*.json`; PascalCase events; entries `{ matcher, hooks: [{
 *   type, command, timeout }] }`; stdin is camelCase (`sessionId`, `hookEventName`, `toolName`, `toolInput`). The page
 *   says `failClosed` applies only to PreToolUse and UserPromptSubmit (ignored and logged elsewhere) and documents no
 *   `loop_limit`, so neither is written here. Project hooks need `/hooks-trust` or `--trust`.
 * - Agents Window, https://docs.grok.com/build/agents-window/hooks
 *   Hooks: `~/.cursor/hooks.json` and `<project>/.cursor/hooks.json` (the page lists no `~/.grok` path), `version: 1`,
 *   camelCase events, flat entries `{ command, matcher, timeout, failClosed, loop_limit }`; `loop_limit` is for stop
 *   only (default 5). Both `failClosed: true` and `loop_limit: 2` are written there.
 *   Matcher is a regex (docs.grok.com/build/agents-window/hooks lists Shell, Read, Write, Grep, Delete, Task,
 *   MCP:<tool>; /build/features/hooks: Claude names such as Edit map to Grok's), so one pipe alternation fits both.
 * - MCP, https://docs.grok.com/build/features/mcp-servers: `[mcp_servers.<name>]` in `~/.grok/config.toml`
 *   (project: `.grok/config.toml`), written as a delimited block.
 */
import path from "node:path";
import {
  type Ctx,
  type FlatHooks,
  type HookEntry,
  hookCommand,
  mergeFlatHooksFile,
  mergeHooksFile,
  type Plan,
  planTomlMcp,
  removeFlatHooksFile,
  removeHooksFile,
  removeTomlMcp,
} from "./files.js";

/** Same matcher in both files: a regex on the tool name; Write is Agents Window's edit tool, the others Terminal UI's. */
const EDIT_MATCHER = "Write|Edit|MultiEdit";

const handler = (ctx: Ctx, name: string, timeout: number): HookEntry["hooks"] => [
  { type: "command", command: hookCommand(ctx.shim, name, "grok"), timeout },
];

const grokDir = (ctx: Ctx, project: boolean): string => path.join(project ? ctx.cwd : ctx.home, ".grok");
const cursorHooks = (ctx: Ctx, project: boolean): string =>
  path.join(project ? ctx.cwd : ctx.home, ".cursor", "hooks.json");

export function planGrok(ctx: Ctx): Plan {
  const flat = (
    name: string,
    timeout: number,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    command: hookCommand(ctx.shim, name, "grok"),
    timeout,
    failClosed: true,
    ...extra,
  });
  const agents: FlatHooks = {
    sessionStart: [flat("session-start", 30)],
    postToolUse: [flat("post-tool-use", 5, { matcher: EDIT_MATCHER })],
    stop: [flat("stop", 5, { loop_limit: 2 })],
  };
  const tui: Record<string, HookEntry> = {
    SessionStart: { hooks: handler(ctx, "session-start", 30) },
    PostToolUse: { matcher: EDIT_MATCHER, hooks: handler(ctx, "post-tool-use", 5) },
    Stop: { hooks: handler(ctx, "stop", 5) },
  };
  const changes = [
    mergeHooksFile(path.join(grokDir(ctx, ctx.project), "hooks", "codeplumb.json"), tui),
    mergeFlatHooksFile(cursorHooks(ctx, ctx.project), agents),
    planTomlMcp(path.join(grokDir(ctx, ctx.project), "config.toml")),
  ].filter((c) => c !== undefined);
  return {
    changes,
    notes: [
      ...(ctx.project
        ? ["Trust the project hooks in Grok Build with /hooks-trust or the --trust launch flag."]
        : []),
      "Grok Build's Terminal UI documents no way for a Stop hook to continue the agent, so the end-of-turn check cannot re-prompt there; the Agents Window can (followup_message, at most 2 times).",
      "The Agents Window reads ~/.cursor/hooks.json; Cursor reads it too and will run the same hooks.",
    ],
  };
}

export function removeGrok(ctx: Ctx): Plan["changes"] {
  return [false, true]
    .flatMap((project) => [
      removeHooksFile(path.join(grokDir(ctx, project), "hooks", "codeplumb.json")),
      removeFlatHooksFile(cursorHooks(ctx, project)),
      removeTomlMcp(path.join(grokDir(ctx, project), "config.toml")),
    ])
    .filter((c) => c !== undefined);
}

/** Every file uninstall edits for Grok Build. */
export function grokFiles(ctx: Ctx): string[] {
  return [false, true].flatMap((project) => [
    path.join(grokDir(ctx, project), "hooks", "codeplumb.json"),
    cursorHooks(ctx, project),
    path.join(grokDir(ctx, project), "config.toml"),
  ]);
}
