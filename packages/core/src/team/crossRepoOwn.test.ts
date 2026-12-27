import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CodePlumbError } from "../errors.js";
import { indexRepo } from "../indexer.js";
import { resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import {
  baseServesRecords,
  CROSS_REPO_BASE_MARGIN_MS,
  CROSS_REPO_BASE_MAX_TOUCHED,
  CROSS_REPO_BASE_MIN_MS,
  crossRepoKeys,
  ownEndpointRecords,
  runBasePass,
} from "./crossRepo.js";
import {
  findCliBundle,
  type PassRunner,
  readPassInput,
  spawnPassRunner,
  sweepCrossRepoScratch,
} from "./crossRepoPass.js";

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

const cli = findCliBundle(import.meta.url);
// In this process, so the tests do not depend on a built CLI bundle; the one test of a real child is skipped without one.
const runner = (): PassRunner => (input) => runBasePass(resolvePaths(fx.dir, process.env), input);
const STEP = async (): Promise<number> => 3000;

describe("ownEndpointRecords: the base pass in a child process", () => {
  it("finds the route the working tree removes, without writing the user's store or leaving a copy", async () => {
    const paths = resolvePaths(fx.dir, process.env);
    const before = snapshot(paths);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    // A second connection: `data_version` changes when another connection commits to the file.
    const watcher = new Database(paths.dbPath, { readonly: true });
    const version = watcher.pragma("data_version", { simple: true });
    try {
      const out = await ownEndpointRecords(store, paths, "main", { step: STEP, pass: runner() });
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
      expect(watcher.pragma("data_version", { simple: true })).toBe(version);
    } finally {
      watcher.close();
      store.close();
    }
    expect(scratchFiles(paths.dataDir)).toEqual([]);
    expect(snapshot(paths)).toEqual(before);
  });

  it("finds the routes of a file the working tree deletes", async () => {
    fs.rmSync(path.join(fx.dir, APP));
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const out = await ownEndpointRecords(store, paths, "main", { step: STEP, pass: runner() });
      expect(keys(out?.base ?? null)).toContain("serves GET posts/{}");
      expect(keys(out?.served ?? null)).not.toContain("serves GET posts/{}");
      expect(keys(out?.records ?? null)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("does not start the pass past the touched-file limit", async () => {
    for (let i = 0; i <= CROSS_REPO_BASE_MAX_TOUCHED; i++)
      fs.writeFileSync(path.join(fx.dir, `extra-${i}.ts`), `export const x${i} = ${i};\n`);
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    const pass = vi.fn(runner());
    try {
      const out = await ownEndpointRecords(store, paths, "main", { step: STEP, pass });
      expect(out?.base).toBeNull();
      expect(out?.served).toBeNull();
      expect(out?.records.length).toBeGreaterThan(0);
      expect(pass).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("does not start the pass when less than the minimum time remains, and gives the child the rest minus the margin", async () => {
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    const pass = vi.fn(runner());
    try {
      const out = await ownEndpointRecords(store, paths, "main", {
        step: async () => CROSS_REPO_BASE_MIN_MS - 1,
        pass,
      });
      expect(out?.base).toBeNull();
      expect(out?.records.length).toBeGreaterThan(0);
      expect(pass).not.toHaveBeenCalled();
      const ran = await ownEndpointRecords(store, paths, "main", { step: async () => 2500, pass });
      expect(ran?.base).not.toBeNull();
      expect(pass).toHaveBeenCalledTimes(1);
      expect(pass.mock.calls[0]?.[1]).toBe(2500 - CROSS_REPO_BASE_MARGIN_MS);
    } finally {
      store.close();
    }
  });

  it("does not start the pass for a store over the size limit, or an index not built from HEAD", async () => {
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    const pass = vi.fn(runner());
    try {
      const real = store.db.pragma.bind(store.db);
      const spy = vi
        .spyOn(store.db, "pragma")
        .mockImplementation(((q: string, o?: object) =>
          q === "page_count" ? 100_000_000 : real(q, o as never)) as never);
      expect((await ownEndpointRecords(store, paths, "main", { step: STEP, pass }))?.base).toBeNull();
      spy.mockRestore();
      expect(pass).not.toHaveBeenCalled();
      fx.git([
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "commit",
        "--allow-empty",
        "-q",
        "-m",
        "x",
      ]);
      try {
        expect((await ownEndpointRecords(store, paths, "main", { step: STEP, pass }))?.base).toBeNull();
        expect(pass).not.toHaveBeenCalled();
      } finally {
        fx.git(["reset", "--soft", "HEAD~1"]);
      }
    } finally {
      store.close();
    }
  });

  it("gives head keys only when a touched file does not parse", async () => {
    edit(`${original.replace('app.get("/posts/:id"', 'app.get("/articles/:id"')}\nconst broken = (;\n`);
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const out = await ownEndpointRecords(store, paths, "main", { step: STEP, pass: runner() });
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
      const out = await ownEndpointRecords(store, paths, "main", { step: STEP, pass: runner() });
      expect(out?.base).toBeNull();
      expect(out?.served).toBeNull();
    } finally {
      store.close();
    }
  });

  it("gives head keys only for a child that fails, prints nonsense or prints null", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-stub-"));
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const bad = { records: [{ side: "serves" }], served: [], base: [] };
      for (const body of [
        "process.exit(3)",
        'console.log("not json")',
        'console.log("null")',
        `console.log(JSON.stringify(${JSON.stringify(bad)}))`,
      ]) {
        const stub = path.join(dir, "stub.cjs");
        fs.writeFileSync(stub, body);
        const out = await ownEndpointRecords(store, paths, "main", {
          step: STEP,
          pass: spawnPassRunner({ cli: stub, root: fx.dir, env: process.env }),
        });
        expect({ body, base: out?.base, records: (out?.records.length ?? 0) > 0 }).toEqual({
          body,
          base: null,
          records: true,
        });
      }
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops a hanging child at the limit with head keys only, deletes its copy and never blocks the event loop", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-stub-"));
    const stub = path.join(dir, "hang.cjs");
    fs.writeFileSync(
      stub,
      `let t = "";
process.stdin.on("data", (d) => (t += d));
process.stdin.on("end", () => {
  const i = JSON.parse(t);
  require("node:fs").writeFileSync(i.scratchPath, "x");
  require("node:fs").writeFileSync(i.scratchPath + "-wal", "x");
  setTimeout(() => {}, 60000); // hangs past every limit here, yet ends by itself if the test run is killed
});
`,
    );
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    let last = performance.now();
    let gap = 0;
    let tick: NodeJS.Timeout | undefined;
    // The ticker starts when the budget's check after the diff runs: the diff itself is not part of the pass.
    const step = async (): Promise<number> => {
      last = performance.now();
      tick = setInterval(() => {
        const t = performance.now();
        gap = Math.max(gap, t - last);
        last = t;
      }, 50);
      return 2200;
    };
    // The child's limit is read from the call: the clock only shows that the child is stopped at all (it never ends by
    // itself) and that the wait for it is not a blocking one, which would stop the ticker for at least that limit.
    const limits: number[] = [];
    const real = spawnPassRunner({ cli: stub, root: fx.dir, env: process.env });
    const pass: PassRunner = (input, timeoutMs) => {
      limits.push(timeoutMs);
      return real(input, timeoutMs);
    };
    try {
      const started = performance.now();
      const out = await ownEndpointRecords(store, paths, "main", { step, pass });
      const took = performance.now() - started;
      expect(out?.base).toBeNull();
      expect(out?.records.length).toBeGreaterThan(0);
      expect(limits).toEqual([2200 - CROSS_REPO_BASE_MARGIN_MS]);
      expect(took).toBeLessThan(10_000);
      expect(gap).toBeLessThan(1000);
    } finally {
      clearInterval(tick);
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(scratchFiles(paths.dataDir)).toEqual([]);
  });

  it("adds no copy to the data directory and leaves the parse cache's contents as they were", async () => {
    const paths = resolvePaths(fx.dir, process.env);
    const cacheFile = path.join(paths.dataDir, "parse-cache.db");
    const bytes = (f: string): Buffer => (fs.existsSync(f) ? fs.readFileSync(f) : Buffer.alloc(0));
    // a run that has filled the cache, as the index run of the suite did
    expect(fs.existsSync(cacheFile)).toBe(true);
    const before = bytes(cacheFile);
    const beforeNames = fs.readdirSync(paths.dataDir).filter((n) => n.startsWith("crossrepo-"));
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const out = await ownEndpointRecords(store, paths, "main", { step: STEP, pass: runner() });
      expect(out?.base).not.toBeNull();
    } finally {
      store.close();
    }
    expect(fs.readdirSync(paths.dataDir).filter((n) => n.startsWith("crossrepo-"))).toEqual(beforeNames);
    expect(bytes(cacheFile).equals(before)).toBe(true);
    expect(bytes(`${cacheFile}-wal`).length).toBe(0);
  });

  it.skipIf(cli === undefined)("finds the removed route through a real child process too", async () => {
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const out = await ownEndpointRecords(store, paths, "main", {
        step: STEP,
        pass: spawnPassRunner({ cli: cli as string, root: fx.dir, env: process.env }),
      });
      expect(keys(out?.base ?? null)).toContain("serves GET posts/{}");
    } finally {
      store.close();
    }
  });

  it("lets the error of the budget's check after the diff through, and starts no child", async () => {
    const paths = resolvePaths(fx.dir, process.env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    const pass = vi.fn(runner());
    try {
      await expect(
        ownEndpointRecords(store, paths, "main", {
          step: async () => {
            throw new CodePlumbError("team_unreachable", "timed out");
          },
          pass,
        }),
      ).rejects.toThrow("timed out");
      expect(pass).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });
});

describe("readPassInput", () => {
  it("refuses a path under a symbolic link, a path that leaves the root, and a scratch file outside the data directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-input-"));
    try {
      const dataDir = path.join(root, "data");
      fs.mkdirSync(dataDir);
      fs.mkdirSync(path.join(root, "real"));
      fs.symlinkSync(path.join(root, "real"), path.join(root, "link"));
      const mergeBase = "a".repeat(40);
      const input = (file: string, scratchPath = path.join(dataDir, "crossrepo-1-1.db")) =>
        JSON.stringify({ mergeBase, files: [{ path: file, status: "M" }], scratchPath });
      expect(readPassInput(input("real/a.ts"), dataDir, root)?.files).toEqual([
        { path: "real/a.ts", status: "M" },
      ]);
      expect(readPassInput(input("missing/dir/a.ts"), dataDir, root)).not.toBeNull();
      expect(readPassInput(input("link/a.ts"), dataDir, root)).toBeNull();
      expect(readPassInput(input("../a.ts"), dataDir, root)).toBeNull();
      expect(
        readPassInput(input("real/a.ts", path.join(root, "crossrepo-1-1.db")), dataDir, root),
      ).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("readPassInput with the Action's temporary store", () => {
  it("takes the scratch file from the store's data directory and checks links under the store's root", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-input-"));
    try {
      const mine = path.join(base, "mine");
      const tmpRoot = path.join(base, "tmp-root");
      const tmpData = path.join(base, "tmp-data");
      for (const d of [mine, tmpRoot, tmpData, path.join(tmpRoot, "real")])
        fs.mkdirSync(d, { recursive: true });
      fs.symlinkSync(path.join(tmpRoot, "real"), path.join(tmpRoot, "link"));
      const body = (file: string, scratchPath: string, store: unknown) =>
        JSON.stringify({
          mergeBase: "a".repeat(40),
          files: [{ path: file, status: "M" }],
          scratchPath,
          store,
        });
      const store = { dataDir: tmpData, repo: "r", root: tmpRoot };
      const scratch = path.join(tmpData, "crossrepo-1-1.db");
      expect(readPassInput(body("real/a.ts", scratch, store), path.join(mine, "data"), mine)?.store).toEqual(
        store,
      );
      // the scratch file must be in the store's data directory, not in the child's own
      expect(
        readPassInput(
          body("real/a.ts", path.join(mine, "data", "crossrepo-1-1.db"), store),
          path.join(mine, "data"),
          mine,
        ),
      ).toBeNull();
      // the pass writes into the store, so the child's own data directory is never one
      expect(
        readPassInput(
          body("real/a.ts", scratch, { ...store, dataDir: tmpData }),
          `${tmpData}${path.sep}`,
          mine,
        ),
      ).toBeNull();
      // a link under the store's root is refused
      expect(readPassInput(body("link/a.ts", scratch, store), path.join(mine, "data"), mine)).toBeNull();
      // a store that is not absolute paths is refused
      expect(
        readPassInput(
          body("real/a.ts", scratch, { ...store, root: "tmp-root" }),
          path.join(mine, "data"),
          mine,
        ),
      ).toBeNull();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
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

describe("the base pass in a workspace of several repositories", () => {
  interface LinkingRepos {
    repos: { "users-api": string };
    cleanup(): Promise<void>;
  }
  const APP_FILE = "src/app.ts";
  const SPACED = "src/more routes.ts";

  it("reads base blobs by their paths and re-indexes no sibling repository", async () => {
    const helper = "../../test/helpers/fixture.js";
    const { materializeLinkingRepos } = (await import(/* @vite-ignore */ helper)) as {
      materializeLinkingRepos: () => Promise<LinkingRepos>;
    };
    const fixture = await materializeLinkingRepos();
    try {
      const root = fixture.repos["users-api"];
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
          cwd: root,
          encoding: "utf8",
        }).trim();
      const write = (rel: string, text: string) => fs.writeFileSync(path.join(root, rel), text);
      write(
        SPACED,
        'import { Hono } from "hono";\nexport const more = new Hono();\nmore.get("/api/more", (c) => c.text(""));\n',
      );
      git("add", "-A");
      git("commit", "-q", "-m", "more");
      const head = git("rev-parse", "HEAD");
      // The working tree renames the users routes, so the web repository's calls of them match nothing at the head.
      const app = fs.readFileSync(path.join(root, APP_FILE), "utf8");
      write(APP_FILE, app.replaceAll('"/users', '"/people'));
      write(SPACED, "export const nothing = 1;\n");
      const paths = resolvePaths(root, process.env);
      await indexRepo(paths, { layer: "main" });
      const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
      try {
        const base = await baseServesRecords(store, paths, {
          base: head,
          head: "working-tree",
          mergeBase: head,
          files: [
            { status: "M", path: APP_FILE },
            { status: "M", path: SPACED },
          ],
          changes: [],
          importChanges: [],
        });
        expect(keys(base)).toEqual(
          expect.arrayContaining(["serves GET api/more", "serves GET api/users/{}"]),
        );
        expect(
          store.db.prepare("SELECT id FROM files WHERE layer = 'working' AND repo = 'web'").all(),
        ).toEqual([]);
      } finally {
        store.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });
});
