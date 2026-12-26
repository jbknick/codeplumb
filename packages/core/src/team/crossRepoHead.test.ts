import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../paths/index.js";

// The base pass indexes into the working layer; here that call fails, to show the lookup falls back to head keys.
const state = vi.hoisted(() => ({ failWorking: false }));
vi.mock("../indexer.js", async (original) => {
  const real = await original<typeof import("../indexer.js")>();
  return {
    ...real,
    indexRepo: (...args: Parameters<typeof real.indexRepo>) => {
      if (state.failWorking && args[1].layer === "working") throw new Error("base pass failed");
      return real.indexRepo(...args);
    },
  };
});

import { buildCrossRepoOfHead } from "./crossRepo.js";

interface Fixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../test/helpers/upload-fixture.js";
const { materializeUploadFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeUploadFixture: (
    name: string,
    opts: {
      dirName: string;
      origin?: string;
      branch?: string;
      edit?: { file: string; from: string; to: string };
    },
  ) => Promise<Fixture>;
};

let fx: Fixture;
beforeAll(async () => {
  fx = await materializeUploadFixture("pnpm-turbo", {
    dirName: "pnpm-turbo",
    origin: "https://github.com/fixture/pnpm-turbo.git",
    branch: "feat/articles",
    edit: { file: "apps/api/src/app.ts", from: 'app.get("/posts/:id"', to: 'app.get("/articles/:id"' },
  });
  fx.git(["checkout", "-q", "feat/articles"]);
}, 60_000);
afterAll(async () => {
  await fx.cleanup();
});

const input = () => ({
  base: fx.git(["rev-parse", "main"]).trim(),
  head: fx.git(["rev-parse", "feat/articles"]).trim(),
  pr: 7,
  owner: "ana",
  head_ref: "feat/articles",
  base_branch: "main",
});

describe("buildCrossRepoOfHead with a head file the index skips", () => {
  it("gives no base when a modified file became generated at the head, so no route reads as removed", async () => {
    const skipped = await materializeUploadFixture("pnpm-turbo", {
      dirName: "pnpm-turbo",
      origin: "https://github.com/fixture/pnpm-turbo.git",
      branch: "feat/generated",
      edit: {
        file: "apps/api/src/app.ts",
        from: "import { Hono }",
        to: "// Do not edit: routes are matched in order.\nimport { Hono }",
      },
    });
    try {
      skipped.git(["checkout", "-q", "feat/generated"]);
      state.failWorking = false;
      const out = await buildCrossRepoOfHead(resolvePaths(skipped.dir, process.env), {
        base: skipped.git(["rev-parse", "main"]).trim(),
        head: skipped.git(["rev-parse", "feat/generated"]).trim(),
        pr: 7,
        owner: "ana",
        head_ref: "feat/generated",
        base_branch: "main",
      });
      expect(out.base).toBeNull();
      expect(out.served).toBeNull();
    } finally {
      await skipped.cleanup();
    }
  });
});

describe("buildCrossRepoOfHead", () => {
  it("returns the base and the served records of a route whose path changed", async () => {
    state.failWorking = false;
    const out = await buildCrossRepoOfHead(resolvePaths(fx.dir, process.env), input());
    const keys = (rs: { side: string; method: string; segs: string[] }[] | null) =>
      (rs ?? []).map((r) => `${r.side} ${r.method} ${r.segs.join("/")}`);
    expect(keys(out.base)).toContain("serves GET posts/{}");
    expect(keys(out.served)).toContain("serves GET articles/{}");
    expect(keys(out.served)).not.toContain("serves GET posts/{}");
    expect(out.records.length).toBeGreaterThan(0);
  });

  it("gives null base and served, and still the head records, when the base pass throws", async () => {
    state.failWorking = true;
    try {
      const out = await buildCrossRepoOfHead(resolvePaths(fx.dir, process.env), input());
      expect(out.base).toBeNull();
      expect(out.served).toBeNull();
      expect(out.records.length).toBeGreaterThan(0);
      expect(out.changed.size).toBeGreaterThan(0);
    } finally {
      state.failWorking = false;
    }
  });
});
