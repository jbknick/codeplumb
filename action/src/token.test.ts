import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGate } from "./check.js";
import { GithubComments } from "./github.js";
import { type Exec, run } from "./run.js";
import { sampleDuplicates, sampleReview } from "./sample.js";
import { type FakeGithub, startFakeGithub } from "./testkit.js";
import { permissionHint, scopeWarning, type TokenKind, tokenKind } from "./token.js";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const PERSONAL = "ghp_unit-personal-3c4d";
const WORKFLOW = "ghs_unit-workflow-7e8f";

let dir: string;
let fake: FakeGithub | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-token-test-"));
});
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(dir, { recursive: true, force: true });
});

interface Seen {
  args: string[];
  env: NodeJS.ProcessEnv | undefined;
}
function stub(seen: Seen[] = []): Exec {
  return async (file, args, _cwd, childEnv) => {
    // git: nothing changed under .codeplumb/
    if (file === "git") return { code: 0, stdout: "", stderr: "" };
    seen.push({ args, env: childEnv });
    if (args[0] === "check") {
      const report = { policy: BASE, blocking: 0, existing: 0, waived: 0, findings: [] };
      return { code: 0, stdout: JSON.stringify(report), stderr: "" };
    }
    if (args[0] === "review") return { code: 0, stdout: JSON.stringify(sampleReview()), stderr: "" };
    if (args[0] === "duplicates") return { code: 0, stdout: JSON.stringify(sampleDuplicates()), stderr: "" };
    if (args[0] === "team") {
      return { code: 0, stdout: JSON.stringify({ crossings: [], boundary_mode: "warn" }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "" };
  };
}

function env(api: FakeGithub, token: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const eventPath = join(dir, "event.json");
  writeFileSync(
    eventPath,
    JSON.stringify({
      number: 7,
      pull_request: {
        number: 7,
        base: { sha: BASE, repo: { full_name: "octo/repo" } },
        head: { sha: HEAD, repo: { full_name: "octo/repo" } },
      },
    }),
  );
  return {
    CODEPLUMB_BIN: "codeplumb",
    CODEPLUMB_MODE: "check",
    CODEPLUMB_TOKEN: token,
    CODEPLUMB_HEAD_SHA: HEAD,
    GITHUB_API_URL: api.url,
    GITHUB_REPOSITORY: "octo/repo",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: join(dir, "output.txt"),
    GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
    RUNNER_TEMP: join(dir, "temp"),
    ...extra,
  };
}

async function gate(token: string, apiOpts: Parameters<typeof startFakeGithub>[0] = {}) {
  fake = await startFakeGithub({ token, ...apiOpts });
  const logs: string[] = [];
  await runGate(env(fake, token), { exec: stub(), log: (l) => logs.push(l), sleep: async () => undefined });
  return logs;
}
const warnings = (logs: string[]): string[] => logs.filter((l) => l.startsWith("::warning"));

describe("tokenKind", () => {
  it.each<[string, TokenKind]>([
    ["ghs_abc", "installation"],
    ["ghp_abc", "personal"],
    ["github_pat_abc", "personal"],
    ["gho_abc", "user"],
    ["ghu_abc", "user"],
    ["test-token", "unknown"],
  ])("%s is %s", (token, kind) => {
    expect(tokenKind(token)).toBe(kind);
  });
});

describe("the token check", () => {
  it("a personal token warns once", async () => {
    const logs = await gate(PERSONAL);
    expect(warnings(logs)).toEqual([
      "::warning title=CodePlumb::github-token is not the workflow token. Keep the default github.token with the permissions in the Action's README; a personal token can usually write code.",
    ]);
    expect(logs.join("\n")).not.toContain(PERSONAL);
  });

  it("x-oauth-scopes with repo and workflow adds the scope warning", async () => {
    const logs = await gate(PERSONAL, { scopes: "repo, workflow" });
    const w = warnings(logs);
    expect(w).toHaveLength(2);
    expect(w[1]).toBe(
      "::warning title=CodePlumb::github-token can write: its scopes include repo, workflow.",
    );
  });

  it("hostile scope text is reduced to letters, underscores, colons, commas and spaces, at most 200 characters", () => {
    const line = scopeWarning(`repo, ${"A1%0A\n<b>`$(x)".repeat(40)}write:packages`) ?? "";
    expect(
      line.startsWith("::warning title=CodePlumb::github-token can write: its scopes include repo, "),
    ).toBe(true);
    const scopes = line.slice(
      "::warning title=CodePlumb::github-token can write: its scopes include ".length,
      -1,
    );
    expect(scopes).toMatch(/^[a-z_:, ]{1,200}$/);
    expect(line).not.toMatch(/[\r\n%<>`$]/);
    expect(scopeWarning("read:org, gist")).toBeUndefined();
  });

  it("an installation token warns nothing", async () => {
    expect(warnings(await gate(WORKFLOW))).toEqual([]);
  });

  it("a 403 with checks=write says to add checks: write", async () => {
    const logs = await gate(WORKFLOW, { refuseChecks: 403 });
    const notice = logs.find((l) => l.startsWith("::notice")) ?? "";
    expect(notice).toContain("the token lacks checks=write");
    expect(notice).toContain(`add "checks: write" to the job's permissions`);
  });

  it("pull_requests=write; issues=write names pull-requests: write, and a comment skip carries it", async () => {
    expect(permissionHint("pull_requests=write; issues=write")).toBe(
      `the token lacks pull_requests=write: add "pull-requests: write" to the job's permissions`,
    );
    expect(permissionHint("contents=write")).toBeUndefined();
    expect(permissionHint("x=y; z")).toBeUndefined();
    const doFetch = (async () =>
      new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
        status: 403,
        headers: { "x-accepted-github-permissions": "pull_requests=write; issues=write" },
      })) as typeof fetch;
    const client = new GithubComments(
      { apiUrl: "http://127.0.0.1:1", token: WORKFLOW, repo: "octo/repo", pr: 7 },
      { fetch: doFetch, sleep: async () => undefined },
    );
    const r = await client.upsert("body");
    expect(r.action).toBe("skipped");
    if (r.action === "skipped") {
      expect(r.reason).toContain(`add "pull-requests: write" to the job's permissions`);
    }
  });

  it("no child environment of run() or runGate() holds the GitHub token", async () => {
    const seen: Seen[] = [];
    const secrets = {
      GITHUB_TOKEN: "ghs_extra-1",
      GH_TOKEN: "ghs_extra-4",
      ACTIONS_RUNTIME_TOKEN: "runtime-secret-2",
    };
    const team = {
      CODEPLUMB_TEAM_SERVER: "https://team.example.test",
      CODEPLUMB_TEAM_ORG: "acme",
      CODEPLUMB_TEAM_TOKEN: "gct_team-token-3",
    };
    for (const mode of ["both"]) {
      fake = await startFakeGithub({ token: WORKFLOW });
      const e = env(fake, WORKFLOW, { CODEPLUMB_MODE: mode, ...secrets, ...team });
      const d = { exec: stub(seen), log: () => undefined, sleep: async () => undefined };
      await runGate(e, d);
      await run(e, d);
    }
    expect(seen.length).toBeGreaterThan(4);
    for (const s of seen) {
      expect(s.env).toBeDefined();
      const values = Object.values(s.env ?? {});
      for (const secret of [WORKFLOW, ...Object.values(secrets)]) {
        expect(values).not.toContain(secret);
      }
      expect(s.env).not.toHaveProperty("GITHUB_TOKEN");
      expect(s.env).not.toHaveProperty("GH_TOKEN");
      expect(s.env).not.toHaveProperty("ACTIONS_RUNTIME_TOKEN");
      if (s.args[0] === "team") expect(s.env?.CODEPLUMB_TOKEN).toBe(team.CODEPLUMB_TEAM_TOKEN);
      else expect(s.env).not.toHaveProperty("CODEPLUMB_TOKEN");
    }
    if (process.env.CODEPLUMB_SHOW_ENV === "1") {
      for (const s of seen)
        process.stdout.write(
          `${s.args.slice(0, 2).join(" ")}: ${Object.keys(s.env ?? {})
            .sort()
            .join(",")}\n`,
        );
    }
  });
});
