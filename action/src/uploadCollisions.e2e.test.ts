// End to end for the collisions that travel with a pull request's change set: the comment step (action/src/main.ts) and
// then the upload step (action/src/upload-main.ts), both bundled here the way tsup builds plugin/dist/action.js and
// plugin/dist/upload.js, run as child processes of one job on a copy of fixtures/pnpm-turbo whose head commit edits
// `slugify` (pull request 138, head branch feat/slug-cache), against the fake protocol server holding
// fixtures/team-changesets and the fake GitHub API. The comment step computes the collisions and leaves them in
// $RUNNER_TEMP/codeplumb/collisions.json; the upload step hands the file to `codeplumb upload`. The `k` records the fake
// server stored are compared with the list the comment step wrote, and its pairs with the direct entries of
// action/fixtures/uploaded-collisions.json (the entries of expected-collisions.json that involve the pull request); the
// comment is compared with action/fixtures/comment-collisions.md. The real CLI builds the pull request's own change set
// from the real index, so its radius is the engine's, not the hand-written one of the fixture: the potential collision
// with pull request 145 and the landing reasons of that fixture are covered where the list is a stand-in (run.test.ts,
// packages/cli/src/commands/upload.test.ts). No network beyond 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { assertNoSource, type ChangeSet, type Collision } from "../../packages/protocol/src/index.js";
import { type FakeServer, startFakeServer } from "../../packages/protocol/src/testing/index.js";
import { type FakeGithub, startFakeGithub } from "./testkit.js";

interface TestBundle {
  home: string;
  cleanup(): void;
}
// The shared helper (scripts/testBundle.ts) is outside this project's file list, so it is loaded by a computed path.
const helperPath = "../../scripts/testBundle.js";
const { bundlePlugin } = (await import(/* @vite-ignore */ helperPath)) as {
  bundlePlugin: (names: string[]) => Promise<TestBundle>;
};

const root = join(import.meta.dirname, "../..");
let home: string;
let bundle: TestBundle | undefined;
const REPO = "fixture/pnpm-turbo";
const PR_ID = `cs:pr:${REPO}#138`;
const FIXTURES = join(root, "action/fixtures");
const GITHUB_TOKEN = "ghs_e2e-github-7a3e";
const TEAM_TOKEN = "gct_e2e-team-6c1d";
const CHANGE_SETS = JSON.parse(
  readFileSync(join(root, "fixtures/team-changesets/change-sets.json"), "utf8"),
) as ChangeSet[];
const UPLOADED = JSON.parse(readFileSync(join(FIXTURES, "uploaded-collisions.json"), "utf8")) as Collision[];

let work: string;
let dir: string;
let base: string;
let head: string;
let data: string;
let temp: string;
let fake: FakeServer | undefined;
let github: FakeGithub;

const git = (cwd: string, ...args: string[]): string =>
  spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "E2E",
      GIT_AUTHOR_EMAIL: "e2e@example.invalid",
      GIT_COMMITTER_NAME: "E2E",
      GIT_COMMITTER_EMAIL: "e2e@example.invalid",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    },
  }).stdout.trim();

function childEnv(extra: Record<string, string>): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    CODEPLUMB_PRECISE: "off",
    HOME: join(work, "home"),
    CLAUDE_PLUGIN_DATA: data,
    CODEPLUMB_CREDENTIALS_FILE: join(work, "no-credentials.json"),
    RUNNER_TEMP: temp,
    ...extra,
  };
}

function spawnNode(script: string, env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("node", [script], { cwd: dir, env });
    let out = "";
    child.stdout.on("data", (b: Buffer) => {
      out += b.toString("utf8");
    });
    child.stderr.on("data", (b: Buffer) => {
      out += b.toString("utf8");
    });
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

let runs = 0;
/** The comment step: what action.yml runs as `node dist/action.js`. */
function commentStep(): Promise<{ code: number; out: string }> {
  const eventPath = join(work, "event.json");
  writeFileSync(
    eventPath,
    JSON.stringify({
      number: 138,
      pull_request: {
        number: 138,
        base: { sha: base, ref: "main", repo: { full_name: REPO } },
        head: { sha: head, ref: "feat/slug-cache", repo: { full_name: REPO } },
        user: { login: "ana" },
        created_at: "2026-11-20T09:15:00.000Z",
      },
    }),
  );
  return spawnNode(
    join(home, "dist/action.js"),
    childEnv({
      CODEPLUMB_BIN: join(home, "bin/codeplumb"),
      CODEPLUMB_HOME: home,
      CODEPLUMB_TOKEN: GITHUB_TOKEN,
      GITHUB_API_URL: github.url,
      GITHUB_REPOSITORY: REPO,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: join(work, `output-${++runs}.txt`),
      GITHUB_STEP_SUMMARY: join(work, `summary-${runs}.md`),
      CODEPLUMB_TEAM_SERVER: fake?.url ?? "http://127.0.0.1:1",
      CODEPLUMB_TEAM_ORG: "acme",
      CODEPLUMB_TEAM_TOKEN: TEAM_TOKEN,
    }),
  );
}

/** The upload step: what action.yml runs as `node dist/upload.js`, with the event values it passes in the environment. */
function uploadStep(): Promise<{ code: number; out: string }> {
  return spawnNode(
    join(home, "dist/upload.js"),
    childEnv({
      CODEPLUMB_HOME: home,
      GITHUB_REPOSITORY: REPO,
      CODEPLUMB_SERVER: fake?.url ?? "http://127.0.0.1:1",
      CODEPLUMB_ORG: "acme",
      CODEPLUMB_TOKEN: TEAM_TOKEN,
      CODEPLUMB_EVENT: "pull_request",
      CODEPLUMB_EVENT_ACTION: "synchronize",
      CODEPLUMB_PR: "138",
      CODEPLUMB_PR_BASE_SHA: base,
      CODEPLUMB_PR_HEAD_SHA: head,
      CODEPLUMB_PR_OWNER: "ana",
      CODEPLUMB_PR_TITLE: "Keep underscores in slugs",
      CODEPLUMB_PR_HEAD_REF: "feat/slug-cache",
      CODEPLUMB_PR_BASE_BRANCH: "main",
      CODEPLUMB_PR_CREATED_AT: "2026-11-20T09:15:00.000Z",
      CODEPLUMB_HEAD_REPO: REPO,
    }),
  );
}

/** The fake team server holding the fixture's change sets, answering every pull with `pullStatus` when given. */
async function serve(pullStatus?: number, protocolMax?: number): Promise<void> {
  fake = await startFakeServer({
    tokens: [TEAM_TOKEN],
    repo: REPO,
    org: "acme",
    ...(pullStatus === undefined ? {} : { pullStatus }),
    ...(protocolMax === undefined ? {} : { protocolMax }),
  });
  for (const cs of CHANGE_SETS) fake.state.changeSets.set(cs.id, cs);
}

/** The uploads of the pull request's change set the fake server received, with the begin request and every record. */
function received() {
  return [...(fake?.state.uploads.values() ?? [])]
    .filter((u) => u.target === PR_ID)
    .map((u) => ({
      status: u.status,
      start: u.start,
      records: [...u.parts.entries()].sort((a, b) => a[0] - b[0]).flatMap(([, r]) => r),
    }));
}

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "action", "upload"]);
  home = bundle.home;
  work = mkdtempSync(join(tmpdir(), "codeplumb-upload-collisions-e2e-"));
  mkdirSync(join(work, "home"));
  dir = join(work, "pnpm-turbo");
  if (spawnSync("cp", ["-R", join(root, "fixtures/pnpm-turbo"), dir]).status !== 0) {
    throw new Error("cannot copy the fixture");
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "remote", "add", "origin", `https://github.com/${REPO}.git`);
  git(dir, "add", "-A", "-f");
  git(dir, "commit", "-q", "-m", "base");
  base = git(dir, "rev-parse", "HEAD");
  // The head: slugify of packages/utils now keeps underscores, the function pull request 142 also changes.
  const slug = join(dir, "packages/utils/src/slug.ts");
  const text = readFileSync(slug, "utf8");
  const edited = text.replace('dashed.replace(/[^a-z0-9-]/g, "")', 'dashed.replace(/[^a-z0-9_-]/g, "")');
  if (edited === text) throw new Error("the fixture's slugify has changed: update this test");
  writeFileSync(slug, edited);
  git(dir, "add", "-A", "-f");
  git(dir, "commit", "-q", "-m", "head");
  head = git(dir, "rev-parse", "HEAD");
}, 60_000);

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  bundle?.cleanup();
});

beforeEach(async () => {
  data = mkdtempSync(join(work, "data-"));
  temp = mkdtempSync(join(work, "runner-temp-"));
  github = await startFakeGithub({ token: GITHUB_TOKEN });
  // The index of the head checkout, as the Action's index step leaves it.
  const init = spawnSync(join(home, "bin/codeplumb"), ["init"], {
    cwd: dir,
    encoding: "utf8",
    env: childEnv({}),
  });
  if (init.status !== 0) throw new Error(`codeplumb init failed: ${init.stderr}`);
}, 120_000);
afterEach(async () => {
  await fake?.close().catch(() => undefined);
  await github.close();
});

const warnings = (out: string): string[] => out.split("\n").filter((l) => l.startsWith("::warning"));

describe("the collisions travel with the change set, end to end", () => {
  it("the comment step leaves the file and the upload step sends it: the stored k records are the committed ones, the comment is the committed one, both exit 0", async () => {
    await serve();
    const comment = await commentStep();
    expect(comment.code).toBe(0);
    expect(github.comments).toHaveLength(1);
    const body = github.comments[0]?.body ?? "";
    expect(body).toBe(readFileSync(join(FIXTURES, "comment-collisions.md"), "utf8"));
    expect(body).toContain("### Collisions with open changes (");
    const file = join(temp, "codeplumb", "collisions.json");
    const written = JSON.parse(readFileSync(file, "utf8")) as {
      collisions: Collision[];
      collisions_total: number;
    };
    // the list the comment's section was taken from: its two direct entries, as the fixture has them
    const pairs = (list: Collision[]) =>
      list.map(({ a, b, tier, nodes, nodes_total }) => ({ a, b, tier, nodes, nodes_total }));
    const directOfFixture = UPLOADED.filter((c) => c.tier === "direct");
    expect(directOfFixture).toHaveLength(2);
    expect(pairs(written.collisions)).toEqual(pairs(directOfFixture));
    expect(written.collisions_total).toBe(written.collisions.length);
    expect(written.collisions.filter((c) => c.tier === "direct")).toHaveLength(2);
    expect(written.collisions.find((c) => c.b.endsWith("#138") && c.a.includes("slug-docs"))?.own).toBe(true);

    const upload = await uploadStep();
    expect(upload.code).toBe(0);
    expect(warnings(upload.out)).toEqual([]);
    expect(upload.out).toContain("codeplumb-upload: done in");

    const sent = received();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.status).toBe("done");
    const n = written.collisions.length;
    expect(sent[0]?.start).toMatchObject({ kind: "change_set", counts: { collisions: n } });
    expect(sent[0]?.records[0]).toMatchObject({ t: "c", id: PR_ID, collisions_total: n });
    const ks = (sent[0]?.records ?? []).flatMap((r) => (r.t === "k" ? [(({ t: _t, ...k }) => k)(r)] : []));
    expect(ks).toEqual(written.collisions);
    // what the server keeps is what the file said; nothing but ids, a tier and counts crossed the wire
    expect(fake?.state.collisions.get(PR_ID)).toEqual({ records: written.collisions, total: n });
    for (const r of sent[0]?.records ?? []) assertNoSource(r);
    expect(comment.out + upload.out).not.toContain(TEAM_TOKEN);
    // the upload did not touch the comment
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.body).toBe(body);
  }, 180_000);

  it("a server that answers 500 to the pull: no file, an upload with no counts.collisions and no k record, no comment section, both exit 0", async () => {
    await serve(500);
    const comment = await commentStep();
    expect(comment.code).toBe(0);
    expect(existsSync(join(temp, "codeplumb", "collisions.json"))).toBe(false);
    expect(github.comments[0]?.body).not.toContain("### Collisions");
    expect(comment.out).not.toContain("::error");

    const upload = await uploadStep();
    expect(upload.code).toBe(0);
    expect(warnings(upload.out)).toEqual([]);
    const sent = received();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.status).toBe("done");
    expect(sent[0]?.start).not.toHaveProperty("counts.collisions");
    expect(sent[0]?.records.some((r) => r.t === "k")).toBe(false);
    expect(sent[0]?.records[0]).not.toHaveProperty("collisions_total");
    expect(fake?.state.collisions.size).toBe(0);
  }, 180_000);

  it("against a server on the earlier protocol version the upload carries none of it, and still succeeds", async () => {
    await serve(undefined, 3);
    const comment = await commentStep();
    expect(comment.code).toBe(0);
    expect(existsSync(join(temp, "codeplumb", "collisions.json"))).toBe(true);
    const upload = await uploadStep();
    expect(upload.code).toBe(0);
    expect(warnings(upload.out)).toEqual([]);
    const sent = received();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.status).toBe("done");
    expect(sent[0]?.start).not.toHaveProperty("counts.collisions");
    expect(sent[0]?.records.some((r) => r.t === "k")).toBe(false);
    expect(sent[0]?.records[0]).not.toHaveProperty("collisions_total");
  }, 180_000);
});
