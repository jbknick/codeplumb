import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { blameFix, fixedFiles, isCommentLine, isGeneratedFile, isTestFile } from "./blame.js";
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
const text = (...lines: string[]): string => `${lines.join("\n")}\n`;
const counts = (m: Map<string, { lines: number; adjacent: number }>, h: History, labels: string[]) =>
  Object.fromEntries(labels.map((l) => [l, m.get(h.shas[l] as string) ?? null]));

/** Fix = the last step; base = the step before it. */
async function runFix(h: History, base: string, head: string) {
  const files = await fixedFiles(h.dir, h.shas[base] as string, h.shas[head] as string);
  return { files, blame: await blameFix(h.dir, h.shas[base] as string, files) };
}

describe("isTestFile and isGeneratedFile", () => {
  it("match the test and generated patterns", () => {
    for (const p of [
      "a/foo.test.ts",
      "foo.spec.js",
      "x/foo_test.go",
      "src/__tests__/a.ts",
      "tests/a.py",
      "test/a.py",
      "e2e/a.ts",
      "pkg/testdata/a.txt",
      "fixtures/a.ts",
      "a/__snapshots__/b.ts",
      "a/b.snap",
    ])
      expect(isTestFile(p), p).toBe(true);
    for (const p of ["src/contest.ts", "src/latest/a.ts", "src/testing.ts", "a/protests/b.ts"])
      expect(isTestFile(p), p).toBe(false);
    for (const p of [
      "dist/x.js",
      "a/vendor/b.go",
      "node_modules/a/b.js",
      "build/a.js",
      "a.min.js",
      "a.min.css",
      "a.pb.go",
      "a_gen.go",
      "zz_generated.deepcopy.go",
      "pnpm-lock.yaml",
      "sub/package-lock.json",
      "yarn.lock",
      "bun.lockb",
      "go.sum",
    ])
      expect(isGeneratedFile(p), p).toBe(true);
    for (const p of ["src/distance.ts", "src/a.js", "docs/lock.md"])
      expect(isGeneratedFile(p), p).toBe(false);
  });
});

describe("isCommentLine", () => {
  it("skips blank lines everywhere and comments per file type", () => {
    expect(isCommentLine("a.json", "   ")).toBe(true);
    expect(isCommentLine("a.ts", "  // x")).toBe(true);
    expect(isCommentLine("a.ts", "/* x")).toBe(true);
    expect(isCommentLine("a.ts", " * x")).toBe(true);
    expect(isCommentLine("a.ts", "*/")).toBe(true);
    expect(isCommentLine("a.ts", "# x")).toBe(false);
    expect(isCommentLine("a.go", "// x")).toBe(true);
    expect(isCommentLine("a.rs", "// x")).toBe(true);
    expect(isCommentLine("a.py", "# x")).toBe(true);
    expect(isCommentLine("a.py", "// x")).toBe(false);
    expect(isCommentLine("a.yml", "  # x")).toBe(true);
    expect(isCommentLine("Dockerfile", "# x")).toBe(true);
    expect(isCommentLine("sub/Makefile", "# x")).toBe(true);
    expect(isCommentLine(".env.local", "# x")).toBe(true);
    expect(isCommentLine("a.md", "<!-- x -->")).toBe(true);
    expect(isCommentLine("a.md", "# Title")).toBe(false);
    expect(isCommentLine("a.json", "// x")).toBe(false);
    expect(isCommentLine("a.json", '"k": 1')).toBe(false);
    expect(isCommentLine("a.c", "// x")).toBe(false);
  });
});

describe("fixedFiles and blameFix", () => {
  it("(a) squash merges: counts each earlier pull request's share of the changed lines", async () => {
    const h = history([
      {
        label: "pr1",
        message: "Add total (#1)",
        files: { "src/a.ts": text("l1 = 1;", "l2 = 2;", "l3 = 3;", "l4 = 4;", "l5 = 5;", "l6 = 6;") },
      },
      {
        label: "pr2",
        message: "Tweak middle (#2)",
        files: { "src/a.ts": text("l1 = 1;", "l2 = 20;", "l3 = 30;", "l4 = 4;", "l5 = 5;", "l6 = 6;") },
      },
      {
        label: "pr3",
        message: "Tweak fifth (#3)",
        files: { "src/a.ts": text("l1 = 1;", "l2 = 20;", "l3 = 30;", "l4 = 4;", "l5 = 50;", "l6 = 6;") },
      },
      {
        label: "fix",
        message: "Fix total (#9)",
        files: { "src/a.ts": text("l1 = 10;", "l2 = 21;", "l3 = 31;", "l4 = 4;", "l5 = 51;", "l6 = 6;") },
      },
    ]);
    const { files, blame } = await runFix(h, "pr3", "fix");
    expect(files).toEqual([
      {
        path: "src/a.ts",
        oldPath: "src/a.ts",
        status: "M",
        oldRanges: [
          { start: 1, count: 3 },
          { start: 5, count: 1 },
        ],
        insertions: [],
      },
    ]);
    expect(blame.mode).toBe("changed");
    expect(blame.fixed_lines).toBe(4);
    expect(blame.blamed_lines).toBe(4);
    expect(counts(blame.byCommit, h, ["pr1", "pr2", "pr3"])).toEqual({
      pr1: { lines: 1, adjacent: 0 },
      pr2: { lines: 2, adjacent: 0 },
      pr3: { lines: 1, adjacent: 0 },
    });
  });

  it("(b) a root commit counts like any other", async () => {
    const h = history([
      { label: "root", message: "Start", files: { "a.ts": text("a = 1;", "b = 2;") } },
      { label: "fix", message: "Fix", files: { "a.ts": text("a = 1;", "b = 3;") } },
    ]);
    const { blame } = await runFix(h, "root", "fix");
    expect(blame.mode).toBe("changed");
    expect(blame.byCommit.get(h.shas.root as string)).toEqual({ lines: 1, adjacent: 0 });
  });

  it("(d) an additive-only fix blames the nearest code lines on both sides, skipping blanks and comments", async () => {
    const h = history([
      {
        label: "c1",
        message: "one",
        files: {
          "a.ts": text(
            "const a = 1;",
            "// note",
            "",
            "const b = 2;",
            "const c = 3;",
            "const d = 4;",
            "const e = 5;",
            "const f = 6;",
          ),
        },
      },
      {
        label: "c2",
        message: "two",
        files: {
          "a.ts": text(
            "const a = 1;",
            "// note",
            "",
            "const b = 2;",
            "const c = 3;",
            "const d = 4;",
            "const e = 5;",
            "const f = 6;",
            "const g = 7;",
          ),
        },
      },
      {
        label: "fix",
        message: "fix",
        files: {
          "a.ts": text(
            "const a = 1;",
            "// note",
            "",
            "const b = 2;",
            "const inserted = 0;",
            "const c = 3;",
            "const d = 4;",
            "const e = 5;",
            "const f = 6;",
            "const g = 7;",
          ),
        },
      },
    ]);
    const { files, blame } = await runFix(h, "c2", "fix");
    expect(files[0]?.insertions).toEqual([4]);
    expect(files[0]?.oldRanges).toEqual([]);
    expect(blame.mode).toBe("adjacent");
    expect(blame.fixed_lines).toBe(0);
    // above line 4: line 4 and line 1 (the comment and blank are skipped); below: lines 5, 6, 7
    expect(blame.blamed_lines).toBe(5);
    expect(blame.byCommit.get(h.shas.c1 as string)).toEqual({ lines: 5, adjacent: 5 });
  });

  it("(d) adjacent mode stops at the 3 nearest lines and at the start of the file", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `const v${i + 1} = ${i + 1};`);
    const h = history([
      { label: "c1", message: "one", files: { "a.ts": text(...lines) } },
      { label: "fix", message: "fix", files: { "a.ts": text("const first = 0;", ...lines) } },
    ]);
    const { files, blame } = await runFix(h, "c1", "fix");
    expect(files[0]?.insertions).toEqual([0]);
    expect(blame.mode).toBe("adjacent");
    expect(blame.blamed_lines).toBe(3);
  });

  it("(d) a fix that adds a line to a file of only comments and blanks gives none", async () => {
    const h = history([
      { label: "c1", message: "one", files: { "a.ts": text("// a", "", "// b") } },
      { label: "fix", message: "fix", files: { "a.ts": text("// a", "", "// b", "// c") } },
    ]);
    const { blame } = await runFix(h, "c1", "fix");
    expect(blame).toEqual({ mode: "none", fixed_lines: 0, blamed_lines: 0, byCommit: new Map() });
  });

  it("(e) test files, generated files and lock files are skipped by old or new path", async () => {
    const h = history([
      {
        label: "c1",
        message: "one",
        files: {
          "src/a.ts": text("a = 1;"),
          "src/foo.test.ts": text("t = 1;"),
          "dist/x.js": text("x = 1;"),
          "go.sum": text("s 1"),
          "src/b.ts": text("b = 1;", "b2 = 2;", "b3 = 3;"),
        },
      },
      {
        label: "fix",
        message: "fix",
        files: {
          "src/a.ts": text("a = 2;"),
          "src/foo.test.ts": text("t = 2;"),
          "dist/x.js": text("x = 2;"),
          "go.sum": text("s 2"),
        },
        renames: { "src/b.ts": "src/b.spec.ts" },
      },
    ]);
    const { files, blame } = await runFix(h, "c1", "fix");
    expect(files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(blame.blamed_lines).toBe(1);
    const h2 = history([
      { label: "c1", message: "one", files: { "src/foo.test.ts": text("t = 1;", "t2 = 2;", "t3 = 3;") } },
      { label: "fix", message: "fix", files: {}, renames: { "src/foo.test.ts": "src/foo.ts" } },
    ]);
    expect((await runFix(h2, "c1", "fix")).files).toEqual([]);
  });

  it("(f) blank and comment lines do not count; a .json file counts every non-blank line", async () => {
    const h = history([
      {
        label: "c1",
        message: "one",
        files: {
          "a.py": text("# c", "x = 1", "", "y = 2"),
          "b.md": text("<!-- c -->", "# Title", "", "words"),
          "c.json": text("// not a comment here", "", '"k": 1'),
        },
      },
      {
        label: "fix",
        message: "fix",
        files: {
          "a.py": text("# d", "x = 2", "", "y = 3"),
          "b.md": text("<!-- d -->", "# Title 2", "", "more words"),
          "c.json": text("// still not a comment", "", '"k": 2'),
        },
      },
    ]);
    const { blame } = await runFix(h, "c1", "fix");
    // a.py: x, y; b.md: "# Title", words; c.json: the slashes line and "k"
    expect(blame.fixed_lines).toBe(6);
    expect(blame.blamed_lines).toBe(6);
  });

  it("(g) a renamed and edited file is blamed through its old path, across earlier renames", async () => {
    const h = history([
      {
        label: "c1",
        message: "one",
        files: {
          "old/a.ts": text("a = 1;", "b = 2;", "c = 3;", "d = 4;", "e = 5;", "f = 6;", "g = 7;", "h = 8;"),
        },
      },
      {
        label: "c2",
        message: "move",
        renames: { "old/a.ts": "mid/a.ts" },
        files: {
          "mid/a.ts": text("a = 1;", "b = 2;", "c = 30;", "d = 4;", "e = 5;", "f = 6;", "g = 7;", "h = 8;"),
        },
      },
      {
        label: "fix",
        message: "fix",
        renames: { "mid/a.ts": "new/a.ts" },
        files: {
          "new/a.ts": text("a = 1;", "b = 20;", "c = 31;", "d = 4;", "e = 5;", "f = 6;", "g = 7;", "h = 8;"),
        },
      },
    ]);
    const { files, blame } = await runFix(h, "c2", "fix");
    expect(files).toEqual([
      {
        path: "new/a.ts",
        oldPath: "mid/a.ts",
        status: "R",
        oldRanges: [{ start: 2, count: 2 }],
        insertions: [],
      },
    ]);
    expect(counts(blame.byCommit, h, ["c1", "c2"])).toEqual({
      c1: { lines: 1, adjacent: 0 },
      c2: { lines: 1, adjacent: 0 },
    });
  });

  it("(h) a deleted file blames all its code lines", async () => {
    const h = history([
      { label: "c1", message: "one", files: { "a.ts": text("a = 1;", "// c", "b = 2;") } },
      { label: "c2", message: "two", files: { "a.ts": text("a = 1;", "// c", "b = 2;", "c = 3;") } },
      { label: "fix", message: "fix", files: { "a.ts": null } },
    ]);
    const { files, blame } = await runFix(h, "c2", "fix");
    expect(files[0]?.status).toBe("D");
    expect(blame.fixed_lines).toBe(3);
    expect(counts(blame.byCommit, h, ["c1", "c2"])).toEqual({
      c1: { lines: 2, adjacent: 0 },
      c2: { lines: 1, adjacent: 0 },
    });
  });

  it("(k) -w ignores a whitespace-only change by a later commit", async () => {
    const h = history([
      { label: "c1", message: "one", files: { "a.ts": text("if (x) {", "run();", "}") } },
      { label: "c2", message: "indent", files: { "a.ts": text("if (x) {", "    run();", "}") } },
      { label: "fix", message: "fix", files: { "a.ts": text("if (x) {", "    run2();", "}") } },
    ]);
    const { blame } = await runFix(h, "c2", "fix");
    expect(blame.byCommit.get(h.shas.c1 as string)).toEqual({ lines: 1, adjacent: 0 });
    expect(blame.byCommit.has(h.shas.c2 as string)).toBe(false);
  });

  it("follows lines moved from another file changed in the same commit (-M -C)", async () => {
    const body = [
      "export function computeInvoiceTotal(items: Item[]): number {",
      "  const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);",
      "  const discount = subtotal > 1000 ? subtotal * discountRateForLargeOrders : 0;",
      "  return subtotal - discount;",
      "}",
    ];
    const moved = body.map((l) => l.replace("item.quantity, 0", "item.quantity + item.tax, 0"));
    const h = history([
      { label: "c1", message: "one", files: { "a.ts": text("const keep = 1;", ...body) } },
      {
        label: "c2",
        message: "move",
        files: { "a.ts": text("const keep = 1;"), "b.ts": text("const other = 2;", ...body) },
      },
      { label: "fix", message: "fix", files: { "b.ts": text("const other = 2;", ...moved) } },
    ]);
    const { blame } = await runFix(h, "c2", "fix");
    expect(blame.byCommit.get(h.shas.c1 as string)).toEqual({ lines: 1, adjacent: 0 });
  });

  it("diffs from the merge base when the base branch has moved on", async () => {
    const h = history([{ label: "c1", message: "one", files: { "a.ts": text("a = 1;", "b = 2;") } }]);
    h.git(["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(h.dir, "a.ts"), text("a = 2;", "b = 2;"));
    h.git(["commit", "-q", "-am", "feature change"]);
    const head = h.git(["rev-parse", "HEAD"]);
    h.git(["checkout", "-q", "main"]);
    writeFileSync(join(h.dir, "other.ts"), text("o = 1;"));
    h.git(["add", "-A"]);
    h.git(["commit", "-q", "-m", "mainline change"]);
    const files = await fixedFiles(h.dir, "main", head);
    expect(files.map((f) => f.path)).toEqual(["a.ts"]);
    const blame = await blameFix(h.dir, h.shas.c1 as string, files);
    expect(blame.byCommit.get(h.shas.c1 as string)).toEqual({ lines: 1, adjacent: 0 });
  });

  it("works on the working tree when head is null", async () => {
    const h = history([{ label: "c1", message: "one", files: { "a.ts": text("a = 1;", "b = 2;") } }]);
    writeFileSync(join(h.dir, "a.ts"), text("a = 1;", "b = 3;"));
    const files = await fixedFiles(h.dir, h.shas.c1 as string, null);
    expect(files).toEqual([
      { path: "a.ts", oldPath: "a.ts", status: "M", oldRanges: [{ start: 2, count: 1 }], insertions: [] },
    ]);
    const blame = await blameFix(h.dir, h.shas.c1 as string, files);
    expect(blame.byCommit.get(h.shas.c1 as string)).toEqual({ lines: 1, adjacent: 0 });
  });

  it("is deterministic: two runs give identical output, with byCommit in sha order", async () => {
    const h = history([
      { label: "c1", message: "one (#1)", files: { "a.ts": text("a = 1;", "b = 2;", "c = 3;", "d = 4;") } },
      { label: "c2", message: "two (#2)", files: { "a.ts": text("a = 1;", "b = 20;", "c = 3;", "d = 4;") } },
      {
        label: "c3",
        message: "three (#3)",
        files: { "a.ts": text("a = 1;", "b = 20;", "c = 30;", "d = 4;") },
      },
      {
        label: "fix",
        message: "fix (#4)",
        files: { "a.ts": text("a = 11;", "b = 21;", "c = 31;", "d = 41;") },
      },
    ]);
    const one = await runFix(h, "c3", "fix");
    const two = await runFix(h, "c3", "fix");
    expect(JSON.stringify([one.files, one.blame.mode, [...one.blame.byCommit]])).toBe(
      JSON.stringify([two.files, two.blame.mode, [...two.blame.byCommit]]),
    );
    const keys = [...one.blame.byCommit.keys()];
    expect(keys).toEqual([...keys].sort());
    expect(keys).toHaveLength(3);
  });
});
