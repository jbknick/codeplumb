// End to end for the gate's counts that travel with a pull request's change set: the gate step (plugin/dist/check.js)
// and then the upload step (plugin/dist/upload.js), bundled here the way tsup builds them and run as child processes of
// one job on a copy of fixtures/overlay-groups, against the fake protocol server and the real CLI. The base commit's
// rules.json blocks crossings and the head adds one (src/orders now calls src/catalog), with no `mode` (so `comment`):
// the gate step fails the job and leaves `check.json`, the upload step still runs, and the change set the server stored
// carries the counts of that report: one `blocked` row for `crossings` in the `orders` group and the zero `caught`
// rows. The same pull request from a fork stores nothing. No network beyond 127.0.0.1.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildCiCounts } from "../../packages/core/src/index.js";
import { assertNoSource } from "../../packages/protocol/src/index.js";
import { type FakeServer, startFakeServer } from "../../packages/protocol/src/testing/index.js";
import { fixtureRules, type GateRepo, INVOICE_EDITED, makeGateRepo } from "./gateRepo.js";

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
const PR_ID = `cs:pr:${REPO}#1`;
const TEAM_TOKEN = "gct_e2e-counts-8b4f";

let bundle: TestBundle | undefined;
let work: string;
let repo: GateRepo;
let temp: string;
let fake: FakeServer | undefined;

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "action", "check", "upload"]);
  work = mkdtempSync(join(tmpdir(), "codeplumb-upload-counts-e2e-"));
  repo = makeGateRepo({
    work,
    home: bundle.home,
    baseRules: fixtureRules("block"),
    headFiles: { "src/orders/invoice.ts": INVOICE_EDITED },
  });
}, 120_000);
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  bundle?.cleanup();
});
beforeEach(async () => {
  temp = mkdtempSync(join(work, "runner-temp-"));
  fake = await startFakeServer({ tokens: [TEAM_TOKEN], repo: REPO, org: "acme" });
});
afterEach(async () => {
  await fake?.close().catch(() => undefined);
});

function node(script: string, env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("node", [join(bundle?.home ?? "", "dist", script)], {
      cwd: repo.dir,
      env: { ...repo.env, RUNNER_TEMP: temp, ...env },
    });
    let out = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (b: Buffer) => {
        out += b.toString("utf8");
      });
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

/** The gate step: what action.yml runs as `node dist/check.js`. */
function gateStep(): Promise<{ code: number; out: string }> {
  const eventPath = join(work, "event.json");
  mkdirSync(join(temp, "codeplumb"), { recursive: true });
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
  return node("check.js", {
    CODEPLUMB_HOME: bundle?.home ?? "",
    CODEPLUMB_BIN: join(bundle?.home ?? "", "bin/codeplumb"),
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: join(work, "output.txt"),
    GITHUB_STEP_SUMMARY: join(work, "summary.md"),
  });
}

/** The upload step: what action.yml runs as `node dist/upload.js`, for a pull request from `headRepo`. */
function uploadStep(headRepo: string): Promise<{ code: number; out: string }> {
  return node("upload.js", {
    CODEPLUMB_HOME: bundle?.home ?? "",
    GITHUB_REPOSITORY: REPO,
    CODEPLUMB_SERVER: fake?.url ?? "http://127.0.0.1:1",
    CODEPLUMB_ORG: "acme",
    CODEPLUMB_TOKEN: TEAM_TOKEN,
    CODEPLUMB_EVENT: "pull_request",
    CODEPLUMB_EVENT_ACTION: "synchronize",
    CODEPLUMB_PR: "1",
    CODEPLUMB_PR_BASE_SHA: repo.base,
    CODEPLUMB_PR_HEAD_SHA: repo.head,
    CODEPLUMB_PR_OWNER: "ana",
    CODEPLUMB_PR_TITLE: "Show prices on invoices",
    CODEPLUMB_PR_HEAD_REF: "feat/prices",
    CODEPLUMB_PR_BASE_BRANCH: "main",
    CODEPLUMB_PR_CREATED_AT: "2026-01-01T00:00:00Z",
    CODEPLUMB_HEAD_REPO: headRepo,
  });
}

const warnings = (out: string): string[] => out.split("\n").filter((l) => l.startsWith("::warning"));

describe("the gate's counts travel with the change set, end to end", () => {
  it("a same-repo pull request: the gate fails the job, the upload still runs, and the stored counts are the report's", async () => {
    const gate = await gateStep();
    expect(gate.code).toBe(1);
    const file = join(temp, "codeplumb", "check.json");
    expect(existsSync(file)).toBe(true);
    const report = JSON.parse(readFileSync(file, "utf8")) as {
      findings: { check: string; path: string; level: string; status: string }[];
    };

    const upload = await uploadStep(REPO);
    expect(upload.code).toBe(0);
    expect(warnings(upload.out)).toEqual([]);
    expect(upload.out).toContain("codeplumb-upload: done in");

    const stored = fake?.state.changeSets.get(PR_ID);
    expect(stored).toBeDefined();
    const expected = buildCiCounts({
      month: new Date().toISOString().slice(0, 7),
      findings: report.findings.map((f) => ({
        check: f.check,
        group: "orders",
        status: f.level === "error" ? ("blocking" as const) : ("warning" as const),
      })),
      existing: {},
    });
    expect(report.findings.map((f) => `${f.check} ${f.path} ${f.level}`)).toEqual([
      "boundary src/orders/invoice.ts error",
    ]);
    console.log(`stored drift_counts: ${JSON.stringify(stored?.drift_counts)}`);
    console.log(`buildCiCounts of the report: ${JSON.stringify(expected)}`);
    expect(stored?.drift_counts).toEqual(expected);
    const rows = stored?.drift_counts?.rows ?? [];
    expect(rows.filter((r) => r.event === "blocked")).toEqual([
      { check: "crossings", group: "orders", event: "blocked", count: 1 },
    ]);
    expect(rows.filter((r) => r.event === "caught" && r.count === 0)).toHaveLength(4);
    for (const u of fake?.state.uploads.values() ?? [])
      for (const records of u.parts.values()) for (const r of records) assertNoSource(r);
    expect(gate.out + upload.out).not.toContain(TEAM_TOKEN);
  }, 180_000);

  it("the same pull request from a fork: nothing is stored", async () => {
    const gate = await gateStep();
    expect(gate.code).toBe(1);
    expect(existsSync(join(temp, "codeplumb", "check.json"))).toBe(true);
    const upload = await uploadStep("fork-owner/overlay-groups");
    expect(upload.code).toBe(0);
    expect(upload.out).toContain("fork: upload skipped");
    expect(fake?.state.uploads.size).toBe(0);
    expect(fake?.state.changeSets.size).toBe(0);
    console.log(`fork run: uploads ${fake?.state.uploads.size}, change sets ${fake?.state.changeSets.size}`);
  }, 180_000);
});
