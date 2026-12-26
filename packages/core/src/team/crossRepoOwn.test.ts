import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CodePlumbError } from "../errors.js";
import { indexRepo } from "../indexer.js";
import { resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import {
  CROSS_REPO_BASE_MAX_TOUCHED,
  CROSS_REPO_BASE_MIN_MS,
  crossRepoKeys,
  ownEndpointRecords,
  sweepCrossRepoScratch,
} from "./crossRepo.js";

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
let data: string;
const APP = "apps/api/src/app.ts";
let original = "";
beforeAll(async () => {
  fx = await materializeUploadFixture("pnpm-turbo", {
    dirName: "pnpm-turbo",
    origin: "https://github.com/fixture/pnpm-turbo.git",
    branch: "feat/posts",
    edit: { file: APP, from: "c.json(post)", to: "c.json({ post })" },
  });
  fx.git(["checkout", "-q", "feat/posts"]);
  data = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-own-"));
  vi.stubEnv("CLAUDE_PLUGIN_DATA", data);
  vi.stubEnv("HOME", path.join(data, "home"));
  // The index is made at HEAD, before any working-tree edit below: it is stale for them.
  await indexRepo(resolvePaths(fx.dir), { layer: "main" });
  original = fs.readFileSync(path.join(fx.dir, APP), "utf8");
}, 60_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  fs.rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
});
beforeEach(() => {
  edit(original.replace('app.get("/posts/:id"', 'app.get("/articles/:id"'));
});
afterEach(() => {
  edit(original);
  for (const f of fs.readdirSync(fx.dir)) if (f.startsWith("extra-")) fs.rmSync(path.join(fx.dir, f));
});

const edit = (text: string): void => fs.writeFileSync(path.join(fx.dir, APP), text);
const keys = (rs: { side: string; method: string; segs: string[] }[] | null) =>
  (rs ?? []).map((r) => `${r.side} ${r.method} ${r.segs.join("/")}`);
const scratchFiles = (dir: string): string[] => fs.readdirSync(dir).filter((n) => n.startsWith("crossrepo-"));

/** What the rows of the user's store say, to show a lookup leaves them as they were. */
function snapshot(paths: ReturnType<typeof resolvePaths>): Record<string, number> {
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    const n = (sql: string): number => (store.db.prepare(sql).get() as { n: number }).n;
    return {
      working_files: n("SELECT count(*) AS n FROM files WHERE layer = 'working'"),
      working_symbols: n("SELECT count(*) AS n FROM symbols WHERE layer = 'working'"),
      working_edges: n("SELECT count(*) AS n FROM edges WHERE layer = 'working'"),
      main_files: n("SELECT count(*) AS n FROM files WHERE layer = 'main'"),
      effective: store.effectiveFiles().length,
    };
  } finally {
    store.close();
  }
}

describe("ownEndpointRecords: the base pass on a scratch copy", () => {
  it("finds the route the working tree removes, without writing the user's store or leaving a copy", async () => {
    const paths = resolvePaths(fx.dir, process.env);
    const before = snapshot(paths);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const out = await ownEndpointRecords(store, paths, "main", { step: async () => 3000 });
      expect(keys(out?.base ?? null)).toContain("serves GET posts/{}");
      expect(keys(out?.served ?? null)).toContain("serves GET articles/{}");
      expect(keys(out?.served ?? null)).not.toContain("serves GET posts/{}");
      // the head records are the working tree's, not the stale index's
      expect(keys(out?.records ?? null)).toContain("serves GET articles/{}");
      expect(keys(out?.records ?? null)).not.toContain("serves GET posts/{}");
      const r = crossRepoKeys(out?.records ?? [], out?.changed ?? new Set(), {
        base: out?.base ?? [],
        served: out?.served ?? [],
      });
      const at = r.keys.findIndex((k) => k.segs.join("/") === "posts/{}");
      expect(r.removed[at]).toBe(true);
    } finally {
      store.close();
    }
    expect(scratchFiles(paths.dataDir)).toEqual([]);
    expect(snapshot(paths)).toEqual(before);
  });

  it("makes no copy and gives head keys only past the touched-file limit", async () => {
    for (let i = 0; i <= CROSS_REPO_BASE_MAX_TOUCHED; i++)
      fs.writeFileSync(path.join(fx.dir, `extra-${i}.ts`), `export const x${i} = ${i};\n`);
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    const exec = vi.spyOn(store.db, "exec");
    try {
      const out = await ownEndpointRecords(store, paths, "main", { step: async () => 3000 });
      expect(out?.base).toBeNull();
      expect(out?.served).toBeNull();
      expect(out?.records.length).toBeGreaterThan(0);
      expect(exec.mock.calls.some((c) => String(c[0]).includes("VACUUM"))).toBe(false);
    } finally {
      store.close();
    }
    expect(scratchFiles(paths.dataDir)).toEqual([]);
  });

  it("makes no copy and gives head keys only when less than the minimum time remains", async () => {
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    const exec = vi.spyOn(store.db, "exec");
    try {
      const out = await ownEndpointRecords(store, paths, "main", {
        step: async () => CROSS_REPO_BASE_MIN_MS - 1,
      });
      expect(out?.base).toBeNull();
      expect(out?.records.length).toBeGreaterThan(0);
      expect(exec.mock.calls.some((c) => String(c[0]).includes("VACUUM"))).toBe(false);
      const ran = await ownEndpointRecords(store, paths, "main", {
        step: async () => CROSS_REPO_BASE_MIN_MS,
      });
      expect(ran?.base).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("gives head keys only when a touched file does not parse", async () => {
    edit(`${original.replace('app.get("/posts/:id"', 'app.get("/articles/:id"')}\nconst broken = (;\n`);
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const out = await ownEndpointRecords(store, paths, "main", { step: async () => 3000 });
      expect(out?.base).toBeNull();
      expect(out?.served).toBeNull();
    } finally {
      store.close();
    }
    expect(scratchFiles(paths.dataDir)).toEqual([]);
  });

  it("gives head keys only when a modified file became one the index skips", async () => {
    edit(`// Do not edit: routes are matched in order.\n${original}`);
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const out = await ownEndpointRecords(store, paths, "main", { step: async () => 3000 });
      expect(out?.base).toBeNull();
      expect(out?.served).toBeNull();
    } finally {
      store.close();
    }
  });

  it("lets the error of the budget's check after the diff through, before any copy is made", async () => {
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    const exec = vi.spyOn(store.db, "exec");
    try {
      await expect(
        ownEndpointRecords(store, paths, "main", {
          step: async () => {
            throw new CodePlumbError("team_unreachable", "timed out");
          },
        }),
      ).rejects.toThrow("timed out");
      expect(exec.mock.calls.some((c) => String(c[0]).includes("VACUUM"))).toBe(false);
    } finally {
      store.close();
    }
  });

  it("deletes the copy when the budget runs out in the middle, and lets the error through", async () => {
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    let calls = 0;
    try {
      await expect(
        ownEndpointRecords(store, paths, "main", {
          step: async () => {
            calls += 1;
            if (calls > 2) throw new CodePlumbError("team_unreachable", "timed out");
            return 3000;
          },
        }),
      ).rejects.toThrow();
    } finally {
      store.close();
    }
    expect(calls).toBeGreaterThan(2);
    expect(scratchFiles(paths.dataDir)).toEqual([]);
  });
});

describe("sweepCrossRepoScratch", () => {
  it("removes a copy older than an hour with its -wal and -shm files, and keeps a younger one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-sweep-"));
    try {
      const old = ["crossrepo-1-1.db", "crossrepo-1-1.db-wal", "crossrepo-1-1.db-shm"];
      const young = "crossrepo-2-1.db";
      const other = "codeplumb.db";
      for (const n of [...old, young, other]) fs.writeFileSync(path.join(dir, n), "x");
      const now = Date.now();
      for (const n of old)
        fs.utimesSync(path.join(dir, n), new Date(now - 2 * 3600_000), new Date(now - 2 * 3600_000));
      fs.utimesSync(path.join(dir, other), new Date(now - 9 * 3600_000), new Date(now - 9 * 3600_000));
      sweepCrossRepoScratch(dir, now);
      expect(fs.readdirSync(dir).sort()).toEqual([other, young].sort());
      sweepCrossRepoScratch(path.join(dir, "missing"), now);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
