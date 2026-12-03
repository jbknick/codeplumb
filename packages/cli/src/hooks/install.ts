import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type CodePlumbPaths, ensureDataDir, openStore, pathsForRepo } from "@codeplumb/core";

/** The five hooks CodePlumb installs (spec section 12). */
export const CODEPLUMB_HOOKS = [
  "pre-commit",
  "pre-push",
  "post-checkout",
  "post-merge",
  "post-rewrite",
] as const;

/** Every client-side hook git knows; the wrapper dir passes the ones CodePlumb does not use straight through. */
const STANDARD_HOOKS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-auto-gc",
  "post-rewrite",
  "reference-transaction",
  "push-to-checkout",
  "fsmonitor-watchman",
  "post-index-change",
  "sendemail-validate",
];

const PREV_SUFFIX = ".codeplumb-prev";
const META_PREV = "prev_hooks_path";
const META_PREV_SCOPE = "prev_hooks_path_scope";
/** In a workspace of several repos the meta keys carry the repo (`<key>:<repo>`): each repo has its own `core.hooksPath` to restore. */
const metaKey = (paths: CodePlumbPaths, key: string): string =>
  paths.workspace.repos.length > 1 ? `${key}:${paths.repo}` : key;
const metaPrev = (paths: CodePlumbPaths): string => metaKey(paths, META_PREV);
const metaPrevScope = (paths: CodePlumbPaths): string => metaKey(paths, META_PREV_SCOPE);
/** Marks a script as ours; it is part of the call line in every script we write. */
const MARKER = '.codeplumb/bin/codeplumb" hook ';

export interface InstallResult {
  mode: "git-hooks" | "hooks-path";
  /** Directory the scripts were written to. */
  dir: string;
  chained: string[];
  warnings: string[];
}

export interface UninstallResult {
  restored: string[];
  removed: string[];
}

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function git(root: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return { ok: r.status === 0, out: (r.stdout ?? "").replace(/\n$/, "") };
}

function expandHome(p: string, home: string): string {
  return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME || os.homedir();
}

function isOurs(file: string): boolean {
  try {
    return fs.readFileSync(file, "utf8").includes(MARKER);
  } catch {
    return false;
  }
}

function exists(p: string): boolean {
  return fs.existsSync(p) || isSymlink(p);
}

function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** CodePlumb call line: stdin is cut off so a following hook still sees git's stdin (pre-push, post-rewrite). */
function callLine(name: string, dataBase?: string): string {
  const env = dataBase === undefined ? "" : `CLAUDE_PLUGIN_DATA=${q(dataBase)} `;
  return `[ "$CODEPLUMB_WORKER" = 1 ] || ${env}"$HOME/.codeplumb/bin/codeplumb" hook ${name} "$@" </dev/null || true`;
}

/**
 * The data base the hooks must run with (spec sections 4 and 12): git runs them without the plugin environment, so
 * the install records the base `paths.dataDir` lives under (`<base>/repos/<hash>`) whenever it is not the default
 * `~/.codeplumb/data`; the hook then reads the same store the plugin wrote.
 */
export function hookDataBase(paths: CodePlumbPaths): string | undefined {
  const base = path.dirname(path.dirname(paths.dataDir));
  return base === path.join(path.dirname(paths.globalConfigPath), "data") ? undefined : base;
}

/** The 3-line script for `.git/hooks` (the original, if any, was renamed to `<name>.codeplumb-prev`). */
export function hookScript(name: string, chained: boolean, dataBase?: string): string {
  const last = chained ? `[ -x "$0${PREV_SUFFIX}" ] && exec "$0${PREV_SUFFIX}" "$@"; exit 0` : "exit 0";
  return `#!/bin/sh\n${callLine(name, dataBase)}\n${last}\n`;
}

/** Wrapper for the `core.hooksPath` case: CodePlumb (for its own hooks), then the original with the same args. */
export function wrapperScript(name: string, origDir: string, dataBase?: string): string {
  const orig = q(`${origDir}/${name}`);
  const first = (CODEPLUMB_HOOKS as readonly string[]).includes(name) ? `${callLine(name, dataBase)}\n` : "";
  return `#!/bin/sh\n${first}[ -x ${orig} ] && exec ${orig} "$@"; exit 0\n`;
}

/** Shim with absolute paths to node and the CLI bundle; silent no-op when either is gone. */
export function shimScript(nodePath: string, cliPath: string): string {
  return `#!/bin/sh\n[ -x ${q(nodePath)} ] && [ -f ${q(cliPath)} ] || exit 0\nexec ${q(nodePath)} ${q(cliPath)} "$@"\n`;
}

export function writeShim(paths: CodePlumbPaths, cliPath: string, nodePath: string = process.execPath): void {
  fs.mkdirSync(path.dirname(paths.shimPath), { recursive: true });
  fs.writeFileSync(paths.shimPath, shimScript(nodePath, cliPath), { mode: 0o755 });
  fs.chmodSync(paths.shimPath, 0o755);
}

function writeExec(file: string, text: string): void {
  fs.writeFileSync(file, text, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

function localHooksPath(root: string): string | undefined {
  const r = git(root, ["config", "--local", "--get", "core.hooksPath"]);
  return r.ok ? r.out : undefined;
}

function effectiveHooksPath(root: string): string | undefined {
  const r = git(root, ["config", "--get", "core.hooksPath"]);
  return r.ok ? r.out : undefined;
}

/** `<dataDir>/hooks`; in a workspace of several repos each repo has its own subdirectory, since each has its own original. */
function wrapperDirOf(paths: CodePlumbPaths): string {
  const dir = path.join(paths.dataDir, "hooks");
  return paths.workspace.repos.length > 1 ? path.join(dir, paths.worktreeHash) : dir;
}

/**
 * The wrapper dir a workspace of one repo used (`<dataDir>/hooks`), when the workspace has grown to several repos
 * since: it is this tool's own earlier install of the repo, not a user's `core.hooksPath`. Moves its saved previous
 * value to the per-repo meta keys and removes its scripts, so the install goes on as a re-install.
 */
function adoptSingleRepoInstall(paths: CodePlumbPaths): void {
  if (paths.workspace.repos.length < 2) return;
  const legacy = path.join(paths.dataDir, "hooks");
  withStore(paths, (s) => {
    for (const key of [META_PREV, META_PREV_SCOPE]) {
      const value = s.getMeta(key);
      if (value === undefined) continue;
      s.setMeta(metaKey(paths, key), value);
      s.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
    }
  });
  try {
    for (const f of fs.readdirSync(legacy)) {
      const full = path.join(legacy, f);
      if (fs.statSync(full).isFile()) fs.rmSync(full);
    }
  } catch {
    // nothing to remove
  }
}

function isSingleRepoWrapper(paths: CodePlumbPaths, abs: string | undefined): boolean {
  return paths.workspace.repos.length > 1 && abs === path.join(paths.dataDir, "hooks");
}

function withStore<T>(paths: CodePlumbPaths, fn: (db: ReturnType<typeof openStore>) => T): T {
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/**
 * Installs the shim and the five hooks (spec section 12). Idempotent: running it again rewrites our
 * scripts and never renames one of them to `.codeplumb-prev`.
 */
export function installHooks(
  paths: CodePlumbPaths,
  opts: { cliPath: string; nodePath?: string; env?: NodeJS.ProcessEnv },
): InstallResult {
  const env = opts.env ?? process.env;
  const home = homeOf(env);
  const warnings: string[] = [];
  const chained: string[] = [];
  const root = paths.root;
  ensureDataDir(paths);
  writeShim(paths, opts.cliPath, opts.nodePath);

  const wrapperDir = wrapperDirOf(paths);
  const current = effectiveHooksPath(root);
  const currentAbs = current === undefined ? undefined : path.resolve(root, expandHome(current, home));

  if (current === undefined) {
    const gp = git(root, ["rev-parse", "--git-path", "hooks"]);
    if (!gp.ok) throw new Error("git rev-parse --git-path hooks failed");
    const dir = path.resolve(root, gp.out);
    fs.mkdirSync(dir, { recursive: true });
    for (const name of CODEPLUMB_HOOKS) {
      const file = path.join(dir, name);
      const prev = file + PREV_SUFFIX;
      if (exists(file) && !isOurs(file)) {
        if (exists(prev)) {
          warnings.push(`${name}: ${name}${PREV_SUFFIX} already exists; left the existing hook untouched`);
          continue;
        }
        fs.renameSync(file, prev);
      }
      const hasPrev = exists(prev);
      if (hasPrev) chained.push(name);
      writeExec(file, hookScript(name, hasPrev, hookDataBase(paths)));
    }
    return { mode: "git-hooks", dir, chained, warnings };
  }

  // core.hooksPath is set: husky, lefthook with a custom dir, or our own wrapper dir from a prior install.
  if (isSingleRepoWrapper(paths, currentAbs)) adoptSingleRepoInstall(paths);
  else if (currentAbs !== wrapperDir) {
    const scope = localHooksPath(root) === undefined ? "other" : "local";
    withStore(paths, (s) => {
      s.setMeta(metaPrev(paths), current);
      s.setMeta(metaPrevScope(paths), scope);
    });
  }
  const prevRaw = withStore(paths, (s) => s.getMeta(metaPrev(paths)));
  if (prevRaw === undefined)
    throw new Error("core.hooksPath points at the CodePlumb wrapper dir but no previous value is recorded");
  const origDir = path.resolve(root, expandHome(prevRaw, home));
  fs.mkdirSync(wrapperDir, { recursive: true });
  const names = new Set<string>([...STANDARD_HOOKS, ...CODEPLUMB_HOOKS]);
  // Hooks living in the original dir that git does not list above still need a pass-through.
  try {
    for (const f of fs.readdirSync(origDir)) {
      const full = path.join(origDir, f);
      if (!f.startsWith(".") && !f.endsWith(PREV_SUFFIX) && fs.statSync(full).isFile()) names.add(f);
    }
  } catch {
    // original dir missing: wrappers just exit 0
  }
  for (const name of [...names].sort()) {
    writeExec(path.join(wrapperDir, name), wrapperScript(name, origDir, hookDataBase(paths)));
    if (fs.existsSync(path.join(origDir, name)) && (CODEPLUMB_HOOKS as readonly string[]).includes(name)) {
      chained.push(name);
    }
  }
  const set = spawnSync("git", ["config", "--local", "core.hooksPath", wrapperDir], { cwd: root });
  if (set.status !== 0) throw new Error("git config core.hooksPath failed");
  return { mode: "hooks-path", dir: wrapperDir, chained, warnings };
}

/** `installHooks` in every repo of the workspace (spec section 12); each repo's hooks carry the same data dir. */
export function installHooksInWorkspace(
  paths: CodePlumbPaths,
  opts: { cliPath: string; nodePath?: string; env?: NodeJS.ProcessEnv },
): InstallResult[] {
  return paths.workspace.repos.map((r) => installHooks(pathsForRepo(paths, r.name), opts));
}

/** `uninstallHooks` in every repo of the workspace. */
export function uninstallHooksInWorkspace(
  paths: CodePlumbPaths,
  env: NodeJS.ProcessEnv = process.env,
): UninstallResult[] {
  return paths.workspace.repos.map((r) => uninstallHooks(pathsForRepo(paths, r.name), env));
}

/** Reverses `installHooks` exactly: removes our scripts, renames `.codeplumb-prev` back, restores `core.hooksPath`. */
export function uninstallHooks(
  paths: CodePlumbPaths,
  _env: NodeJS.ProcessEnv = process.env,
): UninstallResult {
  const root = paths.root;
  const restored: string[] = [];
  const removed: string[] = [];
  const wrapperDir = wrapperDirOf(paths);
  const local = localHooksPath(root);

  const localAbs = local === undefined ? undefined : path.resolve(root, local);
  if (isSingleRepoWrapper(paths, localAbs)) adoptSingleRepoInstall(paths);
  if (local !== undefined && (localAbs === wrapperDir || isSingleRepoWrapper(paths, localAbs))) {
    let prev: string | undefined;
    let scope: string | undefined;
    if (fs.existsSync(paths.dbPath)) {
      withStore(paths, (s) => {
        prev = s.getMeta(metaPrev(paths));
        scope = s.getMeta(metaPrevScope(paths));
        s.db.prepare("DELETE FROM meta WHERE key IN (?, ?)").run(metaPrev(paths), metaPrevScope(paths));
      });
    }
    if (prev !== undefined && scope === "local") {
      git(root, ["config", "--local", "core.hooksPath", prev]);
      restored.push("core.hooksPath");
    } else {
      git(root, ["config", "--local", "--unset", "core.hooksPath"]);
      removed.push("core.hooksPath");
    }
    fs.rmSync(wrapperDir, { recursive: true, force: true });
    removed.push(wrapperDir);
    return { restored, removed };
  }

  const gp = git(root, ["rev-parse", "--git-path", "hooks"]);
  if (!gp.ok) return { restored, removed };
  const dir = path.resolve(root, gp.out);
  for (const name of CODEPLUMB_HOOKS) {
    const file = path.join(dir, name);
    const prev = file + PREV_SUFFIX;
    if (exists(file) && isOurs(file)) {
      fs.rmSync(file);
      removed.push(name);
      if (exists(prev)) {
        fs.renameSync(prev, file);
        restored.push(name);
      }
    }
  }
  return { restored, removed };
}

/** Removes a data dir, refusing anything that is not a per-worktree dir. */
export function removeDataDir(paths: CodePlumbPaths): boolean {
  if (path.basename(paths.dataDir) !== paths.worktreeHash) return false;
  fs.rmSync(paths.dataDir, { recursive: true, force: true });
  return true;
}
