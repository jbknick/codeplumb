import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendCatches, type CatchEntry, type CodePlumbPaths, resetTeamProtocolCache } from "@codeplumb/core";
import { FIELD_SINCE } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ReportContext, reportSend, skippedLine } from "./report.js";

/** One below the protocol version that introduced drift counts (`FIELD_SINCE.drift_counts`): an older server. */
const BELOW_COUNTS = (FIELD_SINCE.drift_counts ?? 1) - 1;

const REPO = "acme/storefront";
const USER_TOKEN = "tok-user-9f3a";
const NOW = Date.parse("2026-12-11T12:00:00.000Z");

let tmp: string;
let paths: CodePlumbPaths;
let env: NodeJS.ProcessEnv;
let fake: FakeServer;
let stdout: string[];
let stderr: string[];

const entry = (event: CatchEntry["event"], ts: string, key: string): CatchEntry => ({
  ts,
  session: "feedfacefeedface",
  check: "boundary",
  key,
  path: "src/one.ts",
  event,
  reprompted: true,
});
const ctx = (extra: Partial<ReportContext> = {}): ReportContext => ({
  paths,
  env,
  out: (t) => stdout.push(t),
  err: (t) => stderr.push(t),
  now: () => NOW,
  ...extra,
});
const writeConfig = (team: Record<string, unknown> | undefined) =>
  fs.writeFileSync(paths.configPath, JSON.stringify(team === undefined ? {} : { team }));
const linked = (counts = true) => writeConfig({ server: fake.url, org: "acme", counts });
const refusing =
  (month: string): typeof fetch =>
  async (input, init) =>
    String(input).endsWith("/counts") && String(init?.body).includes(`"month":"${month}"`)
      ? new Response(JSON.stringify({ error: "invalid", message: "month: out of range" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
      : fetch(input, init);

beforeEach(async () => {
  resetTeamProtocolCache();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-report-send-"));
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
  appendCatches(paths.logsDir, [
    entry("caught", "2026-11-20T10:00:00.000Z", "aaaaaaaaaaaaaaa1"),
    entry("fixed", "2026-11-20T10:05:00.000Z", "aaaaaaaaaaaaaaa1"),
    entry("caught", "2026-12-03T10:00:00.000Z", "aaaaaaaaaaaaaaa2"),
    entry("fixed", "2026-12-03T10:05:00.000Z", "aaaaaaaaaaaaaaa2"),
  ]);
  env = {
    CODEPLUMB_CREDENTIALS_FILE: path.join(tmp, "credentials.json"),
    CODEPLUMB_INSTALL_FILE: path.join(tmp, "install-id"),
    CODEPLUMB_TOKEN: USER_TOKEN,
  };
  stdout = [];
  stderr = [];
  fake = await startFakeServer({ tokens: ["gct_fake", USER_TOKEN], repo: REPO });
});
afterEach(async () => {
  await fake.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("codeplumb report send", () => {
  it("prints one sent line per month, in order", async () => {
    linked();
    expect(await reportSend(ctx(), {})).toBe(0);
    expect(stdout.join("")).toMatch(/^sent 2026-11: \d+ rows\nsent 2026-12: \d+ rows\n$/);
    expect(stderr).toEqual([]);
    expect(fake.state.counts().map((c) => c.month)).toEqual(["2026-11", "2026-12"]);
  });

  it("with the switch off says so, sends nothing and exits 0", async () => {
    linked(false);
    expect(await reportSend(ctx(), {})).toBe(0);
    expect(stdout.join("")).toBe("counts are off (team.counts): nothing sent\n");
    expect(fake.state.counts()).toEqual([]);
  });

  it("names the server protocol when the server is too old", async () => {
    await fake.close();
    fake = await startFakeServer({ tokens: [USER_TOKEN], repo: REPO, protocolMax: BELOW_COUNTS });
    linked();
    expect(await reportSend(ctx(), {})).toBe(0);
    expect(stdout.join("")).toBe(`counts: not sent (server protocol ${BELOW_COUNTS})\n`);
    expect(fake.state.counts()).toEqual([]);
  });

  it("says why when no team is linked or no user is signed in", async () => {
    // A config file always names a server and an org, so the no-team line is checked on the result itself.
    expect(skippedLine({ sent: [], skipped: "no_team" })).toBe("counts: not sent (no team is linked)");
    linked();
    expect(await reportSend(ctx({ env: { ...env, CODEPLUMB_TOKEN: "" } }), {})).toBe(0);
    expect(stdout.join("")).toBe("counts: not sent (needs a signed-in user: codeplumb team login)\n");
    expect(fake.state.counts()).toEqual([]);
  });

  it("reports a month the server refused on stderr and still sends the other, exit 0", async () => {
    linked();
    expect(await reportSend(ctx({ fetch: refusing("2026-11") }), {})).toBe(0);
    expect(stderr.join("")).toBe("not sent 2026-11: month: out of range\n");
    expect(stdout.join("")).toMatch(/^sent 2026-12: \d+ rows\n$/);
    expect(fake.state.counts().map((c) => c.month)).toEqual(["2026-12"]);
  });

  it("exits 1 with the error on stderr when the server cannot be reached", async () => {
    writeConfig({ server: "http://127.0.0.1:1", org: "acme", counts: true });
    expect(await reportSend(ctx(), {})).toBe(1);
    expect(stderr.join("")).toMatch(/^codeplumb: Cannot reach http:\/\/127\.0\.0\.1:1\.\n$/);
    expect(stdout).toEqual([]);
  });
});
