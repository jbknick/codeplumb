import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FIELD_SINCE } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendCatches, type CatchEntry } from "../catchlog/log.js";
import type { CodePlumbConfig } from "../config/index.js";
import { buildLocalCounts, serializeDriftCounts } from "../driftcounts/index.js";
import { CodePlumbError } from "../errors.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { resetTeamProtocolCache } from "./client.js";
import { sendDriftCounts, sendMonths } from "./counts.js";

/** One below the protocol version that introduced drift counts (`FIELD_SINCE.drift_counts`): an older server. */
const BELOW_COUNTS = (FIELD_SINCE.drift_counts ?? 1) - 1;

const REPO = "acme/storefront";
const USER_TOKEN = "tok-user-9f3a";
const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const PREV = "2026-11";
const CUR = "2026-12";

let tmp: string;
let paths: CodePlumbPaths;
let env: NodeJS.ProcessEnv;
let fake: FakeServer;

const entry = (event: CatchEntry["event"], ts: string, key: string, file: string): CatchEntry => ({
  ts,
  session: "feedfacefeedface",
  check: "boundary",
  key,
  path: file,
  event,
  reprompted: true,
});
// Closed keys only, so the stale pass of a send changes nothing.
const seeded: CatchEntry[] = [
  entry("caught", "2026-11-20T10:00:00.000Z", "aaaaaaaaaaaaaaa1", "src/one.ts"),
  entry("fixed", "2026-11-20T10:05:00.000Z", "aaaaaaaaaaaaaaa1", "src/one.ts"),
  entry("caught", "2026-12-03T10:00:00.000Z", "aaaaaaaaaaaaaaa2", "src/two.ts"),
  entry("fixed", "2026-12-03T10:05:00.000Z", "aaaaaaaaaaaaaaa2", "src/two.ts"),
  entry("caught", "2026-12-04T10:00:00.000Z", "aaaaaaaaaaaaaaa3", "src/three.ts"),
  entry("fixed", "2026-12-04T10:05:00.000Z", "aaaaaaaaaaaaaaa3", "src/three.ts"),
];

const configFor = (server: string, counts: boolean | undefined): CodePlumbConfig =>
  ({
    team: {
      server,
      org: "acme",
      upload: { descriptions: true, working: false },
      hook: { lines: true },
      ...(counts === undefined ? {} : { counts }),
    },
  }) as unknown as CodePlumbConfig;

const rowsOf = (month: string): number =>
  buildLocalCounts({ month, install: "0".repeat(16), entries: seeded }).rows.length;

const expected = (month: string): string =>
  serializeDriftCounts(
    buildLocalCounts({
      month,
      install: fs.readFileSync(env.CODEPLUMB_INSTALL_FILE as string, "utf8"),
      entries: seeded,
    }),
  );

/** The global fetch that answers a counts request for one month with the given status instead. */
function refusing(month: string, status: number, error: string, message: string): typeof fetch {
  return async (input, init) => {
    if (String(input).endsWith("/counts") && String(init?.body).includes(`"month":"${month}"`)) {
      return new Response(JSON.stringify({ error, message }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    return fetch(input, init);
  };
}

beforeEach(async () => {
  resetTeamProtocolCache();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-counts-send-"));
  paths = {
    root: tmp,
    repo: REPO,
    dataDir: path.join(tmp, "data"),
    logsDir: path.join(tmp, "data", "logs"),
    configPath: path.join(tmp, "data", "config.json"),
    globalConfigPath: path.join(tmp, "global.json"),
    worktreeHash: "0123456789abcdef",
    workspace: { file: null, repos: [] },
  } as unknown as CodePlumbPaths;
  fs.mkdirSync(paths.logsDir, { recursive: true });
  appendCatches(paths.logsDir, seeded);
  env = {
    CODEPLUMB_CREDENTIALS_FILE: path.join(tmp, "credentials.json"),
    CODEPLUMB_INSTALL_FILE: path.join(tmp, "install-id"),
    CODEPLUMB_TOKEN: USER_TOKEN,
  };
  fake = await startFakeServer({ tokens: ["gct_fake", USER_TOKEN], repo: REPO });
});
afterEach(async () => {
  await fake.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const opts = (extra: { fetch?: typeof fetch } = {}) => ({ env, now: () => NOW, ...extra });

describe("sendDriftCounts", () => {
  it("sends nothing when team.counts is off or absent", async () => {
    for (const counts of [false, undefined]) {
      const r = await sendDriftCounts(paths, configFor(fake.url, counts), opts());
      expect(r).toEqual({ sent: [], skipped: "off" });
    }
    expect(fake.state.counts()).toEqual([]);
  });

  it("sends nothing when no team is linked", async () => {
    const config = { team: { counts: true } } as unknown as CodePlumbConfig;
    expect(await sendDriftCounts(paths, config, { ...opts(), env: { ...env, CODEPLUMB_TOKEN: "" } })).toEqual(
      {
        sent: [],
        skipped: "no_team",
      },
    );
  });

  it("sends nothing without a token or with a CI token", async () => {
    const none = await sendDriftCounts(paths, configFor(fake.url, true), {
      ...opts(),
      env: { ...env, CODEPLUMB_TOKEN: "" },
    });
    expect(none).toEqual({ sent: [], skipped: "no_user_token" });
    const ci = await sendDriftCounts(paths, configFor(fake.url, true), {
      ...opts(),
      env: { ...env, CODEPLUMB_TOKEN: "gct_fake" },
    });
    expect(ci).toEqual({ sent: [], skipped: "no_user_token" });
    expect(fake.state.counts()).toEqual([]);
  });

  it("sends nothing to a server below the counts protocol and names its version", async () => {
    await fake.close();
    fake = await startFakeServer({ tokens: [USER_TOKEN], repo: REPO, protocolMax: BELOW_COUNTS });
    const r = await sendDriftCounts(paths, configFor(fake.url, true), opts());
    expect(r).toEqual({ sent: [], skipped: "protocol", serverProtocol: BELOW_COUNTS });
    expect(fake.state.counts()).toEqual([]);
  });

  it("sends the previous month, then the current one", async () => {
    expect(sendMonths(NOW)).toEqual([PREV, CUR]);
    expect(sendMonths(Date.parse("2027-01-01T00:00:00.000Z"))).toEqual(["2026-12", "2027-01"]);
    const r = await sendDriftCounts(paths, configFor(fake.url, true), opts());
    expect(r).toEqual({
      sent: [
        { month: PREV, rows: rowsOf(PREV) },
        { month: CUR, rows: rowsOf(CUR) },
      ],
      notSent: [],
    });
    expect(fake.state.counts().map((c) => c.month)).toEqual([PREV, CUR]);
  });

  it("sends each body as the bytes the dry run prints", async () => {
    const bodies: string[] = [];
    const recording: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/counts")) bodies.push(String(init?.body));
      return fetch(input, init);
    };
    await sendDriftCounts(paths, configFor(fake.url, true), opts({ fetch: recording }));
    expect(bodies).toEqual([expected(PREV), expected(CUR)]);
    expect(fake.state.counts().map((c) => JSON.stringify(c))).toHaveLength(2);
  });

  it("throws team_forbidden when the server answers 403", async () => {
    const err = await sendDriftCounts(
      paths,
      configFor(fake.url, true),
      opts({ fetch: refusing(PREV, 403, "forbidden", "not a member") }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodePlumbError);
    expect((err as CodePlumbError).code).toBe("team_forbidden");
  });

  it("records a month the server refuses with 400 invalid and still sends the other", async () => {
    const r = await sendDriftCounts(
      paths,
      configFor(fake.url, true),
      opts({ fetch: refusing(PREV, 400, "invalid", "month: not the current or previous month") }),
    );
    expect(r).toEqual({
      sent: [{ month: CUR, rows: rowsOf(CUR) }],
      notSent: [{ month: PREV, message: "month: not the current or previous month" }],
    });
    expect(fake.state.counts().map((c) => c.month)).toEqual([CUR]);
  });
});
