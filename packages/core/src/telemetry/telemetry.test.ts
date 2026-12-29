import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../config/index.js";
import { writeCredential } from "../team/credentials.js";
import { agentName, sendTelemetry, TELEMETRY_URL, telemetryTeamOrg } from "./send.js";
import {
  markTelemetryNotice,
  readTelemetryState,
  setTelemetry,
  TELEMETRY_KEY,
  telemetryPath,
  telemetryStatus,
} from "./state.js";

const KEY = "phc_test";
let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-telemetry-"));
  env = { HOME: home };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const okFetch = () => vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));

describe("telemetryStatus", () => {
  it("has no key when run from source", () => {
    expect(TELEMETRY_KEY).toBe("");
    setTelemetry(true, env);
    expect(telemetryStatus(env)).toMatchObject({ on: false, reason: "no_key", ask: false });
  });

  it("is off until the notice was shown, then on, and keeps asking until there is a choice", () => {
    expect(telemetryStatus(env, KEY)).toEqual({ on: false, reason: "not_asked", ask: true });
    markTelemetryNotice(env);
    expect(telemetryStatus(env, KEY)).toMatchObject({ on: true, ask: true });
    setTelemetry(true, env);
    expect(telemetryStatus(env, KEY)).toMatchObject({ on: true, ask: false });
  });

  it("forgets the install ID on opt-out, and a later notice does not undo it", () => {
    setTelemetry(true, env);
    const first = readTelemetryState(env)?.installId;
    setTelemetry(false, env);
    expect(readTelemetryState(env)?.installId).toBeUndefined();
    markTelemetryNotice(env);
    expect(telemetryStatus(env, KEY)).toEqual({ on: false, reason: "opted_out", ask: false });
    setTelemetry(true, env);
    expect(readTelemetryState(env)?.installId).not.toBe(first);
  });

  it.each([
    [{ DO_NOT_TRACK: "1" }, "do_not_track"],
    [{ CODEPLUMB_TELEMETRY: "off" }, "env"],
    [{ CODEPLUMB_TELEMETRY: "0" }, "env"],
    [{ CI: "true" }, "ci"],
    [{ CODEPLUMB_WORKER: "1" }, "worker"],
  ])("is off with %o, whatever the user chose", (extra, reason) => {
    setTelemetry(true, env);
    expect(telemetryStatus({ ...env, ...extra }, KEY)).toEqual({ on: false, reason, ask: false });
  });

  it("is off when the file cannot be understood, since it may hold an opt-out", () => {
    setTelemetry(false, env);
    fs.writeFileSync(telemetryPath(env), '{"enabled": fal');
    expect(telemetryStatus(env, KEY)).toMatchObject({ on: false, reason: "unreadable", ask: false });
    markTelemetryNotice(env);
    expect(fs.readFileSync(telemetryPath(env), "utf8")).toBe('{"enabled": fal');
  });

  it("keeps the file private", () => {
    setTelemetry(true, env);
    expect(fs.statSync(telemetryPath(env)).mode & 0o777).toBe(0o600);
  });
});

describe("sendTelemetry", () => {
  it("sends exactly the documented fields", async () => {
    setTelemetry(true, env);
    const fetch = okFetch();
    const sent = await sendTelemetry(
      [{ event: "plugin_tool_used", tool: "codeplumb_search", calls: 3, failures: 1 }],
      {
        env,
        key: KEY,
        version: "1.2.3",
        agent: "claude-code",
        teamOrg: "acme",
        fetch,
      },
    );
    expect(sent).toBe(true);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(TELEMETRY_URL);
    expect(JSON.parse(init.body as string)).toEqual({
      api_key: KEY,
      batch: [
        {
          event: "plugin_tool_used",
          distinct_id: readTelemetryState(env)?.installId,
          timestamp: expect.any(String),
          properties: {
            tool: "codeplumb_search",
            calls: 3,
            failures: 1,
            plugin_version: "1.2.3",
            os: process.platform,
            arch: process.arch,
            agent: "claude-code",
            team_org: "acme",
            $lib: "codeplumb-plugin",
            $process_person_profile: false,
            $geoip_disable: true,
          },
        },
      ],
    });
  });

  it("makes no request before the notice, after an opt-out or with nothing to send", async () => {
    const fetch = okFetch();
    const send = () => sendTelemetry([{ event: "plugin_session_started" }], { env, key: KEY, fetch });
    expect(await send()).toBe(false);
    setTelemetry(false, env);
    expect(await send()).toBe(false);
    setTelemetry(true, env);
    expect(await sendTelemetry([], { env, key: KEY, fetch })).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never rejects", async () => {
    setTelemetry(true, env);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new Error("offline");
    });
    expect(await sendTelemetry([{ event: "plugin_session_started" }], { env, key: KEY, fetch })).toBe(false);
  });
});

describe("what names the sender", () => {
  const linked = (server: string) =>
    ({
      ...defaultConfig(),
      team: { server, org: "acme", upload: { descriptions: true, working: false, counts: false } },
    }) as ReturnType<typeof defaultConfig>;
  const credential = { token: "t", user: "octocat", expires_at: "2099-01-01T00:00:00Z" };

  it("is the organization, only when signed in to the hosted service", () => {
    const hosted = "https://api.codeplumb.dev";
    expect(telemetryTeamOrg(defaultConfig(), env)).toBeUndefined();
    expect(telemetryTeamOrg(linked(hosted), env)).toBeUndefined();
    writeCredential(hosted, credential, env);
    expect(telemetryTeamOrg(linked(hosted), env)).toBe("acme");
  });

  it.each(["https://team.example.com", "https://codeplumb.dev.example.com", "https://evilcodeplumb.dev"])(
    "is nothing for %s",
    (server) => {
      writeCredential(server, credential, env);
      expect(telemetryTeamOrg(linked(server), env)).toBeUndefined();
    },
  );

  it("reduces the agent to a slug", () => {
    expect(agentName("Claude Code")).toBe("claude-code");
    expect(agentName("/Users/sam/x")).toBe("users-sam-x");
    expect(agentName(undefined)).toBe("unknown");
  });
});
