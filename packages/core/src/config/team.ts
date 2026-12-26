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

/**
 * Whether the cross-repo lookup may run (`team.crossRepo`, spec section 11): on for a linked team unless the config
 * says `false` or `CODEPLUMB_CROSS_REPO` is `off`, `false`, `no` or `0` (a workflow can set it on the Action's step).
 */
export function teamCrossRepoOn(config: CodePlumbConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(off|false|no|0)$/i.test((env.CODEPLUMB_CROSS_REPO ?? "").trim())) return false;
  return config.team?.crossRepo !== false;
}

/**
 * Whether this machine may send its monthly local counts (`team.counts`, spec section 5). True only when a config
 * file of this machine sets it; the environment and the command line never do. Takes no `env` on purpose.
 */
export function teamCountsOn(config: CodePlumbConfig): boolean {
  return config.team?.counts === true;
}

/**
 * Whether a `main` upload may carry the uses of each forbid rule (`team.upload.counts`, spec section 20). True only
 * when a config file of this machine sets it; the environment and the command line never do. Takes no `env` on purpose.
 */
export function teamUploadCountsOn(config: CodePlumbConfig): boolean {
  return config.team?.upload?.counts === true;
}
