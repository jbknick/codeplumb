// Kept free of other imports: dist/bootstrap.js and the MCP loader bundle it before any dependency is installed.
import path from "node:path";

/**
 * The plugin data dir Claude Code assigns, derived from `CLAUDE_PLUGIN_ROOT` when `CLAUDE_PLUGIN_DATA` is not in the
 * environment (Bash tool commands never get it, spec section 4). An installed plugin lives at
 * `<claude home>/plugins/cache/<marketplace>/<plugin>/<version>` and its data dir is
 * `<claude home>/plugins/data/<plugin>-<marketplace>` with every character other than a letter, digit, `_` or `-`
 * replaced by `-`. Returns `undefined` for any other layout (for example `--plugin-dir`).
 */
export function pluginDataFromRoot(pluginRoot: string): string | undefined {
  const parts = path.resolve(pluginRoot).split(path.sep);
  const n = parts.length;
  if (n < 5 || parts[n - 4] !== "cache" || parts[n - 5] !== "plugins") return undefined;
  const id = `${parts[n - 2]}-${parts[n - 3]}`.replace(/[^A-Za-z0-9_-]/g, "-");
  return path.join(parts.slice(0, n - 4).join(path.sep) || path.sep, "data", id);
}
