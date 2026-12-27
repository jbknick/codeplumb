// runUpload decides what the upload step sends, from the event values in the environment. A fake `exec` records what
// would run (arguments and environment), so every branch of the decision list is checked with no process and no network.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runUpload, type UploadExec } from "./upload.js";

const TOKEN = "gct_secret-9f3a1c";
const GH_TOKEN = "ghs_actions-token-4e7b2d";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

interface Call {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

interface ApiCall {
  url: string;
  headers: Record<string, string>;
}

/** A fake of the GitHub API for the pull request lookup: it records each call and answers with `reply`. */
function fakeGitHub(reply: { status?: number; body?: unknown } | "throw" | "slow" = { body: [] }) {
  const calls: ApiCall[] = [];
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
    if (reply === "throw") throw new TypeError(`fetch failed for ${GH_TOKEN}`);
    if (reply === "slow") {
      // never answers; ends only when the caller's signal aborts
      return new Promise<Response>((_resolve, reject) => {
        const timedOut = (): void => reject(new DOMException("timed out", "TimeoutError"));
        if (init?.signal?.aborted === true) timedOut();
        else init?.signal?.addEventListener("abort", timedOut);
      });
    }
    return new Response(JSON.stringify(reply.body ?? []), { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { calls, fetch: fetchFn };
}

function harness(result: { code?: number; stdout?: string; stderr?: string } | "throw" = {}) {
  const calls: Call[] = [];
  const lines: string[] = [];
  const exec: UploadExec = async (file, args, _cwd, env) => {
    calls.push({ file, args, env });
    if (result === "throw") throw new Error(`cannot start ${file} with ${env.CODEPLUMB_TOKEN}`);
    return { code: result.code ?? 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  const github = fakeGitHub();
  return {
    calls,
    lines,
    github,
    deps: { exec, log: (l: string) => lines.push(l), cwd: "/work", fetch: github.fetch },
  };
}

const base: NodeJS.ProcessEnv = {
  CODEPLUMB_HOME: "/codeplumb",
  CODEPLUMB_SERVER: "https://team.example.test",
  CODEPLUMB_ORG: "acme",
  CODEPLUMB_TOKEN: TOKEN,
  GITHUB_REPOSITORY: "acme/repo",
};

const push = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...base,
  CODEPLUMB_EVENT: "push",
  CODEPLUMB_EVENT_ACTION: "",
  CODEPLUMB_REF_NAME: "main",
  CODEPLUMB_DEFAULT_BRANCH: "main",
  GITHUB_REF: "refs/heads/main",
  ...over,
});

const pr = (action: string, over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...base,
  CODEPLUMB_EVENT: "pull_request",
  CODEPLUMB_EVENT_ACTION: action,
  CODEPLUMB_PR: "7",
  CODEPLUMB_PR_BASE_SHA: BASE,
  CODEPLUMB_PR_HEAD_SHA: HEAD,
  CODEPLUMB_PR_OWNER: "octocat",
  CODEPLUMB_PR_TITLE: "Fix the slug",
  CODEPLUMB_PR_HEAD_REF: "feat/slug",
  CODEPLUMB_PR_BASE_BRANCH: "main",
  CODEPLUMB_PR_CREATED_AT: "2026-01-01T00:00:00Z",
  CODEPLUMB_HEAD_REPO: "acme/repo",
  ...over,
});

describe("runUpload: the collisions the comment step computed", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  /** A RUNNER_TEMP, with the hand-over file when `file` is true. */
  const runnerTemp = (file: boolean): string => {
    const dir = mkdtempSync(join(tmpdir(), "codeplumb-upload-collisions-"));
    dirs.push(dir);
    if (file) {
      mkdirSync(join(dir, "codeplumb"));
      writeFileSync(join(dir, "codeplumb", "collisions.json"), '{"collisions":[],"collisions_total":0}\n');
    }
    return dir;
  };
  const OPENED = ["upload", "--pr", "7", "--base", BASE, "--head", HEAD];

  it("(h) passes --collisions with the path under RUNNER_TEMP when the file exists", async () => {
    const dir = runnerTemp(true);
    for (const action of ["opened", "synchronize", "reopened"]) {
      const h = harness();
      expect((await runUpload(pr(action, { RUNNER_TEMP: dir }), h.deps)).outcome).toBe("uploaded");
      expect(h.calls[0]?.args).toEqual([
        ...OPENED,
        "--collisions",
        join(dir, "codeplumb", "collisions.json"),
      ]);
    }
  });

  it("(h) passes nothing when the file does not exist, RUNNER_TEMP is empty or it is not set", async () => {
    for (const env of [{ RUNNER_TEMP: runnerTemp(false) }, { RUNNER_TEMP: "" }, {}]) {
      const h = harness();
      await runUpload(pr("synchronize", env), h.deps);
      expect(h.calls[0]?.args).toEqual(OPENED);
    }
  });

  it("(h) adds it to no other upload: not a close, not the main graph, not a branch", async () => {
    const dir = runnerTemp(true);
    const closed = harness();
    await runUpload(pr("closed", { RUNNER_TEMP: dir, CODEPLUMB_PR_MERGED: "true" }), closed.deps);
    expect(closed.calls[0]?.args).toEqual(["upload", "--pr", "7", "--head", HEAD, "--close", "--merged"]);
    const main = harness();
    await runUpload(push({ RUNNER_TEMP: dir }), main.deps);
    expect(main.calls[0]?.args).toEqual(["upload", "--force-main"]);
    const branch = harness();
    await runUpload(
      push({
        RUNNER_TEMP: dir,
        CODEPLUMB_BRANCHES: "push",
        CODEPLUMB_REF_NAME: "feat/x",
        GITHUB_REF: "refs/heads/feat/x",
      }),
      branch.deps,
    );
    expect(branch.calls[0]?.args).toEqual(["upload", "--branch", "feat/x", "--base-branch", "main"]);
  });

  it("never puts the token or the file's text in an argument or a log line", async () => {
    const h = harness();
    await runUpload(pr("opened", { RUNNER_TEMP: runnerTemp(true) }), h.deps);
    expect(h.calls[0]?.args.join(" ")).not.toContain(TOKEN);
    expect(h.lines.join("\n")).not.toContain("collisions_total");
  });
});

describe("runUpload", () => {
  it("skips a fork: nothing runs", async () => {
    const h = harness();
    const r = await runUpload(pr("opened", { CODEPLUMB_HEAD_REPO: "other/repo" }), h.deps);
    expect(r.outcome).toBe("skipped");
    expect(h.calls).toEqual([]);
    expect(h.lines).toEqual(["fork: upload skipped"]);
  });

  it("treats a pull request with no head repository (a deleted fork) as a fork, and compares case-insensitively", async () => {
    const a = harness();
    await runUpload(pr("closed", { CODEPLUMB_HEAD_REPO: "" }), a.deps);
    expect(a.calls).toEqual([]);
    expect(a.lines).toEqual(["fork: upload skipped"]);
    const b = harness();
    await runUpload(pr("opened", { CODEPLUMB_HEAD_REPO: "ACME/Repo" }), b.deps);
    expect(b.calls).toHaveLength(1);
  });

  it("skips a fork even when it is closed", async () => {
    const h = harness();
    await runUpload(pr("closed", { CODEPLUMB_HEAD_REPO: "other/repo", CODEPLUMB_PR_MERGED: "true" }), h.deps);
    expect(h.calls).toEqual([]);
  });

  it("uploads the main graph on a push to the default branch with --force-main", async () => {
    const h = harness();
    const r = await runUpload(push(), h.deps);
    expect(r.outcome).toBe("uploaded");
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.file).toBe("/codeplumb/bin/codeplumb");
    expect(h.calls[0]?.args).toEqual(["upload", "--force-main"]);
  });

  it("adds --rule-uses to the default branch upload only when team-rule-uses is on", async () => {
    for (const value of ["on", "ON"]) {
      const h = harness();
      await runUpload(push({ CODEPLUMB_TEAM_RULE_USES: value }), h.deps);
      expect(h.calls[0]?.args, value).toEqual(["upload", "--force-main", "--rule-uses"]);
    }
    for (const value of [undefined, "", "off", "yes"]) {
      const h = harness();
      await runUpload(push({ CODEPLUMB_TEAM_RULE_USES: value }), h.deps);
      expect(h.calls[0]?.args, String(value)).toEqual(["upload", "--force-main"]);
    }
  });

  it("never adds --rule-uses to a pull request or a branch upload", async () => {
    const onPr = harness();
    await runUpload(pr("opened", { CODEPLUMB_TEAM_RULE_USES: "on" }), onPr.deps);
    const onBranch = harness();
    await runUpload(
      push({
        CODEPLUMB_TEAM_RULE_USES: "on",
        CODEPLUMB_BRANCHES: "push",
        CODEPLUMB_REF_NAME: "feat/x",
        GITHUB_REF: "refs/heads/feat/x",
      }),
      { ...onBranch.deps, fetch: async () => Response.json([]) },
    );
    for (const h of [onPr, onBranch]) {
      expect(h.calls.length).toBeGreaterThan(0);
      for (const c of h.calls) expect(c.args).not.toContain("--rule-uses");
    }
  });

  it("logs and runs nothing on a push to another branch", async () => {
    const h = harness();
    const r = await runUpload(
      push({ CODEPLUMB_REF_NAME: "feature", GITHUB_REF: "refs/heads/feature" }),
      h.deps,
    );
    expect(r.outcome).toBe("skipped");
    expect(h.calls).toEqual([]);
    expect(h.lines).toEqual(["upload skipped: push to feature is not the default branch (main)"]);
  });

  it("does not upload a tag named like the default branch", async () => {
    const h = harness();
    await runUpload(push({ GITHUB_REF: "refs/tags/main" }), h.deps);
    expect(h.calls).toEqual([]);
  });

  it.each(["opened", "synchronize", "reopened"])("uploads the change set on %s", async (action) => {
    const h = harness();
    await runUpload(pr(action), h.deps);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.args).toEqual(["upload", "--pr", "7", "--base", BASE, "--head", HEAD]);
  });

  it("passes the team settings and the pull request details to the CLI in its environment, not in its arguments", async () => {
    const h = harness();
    await runUpload(pr("opened"), h.deps);
    const call = h.calls[0];
    expect(call?.env).toMatchObject({
      CODEPLUMB_SERVER: "https://team.example.test",
      CODEPLUMB_ORG: "acme",
      CODEPLUMB_TOKEN: TOKEN,
      CODEPLUMB_PR_OWNER: "octocat",
      CODEPLUMB_PR_TITLE: "Fix the slug",
      CODEPLUMB_PR_HEAD_REF: "feat/slug",
      CODEPLUMB_PR_BASE_BRANCH: "main",
      CODEPLUMB_PR_CREATED_AT: "2026-01-01T00:00:00Z",
    });
    expect(call?.args.join(" ")).not.toContain(TOKEN);
    expect(call?.args.join(" ")).not.toContain("Fix the slug");
  });

  it("closes a merged pull request with --close --merged", async () => {
    const h = harness();
    await runUpload(pr("closed", { CODEPLUMB_PR_MERGED: "true" }), h.deps);
    expect(h.calls[0]?.args).toEqual(["upload", "--pr", "7", "--head", HEAD, "--close", "--merged"]);
  });

  it("closes an unmerged pull request with --close only", async () => {
    const h = harness();
    await runUpload(pr("closed", { CODEPLUMB_PR_MERGED: "false" }), h.deps);
    expect(h.calls[0]?.args).toEqual(["upload", "--pr", "7", "--head", HEAD, "--close"]);
  });

  it("closes even when the index failed", async () => {
    const h = harness();
    const r = await runUpload(
      pr("closed", { CODEPLUMB_INDEX_FAILED: "codeplumb init failed (exit 1)" }),
      h.deps,
    );
    expect(r.outcome).toBe("uploaded");
    expect(h.calls).toHaveLength(1);
  });

  it("skips a push and a pull request upload when the index failed", async () => {
    for (const env of [
      push({ CODEPLUMB_INDEX_FAILED: "x" }),
      pr("synchronize", { CODEPLUMB_INDEX_FAILED: "x" }),
    ]) {
      const h = harness();
      const r = await runUpload(env, h.deps);
      expect(r.outcome).toBe("skipped");
      expect(h.calls).toEqual([]);
      expect(h.lines).toEqual(["upload skipped: the index failed"]);
    }
  });

  it("logs the does-not-upload line for another pull request action or event", async () => {
    const a = harness();
    await runUpload(pr("labeled"), a.deps);
    expect(a.calls).toEqual([]);
    expect(a.lines).toEqual(["upload skipped: pull request action labeled does not upload"]);
    const b = harness();
    await runUpload(
      { ...base, CODEPLUMB_EVENT: "pull_request_target", CODEPLUMB_EVENT_ACTION: "opened" },
      b.deps,
    );
    expect(b.calls).toEqual([]);
    expect(b.lines).toEqual(["upload skipped: event pull_request_target does not upload"]);
    const c = harness();
    await runUpload({ ...base, CODEPLUMB_EVENT: "schedule" }, c.deps);
    expect(c.calls).toEqual([]);
    expect(c.lines).toEqual(["upload skipped: event schedule does not upload"]);
  });

  it("warns once and does not throw when the CLI exits non-zero, with the last stderr line and no token", async () => {
    const h = harness({
      code: 1,
      stderr: `first\nteam_unreachable: could not reach ${TOKEN} at the server\n`,
    });
    const r = await runUpload(push(), h.deps);
    expect(r.outcome).toBe("failed");
    const warnings = h.lines.filter((l) => l.startsWith("::warning"));
    expect(warnings).toEqual([
      "::warning title=CodePlumb::upload failed: team_unreachable: could not reach *** at the server",
    ]);
  });

  it("warns once when the CLI cannot start or throws, and the token is absent from every line", async () => {
    const h = harness("throw");
    const r = await runUpload(push(), h.deps);
    expect(r.outcome).toBe("failed");
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toMatch(/^::warning title=CodePlumb::upload failed: cannot start/);
    expect(h.lines.join("\n")).not.toContain(TOKEN);
  });

  it("names the exit code when the CLI printed nothing", async () => {
    const h = harness({ code: 127 });
    await runUpload(push(), h.deps);
    expect(h.lines).toEqual([
      "::warning title=CodePlumb::upload failed: codeplumb upload exited with code 127",
    ]);
  });

  it("keeps the warning to one line when the reason has line breaks", async () => {
    const h = harness({ code: 1, stderr: "a\r\nb\tc\n" });
    await runUpload(push(), h.deps);
    expect(h.lines).toEqual(["::warning title=CodePlumb::upload failed: b c"]);
  });

  it("warns, runs nothing, when a pull request event lacks its numbers", async () => {
    const h = harness();
    await runUpload(pr("opened", { CODEPLUMB_PR: "", CODEPLUMB_PR_BASE_SHA: "" }), h.deps);
    expect(h.calls).toEqual([]);
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toMatch(/^::warning title=CodePlumb::upload failed: /);
  });

  it("never logs the token, on any path", async () => {
    for (const env of [push(), pr("opened"), pr("closed"), pr("opened", { CODEPLUMB_HEAD_REPO: "o/r" })]) {
      const h = harness({ code: 1, stdout: `sent with ${TOKEN}\n`, stderr: `bad ${TOKEN}\n` });
      await runUpload(env, h.deps);
      expect(h.lines.join("\n")).not.toContain(TOKEN);
    }
  });
});

describe("runUpload: pushed branches (team-branches: push)", () => {
  const branchPush = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv =>
    push({
      CODEPLUMB_BRANCHES: "push",
      CODEPLUMB_REF_NAME: "feat/x",
      GITHUB_REF: "refs/heads/feat/x",
      GITHUB_TOKEN: GH_TOKEN,
      ...over,
    });
  const deleted = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    ...base,
    CODEPLUMB_BRANCHES: "push",
    CODEPLUMB_EVENT: "delete",
    CODEPLUMB_REF_TYPE: "branch",
    CODEPLUMB_EVENT_REF: "feat/x",
    CODEPLUMB_REF_NAME: "main",
    CODEPLUMB_DEFAULT_BRANCH: "main",
    GITHUB_REF: "refs/heads/main",
    GITHUB_TOKEN: GH_TOKEN,
    ...over,
  });

  it("uploads a push to another branch with --branch and --base-branch", async () => {
    const h = harness();
    const r = await runUpload(branchPush(), h.deps);
    expect(r.outcome).toBe("uploaded");
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.file).toBe("/codeplumb/bin/codeplumb");
    expect(h.calls[0]?.args).toEqual(["upload", "--branch", "feat/x", "--base-branch", "main"]);
  });

  it("still uploads the default branch as the snapshot when team-branches is push", async () => {
    const h = harness();
    await runUpload(push({ CODEPLUMB_BRANCHES: "push", GITHUB_TOKEN: GH_TOKEN }), h.deps);
    expect(h.calls.map((c) => c.args)).toEqual([["upload", "--force-main"]]);
    expect(h.github.calls).toEqual([]);
  });

  it("looks for an open pull request with one call to api.github.com, with the token in the header only", async () => {
    const h = harness();
    await runUpload(branchPush(), h.deps);
    expect(h.github.calls).toHaveLength(1);
    expect(h.github.calls[0]?.url).toBe(
      "https://api.github.com/repos/acme/repo/pulls?head=acme:feat%2Fx&state=open",
    );
    expect(h.github.calls[0]?.headers.Authorization).toBe(`Bearer ${GH_TOKEN}`);
    expect(h.github.calls[0]?.url).not.toContain(GH_TOKEN);
  });

  it("skips a branch that has an open pull request: the pull request's change set covers it", async () => {
    const h = harness();
    h.deps.fetch = fakeGitHub({ body: [{ number: 12 }] }).fetch;
    const r = await runUpload(branchPush(), h.deps);
    expect(r.outcome).toBe("skipped");
    expect(h.calls).toEqual([]);
    expect(h.lines).toEqual(["upload skipped: branch feat/x has an open pull request"]);
  });

  it.each([
    ["the call throws", "throw" as const],
    ["the API answers 500", { status: 500, body: { message: "boom" } }],
    ["the API answers 403", { status: 403, body: { message: "forbidden" } }],
    ["the answer is not a list", { body: { message: "odd" } }],
  ])("uploads the branch anyway when %s", async (_name, reply) => {
    const h = harness();
    h.deps.fetch = fakeGitHub(reply).fetch;
    const r = await runUpload(branchPush(), h.deps);
    expect(r.outcome).toBe("uploaded");
    expect(h.calls.map((c) => c.args)).toEqual([["upload", "--branch", "feat/x", "--base-branch", "main"]]);
    expect(h.lines.join("\n")).not.toContain(GH_TOKEN);
  });

  it("uploads the branch anyway when the call is cut off after its time limit", async () => {
    const h = harness();
    h.deps.fetch = fakeGitHub("slow").fetch;
    const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    try {
      expect((await runUpload(branchPush(), h.deps)).outcome).toBe("uploaded");
    } finally {
      limit.mockRestore();
    }
    expect(h.calls).toHaveLength(1);
  });

  it("makes no call and uploads when there is no GitHub token", async () => {
    const h = harness();
    await runUpload(branchPush({ GITHUB_TOKEN: "" }), h.deps);
    expect(h.github.calls).toEqual([]);
    expect(h.calls).toHaveLength(1);
  });

  it("with team-branches off or unset, logs the existing line and runs and calls nothing", async () => {
    for (const CODEPLUMB_BRANCHES of ["off", "", "pull", "PUSH"]) {
      const h = harness();
      const r = await runUpload(branchPush({ CODEPLUMB_BRANCHES }), h.deps);
      expect(r.outcome).toBe("skipped");
      expect(h.calls).toEqual([]);
      expect(h.github.calls).toEqual([]);
      expect(h.lines).toEqual(["upload skipped: push to feat/x is not the default branch (main)"]);
    }
  });

  it("with team-branches off, a delete event logs the existing line and runs nothing", async () => {
    const h = harness();
    const r = await runUpload(deleted({ CODEPLUMB_BRANCHES: "off" }), h.deps);
    expect(r.outcome).toBe("skipped");
    expect(h.calls).toEqual([]);
    expect(h.lines).toEqual(["upload skipped: event delete does not upload"]);
  });

  it("closes the change set of a deleted branch with --branch <name> --close", async () => {
    const h = harness();
    const r = await runUpload(deleted(), h.deps);
    expect(r.outcome).toBe("uploaded");
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.args).toEqual(["upload", "--branch", "feat/x", "--close"]);
    expect(h.github.calls).toEqual([]);
  });

  it("does not close for a deleted tag", async () => {
    const h = harness();
    const r = await runUpload(deleted({ CODEPLUMB_REF_TYPE: "tag", CODEPLUMB_EVENT_REF: "v1.0.0" }), h.deps);
    expect(r.outcome).toBe("skipped");
    expect(h.calls).toEqual([]);
  });

  it("warns, runs nothing, when a delete event names no branch", async () => {
    const h = harness();
    await runUpload(deleted({ CODEPLUMB_EVENT_REF: "" }), h.deps);
    expect(h.calls).toEqual([]);
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toMatch(/^::warning title=CodePlumb::upload failed: /);
  });

  it("does not upload a pushed tag or a push when the default branch is unknown", async () => {
    for (const env of [
      branchPush({ GITHUB_REF: "refs/tags/v1", CODEPLUMB_REF_NAME: "v1" }),
      branchPush({ CODEPLUMB_DEFAULT_BRANCH: "" }),
    ]) {
      const h = harness();
      const r = await runUpload(env, h.deps);
      expect(r.outcome).toBe("skipped");
      expect(h.calls).toEqual([]);
    }
  });

  it("skips a branch push when the index failed, before any call", async () => {
    const h = harness();
    await runUpload(branchPush({ CODEPLUMB_INDEX_FAILED: "codeplumb init failed (exit 1)" }), h.deps);
    expect(h.calls).toEqual([]);
    expect(h.github.calls).toEqual([]);
    expect(h.lines).toEqual(["upload skipped: the index failed"]);
  });

  it("uploads nothing for a run with no team token (a fork has none), whatever the event", async () => {
    for (const env of [branchPush({ CODEPLUMB_TOKEN: "" }), deleted({ CODEPLUMB_TOKEN: "" })]) {
      const h = harness();
      const r = await runUpload(env, h.deps);
      expect(r.outcome).toBe("skipped");
      expect(h.calls).toEqual([]);
      expect(h.github.calls).toEqual([]);
      expect(h.lines).toEqual(["upload skipped: no team token"]);
    }
  });

  it("still uploads nothing for a pull request from a fork when team-branches is push", async () => {
    const h = harness();
    await runUpload(pr("opened", { CODEPLUMB_BRANCHES: "push", CODEPLUMB_HEAD_REPO: "other/repo" }), h.deps);
    expect(h.calls).toEqual([]);
    expect(h.lines).toEqual(["fork: upload skipped"]);
  });

  it("gives the CLI the team settings, not the GitHub token, and never logs either token", async () => {
    const h = harness({
      code: 1,
      stdout: `sent with ${GH_TOKEN} and ${TOKEN}\n`,
      stderr: `bad ${GH_TOKEN} ${TOKEN}\n`,
    });
    for (const env of [
      { ...branchPush(), ACTIONS_RUNTIME_TOKEN: "runtime-secret" },
      { ...deleted(), ACTIONS_RUNTIME_TOKEN: "runtime-secret" },
    ]) {
      await runUpload(env, h.deps);
    }
    expect(h.calls).toHaveLength(2);
    for (const call of h.calls) {
      expect(call.env).toMatchObject({
        CODEPLUMB_SERVER: "https://team.example.test",
        CODEPLUMB_TOKEN: TOKEN,
      });
      expect(call.env.GITHUB_TOKEN).toBeUndefined();
      expect(call.env.ACTIONS_RUNTIME_TOKEN).toBeUndefined();
      expect(call.args.join(" ")).not.toContain(GH_TOKEN);
      expect(call.args.join(" ")).not.toContain(TOKEN);
    }
    const logged = h.lines.join("\n");
    expect(logged).not.toContain(GH_TOKEN);
    expect(logged).not.toContain(TOKEN);
  });

  it("sends the GitHub token to api.github.com only", async () => {
    const h = harness();
    const hosts = new Set<string>();
    h.deps.fetch = (async (input: string | URL) => {
      hosts.add(new URL(String(input)).host);
      return new Response("[]", { status: 200 });
    }) as typeof fetch;
    await runUpload(branchPush({ GITHUB_REPOSITORY: "acme/repo" }), h.deps);
    expect([...hosts]).toEqual(["api.github.com"]);
    // A repository value that could change the host is not used for the call.
    for (const GITHUB_REPOSITORY of ["evil.test/x/../..", "a/b/c", "a b/c", "../x"]) {
      const g = harness();
      g.deps.fetch = (async (input: string | URL) => {
        hosts.add(new URL(String(input)).host);
        return new Response("[]", { status: 200 });
      }) as typeof fetch;
      await runUpload(branchPush({ GITHUB_REPOSITORY }), g.deps);
    }
    expect([...hosts]).toEqual(["api.github.com"]);
  });
});

describe("runUpload: an upload the server refuses with a 402", () => {
  it.each([
    [
      "a branch push",
      push({ CODEPLUMB_BRANCHES: "push", CODEPLUMB_REF_NAME: "feat/x", GITHUB_REF: "refs/heads/feat/x" }),
    ],
    ["a pull request", pr("opened")],
  ])("%s prints one notice with the server's message and no warning", async (_name, env) => {
    const h = harness({ code: 3, stderr: `some warning\nteam_rejected: not for this repo, ${TOKEN} 100%\n` });
    expect(await runUpload(env, h.deps)).toEqual({ outcome: "skipped" });
    expect(h.lines).toEqual(["::notice title=CodePlumb::not uploaded: not for this repo, *** 100%25"]);
  });
});
