import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetTeamProtocolCache, resolvePaths } from "@codeplumb/core";
import type { ChangeSet } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TeamContext } from "./team.js";
import { teamLandingOrder } from "./team-landing-order.js";

const REPO = "fixture/pnpm-turbo";
const TOKEN = "gct_landing-3b8e2a";
const ORG = "acme";
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const CHANGE_SETS = JSON.parse(
  fs.readFileSync(path.join(root, "fixtures/team-changesets/change-sets.json"), "utf8"),
) as ChangeSet[];

let dir: string;
let fake: FakeServer | undefined;
let env: NodeJS.ProcessEnv;
let stdout: string[];
let stderr: string[];

beforeEach(() => {
  resetTeamProtocolCache();
  stdout = [];
  stderr = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-landing-order-cmd-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
});
afterEach(async () => {
  await fake?.close().catch(() => undefined);
  fake = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function serve(opts: { pullStatus?: number; features?: string[] } = {}): Promise<void> {
  fake = await startFakeServer({ tokens: [TOKEN], repo: REPO, org: ORG, ...opts });
  for (const cs of CHANGE_SETS) fake.state.changeSets.set(cs.id, cs);
  env = {
    ...process.env,
    HOME: path.join(dir, "home"),
    CLAUDE_PLUGIN_DATA: path.join(dir, "data"),
    CODEPLUMB_CREDENTIALS_FILE: path.join(dir, "no-credentials.json"),
    CODEPLUMB_SERVER: fake.url,
    CODEPLUMB_ORG: ORG,
    CODEPLUMB_TOKEN: TOKEN,
  };
}

/** A checkout with no index: only the path the repo name comes from. */
const ctx = (): TeamContext => ({
  paths: { ...resolvePaths(dir, env), repo: REPO },
  env,
  out: (t) => stdout.push(t),
  err: (t) => stderr.push(t),
});

describe("codeplumb team landing-order", () => {
  it("prints who waits for whom from one pull, with no index", async () => {
    await serve();
    expect(await teamLandingOrder(ctx(), { json: true })).toBe(0);
    expect(stderr).toEqual([]);
    const answer = JSON.parse(stdout.join("")) as {
      available: boolean;
      pulls: { pr: number; waits_for: { pr: number; reason: string }[] }[];
    };
    expect(answer.available).toBe(true);
    const open = CHANGE_SETS.filter((c) => c.source === "pr" && c.state === "in_review");
    expect(answer.pulls.map((p) => p.pr)).toEqual(
      open.map((c) => c.pr).sort((a, b) => Number(a) - Number(b)),
    );
    // Pull requests 138 and 142 both change `slugify`, and have two owners: exactly one waits for the other.
    const pair = answer.pulls.filter((p) => p.pr === 138 || p.pr === 142).flatMap((p) => p.waits_for);
    expect(pair).toHaveLength(1);
    expect(fs.existsSync(ctx().paths.dbPath)).toBe(false);
  });

  it("prints a readable line per waiting pull request", async () => {
    await serve();
    expect(await teamLandingOrder(ctx(), {})).toBe(0);
    expect(stdout.join("")).toMatch(/^#\d+ waits for #\d+/);
  });

  it("is not available, with an empty list, with deep collisions off", async () => {
    await serve({ features: [] });
    expect(await teamLandingOrder(ctx(), { json: true })).toBe(0);
    expect(stdout.join("")).toBe('{"available":false,"pulls":[]}\n');
  });

  it("a failed pull is one line and exit 1, with nothing on stdout and no token", async () => {
    await serve({ pullStatus: 500 });
    expect(await teamLandingOrder(ctx(), { json: true })).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("").trim().split("\n")).toHaveLength(1);
    expect(stderr.join("")).not.toContain(TOKEN);
  });

  it("with no team linked prints not linked to a team and exits 1", async () => {
    await serve();
    env = { ...env, CODEPLUMB_SERVER: "", CODEPLUMB_ORG: "", CODEPLUMB_TOKEN: "" };
    expect(await teamLandingOrder(ctx(), {})).toBe(1);
    expect(stderr.join("")).toBe("not linked to a team\n");
  });
});
