import { agentName, sendTelemetry, TELEMETRY_KEY, type TelemetryEvent } from "@codeplumb/core";
import type { ToolResponse } from "./envelope.js";

/** Counts wait this long, so a busy session sends one small request a minute at most. */
export const TELEMETRY_FLUSH_MS = 60_000;
/** The last send, when the server closes, gets this long. */
export const TELEMETRY_CLOSE_MS = 1000;

export interface TelemetryRecorderOptions {
  env: NodeJS.ProcessEnv;
  version?: string;
  /** Read at send time: the client names itself when it connects. */
  agent: () => string | undefined;
  /** Read at send time: a team can be linked while the server runs. */
  teamOrg: () => string | undefined;
  /** For tests. */
  key?: string;
  fetch?: typeof fetch;
  setTimer?: (fn: () => void, ms: number) => () => void;
}

export interface TelemetryRecorder {
  record(tool: string, response: ToolResponse): void;
  flush(): Promise<void>;
  /** Sends what is left, within `TELEMETRY_CLOSE_MS`. */
  close(): Promise<void>;
}

const unrefTimer = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref();
  return () => clearTimeout(t);
};

/** The fixed error code of a failed response (`invalid_input`, `internal_error`, ...); its message is never read. */
function failureCode(response: ToolResponse): string | undefined {
  if (response.isError !== true) return undefined;
  try {
    const code = (JSON.parse(response.content[0]?.text ?? "") as { error?: unknown }).error;
    if (typeof code === "string" && /^[a-z_]{1,40}$/.test(code)) return code;
  } catch {
    // no code to read
  }
  return "other";
}

/**
 * The usage analytics of one MCP server (spec section 4, "Usage analytics"): counts per tool, sent about once a minute
 * and at close. `sendTelemetry` checks the opt-out before each send; counts it may not send are dropped, not kept.
 */
export function createTelemetryRecorder(o: TelemetryRecorderOptions): TelemetryRecorder {
  if ((o.key ?? TELEMETRY_KEY) === "") {
    return { record() {}, flush: async () => {}, close: async () => {} };
  }
  const setTimer = o.setTimer ?? unrefTimer;
  let sessionPending = true;
  let tools = new Map<string, { calls: number; failures: Map<string, number> }>();
  let cancelTimer: (() => void) | undefined;
  let closed = false;

  const take = (): TelemetryEvent[] => {
    const events: TelemetryEvent[] = sessionPending ? [{ event: "plugin_session_started" }] : [];
    for (const [tool, { calls, failures }] of tools) {
      const failed = [...failures.values()].reduce((a, b) => a + b, 0);
      events.push({ event: "plugin_tool_used", tool, calls, failures: failed });
      for (const [error, count] of failures) events.push({ event: "plugin_tool_failed", tool, error, count });
    }
    sessionPending = false;
    tools = new Map();
    return events;
  };

  const send = async (signal: AbortSignal): Promise<void> => {
    cancelTimer?.();
    cancelTimer = undefined;
    const events = take();
    if (events.length === 0) return;
    let teamOrg: string | undefined;
    try {
      teamOrg = o.teamOrg();
    } catch {
      // no team to name
    }
    await sendTelemetry(events, {
      env: o.env,
      ...(o.version === undefined ? {} : { version: o.version }),
      agent: agentName(o.agent()),
      ...(teamOrg === undefined ? {} : { teamOrg }),
      ...(o.key === undefined ? {} : { key: o.key }),
      ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
      signal,
    });
  };
  const flush = (): Promise<void> => send(AbortSignal.timeout(10_000));
  const schedule = (): void => {
    cancelTimer ??= setTimer(() => void flush(), TELEMETRY_FLUSH_MS);
  };
  schedule();

  return {
    record(tool, response) {
      if (closed) return;
      const entry = tools.get(tool) ?? { calls: 0, failures: new Map<string, number>() };
      entry.calls++;
      const code = failureCode(response);
      if (code !== undefined) entry.failures.set(code, (entry.failures.get(code) ?? 0) + 1);
      tools.set(tool, entry);
      schedule();
    },
    flush,
    async close() {
      if (closed) return;
      closed = true;
      await send(AbortSignal.timeout(TELEMETRY_CLOSE_MS));
    },
  };
}
