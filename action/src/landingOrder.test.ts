import { afterEach, describe, expect, it } from "vitest";
import type { LandingBlocker } from "../../packages/core/src/team/landingOrder.js";
import { parseLandingOrder, runLandingOrder, waitingCheck } from "./landingOrder.js";
import { grants, LANDING_ENDPOINTS, LANDING_PERMISSIONS, landingEndpointFor } from "./permissions.js";
import { type FakeGithub, type FakeGithubOptions, type FakePull, startFakeGithub } from "./testkit.js";
import type { UploadExec } from "./upload.js";

const REPO = "octo/repo";
const sha = (n: number): string => `${n}`.padStart(40, "a");
const pull = (n: number): FakePull => ({
  number: n,
  head: { sha: sha(n), repo: { full_name: REPO } },
  base: { repo: { full_name: REPO } },
});
const blocker = (pr: number, patch: Partial<LandingBlocker> = {}): LandingBlocker => ({
  pr,
  nodes: [`sym:${REPO}:src/a.ts#slugify`],
  nodes_total: 1,
  reason: "older",
  ...patch,
});

let github: FakeGithub | undefined;
afterEach(async () => {
  await github?.close();
  github = undefined;
});

const env = (api: FakeGithub, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  CODEPLUMB_TOKEN: "ghs_unit",
  CODEPLUMB_EVENT: "pull_request",
  CODEPLUMB_PR: "1",
  CODEPLUMB_HEAD_REPO: REPO,
  CODEPLUMB_HEAD_SHA: sha(1),
  CODEPLUMB_TEAM_SERVER: "https://team.example.test",
  CODEPLUMB_TEAM_ORG: "acme",
  CODEPLUMB_TEAM_TOKEN: "gct_unit",
  GITHUB_API_URL: api.url,
  GITHUB_REPOSITORY: REPO,
  ...extra,
});

const expectListed = (): void => {
  for (const c of github?.calls ?? []) {
    expect(landingEndpointFor(c.method, c.path), `${c.method} ${c.path}`).toBeDefined();
  }
};

/** A CLI that answers with these pulls. */
const answering =
  (pulls: { pr: number; waits_for: LandingBlocker[] }[]): UploadExec =>
  async () => ({ code: 0, stdout: JSON.stringify({ available: true, pulls }), stderr: "" });

async function run(
  opts: FakeGithubOptions,
  extra: { env?: Record<string, string>; exec?: UploadExec; fetch?: typeof fetch } = {},
): Promise<string[]> {
  github = await startFakeGithub({ token: "ghs_unit", ...opts });
  const lines: string[] = [];
  await runLandingOrder(env(github, extra.env), {
    exec: extra.exec ?? answering([]),
    log: (line) => lines.push(line),
    sleep: async () => undefined,
    ...(extra.fetch === undefined ? {} : { fetch: extra.fetch }),
  });
  return lines;
}

describe("the waiting check", () => {
  it("names up to two blockers in the title and counts the rest", () => {
    expect(waitingCheck([blocker(412)]).title).toBe("Waiting for #412");
    expect(waitingCheck([blocker(409), blocker(412), blocker(430)]).title).toBe(
      "Waiting for #409, #412 and 1 more",
    );
  });

  it("says who lands first and what to do, with shared names only in code spans", () => {
    expect(waitingCheck([blocker(412)]).summary).toBe(
      "- #412 and this pull request both change `slugify`. Land #412 first (it is older).\n\nThis check updates when #412 closes. If #412 has a merge conflict when it closes, re-run the `landing-order` job of the latest workflow run. A repository admin can merge anyway.",
    );
    const hostile = waitingCheck([
      blocker(412, { nodes: [`sym:${REPO}:src/a.ts#x\`\n::error::@team`], reason: "bogus" as never }),
    ]).summary;
    expect(hostile.split("\n")[0]).toBe(
      "- #412 and this pull request both change `x' ::error::@team`. Land #412 first.",
    );
  });

  it("drops rows that are not well formed", () => {
    const answer = parseLandingOrder(
      JSON.stringify({
        available: true,
        pulls: [{ pr: 1, waits_for: [blocker(2), blocker(1), { pr: "3" }, null] }, { pr: -1 }],
      }),
    );
    expect([...answer.waits]).toEqual([[1, [blocker(2)]]]);
    expect(() => parseLandingOrder("{}")).toThrow();
  });
});

describe("the landing order step", () => {
  it("does nothing outside a pull_request event, with one notice", async () => {
    const lines = await run({}, { env: { CODEPLUMB_EVENT: "push" } });
    expect(lines).toEqual([expect.stringMatching(/^::notice /)]);
    expect(github?.calls).toEqual([]);
  });

  it("gives only its own head a neutral check when a team input is empty, with one warning", async () => {
    const lines = await run({ pulls: [pull(1), pull(2)] }, { env: { CODEPLUMB_TEAM_TOKEN: "" } });
    expect(lines).toEqual([expect.stringMatching(/^::warning .*team-token/)]);
    expect(github?.checkRuns.map((r) => [r.head_sha, r.conclusion])).toEqual([[sha(1), "neutral"]]);
    expect(github?.calls.map((c) => c.method)).toEqual(["GET", "POST"]);
  });

  it.each([
    ["one head is read", { pulls: [pull(1)] }, {}],
    ["its own head alone is written", { pulls: [pull(1)] }, { CODEPLUMB_TEAM_TOKEN: "" }],
  ])("suggests `checks: write`, never `checks: read`, when %s without it", async (_case, opts, extra) => {
    const fail = (_method: string, path: string) =>
      path.includes("check-runs")
        ? { status: 403, headers: { "x-accepted-github-permissions": "checks=read" } }
        : undefined;
    const lines = await run({ ...opts, fail }, { env: extra });
    expect(lines.filter((l) => l.includes('add "checks: write"'))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("checks: read");
    expect(lines.join("\n")).not.toContain("checks=read");
  });

  it("leaves the `checks: read` hint out of the rate limit line of a check run call", async () => {
    const lines = await run({
      pulls: [pull(1)],
      fail: (_method, path) =>
        path.includes("check-runs")
          ? {
              status: 403,
              headers: { "x-accepted-github-permissions": "checks=read", "retry-after": "60" },
            }
          : undefined,
    });
    expect(lines.filter((l) => l.startsWith("codeplumb-action: rate limit:"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("checks=read");
    expect(lines.join("\n")).not.toContain("checks: read");
  });

  it("stops with one warning when the pull request list is refused", async () => {
    let asked = false;
    const lines = await run(
      { refusePulls: 403 },
      {
        exec: async () => {
          asked = true;
          return { code: 1, stdout: "", stderr: "" };
        },
      },
    );
    expect(lines.filter((l) => l.startsWith("::"))).toEqual([
      expect.stringContaining('"pull-requests: read"'),
    ]);
    expect(asked).toBe(false);
    expect(github?.checkRuns.map((r) => [r.head_sha, r.conclusion])).toEqual([[sha(1), "neutral"]]);
    expect(github?.calls.map((c) => c.method)).toEqual(["GET", "GET", "POST"]);
  });

  it("gives the CLI the team values and no GitHub token", async () => {
    let seen: NodeJS.ProcessEnv = {};
    let argv: string[] = [];
    await run(
      { pulls: [pull(1)] },
      {
        exec: async (_file, args, _cwd, env) => {
          seen = env;
          argv = args;
          return { code: 1, stdout: "", stderr: "boom gct_unit\n::error::x" };
        },
      },
    ).then((lines) => {
      expect(lines.join("\n")).not.toContain("gct_unit");
      // The reason is one plain line, never a workflow command.
      expect(lines.filter((l) => l.includes("boom"))).toEqual([
        "codeplumb-action: team landing-order: boom *** ::error::x",
      ]);
    });
    expect(argv).toEqual(["team", "landing-order", "--json"]);
    expect(seen.CODEPLUMB_TOKEN).toBe("gct_unit");
    expect(seen.CODEPLUMB_TEAM_TOKEN).toBeUndefined();
    expect(seen.GITHUB_TOKEN).toBeUndefined();
  });

  it("works on at most 5 pull requests at a time, on at most 10 pages of them, with a time limit each", async () => {
    let busy = 0;
    let most = 0;
    let untimed = 0;
    const counting: typeof fetch = async (input, init) => {
      most = Math.max(most, ++busy);
      if (!init?.signal) untimed++;
      try {
        return await fetch(input, init);
      } finally {
        busy--;
      }
    };
    // 24 pull requests, 2 a page: pages 11 and 12 are never read.
    const pulls = Array.from({ length: 24 }, (_, i) => pull(i + 1));
    await run({ pulls, pageSize: 2 }, { fetch: counting });
    const lists = github?.calls.filter((c) => c.path === `/repos/${REPO}/pulls`);
    expect(lists).toHaveLength(10);
    expect(github?.checkRuns).toHaveLength(20);
    expect(most).toBe(5);
    expect(untimed).toBe(0);
    expectListed();
  });

  it("reads a blocker that a list of more pages leaves out, and drops it only when it is closed", async () => {
    const blockers = [blocker(90), blocker(91), blocker(92), blocker(93), blocker(94)];
    await run(
      {
        pulls: [pull(1), pull(2)],
        pageSize: 1,
        // 90 is open (it only moved between pages), 91 is closed, 92 is a draft, 93 has another base, 94 cannot be read
        otherPulls: [
          pull(90),
          { ...pull(91), state: "closed" },
          { ...pull(92), draft: true },
          { ...pull(93), base: { ref: "release", repo: { full_name: REPO } } },
        ],
      },
      { exec: answering([{ pr: 1, waits_for: blockers }]) },
    );
    expect(github?.checkRuns.find((r) => r.head_sha === sha(1))?.output.title).toBe(
      "Waiting for #90 and #94",
    );
    expectListed();
  });

  it("reads at most 20 missing blockers, and drops them unread from a list of one page", async () => {
    const many = Array.from({ length: 25 }, (_, i) => blocker(100 + i));
    await run({ pulls: [pull(1), pull(2)], pageSize: 1 }, { exec: answering([{ pr: 1, waits_for: many }]) });
    expect(github?.calls.filter((c) => /\/pulls\/\d+$/.test(c.path))).toHaveLength(20);
    await github?.close();
    await run({ pulls: [pull(1)] }, { exec: answering([{ pr: 1, waits_for: [blocker(99)] }]) });
    expect(github?.calls.filter((c) => /\/pulls\/\d+$/.test(c.path))).toEqual([]);
    expect(github?.checkRuns[0]?.output.title).toBe("Nothing to wait for");
  });

  it("drops a blocker that is a draft or on another base branch", async () => {
    const on = (n: number, ref: string): FakePull => ({
      ...pull(n),
      base: { ref, repo: { full_name: REPO } },
    });
    await run(
      { pulls: [on(1, "main"), { ...on(2, "main"), draft: true }, on(3, "release"), on(4, "main")] },
      { exec: answering([{ pr: 1, waits_for: [blocker(2), blocker(3), blocker(4)] }]) },
    );
    expect(github?.checkRuns.find((r) => r.head_sha === sha(1))?.output.title).toBe("Waiting for #4");
  });

  it.each([
    ["429", { status: 429 }],
    ["403 with no requests left", { status: 403, headers: { "x-ratelimit-remaining": "0" } }],
    ["403 with retry-after", { status: 403, headers: { "retry-after": "60" } }],
    ["403 that says so", { status: 403, message: "You have exceeded a secondary Rate Limit." }],
  ])(
    "stops at a rate limit (%s) with one warning, its own pull request done first",
    async (_name, answer) => {
      let writes = 0;
      const at = (n: number): FakePull => ({ ...pull(n), updated_at: `2026-11-${10 + n}T00:00:00Z` });
      const lines = await run(
        {
          pulls: Array.from({ length: 12 }, (_, i) => at(i + 1)),
          fail: (method) => (method === "POST" && ++writes > 2 ? answer : undefined),
        },
        { env: { CODEPLUMB_PR: "3" }, exec: answering([{ pr: 5, waits_for: [blocker(6)] }]) },
      );
      expect(lines.filter((l) => l.startsWith("::"))).toEqual([expect.stringContaining("rate limit")]);
      // Its own is written before any other is asked about.
      expect(github?.checkRuns[0]?.head_sha).toBe(sha(3));
      // Only the ones already in flight ask again.
      expect(writes).toBeLessThanOrEqual(7);
    },
  );

  describe.each([
    ["inside", "1"],
    ["outside", "9"],
  ])("pull requests on one commit, the run's own one %s the group", (_name, own) => {
    const on = (n: number, ref = "main", repo = REPO): FakePull => ({
      number: n,
      head: { sha: sha(1), repo: { full_name: repo } },
      base: { ref, repo: { full_name: REPO } },
    });
    it.each([
      ["a fork on a waiting pull request's commit", [on(1), on(2, "main", "someone/repo")]],
      ["one branch open into two bases", [on(2, "release"), on(1)]],
    ])("share one red check: %s", async (_case, group) => {
      await run(
        // #4 is what #1 waits for, on the same base; #9 is a run's own pull request outside the group.
        { pulls: [...group, { ...on(4), head: pull(4).head }, pull(9)] },
        {
          env: { CODEPLUMB_PR: own },
          exec: answering([
            { pr: 1, waits_for: [blocker(4)] },
            { pr: 2, waits_for: [] },
          ]),
        },
      );
      const shared = github?.checkRuns.filter((r) => r.head_sha === sha(1));
      expect(shared?.map((r) => [r.conclusion, r.output.title])).toEqual([["failure", "Waiting for #4"]]);
      expect(github?.calls.filter((c) => c.path.includes(`/commits/${sha(1)}/`))).toHaveLength(1);
    });
  });

  describe("two pull requests on one commit, one waiting for the other", () => {
    const shared = (n: number): FakePull => ({ ...pull(n), head: pull(1).head });
    const titles = async (waits: { pr: number; waits_for: LandingBlocker[] }[], pageSize = 100) => {
      // With one pull request a page, #2 is left out of the list and read by number.
      await run(
        pageSize === 1
          ? { pulls: [shared(1), pull(3)], otherPulls: [shared(2)], pageSize }
          : { pulls: [shared(1), shared(2), pull(3)] },
        { exec: answering(waits) },
      );
      return github?.checkRuns.filter((r) => r.head_sha === sha(1)).map((r) => r.output.title);
    };

    it.each([100, 1])("do not hold each other (%i a page)", async (pageSize) => {
      expect(await titles([{ pr: 1, waits_for: [blocker(2)] }], pageSize)).toEqual(["Nothing to wait for"]);
    });

    it("name the one that waits in the summary", async () => {
      await titles([{ pr: 1, waits_for: [blocker(3)] }]);
      const red = github?.checkRuns.find((r) => r.head_sha === sha(1));
      expect(red?.output.summary).toContain("- #3 and #1 both change ");
      expect(red?.output.summary).not.toContain("this pull request both");
    });

    it.each([1, 2])("are red when a third one blocks #%i", async (n) => {
      const waits = [
        { pr: 1, waits_for: n === 1 ? [blocker(2), blocker(3)] : [blocker(2)] },
        { pr: 2, waits_for: n === 2 ? [blocker(3)] : [] },
      ];
      expect(await titles(waits)).toEqual(["Waiting for #3"]);
    });
  });

  it("writes its own commit before it reads the blockers of others", async () => {
    await run(
      { pulls: [pull(1), pull(2)], pageSize: 1, otherPulls: [pull(90), pull(91)] },
      {
        exec: answering([
          { pr: 1, waits_for: [blocker(90)] },
          { pr: 2, waits_for: [blocker(91)] },
        ]),
      },
    );
    const calls = github?.calls.map((c) => `${c.method} ${c.path.replace(`/repos/${REPO}`, "")}`) ?? [];
    expect(calls.indexOf("GET /pulls/90")).toBeLessThan(calls.indexOf("POST /check-runs"));
    expect(calls.indexOf("POST /check-runs")).toBeLessThan(calls.indexOf("GET /pulls/91"));
  });

  it("goes from its own to those that wait, then the most recently updated", async () => {
    const order: string[] = [];
    const at = (n: number): FakePull => ({ ...pull(n), updated_at: `2026-11-${10 + n}T00:00:00Z` });
    await run(
      { pulls: [at(1), at(2), at(3), at(4)] },
      {
        env: { CODEPLUMB_PR: "2" },
        exec: answering([{ pr: 1, waits_for: [blocker(4)] }]),
        fetch: async (input, init) => {
          const commit = /commits\/a*(\d+)\//.exec(String(input))?.[1];
          if (commit !== undefined) order.push(commit);
          return fetch(input, init);
        },
      },
    );
    expect(order).toEqual(["2", "1", "4", "3"]);
  });

  it.each([403, 404, 422])(
    "creates its own run when the update answers %i, and reads the newest",
    async (status) => {
      await run({ pulls: [pull(1)] });
      const first = github as FakeGithub;
      const stale = { ...(first.checkRuns[0] as FakeGithub["checkRuns"][number]) };
      await first.close();
      // A run of the same name that cannot be updated sits on the head.
      github = await startFakeGithub({
        token: "ghs_unit",
        pulls: [pull(1)],
        fail: (method) => (method === "PATCH" ? { status } : undefined),
      });
      github.checkRuns.push({ ...stale, id: 1, conclusion: "failure" });
      const again = async (): Promise<void> =>
        runLandingOrder(env(github as FakeGithub), {
          exec: answering([{ pr: 1, waits_for: [] }]),
          log: () => {},
        });
      await again();
      expect(github.checkRuns.map((r) => r.conclusion)).toEqual(["failure", "success"]);
      const posts = github.calls.filter((c) => c.method === "POST").length;
      // The newer run is read, so nothing more is written.
      await again();
      expect(github.calls.filter((c) => c.method === "POST")).toHaveLength(posts);
      expect(github.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
    },
  );

  it("asks the CLI once more before the server counts as unreachable", async () => {
    let asked = 0;
    const lines = await run(
      { pulls: [pull(1)] },
      {
        exec: async (...args) =>
          ++asked === 1 ? { code: 1, stdout: "", stderr: "x" } : answering([])(...args),
      },
    );
    expect(asked).toBe(2);
    expect(lines.filter((l) => l.startsWith("::"))).toEqual([]);
  });

  it("has a permission for every endpoint of the job and never contents: write", () => {
    expect(LANDING_PERMISSIONS.contents).toBe("read");
    for (const e of LANDING_ENDPOINTS) {
      expect(grants(LANDING_PERMISSIONS[e.scope], e.level), e.path).toBe(true);
    }
  });
});
