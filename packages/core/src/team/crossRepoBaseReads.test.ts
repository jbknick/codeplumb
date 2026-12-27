import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../paths/index.js";
import type { ReviewDiff } from "../review/diff.js";
import type { Store } from "../store/index.js";
import { baseServesRecords } from "./crossRepo.js";

const git = vi.hoisted(() => ({ batch: vi.fn(), show: vi.fn() }));
vi.mock("../suppress/base.js", async (actual) => ({ ...(await actual<object>()), readBlobs: git.batch }));
vi.mock("../review/diff.js", async (actual) => ({ ...(await actual<object>()), readBlobText: git.show }));

const root = mkdtempSync(join(tmpdir(), "codeplumb-base-reads-"));
execFileSync("git", ["init", "-q"], { cwd: root });
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  git.batch.mockReset();
  git.show.mockReset();
});

const deleted = (n: number): ReviewDiff => ({
  base: "base",
  head: "working-tree",
  mergeBase: "base",
  files: Array.from({ length: n }, (_, i) => ({ status: "D" as const, path: `src/f${i}.ts` })),
  changes: [],
  importChanges: [],
});
// A deleted file needs nothing from the store while no base blob is read.
const run = (n: number) =>
  baseServesRecords({} as Store, resolvePaths(root, { CODEPLUMB_DATA_DIR: root }), deleted(n));

describe("base blobs when the batched read does not answer", () => {
  it("gives no base, and reads no file on its own, when the batch times out", async () => {
    git.batch.mockImplementation(() => {
      throw new Error("git cat-file timed out");
    });
    expect(await run(200)).toBeNull();
    expect(git.show).not.toHaveBeenCalled();
  });

  it("reads a few unanswered files on their own, and no more than the cap", async () => {
    git.batch.mockReturnValue(new Map());
    expect(await run(50)).toEqual([]);
    expect(git.show).toHaveBeenCalledTimes(50);
    git.show.mockClear();
    expect(await run(51)).toBeNull();
    expect(git.show).not.toHaveBeenCalled();
  });
});
