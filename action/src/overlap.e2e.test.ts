// End to end for the open pull request overlap of the comment (issue #430): the script (action/src/main.ts, bundled
// here the way tsup builds plugin/dist/action.js) runs the real CLI on a copy of fixtures/pnpm-turbo, against the fake
// GitHub API and a bare repository that serves `refs/pull/*/head`, over `file://` or over a `git http-backend` on
// 127.0.0.1 that asks for the token. The comment is compared byte for byte with action/fixtures/comment-overlap.md
// (UPDATE_ACTION_SNAPSHOT=1 rewrites it; review the diff). The commits have fixed dates, so their short hashes are the
// same every time. No network beyond 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TEAM_HINT } from "./comment.js";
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

const root = join(import.meta.dirname, "../..");
const REPO = "fixture/pnpm-turbo";
const TOKEN = "ghs_e2e-github-430a";
const BASIC = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;

let bundle: TestBundle | undefined;
let work: string;
let dir: string;
let shallow: string;
let base: string;
let head: string;
let github: FakeGithub | undefined;
const servers: Server[] = [];

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", args, {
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
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (message: string): string => {
  git(dir, "add", "-A", "-f", ":!.codeplumb");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
};

const UTILS = "packages/utils/src";
const touch = (path: string, n: number): void => appendFileSync(join(dir, path), `// ${n}\n`);
const move = (from: string, to: string): void => renameSync(join(dir, from), join(dir, to));

/** A pull request's branch off `from`, published as `refs/pull/<n>/head` of the bare repository. */
function pullRequest(n: number, from: string, edit: () => void): void {
  git(dir, "checkout", "-q", "--detach", from);
  edit();
  commit(`pull ${n}`);
  git(dir, "push", "-q", join(work, "server", `${REPO}.git`), `HEAD:refs/pull/${n}/head`);
}

const bot = (login: string) => ({ login, type: "Bot" });
const files = (...names: string[]) => names.map((filename) => ({ filename }));
/** The pull requests the fake API lists, with the file lists it gives the API route. */
const PULLS: Record<number, FakePull> = {
  138: { number: 138, user: { login: "ana", type: "User" } },
  412: { number: 412, files: files(`${UTILS}/slug.ts`) },
  418: {
    number: 418,
    files: files(`${UTILS}/date.ts`, `${UTILS}/index.ts`, `${UTILS}/slug.ts`, `${UTILS}/time.ts`),
  },
  421: { number: 421, user: bot("claude[bot]"), files: files("packages/ui/src/card.tsx") },
  423: {
    number: 423,
    files: [{ filename: "packages/ui/src/btn.tsx", previous_filename: "packages/ui/src/button.tsx" }],
  },
  430: { number: 430, user: bot("dependabot[bot]"), files: files(`${UTILS}/slug.ts`) },
  431: { number: 431, user: bot("renovate[bot]"), files: files(`${UTILS}/slug.ts`) },
  440: { number: 440, files: files(`${UTILS}/slug.ts`) },
  441: { number: 441, files: files("pnpm-lock.yaml", "CHANGELOG.md") },
};
const pulls = (...numbers: number[]): FakePull[] => numbers.map((n) => PULLS[n] as FakePull);
const ALL = [138, 412, 418, 421, 423, 430, 431, 440, 441];

interface GitServer {
  url: string;
  auth: (string | undefined)[];
}
/** `git http-backend` behind Basic auth, recording the `authorization` header of every request. */
async function gitServer(): Promise<GitServer> {
  const auth: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    // actions/checkout writes the scheme in lower case.
    const given = req.headers.authorization?.replace(/^basic /, "Basic ");
    auth.push(given);
    if (given !== BASIC) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="git"' });
      res.end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const child = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH ?? "",
        GIT_PROJECT_ROOT: join(work, "server"),
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        ...(req.headers["content-encoding"]
          ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] }
          : {}),
        ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: String(req.headers["git-protocol"]) } : {}),
      },
    });
    req.pipe(child.stdin);
    const out: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.on("close", () => {
      const all = Buffer.concat(out);
      const end = all.indexOf("\r\n\r\n");
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of all.subarray(0, end).toString("utf8").split("\r\n")) {
        const [name = "", value = ""] = line.split(/:\s*/, 2);
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.end(all.subarray(end + 4));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, auth };
}

function childEnv(data: string, extra: Record<string, string>): Record<string, string> {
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
async function runAction(
  options: FakeGithubOptions,
  over: { cwd?: string; server?: string; headRepo?: string; env?: Record<string, string> } = {},
): Promise<{ code: number; out: string; body: string; api: FakeGithub }> {
  await github?.close();
  const api = await startFakeGithub({ token: TOKEN, ...options });
  github = api;
  const cwd = over.cwd ?? dir;
  const run = ++runs;
  const eventPath = join(work, "event.json");
  writeFileSync(
    eventPath,
    JSON.stringify({
      number: 138,
      pull_request: {
        number: 138,
        base: { sha: base, ref: "main", repo: { full_name: REPO } },
        head: { sha: head, ref: "feat/slug-cache", repo: { full_name: over.headRepo ?? REPO } },
        user: { login: "ana" },
      },
    }),
  );
  const home = bundle?.home ?? "";
  return new Promise((resolve) => {
    const child = spawn("node", [join(home, "dist/action.js")], {
      cwd,
      env: childEnv(join(work, cwd === dir ? "data" : "data-shallow"), {
        CODEPLUMB_BIN: join(home, "bin/codeplumb"),
        CODEPLUMB_HOME: home,
        CODEPLUMB_TOKEN: TOKEN,
        GITHUB_API_URL: api.url,
        GITHUB_REPOSITORY: REPO,
        GITHUB_SERVER_URL: over.server ?? `file://${join(work, "server")}`,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: join(work, `output-${run}.txt`),
        GITHUB_STEP_SUMMARY: join(work, `summary-${run}.md`),
        ...over.env,
      }),
    });
    let out = "";
    child.stdout.on("data", (b: Buffer) => {
      out += b.toString("utf8");
    });
    child.stderr.on("data", (b: Buffer) => {
      out += b.toString("utf8");
    });
    child.on("close", (code) => {
      // No run leaves a private ref behind, and none prints the token.
      expect(git(cwd, "for-each-ref", "refs/codeplumb/")).toBe("");
      expect(out).not.toContain(TOKEN);
      resolve({ code: code ?? 1, out, body: api.comments[0]?.body ?? "", api });
    });
  });
}

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "action"]);
  work = mkdtempSync(join(tmpdir(), "codeplumb-overlap-e2e-"));
  mkdirSync(join(work, "home"));
  dir = join(work, "pnpm-turbo");
  if (spawnSync("cp", ["-R", join(root, "fixtures/pnpm-turbo"), dir]).status !== 0) {
    throw new Error("cannot copy the fixture");
  }
  const bare = join(work, "server", `${REPO}.git`);
  mkdirSync(bare, { recursive: true });
  git(bare, "init", "-q", "--bare", "-b", "main");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  // Two commits below the head, so that a clone of depth 2 is shallow and still has the base.
  git(dir, "commit", "-q", "--allow-empty", "-m", "first");
  base = commit("base");
  git(dir, "push", "-q", bare, "HEAD:refs/heads/main");

  git(dir, "checkout", "-q", "-b", "feat/slug-cache");
  const slug = join(dir, UTILS, "slug.ts");
  const text = readFileSync(slug, "utf8");
  const edited = text.replace('dashed.replace(/[^a-z0-9-]/g, "")', 'dashed.replace(/[^a-z0-9_-]/g, "")');
  if (edited === text) throw new Error("the fixture's slugify has changed: update this test");
  writeFileSync(slug, edited);
  for (const f of ["date.ts", "index.ts", "time.ts"]) touch(`${UTILS}/${f}`, 0);
  touch("packages/ui/src/button.tsx", 0);
  move("packages/ui/src/card.tsx", "packages/ui/src/panel.tsx");
  writeFileSync(join(dir, "pnpm-lock.yaml"), "a: 1\n");
  writeFileSync(join(dir, "CHANGELOG.md"), "one\n");
  head = commit("head");

  pullRequest(412, base, () => touch(`${UTILS}/slug.ts`, 412));
  pullRequest(418, base, () => {
    for (const f of ["date.ts", "index.ts", "slug.ts", "time.ts"]) touch(`${UTILS}/${f}`, 418);
  });
  pullRequest(421, base, () => touch("packages/ui/src/card.tsx", 421));
  pullRequest(423, base, () => move("packages/ui/src/button.tsx", "packages/ui/src/btn.tsx"));
  pullRequest(430, base, () => touch(`${UTILS}/slug.ts`, 430));
  pullRequest(431, base, () => touch(`${UTILS}/slug.ts`, 431));
  pullRequest(440, head, () => touch(`${UTILS}/slug.ts`, 440));
  pullRequest(441, base, () => {
    writeFileSync(join(dir, "pnpm-lock.yaml"), "a: 2\n");
    writeFileSync(join(dir, "CHANGELOG.md"), "two\n");
  });
  git(dir, "checkout", "-q", "feat/slug-cache");

  shallow = join(work, "shallow");
  git(work, "clone", "-q", "--depth", "2", "--branch", "feat/slug-cache", `file://${dir}`, shallow);
  if (git(shallow, "rev-parse", "--is-shallow-repository") !== "true") throw new Error("not shallow");

  // The index of each head checkout, as the Action's index step leaves it.
  for (const [cwd, data] of [
    [dir, "data"],
    [shallow, "data-shallow"],
  ] as const) {
    const init = spawnSync(join(bundle.home, "bin/codeplumb"), ["init"], {
      cwd,
      encoding: "utf8",
      env: childEnv(join(work, data), {}),
    });
    if (init.status !== 0) throw new Error(`codeplumb init failed: ${init.stderr}`);
  }
}, 120_000);

afterEach(async () => {
  await github?.close();
  github = undefined;
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  bundle?.cleanup();
});

const HEADING = "### Overlap with open pull requests";
const TEAM_LINE = TEAM_HINT.slice(0, -1);
const section = (body: string): string[] =>
  body
    .slice(body.indexOf(HEADING))
    .split("\n")
    .filter((l) => l.startsWith("- #"));
const listed = (body: string): number[] =>
  body.includes(HEADING) ? section(body).map((l) => Number(/^- #(\d+)/.exec(l)?.[1])) : [];
const fileCalls = (api: FakeGithub): number => api.calls.filter((c) => c.path.endsWith("/files")).length;

describe("the open pull request overlap, end to end", () => {
  it("posts the committed comment, by git, without the dependency bots, the stacked one and the lockfile one", async () => {
    const r = await runAction({ pulls: pulls(...ALL) });
    expect(r.code).toBe(0);
    const path = join(root, "action/fixtures/comment-overlap.md");
    if (process.env.UPDATE_ACTION_SNAPSHOT === "1") writeFileSync(path, r.body);
    expect(r.body).toBe(readFileSync(path, "utf8"));
    expect(listed(r.body)).toEqual([412, 418, 421, 423]);
    expect(r.api.pullQueries).toEqual(["?state=open&base=main&sort=updated&direction=desc&per_page=20"]);
    expect(fileCalls(r.api)).toBe(0);
  }, 60_000);

  it("hides the CodePlumb Team line with team-hint: off, and keeps the section", async () => {
    const full = readFileSync(join(root, "action/fixtures/comment-overlap.md"), "utf8");
    const r = await runAction({ pulls: pulls(...ALL) }, { env: { CODEPLUMB_TEAM_HINT: "off" } });
    expect(r.code).toBe(0);
    expect(listed(r.body)).toEqual([412, 418, 421, 423]);
    expect(r.body).not.toContain("codeplumb.dev/team/");
    expect(r.body).toBe(full.replace(`${TEAM_LINE}\n\n`, ""));
  }, 60_000);

  it("hides the CodePlumb Team line with the three team inputs set, also when the server is down", async () => {
    const r = await runAction(
      { pulls: pulls(...ALL) },
      {
        env: {
          CODEPLUMB_TEAM_SERVER: "http://127.0.0.1:1",
          CODEPLUMB_TEAM_ORG: "acme",
          CODEPLUMB_TEAM_TOKEN: "gct_unit-team-430",
        },
      },
    );
    expect(r.code).toBe(0);
    expect(listed(r.body)).toEqual([412, 418, 421, 423]);
    expect(r.body).not.toContain("codeplumb.dev/team/");
    expect(r.out).not.toContain("gct_unit-team-430");
  }, 60_000);

  it("has no section, and the same comment as with no pull request, when only dependency bots or lockfiles overlap", async () => {
    const none = await runAction({ pulls: [] });
    expect(none.body).not.toContain(HEADING);
    for (const numbers of [[430, 431], [441], [440]]) {
      const r = await runAction({ pulls: pulls(...numbers) });
      expect(r.body).toBe(none.body);
    }
  }, 60_000);

  it("lists a coding agent's pull request, and a rename under both names", async () => {
    const r = await runAction({ pulls: pulls(421, 423) });
    expect(section(r.body)).toEqual([
      "- #421 changes `packages/ui/src/card.tsx`, which this pull request also changes",
      "- #423 changes `packages/ui/src/button.tsx`, which this pull request also changes",
    ]);
  }, 60_000);

  it("does nothing for a pull request from a fork", async () => {
    const r = await runAction({ pulls: pulls(...ALL) }, { headRepo: "someone/pnpm-turbo" });
    expect(r.code).toBe(0);
    expect(r.api.calls).toEqual([]);
  }, 60_000);

  it("uses the API on a shallow checkout, and fetches nothing", async () => {
    const server = await gitServer();
    const r = await runAction({ pulls: pulls(...ALL) }, { cwd: shallow, server: server.url });
    expect(r.code).toBe(0);
    expect(server.auth).toEqual([]);
    // Stacked pull requests cannot be told apart by the API, so 440 is listed.
    expect(listed(r.body)).toEqual([412, 418, 421, 423, 440]);
    expect(fileCalls(r.api)).toBe(6);
  }, 60_000);

  it("fetches with the token when the checkout kept no credentials (persist-credentials: false)", async () => {
    const server = await gitServer();
    expect(git(dir, "config", "--local", "--list")).not.toMatch(/extraheader|credential/);
    const r = await runAction({ pulls: pulls(...ALL) }, { server: server.url });
    expect(listed(r.body)).toEqual([412, 418, 421, 423]);
    expect(fileCalls(r.api)).toBe(0);
    expect(server.auth).toContain(BASIC);
  }, 60_000);

  it("fetches with the credentials actions/checkout persists (http.<server>/.extraheader)", async () => {
    const server = await gitServer();
    const key = `http.${server.url}/.extraheader`;
    git(dir, "config", key, BASIC.replace("Basic", "AUTHORIZATION: basic"));
    try {
      const r = await runAction({ pulls: pulls(...ALL) }, { server: server.url });
      expect(listed(r.body)).toEqual([412, 418, 421, 423]);
      expect(fileCalls(r.api)).toBe(0);
      // Git sent the persisted header from the first request on, so no request was refused.
      expect(server.auth.length).toBeGreaterThan(0);
      expect(server.auth.every((a) => a === BASIC)).toBe(true);
    } finally {
      git(dir, "config", "--unset", key);
    }
  }, 60_000);

  it("gives the token to GITHUB_SERVER_URL only, whatever the git config names", async () => {
    const server = await gitServer();
    const other = await gitServer();
    git(dir, "remote", "add", "origin", `${other.url}/${REPO}.git`);
    try {
      const r = await runAction({ pulls: pulls(412) }, { server: server.url });
      expect(listed(r.body)).toEqual([412]);
      expect(server.auth).toContain(BASIC);
      expect(other.auth).toEqual([]);

      // A rewrite of the server's address reaches the other host, which gets no token; the API answers instead.
      git(dir, "config", `url.${other.url}/.insteadOf`, `${server.url}/`);
      const rewritten = await runAction({ pulls: pulls(412) }, { server: server.url });
      expect(listed(rewritten.body)).toEqual([412]);
      expect(fileCalls(rewritten.api)).toBe(1);
      expect(other.auth.length).toBeGreaterThan(0);
      expect(other.auth.every((a) => a === undefined)).toBe(true);
    } finally {
      git(dir, "remote", "remove", "origin");
      spawnSync("git", ["config", "--unset", `url.${other.url}/.insteadOf`], { cwd: dir });
    }
  }, 60_000);

  it("stops without a log line when fewer than 200 requests are left", async () => {
    const r = await runAction({ pulls: pulls(...ALL), rateLimitRemaining: 199 });
    expect(r.code).toBe(0);
    expect(r.body).not.toContain(HEADING);
    expect(r.out).not.toContain("overlap");
    expect(fileCalls(r.api)).toBe(0);
  }, 60_000);

  it("says so in one plain line when the list is refused with 403", async () => {
    const r = await runAction({ pulls: pulls(...ALL), refusePulls: 403 });
    expect(r.code).toBe(0);
    expect(r.body).not.toContain(HEADING);
    const lines = r.out.split("\n").filter((l) => l.includes("overlap"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^codeplumb-action: open pull request overlap unavailable: HTTP 403/);
  }, 60_000);
});
