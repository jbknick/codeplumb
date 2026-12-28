import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findPullRequestMerge } from "./prfind.js";
import { commitTitle, mapCommitsToChanges } from "./prmap.js";
import { buildHistory, type History, type HistoryStep } from "./testkit.js";

const made: History[] = [];
afterEach(() => {
  for (const h of made.splice(0)) h.cleanup();
});
const history = (steps: HistoryStep[]): History => {
  const h = buildHistory(steps);
  made.push(h);
  return h;
};
const f = (n: number): Record<string, string> => ({ "a.ts": `const v = ${n};\n` });

describe("mapCommitsToChanges", () => {
  it("keeps the branch owner out of the title of a merge commit with an empty body", async () => {
    const h = history([
      { label: "root", message: "Start", files: f(0) },
      {
        label: "merge",
        merge: {
          pr: 12,
          from: "alice/fix-x",
          title: "",
          commits: [{ label: "b1", message: "wip", files: f(1) }],
        },
      },
    ]);
    const [group] = await mapCommitsToChanges(h.dir, h.shas.merge as string, [h.shas.b1 as string], null);
    expect(group).toMatchObject({ pr: 12, untrusted_title: "Merge pull request #12" });
    expect((await findPullRequestMerge(h.dir, 12))?.title).toBe("Merge pull request #12");
  });

  const merged = async (body: string) => {
    const h = history([
      { label: "root", message: "Start", files: f(0) },
      {
        label: "merge",
        merge: {
          pr: 12,
          from: "alice/fix-x",
          title: body,
          commits: [{ label: "b1", message: "wip", files: f(1) }],
        },
      },
    ]);
    const [group] = await mapCommitsToChanges(h.dir, h.shas.merge as string, [h.shas.b1 as string], null);
    return [group?.untrusted_title, (await findPullRequestMerge(h.dir, 12))?.title];
  };

  it.each([
    ["only a sign-off", "Signed-off-by: Alice Example <alice@example.com>"],
    ["only co-authors, in any case", "co-authored-by: A <a@example.com>\nCO-AUTHORED-BY: B <b@example.com>"],
    ["only whitespace", "  \n\t\n "],
  ])("titles a merge commit whose body is %s by its number", async (_, body) => {
    expect(await merged(body)).toEqual(["Merge pull request #12", "Merge pull request #12"]);
  });

  it.each([
    [
      "a real title followed by a trailer",
      "Rework it\n\nSigned-off-by: Alice <alice@example.com>",
      "Rework it",
    ],
    ["a title after a trailer", "Reviewed-by: Alice <alice@example.com>\nRework it", "Rework it"],
    ["a title with a colon", "Fix: x", "Fix: x"],
  ])("takes %s", async (_, body, title) => {
    expect(await merged(body)).toEqual([title, title]);
  });

  it("titles a merge subject that also ends (#n) as a merge, under either number", async () => {
    const h = history([{ label: "a", message: "Merge pull request #9 from alice/fix (#30)", files: f(1) }]);
    const found = await findPullRequestMerge(h.dir, 30);
    expect(found).toMatchObject({ sha: h.shas.a, title: "Merge pull request #9", matches: 1 });
  });

  it.each([
    ['Revert "Merge pull request #8 from alice/fix"', 'Revert "Merge pull request #8"'],
    ['Reapply "Revert "Merge pull request #8 from alice/fix""', 'Reapply "Revert "Merge pull request #8""'],
    ["Revert \"Merge branch 'alice/x'\"", 'Revert "Merge branch"'],
    ["Merge branch 'alice/x'", "Merge branch"],
    ["Merge branch 'alice/x' into main", "Merge branch into main"],
    ["Merge branch 'main' into alice/x", "Merge branch 'main'"],
    ["Merge branch 'alice/x' into 'main'", "Merge branch into 'main'"],
    ["Merged in alice/fix (pull request #12)", "Merged pull request #12"],
    ['Revert "Merged in alice/fix (pull request #12)"', 'Revert "Merged pull request #12"'],
  ])("keeps the name out of the subject %s", (subject, title) => {
    expect(commitTitle(subject, "")).toBe(title);
  });

  it.each([
    "Merge branch 'main'",
    "Merge branch 'main' into develop",
    "Merge branch 'x' of github.com:alice/repo",
    'Revert "Add alice/x support"',
    'Revert "Merge pull request #8 from alice/fix',
    "Merge alice/x into main",
  ])("leaves %s as written", (subject) => {
    expect(commitTitle(subject, "")).toBe(subject);
  });

  it("titles a Bitbucket merge by its body, and cleans a body line that reverts a merge", () => {
    const body = "Rework it\n\nApproved-by: Alice <alice@example.com>";
    expect(commitTitle("Merged in alice/fix (pull request #12)", body)).toBe("Rework it");
    expect(
      commitTitle("Merge pull request #9 from bob/undo", 'Revert "Merge pull request #8 from alice/fix"'),
    ).toBe('Revert "Merge pull request #8"');
  });

  it("gives a reverted merge the same title as a candidate and by --pr", async () => {
    const message = 'Revert "Merge pull request #8 from alice/fix" (#30)';
    const h = history([{ label: "a", message, files: f(1) }]);
    const [group] = await mapCommitsToChanges(h.dir, h.shas.a as string, [h.shas.a as string], null);
    expect(group).toMatchObject({ pr: 30, untrusted_title: 'Revert "Merge pull request #8"' });
    expect((await findPullRequestMerge(h.dir, 30))?.title).toBe('Revert "Merge pull request #8"');
  });

  it("reads the pull request number from a squash subject and strips it from the title", async () => {
    const h = history([
      { label: "a", message: "Add feature (#12)", files: f(1), date: "2026-03-01T10:00:00+0200" },
      { label: "b", message: "Second thing (#13)", files: f(2) },
    ]);
    const groups = await mapCommitsToChanges(h.dir, h.shas.b as string, [h.shas.a as string], null);
    expect(groups).toEqual([
      {
        key: "pr:12",
        pr: 12,
        sha: h.shas.a,
        untrusted_title: "Add feature",
        merged_at: "2026-03-01T08:00:00Z",
        commits: [h.shas.a],
      },
    ]);
  });

  it("maps the commits of a merged branch to the merge commit's pull request, titled by the body line", async () => {
    const h = history([
      { label: "root", message: "Start", files: f(0) },
      {
        label: "merge",
        merge: {
          pr: 7,
          from: "someone/branch",
          title: "Rework the parser",
          commits: [
            { label: "b1", message: "wip one", files: f(1) },
            { label: "b2", message: "wip two", files: f(2) },
          ],
        },
      },
      { label: "tip", message: "Later (#8)", files: f(3) },
    ]);
    const groups = await mapCommitsToChanges(
      h.dir,
      h.shas.tip as string,
      [h.shas.b2 as string, h.shas.b1 as string],
      null,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      key: "pr:7",
      pr: 7,
      sha: h.shas.merge,
      untrusted_title: "Rework the parser",
      commits: [h.shas.b1, h.shas.b2].sort(),
    });
    const direct = await mapCommitsToChanges(h.dir, h.shas.tip as string, [h.shas.merge as string], null);
    expect(direct[0]).toMatchObject({ key: "pr:7", sha: h.shas.merge, untrusted_title: "Rework the parser" });
  });

  it("keys a commit with no number by its sha when it sits on the first-parent line", async () => {
    const h = history([
      { label: "a", message: "plain commit", files: f(1) },
      { label: "b", message: "another plain one", files: f(2) },
    ]);
    const groups = await mapCommitsToChanges(
      h.dir,
      h.shas.b as string,
      [h.shas.b as string, h.shas.a as string],
      null,
    );
    expect(groups.map((g) => g.key)).toEqual([`sha:${h.shas.a}`, `sha:${h.shas.b}`].sort());
    expect(groups[0]).toMatchObject({ pr: null, untrusted_title: expect.any(String) });
    const a = groups.find((g) => g.sha === h.shas.a);
    expect(a).toMatchObject({ pr: null, untrusted_title: "plain commit", commits: [h.shas.a] });
  });

  it("keys a branch commit whose merge carries no number by its own sha", async () => {
    const h = history([
      { label: "root", message: "Start", files: f(0) },
      {
        label: "merge",
        merge: { pr: 5, from: "x/y", title: "T", commits: [{ label: "b1", message: "side", files: f(1) }] },
      },
    ]);
    h.git(["commit", "-q", "--amend", "-m", "Merged the side branch"]);
    const tip = h.git(["rev-parse", "HEAD"]);
    const groups = await mapCommitsToChanges(h.dir, tip, [h.shas.b1 as string], null);
    expect(groups.map((g) => g.key)).toEqual([`sha:${h.shas.b1}`]);
  });

  it("drops the fix's own pull request", async () => {
    const h = history([
      { label: "a", message: "Earlier (#3)", files: f(1) },
      { label: "fix", message: "The fix (#9)", files: f(2) },
    ]);
    const groups = await mapCommitsToChanges(
      h.dir,
      h.shas.fix as string,
      [h.shas.a as string, h.shas.fix as string],
      9,
    );
    expect(groups.map((g) => g.key)).toEqual(["pr:3"]);
  });

  it("groups several commits of one pull request and sorts groups by key", async () => {
    const h = history([
      { label: "root", message: "Start", files: f(0) },
      {
        label: "m1",
        merge: {
          pr: 20,
          from: "a/b",
          title: "Twenty",
          commits: [
            { label: "c1", message: "x", files: f(1) },
            { label: "c2", message: "y", files: f(2) },
          ],
        },
      },
      { label: "s", message: "Ten (#10)", files: f(3) },
    ]);
    const groups = await mapCommitsToChanges(
      h.dir,
      h.shas.s as string,
      [h.shas.s as string, h.shas.c1 as string, h.shas.c2 as string],
      null,
    );
    expect(groups.map((g) => g.key)).toEqual(["pr:10", "pr:20"]);
    expect(groups[1]?.commits).toEqual([h.shas.c1, h.shas.c2].sort());
  });

  it("cuts a long title to 200 characters and treats it as plain text", async () => {
    const long = "x".repeat(300);
    const h = history([{ label: "a", message: `${long} (#4)`, files: f(1) }]);
    const [g] = await mapCommitsToChanges(h.dir, h.shas.a as string, [h.shas.a as string], null);
    expect(g?.untrusted_title).toBe("x".repeat(200));
  });

  it("gives the same output on a second run and rejects a non-sha", async () => {
    const h = history([
      { label: "a", message: "One (#1)", files: f(1) },
      { label: "b", message: "plain", files: f(2) },
    ]);
    const args = [h.dir, h.shas.b as string, [h.shas.b as string, h.shas.a as string], null] as const;
    expect(await mapCommitsToChanges(...args)).toEqual(await mapCommitsToChanges(...args));
    await expect(mapCommitsToChanges(h.dir, "HEAD", ["HEAD"], null)).rejects.toMatchObject({
      code: "bad_ref",
    });
  });
});

describe("cost", () => {
  it("reads the history a bounded number of times however many commits are mapped", async () => {
    const steps: HistoryStep[] = [{ label: "root", message: "Start", files: f(0) }];
    const labels: string[] = [];
    for (let i = 1; i <= 30; i++) {
      labels.push(`b${i}`);
      steps.push({
        label: `m${i}`,
        merge: {
          pr: 100 + i,
          from: `x/y${i}`,
          title: `Change ${i}`,
          commits: [{ label: `b${i}`, message: `side ${i}`, files: f(i) }],
        },
      });
    }
    steps.push({ label: "tip", message: "Tip (#999)", files: f(99) });
    const h = history(steps);
    const trace = join(h.dir, "..", `trace-${Date.now()}.log`);
    process.env.GIT_TRACE = trace;
    try {
      const groups = await mapCommitsToChanges(
        h.dir,
        h.shas.tip as string,
        labels.map((l) => h.shas[l] as string),
        null,
      );
      expect(groups).toHaveLength(30);
      expect(groups[0]).toMatchObject({ key: "pr:101", sha: h.shas.m1 });
      const calls = readFileSync(trace, "utf8")
        .split("\n")
        .filter((l) => l.includes("built-in: git"));
      expect(calls.length).toBeLessThanOrEqual(6);
    } finally {
      delete process.env.GIT_TRACE;
      rmSync(trace, { force: true });
    }
  });
});
