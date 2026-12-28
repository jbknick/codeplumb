// End to end for the possible causes section: the script (action/src/main.ts, bundled the way tsup builds
// plugin/dist/action.js) runs the real CLI (plugin/bin/codeplumb) on a temporary git history built in the test (a pull
// request merged earlier wrote the line that a later fix pull request changes), checked out as the merge ref of the fix
// the way `pull_request` does by default, against the fake GitHub API (its REST and GraphQL calls). No network beyond
// 127.0.0.1 and nothing from any real repository.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildHistory, type History } from "../../packages/core/src/origin/testkit.js";
import { BugOriginReportSchema } from "../../packages/protocol/src/origin.js";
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
const SLUG = (regex: string): string =>
  `export function slugify(input: string): string {\n  const lower = input.toLowerCase();\n  const dashed = lower.replace(/\\s+/g, "-");\n  return dashed.replace(${regex}, "");\n}\n`;

let bundle: TestBundle;
let home: string;
let work: string;
let history: History;
let checkout: string;
let shallow: string;
let base: string;
let head: string;
let data: string;
let github: FakeGithub;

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
interface Ran {
  code: number;
  out: string;
  temp: string;
}
function runAction(
  cwd: string,
  opts: { pr: number; title: string; extra?: Record<string, string>; temp?: string } = { pr: 13, title: "" },
): Promise<Ran> {
  const eventPath = join(work, `event-${++runs}.json`);
  const temp = opts.temp ?? join(work, `temp-${runs}`);
  mkdirSync(temp, { recursive: true });
  writeFileSync(
    eventPath,
    JSON.stringify({
      number: opts.pr,
      pull_request: {
        number: opts.pr,
        title: opts.title,
        base: { sha: base, ref: "main", repo: { full_name: REPO } },
        head: { sha: head, ref: "fix/slug", repo: { full_name: REPO } },
        user: { login: "ana" },
      },
    }),
  );
  return new Promise((resolve) => {
    const child = spawn("node", [join(home, "dist/action.js")], {
      cwd,
      env: childEnv({
        CODEPLUMB_BIN: join(home, "bin/codeplumb"),
        CODEPLUMB_HOME: home,
        CODEPLUMB_TOKEN: GITHUB_TOKEN,
        GITHUB_API_URL: github.url,
        GITHUB_REPOSITORY: REPO,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: join(work, `output-${runs}.txt`),
        GITHUB_STEP_SUMMARY: join(work, `summary-${runs}.md`),
        RUNNER_TEMP: temp,
        ...opts.extra,
      }),
    });
    let out = "";
    child.stdout.on("data", (b: Buffer) => {
      out += b.toString("utf8");
    });
    child.stderr.on("data", (b: Buffer) => {
      out += b.toString("utf8");
    });
    child.on("close", (code) => resolve({ code: code ?? 1, out, temp }));
  });
}

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "action"]);
  home = bundle.home;
  work = mkdtempSync(join(tmpdir(), "codeplumb-origin-e2e-"));
  mkdirSync(join(work, "home"));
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
  // The same checkout as a shallow clone (deep enough for the review to run, as a checkout step without fetch-depth: 0 and
  // a few commits of depth can leave): it holds the merge commit, the two parents and the fix's own parent.
  shallow = join(work, "shallow");
  git(work, "clone", "-q", "--depth", "3", `file://${checkout}`, shallow);
}, 120_000);

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  history?.cleanup();
  bundle?.cleanup();
});

beforeEach(async () => {
  data = mkdtempSync(join(work, "data-"));
  github = await startFakeGithub({
    token: GITHUB_TOKEN,
    pullFacts: {
      13: { title: "fix: keep underscores in slugs", labels: ["bug"], closes: [] },
      14: { title: "Add a changelog", labels: ["docs"], closes: [{ labels: ["enhancement"] }] },
    },
  });
  // The index of the checkout, as the Action's index step leaves it.
  for (const dir of [checkout, shallow]) {
    const init = spawnSync(join(home, "bin/codeplumb"), ["init"], {
      cwd: dir,
      encoding: "utf8",
      env: childEnv({}),
    });
    if (init.status !== 0) throw new Error(`codeplumb init failed: ${init.stderr}`);
  }
}, 120_000);
afterEach(async () => {
  await github.close();
});

const warnings = (out: string): string[] => out.split("\n").filter((l) => l.startsWith("::warning"));
const TITLE = "fix: keep underscores in slugs";

describe("the possible causes section, end to end", () => {
  it("a fix pull request gets one comment with the section, and a second run updates the same comment", async () => {
    const first = await runAction(checkout, { pr: 13, title: TITLE });
    expect(first.code).toBe(0);
    expect(warnings(first.out)).toEqual([]);
    expect(first.out).not.toContain("::error");
    expect(github.comments).toHaveLength(1);
    const body = github.comments[0]?.body ?? "";
    const section = body.slice(body.indexOf("<details>\n<summary>Possible causes of this bug</summary>"));
    expect(
      section.startsWith(
        "<details>\n<summary>Possible causes of this bug</summary>\n\nThis looks like a fix (bug label, title).",
      ),
    ).toBe(true);
    // The first line is the most likely cause: the pull request that wrote the fixed line.
    const lines = body.match(/^\d+\. .*$/gm) ?? [];
    expect(lines[0]).toMatch(
      /^1\. #12 Add slugify \(merged \d{4}-\d{2}-\d{2}\): last wrote 100% of the fixed lines; edited the fixed function$/,
    );
    expect(body).not.toContain("E2E");
    expect(body).not.toContain("e2e@example.invalid");

    // The report is left for a later step: the report of this pull request, the first candidate the same.
    const file = join(first.temp, "codeplumb-origin.json");
    const written = readFileSync(file, "utf8");
    const report = BugOriginReportSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    expect(report.fix.pr).toBe(13);
    expect(report.fix.head).toBe(head);
    expect(report.likely[0]?.key).toBe("pr:12");

    const second = await runAction(checkout, { pr: 13, title: TITLE, temp: first.temp });
    expect(second.code).toBe(0);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.body).toBe(body);
    // The second run read the file: it is the same bytes (a new run of the CLI writes the same ones, but not through a file that exists).
    expect(readFileSync(file, "utf8")).toBe(written);
    expect(second.out).toContain("possible causes took");
    expect(github.calls.filter((c) => c.method === "POST" && c.path.endsWith("/comments"))).toHaveLength(1);
    expect(github.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  }, 180_000);

  it("a pull request that is not a fix gets no section and leaves no file", async () => {
    const r = await runAction(checkout, { pr: 14, title: "Add a changelog" });
    expect(r.code).toBe(0);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.body).not.toContain("Possible causes");
    expect(warnings(r.out)).toEqual([]);
    expect(existsSync(join(r.temp, "codeplumb-origin.json"))).toBe(false);
  }, 180_000);

  it("origin off gives the comment of a pull request that is not a fix", async () => {
    const off = await runAction(checkout, { pr: 13, title: TITLE, extra: { CODEPLUMB_ORIGIN: "off" } });
    expect(off.code).toBe(0);
    expect(github.comments[0]?.body).not.toContain("Possible causes");
    expect(github.graphql).toEqual([]);
    expect(existsSync(join(off.temp, "codeplumb-origin.json"))).toBe(false);
  }, 180_000);

  it("a shallow checkout gets the note, no warning and no file", async () => {
    const r = await runAction(shallow, { pr: 13, title: TITLE });
    expect(r.code).toBe(0);
    const body = github.comments[0]?.body ?? "";
    expect(body).toContain(
      "Possible causes could not be computed: this checkout is shallow. Set fetch-depth: 0 on the checkout step.",
    );
    expect(warnings(r.out)).toEqual([]);
    expect(existsSync(join(r.temp, "codeplumb-origin.json"))).toBe(false);
  }, 180_000);

  it("a refused lookup leaves the section out with one warning and the same exit code", async () => {
    await github.close();
    github = await startFakeGithub({ token: GITHUB_TOKEN, refuseGraphql: 403 });
    const r = await runAction(checkout, { pr: 13, title: TITLE });
    expect(r.code).toBe(0);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.body).not.toContain("Possible causes");
    expect(warnings(r.out)).toHaveLength(1);
    expect(warnings(r.out)[0]).toContain("Possible causes of the bug are not shown");
    expect(r.out).not.toContain(GITHUB_TOKEN);
  }, 180_000);
});
