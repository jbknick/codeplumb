import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indexRepo, resetTeamProtocolCache, resolvePaths } from "@codeplumb/core";
import type { ChangeSet } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TeamContext } from "./team.js";
import { teamCollisions } from "./team-collisions.js";

interface UploadFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/upload-fixture.js";
const { materializeUploadFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeUploadFixture: (
    name: string,
    opts: {
      dirName: string;
      origin?: string;
      branch?: string;
      edit?: { file: string; from: string; to: string };
    },
  ) => Promise<UploadFixture>;
};

const REPO = "fixture/pnpm-turbo";
const TOKEN = "gct_collisions-3b8e2a";
const ORG = "acme";
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const CHANGE_SETS = JSON.parse(
  fs.readFileSync(path.join(root, "fixtures/team-changesets/change-sets.json"), "utf8"),
) as ChangeSet[];
const EXPECTED = JSON.parse(
  fs.readFileSync(path.join(root, "fixtures/team-changesets/expected-collisions.json"), "utf8"),
) as { a: string; b: string; tier: string }[];

let fx: UploadFixture;
let data: string;
let base: string;
let head: string;
let fake: FakeServer;
let env: NodeJS.ProcessEnv;
let stdout: string[];
let stderr: string[];

beforeAll(async () => {
  // Pull request 138 edits `slugify`, the function the fixture's pull request 142 (feat/slug-rename) also changes.
  fx = await materializeUploadFixture("pnpm-turbo", {
    dirName: "pnpm-turbo",
    origin: `https://github.com/${REPO}.git`,
    branch: "feat/slug-cache",
    edit: {
      file: "packages/utils/src/slug.ts",
      from: 'dashed.replace(/[^a-z0-9-]/g, "")',
      to: 'dashed.replace(/[^a-z0-9_-]/g, "")',
    },
  });
  base = fx.git(["rev-parse", "main"]).trim();
  head = fx.git(["rev-parse", "feat/slug-cache"]).trim();
  data = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-team-collisions-cmd-"));
  env = baseEnv();
  // The Action indexes the checkout of the head before the comment step.
  fx.git(["checkout", "-q", "feat/slug-cache"]);
  await indexRepo(resolvePaths(fx.dir, env), { layer: "main" });
}, 60_000);
afterAll(async () => {
  fs.rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
});

function baseEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: path.join(data, "home"),
    CLAUDE_PLUGIN_DATA: data,
    CODEPLUMB_CREDENTIALS_FILE: path.join(data, "no-credentials.json"),
  };
}

beforeEach(async () => {
  resetTeamProtocolCache();
  stdout = [];
  stderr = [];
  fs.rmSync(path.join(data, "team-cache.db"), { force: true });
});
afterEach(async () => {
  await fake?.close().catch(() => undefined);
});

async function serve(opts: { pullStatus?: number } = {}): Promise<void> {
  fake = await startFakeServer({
    tokens: [TOKEN],
    repo: REPO,
    org: ORG,
    ...(opts.pullStatus === undefined ? {} : { pullStatus: opts.pullStatus }),
  });
  for (const cs of CHANGE_SETS) fake.state.changeSets.set(cs.id, cs);
  env = { ...baseEnv(), CODEPLUMB_SERVER: fake.url, CODEPLUMB_ORG: ORG, CODEPLUMB_TOKEN: TOKEN };
}

const ctx = (): TeamContext => ({
  paths: resolvePaths(fx.dir, env),
  env,
  out: (t) => stdout.push(t),
  err: (t) => stderr.push(t),
});
const opts = () => ({
  base,
  head,
  pr: 138,
  owner: "ana",
  headRef: "feat/slug-cache",
  baseBranch: "main",
});
const answer = (): { collisions: { a: string; b: string; tier: string; nodes: string[]; own?: boolean }[] } =>
  JSON.parse(stdout.join(""));

describe("codeplumb team collisions", () => {
  it("lists the collisions of the pull request's own change set, built from the checkout, against the pull", async () => {
    await serve();
    expect(await teamCollisions(ctx(), { ...opts(), json: true })).toBe(0);
    expect(stderr).toEqual([]);
    const direct = answer().collisions.filter((c) => c.tier === "direct");
    // The direct collisions of the fixture for pull request 138, on the file and the function: ana's own
    // feat/slug-docs (marked own, because the pull request is ana's) and sam's feat/slug-rename (142, not marked).
    expect(direct).toHaveLength(2);
    expect(direct[0]).toMatchObject({
      a: `cs:branch:${REPO}:feat/slug-docs`,
      b: `cs:pr:${REPO}#138`,
      own: true,
    });
    expect(direct[1]).toMatchObject({ a: `cs:pr:${REPO}#138`, b: `cs:pr:${REPO}#142` });
    expect(direct[1]).not.toHaveProperty("own");
    expect(direct[1]?.nodes).toContain(`sym:${REPO}:packages/utils/src/slug.ts#slugify`);
    expect(EXPECTED.filter((c) => c.tier === "direct")).toHaveLength(3);
    // Never against itself: the pull's own copy of pull request 138 is dropped by id.
    for (const c of answer().collisions) expect(c.a === c.b).toBe(false);
    expect(answer().collisions.every((c) => c.a === `cs:pr:${REPO}#138` || c.b === `cs:pr:${REPO}#138`)).toBe(
      true,
    );
  });

  it("takes the opening date from the flag or the env, which decides the older one of a tie", async () => {
    await serve();
    const own = `cs:pr:${REPO}#138`;
    const other = `cs:pr:${REPO}#142`;
    // The other side with the radius size of the built change set, so only the date is left to decide.
    const size = async (createdAt?: string): Promise<{ land_first?: string; land_first_reason?: string }> => {
      stdout = [];
      fs.rmSync(path.join(data, "team-cache.db"), { force: true });
      const given = createdAt === undefined ? {} : { createdAt };
      expect(await teamCollisions(ctx(), { ...opts(), ...given, json: true })).toBe(0);
      const found = answer().collisions.find((c) => c.b === other);
      return found as { land_first?: string; land_first_reason?: string };
    };
    const theirs = fake.state.changeSets.get(other) as ChangeSet;
    // SLUG_VERSION is the one direct consumer of slugify in the built radius.
    fake.state.changeSets.set(other, { ...theirs, radius: theirs.radius.slice(0, 1) });
    const older = { land_first: own, land_first_reason: "older" };
    expect(await size("2026-11-20T09:15:00.000Z")).toMatchObject(older);
    env = { ...env, CODEPLUMB_PR_CREATED_AT: "2026-11-20T09:15:00.000Z" };
    expect(await size()).toMatchObject(older);
    expect(await size("2026-11-23T00:00:00.000Z")).toMatchObject({ land_first: other });
  });

  it("prints the owner of each listed agent session, and of nothing else", async () => {
    await serve();
    // A session on another branch that changes the same function as the pull request.
    const listed = "cs:session:fixture/pnpm-turbo:aaaaaaaaaaaa";
    const other = fake.state.changeSets.get(`cs:pr:${REPO}#142`) as ChangeSet;
    const { pr: _pr, ...rest } = other;
    fake.state.changeSets.set(listed, {
      ...rest,
      id: listed,
      source: "session",
      state: "in_progress",
      ref: "aaaaaaaaaaaa",
      head_ref: "feat/session-work",
      owner: "lee",
    });
    expect(await teamCollisions(ctx(), { ...opts(), json: true })).toBe(0);
    const out = JSON.parse(stdout.join("")) as {
      collisions: { a: string; b: string }[];
      owners: Record<string, string>;
    };
    const ids = out.collisions.flatMap((c) => [c.a, c.b]);
    expect(ids).toContain(listed);
    expect(out.owners).toEqual({ [listed]: "lee" });
    for (const c of out.collisions) expect(c).not.toHaveProperty("owner");
  });

  it("drops the pull's own copy of the pull request by id, even a stale one with no nodes", async () => {
    await serve();
    // The server's copy of pull request 138 is out of date: an earlier head branch (which sorts first, so the engine's
    // own same-id reduction would keep it), no changed node and no radius. Left in, it would stand in for the freshly
    // built change set and hide the collision with 142.
    const own = fake.state.changeSets.get(`cs:pr:${REPO}#138`) as ChangeSet;
    fake.state.changeSets.set(own.id, { ...own, head_ref: "a/earlier-name", nodes: [], radius: [] });
    expect(await teamCollisions(ctx(), { ...opts(), json: true })).toBe(0);
    const direct = answer().collisions.filter((c) => c.tier === "direct");
    expect(direct).toHaveLength(2);
    expect(direct[1]).toMatchObject({ a: `cs:pr:${REPO}#138`, b: `cs:pr:${REPO}#142` });
  });

  it("follows the pulled feature list: deep collisions off prints only direct ones; absent is unchanged", async () => {
    await serve();
    /** The `--json` output of a fresh pull whose settings carry `features` (none when undefined). */
    const at = async (features?: string[]): Promise<string> => {
      stdout = [];
      const editing: typeof fetch = async (input, init) => {
        // No `If-None-Match`, so no pull answers 304.
        const sent = new Headers(init?.headers);
        sent.delete("if-none-match");
        const response = await fetch(input, { ...init, headers: sent });
        if (!new URL(String(input)).pathname.endsWith("/v1/pull")) return response;
        const body = (await response.json()) as { settings: Record<string, unknown> };
        if (features === undefined) delete body.settings.features;
        else body.settings.features = features;
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        headers.delete("content-encoding");
        return new Response(JSON.stringify(body), { status: 200, headers });
      };
      expect(
        await teamCollisions({ ...ctx(), fetch: editing }, { ...opts(), json: true }),
        stderr.join(""),
      ).toBe(0);
      return stdout.join("");
    };
    const absent = await at();
    expect(await at(["deep_collisions"])).toBe(absent);
    const off = JSON.parse(await at([])) as { collisions: { tier: string }[] };
    expect(off.collisions).toHaveLength(2);
    expect(off.collisions.every((c) => c.tier === "direct" && !("land_first" in c))).toBe(true);
    expect(JSON.parse(absent).collisions.some((c: object) => "land_first" in c)).toBe(true);
  });

  it("prints a count in the readable form", async () => {
    await serve();
    expect(await teamCollisions(ctx(), opts())).toBe(0);
    expect(stdout.join("")).toMatch(/^\d+ in total, 2 direct\.\n$/);
  });

  it("says so when nothing collides", async () => {
    await serve();
    fake.state.changeSets.clear();
    expect(await teamCollisions(ctx(), opts())).toBe(0);
    expect(stdout.join("")).toBe("No other open change collides with this pull request.\n");
  });

  it("a pull that answers 500 is one line and exit 1, with nothing on stdout and no token", async () => {
    await serve({ pullStatus: 500 });
    expect(await teamCollisions(ctx(), { ...opts(), json: true })).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("").trim().split("\n")).toHaveLength(1);
    expect(stderr.join("")).not.toContain(TOKEN);
  });

  it("a stopped server is one line and exit 1", async () => {
    await serve();
    await fake.close();
    expect(await teamCollisions(ctx(), { ...opts(), json: true })).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("").trim().split("\n")).toHaveLength(1);
    expect(stderr.join("")).not.toContain(TOKEN);
  });

  it("with no team linked prints not linked to a team and exits 1", async () => {
    await serve();
    env = { ...env, CODEPLUMB_SERVER: "", CODEPLUMB_ORG: "", CODEPLUMB_TOKEN: "" };
    expect(await teamCollisions(ctx(), opts())).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("")).toBe("not linked to a team\n");
  });
});
