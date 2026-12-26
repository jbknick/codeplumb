import { describe, expect, it } from "vitest";
import { fixEvidence } from "./fix.js";

const none = { title: "Add a cache", labels: [], closes: [] };

describe("fixEvidence", () => {
  it("is empty for a pull request that is not a fix", () => {
    expect(fixEvidence(none)).toEqual([]);
    expect(
      fixEvidence({ ...none, labels: ["feature", "bugfix"], closes: [{ labels: ["enhancement"] }] }),
    ).toEqual([]);
  });

  it("finds each kind alone", () => {
    expect(fixEvidence({ ...none, title: "fix: stop the crash" })).toEqual(["title"]);
    expect(fixEvidence({ ...none, labels: ["bug"] })).toEqual(["label"]);
    expect(fixEvidence({ ...none, closes: [{ labels: ["bug"] }] })).toEqual(["closes_bug"]);
  });

  it("finds all three, sorted", () => {
    expect(fixEvidence({ title: "fix: x", labels: ["bug"], closes: [{ labels: ["bug"] }] })).toEqual([
      "closes_bug",
      "label",
      "title",
    ]);
  });

  it("lists a kind once however many labels and issues carry it", () => {
    expect(
      fixEvidence({
        title: "fix: x",
        labels: ["bug", "Bug", "BUG"],
        closes: [{ labels: ["bug"] }, { labels: ["bug", "bug"] }],
      }),
    ).toEqual(["closes_bug", "label", "title"]);
  });

  it("reads the label and the title in any case", () => {
    expect(fixEvidence({ ...none, labels: ["Bug"] })).toEqual(["label"]);
    expect(fixEvidence({ ...none, closes: [{ labels: ["x", "BUG"] }] })).toEqual(["closes_bug"]);
  });

  it("accepts Fix:, fix(api)!: and fix(): titles", () => {
    expect(fixEvidence({ ...none, title: "Fix: the parser" })).toEqual(["title"]);
    expect(fixEvidence({ ...none, title: "fix(api)!: drop the field" })).toEqual(["title"]);
    expect(fixEvidence({ ...none, title: "FIX(a b): x" })).toEqual(["title"]);
    expect(fixEvidence({ ...none, title: "fix!: x" })).toEqual(["title"]);
    expect(fixEvidence({ ...none, title: "fix(): x" })).toEqual(["title"]);
  });

  it("ignores leading whitespace in the title only", () => {
    expect(fixEvidence({ ...none, title: " \t\n fix: x" })).toEqual(["title"]);
    expect(fixEvidence({ ...none, title: "x fix: y" })).toEqual([]);
    expect(fixEvidence({ ...none, labels: [" bug"] })).toEqual([]);
  });

  it("does not take a title that only contains fix", () => {
    for (const title of [
      "Add a fix for the parser",
      "fixes #12",
      "fix the parser",
      "fix : x",
      "fixup: x",
      "prefix: x",
      "fix(a(b)): x",
      "feat: fix",
      "",
    ])
      expect(fixEvidence({ ...none, title }), title).toEqual([]);
  });

  it("does not treat a label that only contains bug as the bug label", () => {
    expect(fixEvidence({ ...none, labels: ["bug report", "debug", "bugfix", " bug"] })).toEqual([]);
  });

  it("reads a very long title quickly", () => {
    const t0 = Date.now();
    expect(fixEvidence({ ...none, title: `fix(${"(".repeat(200_000)}` })).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
