// Native dependencies of an installed plugin (spec section 4, "deps/"). A marketplace install copies plugin/ without
// node_modules, and the bundles leave native packages external, so CodePlumb installs them itself, with npm and with
// install scripts on, into the plugin data dir. This module and everything it imports use node built-ins only:
// dist/bootstrap.js and the MCP loader bundle it and run before any dependency exists.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pluginDataFromRoot } from "../paths/plugin-data.js";

/** `core`: what every command needs. `embed`: the embedding runtime, installed only on first embeddings use. */
export type DepsSet = "core" | "embed";
export const DEPS_SETS: readonly DepsSet[] = ["core", "embed"];

/** A package of each set, resolved to tell whether a run from a clone already has the set. */
const PROBE: Record<DepsSet, string> = { core: "better-sqlite3", embed: "@huggingface/transformers" };

/** The oldest Node CodePlumb runs on: better-sqlite3 crashes (SIGSEGV on open) under Node 22.12 and runs from 22.14. */
export const MIN_NODE = { major: 22, minor: 14 } as const;

/** The one line printed when the running Node is older than the oldest one CodePlumb runs on. */
export function nodeVersionProblem(version: string = process.versions.node): string | undefined {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const ok = major > MIN_NODE.major || (major === MIN_NODE.major && minor >= MIN_NODE.minor);
  const min = `${MIN_NODE.major}.${MIN_NODE.minor}`;
  return ok
    ? undefined
    : `CodePlumb needs Node ${min} or newer (this is Node ${version}); install it and run again`;
}

/** The SessionStart line while the first install runs in the background (spec section 14). */
export const INSTALLING_LINE = "CodePlumb: installing dependencies (first run)";

/** A lock older than this is taken over even when its pid looks alive (a reused pid). */
export const DEPS_STALE_MS = 10 * 60_000;

export interface DepsOptions {
  /** The plugin root: holds `deps/<set>/package-lock.json` and `dist/`. */
  pluginRoot: string;
  /** The plugin data dir (`CLAUDE_PLUGIN_DATA`); installs go under `<dataBase>/deps/`. */
  dataBase: string;
  /** Node ABI in the key. Default `process.versions.modules`. */
  abi?: string;
  /** Runs `npm ci` in `dir`, output to `logFd`. Replaced by tests (no network). */
  runNpm?: (dir: string, logFd: number) => Promise<void>;
  /** Lock age after which it is stale. Default `DEPS_STALE_MS`. */
  staleMs?: number;
  /** How long to wait for another process's install before giving up. Default `staleMs`. */
  waitMs?: number;
  /** Poll interval while waiting on a lock. Default 250 ms. */
  pollMs?: number;
  /** One line per step (install started, waiting); the CLI prints it on stderr. */
  onProgress?: (line: string) => void;
}

export interface DepsLayout {
  set: DepsSet;
  /** `<set>-<abi>-<first 12 hex of sha256(lockfile)>`. */
  key: string;
  /** `<dataBase>/deps/<key>`: package.json, package-lock.json, node_modules, `.complete`. */
  dir: string;
  /** `<dataBase>/deps/<key>.lock` (O_EXCL). */
  lockPath: string;
  /** `<dir>/.complete`, written last: a dir without it is a partial install. */
  marker: string;
  /** The symlink that makes the set resolvable from the bundles. */
  link: string;
  /** `<dataBase>/logs/deps.log`. */
  logPath: string;
}

export class DepsInstallError extends Error {
  constructor(
    message: string,
    readonly logPath: string,
  ) {
    super(message);
    this.name = "DepsInstallError";
  }
}

/** `<set>-<abi>-<first 12 hex of sha256(lockfile text)>`. */
export function depsKey(
  set: DepsSet,
  lockText: string | Buffer,
  abi: string = process.versions.modules,
): string {
  return `${set}-${abi}-${createHash("sha256").update(lockText).digest("hex").slice(0, 12)}`;
}

/**
 * Where the set is linked. Node resolves a bare import from `<root>/dist/<bundle>.js` in `<root>/dist/node_modules`
 * first, then `<root>/node_modules`: core is linked at the second, embed at the first, so each set keeps its own
 * tree and neither install touches the other. No package name is in both sets.
 */
export function depsLinkPath(pluginRoot: string, set: DepsSet): string {
  return set === "core"
    ? path.join(pluginRoot, "node_modules")
    : path.join(pluginRoot, "dist", "node_modules");
}

export function depsLayout(set: DepsSet, opts: DepsOptions): DepsLayout {
  const lock = fs.readFileSync(path.join(opts.pluginRoot, "deps", set, "package-lock.json"));
  const key = depsKey(set, lock, opts.abi);
  const dir = path.join(opts.dataBase, "deps", key);
  return {
    set,
    key,
    dir,
    lockPath: `${dir}.lock`,
    marker: path.join(dir, ".complete"),
    link: depsLinkPath(opts.pluginRoot, set),
    logPath: path.join(opts.dataBase, "logs", "deps.log"),
  };
}

/** The plugin data dir: `CLAUDE_PLUGIN_DATA`, `PLUGIN_DATA`, or `CODEPLUMB_DATA_DIR`, else derived from the root, else `~/.codeplumb/data` (spec section 4). */
export function depsDataBase(pluginRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.CLAUDE_PLUGIN_DATA ||
    env.PLUGIN_DATA ||
    env.CODEPLUMB_DATA_DIR ||
    pluginDataFromRoot(pluginRoot) ||
    path.join(env.HOME || os.homedir(), ".codeplumb", "data")
  );
}

/**
 * Whether this plugin root installs its own dependencies: an installed cache path always does; a run from a clone
 * (`--plugin-dir`, `<clone>/plugin/bin/codeplumb`) does only when the set does not resolve from `dist/` (the
 * workspace node_modules normally answers).
 */
export function usesDepsInstall(pluginRoot: string, set: DepsSet = "core"): boolean {
  if (pluginDataFromRoot(pluginRoot) !== undefined) return true;
  try {
    createRequire(path.join(pluginRoot, "dist", "bootstrap.js")).resolve(PROBE[set]);
    return false;
  } catch {
    return true;
  }
}

export function isInstalled(layout: DepsLayout): boolean {
  return fs.existsSync(layout.marker);
}

/** Point the set's link at `<dir>/node_modules`, replacing a wrong or broken link. Returns true when it changed. */
export function linkDeps(layout: DepsLayout): boolean {
  const target = path.join(layout.dir, "node_modules");
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(layout.link);
  } catch {
    st = undefined;
  }
  if (st?.isSymbolicLink() && fs.readlinkSync(layout.link) === target) return false;
  if (st?.isDirectory()) {
    throw new Error(`${layout.link} is a directory, not a link CodePlumb made; remove it and run again`);
  }
  fs.mkdirSync(path.dirname(layout.link), { recursive: true });
  // A new link renamed over the old one: another process never sees the link missing.
  const tmp = `${layout.link}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  fs.symlinkSync(target, tmp, "dir");
  fs.renameSync(tmp, layout.link);
  return true;
}

interface LockBody {
  pid: number;
  at: number;
}

function readLock(
  lockPath: string,
): { body: LockBody | undefined; text: string; mtimeMs: number } | undefined {
  try {
    const text = fs.readFileSync(lockPath, "utf8");
    const { mtimeMs } = fs.statSync(lockPath);
    let body: LockBody | undefined;
    try {
      body = JSON.parse(text) as LockBody;
    } catch {
      body = undefined;
    }
    return { body, text, mtimeMs };
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A lock is live while its pid runs and it is younger than `staleMs`. */
export function lockIsLive(lockPath: string, staleMs: number = DEPS_STALE_MS, now = Date.now()): boolean {
  const lock = readLock(lockPath);
  if (!lock) return false;
  if (now - lock.mtimeMs > staleMs) return false;
  if (lock.body && Number.isInteger(lock.body.pid)) return pidAlive(lock.body.pid);
  // Unreadable body: a writer between open and write, give it the stale window.
  return true;
}

/**
 * Take the lock with O_EXCL. A stale lock (dead pid, or older than `staleMs`) is removed first, but only while its
 * text is still the one judged stale, so two processes taking over at once do not delete each other's new lock.
 */
export function tryLock(lockPath: string, staleMs: number = DEPS_STALE_MS): boolean {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() } satisfies LockBody));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const seen = readLock(lockPath);
    if (!seen) continue; // released between the open and the read
    if (lockIsLive(lockPath, staleMs)) return false;
    if (readLock(lockPath)?.text === seen.text) fs.rmSync(lockPath, { force: true });
  }
  return false;
}

function unlock(lockPath: string): void {
  const lock = readLock(lockPath);
  if (lock?.body?.pid === process.pid) fs.rmSync(lockPath, { force: true });
}

/** The npm that ships with this Node, run by this Node, so install scripts build for the same ABI. */
function npmCommand(): { cmd: string; args: string[] } {
  const bin = path.dirname(process.execPath);
  for (const cli of [
    path.join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(bin, "node_modules", "npm", "bin", "npm-cli.js"),
  ]) {
    if (fs.existsSync(cli)) return { cmd: process.execPath, args: [cli] };
  }
  return { cmd: "npm", args: [] };
}

/** `npm ci --omit=dev --no-audit --no-fund` with install scripts on (better-sqlite3 and onnxruntime-node need them). */
export function defaultRunNpm(dir: string, logFd: number): Promise<void> {
  const { cmd, args } = npmCommand();
  const env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(
      cmd,
      [...args, "ci", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts=false"],
      { cwd: dir, env, stdio: ["ignore", logFd, logFd] },
    );
    child.on("error", reject);
    child.on("exit", (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`npm ci exited with ${signal ?? `code ${code}`}`)),
    );
  });
}

function openLog(logPath: string): number {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  return fs.openSync(logPath, "a", 0o600);
}

async function install(layout: DepsLayout, opts: DepsOptions): Promise<void> {
  const fd = openLog(layout.logPath);
  try {
    fs.writeSync(fd, `\n[${new Date().toISOString()}] installing ${layout.key} (pid ${process.pid})\n`);
    fs.rmSync(layout.dir, { recursive: true, force: true }); // a partial install of an earlier run
    fs.mkdirSync(layout.dir, { recursive: true });
    for (const file of ["package.json", "package-lock.json"])
      fs.copyFileSync(path.join(opts.pluginRoot, "deps", layout.set, file), path.join(layout.dir, file));
    try {
      await (opts.runNpm ?? defaultRunNpm)(layout.dir, fd);
    } catch (e) {
      fs.writeSync(fd, `[${new Date().toISOString()}] failed: ${(e as Error).message}\n`);
      throw new DepsInstallError(
        `CodePlumb: installing dependencies failed (${(e as Error).message}); see ${layout.logPath}`,
        layout.logPath,
      );
    }
    fs.writeFileSync(layout.marker, `${JSON.stringify({ key: layout.key, at: new Date().toISOString() })}\n`);
    fs.writeSync(fd, `[${new Date().toISOString()}] installed ${layout.key}\n`);
  } finally {
    fs.closeSync(fd);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Make the set resolvable: install it into `<dataBase>/deps/<key>/` unless it is complete there (under the key's
 * lock, waiting for another process that holds it), link it (repairing a wrong link), and after a fresh install prune
 * the dirs of keys no longer current. Returns the layout. Throws `DepsInstallError` naming the log when npm fails.
 */
export async function ensureDeps(set: DepsSet, opts: DepsOptions): Promise<DepsLayout> {
  const layout = depsLayout(set, opts);
  const staleMs = opts.staleMs ?? DEPS_STALE_MS;
  const deadline = Date.now() + (opts.waitMs ?? staleMs);
  let waiting = false;
  while (!isInstalled(layout)) {
    if (tryLock(layout.lockPath, staleMs)) {
      try {
        if (!isInstalled(layout)) {
          opts.onProgress?.(
            set === "core"
              ? "CodePlumb: installing native dependencies, once per release (about a minute)"
              : "CodePlumb: installing the embedding runtime, once per release (about a minute)",
          );
          await install(layout, opts);
          pruneDeps(opts);
        }
      } finally {
        unlock(layout.lockPath);
      }
      break;
    }
    if (!waiting) {
      waiting = true;
      opts.onProgress?.("CodePlumb: waiting for the dependency install another process started");
    }
    if (Date.now() > deadline) {
      throw new DepsInstallError(
        `CodePlumb: timed out waiting for the dependency install; see ${layout.logPath}`,
        layout.logPath,
      );
    }
    await sleep(opts.pollMs ?? 250);
  }
  linkDeps(layout);
  return layout;
}

/**
 * Remove every dir and lock under `<dataBase>/deps/` whose key is not the current one of its set (an old lockfile
 * or Node ABI), except one whose lock is live. Returns the names removed.
 */
export function pruneDeps(opts: DepsOptions): string[] {
  const root = path.join(opts.dataBase, "deps");
  const current = new Set<string>();
  for (const set of DEPS_SETS) {
    try {
      current.add(depsLayout(set, opts).key);
    } catch {
      // a set this plugin does not ship
    }
  }
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const key = name.replace(/\.lock$/, "");
    if (!/^(core|embed)-/.test(key) || current.has(key)) continue;
    if (name === key && lockIsLive(path.join(root, `${key}.lock`), opts.staleMs)) continue;
    if (name !== key && lockIsLive(path.join(root, name), opts.staleMs)) continue;
    fs.rmSync(path.join(root, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed.sort();
}

/** `ready` (complete), `installing` (a live lock) or `missing`. */
export function depsState(
  layout: DepsLayout,
  staleMs: number = DEPS_STALE_MS,
): "ready" | "installing" | "missing" {
  if (isInstalled(layout)) return "ready";
  return lockIsLive(layout.lockPath, staleMs) ? "installing" : "missing";
}

/**
 * For the embedding runtime: on an installed plugin (`CLAUDE_PLUGIN_ROOT`), install the embed set when `install` is
 * true, or only re-link it when it is already complete (a plugin update leaves the link behind). A run from a clone
 * resolves it from the workspace and does nothing here. Returns false when the set is not available.
 */
export async function prepareEmbedDeps(
  install: boolean,
  env: NodeJS.ProcessEnv = process.env,
  onProgress: (line: string) => void = (l) => process.stderr.write(`${l}\n`),
): Promise<boolean> {
  const pluginRoot = env.CLAUDE_PLUGIN_ROOT;
  if (!pluginRoot || !fs.existsSync(path.join(pluginRoot, "deps", "embed", "package-lock.json"))) return true;
  if (!usesDepsInstall(pluginRoot, "embed")) return true;
  const opts: DepsOptions = { pluginRoot, dataBase: depsDataBase(pluginRoot, env), onProgress };
  const layout = depsLayout("embed", opts);
  if (!install) {
    if (!isInstalled(layout)) return false;
    linkDeps(layout);
    return true;
  }
  await ensureDeps("embed", opts);
  return true;
}
