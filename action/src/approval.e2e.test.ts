// End to end for the code-owner approval (V3T-11), in the pattern of checkRun.e2e.test.ts: the built gate script
// (`dist/check.js`, mode check) runs against the real CLI on a copy of fixtures/overlay-groups and the fake GitHub API.
// The base commit holds `.github/CODEOWNERS` and a version 2 rules.json that blocks crossings; the head only adds a
// waiver to `.codeplumb/waivers.json`, written by `codeplumb waive`. The pull request's author is `sam`. No network
// beyond 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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

const REPO = "acme/overlay-groups";
const TOKEN = "ghs_e2e-approval-5c7e";
const TEAM_MESSAGE = "cannot verify team owners; require code owner review in branch protection";

let bundle: TestBundle | undefined;
let work: string;
let github: FakeGithub | undefined;
let waivers = "";
let runs = 0;

const cli = (repo: GateRepo, ...args: string[]) =>
  spawnSync(join(bundle?.home ?? "", "bin/codeplumb"), args, {
    cwd: repo.dir,
    encoding: "utf8",
    env: repo.env,
  });

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "check"]);
  work = mkdtempSync(join(tmpdir(), "codeplumb-approval-e2e-"));
  // A throwaway commit that adds invoice.edited.txt gives the key of the crossing; `codeplumb waive` writes the waiver.
  const probe = makeGateRepo({
    work: mkdtempSync(join(work, "probe-")),
    home: bundle.home,
    baseRules: fixtureRules("block"),
    headFiles: { "src/orders/invoice.ts": INVOICE_EDITED },
  });
  const found = cli(probe, "check", "--base", probe.base, "--json");
  const key = (JSON.parse(found.stdout) as { findings: { key: string }[] }).findings[0]?.key;
  if (!key) throw new Error(`no crossing key: ${found.stdout} ${found.stderr}`);
  const waived = cli(
    probe,
    "waive",
    key,
    "--check",
    "boundary",
    "--reason",
    "Orders reads catalog prices until the split",
    "--days",
    "30",
  );
  if (waived.status !== 0) throw new Error(`waive failed: ${waived.stderr}`);
  waivers = readFileSync(join(probe.dir, ".codeplumb/waivers.json"), "utf8");
}, 120_000);
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  bundle?.cleanup();
});
afterEach(async () => {
  await github?.close();
  github = undefined;
});

const LEAD = "/.codeplumb/ @lead-ana\n";
const TEAM = "/.codeplumb/ @acme/leads\n";

/** A pull request that only adds a waiver; the base has CODEOWNERS and a blocking rules.json. */
const waiverRepo = (owners: string): GateRepo =>
  makeGateRepo({
    work: mkdtempSync(join(work, "repo-")),
    home: bundle?.home ?? "",
    baseRules: fixtureRules("block"),
    baseFiles: { ".github/CODEOWNERS": owners },
    headFiles: { ".codeplumb/waivers.json": waivers },
  });

async function runGate(repo: GateRepo, reviews: { login: string; state: string; commit_id: string }[]) {
  const id = ++runs;
  github = await startFakeGithub({
    token: TOKEN,
    reviews: reviews.map((r) => ({ user: { login: r.login }, state: r.state, commit_id: r.commit_id })),
  });
  const eventPath = join(work, `event-${id}.json`);
  writeFileSync(
    eventPath,
    JSON.stringify({
      number: 1,
      pull_request: {
        number: 1,
        user: { login: "sam" },
        base: { sha: repo.base, repo: { full_name: REPO } },
        head: { sha: repo.head, repo: { full_name: REPO } },
      },
    }),
  );
  const temp = join(work, `temp-${id}`);
  const env = {
    ...repo.env,
    CODEPLUMB_HOME: bundle?.home ?? "",
    CODEPLUMB_BIN: join(bundle?.home ?? "", "bin/codeplumb"),
    CODEPLUMB_MODE: "check",
    CODEPLUMB_TOKEN: TOKEN,
    CODEPLUMB_HEAD_SHA: repo.head,
    CODEPLUMB_PR_AUTHOR: "sam",
    GITHUB_API_URL: github.url,
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_PATH: eventPath,
    RUNNER_TEMP: temp,
    GITHUB_OUTPUT: join(work, `output-${id}.txt`),
    GITHUB_STEP_SUMMARY: join(work, `summary-${id}.md`),
  };
  const gate = await new Promise<{ code: number; out: string }>((resolve) => {
    const child = spawn("node", [join(bundle?.home ?? "", "dist/check.js")], { cwd: repo.dir, env });
    let out = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (b: Buffer) => {
        out += b.toString("utf8");
      });
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
  const run = github.checkRuns[0];
  const checkJson = JSON.parse(readFileSync(join(temp, "codeplumb/check.json"), "utf8")) as {
    waived: number;
    findings: { check: string; message: string; level: string }[];
  };
  const requests = github.calls.map((c) => `${c.method} ${c.path}`);
  if (process.env.CODEPLUMB_SHOW_REQUESTS === "1")
    process.stdout.write(
      `approval e2e: exit ${gate.code}, ${run?.conclusion}, ${requests.join(" | ")}\n${/### Approval\n\n(.*)\n/.exec(run?.output.summary ?? "")?.[1] ?? ""}\n`,
    );
  return { gate, run, checkJson, requests };
}

const REVIEWS_GET = `GET /repos/${REPO}/pulls/1/reviews`;
const CHECK_RUN_POST = `POST /repos/${REPO}/check-runs`;
const failing = (run: FakeGithub["checkRuns"][number] | undefined, title: string) =>
  (run?.annotations ?? []).filter((a) => a.title === title && a.annotation_level === "failure");

function expectOnlyAllowedCalls(): void {
  const calls = github?.calls ?? [];
  expect(calls.length).toBeGreaterThan(0);
  for (const c of calls) {
    expect(endpointFor("check", c.method, c.path), `${c.method} ${c.path}`).toBeDefined();
    const reviews = c.method === "GET" && /\/pulls\/1\/reviews$/.test(c.path);
    const checkRuns = ["POST", "PATCH"].includes(c.method) && /\/check-runs(\/\d+)?$/.test(c.path);
    expect(reviews || checkRuns, `${c.method} ${c.path}`).toBe(true);
  }
}

describe("the code-owner approval, end to end", () => {
  it("1. no review: exit 1, a failing codeplumb/approval annotation, and the waiver added warning", async () => {
    const repo = waiverRepo(LEAD);
    const r = await runGate(repo, []);
    expect(r.gate.code).toBe(1);
    expect(r.run?.conclusion).toBe("failure");
    expect(failing(r.run, "codeplumb/approval")).toHaveLength(1);
    const warnings = (r.run?.annotations ?? []).filter((a) => a.annotation_level === "warning");
    expect(
      warnings.some((a) => a.title === "codeplumb/policy" && a.message.startsWith("waiver added: ")),
    ).toBe(true);
    expect(r.run?.output.summary).toContain("### Approval");
    expect(r.requests).toEqual([REVIEWS_GET, CHECK_RUN_POST]);
    expectOnlyAllowedCalls();
  }, 180_000);

  it("2. lead-ana approves the head: exit 0, success, and the added waiver still counts for nothing", async () => {
    const repo = waiverRepo(LEAD);
    const r = await runGate(repo, [{ login: "lead-ana", state: "APPROVED", commit_id: repo.head }]);
    expect(r.gate.code).toBe(0);
    expect(r.run?.conclusion).toBe("success");
    expect(r.run?.output.summary).toContain("Approved by `@lead-ana` on `");
    const added = r.checkJson.findings.find(
      (f) => f.check === "policy" && f.message.startsWith("waiver added: "),
    );
    expect(added?.message).toContain("; does not count until its pull request is merged to the base branch");
    expect(added?.level).toBe("warning");
    expect(r.checkJson.waived).toBe(0);
    expect(r.requests).toEqual([REVIEWS_GET, CHECK_RUN_POST]);
    expectOnlyAllowedCalls();
  }, 180_000);

  it("3. lead-ana approved only the base commit: exit 1", async () => {
    const repo = waiverRepo(LEAD);
    const r = await runGate(repo, [{ login: "lead-ana", state: "APPROVED", commit_id: repo.base }]);
    expect(r.gate.code).toBe(1);
    expect(failing(r.run, "codeplumb/approval")).toHaveLength(1);
    expectOnlyAllowedCalls();
  }, 180_000);

  it("4. an approval that was dismissed: exit 1", async () => {
    const repo = waiverRepo(LEAD);
    const r = await runGate(repo, [
      { login: "lead-ana", state: "APPROVED", commit_id: repo.head },
      { login: "lead-ana", state: "DISMISSED", commit_id: repo.head },
    ]);
    expect(r.gate.code).toBe(1);
    expect(failing(r.run, "codeplumb/approval")).toHaveLength(1);
    expectOnlyAllowedCalls();
  }, 180_000);

  it("5. a team owner and an approval by lee: exit 1 and the exact warning", async () => {
    const repo = waiverRepo(TEAM);
    const r = await runGate(repo, [{ login: "lee", state: "APPROVED", commit_id: repo.head }]);
    expect(r.gate.code).toBe(1);
    expect(failing(r.run, "codeplumb/approval")).toHaveLength(1);
    const warnings = (r.run?.annotations ?? []).filter((a) => a.annotation_level === "warning");
    expect(warnings.map((a) => a.message)).toContain(TEAM_MESSAGE);
    expectOnlyAllowedCalls();
  }, 180_000);
});
