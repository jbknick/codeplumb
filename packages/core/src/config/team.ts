import { CodePlumbError } from "../errors.js";
import { type CodePlumbConfig, isTeamServerUrl } from "./index.js";

/** What a command knows about the team server it talks to. Each field is absent when nothing sets it. */
export interface TeamSettings {
  server?: string;
  org?: string;
  /** `CODEPLUMB_TOKEN` only; a signed-in user's token is looked up by `resolveToken` in the credentials file. */
  token?: string;
  upload: { descriptions: boolean; working: boolean; counts: boolean };
}

/** Strips trailing slashes, so one server has one key in the credentials file and one base for every path. */
export function normalizeServer(server: string): string {
  const s = server.trim();
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

/** A non-empty environment value, or undefined. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

/**
 * The team settings for a command: `team` from the project config file, with `CODEPLUMB_SERVER`, `CODEPLUMB_ORG` and
 * `CODEPLUMB_TOKEN` each overriding the matching value (spec section 5). A pipeline therefore needs no `team` block.
 * Throws a `team_config` error for a `CODEPLUMB_SERVER` that is not an https URL (or http for localhost).
 */
export function resolveTeamSettings(
  config: CodePlumbConfig,
  env: NodeJS.ProcessEnv = process.env,
): TeamSettings {
  const fromEnv = envValue(env, "CODEPLUMB_SERVER");
  if (fromEnv !== undefined && !isTeamServerUrl(fromEnv)) {
    throw new CodePlumbError(
      "team_config",
      "CODEPLUMB_SERVER must be an https URL (http only for localhost and 127.0.0.1).",
    );
  }
  const server = fromEnv ?? config.team?.server;
  const org = envValue(env, "CODEPLUMB_ORG") ?? config.team?.org;
  const token = envValue(env, "CODEPLUMB_TOKEN");
  return {
    ...(server === undefined ? {} : { server: normalizeServer(server) }),
    ...(org === undefined ? {} : { org }),
    ...(token === undefined ? {} : { token }),
    upload: config.team?.upload ?? { descriptions: true, working: false, counts: false },
  };
}

/** The values of `CODEPLUMB_CROSS_REPO` that turn the lookup off (trimmed, any case). The Action keeps its own copy. */
export const CROSS_REPO_OFF_VALUES = ["off", "false", "no", "n", "0", "disable", "disabled", "none"] as const;
/** The values that leave it on, besides an unset or empty one. */
export const CROSS_REPO_ON_VALUES = ["on", "true", "yes", "y", "1", "enable", "enabled"] as const;

/**
 * What a `CODEPLUMB_CROSS_REPO` value says (trimmed, case-insensitive): `off` for one of `CROSS_REPO_OFF_VALUES`, `on`
 * for an unset or empty value or one of `CROSS_REPO_ON_VALUES`, and `unknown` for anything else (the lookup stays on,
 * and the commands say once that the value is not understood, without echoing it).
 */
export function crossRepoEnvSwitch(value: string | undefined): "on" | "off" | "unknown" {
  const v = (value ?? "").trim().toLowerCase();
  if ((CROSS_REPO_OFF_VALUES as readonly string[]).includes(v)) return "off";
  if (v === "" || (CROSS_REPO_ON_VALUES as readonly string[]).includes(v)) return "on";
  return "unknown";
}

/**
 * Whether the cross-repo lookup may run (`team.crossRepo`, spec section 11): on for a linked team unless the config
 * says `false` or `CODEPLUMB_CROSS_REPO` is one of the off spellings (`crossRepoEnvSwitch`; a workflow can set it on
 * the Action's step).
 */
export function teamCrossRepoOn(config: CodePlumbConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  if (crossRepoEnvSwitch(env.CODEPLUMB_CROSS_REPO) === "off") return false;
  return config.team?.crossRepo !== false;
}

/**
 * Whether the MCP tool `codeplumb_origin_upload` may send a report (`team.originUpload`, spec section 5): on unless the
 * config says `false`. The CLI's `origin --upload` and the Action's upload step do not read it.
 */
export function teamOriginUploadOn(config: CodePlumbConfig): boolean {
  return config.team?.originUpload !== false;
}

/** What `codeplumb team status` prints when no team is linked; the bug-origin upload says the same. */
export const NOT_LINKED_LINE = "Not linked. Run codeplumb team link --server <url> --org <slug>.";

/** The one stderr line of `codeplumb changes` and `codeplumb team cross-repo` for a value that is not on or off. */
export const CROSS_REPO_UNKNOWN_LINE =
  "CODEPLUMB_CROSS_REPO has a value that is not on or off; the lookup stays on.";

/**
 * Whether this machine may send its monthly local counts (`team.counts`, spec section 5). True only when a config
 * file of this machine sets it; the environment and the command line never do. Takes no `env` on purpose.
 */
export function teamCountsOn(config: CodePlumbConfig): boolean {
  return config.team?.counts === true;
}

/**
 * Whether a `main` upload may carry the uses of each forbid rule (`team.upload.counts`, spec section 20). True only
 * when a config file of this machine sets it; the environment never does. Takes no `env` on purpose. `codeplumb upload
 * --rule-uses` asks for them for that one upload without reading this.
 */
export function teamUploadCountsOn(config: CodePlumbConfig): boolean {
  return config.team?.upload?.counts === true;
}
