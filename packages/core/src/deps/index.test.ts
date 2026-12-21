import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { errorModeReply } from "./error-server.js";
import {
  DepsInstallError,
  type DepsOptions,
  depsKey,
  depsLayout,
  depsState,
  ensureDeps,
  linkDeps,
  lockIsLive,
  nodeVersionProblem,
  pruneDeps,
  tryLock,
  usesDepsInstall,
} from "./index.js";

let tmp: string;
let pluginRoot: string;
let dataBase: string;
let npmRuns: string[];

function writeSet(set: "core" | "embed", lock: string): void {
  const dir = path.join(pluginRoot, "deps", set);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), `{"name":"${set}"}\n`);
  fs.writeFileSync(path.join(dir, "package-lock.json"), lock);
}

/** A fake `npm ci`: records the dir and leaves one package behind. */
const fakeNpm = async (dir: string): Promise<void> => {
  npmRuns.push(dir);
  fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
};

function opts(extra: Partial<DepsOptions> = {}): DepsOptions {
  return { pluginRoot, dataBase, abi: "147", runNpm: fakeNpm, pollMs: 10, ...extra };
}

/** A pid that is not running. */
function deadPid(): number {
  for (let pid = 4_000_000; ; pid++) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return pid;
    }
  }
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-deps-")));
  pluginRoot = path.join(tmp, ".claude/plugins/cache/x/codeplumb/0.0.0");
  dataBase = path.join(tmp, "data");
  fs.mkdirSync(path.join(pluginRoot, "dist"), { recursive: true });
  writeSet("core", '{"lockfileVersion":3,"core":1}\n');
  writeSet("embed", '{"lockfileVersion":3,"embed":1}\n');
  npmRuns = [];
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("depsKey", () => {
  test("is <set>-<abi>-<12 hex of sha256(lockfile)> and changes with the lockfile and the ABI", () => {
    const k = depsKey("core", "abc", "147");
    expect(k).toBe("core-147-ba7816bf8f01");
    expect(depsKey("core", "abd", "147")).not.toBe(k);
    expect(depsKey("core", "abc", "141")).toBe("core-141-ba7816bf8f01");
    expect(depsLayout("embed", opts()).dir).toMatch(/\/data\/deps\/embed-147-[0-9a-f]{12}$/);
  });

  test("an installed cache path installs its own deps; a clone that resolves them does not", () => {
    expect(usesDepsInstall(pluginRoot)).toBe(true);
    const clone = path.resolve(import.meta.dirname, "../../../../plugin");
    expect(usesDepsInstall(clone)).toBe(false);
    expect(usesDepsInstall(path.join(tmp, "plain"))).toBe(true);
  });

  test("nodeVersionProblem accepts Node 22.14 and newer", () => {
    for (const ok of ["22.14.0", "22.24.0", "24.1.0", "26.13.0", "27.0.0"])
      expect(nodeVersionProblem(ok)).toBeUndefined();
    expect(nodeVersionProblem("22.13.1")).toBe(
      "CodePlumb needs Node 22.14 or newer (this is Node 22.13.1); install it and run again",
    );
    expect(nodeVersionProblem("20.19.0")).toBe(
      "CodePlumb needs Node 22.14 or newer (this is Node 20.19.0); install it and run again",
    );
  });
});

describe("ensureDeps", () => {
  test("installs once, links the plugin's node_modules, and does not reinstall", async () => {
    const layout = await ensureDeps("core", opts());
    expect(npmRuns).toEqual([layout.dir]);
    expect(fs.readFileSync(path.join(layout.dir, "package-lock.json"), "utf8")).toContain('"core":1');
    expect(fs.readlinkSync(path.join(pluginRoot, "node_modules"))).toBe(
      path.join(layout.dir, "node_modules"),
    );
    expect(fs.existsSync(path.join(pluginRoot, "node_modules", "pkg"))).toBe(true);
    expect(fs.existsSync(layout.lockPath)).toBe(false);
    await ensureDeps("core", opts());
    expect(npmRuns).toHaveLength(1);
    expect(fs.existsSync(depsLayout("embed", opts()).dir)).toBe(false);
  });

  test("the embed set links at dist/node_modules, beside the core link", async () => {
    const layout = await ensureDeps("embed", opts());
    expect(fs.readlinkSync(path.join(pluginRoot, "dist", "node_modules"))).toBe(
      path.join(layout.dir, "node_modules"),
    );
    expect(fs.existsSync(path.join(pluginRoot, "node_modules"))).toBe(false);
  });

  test("a changed lockfile installs a fresh dir and prunes the old one", async () => {
    const old = await ensureDeps("core", opts());
    writeSet("core", '{"lockfileVersion":3,"core":2}\n');
    const fresh = await ensureDeps("core", opts());
    expect(fresh.key).not.toBe(old.key);
    expect(npmRuns).toEqual([old.dir, fresh.dir]);
    expect(fs.existsSync(old.dir)).toBe(false);
    expect(fs.readlinkSync(path.join(pluginRoot, "node_modules"))).toBe(path.join(fresh.dir, "node_modules"));
  });

  test("a partial install (no marker) is redone", async () => {
    const layout = depsLayout("core", opts());
    fs.mkdirSync(path.join(layout.dir, "node_modules", "half"), { recursive: true });
    expect(depsState(layout)).toBe("missing");
    await ensureDeps("core", opts());
    expect(npmRuns).toHaveLength(1);
    expect(fs.existsSync(path.join(layout.dir, "node_modules", "half"))).toBe(false);
    expect(depsState(layout)).toBe("ready");
  });

  test("npm failing throws DepsInstallError naming the log, leaves no marker and releases the lock", async () => {
    const failing = opts({
      runNpm: async (_dir, fd) => {
        fs.writeSync(fd, "gyp ERR! boom\n");
        throw new Error("npm ci exited with code 1");
      },
    });
    const err = await ensureDeps("core", failing).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DepsInstallError);
    const logPath = path.join(dataBase, "logs", "deps.log");
    expect((err as DepsInstallError).logPath).toBe(logPath);
    expect((err as Error).message).toContain(logPath);
    expect(fs.readFileSync(logPath, "utf8")).toContain("gyp ERR! boom");
    const layout = depsLayout("core", failing);
    expect(depsState(layout)).toBe("missing");
    expect(fs.existsSync(layout.lockPath)).toBe(false);
  });

  test("waits for another process's live lock and uses its install without running npm", async () => {
    const layout = depsLayout("core", opts());
    fs.mkdirSync(path.dirname(layout.lockPath), { recursive: true });
    fs.writeFileSync(layout.lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
    expect(depsState(layout)).toBe("installing");
    const lines: string[] = [];
    const pending = ensureDeps("core", opts({ onProgress: (l) => lines.push(l) }));
    await new Promise((r) => setTimeout(r, 50));
    fs.mkdirSync(path.join(layout.dir, "node_modules"), { recursive: true });
    fs.writeFileSync(layout.marker, "{}\n");
    fs.rmSync(layout.lockPath);
    await pending;
    expect(npmRuns).toEqual([]);
    expect(lines).toEqual(["CodePlumb: waiting for the dependency install another process started"]);
  });

  test("gives up waiting after waitMs", async () => {
    const layout = depsLayout("core", opts());
    fs.mkdirSync(path.dirname(layout.lockPath), { recursive: true });
    fs.writeFileSync(layout.lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
    await expect(ensureDeps("core", opts({ waitMs: 30 }))).rejects.toBeInstanceOf(DepsInstallError);
  });
});

describe("locking", () => {
  test("O_EXCL: a second taker fails while the lock is live", () => {
    const lockPath = path.join(tmp, "l", "k.lock");
    expect(tryLock(lockPath)).toBe(true);
    expect(tryLock(lockPath)).toBe(false);
    expect(lockIsLive(lockPath)).toBe(true);
  });

  test("a lock whose pid is gone is taken over", () => {
    const lockPath = path.join(tmp, "k.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), at: Date.now() }));
    expect(lockIsLive(lockPath)).toBe(false);
    expect(tryLock(lockPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid).toBe(process.pid);
  });

  test("a lock older than the stale timeout is taken over even with a live pid", () => {
    const lockPath = path.join(tmp, "k.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: 0 }));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);
    expect(tryLock(lockPath, 120_000)).toBe(false);
    expect(tryLock(lockPath, 30_000)).toBe(true);
  });

  test("a stale lock left by a crashed install does not block ensureDeps", async () => {
    const layout = depsLayout("core", opts());
    fs.mkdirSync(path.dirname(layout.lockPath), { recursive: true });
    fs.writeFileSync(layout.lockPath, JSON.stringify({ pid: deadPid(), at: Date.now() }));
    await ensureDeps("core", opts());
    expect(npmRuns).toHaveLength(1);
  });
});

describe("linkDeps", () => {
  test("repairs a link that points elsewhere or nowhere, and keeps a right one", async () => {
    const layout = await ensureDeps("core", opts());
    const link = path.join(pluginRoot, "node_modules");
    const target = path.join(layout.dir, "node_modules");
    expect(linkDeps(layout)).toBe(false);
    fs.rmSync(link);
    fs.symlinkSync(path.join(tmp, "elsewhere"), link);
    expect(linkDeps(layout)).toBe(true);
    expect(fs.readlinkSync(link)).toBe(target);
    fs.rmSync(link);
    expect(linkDeps(layout)).toBe(true);
    expect(fs.readlinkSync(link)).toBe(target);
    expect(fs.readdirSync(pluginRoot).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });

  test("refuses to replace a real directory", () => {
    const layout = depsLayout("core", opts());
    fs.mkdirSync(path.join(pluginRoot, "node_modules"));
    expect(() => linkDeps(layout)).toThrow(/is a directory/);
  });
});

describe("pruneDeps", () => {
  test("removes dirs and locks of old keys, keeps current keys, unknown names and a dir under a live lock", () => {
    const root = path.join(dataBase, "deps");
    const current = depsLayout("core", opts()).key;
    const embedCurrent = depsLayout("embed", opts()).key;
    for (const name of [
      current,
      embedCurrent,
      "core-147-000000000000",
      "embed-141-111111111111",
      "core-147-222222222222",
      "other",
    ])
      fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(
      path.join(root, "core-147-000000000000.lock"),
      JSON.stringify({ pid: deadPid(), at: 0 }),
    );
    fs.writeFileSync(
      path.join(root, "core-147-222222222222.lock"),
      JSON.stringify({ pid: process.pid, at: Date.now() }),
    );
    expect(pruneDeps(opts())).toEqual([
      "core-147-000000000000",
      "core-147-000000000000.lock",
      "embed-141-111111111111",
    ]);
    expect(fs.readdirSync(root).sort()).toEqual(
      [current, "core-147-222222222222", "core-147-222222222222.lock", embedCurrent, "other"].sort(),
    );
  });
});

describe("errorModeReply", () => {
  const msg = "CodePlumb: installing dependencies failed (npm ci exited with code 1); see /d/logs/deps.log";
  test("answers initialize, lists no tools and answers every tool call with the error line", () => {
    const init = errorModeReply(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      msg,
      "0.0.0",
    ) as { result: { protocolVersion: string; instructions: string } };
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.instructions).toBe(msg);
    expect(errorModeReply({ id: 2, method: "tools/list" }, msg, "0.0.0")).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { tools: [] },
    });
    expect(errorModeReply({ id: 3, method: "tools/call" }, msg, "0.0.0")).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { content: [{ type: "text", text: msg }], isError: true },
    });
    expect(errorModeReply({ method: "notifications/initialized" }, msg, "0.0.0")).toBeUndefined();
  });
});
