// action/post-failure.sh posts the failure notice when the install failed and dist/action.js is not there (issue #282).
// It runs here against the fake GitHub API on node:http; no real network call.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCheckSummary } from "./checks.js";
import { buildFailureComment, MARKER } from "./comment.js";
import { type FakeGithub, startFakeGithub } from "./testkit.js";

const script = join(import.meta.dirname, "../post-failure.sh");
let dir: string;
let fake: FakeGithub | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-failure-test-"));
});
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function runScript(extra: Record<string, string>): Promise<{ status: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", [script], {
      env: {
        PATH: process.env.PATH ?? "",
        CODEPLUMB_TOKEN: "test-token",
        GITHUB_REPOSITORY: "octo/repo",
        CODEPLUMB_PR: "7",
        GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
        GITHUB_OUTPUT: join(dir, "output.txt"),
        ...extra,
      },
    });
    let stdout = "";
    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString("utf8");
    });
    child.on("close", (status) => resolve({ status: status ?? 1, stdout }));
  });
}

const reason = "checksum mismatch for codeplumb-0.1.0.tgz: the download was not used";
const read = (name: string): string => readFileSync(join(dir, name), "utf8");

describe("post-failure.sh", () => {
  it("creates the notice, then updates that same comment in place, with the text of buildFailureComment", async () => {
    fake = await startFakeGithub({ pageSize: 2 });
    const a = await runScript({ CODEPLUMB_FAILURE: reason, GITHUB_API_URL: fake.url });
    expect(a.status).toBe(0);
    expect(read("output.txt")).toContain("comment=created");
    const b = await runScript({ CODEPLUMB_FAILURE: "download failed", GITHUB_API_URL: fake.url });
    expect(b.status).toBe(0);
    expect(fake.comments).toHaveLength(1);
    expect(fake.comments[0]?.body).toBe(buildFailureComment("download failed"));
    expect(fake.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("writes the same bytes as buildFailureComment", async () => {
    fake = await startFakeGithub();
    await runScript({ CODEPLUMB_FAILURE: reason, GITHUB_API_URL: fake.url });
    expect(fake.comments[0]?.body).toBe(buildFailureComment(reason));
  });

  it("finds its earlier comment on a later page", async () => {
    fake = await startFakeGithub({
      pageSize: 2,
      comments: [{ body: "one" }, { body: "two" }, { body: "three" }, { body: `${MARKER}\nold` }],
    });
    await runScript({ CODEPLUMB_FAILURE: reason, GITHUB_API_URL: fake.url });
    expect(fake.comments).toHaveLength(4);
    expect(fake.comments[3]?.body).toBe(buildFailureComment(reason));
  });

  it("keeps the reason to one bounded line of plain characters", async () => {
    fake = await startFakeGithub();
    await runScript({
      CODEPLUMB_FAILURE: `bad\n\`\`\` "quoted" \\ [x](http://evil) ${"y".repeat(1000)}`,
      GITHUB_API_URL: fake.url,
    });
    const body = fake.comments[0]?.body ?? "";
    expect(body.split("\n").filter((l) => l.startsWith("CodePlumb could not analyze"))).toHaveLength(1);
    expect(body).not.toContain("```");
    expect(body.length).toBeLessThan(500);
  });

  it("goes to the job summary for a fork, with no API call", async () => {
    fake = await startFakeGithub();
    const r = await runScript({
      CODEPLUMB_FAILURE: reason,
      GITHUB_API_URL: fake.url,
      CODEPLUMB_FORK: "true",
    });
    expect(r.status).toBe(0);
    expect(fake.calls).toHaveLength(0);
    expect(read("summary.md")).toContain("the analysis failed");
    expect(read("output.txt")).toContain("comment=summary");
  });

  it("goes to the job summary, exit 0, when the token is refused or the API is unreachable", async () => {
    fake = await startFakeGithub({ refuseWrites: 403 });
    const refused = await runScript({ CODEPLUMB_FAILURE: reason, GITHUB_API_URL: fake.url });
    expect(refused.status).toBe(0);
    expect(read("summary.md")).toContain(MARKER);
    const down = await runScript({ CODEPLUMB_FAILURE: reason, GITHUB_API_URL: "http://127.0.0.1:1" });
    expect(down.status).toBe(0);
    expect(down.stdout).toContain("codeplumb-action: summary");
  });

  it("goes to the job summary when the run is not for a pull request", async () => {
    const r = await runScript({ CODEPLUMB_FAILURE: reason, CODEPLUMB_PR: "" });
    expect(r.status).toBe(0);
    expect(read("summary.md")).toContain("the analysis failed");
  });

  describe("check run", () => {
    const sha = "e".repeat(40);

    it("creates a neutral check run on a failed install in check mode, posts no comment and writes the outputs", async () => {
      fake = await startFakeGithub();
      const r = await runScript({
        CODEPLUMB_FAILURE: reason,
        GITHUB_API_URL: fake.url,
        CODEPLUMB_POST: "check",
        CODEPLUMB_HEAD_SHA: sha,
      });
      expect(r.status).toBe(0);
      expect(fake.comments).toHaveLength(0);
      expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /repos/octo/repo/check-runs"]);
      const run = fake.checkRuns[0];
      expect(run).toMatchObject({
        name: "CodePlumb",
        head_sha: sha,
        status: "completed",
        conclusion: "neutral",
      });
      expect(run?.output.title).toBe("CodePlumb could not check this pull request");
      expect(run?.output.summary).toContain(`\`${reason}\``);
      // the same text as the TypeScript summary of a neutral result
      const ts = buildCheckSummary({
        result: {
          conclusion: "neutral",
          title: "CodePlumb could not check this pull request",
          blocking: 0,
          warnings: 0,
          existing: 0,
          waived: 0,
          policy: "",
          blockingFindings: [],
          blockingMore: 0,
          notes: [],
          reason,
        },
        findings: [],
      });
      expect(run?.output.summary.trimEnd()).toBe(ts.trimEnd());
      expect(read("output.txt")).toBe(`gate-conclusion=neutral\ncheck-run-url=${run?.html_url}\n`);
    });

    it("writes the job summary and exits 0 when the token is refused, for a fork, and without a head commit", async () => {
      fake = await startFakeGithub({ refuseChecks: 403 });
      const refused = await runScript({
        CODEPLUMB_FAILURE: reason,
        GITHUB_API_URL: fake.url,
        CODEPLUMB_POST: "check",
        CODEPLUMB_HEAD_SHA: sha,
      });
      expect(refused.status).toBe(0);
      expect(refused.stdout).toContain("No check run created (the token cannot create check runs (HTTP 403)");
      expect(read("summary.md")).toContain(`\`${reason}\``);
      expect(read("output.txt")).toBe("gate-conclusion=neutral\ncheck-run-url=\n");
      const calls = fake.calls.length;
      const cases: Record<string, string>[] = [{ CODEPLUMB_FORK: "true" }, { CODEPLUMB_HEAD_SHA: "main" }];
      for (const extra of cases) {
        const r = await runScript({
          CODEPLUMB_FAILURE: reason,
          GITHUB_API_URL: fake.url,
          CODEPLUMB_POST: "check",
          CODEPLUMB_HEAD_SHA: sha,
          ...extra,
        });
        expect(r.status).toBe(0);
        expect(r.stdout).toContain("No check run created");
      }
      expect(fake.calls).toHaveLength(calls);
      expect(fake.comments).toHaveLength(0);
      const down = await runScript({
        CODEPLUMB_FAILURE: reason,
        GITHUB_API_URL: "http://127.0.0.1:1",
        CODEPLUMB_POST: "check",
        CODEPLUMB_HEAD_SHA: sha,
      });
      expect(down.status).toBe(0);
    });
  });

  it("with CODEPLUMB_POST=landing makes the check of the head neutral, updating the one that is there", async () => {
    fake = await startFakeGithub();
    const env = {
      CODEPLUMB_POST: "landing",
      CODEPLUMB_HEAD_SHA: "c".repeat(40),
      GITHUB_API_URL: fake.url,
    };
    const first = await runScript(env);
    expect(first.status).toBe(0);
    // The install step has already warned.
    expect(first.stdout).not.toContain("::warning");
    expect(fake.checkRuns).toMatchObject([
      {
        name: "CodePlumb landing order",
        head_sha: "c".repeat(40),
        conclusion: "neutral",
        output: { title: "Could not check the landing order" },
      },
    ]);
    const run = fake.checkRuns[0];
    if (run) run.conclusion = "failure";
    await runScript(env);
    expect(fake.checkRuns).toHaveLength(1);
    expect(fake.checkRuns[0]?.conclusion).toBe("neutral");
    expect(fake.comments).toHaveLength(0);
  });

  it("with CODEPLUMB_POST=landing creates its own run when the update is refused, and never fails", async () => {
    let refused = 0;
    fake = await startFakeGithub({
      fail: (method) => (method === "PATCH" && ++refused ? { status: 403 } : undefined),
    });
    const env = { CODEPLUMB_POST: "landing", CODEPLUMB_HEAD_SHA: "c".repeat(40), GITHUB_API_URL: fake.url };
    await runScript(env);
    expect((await runScript(env)).status).toBe(0);
    expect(refused).toBe(1);
    expect(fake.checkRuns).toHaveLength(2);
    await fake.close();
    fake = await startFakeGithub({ refuseChecks: 403 });
    const r = await runScript({ ...env, GITHUB_API_URL: fake.url });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      'No landing order check written (HTTP 403; add "checks: write" to the job\'s permissions)',
    );
  });
});
