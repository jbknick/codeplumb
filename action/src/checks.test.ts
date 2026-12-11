// The check run (V3T-29) against the fake GitHub API on 127.0.0.1: batches of annotations, ordering, cleaning, and the
// summary. No real network call.
import { afterEach, describe, expect, it } from "vitest";
import {
  ANNOTATIONS_MAX,
  buildAnnotations,
  buildCheckSummary,
  type CheckFinding,
  type CheckReport,
  GithubChecks,
} from "./checks.js";
import { type GateResult, MAX_BODY } from "./comment.js";
import { type FakeGithub, startFakeGithub } from "./testkit.js";

let fake: FakeGithub | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

const SHA = "d".repeat(40);
const finding = (over: Partial<CheckFinding> = {}): CheckFinding => ({
  path: "src/a.ts",
  line: 1,
  check: "boundary",
  message: "m",
  level: "error",
  status: "new",
  ...over,
});
const many = (n: number, over: (i: number) => Partial<CheckFinding> = () => ({})): CheckFinding[] =>
  Array.from({ length: n }, (_, i) =>
    finding({ path: `src/f${String(i).padStart(4, "0")}.ts`, line: i + 1, ...over(i) }),
  );
const result = (over: Partial<GateResult> = {}): GateResult => ({
  conclusion: "failure",
  title: "n blocking finding(s)",
  blocking: 0,
  warnings: 0,
  existing: 0,
  waived: 0,
  policy: "0123456789abcdef0123456789abcdef01234567",
  blockingFindings: [],
  blockingMore: 0,
  notes: [],
  ...over,
});
const report = (findings: CheckFinding[], over: Partial<GateResult> = {}): CheckReport => ({
  result: result({
    blocking: findings.filter((f) => f.status === "new" && f.level === "error").length,
    warnings: findings.filter((f) => f.status === "new" && f.level === "warning").length,
    ...over,
  }),
  findings,
});
const client = (api: FakeGithub) =>
  new GithubChecks(
    { apiUrl: api.url, token: "test-token", repo: "octo/repo", headSha: SHA },
    { sleep: async () => undefined },
  );

describe("the check run", () => {
  it("makes one POST and two PATCH requests for 120 findings, none with more than 50 annotations", async () => {
    fake = await startFakeGithub();
    const made = await client(fake).publish(report(many(120)));
    expect(made).toMatchObject({ action: "created", annotations: 120 });
    expect(fake.calls.map((c) => `${c.method} ${c.path.replace(/\d+$/, "<id>")}`)).toEqual([
      "POST /repos/octo/repo/check-runs",
      "PATCH /repos/octo/repo/check-runs/<id>",
      "PATCH /repos/octo/repo/check-runs/<id>",
    ]);
    expect(fake.calls.every((c) => c.status < 300)).toBe(true);
    expect(fake.checkRuns).toHaveLength(1);
    expect(fake.checkRuns[0]?.annotations).toHaveLength(120);
    expect(fake.checkRuns[0]).toMatchObject({ name: "CodePlumb", head_sha: SHA, status: "completed" });
  });

  it("stops at 200 annotations for 260 findings and the summary counts the rest", async () => {
    fake = await startFakeGithub();
    const r = report(many(260));
    const made = await client(fake).publish(r);
    expect(made).toMatchObject({ action: "created", annotations: ANNOTATIONS_MAX });
    expect(fake.calls.map((c) => c.method)).toEqual(["POST", "PATCH", "PATCH", "PATCH"]);
    expect(fake.checkRuns[0]?.annotations).toHaveLength(200);
    const summary = fake.checkRuns[0]?.output.summary ?? "";
    expect(summary).toContain("## CodePlumb: 260 blocking, 0 warnings");
    expect(summary).toContain("- and 240 more");
    expect(summary).toContain("200 of 260 findings are annotated");
  });

  it("orders errors before warnings, each by path then line, and never annotates existing or waived findings", () => {
    const list = [
      finding({ path: "b.ts", line: 2, level: "warning" }),
      finding({ path: "b.ts", line: 9 }),
      finding({ path: "a.ts", line: 30, level: "warning" }),
      finding({ path: "a.ts", line: 20 }),
      finding({ path: "a.ts", line: 3 }),
      finding({ path: "c.ts", status: "existing" }),
      finding({ path: "c.ts", status: "waived" }),
      finding({ path: "c.ts", level: "note" }),
    ];
    expect(buildAnnotations(list).map((a) => `${a.annotation_level}:${a.path}:${a.start_line}`)).toEqual([
      "failure:a.ts:3",
      "failure:a.ts:20",
      "failure:b.ts:9",
      "warning:a.ts:30",
      "warning:b.ts:2",
    ]);
  });

  it("cleans an annotation message and cuts it at 600 characters", () => {
    const [a] = buildAnnotations([
      finding({ message: `line one\nline ‮two​ ${"x".repeat(900)}`, path: "src/odd name.ts", line: 0 }),
    ]);
    expect(a?.message).not.toMatch(/[\n‮​]/);
    expect(a?.message.startsWith("line one line two")).toBe(true);
    expect(a?.message.length).toBeLessThanOrEqual(600);
    expect(a?.start_line).toBe(1);
    expect(a?.title).toBe("codeplumb/boundary");
  });

  it("summarizes 25 blocking and 3 warnings with 20 listed, the not-applied note once, and the existing and waived lines", () => {
    const findings = [...many(25), ...many(3, (i) => ({ path: `w${i}.ts`, level: "warning" as const }))];
    const text = buildCheckSummary(
      report(findings, {
        existing: 4,
        waived: 2,
        notes: ["block not applied: duplicates is below the precision bar"],
      }),
    );
    expect(text.startsWith("## CodePlumb: 25 blocking, 3 warnings\n")).toBe(true);
    expect(text).toContain("Policy from `0123456` (the base commit).");
    expect(text).toContain("4 existing findings allowed by the baseline.");
    expect(text).toContain("2 waived.");
    const blocking = text.slice(text.indexOf("### Blocking"), text.indexOf("### Warnings"));
    expect(blocking.split("\n").filter((l) => l.startsWith("- `src/"))).toHaveLength(20);
    expect(blocking).toContain("- and 5 more");
    expect(text.slice(text.indexOf("### Warnings"))).not.toContain("and");
    expect(text.split("block not applied:")).toHaveLength(2);
    expect(text).toContain("### Not blocking yet");
    // existing and waived lines stay out when they are zero
    expect(buildCheckSummary(report([finding()]))).not.toMatch(/existing|waived/);
  });

  it("puts a fail-open reason in a code span and stays under MAX_BODY", () => {
    const text = buildCheckSummary({
      result: result({ conclusion: "neutral", reason: "codeplumb init failed `rm -rf` (exit 1)\n# Heading" }),
      findings: [],
    });
    expect(text).toContain(
      "CodePlumb could not check this pull request: `codeplumb init failed 'rm -rf' (exit 1) # Heading`",
    );
    const huge = buildCheckSummary(
      report(
        many(30, () => ({ message: "y".repeat(5000) })),
        { notes: Array.from({ length: 50 }, (_, i) => `block not applied: ${"n".repeat(300)} ${i}`) },
      ),
    );
    expect(huge.length).toBeLessThanOrEqual(MAX_BODY);
  });
});
