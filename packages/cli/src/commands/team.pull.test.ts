import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendCatches, type CodePlumbPaths, resetTeamProtocolCache } from "@codeplumb/core";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TeamContext, teamPull, teamStatus } from "./team.js";

const REPO = "acme/storefront";
const USER_TOKEN = "tok-user-9f3a";
const NOW = Date.parse("2026-12-11T12:00:00.000Z");

let tmp: string;
let paths: CodePlumbPaths;
let env: NodeJS.ProcessEnv;
let fake: FakeServer;
let stdout: string[];
let stderr: string[];

const ctx = (extra: Partial<TeamContext> = {}): TeamContext => ({
  paths,
  env,
  out: (t) => stdout.push(t),
  err: (t) => stderr.push(t),
  now: () => NOW,
  ...extra,
});
const linked = (counts: boolean) =>
  fs.writeFileSync(paths.configPath, JSON.stringify({ team: { server: fake.url, org: "acme", counts } }));
const failingCounts: typeof fetch = async (input, init) =>
  String(input).endsWith("/counts")
    ? new Response(JSON.stringify({ error: "invalid", message: "boom" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })
    : fetch(input, init);

beforeEach(async () => {
  resetTeamProtocolCache();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-team-pull-"));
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
    {
      ts: "2026-12-03T10:00:00.000Z",
      session: "feedfacefeedface",
      check: "boundary",
      key: "aaaaaaaaaaaaaaa2",
      path: "src/two.ts",
      event: "caught",
      reprompted: true,
    },
    {
      ts: "2026-12-03T10:05:00.000Z",
      session: "feedfacefeedface",
      check: "boundary",
      key: "aaaaaaaaaaaaaaa2",
      path: "src/two.ts",
      event: "fixed",
      reprompted: true,
    },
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

describe("codeplumb team pull", () => {
  it("with the switch off pulls, prints the pull line and sends nothing", async () => {
    linked(false);
    expect(await teamPull(ctx(), {})).toBe(0);
    expect(stdout.join("")).toBe("pulled: 0 open changes\n");
    expect(stderr).toEqual([]);
    expect(fake.state.counts()).toEqual([]);
  });

  it("with the switch on sends both months and prints the counts line", async () => {
    linked(true);
    expect(await teamPull(ctx(), {})).toBe(0);
    expect(stdout.join("")).toBe("pulled: 0 open changes\ncounts: sent 2026-11 and 2026-12\n");
    expect(stderr).toEqual([]);
    expect(fake.state.counts().map((c) => c.month)).toEqual(["2026-11", "2026-12"]);
  });

  it("a failed send prints counts not sent on stderr and keeps the pull's output and exit code", async () => {
    linked(true);
    expect(await teamPull(ctx({ fetch: failingCounts }), {})).toBe(0);
    expect(stdout.join("")).toBe("pulled: 0 open changes\n");
    expect(stderr.join("")).toBe("counts not sent: boom\n");
  });

  it("team status --pull never sends, even with the switch on", async () => {
    linked(true);
    await teamStatus(ctx(), { pull: true });
    expect(fake.state.counts()).toEqual([]);
  });
});
