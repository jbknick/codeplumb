/*
 * OpenCode plugin and MCP (docs checked 2026-12). OpenCode has no hook config file: hooks are JavaScript plugins, so
 * setup writes one small plugin that shells out to `"<shim>" hook <name> --host opencode`.
 * - Plugins (V1 API), https://opencode.ai/v1/docs/plugins/: `.opencode/plugins/*.js` (project) and
 *   `~/.config/opencode/plugins/*.js` (global) load at startup; a plugin exports an async function that receives
 *   `{ project, client, $, directory, worktree }` and returns hooks; the `event` hook gets `{ event }` with
 *   `session.created`, `file.edited`, `session.idle` (and `tool.execute.before/after`, ...).
 * - Config, https://opencode.ai/v1/docs/config/ and https://opencode.ai/docs/config/: `~/.config/opencode/opencode.json(c)`
 *   (global) and `opencode.json(c)` in the project root.
 * - MCP, https://opencode.ai/v1/docs/mcp-servers/: `mcp.<name> = { type: "local", command: [...], enabled }`. The
 *   OpenCode 2 docs (https://opencode.ai/docs/mcp-servers/, https://opencode.ai/docs/migrate-v1/) say V2 keeps reading
 *   the V1 config shape but does not run V1 plugins, so doctor warns when the installed OpenCode is version 2 or later.
 * Not confirmed from the docs: the `session.created`/`file.edited`/`session.idle` payload fields and the
 * `client.session.prompt` call (`path.id`, `body.parts`, `body.noReply`) come from the V1 SDK types, not the pages above.
 */
import fs from "node:fs";
import path from "node:path";
import {
  BACKUP_SUFFIX,
  type Change,
  type Ctx,
  type McpJsonSpec,
  MISSING_NOTE,
  type Plan,
  planJsonMcp,
  readIfExists,
  removeJsonMcp,
} from "./files.js";

/** Marks the plugin file as ours; uninstall removes only files that carry it. */
export const OPENCODE_MARKER = "// codeplumb-managed:";
export const OPENCODE_SPEC: McpJsonSpec = {
  keyPath: ["mcp"],
  server: { type: "local", command: ["npx", "-y", "codeplumb", "mcp"], enabled: true },
  seed: { $schema: "https://opencode.ai/config.json" },
};
/** OpenCode event the plugin maps each CodePlumb hook to. */
export const OPENCODE_EVENTS = {
  "session-start": "session.created",
  "post-tool-use": "file.edited",
  stop: "session.idle",
} as const;

export const opencodeConfigDir = (ctx: Ctx, project: boolean): string =>
  project
    ? path.join(ctx.cwd, ".opencode")
    : path.join(ctx.env.XDG_CONFIG_HOME || path.join(ctx.home, ".config"), "opencode");
export const opencodePluginFile = (ctx: Ctx, project: boolean): string =>
  path.join(opencodeConfigDir(ctx, project), "plugins", "codeplumb.js");
/** `opencode.json` of the user (global) or of the project root. */
export const opencodeConfigFile = (ctx: Ctx, project: boolean): string =>
  project ? path.join(ctx.cwd, "opencode.json") : path.join(opencodeConfigDir(ctx, false), "opencode.json");

/** The program the plugin calls: a project plugin looks `codeplumb` up on PATH and holds no home path. */
export const opencodeProgram = (shim: string, project: boolean): string => (project ? "codeplumb" : shim);

/** The plugin source. Each hook runs with a 5 s cap and any failure is swallowed, so it can never block OpenCode. */
export function pluginSource(shim: string, project = false): string {
  return `${OPENCODE_MARKER} written by \`codeplumb setup --harness opencode\`; setup regenerates it and \`codeplumb uninstall\` removes it.
// OpenCode plugin API: https://opencode.ai/v1/docs/plugins/
import { spawnSync } from "node:child_process";

const SHIM = ${JSON.stringify(opencodeProgram(shim, project))};
let noted = false;

function call(name, payload) {
  try {
    const r = spawnSync(SHIM, ["hook", name, "--host", "opencode"], {
      input: JSON.stringify({ host: "opencode", ...payload }),
      cwd: payload.cwd,
      encoding: "utf8",
      timeout: 5000,
    });
${
  project
    ? `    if (r.error && r.error.code === "ENOENT") {
      if (!noted) console.error(${JSON.stringify(MISSING_NOTE)});
      noted = true;
      return {};
    }
`
    : ""
}    return r.status === 0 && r.stdout ? JSON.parse(r.stdout) : {};
  } catch {
    return {};
  }
}

export const CodePlumb = async ({ client, directory }) => {
  let current;
  const followed = new Set();
  const send = (id, text, reply) =>
    client.session.prompt({ path: { id }, body: { noReply: !reply, parts: [{ type: "text", text }] } });
  return {
    "tool.execute.before": async (input) => {
      if (input && typeof input.sessionID === "string") current = input.sessionID;
    },
    event: async ({ event }) => {
      try {
        const p = event.properties ?? {};
        if (event.type === "${OPENCODE_EVENTS["session-start"]}") {
          current = p.info?.id ?? current;
          const out = call("session-start", { cwd: directory, sessionId: current });
          if (out.additional_context && current) await send(current, out.additional_context, false);
        } else if (event.type === "${OPENCODE_EVENTS["post-tool-use"]}") {
          if (typeof p.file === "string")
            call("post-tool-use", { cwd: directory, sessionId: current, filePath: p.file });
        } else if (event.type === "${OPENCODE_EVENTS.stop}") {
          const id = p.sessionID ?? current;
          if (!id) return;
          const out = call("stop", { cwd: directory, sessionId: id, continuationActive: followed.delete(id) });
          if (out.followup_message) {
            followed.add(id);
            await send(id, out.followup_message, true);
          }
        }
      } catch {
        // a hook failure never reaches the agent
      }
    },
  };
};
`;
}

const isOurPlugin = (text: string | undefined): boolean => text?.startsWith(OPENCODE_MARKER) === true;

export function planOpencode(ctx: Ctx): Plan {
  const notes: string[] = [];
  const changes: Change[] = [];
  const plugin = opencodePluginFile(ctx, ctx.project);
  const before = readIfExists(plugin);
  const text = pluginSource(ctx.shim, ctx.project);
  if (before !== undefined && !isOurPlugin(before)) {
    notes.push(`${plugin} exists and is not CodePlumb's; left alone, so the OpenCode hooks are not set up.`);
  } else if (before !== text) {
    // Our own earlier copy is replaced without a backup: there is nothing of the user's to keep.
    changes.push({ file: plugin, before: undefined, after: text });
  }
  const config = opencodeConfigFile(ctx, ctx.project);
  const jsonc = `${config}c`;
  if (readIfExists(config) === undefined && fs.existsSync(jsonc)) {
    notes.push(
      `${jsonc} exists; add the MCP server by hand: "mcp": { "codeplumb": { "type": "local", "command": ["npx", "-y", "codeplumb", "mcp"] } }`,
    );
  } else {
    const mcp = planJsonMcp(config, OPENCODE_SPEC);
    if (mcp) changes.push(mcp);
  }
  notes.push(
    "OpenCode loads plugins at startup: restart it. OpenCode 2 does not run V1 plugins, so the hooks need OpenCode 1.",
  );
  return { changes, notes };
}

export function removeOpencode(ctx: Ctx): Plan["changes"] {
  return [false, true]
    .flatMap((project) => {
      const plugin = opencodePluginFile(ctx, project);
      const text = readIfExists(plugin);
      const removePlugin: Change[] = isOurPlugin(text)
        ? [{ file: plugin, before: text, after: undefined }]
        : [];
      if (isOurPlugin(text)) fs.rmSync(plugin + BACKUP_SUFFIX, { force: true });
      return [
        ...removePlugin,
        removeJsonMcp(opencodeConfigFile(ctx, project), OPENCODE_SPEC, ctx.home, ctx.cwd),
      ];
    })
    .filter((c) => c !== undefined);
}
