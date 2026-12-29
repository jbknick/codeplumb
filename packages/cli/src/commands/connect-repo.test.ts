import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { indexRepo, resolvePaths } from "@codeplumb/core";
import { afterEach, describe, expect, it } from "vitest";
import { connectRepos, formatConnectRepo } from "./connect-repo.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-connect-repo-"));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string, files: Record<string, string> = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd: dir });
  return fs.realpathSync(dir);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("connectRepos", () => {
  it("writes and merges codeplumb-workspace.json, respects dry-run, and reports init status", async () => {
    const base = makeTempDir();
    const home = makeTempDir();
    const env = { ...process.env, HOME: home, XDG_DATA_HOME: path.join(home, "data") };
    const wsFile = path.join(base, "codeplumb-workspace.json");
    const api = initGitRepo(path.join(base, "api"), {
      "package.json": '{"name":"api"}',
      "src/index.ts": "export const ok = true;\n",
    });
    const web = initGitRepo(path.join(base, "web"), {
      "package.json": '{"name":"web"}',
      "src/client.ts": 'fetch("/api/health");\n',
    });

    await indexRepo(resolvePaths(api, env), { layer: "main" });

    const dry = connectRepos([api], { workspace: wsFile, dryRun: true, cwd: base, env });
    expect(dry.dry_run).toBe(true);
    expect(dry.wrote).toBe(false);
    expect(fs.existsSync(wsFile)).toBe(false);
    expect(dry.repos[0]?.initialized).toBe(true);
    expect(formatConnectRepo(dry)).toContain("Would write");

    const first = connectRepos([api], { workspace: wsFile, cwd: base, env });
    expect(first.wrote).toBe(true);
    expect(fs.existsSync(wsFile)).toBe(true);

    const merged = connectRepos([web], { workspace: wsFile, cwd: base, env });
    expect(merged.repos.map((r) => r.name)).toEqual(["api", "web"]);
    expect(merged.repos.find((r) => r.name === "api")?.initialized).toBe(true);
    expect(merged.repos.find((r) => r.name === "web")?.initialized).toBe(false);
    expect(formatConnectRepo(merged)).toContain("not initialized");

    const saved = JSON.parse(fs.readFileSync(wsFile, "utf8")) as { repos: { path: string }[] };
    expect(saved.repos).toEqual([{ path: "./api" }, { path: "./web" }]);
  });

  it("rejects URLs, non-git directories, and empty invocations without an existing workspace file", () => {
    const base = makeTempDir();
    const nonGit = path.join(base, "plain");
    fs.mkdirSync(nonGit);
    const wsFile = path.join(base, "codeplumb-workspace.json");

    expect(() => connectRepos(["https://github.com/acme/api.git"], { workspace: wsFile, cwd: base })).toThrow(
      /not a URL/,
    );
    expect(() => connectRepos([nonGit], { workspace: wsFile, cwd: base })).toThrow(/not the root of a git/);
    expect(() => connectRepos([], { workspace: wsFile, cwd: base })).toThrow(/no repositories/);
  });
});
