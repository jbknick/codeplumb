import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildComment, type CrossingFinding, MARKER, MAX_BODY } from "./comment.js";
import { type Exec, finishRun, isForkPullRequest, run } from "./run.js";
import { sampleDuplicates, sampleReview } from "./sample.js";
import { type FakeGithub, startFakeGithub } from "./testkit.js";

let dir: string;
let fake: FakeGithub | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gantry-action-test-"));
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

/** A stand-in for the installed CLI: canned JSON for review and duplicates, and `git cat-file` for the recipe. */
function stubExec(
  over: {
    dupFails?: boolean;
    reviewFails?: boolean;
    recipe?: boolean;
    team?: { code: number; stdout: string; stderr: string };
  } = {},
): Exec & { calls: string[][] } {
  const calls: string[][] = [];
  const run: Exec = async (file, args) => {
    calls.push([file, ...args]);
    if (file === "git") return { code: over.recipe === false ? 128 : 0, stdout: "", stderr: "" };
    if (args[0] === "team") return over.team ?? { code: 1, stdout: "", stderr: "not linked to a team\n" };
    if (args[0] === "review") {
      return over.reviewFails
        ? { code: 1, stdout: "", stderr: "gantry: unknown git ref\n" }
        : { code: 0, stdout: JSON.stringify(sampleReview()), stderr: "" };
    }
    return over.dupFails
      ? { code: 1, stdout: "", stderr: "gantry: unknown ref\n" }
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
    GANTRY_BIN: "gantry",
    GANTRY_TOKEN: "test-token",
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
    expect(exec.calls[0]).toEqual(["gantry", "review", `${"a".repeat(40)}...${"b".repeat(40)}`, "--json"]);
    expect(exec.calls[1]).toEqual(["gantry", "duplicates", "--since", "a".repeat(40), "--json"]);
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
    expect(body).toContain("gantry review failed (exit 1)");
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
    expect(fake.comments[0]?.body).toContain("gantry review did not print JSON");
  });

  it("posts the failure of an earlier step (install, index, embed) without running the CLI", async () => {
    fake = await startFakeGithub();
    const exec = stubExec();
    const r = await run(env(fake, pr(), { GANTRY_FAILURE: "gantry init failed (exit 3)" }), deps(exec));
    expect(r.comment).toBe("created");
    expect(exec.calls).toHaveLength(0);
    expect(fake.comments[0]?.body).toContain("`gantry init failed (exit 3)`");
  });

  it("puts the failure notice in the job summary when no comment can be posted", async () => {
    fake = await startFakeGithub({ refuseWrites: 403 });
    const r = await run(
      env(fake, pr(), { GANTRY_FAILURE: "download of the tarball failed" }),
      deps(stubExec()),
    );
    expect(r.comment).toBe("summary");
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain("the analysis failed");
  });

  it("keeps the reason to one bounded, sanitized line", async () => {
    fake = await startFakeGithub();
    const evil = `boom\n\`\`\` @everyone [x](http://evil) ${"y".repeat(1000)}`;
    await run(env(fake, pr(), { GANTRY_FAILURE: evil }), deps(stubExec()));
    const body = fake.comments[0]?.body ?? "";
    const line = body.split("\n").find((l) => l.startsWith("Gantry could not analyze")) ?? "";
    expect(line.length).toBeLessThan(300);
    expect(line).not.toContain("```");
    expect(body.split("\n").filter((l) => l.includes("everyone"))).toHaveLength(1);
  });

  it("needs a base and a head outside a pull request event, and uses the summary", async () => {
    await expect(run(env(undefined, {}), deps(stubExec()))).rejects.toThrow(/base and head/);
    const r = await run(
      env(undefined, {}, { GANTRY_BASE: "main", GANTRY_HEAD: "feature" }),
      deps(stubExec()),
    );
    expect(r.comment).toBe("summary");
    expect(r.reason).toContain("not for a pull request");
  });

  it("lets the base and head inputs override the event", async () => {
    fake = await startFakeGithub();
    const exec = stubExec();
    await run(env(fake, pr(), { GANTRY_BASE: "origin/main", GANTRY_HEAD: "HEAD" }), deps(exec));
    expect(exec.calls[0]).toEqual(["gantry", "review", "origin/main...HEAD", "--json"]);
  });
});

describe("the boundary check", () => {
  const TEAM = {
    GANTRY_TEAM_SERVER: "https://team.example.test",
    GANTRY_TEAM_ORG: "acme",
    GANTRY_TEAM_TOKEN: "gct_team-token-5a1c",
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
  /** What `gantry team boundaries --json` prints; `mode` undefined leaves the key out, as an older release does. */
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
      hasRecipe: true,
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
      const { r, exit, body } = await go("check", { GANTRY_TEAM_BOUNDARY_CHECK: value });
      expect(exit).toBe(0);
      expect(r.boundaryCheck).toBe("off");
      expect(body).toBe(withoutStatus());
      expect(summaryOf()).toBe("");
    }
  });

  it("the input auto, empty or unknown lets the server's mode decide", async () => {
    for (const value of ["auto", "", "true"]) {
      await fake?.close();
      const { r, exit } = await go("check", { GANTRY_TEAM_BOUNDARY_CHECK: value });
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
      TEAM.GANTRY_TEAM_TOKEN,
    );
  });
});
