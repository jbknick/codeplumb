// End to end for the check run (V3T-29), in the pattern of actionGate.e2e.test.ts: the built scripts run the way the
// composite runs them, `dist/check.js` and then `dist/action.js` (the second only when the mode runs the comment step),
// against the real CLI on a copy of fixtures/overlay-groups and the fake GitHub API. The base commit's rules.json
// blocks crossings and the head adds one. The check run's summary is compared byte for byte with
// action/fixtures/check-run-blocked.md and check-run-warn.md (UPDATE_ACTION_SNAPSHOT=1 rewrites them; review the diff).
// No network beyond 127.0.0.1.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fixtureRules, type GateRepo, INVOICE_EDITED, makeGateRepo } from "./gateRepo.js";
import { endpointFor } from "./permissions.js";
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
const FIXTURES = join(root, "action/fixtures");
const REPO = "acme/overlay-groups";
const GITHUB_TOKEN = "ghs_e2e-check-9d21";

let bundle: TestBundle | undefined;
let work: string;
let github: FakeGithub | undefined;
let runs = 0;

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "action", "check"]);
  work = mkdtempSync(join(tmpdir(), "codeplumb-checkrun-e2e-"));
}, 60_000);
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  bundle?.cleanup();
});
beforeEach(() => {
  github = undefined;
});
afterEach(async () => {
  await github?.close();
});

function node(
  script: string,
  repo: GateRepo,
  extra: Record<string, string>,
): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("node", [join(bundle?.home ?? "", "dist", script)], {
      cwd: repo.dir,
      env: { ...repo.env, ...extra },
    });
    let out = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (b: Buffer) => {
        out += b.toString("utf8");
      });
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

/** `check.js`, then `action.js` when the mode runs the comment step, as the composite does. */
async function runJob(
  repo: GateRepo,
  mode: "check" | "both",
  opts: { refuseChecks?: number; env?: Record<string, string>; token?: string; scopes?: string } = {},
) {
  const id = ++runs;
  const token = opts.token ?? GITHUB_TOKEN;
  github = await startFakeGithub({ token, refuseChecks: opts.refuseChecks, scopes: opts.scopes });
  const eventPath = join(work, `event-${id}.json`);
  writeFileSync(
    eventPath,
    JSON.stringify({
      number: 1,
      pull_request: {
        number: 1,
        base: { sha: repo.base, repo: { full_name: REPO } },
        head: { sha: repo.head, repo: { full_name: REPO } },
      },
    }),
  );
  const summary = join(work, `summary-${id}.md`);
  const outputFile = join(work, `output-${id}.txt`);
  const common = {
    CODEPLUMB_HOME: bundle?.home ?? "",
    CODEPLUMB_BIN: join(bundle?.home ?? "", "bin/codeplumb"),
    CODEPLUMB_MODE: mode,
    CODEPLUMB_TOKEN: token,
    CODEPLUMB_HEAD_SHA: repo.head,
    GITHUB_API_URL: github.url,
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_PATH: eventPath,
    RUNNER_TEMP: join(work, `temp-${id}`),
    GITHUB_OUTPUT: outputFile,
    GITHUB_STEP_SUMMARY: summary,
    ...opts.env,
  };
  const gate = await node("check.js", repo, common);
  const comment = mode === "both" ? await node("action.js", repo, common) : undefined;
  const read = (path: string): string => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  };
  return {
    gate,
    comment,
    output: read(outputFile),
    jobSummary: read(summary),
    requests: github.calls.map((c) => `${c.method} ${c.path}`),
    token,
  };
}

function expectFixture(name: string, actual: string): void {
  const path = join(FIXTURES, name);
  if (process.env.UPDATE_ACTION_SNAPSHOT === "1") writeFileSync(path, actual);
  expect(actual).toBe(readFileSync(path, "utf8"));
}

const blockingRepo = (over: { headRules?: string; baseRules?: string } = {}) =>
  makeGateRepo({
    work: mkdtempSync(join(work, "repo-")),
    home: bundle?.home ?? "",
    baseRules: over.baseRules ?? fixtureRules("block"),
    ...(over.headRules !== undefined ? { headRules: over.headRules } : {}),
    headFiles: { "src/orders/invoice.ts": INVOICE_EDITED },
  });

describe("the check run, end to end", () => {
  it("mode check: a failure run with a failure annotation, no comment, and the job fails", async () => {
    const repo = blockingRepo();
    const r = await runJob(repo, "check");
    expect(r.gate.code).toBe(1);
    expect(r.requests).toEqual(["POST /repos/acme/overlay-groups/check-runs"]);
    expect(github?.comments).toHaveLength(0);
    const run = github?.checkRuns[0];
    expect(run).toMatchObject({
      name: "CodePlumb",
      head_sha: repo.head,
      status: "completed",
      conclusion: "failure",
    });
    expect(run?.output.title).toBe("1 blocking finding(s)");
    expect(run?.annotations.map((a) => `${a.annotation_level}:${a.path}`)).toEqual([
      "failure:src/orders/invoice.ts",
    ]);
    expect(run?.annotations[0]).toMatchObject({ title: "codeplumb/boundary", start_line: 3, end_line: 3 });
    // no ::error line: the check run carries the finding
    expect(r.gate.out.split("\n").some((l) => l.startsWith("::error"))).toBe(false);
    expect(r.output).toContain("gate-conclusion=failure\n");
    expect(r.output).toContain(`check-run-url=${run?.html_url}\n`);
    expectFixture("check-run-blocked.md", run?.output.summary ?? "");
  }, 180_000);

  it("mode both: a failure run and one comment with the gate section", async () => {
    const repo = blockingRepo();
    const r = await runJob(repo, "both");
    expect(r.gate.code).toBe(1);
    expect(r.comment?.code).toBe(0);
    expect(github?.checkRuns).toHaveLength(1);
    expect(github?.checkRuns[0]?.conclusion).toBe("failure");
    expect(github?.comments).toHaveLength(1);
    expect(github?.comments[0]?.body).toContain("**Failed:** 1 blocking finding(s).");
    expect(r.requests.filter((q) => q.includes("check-runs"))).toEqual([
      "POST /repos/acme/overlay-groups/check-runs",
    ]);
  }, 180_000);

  it("mode check: a head that sets the rule back to warn still fails, the policy is the base's", async () => {
    const repo = blockingRepo({ headRules: fixtureRules("warn") });
    const r = await runJob(repo, "check");
    expect(r.gate.code).toBe(1);
    expect(github?.checkRuns).toHaveLength(1);
    expect(github?.checkRuns[0]?.conclusion).toBe("failure");
  }, 180_000);

  it("mode check, base warns: a success run with a warning annotation and exit 0", async () => {
    const repo = blockingRepo({ baseRules: fixtureRules("warn") });
    const r = await runJob(repo, "check");
    expect(r.gate.code).toBe(0);
    const run = github?.checkRuns[0];
    expect(run?.conclusion).toBe("success");
    expect(run?.annotations.map((a) => `${a.annotation_level}:${a.path}`)).toEqual([
      "warning:src/orders/invoice.ts",
    ]);
    expect(github?.comments).toHaveLength(0);
    expectFixture("check-run-warn.md", run?.output.summary ?? "");
  }, 180_000);

  it("mode check, token refused with 403: no run, the findings in the job summary, the notice, the same exit code", async () => {
    const repo = blockingRepo();
    const r = await runJob(repo, "check", { refuseChecks: 403 });
    expect(r.gate.code).toBe(1);
    expect(github?.checkRuns).toHaveLength(0);
    expect(r.jobSummary).toContain("### Blocking");
    expect(r.jobSummary).toContain("`src/orders/invoice.ts:");
    const lines = r.gate.out.split("\n");
    expect(lines.filter((l) => l.startsWith("::error file=src/orders/invoice.ts,line="))).toHaveLength(1);
    const notice = lines.find((l) => l.startsWith("::notice title=CodePlumb::No check run created ("));
    expect(notice).toContain("the token cannot create check runs");
    expect(notice).toContain("The findings are in the job summary.");
    expect(r.output).toContain("gate-conclusion=failure\n");
    expect(r.output).toContain("check-run-url=\n");
  }, 180_000);

  it("mode check, an earlier step failed: one neutral run, exit 0, and the CLI is not called", async () => {
    const repo = blockingRepo();
    const r = await runJob(repo, "check", { env: { CODEPLUMB_FAILURE: "codeplumb init failed (exit 1)" } });
    expect(r.gate.code).toBe(0);
    expect(github?.checkRuns).toHaveLength(1);
    expect(github?.checkRuns[0]).toMatchObject({ conclusion: "neutral" });
    expect(github?.checkRuns[0]?.output.title).toBe("CodePlumb could not check this pull request");
    expect(github?.checkRuns[0]?.output.summary).toContain("`codeplumb init failed (exit 1)`");
    expect(github?.comments).toHaveLength(0);
    expect(r.output).toContain("gate-conclusion=neutral\n");
  }, 180_000);
});

describe("posture", () => {
  it("posture: the blocked run in mode check makes only calls that ENDPOINTS lists for check", async () => {
    const repo = blockingRepo();
    const r = await runJob(repo, "check");
    expect(r.gate.code).toBe(1);
    const calls = github?.calls ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(endpointFor("check", c.method, c.path), `${c.method} ${c.path}`).toBeDefined();
      // the check run, and the approval's list of reviews (only when .codeplumb/ changed)
      expect(`${c.method} ${c.path}`).toMatch(
        /^(?:(?:POST|PATCH) .*\/check-runs(?:\/\d+)?|GET .*\/pulls\/\d+\/reviews)$/,
      );
    }
    if (process.env.CODEPLUMB_SHOW_REQUESTS === "1")
      process.stdout.write(`check e2e: ${r.requests.join(" | ")}\n`);
  }, 180_000);

  it("posture: a personal token with write scopes gets exactly two warnings and its secret is in no output", async () => {
    const repo = blockingRepo();
    const token = "ghp_e2e-personal-1a2b";
    const r = await runJob(repo, "check", { token, scopes: "repo, workflow" });
    expect(r.gate.code).toBe(1);
    const warnings = r.gate.out.split("\n").filter((l) => l.startsWith("::warning"));
    expect(warnings).toEqual([
      "::warning title=CodePlumb::github-token is not the workflow token. Keep the default github.token with the permissions in the Action's README; a personal token can usually write code.",
      "::warning title=CodePlumb::github-token can write: its scopes include repo, workflow.",
    ]);
    if (process.env.CODEPLUMB_SHOW_REQUESTS === "1") process.stdout.write(`${warnings.join("\n")}\n`);
    expect(github?.checkRuns).toHaveLength(1);
    const run = github?.checkRuns[0];
    for (const text of [
      r.gate.out,
      r.jobSummary,
      r.output,
      run?.output.summary ?? "",
      run?.output.title ?? "",
    ]) {
      expect(text).not.toContain(token);
    }
    expect(JSON.stringify(run?.annotations ?? [])).not.toContain(token);
  }, 180_000);
});
