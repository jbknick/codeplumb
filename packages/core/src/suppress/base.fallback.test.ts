import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[][] = [];
/** True while the batched `git cat-file --batch` fails (the case the fallback is for). */
let batchFails = true;
/** The paths the base holds; every other path is absent. */
let present = new Set<string>();

vi.mock("node:child_process", () => ({
  spawnSync: (_cmd: string, args: string[]) => {
    calls.push(args);
    if (args.includes("cat-file") && args.includes("--batch") && batchFails)
      return { status: 128, stdout: Buffer.alloc(0), error: undefined };
    if (args.includes("ls-tree")) {
      const asked = args.slice(args.indexOf("--") + 1);
      return {
        status: 0,
        stdout: asked
          .filter((p) => present.has(p))
          .map((p) => `100644 blob abc123\t${p}\0`)
          .join(""),
      };
    }
    // `git show` of a path the base lacks, and any later single read, fails.
    if (args.includes("show")) return { status: 128, stdout: "", error: undefined };
    return { status: 0, stdout: "abc123\n", error: undefined };
  },
}));

const { baseReader } = await import("./base.js");

beforeEach(() => {
  calls.length = 0;
  batchFails = true;
  present = new Set();
});

describe("a base read whose batch failed", () => {
  const paths = Array.from({ length: 500 }, (_, i) => `src/new${i}.ts`);

  it("reads 500 new files with a bounded number of git calls, not one or two each", () => {
    const r = baseReader("/x");
    const before = calls.length;
    r.prefetch(paths);
    for (const p of paths) expect(r.readOutcome(p)).toEqual({ ok: true, text: undefined });
    // The failed `cat-file --batch`, then one `ls-tree` for every path (500 paths fit one call).
    expect(calls.length - before).toBeLessThanOrEqual(2);
    expect(calls.slice(before).filter((a) => a.includes("show"))).toHaveLength(0);
  });

  it("still reads a file the base has one by one, and tells it from an absent one", () => {
    present = new Set(["src/old.ts"]);
    const r = baseReader("/x");
    r.prefetch(["src/old.ts", "src/new.ts"]);
    expect(r.readOutcome("src/new.ts")).toEqual({ ok: true, text: undefined });
    // `git show` fails in this double, so the present file is a failed read, never an absent one.
    expect(r.readOutcome("src/old.ts")).toEqual({ ok: false });
  });
});
