// End to end for the gate step (V3T-09): the built scripts run the way the composite runs them, `dist/check.js` and then
// `dist/action.js`, against the real CLI on a copy of fixtures/overlay-groups and the fake GitHub API. The base commit's
// rules.json blocks crossings and the head adds one (a function in src/orders/ now calls one in src/catalog/), with no
// `mode` (so `comment`): the gate fails the job, the comment has a `### Gate` section, and no check run is created and
// no GitHub call but the comment's is made. A head that sets the rule back to `warn` still fails: the policy is the
// base's. The Gate section is compared byte for byte with action/fixtures/comment-gate-blocked.md
// (UPDATE_ACTION_SNAPSHOT=1 rewrites it; review the diff). No network beyond 127.0.0.1.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fixtureRules, type GateRepo, INVOICE_EDITED, makeGateRepo } from "./gateRepo.js";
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
const GITHUB_TOKEN = "ghs_e2e-github-3f6a";

let bundle: TestBundle | undefined;
let work: string;
let github: FakeGithub;
let runs = 0;

beforeAll(async () => {
  bundle = await bundlePlugin(["cli", "action", "check"]);
  work = mkdtempSync(join(tmpdir(), "codeplumb-gate-e2e-"));
}, 60_000);
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  bundle?.cleanup();
});
beforeEach(async () => {
  github = await startFakeGithub({ token: GITHUB_TOKEN });
});
afterEach(async () => {
  await github.close();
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

/** `check.js` then `action.js`, as the composite runs them, for one repository. */
async function runJob(repo: GateRepo, extra: Record<string, string> = {}) {
  const id = ++runs;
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
  const common = {
    CODEPLUMB_HOME: bundle?.home ?? "",
    CODEPLUMB_BIN: join(bundle?.home ?? "", "bin/codeplumb"),
    CODEPLUMB_TOKEN: GITHUB_TOKEN,
    GITHUB_API_URL: github.url,
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_PATH: eventPath,
    RUNNER_TEMP: join(work, `temp-${id}`),
    GITHUB_OUTPUT: join(work, `output-${id}.txt`),
    GITHUB_STEP_SUMMARY: join(work, `summary-${id}.md`),
    ...extra,
  };
  const gate = await node("check.js", repo, common);
  const comment = await node("action.js", repo, common);
  return { gate, comment, output: readFileSync(join(work, `output-${id}.txt`), "utf8") };
}

/** The `### Gate` section of a comment body, up to the next heading. */
function gateSectionOf(body: string): string {
  const start = body.indexOf("### Gate");
  const end = body.indexOf("\n### ", start + 1);
  return body.slice(start, end === -1 ? undefined : end + 1);
}

function expectFixture(name: string, actual: string): void {
  const path = join(FIXTURES, name);
  if (process.env.UPDATE_ACTION_SNAPSHOT === "1") writeFileSync(path, actual);
  expect(actual).toBe(readFileSync(path, "utf8"));
}

describe("the gate, end to end", () => {
  it("fails the job in comment mode when the base blocks crossings, whatever the head's rules say", async () => {
    const repo = makeGateRepo({
      work: mkdtempSync(join(work, "repo-")),
      home: bundle?.home ?? "",
      baseRules: fixtureRules("block"),
      // the head sets the rule back to `warn`: the policy is the base's, so the crossing still blocks
      headRules: fixtureRules("warn"),
      headFiles: { "src/orders/invoice.ts": INVOICE_EDITED },
    });
    const r = await runJob(repo);
    // the gate failed the job, with an escaped ::error line for the crossing; the head also changes .codeplumb/ and the
    // base has no CODEOWNERS, so approval cannot be established and that is a second error
    expect(r.gate.code).toBe(1);
    const errors = r.gate.out.split("\n").filter((l) => l.startsWith("::error"));
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/^::error file=\.codeplumb\/rules\.json,line=1,title=codeplumb\/approval::/);
    expect(errors[1]).toMatch(/^::error file=src\/orders\/invoice\.ts,line=\d+,title=codeplumb\/boundary::/);
    expect(r.output).toContain("gate-conclusion=failure\n");
    // the comment step still posts, and does not fail the job
    expect(r.comment.code).toBe(0);
    expect(github.comments).toHaveLength(1);
    const body = github.comments[0]?.body ?? "";
    expect(body).toContain("**Failed:** 2 blocking finding(s).");
    expectFixture("comment-gate-blocked.md", gateSectionOf(body));
    // no check run and no GitHub call other than the comment's and the approval's list of reviews (the head changes
    // .codeplumb/rules.json, and the repository has no CODEOWNERS)
    expect(github.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /repos/acme/overlay-groups/pulls/1/reviews",
      "GET /repos/acme/overlay-groups/issues/1/comments",
      "POST /repos/acme/overlay-groups/issues/1/comments",
    ]);
    expect(github.calls.some((c) => c.path.includes("check-runs"))).toBe(false);
  }, 180_000);
});
