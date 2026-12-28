import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../paths/index.js";
import {
  basePassBudget,
  buildCrossRepoOfHead,
  CROSS_REPO_ACTION_PASS_MAX_MS,
  CROSS_REPO_ACTION_RESERVE_MS,
  CROSS_REPO_BASE_MIN_MS,
  runBasePass,
} from "./crossRepo.js";
import {
  CROSS_REPO_ACTION_MAX_TOUCHED,
  findCliBundle,
  type PassResult,
  type PassRunner,
  readPassInput,
  spawnPassRunner,
} from "./crossRepoPass.js";

// The base pass of the Action's lookup (`buildCrossRepoOfHead` with a `bound`): it runs in a child that is killed at
// its limit, and is skipped when the change is too large or the head index used too much of the limit. In every
// such case the head's keys are still answered (`records`, `alsoChanged`), with `skipped` saying why.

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
let tmp: string;
beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-bound-"));
  // The branch renames GET /posts/:id, so one route is removed and the base pass has something to find.
  fx = await materializeUploadFixture("pnpm-turbo", {
    dirName: "pnpm-turbo",
    origin: "https://github.com/fixture/pnpm-turbo.git",
    branch: "feat/articles",
    edit: { file: "apps/api/src/app.ts", from: 'app.get("/posts/:id"', to: 'app.get("/articles/:id"' },
  });
  fx.git(["checkout", "-q", "feat/articles"]);
}, 60_000);
afterAll(async () => {
  fs.rmSync(tmp, { recursive: true, force: true });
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
const paths = () => resolvePaths(fx.dir, process.env);
const cli = findCliBundle(import.meta.url);

/** A stub bundle that reads its input, leaves a scratch file and a grandchild in its process group, then hangs. */
function hangingBundle(pidFile: string): string {
  const stub = path.join(tmp, "hang.cjs");
  fs.writeFileSync(
    stub,
    `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const Database = require(${JSON.stringify(createRequire(import.meta.url).resolve("better-sqlite3"))});
let t = "";
process.stdin.on("data", (d) => (t += d));
process.stdin.on("end", () => {
  const i = JSON.parse(t);
  fs.writeFileSync(i.scratchPath, "x");
  const db = new Database(path.join(i.store.dataDir, "codeplumb.db"));
  db.exec("BEGIN IMMEDIATE; DELETE FROM files");
  const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));
  setInterval(() => {}, 1000);
});
`,
  );
  return stub;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("buildCrossRepoOfHead with a bounded base pass", () => {
  it("kills a base pass that never finishes, with its process group, and answers the head keys with `slow`", async () => {
    const pidFile = path.join(tmp, "grandchild.pid");
    const pass = spawnPassRunner({
      cli: hangingBundle(pidFile),
      root: fx.dir,
      env: process.env,
      group: true,
    });
    const started = performance.now();
    const out = await buildCrossRepoOfHead(paths(), input(), {
      pass,
      limitMs: 180_000,
      startedAt: started,
      // the least pass time the lookup starts a child for (1.5 s): the hang is cut there
      guards: { passMaxMs: 1500 },
    });
    expect(out.skipped).toBe("slow");
    expect(out.base).toBeNull();
    expect(out.served).toBeNull();
    // the head's own keys are all there
    expect(out.records.length).toBeGreaterThan(0);
    expect(out.changed.size).toBeGreaterThan(0);
    // the stub had started a grandchild in the child's group; the kill took it too
    const grand = Number(fs.readFileSync(pidFile, "utf8"));
    expect(grand).toBeGreaterThan(0);
    for (let i = 0; i < 40 && alive(grand); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(grand)).toBe(false);
  }, 60_000);

  it("a hanging child is cut at its own share of the limit, well before the limit", async () => {
    const pass: PassRunner = vi.fn(async (_input, timeoutMs) => {
      // a pass that never finishes, stopped by its own runner at the time it was given
      await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 1600)));
      return null;
    });
    const started = performance.now();
    const out = await buildCrossRepoOfHead(paths(), input(), {
      pass,
      limitMs: 180_000,
      startedAt: started,
      guards: { passMaxMs: 1500 },
    });
    expect(pass).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pass).mock.calls[0]?.[1]).toBe(1500);
    expect(out.skipped).toBe("slow");
    expect(performance.now() - started).toBeLessThan(180_000 - 30_000);
  }, 60_000);

  // The fixture has routes in files outside the diff, which a change could move: no answer leaves them unchecked.
  it("a pass that answers nothing at once leaves the moved routes unchecked, as `unread`", async () => {
    const out = await buildCrossRepoOfHead(paths(), input(), {
      pass: async () => null,
      limitMs: 180_000,
      startedAt: performance.now(),
    });
    expect(out).toMatchObject({ skipped: "unread", unchecked: true });
    expect(out.base).toBeNull();
    expect(out.records.length).toBeGreaterThan(0);
  });

  it("skips a pull request with more modified and deleted files than the limit, as `many`", async () => {
    const pass = vi.fn<PassRunner>(async () => ({ records: [], served: [], base: [], alsoChanged: [] }));
    const bound = { pass, limitMs: 180_000, startedAt: performance.now() };
    const over = await buildCrossRepoOfHead(paths(), input(), { ...bound, guards: { maxTouched: 0 } });
    expect(pass).not.toHaveBeenCalled();
    expect(over.skipped).toBe("many");
    // exactly the limit is accepted
    const edge = await buildCrossRepoOfHead(paths(), input(), { ...bound, guards: { maxTouched: 1 } });
    expect(pass).toHaveBeenCalledTimes(1);
    expect(edge.skipped).toBeUndefined();
    expect(CROSS_REPO_ACTION_MAX_TOUCHED).toBe(2000);
  });

  it("writes the base into the head store itself: no copy, and the base of the unbounded pass", async () => {
    const own = await buildCrossRepoOfHead(paths(), input());
    const prepare = vi.spyOn(Database.prototype, "prepare");
    let databases: string[] = [];
    const inProcess: PassRunner = async (i) => {
      const dataDir = i.store?.dataDir ?? "";
      const result = await runBasePass(
        {
          ...paths(),
          root: i.store?.root ?? "",
          repo: i.store?.repo ?? "",
          dataDir,
          dbPath: path.join(dataDir, "codeplumb.db"),
        },
        i,
      );
      databases = fs.readdirSync(dataDir).filter((f) => f.endsWith(".db"));
      return result;
    };
    const bounded = await buildCrossRepoOfHead(paths(), input(), {
      pass: inProcess,
      limitMs: 180_000,
      startedAt: performance.now(),
    });
    const sql = prepare.mock.calls.map(([q]) => String(q));
    prepare.mockRestore();
    expect(sql.filter((q) => q.includes("VACUUM"))).toEqual([]);
    expect(databases).toContain("codeplumb.db");
    expect(databases.filter((f) => f.startsWith("crossrepo-"))).toEqual([]);
    expect(own.base?.length).toBeGreaterThan(0);
    expect(bounded.base).toEqual(own.base);
  }, 60_000);

  it("the budget is the time left after the reserve, at most the cap, and under the minimum it does not start", async () => {
    const limitMs = 180_000;
    expect(basePassBudget({ limitMs, usedMs: 120_000 })).toBe(30_000);
    expect(basePassBudget({ limitMs, usedMs: 10_000 })).toBe(CROSS_REPO_ACTION_PASS_MAX_MS);
    expect(
      basePassBudget({ limitMs, usedMs: limitMs - CROSS_REPO_ACTION_RESERVE_MS - CROSS_REPO_BASE_MIN_MS }),
    ).toBe(CROSS_REPO_BASE_MIN_MS);
    expect(
      basePassBudget({
        limitMs,
        usedMs: limitMs - CROSS_REPO_ACTION_RESERVE_MS - CROSS_REPO_BASE_MIN_MS + 1,
      }),
    ).toBeLessThan(CROSS_REPO_BASE_MIN_MS);
    // through the lookup: 150 s used of 180 s leaves nothing after the 30 s reserve
    const pass = vi.fn<PassRunner>(async () => null);
    let clock = 0;
    const out = await buildCrossRepoOfHead(paths(), input(), {
      pass,
      limitMs,
      startedAt: 0,
      now: () => clock + 150_000,
    });
    expect(pass).not.toHaveBeenCalled();
    expect(out.skipped).toBe("slow");
    expect(out.records.length).toBeGreaterThan(0);
    // 120 s used: the child starts with 30 s
    clock = -30_000;
    await buildCrossRepoOfHead(paths(), input(), { pass, limitMs, startedAt: 0, now: () => clock + 150_000 });
    expect(vi.mocked(pass).mock.calls[0]?.[1]).toBe(30_000);
  });

  it("sends the child only the modified and deleted files, and the store to work on", async () => {
    const added = await materializeUploadFixture("pnpm-turbo", {
      dirName: "pnpm-turbo",
      origin: "https://github.com/fixture/pnpm-turbo.git",
      branch: "feat/added",
      edit: { file: "apps/api/src/app.ts", from: 'app.get("/posts/:id"', to: 'app.get("/articles/:id"' },
    });
    try {
      added.git(["checkout", "-q", "feat/added"]);
      fs.writeFileSync(path.join(added.dir, "apps/api/src/extra.ts"), "export const extra = 1;\n");
      added.git(["add", "-A"]);
      added.git(["commit", "-q", "-m", "add"]);
      const pass = vi.fn<PassRunner>(async () => null);
      await buildCrossRepoOfHead(
        resolvePaths(added.dir, process.env),
        {
          ...input(),
          base: added.git(["rev-parse", "main"]).trim(),
          head: added.git(["rev-parse", "HEAD"]).trim(),
          head_ref: "feat/added",
        },
        { pass, limitMs: 180_000, startedAt: performance.now() },
      );
      const sent = vi.mocked(pass).mock.calls[0]?.[0];
      expect(sent?.files).toEqual([{ path: "apps/api/src/app.ts", status: "M" }]);
      expect(sent?.store?.dataDir).toBeTruthy();
    } finally {
      await added.cleanup();
    }
  }, 60_000);

  it("says a removed route is possible (`unchecked`) for a modified or deleted source file while a route could have gone or moved", async () => {
    const skip = () => ({
      pass: vi.fn<PassRunner>(async () => null),
      limitMs: 10_000,
      startedAt: performance.now(),
    });
    // limit 10 s: no time after the reserve, so the pass is skipped as slow
    const route = await buildCrossRepoOfHead(paths(), input(), skip());
    expect(route.skipped).toBe("slow");
    expect(route.unchecked).toBe(true);
    const onBranch = async (
      branch: string,
      change: (dir: string) => void,
    ): Promise<Awaited<ReturnType<typeof buildCrossRepoOfHead>>> => {
      const other = await materializeUploadFixture("pnpm-turbo", {
        dirName: "pnpm-turbo",
        origin: "https://github.com/fixture/pnpm-turbo.git",
      });
      try {
        other.git(["checkout", "-q", "-b", branch]);
        change(other.dir);
        other.git(["add", "-A"]);
        other.git(["commit", "-q", "-m", branch]);
        return await buildCrossRepoOfHead(
          resolvePaths(other.dir, process.env),
          {
            ...input(),
            base: other.git(["rev-parse", "main"]).trim(),
            head: other.git(["rev-parse", "HEAD"]).trim(),
            head_ref: branch,
          },
          skip(),
        );
      } finally {
        await other.cleanup();
      }
    };
    // a modified file that serves no route at the head: unchecked still, for the routes it may move in other files
    const quiet = await onBranch("feat/quiet", (dir) => {
      const file = path.join(dir, "packages/utils/src/slug.ts");
      fs.writeFileSync(file, `// edited\n${fs.readFileSync(file, "utf8")}`);
    });
    expect(quiet.skipped).toBe("slow");
    expect(quiet.unchecked).toBe(true);
    // a deleted indexed source file
    const deleted = await onBranch("feat/del", (dir) =>
      fs.rmSync(path.join(dir, "packages/utils/src/time.ts")),
    );
    expect(deleted.skipped).toBe("slow");
    expect(deleted.unchecked).toBe(true);
  }, 120_000);

  it.skipIf(cli === undefined)(
    "a pass that finishes in time gives what the unbounded pass gives",
    async () => {
      const own = await buildCrossRepoOfHead(paths(), input());
      const bounded = await buildCrossRepoOfHead(paths(), input(), {
        pass: spawnPassRunner({ cli: cli as string, root: fx.dir, env: process.env, group: true }),
        limitMs: 180_000,
        startedAt: performance.now(),
      });
      expect(bounded.skipped).toBeUndefined();
      expect(own.base?.length).toBeGreaterThan(0);
      const key = (r: PassResult["base"]): string[] =>
        r.map((x) => `${x.side} ${x.method} ${x.segs.join("/")}`).sort();
      expect(key(bounded.base ?? [])).toEqual(key(own.base ?? []));
      expect(key(bounded.served ?? [])).toEqual(key(own.served ?? []));
      expect(bounded.records).toEqual(own.records);
      expect(bounded.alsoChanged).toEqual(own.alsoChanged);
    },
    60_000,
  );
});

describe("the pass child of the Action's lookup", () => {
  it("is given up to 2,000 modified and deleted files with a store, and 200 without", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-limit-"));
    try {
      const data = path.join(base, "data");
      fs.mkdirSync(data);
      const files = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ path: `src/f${i}.ts`, status: "M" }));
      const body = (n: number, store: boolean) =>
        JSON.stringify({
          mergeBase: "a".repeat(40),
          files: files(n),
          scratchPath: path.join(data, "crossrepo-1-1.db"),
          ...(store ? { store: { dataDir: data, repo: "r", root: base } } : {}),
        });
      expect(readPassInput(body(2000, true), path.join(base, "mine"), base)?.files).toHaveLength(2000);
      expect(readPassInput(body(2001, true), path.join(base, "mine"), base)).toBeNull();
      expect(readPassInput(body(200, false), data, base)?.files).toHaveLength(200);
      expect(readPassInput(body(201, false), data, base)).toBeNull();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("runs its signal handlers before the ones registered earlier, and removes them after the pass", async () => {
    const out = path.join(tmp, "listeners.json");
    const stub = path.join(tmp, "hang-order.cjs");
    fs.writeFileSync(stub, "process.stdin.on('data',()=>{});setInterval(()=>{},1000);");
    const driver = path.join(tmp, "driver-order.mjs");
    const core = path.resolve(import.meta.dirname, "../../dist/team/crossRepoPass.js");
    fs.writeFileSync(
      driver,
      `import fs from "node:fs";
import { spawnPassRunner } from ${JSON.stringify(core)};
// the head store's handler: registered first, and slow
process.on("SIGTERM", function headStoreCleanup() {});
process.on("SIGINT", function headStoreCleanup() {});
const names = (sig) => process.listeners(sig).map((f) => f.name);
const seen = [];
const run = spawnPassRunner({ cli: ${JSON.stringify(stub)}, root: process.cwd(), env: process.env, group: true });
setTimeout(() => seen.push({ SIGTERM: names("SIGTERM"), SIGINT: names("SIGINT"), exit: process.listenerCount("exit") }), 300);
const before = process.listenerCount("exit");
await run({ mergeBase: "a".repeat(40), files: [], changed: [], scratchPath: ${JSON.stringify(path.join(tmp, "crossrepo-8-8.db"))} }, 1000);
seen.push({ SIGTERM: names("SIGTERM"), SIGINT: names("SIGINT"), exit: process.listenerCount("exit") - before });
fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(seen));
process.exit(0);
`,
    );
    const done = spawn(process.execPath, [driver], { cwd: tmp, stdio: "ignore" });
    await new Promise((r) => done.once("exit", r));
    const [during, after] = JSON.parse(fs.readFileSync(out, "utf8")) as {
      SIGTERM: string[];
      SIGINT: string[];
    }[];
    expect(during?.SIGTERM).toEqual(["onSignal", "headStoreCleanup"]);
    expect(during?.SIGINT).toEqual(["onSignal", "headStoreCleanup"]);
    expect(after?.SIGTERM).toEqual(["headStoreCleanup"]);
    expect(after?.SIGINT).toEqual(["headStoreCleanup"]);
  }, 30_000);

  // The Action stops the CLI by its process group; the pass child leads its own, so the CLI has to take it down itself.
  // The driver is a small program that runs the built runner (`tsc -b` first) as the CLI does.
  describe.each(["SIGTERM", "SIGINT"] as const)("when the CLI gets %s while the child hangs", (signal) => {
    it("leaves no process of the child or its helpers", async () => {
      const pidFile = path.join(tmp, `pids-${signal}.json`);
      const stub = path.join(tmp, `hang-${signal}.cjs`);
      fs.writeFileSync(
        stub,
        `const { spawn } = require("node:child_process");
const fs = require("node:fs");
process.stdin.on("data", () => {});
process.stdin.on("end", () => {
  const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, grand.pid]));
  setInterval(() => {}, 1000);
});
`,
      );
      const driver = path.join(tmp, `driver-${signal}.mjs`);
      const core = path.resolve(import.meta.dirname, "../../dist/team/crossRepoPass.js");
      fs.writeFileSync(
        driver,
        `import { spawnPassRunner } from ${JSON.stringify(core)};
const run = spawnPassRunner({ cli: ${JSON.stringify(stub)}, root: process.cwd(), env: process.env, group: true });
await run({ mergeBase: "a".repeat(40), files: [], changed: [], scratchPath: ${JSON.stringify(path.join(tmp, "crossrepo-9-9.db"))} }, 120000);
`,
      );
      // led by its own group, as the Action's exec starts the CLI
      const cli = spawn(process.execPath, [driver], { cwd: tmp, detached: true, stdio: "ignore" });
      let pids: number[] = [];
      for (let i = 0; i < 100 && pids.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
        try {
          pids = JSON.parse(fs.readFileSync(pidFile, "utf8")) as number[];
        } catch {
          pids = [];
        }
      }
      expect(pids).toHaveLength(2);
      expect(pids.every(alive)).toBe(true);
      // SIGTERM as the Action sends it (to the group of the CLI); SIGINT as Ctrl-C reaches the CLI alone
      if (signal === "SIGTERM") process.kill(-(cli.pid as number), "SIGTERM");
      else process.kill(cli.pid as number, "SIGINT");
      for (let i = 0; i < 60 && (alive(cli.pid as number) || pids.some(alive)); i++)
        await new Promise((r) => setTimeout(r, 50));
      expect(alive(cli.pid as number)).toBe(false);
      expect(pids.map(alive)).toEqual([false, false]);
    }, 30_000);
  });
});
