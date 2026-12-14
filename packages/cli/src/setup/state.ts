import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readIfExists } from "./files.js";

/** What setup remembers in `~/.codeplumb/setup.json` so `codeplumb doctor` can spot later changes. */
export interface SetupState {
  antigravity?: { file: string; sha256: string };
  /** JSON configs where setup itself added the `codeplumb` MCP entry; uninstall removes only those. */
  mcp?: string[];
}

export const setupStateFile = (home: string): string => path.join(home, ".codeplumb", "setup.json");

/** The Antigravity config setup fingerprints: the file that registers the plugin. */
export const antigravityConfigFile = (home: string): string =>
  path.join(home, ".gemini", "config", "plugins.json");

/** sha256 of the file's bytes; of the empty string when it does not exist. */
export function fingerprint(file: string): string {
  return crypto
    .createHash("sha256")
    .update(readIfExists(file) ?? "")
    .digest("hex");
}

export function readSetupState(home: string): SetupState {
  try {
    const v = JSON.parse(fs.readFileSync(setupStateFile(home), "utf8")) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as SetupState) : {};
  } catch {
    return {};
  }
}

export function recordAntigravity(home: string): void {
  const file = antigravityConfigFile(home);
  const state: SetupState = { ...readSetupState(home), antigravity: { file, sha256: fingerprint(file) } };
  fs.mkdirSync(path.dirname(setupStateFile(home)), { recursive: true });
  fs.writeFileSync(setupStateFile(home), `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * The text `setup.json` holds once setup has recorded what it did: the Antigravity fingerprint (when the plugin is
 * registered) and the JSON configs where it added the MCP entry. Pure, so a dry run can say whether the file changes.
 */
export function plannedStateText(home: string, rec: { antigravity: boolean; mcpFiles: string[] }): string {
  const { mcp: oldMcp, ...others } = readSetupState(home);
  const file = antigravityConfigFile(home);
  const withAg: SetupState = rec.antigravity
    ? { ...others, antigravity: { file, sha256: fingerprint(file) } }
    : others;
  const mcp = [...new Set([...(oldMcp ?? []), ...rec.mcpFiles])];
  return `${JSON.stringify(mcp.length > 0 ? { ...withAg, mcp } : withAg, null, 2)}\n`;
}

function writeState(home: string, state: SetupState): void {
  fs.mkdirSync(path.dirname(setupStateFile(home)), { recursive: true });
  fs.writeFileSync(setupStateFile(home), `${JSON.stringify(state, null, 2)}\n`);
}

/** Recorded under HOME (user level) or, for `setup --project`, under the project's own `.codeplumb/setup.json`. */
export const isRecordedMcp = (home: string, file: string, cwd?: string): boolean =>
  readSetupState(home).mcp?.includes(file) === true ||
  (cwd !== undefined && readSetupState(cwd).mcp?.includes(path.relative(cwd, file)) === true);

/** Remembers (or forgets) that setup added the MCP entry in `file`. */
export function recordMcp(home: string, file: string, on: boolean): void {
  const state = readSetupState(home);
  const rest = (state.mcp ?? []).filter((f) => f !== file);
  const mcp = on ? [...rest, file] : rest;
  if (!on && mcp.length === (state.mcp ?? []).length) return;
  const { mcp: _old, ...others } = state;
  const next = mcp.length > 0 ? { ...others, mcp } : others;
  // Do not leave an empty state file behind once uninstall has forgotten everything.
  if (Object.keys(next).length === 0) fs.rmSync(setupStateFile(home), { force: true });
  else writeState(home, next);
}
