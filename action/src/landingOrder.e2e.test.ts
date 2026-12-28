// End to end for the landing order step (`landing-order: block`): the script (action/src/landing-order-main.ts, bundled
// here the way tsup builds plugin/dist/landing-order.js) runs the real CLI against the fake protocol server and the fake
// GitHub API. No network beyond 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ChangeSet } from "../../packages/protocol/src/index.js";
import {
  type FakeServer,
  type FakeServerOptions,
  startFakeServer,
} from "../../packages/protocol/src/testing/index.js";
import { landingEndpointFor } from "./permissions.js";
import { type FakeGithub, type FakeGithubOptions, type FakePull, startFakeGithub } from "./testkit.js";

interface TestBundle {
  home: string;
  cleanup(): void;
}
// The shared helper (scripts/testBundle.ts) is outside this project's file list, so it is loaded by a computed path.
const helperPath = "../../scripts/testBundle.js";
const { bundlePlugin } = (await import(/* @vite-ignore */ helperPath)) as {
  bundlePlugin: (names: string[]) => Promise<TestBundle>;
};

const REPO = "octo/shop";
const GITHUB_TOKEN = "ghs_e2e-github-77aa";
const TEAM_TOKEN = "gct_e2e-team-41bd";
const A = 11;
const B = 12;
const C = 13;

let bundle: TestBundle;
let work: string;
let dir: string;
let data: string;
let pulls: FakePull[];
let serverOptions: FakeServerOptions;
let fake: FakeServer;
let github: FakeGithub;

const sha = (n: number, push = 0): string => `${n}${push}`.padStart(40, "a");
const sym = (name: string): string => `sym:${REPO}:src/${name}.ts#${name}`;

/** Pull request `n`: its own owner, the functions it changes and how much code depends on them. */
const changeSet = (n: number, nodes: string[], size: number): ChangeSet => ({
  id: `cs:pr:${REPO}#${n}`,
  repo: REPO,
  source: "pr",
  state: "in_review",
  ref: `#${n}`,
  head_ref: `feat/${n}`,
  base_branch: "main",
  nodes: nodes.map(sym),
  radius: Array.from({ length: size }, (_, i) => ({
    id: sym(`user${i}`),
    hop: 1,
    tier: "direct",
    via_hub: false,
  })),
  estimated: false,
  owner: `dev-${n}`,
  pr: n,
  head_sha: sha(n),
  created_at: "2026-11-20T09:15:00.000Z",
  updated_at: "2026-11-20T09:15:00.000Z",
  links: [],
});

const openPull = (n: number, from = REPO): FakePull => ({
  number: n,
  head: { sha: sha(n), repo: { full_name: from } },
  base: { repo: { full_name: REPO } },
});

const put = (...sets: ChangeSet[]): void => {
  for (const cs of sets) fake.state.changeSets.set(cs.id, cs);
};
/** Closes a pull request on GitHub, and on the server unless `onServer` is false. */
function close(n: number, onServer = true): void {
  pulls.splice(
    pulls.findIndex((p) => p.number === n),
    1,
  );
  if (onServer) fake.state.changeSets.delete(`cs:pr:${REPO}#${n}`);
}

async function start(extra: Partial<FakeGithubOptions> = {}): Promise<void> {
  github = await startFakeGithub({ token: GITHUB_TOKEN, pulls, ...extra });
}

function step(extra: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [join(bundle.home, "dist/landing-order.js")], {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? "",
        CODEPLUMB_PRECISE: "off",
        HOME: join(work, "home"),
        CLAUDE_PLUGIN_DATA: data,
        CODEPLUMB_CREDENTIALS_FILE: join(work, "no-credentials.json"),
        CODEPLUMB_BIN: join(bundle.home, "bin/codeplumb"),
        CODEPLUMB_TOKEN: GITHUB_TOKEN,
        CODEPLUMB_EVENT: "pull_request",
        CODEPLUMB_PR: String(A),
        CODEPLUMB_HEAD_REPO: REPO,
        CODEPLUMB_TEAM_SERVER: fake.url,
        CODEPLUMB_TEAM_ORG: "acme",
        CODEPLUMB_TEAM_TOKEN: TEAM_TOKEN,
        GITHUB_API_URL: github.url,
        GITHUB_REPOSITORY: REPO,
        ...extra,
      },
    });
    let out = "";
    const add = (b: Buffer): void => {
      out += b.toString("utf8");
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${out}`))));
  });
}

/** The newest check run on a pull request's current head, as `conclusion: title`. */
function check(n: number): string | undefined {
  const head = pulls.find((p) => p.number === n)?.head?.sha;
  const run = github.checkRuns.filter((r) => r.head_sha === head).at(-1);
  return run === undefined ? undefined : `${run.conclusion}: ${run.output.title}`;
}
const checks = (): (string | undefined)[] => [A, B, C].map(check);
const writes = (): number => github.calls.filter((c) => c.method !== "GET").length;

const RED_BOTH = `failure: Waiting for #${B} and #${C}`;
const RED_B = `failure: Waiting for #${B}`;
const GREEN = "success: Nothing to wait for";
const UNCHECKED = "neutral: Could not check the landing order";
const UNAVAILABLE = "neutral: Landing order is not available for this repository";

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "landing-order"]);
  work = mkdtempSync(join(tmpdir(), "codeplumb-landing-order-e2e-"));
  mkdirSync(join(work, "home"));
  dir = join(work, "shop");
  mkdirSync(dir);
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["remote", "add", "origin", `https://github.com/${REPO}.git`],
  ]) {
    if (spawnSync("git", args, { cwd: dir }).status !== 0) throw new Error(`git ${args[0]} failed`);
  }
}, 60_000);
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  bundle?.cleanup();
});

beforeEach(async () => {
  data = mkdtempSync(join(work, "data-"));
  pulls = [openPull(A), openPull(B), openPull(C)];
  serverOptions = { tokens: [TEAM_TOKEN], repo: REPO, org: "acme" };
  fake = await startFakeServer(serverOptions);
  // A changes what B and C change, and more code depends on A, so B and C land first.
  put(changeSet(A, ["slugify", "price"], 5), changeSet(B, ["slugify"], 1), changeSet(C, ["price"], 2));
});
afterEach(async () => {
  await fake.close().catch(() => undefined);
  await github?.close();
});

describe("the landing order step, end to end", () => {
  it("A waits for B and C; C closes, still red for B; B closes, green", async () => {
    await start();
    const out = await step();
    expect(checks()).toEqual([RED_BOTH, GREEN, GREEN]);
    expect(github.checkRuns[0]?.name).toBe("CodePlumb landing order");
    const red = github.checkRuns.find((r) => r.head_sha === sha(A));
    expect(red?.output.summary).toBe(
      [
        `- #${B} and this pull request both change \`slugify\`. Land #${B} first (less code depends on it).`,
        `- #${C} and this pull request both change \`price\`. Land #${C} first (less code depends on it).`,
        "",
        "This check updates when one of them closes. If it has a merge conflict when it closes, re-run the `landing-order` job of the latest workflow run. A repository admin can merge anyway.",
      ].join("\n"),
    );

    // Nothing changed, so nothing is written.
    let before = writes();
    await step();
    expect(writes()).toBe(before);

    // C closes without merging.
    close(C);
    await step();
    expect([check(A), check(B)]).toEqual([RED_B, GREEN]);
    expect(github.checkRuns.find((r) => r.head_sha === sha(A))?.output.summary).toContain(
      `This check updates when #${B} closes. If #${B} has a merge conflict when it closes, re-run the \`landing-order\` job of the latest workflow run.`,
    );

    close(B);
    before = writes();
    await step();
    expect(check(A)).toBe(GREEN);
    expect(writes()).toBe(before + 1);
    // Updated by id: still one run per head.
    expect(github.checkRuns).toHaveLength(3);

    for (const c of github.calls) {
      expect(landingEndpointFor(c.method, c.path), `${c.method} ${c.path}`).toBeDefined();
    }
    for (const text of [out, JSON.stringify(github.checkRuns)]) {
      expect(text).not.toContain(TEAM_TOKEN);
      expect(text).not.toContain(GITHUB_TOKEN);
    }
  }, 120_000);

  it("drops a blocker that closed on GitHub and is still open on the server", async () => {
    await start();
    await step();
    close(B, false);
    close(C, false);
    await step();
    expect(check(A)).toBe(GREEN);
  }, 120_000);

  it("uses the current head after a push, and creates the check there", async () => {
    await start();
    await step();
    pulls[0] = { ...openPull(A), head: { sha: sha(A, 1), repo: { full_name: REPO } } };
    expect(check(A)).toBeUndefined();
    await step();
    expect(check(A)).toBe(RED_BOTH);
    expect(github.checkRuns.filter((r) => r.head_sha === sha(A))).toHaveLength(1);
  }, 120_000);

  it("makes a pull request wait because another one shrank", async () => {
    await start();
    await step();
    expect(check(B)).toBe(GREEN);
    // Less code now depends on A than on B, so A lands first of the two, and B starts to wait although it did not change.
    put({ ...changeSet(A, ["slugify", "price"], 0), updated_at: "2026-11-21T09:15:00.000Z" });
    await step();
    expect(checks()).toEqual([GREEN, `failure: Waiting for #${A}`, `failure: Waiting for #${A}`]);
  }, 120_000);

  it("stops in a fork's own run; the next run gives the fork's head a neutral check", async () => {
    pulls.push(openPull(14, "someone/shop"));
    await start();
    const out = await step({ CODEPLUMB_HEAD_REPO: "someone/shop", CODEPLUMB_PR: "14" });
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(out).toContain("fork");
    expect(github.calls).toEqual([]);
    await step();
    expect(check(14)).toBe("neutral: Landing order is not checked for pull requests from forks");
    expect(checks()).toEqual([RED_BOTH, GREEN, GREEN]);
  }, 120_000);

  it("gives a pull request the server does not know a neutral check", async () => {
    await start();
    fake.state.changeSets.delete(`cs:pr:${REPO}#${B}`);
    await step();
    expect(checks()).toEqual([`failure: Waiting for #${C}`, UNCHECKED, GREEN]);
    fake.state.changeSets.delete(`cs:pr:${REPO}#${C}`);
    await step();
    expect(check(C)).toBe(UNCHECKED);
  }, 120_000);

  it("warns once about a refused update and goes on with the rest", async () => {
    await start({ refuseChecks: 403 });
    const out = await step();
    const warnings = out.split("\n").filter((l) => l.startsWith("::warning"));
    expect(warnings).toEqual([expect.stringContaining('"checks: write"')]);
    expect(github.calls.filter((c) => c.method === "POST")).toHaveLength(3);
  }, 120_000);

  it("is neutral on every head when the server is down, and recomputes when it is back", async () => {
    await start();
    const down = { CODEPLUMB_TEAM_SERVER: "http://127.0.0.1:1", CODEPLUMB_PR: String(B) };
    // No head has a check yet.
    const out = await step(down);
    expect(checks()).toEqual([UNCHECKED, UNCHECKED, UNCHECKED]);
    expect(out).toContain("::warning title=CodePlumb::could not ask the team server");
    expect(out).not.toContain(TEAM_TOKEN);
    await step();
    expect(checks()).toEqual([RED_BOTH, GREEN, GREEN]);
    await step(down);
    expect(checks()).toEqual([UNCHECKED, UNCHECKED, UNCHECKED]);
  }, 120_000);

  it("is neutral on every head with deep collisions off, also one with no check yet", async () => {
    await start();
    await step();
    serverOptions.features = [];
    pulls[2] = { ...openPull(C), head: { sha: sha(C, 1), repo: { full_name: REPO } } };
    await step();
    expect(checks()).toEqual([UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]);
  }, 120_000);
});
