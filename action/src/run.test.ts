import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildComment, type CrossingFinding, MARKER, MAX_BODY } from "./comment.js";
import { APPROVED } from "./recipe.js";
import {
  CROSS_REPO_OFF,
  type Exec,
  finishRun,
  isForkPullRequest,
  run,
  teamHintInput,
  teamHintShown,
} from "./run.js";
import { sampleDuplicates, sampleReview } from "./sample.js";
import { parseCrossRepoSkipped } from "./team.js";
import { type FakeGithub, startFakeGithub } from "./testkit.js";

let dir: string;
let fake: FakeGithub | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-action-test-"));
});
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const pr = (headRepo: string | null = "octo/repo") => ({
  number: 7,
  pull_request: {
    number: 7,
    base: { sha: "a".repeat(40), repo: { full_name: "octo/repo" } },
    head: { sha: "b".repeat(40), repo: headRepo === null ? null : { full_name: headRepo } },
  },
});

const LOCK = JSON.stringify({ rules: { r1: { hash: "a".repeat(64) } } });

/** A stand-in for the installed CLI: canned JSON for review, duplicates and recipe drift, and `git show` for the recipe. */
function stubExec(
  over: {
    dupFails?: boolean;
    reviewFails?: boolean;
    recipe?: boolean;
    drift?: { code: number; stdout: string; stderr: string };
    lock?: string;
    team?: { code: number; stdout: string; stderr: string };
  } = {},
): Exec & { calls: string[][] } {
  const calls: string[][] = [];
  const run: Exec = async (file, args) => {
    calls.push([file, ...args]);
    if (file === "git") {
      const spec = args[1] ?? "";
      if (spec.endsWith(":.codeplumb/recipe.json")) {
        return over.recipe === false
          ? { code: 128, stdout: "", stderr: "" }
          : { code: 0, stdout: JSON.stringify({ rules: [{ id: "r1" }] }), stderr: "" };
      }
      return { code: 0, stdout: over.lock ?? LOCK, stderr: "" };
    }
    if (args[0] === "recipe") {
      return (
        over.drift ?? {
          code: 0,
          stdout: JSON.stringify({ base: [], head: [], introduced: [], resolved: [] }),
          stderr: "",
        }
      );
    }
    if (args[0] === "team") return over.team ?? { code: 1, stdout: "", stderr: "not linked to a team\n" };
    if (args[0] === "review") {
      return over.reviewFails
        ? { code: 1, stdout: "", stderr: "codeplumb: unknown git ref\n" }
        : { code: 0, stdout: JSON.stringify(sampleReview()), stderr: "" };
    }
    return over.dupFails
      ? { code: 1, stdout: "", stderr: "codeplumb: unknown ref\n" }
      : { code: 0, stdout: JSON.stringify(sampleDuplicates()), stderr: "" };
  };
  return Object.assign(run, { calls });
}

function env(
  api: FakeGithub | undefined,
  event: unknown,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const eventPath = join(dir, "event.json");
  writeFileSync(eventPath, JSON.stringify(event));
  return {
    CODEPLUMB_BIN: "codeplumb",
    CODEPLUMB_TOKEN: "test-token",
    GITHUB_API_URL: api?.url ?? "http://127.0.0.1:1",
    GITHUB_REPOSITORY: "octo/repo",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
    GITHUB_OUTPUT: join(dir, "output.txt"),
    ...extra,
  };
}

const deps = (exec: Exec) => ({ exec, log: () => undefined, sleep: async () => undefined });

describe("run", () => {
  it("creates one comment on the first run and updates it on the second", async () => {
    fake = await startFakeGithub({ pageSize: 2 });
    const exec = stubExec();
    const first = await run(env(fake, pr()), deps(exec));
    const second = await run(env(fake, pr()), deps(exec));
    expect([first.comment, second.comment]).toEqual(["created", "updated"]);
    expect(fake.comments).toHaveLength(1);
    expect(fake.comments[0]?.body.startsWith(MARKER)).toBe(true);
    expect(fake.comments[0]?.body.length).toBeLessThanOrEqual(MAX_BODY);
    // the CLI is asked for the review of the pull request's range and the duplicates since its base
    expect(exec.calls[0]).toEqual(["codeplumb", "review", `${"a".repeat(40)}...${"b".repeat(40)}`, "--json"]);
    expect(exec.calls[1]).toEqual(["codeplumb", "duplicates", "--since", "a".repeat(40), "--json"]);
    expect(readFileSync(join(dir, "output.txt"), "utf8")).toContain("comment=updated");
  });

  it("puts the review in the job summary and does not fail when the token cannot comment", async () => {
    fake = await startFakeGithub({ refuseWrites: 403 });
    const r = await run(env(fake, pr()), deps(stubExec()));
    expect(r.comment).toBe("summary");
    expect(r.reason).toContain("cannot comment");
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain(MARKER);
    expect(fake.comments).toHaveLength(0);
  });

  it("skips commenting for a pull request from a fork, with no API call", async () => {
    fake = await startFakeGithub();
    const r = await run(env(fake, pr("fork-owner/repo")), deps(stubExec()));
    expect(r.comment).toBe("summary");
    expect(r.reason).toContain("fork");
    expect(fake.calls).toHaveLength(0);
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain("what this pull request changes");
  });

  it("recognizes a fork, and a pull request whose fork was deleted", () => {
    expect(isForkPullRequest(pr().pull_request)).toBe(false);
    expect(isForkPullRequest(pr("OCTO/Repo").pull_request)).toBe(false);
    expect(isForkPullRequest(pr("someone/repo").pull_request)).toBe(true);
    expect(isForkPullRequest(pr(null).pull_request)).toBe(true);
  });

  it("still comments when the duplicate check fails, and says so", async () => {
    fake = await startFakeGithub();
    const r = await run(env(fake, pr()), deps(stubExec({ dupFails: true })));
    expect(r.comment).toBe("created");
    expect(fake.comments[0]?.body).toContain("The duplicate check did not run");
  });

  it("says the radius is structural only when the head has no recipe", async () => {
    fake = await startFakeGithub();
    await run(env(fake, pr()), deps(stubExec({ recipe: false })));
    expect(fake.comments[0]?.body).toContain("Structural radius only");
  });

  it("shows no Recipe section when the head recipe is approved and nothing changed", async () => {
    fake = await startFakeGithub();
    const exec = stubExec();
    await run(env(fake, pr()), deps(exec));
    expect(exec.calls.some((c) => c[1] === "recipe" && c[2] === "drift" && c.includes("--json"))).toBe(true);
    const body = fake.comments[0]?.body ?? "";
    expect(body).not.toContain("### Recipe");
    expect(body).not.toContain("Structural radius only");
  });

  it("reports an unapproved rule from the drift JSON and the lock, and never fails the job", async () => {
    fake = await startFakeGithub();
    const drift = {
      base: [],
      head: [{ rule_id: "r1", reason: "rule_changed", sites: 1 }],
      introduced: [{ rule_id: "r1", reason: "rule_changed", sites: 1 }],
      resolved: [],
    };
    const r = await run(
      env(fake, pr()),
      deps(stubExec({ drift: { code: 0, stdout: JSON.stringify(drift), stderr: "" } })),
    );
    expect(r.comment).toBe("created");
    const body = fake.comments[0]?.body ?? "";
    expect(body).toContain("### Recipe");
    expect(body).toContain(
      "unapproved · 0 approved · 0 stale · 1 unapproved · the head lock does not verify",
    );
  });

  it("falls back to the files when recipe drift fails, and logs it", async () => {
    fake = await startFakeGithub();
    const logs: string[] = [];
    const r = await run(env(fake, pr()), {
      ...deps(stubExec({ drift: { code: 1, stdout: "", stderr: "boom" }, lock: "not json" })),
      log: (l) => logs.push(l),
    });
    expect(r.comment).toBe("created");
    expect(logs.join("\n")).toContain("recipe drift unavailable");
    expect(fake.comments[0]?.body).toContain("the lock could not be checked");
  });

  it("fails open when the review cannot be produced: the comment says the analysis failed and why", async () => {
    fake = await startFakeGithub();
    const logs: string[] = [];
    const r = await run(env(fake, pr()), {
      ...deps(stubExec({ reviewFails: true })),
      log: (l) => logs.push(l),
    });
    expect(r.comment).toBe("created");
    const body = fake.comments[0]?.body ?? "";
    expect(body.startsWith(`${MARKER}\n`)).toBe(true);
    expect(body).toContain("the analysis failed");
    expect(body).toContain("codeplumb review failed (exit 1)");
    expect(body).toContain("unknown git ref");
    expect(logs.some((l) => l.startsWith("::warning"))).toBe(true);
    // the next run, now healthy, updates that same comment in place
    const again = await run(env(fake, pr()), deps(stubExec()));
    expect(again.comment).toBe("updated");
    expect(fake.comments).toHaveLength(1);
    expect(fake.comments[0]?.body).toContain("what this pull request changes");
  });

  it("fails open when the review prints something that is not JSON", async () => {
    fake = await startFakeGithub();
    const exec: Exec = async () => ({ code: 0, stdout: "not json", stderr: "" });
    const r = await run(env(fake, pr()), deps(exec));
    expect(r.comment).toBe("created");
    expect(fake.comments[0]?.body).toContain("codeplumb review did not print JSON");
  });

  it("posts the failure of an earlier step (install, index, embed) without running the CLI", async () => {
    fake = await startFakeGithub();
    const exec = stubExec();
    const r = await run(env(fake, pr(), { CODEPLUMB_FAILURE: "codeplumb init failed (exit 3)" }), deps(exec));
    expect(r.comment).toBe("created");
    expect(exec.calls).toHaveLength(0);
    expect(fake.comments[0]?.body).toContain("`codeplumb init failed (exit 3)`");
  });

  it("puts the failure notice in the job summary when no comment can be posted", async () => {
    fake = await startFakeGithub({ refuseWrites: 403 });
    const r = await run(
      env(fake, pr(), { CODEPLUMB_FAILURE: "download of the tarball failed" }),
      deps(stubExec()),
    );
    expect(r.comment).toBe("summary");
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain("the analysis failed");
  });

  it("keeps the reason to one bounded, sanitized line", async () => {
    fake = await startFakeGithub();
    const evil = `boom\n\`\`\` @everyone [x](http://evil) ${"y".repeat(1000)}`;
    await run(env(fake, pr(), { CODEPLUMB_FAILURE: evil }), deps(stubExec()));
    const body = fake.comments[0]?.body ?? "";
    const line = body.split("\n").find((l) => l.startsWith("CodePlumb could not analyze")) ?? "";
    expect(line.length).toBeLessThan(300);
    expect(line).not.toContain("```");
    expect(body.split("\n").filter((l) => l.includes("everyone"))).toHaveLength(1);
  });

  it("needs a base and a head outside a pull request event, and uses the summary", async () => {
    await expect(run(env(undefined, {}), deps(stubExec()))).rejects.toThrow(/base and head/);
    const r = await run(
      env(undefined, {}, { CODEPLUMB_BASE: "main", CODEPLUMB_HEAD: "feature" }),
      deps(stubExec()),
    );
    expect(r.comment).toBe("summary");
    expect(r.reason).toContain("not for a pull request");
  });

  it("lets the base and head inputs override the event", async () => {
    fake = await startFakeGithub();
    const exec = stubExec();
    await run(env(fake, pr(), { CODEPLUMB_BASE: "origin/main", CODEPLUMB_HEAD: "HEAD" }), deps(exec));
    expect(exec.calls[0]).toEqual(["codeplumb", "review", "origin/main...HEAD", "--json"]);
  });
});

describe("the boundary check", () => {
  const TEAM = {
    CODEPLUMB_TEAM_SERVER: "https://team.example.test",
    CODEPLUMB_TEAM_ORG: "acme",
    CODEPLUMB_TEAM_TOKEN: "gct_team-token-5a1c",
  };
  const finding: CrossingFinding = {
    kind: "crossing",
    srcName: "totalDue",
    srcPath: "src/orders/invoice.ts",
    srcLine: 3,
    srcGroup: "Orders",
    dstName: "formatPrice",
    dstPath: "src/catalog/price.ts",
    dstLine: 1,
    dstGroup: "Catalog",
    team: true,
  };
  /** What `codeplumb team boundaries --json` prints; `mode` undefined leaves the key out, as an older release does. */
  const answer = (mode: "warn" | "check" | undefined, crossings: CrossingFinding[] = [finding]) => ({
    code: 0,
    stdout: JSON.stringify({
      crossings,
      total: crossings.length,
      ...(mode === undefined ? {} : { boundary_mode: mode }),
    }),
    stderr: "",
  });
  const summaryOf = (): string => {
    try {
      return readFileSync(join(dir, "summary.md"), "utf8");
    } catch {
      return "";
    }
  };
  const outputOf = (): string => {
    try {
      return readFileSync(join(dir, "output.txt"), "utf8");
    } catch {
      return "";
    }
  };
  /** The comment of a run with the team values, the mode as given, and what the job does after it. */
  async function go(
    mode: "warn" | "check" | undefined,
    extra: Record<string, string> = {},
    over: Parameters<typeof stubExec>[0] = {},
  ) {
    fake = await startFakeGithub();
    const logs: string[] = [];
    const e = env(fake, pr(), { ...TEAM, ...extra });
    const r = await run(e, {
      exec: stubExec({ team: answer(mode), ...over }),
      log: (l) => logs.push(l),
      sleep: async () => undefined,
    });
    const exit = finishRun(r, e, (l) => logs.push(l));
    return { r, exit, logs, body: fake.comments[0]?.body ?? "" };
  }
  const withoutStatus = (): string =>
    buildComment({
      review: sampleReview(),
      duplicates: sampleDuplicates(),
      recipe: APPROVED,
      embed: false,
      teamBoundaries: { crossings: [finding], total: 1 },
    });

  it("(a) warn with a crossing: exit 0, no summary, no output, the comment as it was", async () => {
    const { r, exit, body } = await go("warn");
    expect(exit).toBe(0);
    expect(r.boundaryCheck).toBe("off");
    expect(body).toBe(withoutStatus());
    expect(body).toContain("### Team boundaries (1)");
    expect(body).not.toContain("Boundary check");
    expect(summaryOf()).toBe("");
    expect(outputOf()).not.toContain("boundary-check");
    // A release from before the field reads as warn: the same comment, the same exit.
    await fake?.close();
    const older = await go(undefined);
    expect(older.exit).toBe(0);
    expect(older.body).toBe(withoutStatus());
  });

  it("(b) check with a crossing: the comment is posted, the summary is the snapshot, the output is set, exit 1", async () => {
    const { r, exit, body, logs } = await go("check");
    expect(r.comment).toBe("created");
    expect(fake?.calls.some((c) => c.method === "POST" && c.status === 201)).toBe(true);
    expect(body).toContain("### Team boundaries (1)\n\nBoundary check: failed (1 crossing)\n");
    expect(r.boundaryCheck).toBe("failed");
    expect(exit).toBe(1);
    expect(summaryOf()).toBe(
      readFileSync(join(import.meta.dirname, "../fixtures/summary-check-failed.md"), "utf8"),
    );
    expect(outputOf()).toContain("boundary-check=failed\n");
    expect(logs.filter((l) => l.startsWith("::error"))).toEqual([]);
  });

  it("(c) check without a crossing: exit 0 and the section says passed", async () => {
    fake = await startFakeGithub();
    const e = env(fake, pr(), TEAM);
    const r = await run(e, { ...deps(stubExec({ team: answer("check", []) })) });
    expect(r.boundaryCheck).toBe("passed");
    expect(finishRun(r, e, () => undefined)).toBe(0);
    expect(fake.comments[0]?.body).toContain("### Team boundaries (0)\n\nBoundary check: passed\n");
    expect(outputOf()).toContain("boundary-check=passed\n");
    expect(summaryOf()).toBe("");
  });

  it("(d) check on the server but the pull fails: exit 0, a warning, no status", async () => {
    const failed = {
      code: 1,
      stdout: "",
      stderr: "team_rejected: the server answered 500\n",
    };
    const { r, exit, body, logs } = await go("check", {}, { team: failed });
    expect(exit).toBe(0);
    expect(r.boundaryCheck).toBe("off");
    expect(body).not.toContain("Team boundaries");
    expect(body).not.toContain("Boundary check");
    expect(logs.filter((l) => l.startsWith("::warning"))).toHaveLength(1);
    expect(outputOf()).not.toContain("boundary-check");
    expect(summaryOf()).toBe("");
  });

  it("(d) an answer that is not JSON, or has no crossings, never fails the job either", async () => {
    for (const stdout of ["oops", JSON.stringify({ boundary_mode: "check" })]) {
      await fake?.close();
      const { exit, r } = await go("check", {}, { team: { code: 0, stdout, stderr: "" } });
      expect(exit).toBe(0);
      expect(r.boundaryCheck).toBe("off");
    }
  });

  it("(e) the input off with check on the server: exit 0, the comment as for warn", async () => {
    for (const value of ["off", "OFF", " off "]) {
      await fake?.close();
      const { r, exit, body } = await go("check", { CODEPLUMB_TEAM_BOUNDARY_CHECK: value });
      expect(exit).toBe(0);
      expect(r.boundaryCheck).toBe("off");
      expect(body).toBe(withoutStatus());
      expect(summaryOf()).toBe("");
    }
  });

  it("the input auto, empty or unknown lets the server's mode decide", async () => {
    for (const value of ["auto", "", "true"]) {
      await fake?.close();
      const { r, exit } = await go("check", { CODEPLUMB_TEAM_BOUNDARY_CHECK: value });
      expect(r.boundaryCheck).toBe("failed");
      expect(exit).toBe(1);
    }
  });

  it("(f) the failure is a returned result: run does not throw, no ::error line, no failure comment", async () => {
    const { r, exit, logs } = await go("check");
    expect(r.boundaryCheck).toBe("failed");
    expect(exit).toBe(1);
    expect(logs.filter((l) => l.startsWith("::error"))).toEqual([]);
    expect(logs.some((l) => l.includes("boundary check failed"))).toBe(true);
    expect(fake?.comments).toHaveLength(1);
    expect(fake?.comments[0]?.body).not.toContain("the analysis failed");
    expect(fake?.comments[0]?.body).toContain("what this pull request changes");
  });

  it("a fork, or a missing team value, never fails the job even when the server says check", async () => {
    fake = await startFakeGithub();
    const fork = await run(env(fake, pr("mallory/repo"), TEAM), deps(stubExec({ team: answer("check") })));
    expect(fork.boundaryCheck).toBe("off");
    for (const missing of Object.keys(TEAM)) {
      const r = await run(
        env(fake, pr(), { ...TEAM, [missing]: "" }),
        deps(stubExec({ team: answer("check") })),
      );
      expect(r.boundaryCheck, missing).toBe("off");
      expect(finishRun(r, {}, () => undefined)).toBe(0);
    }
  });

  it("a failed analysis (the review cannot be produced) never fails the job", async () => {
    const { r, exit } = await go("check", {}, { reviewFails: true });
    expect(r.boundaryCheck).toBe("off");
    expect(exit).toBe(0);
    expect(fake?.comments[0]?.body).toContain("the analysis failed");
  });

  it("still fails the job when the comment cannot be posted: the review goes to the summary, then the crossings", async () => {
    fake = await startFakeGithub({ refuseWrites: 403 });
    const e = env(fake, pr(), TEAM);
    const r = await run(e, deps(stubExec({ team: answer("check") })));
    expect(r.comment).toBe("summary");
    expect(finishRun(r, e, () => undefined)).toBe(1);
    const summary = summaryOf();
    expect(summary).toContain(MARKER);
    expect(summary.indexOf("## Boundary check failed")).toBeGreaterThan(summary.indexOf(MARKER));
    expect(summary).toContain("\n\n## Boundary check failed\n");
  });

  it("keeps the team token out of every output of the check", async () => {
    const { logs } = await go("check");
    expect(JSON.stringify([logs, summaryOf(), outputOf(), fake?.comments])).not.toContain(
      TEAM.CODEPLUMB_TEAM_TOKEN,
    );
  });
});

// The collisions section of the comment (the other open change sets). The CLI is a stand-in here, answering with what
// `codeplumb team collisions --json` prints for the Team layer fixture (the pull request whose head branch is
// `feat/slug-cache`: two direct collisions, with `feat/slug-rename` and with `feat/slug-docs` (both by the same
// person, so it is marked own), and one potential with `feat/queries`); the real CLI is in collisionsComment.e2e.test.ts.
describe("collisions in the pull request comment run", () => {
  const FIXTURES = join(import.meta.dirname, "../../fixtures/team-changesets");
  const readJson = <T>(file: string): T => JSON.parse(readFileSync(join(FIXTURES, file), "utf8")) as T;
  // The CLI answers only for the pull request it was asked about (`only`): the fixture's collisions of pull request 138.
  const COLLISIONS = readJson<{ a: string; b: string; tier: string; own?: boolean }[]>(
    "expected-collisions.json",
  ).filter((c) => c.a.endsWith("#138") || c.b.endsWith("#138"));
  const GITHUB_TOKEN = "ghs_github-token-41b7";
  const TEAM_TOKEN = "gct_team-token-9d2e";
  const TEAM = {
    CODEPLUMB_TEAM_SERVER: "https://team.example.test",
    CODEPLUMB_TEAM_ORG: "acme",
    CODEPLUMB_TEAM_TOKEN: TEAM_TOKEN,
  };
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
  const answer = (list: unknown[] = COLLISIONS) => ok(JSON.stringify({ collisions: list }));

  const event = (headRepo = "octo/repo", number = 138) => ({
    number,
    pull_request: {
      number,
      base: { sha: "a".repeat(40), ref: "main", repo: { full_name: "octo/repo" } },
      head: { sha: "b".repeat(40), ref: "feat/slug-cache", repo: { full_name: headRepo } },
      user: { login: "ana" },
      created_at: "2026-01-02T03:04:05Z",
    },
  });

  interface Call {
    args: string[];
    env: NodeJS.ProcessEnv | undefined;
  }
  /** A stand-in CLI: review and duplicates as canned JSON, `team boundaries` finds none, `team collisions` as given. */
  function stub(collisionsAnswer: { code: number; stdout: string; stderr: string }): Exec & {
    calls: Call[];
  } {
    const calls: Call[] = [];
    const exec: Exec = async (file, args, _cwd, e) => {
      calls.push({ args: [file, ...args], env: e });
      if (file === "git") return ok("");
      if (args[0] === "team" && args[1] === "collisions") return collisionsAnswer;
      if (args[0] === "team") return ok(JSON.stringify({ crossings: [], total: 0 }));
      if (args[0] === "review") return ok(JSON.stringify(sampleReview()));
      return ok(JSON.stringify(sampleDuplicates()));
    };
    return Object.assign(exec, { calls });
  }
  const collisionCalls = (e: { calls: Call[] }): Call[] =>
    e.calls.filter((c) => c.args[1] === "team" && c.args[2] === "collisions");
  const gh = (): Record<string, string> => ({ CODEPLUMB_TOKEN: GITHUB_TOKEN });
  const start = async (): Promise<FakeGithub> => {
    fake = await startFakeGithub({ token: GITHUB_TOKEN });
    return fake;
  };
  const HEADING = "### Collisions with open changes (3)";
  const SLUG_DOCS = "- branch `feat/slug-docs` (yours) changes the same code: `slugify`.";

  it("(a) the comment holds the collisions section before the consumers, and nothing else is changed", async () => {
    const api = await start();
    const plain = await run(env(api, event(), gh()), deps(stub(answer())));
    const withTeam = await run(env(api, event(), { ...gh(), ...TEAM }), deps(stub(answer())));
    expect(plain.body).not.toContain("### Collisions");
    const at = withTeam.body.indexOf(HEADING);
    const section = withTeam.body.slice(at, withTeam.body.indexOf("### Consumers"));
    expect(section).toContain(SLUG_DOCS);
    expect(withTeam.body).toBe(plain.body.replace("### Consumers", `${section}### Consumers`));
    expect(withTeam.collisions).toEqual(COLLISIONS);
    expect(withTeam.comment).toBe("updated");
  });

  it("asks the CLI for this pull request's collisions with the numbers and branches of the event, the team token only in that child", async () => {
    const api = await start();
    const exec = stub(answer());
    await run(env(api, event(), { ...gh(), ...TEAM }), deps(exec));
    const calls = collisionCalls(exec);
    expect(calls.map((c) => c.args)).toEqual([
      [
        "codeplumb",
        "team",
        "collisions",
        "--base",
        "a".repeat(40),
        "--head",
        "b".repeat(40),
        "--pr=138",
        "--owner=ana",
        "--head-ref=feat/slug-cache",
        "--base-branch=main",
        "--created-at=2026-01-02T03:04:05Z",
        "--json",
      ],
    ]);
    const child = calls[0]?.env;
    expect(child?.CODEPLUMB_SERVER).toBe(TEAM.CODEPLUMB_TEAM_SERVER);
    expect(child?.CODEPLUMB_ORG).toBe("acme");
    expect(child?.CODEPLUMB_TOKEN).toBe(TEAM_TOKEN);
    expect(Object.keys(child ?? {}).filter((k) => k.startsWith("CODEPLUMB_TEAM_"))).toEqual([]);
    expect(JSON.stringify(child)).not.toContain(GITHUB_TOKEN);
  });

  it("passes no --created-at when the event has no created_at", async () => {
    const api = await start();
    const exec = stub(answer());
    const e = event();
    const { created_at: _, ...pullRequest } = e.pull_request;
    await run(env(api, { ...e, pull_request: pullRequest }, { ...gh(), ...TEAM }), deps(exec));
    const args = collisionCalls(exec)[0]?.args ?? [];
    expect(args).toContain("--json");
    expect(args.filter((a) => a.startsWith("--created-at"))).toEqual([]);
  });

  it("gives the CLI the event's own commits, not a custom base or head input, and falls back to the inputs when the event has none", async () => {
    const api = await start();
    const range = (e: { calls: Call[] }): string[] => {
      const args = collisionCalls(e)[0]?.args ?? [];
      return [args[args.indexOf("--base") + 1] ?? "", args[args.indexOf("--head") + 1] ?? ""];
    };
    const custom = { CODEPLUMB_BASE: "c".repeat(40), CODEPLUMB_HEAD: "d".repeat(40) };
    const exec = stub(answer());
    await run(env(api, event(), { ...gh(), ...TEAM, ...custom }), deps(exec));
    // The review uses the inputs; the pull request's own change set uses the range the upload step sends.
    expect(exec.calls.find((c) => c.args[1] === "review")?.args[2]).toBe(
      `${"c".repeat(40)}...${"d".repeat(40)}`,
    );
    expect(range(exec)).toEqual(["a".repeat(40), "b".repeat(40)]);

    const bare = event();
    const noShas = {
      ...bare,
      pull_request: {
        ...bare.pull_request,
        base: { ref: "main", repo: { full_name: "octo/repo" } },
        head: { ref: "feat/slug-cache", repo: { full_name: "octo/repo" } },
      },
    };
    const fallback = stub(answer());
    await run(env(api, noShas, { ...gh(), ...TEAM, ...custom }), deps(fallback));
    expect(range(fallback)).toEqual(["c".repeat(40), "d".repeat(40)]);
  });

  it("(b) a pull request with no collision has no section, and the comment is the one it was", async () => {
    const api = await start();
    const plain = await run(env(api, event(), gh()), deps(stub(answer())));
    const empty = await run(env(api, event(), { ...gh(), ...TEAM }), deps(stub(answer([]))));
    expect(empty.body).toBe(plain.body);
  });

  it("(c) a failing pull (the CLI exits 1, or prints no JSON) leaves no line, no warning and no failure", async () => {
    const api = await start();
    const plain = await run(env(api, event(), gh()), deps(stub(answer())));
    for (const bad of [
      { code: 1, stdout: "", stderr: `team_unreachable: The server answered 500 (${TEAM_TOKEN}).\n` },
      ok("oops"),
      ok("{}"),
    ]) {
      const logs: string[] = [];
      const r = await run(env(api, event(), { ...gh(), ...TEAM }), {
        ...deps(stub(bad)),
        log: (l) => logs.push(l),
      });
      expect(r.body).toBe(plain.body);
      expect(r.comment).not.toBe("summary");
      expect(r.collisions).toEqual([]);
      expect(r.boundaryCheck).toBe("off");
      expect(logs.filter((l) => l.startsWith("::warning"))).toEqual([]);
      expect(logs.some((l) => l.includes("team collisions unavailable"))).toBe(true);
      expect(logs.join("\n")).not.toContain(TEAM_TOKEN);
    }
  });

  it("(d) without the three team values there is no request and the comment is byte-identical", async () => {
    const api = await start();
    const exec = stub(answer());
    const plain = await run(env(api, event(), gh()), deps(exec));
    expect(collisionCalls(exec)).toEqual([]);
    for (const missing of Object.keys(TEAM)) {
      const some = await run(env(api, event(), { ...gh(), ...TEAM, [missing]: "" }), deps(exec));
      expect(some.body, missing).toBe(plain.body);
    }
    expect(collisionCalls(exec)).toEqual([]);
  });

  it("(e) a pull request from a fork makes no request and has no line", async () => {
    const api = await start();
    const exec = stub(answer());
    const r = await run(env(api, event("mallory/repo"), { ...gh(), ...TEAM }), deps(exec));
    expect(collisionCalls(exec)).toEqual([]);
    expect(r.body).not.toContain("### Collisions");
    expect(r.collisions).toEqual([]);
  });

  it("asks nothing when the event does not name the head branch, base branch and author, or the number is not a pull request's", async () => {
    const api = await start();
    const exec = stub(answer());
    const e = event();
    const cases = [
      { ...e, pull_request: { ...e.pull_request, head: { ...e.pull_request.head, ref: undefined } } },
      { ...e, pull_request: { ...e.pull_request, base: { ...e.pull_request.base, ref: "" } } },
      { ...e, pull_request: { ...e.pull_request, user: null } },
      { pull_request: { ...e.pull_request, number: undefined } },
    ];
    for (const ev of cases) {
      const r = await run(env(api, ev, { ...gh(), ...TEAM }), deps(exec));
      expect(r.body).not.toContain("### Collisions");
    }
    expect(collisionCalls(exec)).toEqual([]);
  });

  it("(f) the team token never reaches the GitHub client: the fake API takes only the GitHub token, and sees nothing else", async () => {
    const api = await start();
    const r = await run(env(api, event(), { ...gh(), ...TEAM }), deps(stub(answer())));
    expect(r.comment).not.toBe("summary");
    expect(api.calls.length).toBeGreaterThan(0);
    expect(api.calls.every((c) => c.status < 400)).toBe(true);
    expect(JSON.stringify([api.calls, api.comments])).not.toContain(TEAM_TOKEN);
    // A run whose only token is the team's is refused by the fake API (401), so it cannot have been passed on.
    const refused = await run(
      env(api, event(), { ...TEAM, CODEPLUMB_TOKEN: TEAM_TOKEN }),
      deps(stub(answer())),
    );
    expect(refused.comment).toBe("summary");
  });

  it("(g) a row with a wrong field is dropped and the rest printed, from an older CLI with no owners", async () => {
    const api = await start();
    const good = {
      a: "cs:pr:fixture/pnpm-turbo#138",
      b: "cs:session:fixture/pnpm-turbo:0123456789ab",
      tier: "direct",
      nodes: [],
      nodes_total: 0,
    };
    const bad = [
      { ...good, tier: "near" },
      { ...good, nodes: [1] },
      { ...good, nodes_total: "1" },
      { ...good, land_first: 4 },
      { ...good, own: "yes" },
      { ...good, a: undefined },
    ];
    const r = await run(env(api, event(), { ...gh(), ...TEAM }), deps(stub(answer([...bad, good]))));
    expect(r.body).toContain("### Collisions with open changes (1)\n\n- an agent session changes");
    expect(r.collisions).toEqual([good]);
  });

  it("(h) names the owner of a session, and warns once about the landing order unless it is off", async () => {
    const api = await start();
    const session = "cs:session:fixture/pnpm-turbo:0123456789ab";
    const rows = [
      {
        a: "cs:pr:fixture/pnpm-turbo#138",
        b: session,
        tier: "direct",
        nodes: [],
        nodes_total: 0,
        land_first: session,
        land_first_reason: "older",
      },
    ];
    const printed = ok(
      JSON.stringify({ collisions: rows, owners: { [session]: "sam\n::error::`x`</sub>" } }),
    );
    const go = async (order: string) => {
      const logs: string[] = [];
      const r = await run(env(api, event(), { ...gh(), ...TEAM, CODEPLUMB_LANDING_ORDER: order }), {
        ...deps(stub(printed)),
        log: (l) => logs.push(l),
      });
      return { body: r.body, logs };
    };
    const warn = await go("");
    expect(warn.body).toContain("- agent session of `sam ::error::'x'</sub>` changes the same code.");
    expect(warn.body).toContain("Land that session's change first (it is older).");
    expect(warn.logs.filter((l) => l.startsWith("::"))).toEqual([
      "::warning title=CodePlumb landing order::This pull request should land after 1 other open change. The CodePlumb comment has the reasons.",
    ]);
    expect(warn.logs.join("\n")).not.toContain("sam");
    const off = await go(" OFF ");
    expect(off.body).not.toContain("Land ");
    expect(off.logs.filter((l) => l.startsWith("::"))).toEqual([]);
    const other = await go("@evil");
    expect(other.body).toBe(warn.body);
    expect(other.logs.filter((l) => l.startsWith("::notice"))).toEqual([
      "::notice title=CodePlumb::landing-order must be off, warn or block; using warn",
    ]);
  });

  it("keeps the whole list (all tiers) for the upload step", async () => {
    const api = await start();
    const more = [
      ...COLLISIONS,
      { a: "cs:pr:fixture/pnpm-turbo#138", b: "cs:pr:fixture/pnpm-turbo#150", tier: "direct" },
      { a: "cs:pr:fixture/pnpm-turbo#138", b: "cs:branch:fixture/pnpm-turbo:x", tier: "reachable" },
    ].map((c) => ({ nodes: [], nodes_total: 0, ...c }));
    const r = await run(env(api, event(), { ...gh(), ...TEAM }), deps(stub(answer(more))));
    expect(r.body).toContain("### Collisions with open changes (5)");
    expect(r.collisions).toHaveLength(5);
  });

  // The hand-over to the upload step: `$RUNNER_TEMP/codeplumb/collisions.json`.
  describe("the file for the upload step", () => {
    const FILE = (temp: string): string => join(temp, "codeplumb", "collisions.json");
    const temp = (): string => {
      const t = join(dir, "runner-temp");
      mkdirSync(t, { recursive: true });
      return t;
    };
    const readFile = (t: string): { collisions: unknown[]; collisions_total: number } =>
      JSON.parse(readFileSync(FILE(t), "utf8"));
    const withTemp = (t: string, extra: Record<string, string> = {}) => ({
      ...gh(),
      ...TEAM,
      RUNNER_TEMP: t,
      ...extra,
    });
    const synthetic = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        a: "cs:pr:fixture/pnpm-turbo#138",
        b: `cs:pr:fixture/pnpm-turbo#${1000 + i}`,
        tier: "direct",
        nodes: [],
        nodes_total: 0,
      }));

    it("(a) holds the list the comment's section was taken from, all tiers, own and land_first included, and its total", async () => {
      const api = await start();
      const t = temp();
      const r = await run(env(api, event(), withTemp(t)), deps(stub(answer())));
      expect(readFile(t)).toEqual({ collisions: COLLISIONS, collisions_total: 3 });
      expect(readFile(t).collisions).toEqual(r.collisions);
      // the same list gives the comment's section
      expect(r.body).toContain(`### Collisions with open changes (${COLLISIONS.length})`);
      expect(COLLISIONS.map((c) => c.own)).toContain(true);
      expect(COLLISIONS.map((c) => (c as { land_first_reason?: string }).land_first_reason)).toContain(
        "upstream",
      );
    });

    it("(b) is written for an empty answer as an empty list with a total of 0", async () => {
      const api = await start();
      const t = temp();
      await run(env(api, event(), withTemp(t)), deps(stub(answer([]))));
      expect(readFile(t)).toEqual({ collisions: [], collisions_total: 0 });
    });

    it("(c) is not written when the pull of the open change sets failed, and a file left by an earlier run is removed", async () => {
      const api = await start();
      const t = temp();
      mkdirSync(join(t, "codeplumb"), { recursive: true });
      writeFileSync(FILE(t), '{"collisions":[],"collisions_total":0}\n');
      const logs: string[] = [];
      for (const bad of [
        { code: 1, stdout: "", stderr: "team_unreachable: The server answered 500.\n" },
        ok("oops"),
        ok("{}"),
      ]) {
        const r = await run(env(api, event(), withTemp(t)), { ...deps(stub(bad)), log: (l) => logs.push(l) });
        expect(existsSync(FILE(t))).toBe(false);
        expect(r.comment).not.toBe("summary");
        expect(r.body).not.toContain("### Collisions");
      }
      expect(logs.filter((l) => l.startsWith("::warning"))).toEqual([]);
    });

    it("(d) holds the first 50 of 60 and the full count", async () => {
      const api = await start();
      const t = temp();
      const sixty = synthetic(60);
      const r = await run(env(api, event(), withTemp(t)), deps(stub(answer(sixty))));
      const file = readFile(t);
      expect(file.collisions).toEqual(sixty.slice(0, 50));
      expect(file.collisions_total).toBe(60);
      // the comment counts the whole list, not the file's cut
      expect(r.body).toContain("### Collisions with open changes (60)");
      expect(r.collisions).toHaveLength(60);
    });

    it("(e) leaves the comment byte-identical to the run without RUNNER_TEMP", async () => {
      const api = await start();
      const without = await run(env(api, event(), { ...gh(), ...TEAM }), deps(stub(answer())));
      const t = temp();
      const withFile = await run(env(api, event(), withTemp(t)), deps(stub(answer())));
      expect(withFile.body).toBe(without.body);
      expect(existsSync(FILE(t))).toBe(true);
    });

    it("writes nothing without the team values, for a fork, when the event is incomplete, or when the analysis failed", async () => {
      const api = await start();
      const t = temp();
      await run(env(api, event(), { ...gh(), RUNNER_TEMP: t }), deps(stub(answer())));
      expect(existsSync(FILE(t))).toBe(false);
      await run(env(api, event("mallory/repo"), withTemp(t)), deps(stub(answer())));
      expect(existsSync(FILE(t))).toBe(false);
      const e = event();
      await run(
        env(api, { ...e, pull_request: { ...e.pull_request, user: null } }, withTemp(t)),
        deps(stub(answer())),
      );
      expect(existsSync(FILE(t))).toBe(false);
      // a later failure turns the comment into the failure comment: the list is unknown to it, so none is handed over
      const failing: Exec = async (file, args, cwd, e2) => {
        if (args[0] === "review") return { code: 1, stdout: "", stderr: "codeplumb: unknown git ref\n" };
        return stub(answer())(file, args, cwd, e2);
      };
      await run(env(api, event(), withTemp(t)), deps(failing));
      expect(existsSync(FILE(t))).toBe(false);
    });

    it("writes nothing when RUNNER_TEMP is not set", async () => {
      const api = await start();
      const r = await run(env(api, event(), { ...gh(), ...TEAM }), deps(stub(answer())));
      expect(r.collisions).toEqual(COLLISIONS);
      expect(r.body).toContain("### Collisions with open changes (3)");
    });

    it("an unwritable RUNNER_TEMP is one plain log line: the comment and its result are unchanged", async () => {
      const api = await start();
      const blocked = join(dir, "not-a-directory");
      writeFileSync(blocked, "x");
      const logs: string[] = [];
      const plain = await run(env(api, event(), { ...gh(), ...TEAM }), deps(stub(answer())));
      const r = await run(env(api, event(), withTemp(blocked)), {
        ...deps(stub(answer())),
        log: (l) => logs.push(l),
      });
      expect(r.body).toBe(plain.body);
      expect(r.comment).not.toBe("summary");
      // the fixture's pull request 142 should land first: the only warning of the run
      expect(logs.filter((l) => l.startsWith("::warning"))).toEqual([
        expect.stringContaining("title=CodePlumb landing order::"),
      ]);
      expect(
        logs.some((l) => l.startsWith("codeplumb-action: collisions not handed to the upload step")),
      ).toBe(true);
    });

    it("holds no token", async () => {
      const api = await start();
      const t = temp();
      await run(env(api, event(), withTemp(t)), deps(stub(answer())));
      const text = readFileSync(FILE(t), "utf8");
      expect(text).not.toContain(TEAM_TOKEN);
      expect(text).not.toContain(GITHUB_TOKEN);
    });
  });
});

describe("gate result in the comment run", () => {
  const GATE = {
    conclusion: "failure",
    title: "1 blocking finding(s)",
    blocking: 1,
    warnings: 0,
    existing: 0,
    waived: 0,
    policy: "a".repeat(40),
    blockingFindings: [
      { path: "src/orders/invoice.ts", line: 3, check: "boundary", message: "Orders must not use Catalog" },
    ],
    blockingMore: 0,
    notes: [],
    teamChecked: true,
    teamBlocking: 1,
  };
  const writeGate = (text: string): string => {
    const temp = join(dir, "temp");
    mkdirSync(join(temp, "codeplumb"), { recursive: true });
    writeFileSync(join(temp, "codeplumb/gate.json"), text);
    return temp;
  };

  it("adds the gate section after the header when gate.json exists", async () => {
    fake = await startFakeGithub();
    const temp = writeGate(JSON.stringify(GATE));
    await run(env(fake, pr(), { RUNNER_TEMP: temp }), deps(stubExec()));
    const body = fake.comments[0]?.body ?? "";
    expect(body).toContain("### Gate\n\n**Failed:** 1 blocking finding(s).");
    expect(body.indexOf("### Gate")).toBeGreaterThan(
      body.indexOf("## CodePlumb: what this pull request changes"),
    );
    expect(body.indexOf("### Gate")).toBeLessThan(body.indexOf("### Duplicates"));
  });

  it("adds no section and logs one line when gate.json is bad, or absent", async () => {
    fake = await startFakeGithub();
    const logs: string[] = [];
    const temp = writeGate("{ not json");
    await run(env(fake, pr(), { RUNNER_TEMP: temp }), { ...deps(stubExec()), log: (l) => logs.push(l) });
    expect(fake.comments[0]?.body).not.toContain("### Gate");
    expect(logs.filter((l) => l === "codeplumb-action: gate.json unreadable, no gate section")).toHaveLength(
      1,
    );
    // no file: the comment is today's, with no log line about it
    const logs2: string[] = [];
    await run(env(fake, pr(), { RUNNER_TEMP: join(dir, "elsewhere") }), {
      ...deps(stubExec()),
      log: (l) => logs2.push(l),
    });
    expect(logs2.some((l) => l.includes("gate.json"))).toBe(false);
  });

  it("with gate.json and a failed boundary check, finishRun returns 0 and still writes boundary-check=failed", () => {
    const temp = writeGate(JSON.stringify(GATE));
    const result = {
      comment: "created" as const,
      url: "",
      body: "",
      boundaryCheck: "failed" as const,
      boundaryCrossings: [],
      collisions: [],
    };
    const e = {
      RUNNER_TEMP: temp,
      GITHUB_OUTPUT: join(dir, "output.txt"),
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
    };
    expect(finishRun(result, e, () => undefined)).toBe(0);
    expect(readFileSync(join(dir, "output.txt"), "utf8")).toContain("boundary-check=failed\n");
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain("## Boundary check failed");
    // a gate that failed open did not look at the crossing: the boundary check still decides
    writeGate(JSON.stringify({ ...GATE, conclusion: "neutral", reason: "x" }));
    expect(finishRun(result, e, () => undefined)).toBe(1);
    // the gate's own team call failed (it never evaluated team boundaries), so a failing check here still fails the job,
    // whether the gate ended in success or in a failure for another finding
    writeGate(JSON.stringify({ ...GATE, conclusion: "success", teamChecked: false, teamBlocking: 0 }));
    expect(finishRun(result, e, () => undefined)).toBe(1);
    writeGate(JSON.stringify({ ...GATE, teamChecked: false }));
    expect(finishRun(result, e, () => undefined)).toBe(1);
    // a gate that evaluated team boundaries and ended in success disagrees with this check: this check decides
    writeGate(JSON.stringify({ ...GATE, conclusion: "success", teamBlocking: 0 }));
    expect(finishRun(result, e, () => undefined)).toBe(1);
    // without the file it is today's behavior
    expect(finishRun(result, { ...e, RUNNER_TEMP: join(dir, "none") }, () => undefined)).toBe(1);
  });
});

describe("team-hint (issue #431)", () => {
  const notices = (value: string | undefined) => {
    const lines: string[] = [];
    const on = teamHintInput(value, (l) => lines.push(l));
    return { on, lines };
  };

  it("is on by default, and off only for off, whatever the case or the spaces", () => {
    expect(notices(undefined)).toEqual({ on: true, lines: [] });
    expect(notices("")).toEqual({ on: true, lines: [] });
    expect(notices("on")).toEqual({ on: true, lines: [] });
    expect(notices(" ON ")).toEqual({ on: true, lines: [] });
    expect(notices("off").on).toBe(false);
    expect(notices("  Off\n").on).toBe(false);
  });

  it("keeps the line for a typo and logs one notice that does not echo the value", () => {
    const r = notices("offf");
    expect(r.on).toBe(true);
    expect(r.lines).toEqual(["::notice title=CodePlumb::team-hint must be on or off; using on"]);
    expect(r.lines.join("\n")).not.toContain("offf");
  });

  it("is shown unless off, the three team values, a fork or mode check hold", () => {
    const shown = { on: true, teamsSet: false, fork: false, check: false };
    expect(teamHintShown(shown)).toBe(true);
    expect(teamHintShown({ ...shown, on: false })).toBe(false);
    expect(teamHintShown({ ...shown, teamsSet: true })).toBe(false);
    expect(teamHintShown({ ...shown, fork: true })).toBe(false);
    expect(teamHintShown({ ...shown, check: true })).toBe(false);
  });
});

// Callers in other repositories: the child `codeplumb team cross-repo --json` is a stand-in here; the real CLI is in
// packages/cli/src/commands/team-cross-repo.test.ts.
describe("cross-repo sections in the pull request comment run", () => {
  const GITHUB_TOKEN = "ghs_github-token-41b7";
  const TEAM_TOKEN = "gct_team-token-9d2e";
  const TEAM = {
    CODEPLUMB_TEAM_SERVER: "https://team.example.test",
    CODEPLUMB_TEAM_ORG: "acme",
    CODEPLUMB_TEAM_TOKEN: TEAM_TOKEN,
  };
  const ok = (stdout: string, stderr = "") => ({ code: 0, stdout, stderr });
  const NAMED = [
    {
      role: "calls",
      method: "GET",
      path: "/users/{}",
      possible: false,
      repo: "acme/web",
      main: true,
      prs: [77],
    },
    {
      role: "serves",
      method: "GET",
      path: "/users/{}",
      possible: true,
      repo: "acme/api",
      main: true,
      prs: [31],
    },
  ];
  const COUNTED = [
    { role: "calls", method: "GET", path: "/users/{}", possible: false, repos: 2 },
    { role: "serves", method: "GET", path: "/users/{}", possible: true, repos: 1 },
  ];
  const event = (over: { headRepo?: string; repository?: unknown } = {}) => ({
    number: 138,
    ...(over.repository === undefined ? {} : { repository: over.repository }),
    pull_request: {
      number: 138,
      base: { sha: "a".repeat(40), ref: "main", repo: { full_name: "octo/repo" } },
      head: { sha: "b".repeat(40), ref: "feat/x", repo: { full_name: over.headRepo ?? "octo/repo" } },
      user: { login: "ana" },
      created_at: "2026-01-02T03:04:05Z",
    },
  });
  interface Call {
    args: string[];
    env: NodeJS.ProcessEnv | undefined;
    timeoutMs: number | undefined;
  }
  function stub(
    cross:
      | (() => Promise<{ code: number; stdout: string; stderr: string; timedOut?: true }>)
      | { code: number; stdout: string; stderr: string; timedOut?: true },
  ) {
    const calls: Call[] = [];
    const exec: Exec = async (file, args, _cwd, e, timeoutMs) => {
      calls.push({ args: [file, ...args], env: e, timeoutMs });
      if (file === "git") return ok("");
      if (args[0] === "team" && args[1] === "cross-repo")
        return typeof cross === "function" ? cross() : cross;
      if (args[0] === "team" && args[1] === "collisions") return ok(JSON.stringify({ collisions: [] }));
      if (args[0] === "team") return ok(JSON.stringify({ crossings: [], total: 0 }));
      if (args[0] === "review") return ok(JSON.stringify(sampleReview()));
      return ok(JSON.stringify(sampleDuplicates()));
    };
    return Object.assign(exec, { calls });
  }
  const crossCalls = (e: { calls: Call[] }): Call[] =>
    e.calls.filter((c) => c.args[1] === "team" && c.args[2] === "cross-repo");
  const gh = (): Record<string, string> => ({ CODEPLUMB_TOKEN: GITHUB_TOKEN });
  const start = async (): Promise<FakeGithub> => {
    fake = await startFakeGithub({ token: GITHUB_TOKEN });
    return fake;
  };
  const answer = (findings: unknown[]) => ok(JSON.stringify({ findings }));
  const heading = "### Callers in other repositories";

  it("names the repositories and pull requests for a private repository, and asks the child with --private", async () => {
    const api = await start();
    const exec = stub(answer(NAMED));
    const plain = await run(env(api, event({ repository: { private: true } }), gh()), deps(stub(answer([]))));
    const r = await run(env(api, event({ repository: { private: true } }), { ...gh(), ...TEAM }), deps(exec));
    expect(r.body).toContain(
      "- `GET /users/{}` is called by `acme/web`. `acme/web#77` also changes that call.",
    );
    expect(r.body).toContain("- `GET /users/{}` may be served by `acme/api`. `acme/api#31` changes it.");
    expect(r.body.indexOf(heading)).toBeLessThan(r.body.indexOf("### Consumers"));
    expect(r.body.replace(/### Callers[\s\S]*?(?=### Consumers)/, "")).toBe(plain.body);
    const calls = crossCalls(exec);
    expect(calls.map((c) => c.args)).toEqual([
      [
        "codeplumb",
        "team",
        "cross-repo",
        "--base",
        "a".repeat(40),
        "--head",
        "b".repeat(40),
        "--pr=138",
        "--owner=ana",
        "--head-ref=feat/x",
        "--base-branch=main",
        "--created-at=2026-01-02T03:04:05Z",
        "--private",
        "--limit-ms=180000",
        "--json",
      ],
    ]);
    const child = calls[0]?.env;
    expect(child?.CODEPLUMB_TOKEN).toBe(TEAM_TOKEN);
    expect(child?.CODEPLUMB_SERVER).toBe(TEAM.CODEPLUMB_TEAM_SERVER);
    expect(Object.keys(child ?? {}).filter((k) => k.startsWith("CODEPLUMB_TEAM_"))).toEqual([]);
    expect(JSON.stringify(child)).not.toContain(GITHUB_TOKEN);
    expect(calls[0]?.timeoutMs).toBeGreaterThan(0);
  });

  it("keeps removed on a calls line, drops it on a serves line, and renders the removed sentence", async () => {
    const api = await start();
    const found = [
      { ...NAMED[0], removed: true },
      { ...NAMED[1], removed: true },
      { ...NAMED[0], path: "/other", removed: "yes" },
    ];
    const r = await run(
      env(api, event({ repository: { private: true } }), { ...gh(), ...TEAM }),
      deps(stub(answer(found))),
    );
    expect(r.body).toContain(
      "- `GET /users/{}` is removed here and is called by `acme/web`. `acme/web#77` also changes that call.",
    );
    expect(r.body).toContain("- `GET /other` is called by `acme/web`. `acme/web#77` also changes that call.");
    expect(r.body).toContain("- `GET /users/{}` may be served by `acme/api`. `acme/api#31` changes it.");
    expect(r.body).not.toContain("removed here and may be served");
  });

  it.each([
    ["private is false", { private: false }],
    ["the event has no repository", undefined],
    ["private is the string true", { private: "true" }],
    ["private is a number", { private: 1 }],
    ["private is missing", {}],
    ["the repository is internal", { private: true, visibility: "internal" }],
    ["visibility is not private", { private: true, visibility: "public" }],
  ])(
    "prints only counts when %s: the child is not asked for names and a name it sends anyway is dropped",
    async (_label, repository) => {
      const api = await start();
      const counted = stub(answer(COUNTED));
      const r = await run(env(api, event({ repository }), { ...gh(), ...TEAM }), deps(counted));
      expect(crossCalls(counted)[0]?.args).not.toContain("--private");
      expect(r.body).toContain("- `GET /users/{}` is called from 2 other repositories.");
      expect(r.body).toContain("- `GET /users/{}` may be changed in 1 other repository.");
      expect(r.body).not.toMatch(/acme\/|#\d+`/);
      // a child that names a repository anyway (an older or hostile one): those lines are dropped, never printed
      const leaky = await run(
        env(api, event({ repository }), { ...gh(), ...TEAM }),
        deps(stub(answer(NAMED))),
      );
      expect(leaky.body).not.toContain("acme/web");
      expect(leaky.body).not.toContain("acme/api");
      expect(leaky.body).not.toContain(heading);
    },
  );

  it("a match for the asking repository is not in the answer the comment prints (the child drops it) and an unknown line shape is ignored", async () => {
    const api = await start();
    const r = await run(
      env(api, event({ repository: { private: true } }), { ...gh(), ...TEAM }),
      deps(
        stub(
          answer([{ role: "x" }, 5, null, { ...NAMED[0], repo: "not a repo" }, { ...NAMED[0], prs: [0] }]),
        ),
      ),
    );
    expect(r.body).not.toContain(heading);
  });

  it("a repository name that could break out of its span never reaches the comment from the child", async () => {
    const api = await start();
    const bad = { ...NAMED[0], repo: "`x` <!-- " };
    const r = await run(
      env(api, event({ repository: { private: true } }), { ...gh(), ...TEAM }),
      deps(stub(answer([bad]))),
    );
    expect(r.body).not.toContain("`x`");
    expect(r.body).not.toContain(heading);
  });

  it("makes no request and changes nothing without the three team values, or for a fork", async () => {
    const api = await start();
    const exec = stub(answer(NAMED));
    const plain = await run(env(api, event(), gh()), deps(exec));
    for (const missing of Object.keys(TEAM)) {
      const some = await run(env(api, event(), { ...gh(), ...TEAM, [missing]: "" }), deps(exec));
      expect(some.body, missing).toBe(plain.body);
    }
    const fork = await run(env(api, event({ headRepo: "mallory/repo" }), { ...gh(), ...TEAM }), deps(exec));
    expect(crossCalls(exec)).toEqual([]);
    expect(fork.body).not.toContain(heading);
  });

  it("an older server (the child prints no finding) gives no section and no difference", async () => {
    const api = await start();
    const plain = await run(env(api, event(), gh()), deps(stub(answer([]))));
    const r = await run(
      env(api, event({ repository: { private: true } }), { ...gh(), ...TEAM }),
      deps(stub(answer([]))),
    );
    expect(r.body).toBe(plain.body);
  });

  it.each([
    [
      "401, 403, 404, 413, 429 or 5xx: the child exits 1",
      { code: 1, stdout: "", stderr: `team_unauthorized: ${TEAM_TOKEN}\n` },
    ],
    ["a body that is not JSON", ok("oops")],
    ["a body without findings", ok("{}")],
    [
      "an oversized or malformed answer: the child prints one line and no finding",
      ok(
        JSON.stringify({ findings: [] }),
        "cross-repo lookup unavailable: the answer was too large or not valid\n",
      ),
    ],
  ])(
    "%s: no section, one plain log line without the token, the job and the rest of the comment unchanged",
    async (_label, child) => {
      const api = await start();
      const plain = await run(env(api, event(), gh()), deps(stub(answer([]))));
      const logs: string[] = [];
      const r = await run(env(api, event({ repository: { private: true } }), { ...gh(), ...TEAM }), {
        ...deps(stub(child)),
        log: (l) => logs.push(l),
      });
      expect(r.body).toBe(plain.body);
      expect(r.comment).not.toBe("summary");
      expect(logs.filter((l) => l.startsWith("::warning"))).toEqual([]);
      expect(logs.join("\n")).not.toContain(TEAM_TOKEN);
      expect(logs.filter((l) => l.includes("cross-repo lookup unavailable"))).toHaveLength(1);
    },
  );

  it("is private for private true, with no visibility or visibility private", async () => {
    const api = await start();
    for (const repository of [{ private: true }, { private: true, visibility: "private" }]) {
      const exec = stub(answer(NAMED));
      await run(env(api, event({ repository }), { ...gh(), ...TEAM }), deps(exec));
      expect(crossCalls(exec)[0]?.args).toContain("--private");
    }
  });

  it("CODEPLUMB_CROSS_REPO=off makes no child call and changes nothing", async () => {
    const api = await start();
    const exec = stub(answer(NAMED));
    const plain = await run(env(api, event(), gh()), deps(exec));
    const off = await run(
      env(api, event({ repository: { private: true } }), { ...gh(), ...TEAM, CODEPLUMB_CROSS_REPO: "off" }),
      deps(exec),
    );
    expect(crossCalls(exec)).toEqual([]);
    expect(off.body).toBe(plain.body);
  });

  it("CODEPLUMB_CROSS_REPO=disabled (and every other off spelling) makes no child call", async () => {
    const api = await start();
    for (const v of ["disabled", " NO ", "n", "none", "Disable"]) {
      const exec = stub(answer(NAMED));
      await run(
        env(api, event({ repository: { private: true } }), { ...gh(), ...TEAM, CODEPLUMB_CROSS_REPO: v }),
        deps(exec),
      );
      expect(crossCalls(exec)).toEqual([]);
    }
    const on = stub(answer(NAMED));
    await run(
      env(api, event({ repository: { private: true } }), { ...gh(), ...TEAM, CODEPLUMB_CROSS_REPO: "maybe" }),
      deps(on),
    );
    expect(crossCalls(on)).toHaveLength(1);
  });

  it("keeps the same off list as core", () => {
    const source = readFileSync(join(import.meta.dirname, "../../packages/core/src/config/team.ts"), "utf8");
    const listed = /CROSS_REPO_OFF_VALUES = \[([^\]]*)\]/.exec(source)?.[1] ?? "";
    const core = [...listed.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(
      core.length,
      "CROSS_REPO_OFF_VALUES was not found in packages/core/src/config/team.ts",
    ).toBeGreaterThan(0);
    expect(
      [...CROSS_REPO_OFF].sort(),
      "the Action's CROSS_REPO_OFF and core's CROSS_REPO_OFF_VALUES must list the same spellings",
    ).toEqual([...core].sort());
  });

  it("a child that throws is a log line, never a failed run", async () => {
    const api = await start();
    const logs: string[] = [];
    const r = await run(env(api, event(), { ...gh(), ...TEAM }), {
      ...deps(
        stub(async () => {
          throw new Error(`boom ${TEAM_TOKEN}`);
        }),
      ),
      log: (l) => logs.push(l),
    });
    expect(r.comment).not.toBe("summary");
    expect(logs.some((l) => l.includes("cross-repo lookup unavailable"))).toBe(true);
    expect(logs.join("\n")).not.toContain(TEAM_TOKEN);
  });

  it("passes the child the time limit it was given, as its own limit too", async () => {
    const api = await start();
    const exec = stub(answer([]));
    await run(env(api, event(), { ...gh(), ...TEAM }), { ...deps(exec), crossRepoLimitMs: 4321 });
    expect(crossCalls(exec)[0]?.timeoutMs).toBe(4321);
    expect(crossCalls(exec)[0]?.args).toContain("--limit-ms=4321");
  });

  // The child keeps its base pass well inside the Action's limit, so a kill there is the last resort: it prints nothing,
  // and the section says only that the lookup did not finish.
  it.each([
    ["private", true],
    ["public", false],
  ])(
    "a child killed at the Action's limit says so in a %s repository's comment, with one log line",
    async (_label, isPrivate) => {
      const api = await start();
      const plain = await run(env(api, event(), gh()), deps(stub(answer([]))));
      const logs: string[] = [];
      const r = await run(env(api, event({ repository: { private: isPrivate } }), { ...gh(), ...TEAM }), {
        ...deps(stub({ code: 143, stdout: "", stderr: "", timedOut: true })),
        log: (l) => logs.push(l),
      });
      const note =
        "### Callers in other repositories\n\n<sub>The cross-repo lookup did not finish on this run.</sub>\n";
      expect(r.body).toContain(note);
      expect(r.body.replace(`\n${note}`, "")).toBe(plain.body);
      expect(logs.filter((l) => l.includes("cross-repo lookup unavailable"))).toHaveLength(1);
    },
  );

  it.each([
    ["large", "the repository is too large"],
    ["slow", "the check took too long"],
    ["many", "this pull request changes too many files"],
    ["unread", "the base could not be compared"],
  ])(
    "a child that skipped the removed-route check (%s) keeps its lines and adds one note after them",
    async (why, text) => {
      const api = await start();
      const note = `<sub>Removed routes were not checked on this run: ${text}.</sub>`;
      const priv = event({ repository: { private: true } });
      const r = await run(
        env(api, priv, { ...gh(), ...TEAM }),
        deps(stub(ok(JSON.stringify({ findings: COUNTED, skipped: why })))),
      );
      expect(r.body).toContain("- `GET /users/{}` is called from 2 other repositories.");
      expect(r.body).toContain(note);
      expect(r.body.indexOf(note)).toBeGreaterThan(r.body.indexOf("is changed in 1 other repository"));
      expect(r.body.indexOf(note)).toBeLessThan(r.body.indexOf("### Consumers"));
      const plain = await run(
        env(api, priv, { ...gh(), ...TEAM }),
        deps(stub(ok(JSON.stringify({ findings: COUNTED })))),
      );
      expect(plain.body).not.toContain("Removed routes were not checked");
      expect(r.body.replace(`\n${note}\n`, "")).toBe(plain.body);
    },
  );

  it("a child that skipped the check with no line left prints the note alone only when a route may have been removed", async () => {
    const api = await start();
    const priv = event({ repository: { private: true } });
    const plain = await run(env(api, priv, { ...gh(), ...TEAM }), deps(stub(answer([]))));
    const alone = await run(
      env(api, priv, { ...gh(), ...TEAM }),
      deps(stub(ok(JSON.stringify({ findings: [], skipped: "many", unchecked: true })))),
    );
    const note =
      "<sub>Removed routes were not checked on this run: this pull request changes too many files.</sub>";
    expect(alone.body).toContain(note);
    expect(alone.body.replace(`\n### Callers in other repositories\n\n${note}\n`, "")).toBe(plain.body);
    for (const answerOf of [
      { findings: [], skipped: "slow" },
      { findings: [], skipped: "slow", unchecked: "yes" },
    ]) {
      const r = await run(env(api, priv, { ...gh(), ...TEAM }), deps(stub(ok(JSON.stringify(answerOf)))));
      expect(r.body).toBe(plain.body);
    }
  });

  it("parseCrossRepoSkipped accepts exactly large, slow, many and unread", () => {
    for (const v of ["large", "slow", "many", "unread"])
      expect(parseCrossRepoSkipped(JSON.stringify({ skipped: v }))).toBe(v);
    for (const v of ["", "Large", "none", 1, true, null, ["slow"]])
      expect(parseCrossRepoSkipped(JSON.stringify({ skipped: v }))).toBeUndefined();
    expect(parseCrossRepoSkipped("oops")).toBeUndefined();
  });

  it("a value of skipped that the Action does not know is no note", async () => {
    const api = await start();
    const r = await run(
      env(api, event({ repository: { private: true } }), { ...gh(), ...TEAM }),
      deps(stub(ok(JSON.stringify({ findings: COUNTED, skipped: "<b>x</b>" })))),
    );
    expect(r.body).not.toContain("Removed routes were not checked");
  });
});
