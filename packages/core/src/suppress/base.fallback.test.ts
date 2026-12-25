import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[][] = [];
/** True while the batched `git cat-file --batch` fails (the case the fallback is for). */
let batchFails = true;
let maxBatch = Number.POSITIVE_INFINITY;
/** The paths the base holds; every other path is absent. */
let present = new Set<string>();

vi.mock("node:child_process", () => ({
  spawnSync: (_cmd: string, args: string[], opts: { input?: string }) => {
    calls.push(args);
    if (args.includes("cat-file") && args.includes("--batch")) {
      const specs = (opts.input ?? "").split("\n").filter((l) => l !== "");
      // `batchFails` is true: every batch fails. `maxBatch`: a batch of more specs than that fails (too large).
      if (batchFails || specs.length > maxBatch)
        return { status: 128, stdout: Buffer.alloc(0), error: undefined };
      return {
        status: 0,
        stdout: Buffer.from(
          specs
            .map((spec) =>
              present.has(spec.slice(spec.indexOf(":") + 1))
                ? `abc123 blob ${`text of ${spec}`.length}\ntext of ${spec}\n`
                : `${spec} missing\n`,
            )
            .join(""),
        ),
      };
    }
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
    // `git show` reads a path the base has and fails for one it lacks.
    if (args.includes("show")) {
      const spec = args[args.indexOf("show") + 1] as string;
      return present.has(spec.slice(spec.indexOf(":") + 1))
        ? { status: 0, stdout: `text of ${spec}`, error: undefined }
        : { status: 128, stdout: "", error: undefined };
    }
    return { status: 0, stdout: "abc123\n", error: undefined };
  },
}));

const { BASE_FALLBACK_MAX_READS, BASE_RETRY_CHUNK, baseReader } = await import("./base.js");

beforeEach(() => {
  calls.length = 0;
  batchFails = true;
  maxBatch = Number.POSITIVE_INFINITY;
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
    expect(r.readOutcome("src/old.ts")).toEqual({ ok: true, text: "text of abc123:src/old.ts" });
  });

  it("a failed batch gives the same answers as one that worked, for new, changed and absent files", () => {
    present = new Set(["src/changed.ts", "src/old-name.ts"]);
    const asked = ["src/changed.ts", "src/old-name.ts", "src/new.ts", "src/deleted.ts"];
    batchFails = false;
    const good = baseReader("/x");
    good.prefetch(asked);
    batchFails = true;
    const failed = baseReader("/x");
    failed.prefetch(asked);
    for (const p of asked) {
      expect(failed.readOutcome(p)).toEqual(good.readOutcome(p));
      expect(failed.read(p)).toBe(good.read(p));
    }
    expect(failed.notCompared()).toBe(0);
  });

  describe("500 changed files", () => {
    const changed = Array.from({ length: 500 }, (_, i) => `src/changed${i}.ts`);
    const spawnsOf = (f: () => void): number => {
      const before = calls.length;
      f();
      return calls.length - before;
    };

    it("a batch that fails for its size is asked again in smaller batches: no per-file read at all", () => {
      present = new Set(changed);
      batchFails = false;
      maxBatch = BASE_RETRY_CHUNK;
      const r = baseReader("/x");
      const n = spawnsOf(() => {
        r.prefetch(changed);
        for (const p of changed) expect(r.readOutcome(p)).toMatchObject({ ok: true });
      });
      // The failed batch, one ls-tree, then 500 / 50 batches.
      expect(n).toBe(2 + Math.ceil(500 / BASE_RETRY_CHUNK));
      expect(calls.filter((a) => a.includes("show"))).toHaveLength(0);
      expect(r.notCompared()).toBe(0);
    });

    it("when every batch fails the spawns are bounded, the first files are compared and the rest are counted", () => {
      present = new Set(changed);
      const r = baseReader("/x");
      const n = spawnsOf(() => {
        r.prefetch(changed);
        // Both checks read each file: the suppression read and the size read.
        for (const p of changed) {
          r.read(p);
          r.readOutcome(p);
        }
      });
      const bound = 2 + Math.ceil(500 / BASE_RETRY_CHUNK) + BASE_FALLBACK_MAX_READS;
      expect(n).toBe(bound);
      expect(calls.some((a) => a.includes("ls-tree") && a.includes("src/changed0.ts") && a.length < 9)).toBe(
        false,
      );
      expect(r.readOutcome("src/changed0.ts")).toEqual({ ok: true, text: "text of abc123:src/changed0.ts" });
      expect(r.readOutcome("src/changed499.ts")).toEqual({ ok: false });
      expect(r.read("src/changed499.ts")).toBeUndefined();
      expect(r.notCompared()).toBe(500 - BASE_FALLBACK_MAX_READS);
    });
  });
});
