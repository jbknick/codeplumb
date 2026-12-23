import fs from "node:fs";
import path from "node:path";
import type { Ctx, Plan } from "./files.js";

/*
 * Claude Code works through `plugin/`; setup writes nothing for it. `onFailure: "block"` on the Stop hook is not set:
 * https://code.claude.com/docs/en/hooks says it "has no effect on Stop, SubagentStop, TaskCompleted, and
 * TeammateIdle hooks".
 */
export const CLAUDE_INSTALL =
  "/plugin marketplace add jbknick/codeplumb, then /plugin install codeplumb@codeplumb";

/** The Stop command of the plugin's `hooks/hooks.json`, as it reads once Claude Code has filled in the plugin root. */
export const claudeStopCommand = (root: string): string => `"${root}/bin/codeplumb" hook stop`;

function mentionsPlugin(file: string): boolean {
  try {
    return fs.readFileSync(file, "utf8").includes('"codeplumb@');
  } catch {
    return false;
  }
}

export function claudePluginInstalled(ctx: Ctx): boolean {
  const dir = path.join(ctx.home, ".claude");
  return (
    mentionsPlugin(path.join(dir, "plugins", "installed_plugins.json")) ||
    mentionsPlugin(path.join(dir, "settings.json"))
  );
}

export function planClaude(ctx: Ctx): Plan {
  return {
    changes: [],
    notes: claudePluginInstalled(ctx)
      ? ["The CodePlumb plugin is installed; nothing to write."]
      : [`The CodePlumb plugin is not installed. In Claude Code run: ${CLAUDE_INSTALL}`],
  };
}
