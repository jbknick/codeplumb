/**
 * The `core.hooksPath` that `hooks install` replaced (#690): kept through a store rebuild, read back from the wrapper
 * scripts when an earlier rebuild dropped it, and reported as unknown (never "restored") when neither has it.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, resetStaleStore, resolvePaths, SCHEMA_VERSION } from "@codeplumb/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerHooks } from "../commands/hooks.js";
import { registerUninstall } from "../commands/uninstall.js";
import {
  installHooks,
  installHooksInWorkspace,
  uninstallHooks,
  uninstallHooksInWorkspace,
  wrapperScript,
} from "./install.js";
import { assertTempHome } from "./testkit.js";

const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeMultirepo } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeMultirepo: () => Promise<{
    root: string;
    repos: { web: string; api: string };
    cleanup(): Promise<void>;
  }>;
};

let tmp: string;
let repo: string;
let globalConfig: string;
let out: string[];

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "codeplumb-recover-")));
  const home = join(tmp, "home");
  repo = join(tmp, "repo");
  globalConfig = join(tmp, "gitconfig");
  mkdirSync(home);
  mkdirSync(repo);
  writeFileSync(globalConfig, "");
  vi.stubEnv("HOME", home);
  vi.stubEnv("CLAUDE_PLUGIN_DATA", join(tmp, "data"));
  vi.stubEnv("XDG_CONFIG_HOME", join(tmp, "xdg"));
  vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  assertTempHome();
  git(repo, "init", "-q");
  out = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    });
  }
});

afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
}
const local = (cwd: string = repo): string => git(cwd, "config", "--local", "--get", "core.hooksPath");
const paths = () => resolvePaths(repo);
const install = () => installHooks(paths(), { cliPath: join(tmp, "cli.js") });

/** What a rebuild by an earlier version left: a store without the saved value. */
function forget(dbPath: string): void {
  const store = openStore(dbPath);
  store.db.prepare("DELETE FROM meta WHERE key GLOB 'prev_hooks_path*'").run();
  store.close();
}

/** Scripts that no longer name the directory they chain to. */
function blank(dir: string): void {
  for (const f of readdirSync(dir)) writeFileSync(join(dir, f), "#!/bin/sh\nexit 0\n");
}

/** A newer version's first command: the store is stale, so it is removed and the kept rows wait in the carry file. */
function rebuild(): void {
  const store = openStore(paths().dbPath);
  store.setMeta("schema_version", String(SCHEMA_VERSION - 1));
  store.close();
  expect(resetStaleStore(paths()).reset).toBe(true);
  expect(existsSync(paths().dbPath)).toBe(false);
}

async function run(register: (p: Command) => void, ...args: string[]): Promise<void> {
  vi.spyOn(process, "cwd").mockReturnValue(repo);
  const program = new Command();
  register(program);
  await program.parseAsync(args, { from: "user" });
}

describe("the saved core.hooksPath (#690)", () => {
  it("is kept through a schema rebuild", () => {
    git(repo, "config", "core.hooksPath", ".husky");
    install();
    const store = openStore(paths().dbPath);
    store.setMeta("schema_version", String(SCHEMA_VERSION - 1));
    store.close();
    expect(resetStaleStore(paths()).reset).toBe(true);
    expect(install().warnings).toEqual([]);
    expect(uninstallHooks(paths()).warnings).toEqual([]);
    expect(local()).toBe(".husky");
  });

  // Both uninstall commands reset a stale store first and may be the first to open the new one.
  it.each(["~/hooks", "in-repo absolute"])("is restored as saved right after a rebuild: %s", (kind) => {
    const value = kind === "~/hooks" ? kind : join(repo, "hooks");
    git(repo, "config", "core.hooksPath", value);
    install();
    rebuild();
    expect(uninstallHooks(paths()).warnings).toEqual([]);
    expect(local()).toBe(value);
  });

  it("is restored right after a rebuild with the wrapper scripts gone", () => {
    git(repo, "config", "core.hooksPath", ".husky");
    const wrappers = install().dir;
    rebuild();
    rmSync(wrappers, { recursive: true });
    mkdirSync(wrappers);
    uninstallHooks(paths());
    expect(local()).toBe(".husky");
  });

  it("does not write an old global value into the local config right after a rebuild", () => {
    writeFileSync(globalConfig, "[core]\n\thooksPath = old-hooks\n");
    install();
    writeFileSync(globalConfig, "[core]\n\thooksPath = new-hooks\n");
    rebuild();
    uninstallHooks(paths());
    expect(local()).toBe("");
    expect(git(repo, "config", "--get", "core.hooksPath")).toBe("new-hooks");
  });

  it("stays in place, with the scripts, when git config cannot be written", () => {
    git(repo, "config", "core.hooksPath", ".husky");
    const wrappers = install().dir;
    const lock = join(repo, ".git/config.lock");
    writeFileSync(lock, "");
    expect(() => uninstallHooks(paths())).toThrow(/git config failed/);
    expect(local()).toBe(wrappers);
    expect(existsSync(join(wrappers, "pre-commit"))).toBe(true);
    rmSync(lock);
    uninstallHooks(paths());
    expect(local()).toBe(".husky");
  });

  it("is not taken from scripts that chain to their own directory", () => {
    git(repo, "config", "core.hooksPath", ".husky");
    const wrappers = install().dir;
    forget(paths().dbPath);
    for (const f of readdirSync(wrappers)) writeFileSync(join(wrappers, f), wrapperScript(f, wrappers));
    expect(() => install()).toThrow(/is unknown/);
    expect(() => uninstallHooks(paths())).toThrow(/is unknown/);
  });

  it("is read back from the wrapper scripts by install, and recorded", () => {
    git(repo, "config", "core.hooksPath", ".husky");
    const wrappers = install().dir;
    forget(paths().dbPath);
    expect(install().warnings).toEqual([
      expect.stringContaining("took .husky from the installed hook scripts"),
    ]);
    // Recorded: the uninstall does not need the scripts.
    blank(wrappers);
    uninstallHooks(paths());
    expect(local()).toBe(".husky");
  });

  it("is read back by uninstall, also a path outside the repo with a quote in it", () => {
    const outside = join(tmp, "it's hooks");
    mkdirSync(outside);
    git(repo, "config", "core.hooksPath", outside);
    install();
    forget(paths().dbPath);
    expect(uninstallHooks(paths()).restored).toEqual(["core.hooksPath"]);
    expect(local()).toBe(outside);
  });

  it("that came from the global config is not copied into the local one", () => {
    writeFileSync(globalConfig, "[core]\n\thooksPath = .shared-hooks\n");
    install();
    forget(paths().dbPath);
    uninstallHooks(paths());
    expect(local()).toBe("");
    expect(git(repo, "config", "--get", "core.hooksPath")).toBe(".shared-hooks");
  });

  it("when unknown, nothing is changed or reported as done, and the message says what to do", async () => {
    git(repo, "config", "core.hooksPath", ".husky");
    const wrappers = install().dir;
    forget(paths().dbPath);
    blank(wrappers);
    const how = /git config --local core\.hooksPath <path>/;
    expect(() => install()).toThrow(how);
    expect(() => uninstallHooks(paths())).toThrow(how);

    await run(registerHooks, "hooks", "uninstall");
    expect(process.exitCode).toBe(1);
    await run(registerUninstall, "uninstall");
    expect(process.exitCode).toBe(1);
    expect(out.join("")).toMatch(how);
    expect(out.join("")).not.toMatch(/Removed CodePlumb hooks|Uninstalled CodePlumb/);
    expect(local()).toBe(wrappers);
    expect(existsSync(paths().dbPath)).toBe(true);

    git(repo, "config", "core.hooksPath", ".husky");
    process.exitCode = 0;
    await run(registerUninstall, "uninstall");
    expect(process.exitCode).toBe(0);
    expect(local()).toBe(".husky");
  });

  it("is read back before a grown workspace removes the single-repo scripts", async () => {
    const mr = await materializeMultirepo();
    try {
      const { web } = mr.repos;
      const file = join(mr.root, "codeplumb-workspace.json");
      const both = readFileSync(file, "utf8");
      const parsed = JSON.parse(both) as { repos: { path: string }[] };
      writeFileSync(file, JSON.stringify({ repos: parsed.repos.filter((r) => r.path.includes("web")) }));
      git(web, "config", "core.hooksPath", ".husky");
      const opts = { cliPath: join(tmp, "cli.js") };
      installHooksInWorkspace(resolvePaths(web), opts);
      writeFileSync(file, both);
      const grown = resolvePaths(web);
      expect(grown.workspace.repos).toHaveLength(2);
      forget(grown.dbPath);
      const notes = installHooksInWorkspace(grown, opts).flatMap((r) => r.warnings);
      expect(notes).toEqual([expect.stringContaining("took .husky from the installed hook scripts")]);
      uninstallHooksInWorkspace(grown);
      expect(local(web)).toBe(".husky");
    } finally {
      await mr.cleanup();
    }
  });

  it("an unknown value in one repo of a workspace does not stop the others", async () => {
    const mr = await materializeMultirepo();
    try {
      const { web, api } = mr.repos;
      for (const dir of [web, api]) git(dir, "config", "core.hooksPath", ".husky");
      const ws = resolvePaths(web);
      const results = installHooksInWorkspace(ws, { cliPath: join(tmp, "cli.js") });
      forget(ws.dbPath);
      blank(results[0]?.dir ?? "");
      expect(() => uninstallHooksInWorkspace(ws)).toThrow(/took \.husky from .*[\s\S]*is unknown/);
      expect([local(web), local(api)].filter((v) => v === ".husky")).toHaveLength(1);
    } finally {
      await mr.cleanup();
    }
  });
});
