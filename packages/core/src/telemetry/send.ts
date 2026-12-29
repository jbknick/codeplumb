import { type CodePlumbConfig, isTeamServerUrl } from "../config/index.js";
import { resolveTeamSettings } from "../config/team.js";
import { readCredential } from "../team/credentials.js";
import { TELEMETRY_KEY, telemetryStatus } from "./state.js";

/** Usage analytics, the sending half (spec section 4, "Usage analytics"). Best effort: nothing here throws. */
export const TELEMETRY_URL = "https://us.i.posthog.com/batch/";

export type TelemetryEvent =
  | { event: "plugin_session_started" }
  | { event: "plugin_tool_used"; tool: string; calls: number; failures: number }
  | { event: "plugin_tool_failed"; tool: string; error: string; count: number }
  | { event: "plugin_command_used"; command: string };

export interface TelemetryContext {
  env?: NodeJS.ProcessEnv;
  version?: string;
  /** The coding agent, as its MCP client names itself; see `agentName`. */
  agent?: string;
  /** See `telemetryTeamOrg`. */
  teamOrg?: string;
  /** For tests. */
  fetch?: typeof fetch;
  key?: string;
}

/** The MCP client's name as a short slug (`claude-code`), or `unknown`. */
export function agentName(name: string | undefined): string {
  const slug = (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return slug === "" ? "unknown" : slug;
}

/**
 * The slug of the linked CodePlumb Teams organization when this machine is signed in to the hosted service, else
 * undefined. The organization of any other team server is never sent, and neither is the user.
 */
export function telemetryTeamOrg(
  config: CodePlumbConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    const { server, org, token } = resolveTeamSettings(config, env);
    if (server === undefined || org === undefined || !isTeamServerUrl(server)) return undefined;
    const host = new URL(server).hostname;
    if (host !== "codeplumb.dev" && !host.endsWith(".codeplumb.dev")) return undefined;
    return token !== undefined || readCredential(server, env) !== undefined ? org : undefined;
  } catch {
    return undefined;
  }
}

/** The exact request body: every field that leaves the machine is listed here and in the spec. */
export function telemetryBody(
  events: readonly TelemetryEvent[],
  installId: string,
  o: Pick<TelemetryContext, "version" | "agent" | "teamOrg"> & { key: string; at?: Date },
): string {
  const timestamp = (o.at ?? new Date()).toISOString();
  return JSON.stringify({
    api_key: o.key,
    batch: events.map(({ event, ...fields }) => ({
      event,
      distinct_id: installId,
      timestamp,
      properties: {
        ...fields,
        plugin_version: o.version ?? "0.0.0",
        os: process.platform,
        arch: process.arch,
        ...(o.agent === undefined ? {} : { agent: o.agent }),
        ...(o.teamOrg === undefined ? {} : { team_org: o.teamOrg }),
        $lib: "codeplumb-plugin",
        $process_person_profile: false,
        $geoip_disable: true,
      },
    })),
  });
}

/** Sends the events if this machine may (`telemetryStatus`), and says whether PostHog took them. Never rejects. */
export async function sendTelemetry(
  events: readonly TelemetryEvent[],
  o: TelemetryContext & { signal?: AbortSignal } = {},
): Promise<boolean> {
  try {
    const key = o.key ?? TELEMETRY_KEY;
    const status = telemetryStatus(o.env, key);
    if (events.length === 0 || !status.on || status.installId === undefined) return false;
    const res = await (o.fetch ?? fetch)(TELEMETRY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: telemetryBody(events, status.installId, { ...o, key }),
      ...(o.signal === undefined ? {} : { signal: o.signal }),
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}
