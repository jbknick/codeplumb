// End to end for the collisions section of the comment: the script (action/src/main.ts, bundled here the way tsup
// builds plugin/dist/action.js) runs the real CLI (plugin/bin/codeplumb) on a copy of fixtures/pnpm-turbo indexed at a
// head commit that edits `slugify` (pull request 138, head branch feat/slug-cache), against the fake protocol server
// holding fixtures/team-changesets (where pull request 142, feat/slug-rename, and the branch feat/slug-docs change the same function) and the fake
// GitHub API. The server's feature list is set by a proxy in front of it. Each comment is compared byte for byte with
// action/fixtures/comment-collisions*.md: no feature list (the unsuffixed one), deep collisions on and off, and the
// server down (UPDATE_ACTION_SNAPSHOT=1 rewrites them; review the diff). The commits have fixed dates, so their short hashes in the comment are the same
// every time. No network beyond 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ChangeSet } from "../../packages/protocol/src/index.js";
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
const FIXTURES = join(root, "action/fixtures");
const GITHUB_TOKEN = "ghs_e2e-github-5d1c";
const TEAM_TOKEN = "gct_e2e-team-2f9a";
const CHANGE_SETS = JSON.parse(
  readFileSync(join(root, "fixtures/team-changesets/change-sets.json"), "utf8"),
) as ChangeSet[];

let work: string;
let dir: string;
let base: string;
let head: string;
let data: string;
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
    HOME: join(work, "home"),
    CLAUDE_PLUGIN_DATA: data,
    CODEPLUMB_CREDENTIALS_FILE: join(work, "no-credentials.json"),
    ...extra,
  };
}

let runs = 0;
function runAction(extra: Record<string, string>): Promise<{ code: number; out: string }> {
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
        // The date the fixture gives pull request 138: older than pull request 142.
        created_at: "2026-11-20T09:15:00.000Z",
      },
    }),
  );
  return new Promise((resolve) => {
    const child = spawn("node", [join(home, "dist/action.js")], {
      cwd: dir,
      env: childEnv({
        CODEPLUMB_BIN: join(home, "bin/codeplumb"),
        CODEPLUMB_HOME: home,
        CODEPLUMB_TOKEN: GITHUB_TOKEN,
        GITHUB_API_URL: github.url,
        GITHUB_REPOSITORY: REPO,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: join(work, `output-${++runs}.txt`),
        GITHUB_STEP_SUMMARY: join(work, `summary-${runs}.md`),
        ...extra,
      }),
    });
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

/** The fake team server holding the fixture's change sets, answering every pull with `pullStatus` when given. */
async function serve(pullStatus?: number): Promise<void> {
  fake = await startFakeServer({
    tokens: [TEAM_TOKEN],
    repo: REPO,
    org: "acme",
    ...(pullStatus === undefined ? {} : { pullStatus }),
  });
  for (const cs of CHANGE_SETS) fake.state.changeSets.set(cs.id, cs);
}

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "action"]);
  home = bundle.home;
  work = mkdtempSync(join(tmpdir(), "codeplumb-collisions-comment-e2e-"));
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
  proxy?.close();
  proxy = undefined;
});

let proxy: Server | undefined;
/** A proxy of the fake server that puts `features` into the settings of the pull. Returns its address. */
async function withFeatures(features: string[]): Promise<string> {
  const upstream = fake?.url ?? "";
  proxy = createServer(async (req, res) => {
    const headers = new Headers();
    // No `If-None-Match` and no compression, so the answer is a body to edit.
    for (const [k, v] of Object.entries(req.headers))
      if (!["host", "connection", "if-none-match", "accept-encoding"].includes(k)) headers.set(k, String(v));
    const answer = await fetch(new URL(req.url ?? "/", upstream), { headers });
    let text = await answer.text();
    if (answer.ok && (req.url ?? "").includes("/v1/pull")) {
      const body = JSON.parse(text) as { settings: Record<string, unknown> };
      body.settings.features = features;
      text = JSON.stringify(body);
    }
    const out = new Headers(answer.headers);
    for (const k of ["content-length", "content-encoding", "transfer-encoding", "connection"]) out.delete(k);
    res.writeHead(answer.status, Object.fromEntries(out));
    res.end(text);
  });
  await new Promise<void>((resolve) => proxy?.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
}

const warnings = (out: string): string[] => out.split("\n").filter((l) => l.startsWith("::warning"));
const teamEnv = (): Record<string, string> => ({
  CODEPLUMB_TEAM_SERVER: fake?.url ?? "http://127.0.0.1:1",
  CODEPLUMB_TEAM_ORG: "acme",
  CODEPLUMB_TEAM_TOKEN: TEAM_TOKEN,
});
/** Compares `actual` with the committed fixture, or rewrites the fixture when asked to. */
function expectFixture(name: string, actual: string): void {
  const path = join(FIXTURES, name);
  if (process.env.UPDATE_ACTION_SNAPSHOT === "1") writeFileSync(path, actual);
  expect(actual).toBe(readFileSync(path, "utf8"));
}

/** Runs the Action against `server` and compares the posted comment with the fixture `name`. */
async function compare(name: string, server: string): Promise<{ body: string; out: string }> {
  const r = await runAction({ ...teamEnv(), CODEPLUMB_TEAM_SERVER: server });
  expect(r.code).toBe(0);
  expect(github.comments).toHaveLength(1);
  const body = github.comments[0]?.body ?? "";
  expectFixture(name, body);
  expect(r.out).not.toContain("::error");
  expect(r.out).not.toContain(TEAM_TOKEN);
  expect(body).not.toContain(TEAM_TOKEN);
  expect(JSON.stringify(github.calls)).not.toContain(TEAM_TOKEN);
  return { body, out: r.out };
}

describe("the collisions section, end to end", () => {
  it("with no feature list every tier is listed, with the landing advice", async () => {
    await serve();
    const { body, out } = await compare("comment-collisions.md", fake?.url ?? "");
    // Nothing of another person's lands before this one.
    expect(warnings(out)).toEqual([]);
    expect(body).toContain("branch `feat/slug-docs` (yours) changes the same code: `slugify`.");
    expect(body).toContain("**#142** changes the same code: `slugify`. Land this one first (it is older).");
    for (const cs of CHANGE_SETS) expect(body).not.toContain(cs.title ?? cs.id);
  }, 120_000);

  it("with deep collisions on the comment is the one with no feature list", async () => {
    await serve();
    const { body } = await compare("comment-collisions-deep.md", await withFeatures(["deep_collisions"]));
    expect(body).toBe(readFileSync(join(FIXTURES, "comment-collisions.md"), "utf8"));
  }, 120_000);

  it("with deep collisions off only the direct ones are listed, without advice", async () => {
    await serve();
    const { body, out } = await compare("comment-collisions-direct.md", await withFeatures([]));
    expect(body).toContain("### Collisions with open changes (2)");
    expect(body).not.toContain("Land ");
    expect(warnings(out)).toEqual([]);
  }, 120_000);

  it("with the server down the comment has the overlap section, no collisions and no Team line", async () => {
    await github.close();
    github = await startFakeGithub({
      token: GITHUB_TOKEN,
      pulls: [{ number: 142, files: [{ filename: "packages/utils/src/slug.ts" }] }],
    });
    await serve(500);
    const { body, out } = await compare("comment-collisions-down.md", fake?.url ?? "");
    expect(body).toContain("### Overlap with open pull requests (1)");
    expect(body).not.toContain("### Collisions");
    expect(body).not.toContain("CodePlumb Team");
    // The team boundaries call says so itself; nothing is said about the landing order.
    expect(warnings(out)).toEqual([expect.stringContaining("team boundaries unavailable")]);
  }, 120_000);

  it("without the team values the comment has no section and no warning", async () => {
    await serve();
    const r = await runAction({});
    expect(r.code).toBe(0);
    expect(github.comments[0]?.body).not.toContain("### Collisions");
    expect(warnings(r.out)).toEqual([]);
  }, 120_000);
});
