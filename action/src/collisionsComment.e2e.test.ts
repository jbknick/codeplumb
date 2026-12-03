// End to end for the collision count line of the comment: the script (action/src/main.ts, bundled here the way tsup
// builds plugin/dist/action.js) runs the real CLI (plugin/bin/codeplumb) on a copy of fixtures/pnpm-turbo indexed at a
// head commit that edits `slugify` (pull request 138, head branch feat/slug-cache), against the fake protocol server
// holding fixtures/team-changesets (where pull request 142, feat/slug-rename, and the branch feat/slug-docs change the same function) and the fake
// GitHub API. The comment is compared byte for byte with action/fixtures/comment-collisions.md (UPDATE_ACTION_SNAPSHOT=1
// rewrites it; review the diff). The commits have fixed dates, so their short hashes in the comment are the same
// every time. No network beyond 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
});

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

describe("the collision count line, end to end", () => {
  it("the posted comment is the committed one with the plural line (2 other open changes, one of them the same person's), and the job exits 0", async () => {
    await serve();
    const r = await runAction(teamEnv());
    expect(r.code).toBe(0);
    expect(github.comments).toHaveLength(1);
    const body = github.comments[0]?.body ?? "";
    expectFixture("comment-collisions.md", body);
    expect(body).toContain(
      "2 other open changes touch the same code as this pull request. Run `codeplumb changes pr:138` or call the `codeplumb_changes` tool with `pr:138` to see them.\n",
    );
    // The comment names no change, owner, function or tier from the server.
    for (const cs of CHANGE_SETS.filter((c) => !c.id.endsWith("#138"))) {
      expect(body).not.toContain(cs.head_ref);
      expect(body).not.toMatch(new RegExp(`\\b${cs.owner}\\b`));
    }
    expect(warnings(r.out)).toEqual([]);
    expect(r.out).not.toContain("::error");
    expect(r.out).not.toContain(TEAM_TOKEN);
    expect(body).not.toContain(TEAM_TOKEN);
    expect(JSON.stringify(github.calls)).not.toContain(TEAM_TOKEN);
  }, 120_000);

  it("with the pull answering 500 the comment is the one without team values, and the job exits 0", async () => {
    // The comment of a run with no team values is the comment this feature must leave alone.
    const plain = await runAction({});
    expect(plain.code).toBe(0);
    const without = github.comments[0]?.body ?? "";
    expect(without).not.toContain("other open change");

    await serve(500);
    const r = await runAction(teamEnv());
    expect(r.code).toBe(0);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.body).toBe(without);
    expect(r.out).not.toContain("::error");
    expect(r.out).not.toContain(TEAM_TOKEN);
  }, 120_000);

  it("without the team values the comment has no line and no warning", async () => {
    await serve();
    const r = await runAction({});
    expect(r.code).toBe(0);
    expect(github.comments[0]?.body).not.toContain("other open change");
    expect(warnings(r.out)).toEqual([]);
  }, 120_000);
});
