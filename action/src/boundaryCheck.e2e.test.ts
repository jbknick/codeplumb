// End to end for the boundary check: the script (action/src/main.ts, bundled here the way tsup builds
// plugin/dist/action.js) runs the real CLI (plugin/bin/codeplumb) on a copy of fixtures/overlay-groups indexed at a head
// commit whose function in src/orders/ now calls one in src/catalog/, against the fake protocol server (holding the
// fixture's two groups) and the fake GitHub API. Three runs, one for each mode the server can be in: warn; check with
// a crossing, which fails the job after the comment is up; and check with the server answering 500, which never fails
// it. The comments and the summary are compared byte for byte with action/fixtures/ (UPDATE_ACTION_SNAPSHOT=1 rewrites
// them; review the diff). The commits have fixed dates, so their short hashes in the comment are the same every time.
// No network beyond 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Group } from "../../packages/core/src/index.js";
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
const REPO = "acme/overlay-groups";
const FIXTURES = join(root, "action/fixtures");
const GITHUB_TOKEN = "ghs_e2e-github-3f6a";
const TEAM_TOKEN = "gct_e2e-team-8c41";
const GROUPS = JSON.parse(readFileSync(join(root, "fixtures/overlay-groups/groups.json"), "utf8")) as Group[];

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
    CODEPLUMB_PRECISE: "off",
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
      number: 1,
      pull_request: {
        number: 1,
        base: { sha: base, repo: { full_name: REPO } },
        head: { sha: head, repo: { full_name: REPO } },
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

/** The fake team server holding the fixture's groups, with the repo's boundary mode, and a status for every pull when given. */
async function serve(mode: "warn" | "check", pullStatus?: number): Promise<void> {
  fake = await startFakeServer({
    tokens: [TEAM_TOKEN],
    repo: REPO,
    org: "acme",
    ...(pullStatus === undefined ? {} : { pullStatus }),
  });
  fake.state.groups.set(REPO, new Map(GROUPS.map((g) => [g.id, g])));
  fake.state.setBoundaryMode(REPO, mode);
}

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "action"]);
  home = bundle.home;
  work = mkdtempSync(join(tmpdir(), "codeplumb-team-boundaries-e2e-"));
  mkdirSync(join(work, "home"));
  dir = join(work, "overlay-groups");
  if (spawnSync("cp", ["-R", join(root, "fixtures/overlay-groups"), dir]).status !== 0) {
    throw new Error("cannot copy the fixture");
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "remote", "add", "origin", `https://github.com/${REPO}.git`);
  git(dir, "add", "-A", "-f");
  git(dir, "commit", "-q", "-m", "base");
  base = git(dir, "rev-parse", "HEAD");
  // The head: totalDue in src/orders/ now calls formatPrice in src/catalog/, which Orders does not list.
  writeFileSync(
    join(dir, "src/orders/invoice.ts"),
    readFileSync(join(root, "fixtures/overlay-groups/invoice.edited.txt")),
  );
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

const read = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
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
const outputOf = (): string => read(join(work, `output-${runs}.txt`));
const summaryOf = (): string => read(join(work, `summary-${runs}.md`));

describe("the boundary check, end to end", () => {
  it("server mode warn: exit 0, and the comment is the committed one with no status line", async () => {
    await serve("warn");
    const r = await runAction(teamEnv());
    expect(r.code).toBe(0);
    expect(github.comments).toHaveLength(1);
    expectFixture("comment-warn.md", github.comments[0]?.body ?? "");
    expect(github.comments[0]?.body).toContain("### Team boundaries (1)");
    expect(github.comments[0]?.body).not.toContain("Boundary check");
    expect(summaryOf()).toBe("");
    expect(outputOf()).not.toContain("boundary-check");
    expect(r.out).not.toContain("::error");
    expect(warnings(r.out)).toEqual([]);
  }, 120_000);

  it("server mode check with a crossing: exit 1 after the comment, with the summary and the output", async () => {
    await serve("check");
    const r = await runAction(teamEnv());
    expect(r.code).toBe(1);
    // The comment was posted before the exit, once, and it is not a failure comment.
    expect(github.comments).toHaveLength(1);
    expect(github.calls.filter((c) => c.method === "POST").map((c) => c.status)).toEqual([201]);
    const body = github.comments[0]?.body ?? "";
    expectFixture("comment-check-failed.md", body);
    expect(body).toContain("Boundary check: failed (1 crossing)");
    expect(body).not.toContain("the analysis failed");
    expectFixture("summary-check-failed.md", summaryOf());
    expect(outputOf()).toContain("boundary-check=failed\n");
    // The failure is a result: no `::error` line from the failure path, and the log says why in one plain line.
    expect(r.out).not.toContain("::error");
    expect(r.out).toContain("codeplumb-action: boundary check failed");
    expect(warnings(r.out)).toEqual([]);
    expect(r.out).not.toContain(TEAM_TOKEN);
    expect(body + summaryOf()).not.toContain(TEAM_TOKEN);
  }, 120_000);

  it("server mode check but the server answers 500: exit 0, a warning, no status line", async () => {
    await serve("check", 500);
    const r = await runAction(teamEnv());
    expect(r.code).toBe(0);
    const body = github.comments[0]?.body ?? "";
    expect(body).toContain("## CodePlumb: what this pull request changes");
    expect(body).not.toContain("Team boundaries");
    expect(body).not.toContain("Boundary check");
    expect(body).not.toContain("the analysis failed");
    expect(warnings(r.out)).toHaveLength(1);
    expect(warnings(r.out)[0]).toMatch(/^::warning title=CodePlumb::team boundaries unavailable: /);
    expect(summaryOf()).toBe("");
    expect(outputOf()).not.toContain("boundary-check");
    expect(r.out).not.toContain("::error");
  }, 120_000);

  it("server mode check with the input off: exit 0, as for warn", async () => {
    await serve("check");
    const r = await runAction({ ...teamEnv(), CODEPLUMB_TEAM_BOUNDARY_CHECK: "off" });
    expect(r.code).toBe(0);
    expectFixture("comment-warn.md", github.comments[0]?.body ?? "");
    expect(summaryOf()).toBe("");
  }, 120_000);
});
