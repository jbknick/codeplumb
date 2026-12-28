// The open pull request overlap (issue #430): the section's text, and `run` on a small git repository with a stand-in
// CLI, a bare repository that serves `refs/pull/*/head` and the fake GitHub API. No network beyond 127.0.0.1.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildComment, type CommentInput, OVERLAP_BESIDE } from "./comment.js";
import { NO_RECIPE } from "./recipe.js";
import { defaultExec, type Exec, run } from "./run.js";
import { sampleDuplicates, sampleReview } from "./sample.js";
import { type FakeGithub, type FakeGithubOptions, type FakePull, startFakeGithub } from "./testkit.js";

const REPO = "octo/repo";
const TOKEN = "ghs_unit-github-430b";

let work: string;
let dir: string;
let base: string;
let head: string;
let fake: FakeGithub | undefined;
let server: Server | undefined;

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "T",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "T",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const touch = (...paths: string[]): void => {
  for (const p of paths) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    appendFileSync(join(dir, p), "x\n");
  }
};
const commit = (message: string): string => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
};
function pullRequest(n: number, ...paths: string[]): void {
  git(dir, "checkout", "-q", "--detach", base);
  touch(...paths);
  commit(`pull ${n}`);
  git(dir, "push", "-q", join(work, "server", `${REPO}.git`), `HEAD:refs/pull/${n}/head`);
  git(dir, "checkout", "-q", "feature");
}

const OWN = ["a.ts", "gen/out.ts", "CHANGELOG.md", "docs/changelog", "web/yarn.lock", "b.ts"];

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "codeplumb-overlap-test-"));
  dir = join(work, "repo");
  const bare = join(work, "server", `${REPO}.git`);
  mkdirSync(dir);
  mkdirSync(bare, { recursive: true });
  git(bare, "init", "-q", "--bare", "-b", "main");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "readme"), "x\n");
  base = commit("base");
  git(dir, "push", "-q", bare, "HEAD:refs/heads/main");
  git(dir, "checkout", "-q", "-b", "feature");
  touch(...OWN);
  head = commit("head");
  pullRequest(2, ...OWN);
  pullRequest(3, "b.ts");
  // Untracked, as the ignore file of the checkout.
  mkdirSync(join(dir, ".codeplumb"));
  writeFileSync(
    join(dir, ".codeplumb/ignore.json"),
    JSON.stringify({
      version: 1,
      entries: [{ glob: "gen/**", kind: "generated", reason: "generated code", source: "user" }],
    }),
  );
});
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  rmSync(work, { recursive: true, force: true });
});

const PULLS: FakePull[] = [
  { number: 2, files: OWN.map((filename) => ({ filename })) },
  { number: 3, files: [{ filename: "b.ts" }] },
];

interface Child {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}
interface Options {
  github?: FakeGithubOptions;
  env?: Record<string, string>;
  headRepo?: string;
  team?: { code: number; stdout: string };
  limitMs?: number;
  /** Milliseconds to hold back a GitHub answer. */
  delay?: (path: string) => number;
}

async function runWith(options: Options = {}) {
  await fake?.close();
  const api = await startFakeGithub({ token: TOKEN, pulls: PULLS, ...options.github });
  fake = api;
  const children: Child[] = [];
  const lines: string[] = [];
  const exec: Exec = async (file, args, cwd, env, timeoutMs) => {
    children.push({ file, args, env: env ?? process.env });
    if (file === "git") return defaultExec(file, args, cwd, env, timeoutMs);
    if (args[0] === "team") {
      const team = args[1] === "collisions" ? options.team : undefined;
      return { code: 1, stdout: "", stderr: "not linked", ...team };
    }
    const json = args[0] === "review" ? sampleReview() : sampleDuplicates();
    return { code: 0, stdout: JSON.stringify(json), stderr: "" };
  };
  const eventPath = join(work, "event.json");
  writeFileSync(
    eventPath,
    JSON.stringify({
      number: 7,
      pull_request: {
        number: 7,
        base: { sha: base, ref: "main", repo: { full_name: REPO } },
        head: { sha: head, ref: "feature", repo: { full_name: options.headRepo ?? REPO } },
        user: { login: "ana" },
      },
    }),
  );
  const result = await run(
    {
      PATH: process.env.PATH,
      CODEPLUMB_PRECISE: "off",
      HOME: work,
      CODEPLUMB_BIN: "codeplumb",
      CODEPLUMB_TOKEN: TOKEN,
      GITHUB_TOKEN: TOKEN,
      GH_TOKEN: TOKEN,
      GITHUB_API_URL: api.url,
      GITHUB_REPOSITORY: REPO,
      GITHUB_SERVER_URL: `file://${join(work, "server")}`,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_STEP_SUMMARY: join(work, "summary.md"),
      ...options.env,
    },
    {
      exec,
      cwd: dir,
      log: (l) => lines.push(l),
      sleep: async () => undefined,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        lines.push(`${init?.method} ${path}`);
        const res = await fetch(url, init);
        const ms = options.delay?.(path) ?? 0;
        if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
        return res;
      },
      overlapLimitMs: options.limitMs,
    },
  );
  expect(git(dir, "for-each-ref", "refs/codeplumb/")).toBe("");
  expect(lines.join("\n")).not.toContain(TOKEN);
  const section = result.body
    .split("\n")
    .filter((l) => /^- #\d/.test(l))
    .map((l) => l.slice(2));
  const overlapLines = lines.filter((l) => l.includes("overlap"));
  return { result, api, children, section, lines, overlapLines };
}

const BOTH = [
  "#2 changes `a.ts` and `b.ts`, which this pull request also changes",
  "#3 changes `b.ts`, which this pull request also changes",
];
const pullCalls = (api: FakeGithub): string[] =>
  api.calls.filter((c) => c.path.includes("/pulls")).map((c) => c.path);

describe("the overlap in run", () => {
  it("leaves out lockfiles, changelogs and ignored paths, by git and by the API", async () => {
    const byGit = await runWith();
    expect(byGit.section).toEqual(BOTH);
    expect(pullCalls(byGit.api)).toEqual(["/repos/octo/repo/pulls"]);

    const byApi = await runWith({ env: { GITHUB_SERVER_URL: "" } });
    expect(byApi.section).toEqual(BOTH);
    expect(pullCalls(byApi.api)).toHaveLength(3);
  });

  it("puts the token in no argument, and in the environment of the fetch only", async () => {
    const { children, section } = await runWith();
    expect(section).toEqual(BOTH);
    const fetches = children.filter((c) => c.file === "git" && c.args.includes("fetch"));
    expect(fetches).toHaveLength(1);
    for (const c of children) {
      expect(c.args.join(" ")).not.toContain(TOKEN);
      const holds = Object.values(c.env).some((v) => v?.includes(TOKEN));
      // Also with the token in the workflow's own GITHUB_TOKEN and GH_TOKEN, as `runWith` sets them.
      expect(holds, `${c.file} ${c.args.join(" ")}`).toBe(fetches.includes(c));
    }
  });

  it("warns once about a personal token, before the first GitHub call, and checks the first answer's scopes", async () => {
    const token = "ghp_unit-personal-430c";
    const r = await runWith({ github: { token, scopes: "repo" }, env: { CODEPLUMB_TOKEN: token } });
    expect(r.section).toEqual(BOTH);
    const at = (text: string) => r.lines.flatMap((l, i) => (l.includes(text) ? [i] : []));
    const personal = at("is not the workflow token");
    const scopes = at("github-token can write");
    expect(personal).toHaveLength(1);
    expect(scopes).toHaveLength(1);
    expect(personal[0]).toBeLessThan(at("GET /repos/octo/repo/pulls")[0] as number);
    // The overlap's list answer is the one checked: the warning is there before the comment calls.
    expect(scopes[0]).toBeLessThan(at("GET /repos/octo/repo/issues")[0] as number);

    const none = await runWith({ env: { CODEPLUMB_TOKEN: "" }, github: { scopes: "repo" } });
    expect(none.lines.filter((l) => l.startsWith("::warning"))).toEqual([]);
  });

  it("sends no further file request after a 429", async () => {
    const pulls = Array.from({ length: 12 }, (_, i) => ({ number: i + 2, files: [{ filename: "b.ts" }] }));
    const r = await runWith({
      github: { pulls, refuseFiles: { 2: 429 } },
      env: { GITHUB_SERVER_URL: "" },
      // The other answers arrive after the 429.
      delay: (path) => (path.endsWith("/files") && !path.endsWith("/pulls/2/files") ? 200 : 0),
    });
    expect(r.section).toEqual([]);
    expect(r.overlapLines).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(pullCalls(r.api).filter((p) => p.endsWith("/files"))).toHaveLength(5);
  });

  it("asks the API when the fetch is refused, and skips a pull request whose files cannot be read", async () => {
    // #4 has no ref in the repository, so the whole fetch fails; its file list fails too.
    const r = await runWith({
      github: { pulls: [...PULLS, { number: 4 }], refuseFiles: { 4: 403 } },
    });
    expect(r.section).toEqual(BOTH);
    expect(pullCalls(r.api)).toHaveLength(4);
    expect(r.overlapLines).toEqual([]);
  });

  it("logs one line for a refused list, and none for 429 or a low rate limit", async () => {
    for (const status of [401, 403, 404]) {
      const r = await runWith({ github: { refusePulls: status } });
      expect(r.section).toEqual([]);
      expect(r.overlapLines).toHaveLength(1);
    }
    for (const github of [{ refusePulls: 429 }, { rateLimitRemaining: 199 }]) {
      const r = await runWith({ github });
      expect(r.section).toEqual([]);
      expect(r.overlapLines).toEqual([]);
    }
    const enough = await runWith({ github: { rateLimitRemaining: 200 } });
    expect(enough.section).toEqual(BOTH);
  });

  it("is not looked up for a fork, without a token, or in check mode", async () => {
    const skipped: Options[] = [
      { headRepo: "someone/repo" },
      { env: { CODEPLUMB_TOKEN: "" } },
      { env: { CODEPLUMB_MODE: "check" } },
    ];
    for (const options of skipped) {
      const r = await runWith(options);
      expect(pullCalls(r.api)).toEqual([]);
      expect(r.section).toEqual([]);
    }
  });

  const TEAM_ENV = {
    CODEPLUMB_TEAM_SERVER: "http://127.0.0.1:1",
    CODEPLUMB_TEAM_ORG: "acme",
    CODEPLUMB_TEAM_TOKEN: "team-token",
  };

  it("is looked up beside a collisions answer, and when that call failed", async () => {
    const answered = await runWith({ env: TEAM_ENV, team: { code: 0, stdout: '{"collisions":[]}' } });
    expect(answered.section).toEqual(BOTH);
    // No collisions section, so no line about one.
    expect(answered.result.body).not.toContain(OVERLAP_BESIDE);
    const failed = await runWith({ env: TEAM_ENV, team: { code: 1, stdout: "" } });
    expect(failed.section).toEqual(BOTH);
    expect(failed.result.body).not.toContain(OVERLAP_BESIDE);
  });

  it("prints the section for a shared Markdown file under an empty collisions answer", async () => {
    git(dir, "checkout", "-q", "feature");
    touch("guide.md");
    head = commit("guide");
    pullRequest(4, "guide.md");
    const r = await runWith({
      env: TEAM_ENV,
      team: { code: 0, stdout: '{"collisions":[]}' },
      github: { pulls: [{ number: 4, files: [{ filename: "guide.md" }] }] },
    });
    expect(r.section).toEqual(["#4 changes `guide.md`, which this pull request also changes"]);
    expect(r.result.body).not.toContain("### Collisions");
  });

  it("keeps the collisions section, the hand-over file and the result when the lookup fails beside it", async () => {
    const row = {
      a: "cs:pr:octo/repo#2",
      b: "cs:pr:octo/repo#7",
      tier: "direct",
      nodes: ["file:octo/repo:a.ts"],
      nodes_total: 1,
    };
    const env = { ...TEAM_ENV, RUNNER_TEMP: join(work, "temp") };
    const team = { code: 0, stdout: JSON.stringify({ collisions: [row] }) };
    const r = await runWith({ env, team, github: { refusePulls: 403 } });
    expect(r.overlapLines).toHaveLength(1);
    expect(r.result.body).toContain("### Collisions with open changes (1)");
    expect(r.result.body).not.toContain("### Overlap");
    expect(r.result.comment).toBe("created");
    expect(r.result.boundaryCheck).toBe("off");
    const file = readFileSync(join(work, "temp", "codeplumb", "collisions.json"), "utf8");
    expect(JSON.parse(file)).toEqual({ collisions: [row], collisions_total: 1 });
  });

  it("gives no child of git the team token, also with the team values set", async () => {
    const { children, section } = await runWith({
      env: TEAM_ENV,
      team: { code: 0, stdout: '{"collisions":[]}' },
    });
    expect(section).toEqual(BOTH);
    const gits = children.filter((c) => c.file === "git");
    expect(gits.filter((c) => c.args.includes("fetch"))).toHaveLength(1);
    for (const c of gits) {
      expect(Object.values(c.env), c.args.join(" ")).not.toContain("team-token");
      expect(c.args.join(" ")).not.toContain("team-token");
    }
  });

  it("kills a fetch that hangs at the time limit, and still posts the comment", async () => {
    let closed = 0;
    let asked = 0;
    // Takes git's request and never answers.
    server = createServer((req) => {
      asked++;
      req.socket.on("close", () => closed++);
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const started = Date.now();
    const r = await runWith({ env: { GITHUB_SERVER_URL: url }, limitMs: 3_000 });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(asked).toBeGreaterThan(0);
    // git's helper held the connection, so this shows it died with git.
    await expect.poll(() => closed).toBeGreaterThan(0);
    expect(r.result.comment).toBe("created");
    expect(r.section).toEqual([]);
    expect(r.overlapLines).toEqual([
      "codeplumb-action: open pull request overlap left out: it took over 3 s",
    ]);
  }, 30_000);
});

const input = (over: Partial<CommentInput> = {}): CommentInput => ({
  review: sampleReview(),
  duplicates: sampleDuplicates(),
  recipe: NO_RECIPE,
  embed: false,
  ...over,
});

describe("the overlap section", () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ number: i + 1, paths: ["a.ts"] }));

  it("is absent, and the body byte-identical, with no overlap", () => {
    const plain = buildComment(input());
    expect(buildComment(input({ overlap: [] }))).toBe(plain);
    expect(buildComment(input({ overlap: null }))).toBe(plain);
  });

  it("lists at most 10 pull requests with the full count, and at most 3 paths each", () => {
    const body = buildComment(input({ overlap: many(12) }));
    expect(body).toContain("### Overlap with open pull requests (12)\n");
    expect(body).toContain("\n- #10 changes `a.ts`, which this pull request also changes\n- and 2 more\n");
    expect(body).not.toContain("- #11 ");

    const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
    const long = buildComment(input({ overlap: [{ number: 418, paths }] }));
    expect(long).toContain(
      "- #418 changes `a.ts`, `b.ts`, `c.ts` and 2 more files that this pull request also changes\n",
    );
  });

  it("shows a path as a code span only", () => {
    const body = buildComment(input({ overlap: [{ number: 1, paths: ["a`\n@team.ts"] }] }));
    const line = body.split("\n").find((l) => l.startsWith("- #1 ")) ?? "";
    expect(line.match(/`/g)).toHaveLength(2);
  });

  it("comes after crossings, and is dropped after consumers and notes", () => {
    const over = input({
      review: sampleReview({ symbols: 20, consumersPer: 5 }),
      overlap: many(3),
    });
    const full = buildComment(over);
    const at = (h: string) => full.indexOf(h);
    expect(at("### Overlap")).toBeGreaterThan(at("### Crossings"));
    expect(at("### Consumers")).toBeGreaterThan(at("### Overlap"));
    const goneAt = (h: string): number => {
      let limit = full.length;
      while (buildComment(over, limit).includes(h)) limit -= 20;
      return limit;
    };
    expect(goneAt("### Consumers")).toBeGreaterThan(goneAt("### Notes"));
    expect(goneAt("### Notes")).toBeGreaterThan(goneAt("### Overlap"));
    expect(goneAt("### Overlap")).toBeGreaterThan(goneAt("### Crossings"));
  });
});
