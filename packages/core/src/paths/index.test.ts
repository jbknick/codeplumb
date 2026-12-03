import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ensureDataDir, NotAGitRepoError, pluginDataFromRoot, repoName, resolvePaths } from "./index.js";

let tmp: string;
let repo: string;
let wt: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-paths-")));
  repo = path.join(tmp, "repo");
  wt = path.join(tmp, "wt");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "i");
  git(repo, "worktree", "add", "-q", wt, "-b", "other");
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("resolvePaths", () => {
  const env = { HOME: "/home/x" } as NodeJS.ProcessEnv;

  test("same path twice gives same dir; worktrees differ", () => {
    const a = resolvePaths(repo, env);
    const b = resolvePaths(repo, env);
    const c = resolvePaths(wt, env);
    expect(a).toEqual(b);
    expect(a.worktreeHash).toMatch(/^[0-9a-f]{16}$/);
    expect(c.dataDir).not.toBe(a.dataDir);
    expect(c.root).toBe(wt);
  });

  test("resolves from a subdirectory and via symlink", () => {
    const sub = path.join(repo, "sub");
    fs.mkdirSync(sub);
    const link = path.join(tmp, "link");
    fs.symlinkSync(repo, link);
    expect(resolvePaths(sub, env).root).toBe(repo);
    expect(resolvePaths(link, env).dataDir).toBe(resolvePaths(repo, env).dataDir);
  });

  test("default layout under ~/.codeplumb", () => {
    const p = resolvePaths(repo, env);
    expect(p.dataDir).toBe(`/home/x/.codeplumb/data/repos/${p.worktreeHash}`);
    expect(p.dbPath).toBe(path.join(p.dataDir, "codeplumb.db"));
    expect(p.overlayPath).toBe(path.join(p.dataDir, "overlay.db"));
    expect(p.configPath).toBe(path.join(p.dataDir, "config.json"));
    expect(p.catalogDir).toBe(path.join(p.dataDir, "catalog"));
    expect(p.logsDir).toBe(path.join(p.dataDir, "logs"));
    expect(p.globalConfigPath).toBe("/home/x/.codeplumb/config.json");
    expect(p.shimPath).toBe("/home/x/.codeplumb/bin/codeplumb");
  });

  test("CLAUDE_PLUGIN_DATA override wins", () => {
    const p = resolvePaths(repo, { ...env, CLAUDE_PLUGIN_DATA: "/plug" });
    expect(p.dataDir).toBe(`/plug/repos/${p.worktreeHash}`);
  });

  test("derives the plugin data dir from CLAUDE_PLUGIN_ROOT when CLAUDE_PLUGIN_DATA is missing", () => {
    const root = "/home/x/.claude/plugins/cache/codeplumb-dev/codeplumb/0.1.0";
    expect(pluginDataFromRoot(root)).toBe("/home/x/.claude/plugins/data/codeplumb-codeplumb-dev");
    expect(pluginDataFromRoot("/work/plugin")).toBeUndefined();
    const viaRoot = resolvePaths(repo, { ...env, CLAUDE_PLUGIN_ROOT: root });
    const viaData = resolvePaths(repo, {
      ...env,
      CLAUDE_PLUGIN_DATA: "/home/x/.claude/plugins/data/codeplumb-codeplumb-dev",
    });
    expect(viaRoot.dataDir).toBe(viaData.dataDir);
    expect(viaRoot.dataDir).toBe(
      `/home/x/.claude/plugins/data/codeplumb-codeplumb-dev/repos/${viaRoot.worktreeHash}`,
    );
    // an explicit CLAUDE_PLUGIN_DATA wins over the root
    expect(
      resolvePaths(repo, { ...env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: "/plug" }).dataDir,
    ).toBe(`/plug/repos/${viaRoot.worktreeHash}`);
  });

  test("with a plugin base nothing under ~/.codeplumb/data is used, even when an index exists there", () => {
    const home = path.join(tmp, "legacyhome");
    const root = path.join(tmp, ".claude/plugins/cache/codeplumb-dev/codeplumb/0.1.0");
    const mcpEnv = {
      HOME: home,
      CLAUDE_PLUGIN_DATA: path.join(tmp, ".claude/plugins/data/codeplumb-codeplumb-dev"),
    };
    const skillEnv = { HOME: home, CLAUDE_PLUGIN_ROOT: root };
    const hash = resolvePaths(repo, mcpEnv).worktreeHash;
    const old = path.join(home, ".codeplumb/data/repos", hash);
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "codeplumb.db"), "");
    const plugin = path.join(mcpEnv.CLAUDE_PLUGIN_DATA, "repos", hash);
    expect(resolvePaths(repo, mcpEnv).dataDir).toBe(plugin);
    expect(resolvePaths(repo, skillEnv).dataDir).toBe(plugin);
    // a terminal run with no plugin base still uses ~/.codeplumb/data
    expect(resolvePaths(repo, { HOME: home }).dataDir).toBe(old);
  });

  test("bin/codeplumb exports CLAUDE_PLUGIN_ROOT so a Bash-tool run resolves the plugin data dir", () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-bin-"));
    try {
      const root = path.join(bin, ".claude/plugins/cache/codeplumb-dev/codeplumb/0.1.0");
      fs.mkdirSync(path.join(root, "bin"), { recursive: true });
      fs.mkdirSync(path.join(root, "dist"), { recursive: true });
      fs.copyFileSync(
        path.resolve(__dirname, "../../../../plugin/bin/codeplumb"),
        path.join(root, "bin/codeplumb"),
      );
      fs.chmodSync(path.join(root, "bin/codeplumb"), 0o755);
      fs.writeFileSync(
        path.join(root, "dist/bootstrap.js"),
        "console.log(process.env.CLAUDE_PLUGIN_ROOT, process.env.CLAUDE_PLUGIN_DATA ?? '')",
      );
      const clean = { PATH: process.env.PATH ?? "" };
      const run = (extra: Record<string, string>) =>
        spawnSync(path.join(root, "bin/codeplumb"), [], {
          env: { ...clean, ...extra },
          encoding: "utf8",
        }).stdout.trim();
      expect(run({})).toBe(fs.realpathSync(root));
      expect(run({ CLAUDE_PLUGIN_ROOT: "/elsewhere", CLAUDE_PLUGIN_DATA: "/d" })).toBe("/elsewhere /d");
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  test("throws NotAGitRepoError outside a repo", () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-nogit-"));
    try {
      expect(() => resolvePaths(plain, env)).toThrow(NotAGitRepoError);
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("ensureDataDir", () => {
  test("creates dirs with mode 0700", () => {
    const p = resolvePaths(repo, { CLAUDE_PLUGIN_DATA: path.join(tmp, "data") });
    ensureDataDir(p);
    ensureDataDir(p);
    for (const d of [p.dataDir, p.catalogDir, p.logsDir]) {
      expect(fs.statSync(d).mode & 0o777).toBe(0o700);
    }
  });
});

describe("repoName", () => {
  const env = { HOME: "/home/x" } as NodeJS.ProcessEnv;
  let n = 0;
  const mk = (name: string, url?: string): string => {
    const dir = path.join(tmp, `${name}-${n++}`);
    fs.mkdirSync(dir);
    git(dir, "init", "-q");
    if (url !== undefined) git(dir, "remote", "add", "origin", url);
    return dir;
  };

  test.each([
    ["https://github.com/a/b.git", "a/b"],
    ["https://github.com/a/b", "a/b"],
    ["git@github.com:a/b.git", "a/b"],
    ["ssh://git@host/a/b", "a/b"],
    ["ssh://git@host:2222/a/b.git", "a/b"],
    ["https://github.com/a/b/", "a/b"],
    ["https://github.com/a/b.git/", "a/b"],
    ["https://host/group/sub/b.git", "sub/b"],
  ])("origin %s gives %s", (url, want) => {
    const dir = mk("remote", url);
    expect(repoName(dir)).toBe(want);
    expect(resolvePaths(dir, env).repo).toBe(want);
  });

  test("without an origin it is the basename of the worktree root", () => {
    const dir = mk("no-remote");
    expect(repoName(dir)).toBe(path.basename(dir));
    expect(resolvePaths(dir, env).repo).toBe(path.basename(dir));
  });

  test("a linked worktree of a repo with an origin gives the origin name", () => {
    const main = mk("with-origin", "https://github.com/example/shop.git");
    git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "i");
    const linked = path.join(main, ".claude", "worktrees", "x");
    git(main, "worktree", "add", "-q", linked, "-b", `wt-${n}`);
    expect(repoName(linked)).toBe("example/shop");
    expect(resolvePaths(linked, env).repo).toBe("example/shop");
  });

  test("never contains a local path, a colon or the worktree hash", () => {
    const dir = mk("colon", "weird:host:a/b:c.git");
    const p = resolvePaths(dir, env);
    expect(p.repo).not.toContain(":");
    expect(p.repo).not.toContain(tmp);
    expect(p.repo).not.toContain(p.worktreeHash);
  });
});
