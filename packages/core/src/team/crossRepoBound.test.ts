import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../paths/index.js";
import { buildCrossRepoOfHead } from "./crossRepo.js";
import { findCliBundle, type PassResult, type PassRunner, spawnPassRunner } from "./crossRepoPass.js";

// The base pass of the Action's lookup (`buildCrossRepoOfHead` with a `bound`): it runs in a child that is killed at
// its limit, and is skipped when the repository is too large or the head index used too much of the limit. In every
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
let t = "";
process.stdin.on("data", (d) => (t += d));
process.stdin.on("end", () => {
  const i = JSON.parse(t);
  fs.writeFileSync(i.scratchPath, "x");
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
    const started = Date.now();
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
    const started = Date.now();
    const out = await buildCrossRepoOfHead(paths(), input(), {
      pass,
      limitMs: 180_000,
      startedAt: started,
      guards: { passMaxMs: 1500 },
    });
    expect(pass).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pass).mock.calls[0]?.[1]).toBe(1500);
    expect(out.skipped).toBe("slow");
    expect(Date.now() - started).toBeLessThan(180_000 - 30_000);
  }, 60_000);

  it("a pass that answers nothing at once is a doubt, not a skip", async () => {
    const out = await buildCrossRepoOfHead(paths(), input(), {
      pass: async () => null,
      limitMs: 180_000,
      startedAt: Date.now(),
    });
    expect(out.skipped).toBeUndefined();
    expect(out.base).toBeNull();
    expect(out.records.length).toBeGreaterThan(0);
  });

  it("skips a repository over the size guard without starting the pass", async () => {
    for (const guards of [{ maxFiles: 1 }, { maxStoreBytes: 1 }]) {
      const pass = vi.fn<PassRunner>(async () => null);
      const out = await buildCrossRepoOfHead(paths(), input(), {
        pass,
        limitMs: 180_000,
        startedAt: Date.now(),
        guards,
      });
      expect(pass).not.toHaveBeenCalled();
      expect(out.skipped).toBe("large");
      expect(out.base).toBeNull();
      expect(out.records.length).toBeGreaterThan(0);
    }
  });

  it("skips the pass when the head index already used more than its share of the limit", async () => {
    const pass = vi.fn<PassRunner>(async () => null);
    const out = await buildCrossRepoOfHead(paths(), input(), {
      pass,
      limitMs: 100_000,
      startedAt: Date.now() - 60_000,
      now: () => Date.now(),
    });
    expect(pass).not.toHaveBeenCalled();
    expect(out.skipped).toBe("slow");
    expect(out.records.length).toBeGreaterThan(0);
    // too little time left for the child to be worth starting
    const tight = await buildCrossRepoOfHead(paths(), input(), {
      pass,
      limitMs: 100_000,
      startedAt: Date.now() - 49_000,
      guards: { reserveMs: 50_000 },
    });
    expect(pass).not.toHaveBeenCalled();
    expect(tight.skipped).toBe("slow");
  });

  it.skipIf(cli === undefined)(
    "a pass that finishes in time gives what the unbounded pass gives",
    async () => {
      const own = await buildCrossRepoOfHead(paths(), input());
      const bounded = await buildCrossRepoOfHead(paths(), input(), {
        pass: spawnPassRunner({ cli: cli as string, root: fx.dir, env: process.env, group: true }),
        limitMs: 180_000,
        startedAt: Date.now(),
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
