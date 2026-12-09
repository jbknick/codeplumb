import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readIfExists } from "./files.js";

/** What setup remembers in `~/.codeplumb/setup.json` so `codeplumb doctor` can spot later changes. */
export interface SetupState {
  antigravity?: { file: string; sha256: string };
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
