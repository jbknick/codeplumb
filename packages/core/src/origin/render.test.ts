import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type BugOriginExplanation,
  type BugOriginReport,
  BugOriginReportSchema,
  type Candidate,
} from "@codeplumb/protocol";
import { describe, expect, it } from "vitest";
import { plainText, renderOriginJson, renderOriginText } from "./render.js";

const EXAMPLES = join(import.meta.dirname, "../../../protocol/examples");
const exampleText = (name: string): string => readFileSync(join(EXAMPLES, name), "utf8");
const example = (name = "bug-origin-report.json"): BugOriginReport =>
  BugOriginReportSchema.parse(JSON.parse(exampleText(name)));

let n = 0;
function cand(over: Partial<Candidate> = {}): Candidate {
  n += 1;
  const sha = n.toString(16).padStart(40, "0");
  return {
    key: `pr:${200 + n}`,
    pr: 200 + n,
    sha,
    untrusted_title: `Change number ${n}`,
    merged_at: "2026-10-02T09:14:02Z",
    age_days: 12,
    blame: { lines: 1, share: 0.05, adjacent_lines: 0 },
    match: "potential",
    hop: 2,
    via: [{ name: "slugify", path: "src/text.ts" }],
    ...over,
  };
}

/** The example with a different likely and possible list; counts and the reason follow the lists. */
function withLists(
  likely: Candidate[],
  possible: Candidate[],
  over: Partial<BugOriginReport> = {},
): BugOriginReport {
  const base = example();
  const total = likely.length + possible.length;
  return BugOriginReportSchema.parse({
    ...base,
    likely,
    possible,
    candidates_total: total,
    no_likely_reason: likely.length > 0 ? null : total === 0 ? "no_candidates" : "weak_evidence",
    ...over,
  });
}

describe("renderOriginText", () => {
  it("prints the example report with its two sections and the context line", () => {
    expect(renderOriginText(example(), { all: false })).toMatchInlineSnapshot(`
      "Bug origin for PR #142 (aaaaaaa..bbbbbbb)
      Fixed 1 function in 1 file; blame covers 5 of 6 changed lines.

      Likely causes (leads to check, not verdicts)
        1. #97 Add range parsing helper
           last wrote 80% of the fixed lines; edited the fixed function parseRange
           merged 2026-10-02, 49 days before the fix
        2. #110 Refactor tokenizer
           last wrote 20% of the fixed lines; edited code tokenize calls (1 step away)
           merged 2026-10-20, 31 days before the fix

      Possible causes
        3. #120 Update lint config   edited code formatRange depends on (2 steps away)
        4. commit fffffff Bump build tooling   edited code the fix depends on (3 steps away)
        5. #131 Rename helper module   edited code tokenize calls (1 step away)

      Potentially affected by this fix: 3 direct consumers, 7 more within three steps (context, not causes).
      "
    `);
  });

  it("shows ranks 3 to 9 of twelve possible causes, then --all shows every one", () => {
    const likely = [
      cand({ match: "changed", hop: 0, blame: { lines: 4, share: 0.62, adjacent_lines: 0 } }),
      cand(),
    ];
    const possible = Array.from({ length: 12 }, () => cand());
    const r = withLists(likely, possible);
    const text = renderOriginText(r, { all: false });
    expect(text).toContain("  9. #");
    expect(text).not.toContain("  10. #");
    expect(text).toContain("  +5 more (--all)\n");
    const all = renderOriginText(r, { all: true });
    expect(all).toContain("  14. #");
    expect(all).not.toContain("more (--all)");
  });

  it("says plainly when there is no candidate", () => {
    const text = renderOriginText(example("bug-origin-report-no-likely.json"), { all: false });
    expect(text).toMatchInlineSnapshot(`
      "Bug origin for range aaaaaaa..bbbbbbb
      Fixed 0 functions in 1 file; no earlier lines could be blamed.

      No likely cause found.
      Only weak evidence was found; the list below is context.

      Possible causes
        1. commit ccccccc Tweak defaults   edited code loadConfig depends on (2 steps away)
      "
    `);
  });

  it("says when only weak evidence was found and still lists the possible causes", () => {
    const r = withLists([], [cand(), cand({ blame: null, match: "file", hop: 0, via: [] })]);
    expect(renderOriginText(r, { all: false })).toMatchInlineSnapshot(`
      "Bug origin for PR #142 (aaaaaaa..bbbbbbb)
      Fixed 1 function in 1 file; blame covers 5 of 6 changed lines.

      No likely cause found.
      Only weak evidence was found; the list below is context.

      Possible causes
        1. #215 Change number 15   last wrote 5% of the fixed lines; edited code slugify depends on (2 steps away)
        2. #216 Change number 16   edited a file the fix changed

      Potentially affected by this fix: 3 direct consumers, 7 more within three steps (context, not causes).
      "
    `);
  });

  it("counts days between UTC dates, so a change merged the evening before is one day before", () => {
    const r = withLists(
      [
        cand({ merged_at: "2026-11-19T23:59:59Z", age_days: 0, match: "changed", hop: 0 }),
        cand({ merged_at: "2026-11-20T00:00:01Z", age_days: 0, match: "changed", hop: 0 }),
      ],
      [],
    );
    const text = renderOriginText(r, { all: false });
    expect(text).toContain("merged 2026-11-19, 1 day before the fix");
    expect(text).toContain("merged 2026-11-20, the same day as the fix");
  });

  it("says a fix with no existing code in it has nothing to trace, for an add-only and a tests-only fix alike", () => {
    const none = withLists([], [], {
      targets: [],
      targets_total: 0,
      target_files: [],
      blame: { mode: "none", fixed_lines: 0, blamed_lines: 0 },
    });
    expect(renderOriginText(none, { all: false })).toContain(
      "No likely cause found.\nThe fix changed no existing code (it only added files, or touched only tests or generated files), so there is nothing to trace back.\n",
    );
    // An add-only fix and a tests-only fix give the same report, so one sentence is true for both.
    const added = withLists([], [], {
      target_files: [],
      targets: [],
      targets_total: 0,
      blame: { mode: "none", fixed_lines: 0, blamed_lines: 0 },
    });
    expect(renderOriginText(added, { all: false })).toContain("it only added files, or touched only tests");
    const code = withLists([], [], { blame: { mode: "none", fixed_lines: 2, blamed_lines: 0 } });
    expect(renderOriginText(code, { all: false })).toContain("No earlier change touched the fixed code.\n");
  });

  it("prints a commit when there is no pull request number", () => {
    const sha = "ab".repeat(20);
    const c = cand({ key: `sha:${sha}`, pr: null, sha, match: "direct", hop: 1 });
    expect(renderOriginText(withLists([c], []), { all: false })).toContain(
      `1. commit ${sha.slice(0, 7)} Change number`,
    );
  });

  it("words the evidence by match and by blame mode", () => {
    const r = withLists(
      [cand({ match: "direct", hop: 1, blame: { lines: 3, share: 0.5, adjacent_lines: 3 } })],
      [
        cand({ match: "changed", hop: 0, blame: null }),
        cand({ match: "file", hop: 0, blame: { lines: 1, share: 0.004, adjacent_lines: 1 } }),
      ],
      { blame: { mode: "adjacent", fixed_lines: 2, blamed_lines: 6 }, context: null },
    );
    expect(renderOriginText(r, { all: false })).toMatchInlineSnapshot(`
      "Bug origin for PR #142 (aaaaaaa..bbbbbbb)
      Fixed 1 function in 1 file; the fix only adds code, so blame covers 6 lines around it.

      Likely causes (leads to check, not verdicts)
        1. #220 Change number 20
           last wrote 50% of the lines around the fix; edited code slugify calls (1 step away)
           merged 2026-10-02, 49 days before the fix

      Possible causes
        2. #221 Change number 21   edited the fixed function slugify
        3. #222 Change number 22   last wrote <1% of the lines around the fix; edited a file the fix changed
      "
    `);
  });

  it("notes skipped history and a capped report", () => {
    const r = withLists([cand({ match: "changed", hop: 0 })], [], {
      truncated: true,
      limits: { history_skipped: 3 },
    });
    const text = renderOriginText(r, { all: false });
    expect(text).toContain(
      "Note: 3 history lookups were skipped (time limit or a git error); the list may be incomplete.\n",
    );
    expect(text).toContain(
      "Note: more candidates or evidence exist than are shown (the report is capped).\n",
    );
  });

  it("prints a title on one line with no control characters, cut to 80 characters", () => {
    const evil = `Fix\r\nthe \u001b[31mred\u001b[0m \u001b]0;owned\u0007thing ‮evil‬​ ok ${"x".repeat(200)}`;
    const r = withLists([cand({ untrusted_title: evil.slice(0, 200), match: "changed", hop: 0 })], []);
    const text = renderOriginText(r, { all: false });
    const line = text.split("\n").find((l) => l.startsWith("  1. ")) ?? "";
    expect(line.endsWith("...")).toBe(true);
    expect([...line.replace(/^ {2}1\. #\d+ /, "")].length).toBe(80);
    expect(line).toContain("Fix the red thing evil ok");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for control characters
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/);
  });

  it("makes names and paths in the evidence plain too", () => {
    const c = cand({ match: "changed", hop: 0, via: [{ name: "fn\u001b[2J‮", path: "a\nb" }] });
    const text = renderOriginText(withLists([c], []), { all: false });
    expect(text).toContain("edited the fixed function fn\n");
    expect(text).not.toContain("\u001b");
  });
});

describe("plainText", () => {
  it("removes escape sequences whole and turns other controls into one space", () => {
    expect(plainText("a\u001b[1;31mb\u001b[0m\tc\u0000d\u0085e")).toBe("ab c d e");
    expect(plainText("\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\")).toBe("link");
    expect(plainText("    x ‮⁦ ")).toBe("x");
  });
});

describe("renderOriginJson", () => {
  it("re-prints the committed example byte for byte", () => {
    expect(renderOriginJson(example())).toBe(exampleText("bug-origin-report.json"));
  });

  it("prints a report that parses back to the same report", () => {
    const r = example("bug-origin-report-no-likely.json");
    expect(BugOriginReportSchema.parse(JSON.parse(renderOriginJson(r)))).toEqual(r);
  });

  it("does not depend on the key order of the input", () => {
    const r = example();
    const shuffled = JSON.parse(
      JSON.stringify(Object.fromEntries(Object.entries(r).reverse())),
    ) as BugOriginReport;
    expect(renderOriginJson(shuffled)).toBe(renderOriginJson(r));
  });
});

describe("renderOriginText with an explanation", () => {
  const explanation = (r: BugOriginReport): BugOriginExplanation => ({
    v: 1,
    report_hash: "0".repeat(64),
    model: "haiku",
    summary: "Two earlier changes touched the fixed code.\u001b[31m And a break\nhere.",
    entries: [
      {
        key: r.likely[0]?.key ?? "",
        why: "It last wrote most of the fixed lines.",
        next_step: "Compare both versions.",
      },
      {
        key: r.likely[1]?.key ?? "",
        why: "It changed code the fix calls.",
        next_step: "Read the tokenizer diff.",
      },
      { key: r.possible[1]?.key ?? "", why: "Same file, older.", next_step: "Skim the change." },
    ],
    caveats: ["Blame cannot see moved code.\nSecond line."],
  });

  it("adds the summary, a why and next line per entry, and the caveats", () => {
    const r = example();
    expect(renderOriginText(r, { all: false, explanation: explanation(r) })).toMatchInlineSnapshot(`
      "Bug origin for PR #142 (aaaaaaa..bbbbbbb)
      Summary: Two earlier changes touched the fixed code. And a break here.
      Fixed 1 function in 1 file; blame covers 5 of 6 changed lines.

      Likely causes (leads to check, not verdicts)
        1. #97 Add range parsing helper
           last wrote 80% of the fixed lines; edited the fixed function parseRange
           merged 2026-10-02, 49 days before the fix
           why: It last wrote most of the fixed lines.
           next: Compare both versions.
        2. #110 Refactor tokenizer
           last wrote 20% of the fixed lines; edited code tokenize calls (1 step away)
           merged 2026-10-20, 31 days before the fix
           why: It changed code the fix calls.
           next: Read the tokenizer diff.

      Possible causes
        3. #120 Update lint config   edited code formatRange depends on (2 steps away)
        4. commit fffffff Bump build tooling   edited code the fix depends on (3 steps away)
           why: Same file, older.
           next: Skim the change.
        5. #131 Rename helper module   edited code tokenize calls (1 step away)

      Potentially affected by this fix: 3 direct consumers, 7 more within three steps (context, not causes).

      Caveat: Blame cannot see moved code. Second line.
      "
    `);
  });

  it("is unchanged without an explanation, and can leave titles out", () => {
    const r = example();
    expect(renderOriginText(r, { all: false, titles: true })).toBe(renderOriginText(r, { all: false }));
    const bare = renderOriginText(r, { all: false, titles: false });
    expect(bare).not.toContain("Add range parsing helper");
    expect(bare).toContain("  1. #97\n");
  });
});
