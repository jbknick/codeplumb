// End to end for the whole chain: the comment step (the built action.js, the real CLI, the fake GitHub API) writes
// $RUNNER_TEMP/codeplumb-origin.json for a fix pull request, then the upload step (the built upload.js) in the same
// temporary directory sends that file to the protocol package's fake team server through the real CLI. Nothing is
// stubbed: the file is the one the comment step wrote. No network beyond 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildHistory, type History } from "../../packages/core/src/origin/testkit.js";
import { BugOriginReportSchema } from "../../packages/protocol/src/origin.js";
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

const REPO = "fixture/slugs";
const GITHUB_TOKEN = "ghs_e2e-github-77aa";
const TEAM_TOKEN = "gct_e2e-chain-31bc";
const TITLE = "fix: keep underscores in slugs";
const SLUG = (regex: string): string =>
  `export function slugify(input: string): string {\n  const lower = input.toLowerCase();\n  const dashed = lower.replace(/\\s+/g, "-");\n  return dashed.replace(${regex}, "");\n}\n`;

let bundle: TestBundle;
let home: string;
let wrapped: string;
let work: string;
let history: History;
let checkout: string;
let base: string;
let head: string;
let data: string;
let github: FakeGithub;
let team: FakeServer;
let argsLog: string;

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "E2E",
      GIT_AUTHOR_EMAIL: "e2e@example.invalid",
      GIT_COMMITTER_NAME: "E2E",
      GIT_COMMITTER_EMAIL: "e2e@example.invalid",
      GIT_AUTHOR_DATE: "2026-06-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-06-01T00:00:00Z",
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
};

const baseEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  CODEPLUMB_PRECISE: "off",
  HOME: join(work, "home"),
  CLAUDE_PLUGIN_DATA: data,
  CODEPLUMB_CREDENTIALS_FILE: join(work, "no-credentials.json"),
});

function runScript(script: string, env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("node", [script], { cwd: checkout, env: { ...baseEnv(), ...env } });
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

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "action", "upload"]);
  home = bundle.home;
  work = mkdtempSync(join(tmpdir(), "codeplumb-origin-chain-e2e-"));
  mkdirSync(join(work, "home"));
  // A home whose bin/codeplumb logs its arguments and runs the real CLI: the upload step runs it by that path.
  wrapped = join(work, "wrapped-home");
  mkdirSync(join(wrapped, "bin"), { recursive: true });
  argsLog = join(work, "args.log");
  writeFileSync(
    join(wrapped, "bin/codeplumb"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${argsLog}"\nexec "${join(home, "bin/codeplumb")}" "$@"\n`,
  );
  chmodSync(join(wrapped, "bin/codeplumb"), 0o755);
  history = buildHistory([
    {
      label: "init",
      message: "Initial commit",
      files: { "package.json": '{"name":"slugs","private":true}' },
    },
    {
      label: "slug",
      merge: {
        pr: 12,
        from: "feat/slugs",
        title: "Add slugify",
        commits: [
          { label: "slug-commit", message: "Add slugify", files: { "src/slug.ts": SLUG("/[^a-z0-9-]/g") } },
        ],
      },
    },
    { label: "docs", message: "Update the notes", files: { "NOTES.md": "notes\n" } },
  ]);
  base = history.shas.docs as string;
  // The fix pull request: its head commit edits the line, and the checkout is the merge of it into the base.
  git(history.dir, "checkout", "-q", "-b", "fix/slug");
  writeFileSync(join(history.dir, "src/slug.ts"), SLUG("/[^a-z0-9_-]/g"));
  git(history.dir, "add", "-A");
  git(history.dir, "commit", "-q", "-m", "fix: keep underscores in slugs");
  head = git(history.dir, "rev-parse", "HEAD");
  git(history.dir, "checkout", "-q", "-b", "merge-ref", base);
  git(history.dir, "merge", "-q", "--no-ff", "-m", "Merge the fix into the base", head);
  checkout = history.dir;
  git(history.dir, "remote", "add", "origin", `https://github.com/${REPO}.git`);
}, 120_000);

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  history?.cleanup();
  bundle?.cleanup();
});

beforeEach(async () => {
  data = mkdtempSync(join(work, "data-"));
  writeFileSync(argsLog, "");
  github = await startFakeGithub({
    token: GITHUB_TOKEN,
    pullFacts: { 13: { title: TITLE, labels: ["bug"], closes: [] } },
  });
  team = await startFakeServer({ tokens: [TEAM_TOKEN], repo: REPO });
  const init = spawnSync(join(home, "bin/codeplumb"), ["init"], {
    cwd: checkout,
    encoding: "utf8",
    env: baseEnv(),
  });
  if (init.status !== 0) throw new Error(`codeplumb init failed: ${init.stderr}`);
}, 120_000);
afterEach(async () => {
  await github.close();
  await team.close();
});

describe("the comment step, then the upload step, in one job", () => {
  it("uploads exactly the report the comment step wrote, and the CLI is given the event's head", async () => {
    const temp = mkdtempSync(join(work, "temp-"));
    const eventPath = join(work, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        number: 13,
        pull_request: {
          number: 13,
          title: TITLE,
          base: { sha: base, ref: "main", repo: { full_name: REPO } },
          head: { sha: head, ref: "fix/slug", repo: { full_name: REPO } },
          user: { login: "ana" },
        },
      }),
    );
    const comment = await runScript(join(home, "dist/action.js"), {
      CODEPLUMB_BIN: join(home, "bin/codeplumb"),
      CODEPLUMB_HOME: home,
      CODEPLUMB_TOKEN: GITHUB_TOKEN,
      GITHUB_API_URL: github.url,
      GITHUB_REPOSITORY: REPO,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: join(work, "output.txt"),
      GITHUB_STEP_SUMMARY: join(work, "summary.md"),
      RUNNER_TEMP: temp,
    });
    expect(comment.code).toBe(0);
    const file = join(temp, "codeplumb-origin.json");
    const written = BugOriginReportSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    expect(written.fix.pr).toBe(13);

    const upload = await runScript(join(home, "dist/upload.js"), {
      CODEPLUMB_HOME: wrapped,
      GITHUB_REPOSITORY: REPO,
      RUNNER_TEMP: temp,
      CODEPLUMB_SERVER: team.url,
      CODEPLUMB_ORG: "acme",
      CODEPLUMB_TOKEN: TEAM_TOKEN,
      CODEPLUMB_EVENT: "pull_request",
      CODEPLUMB_EVENT_ACTION: "synchronize",
      CODEPLUMB_PR: "13",
      CODEPLUMB_PR_BASE_SHA: base,
      CODEPLUMB_PR_HEAD_SHA: head,
      CODEPLUMB_PR_OWNER: "ana",
      CODEPLUMB_PR_TITLE: TITLE,
      CODEPLUMB_PR_HEAD_REF: "fix/slug",
      CODEPLUMB_PR_BASE_BRANCH: "main",
      CODEPLUMB_PR_CREATED_AT: "2026-06-01T00:00:00Z",
      CODEPLUMB_HEAD_REPO: REPO,
    });
    expect(upload.code).toBe(0);
    expect(upload.out).toContain("codeplumb-upload: bug-origin report uploaded (PR #13)");
    expect(upload.out).not.toContain(TEAM_TOKEN);
    const stored = team.state.bugOrigins(REPO);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.pr).toBe(13);
    expect(stored[0]?.report).toEqual(written);
    expect(stored[0]?.explanation).toBeNull();
    const originRuns = readFileSync(argsLog, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("origin "));
    expect(originRuns).toEqual([`origin --pr 13 --report ${file} --head ${head} --upload`]);
  }, 240_000);
});
