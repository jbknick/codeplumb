import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type EndpointRecord, EndpointRecordSchema, LIMITS } from "@codeplumb/protocol";

// The base pass of `codeplumb changes` (see `ownEndpointRecords`, core/src/team/crossRepo.ts) runs in a separate
// process that the caller stops at the limit. Re-indexing files is synchronous work that cannot be interrupted, so
// in this process it would block the event loop of a long-lived caller (the MCP server) well past the lookup's
// 3 seconds. This file is the parent's side (spawn, deadline, kill, cleanup, validation of the answer) and the
// shared description of what goes in and what comes out.

/**
 * What the base pass produces: the head records of the touched files, every served record, the base's, and the
 * `serves` records of the routes whose registration line or handler the change edits (`alsoChanged`, see
 * `alsoChangedRecords`).
 */
export interface PassResult {
  records: EndpointRecord[];
  served: EndpointRecord[];
  base: EndpointRecord[];
  alsoChanged: EndpointRecord[];
  /**
   * With `PassInput.moved`: routes moved from another file could not be looked for. `records` then holds nothing;
   * otherwise it holds the head's `serves` records of the files whose routes moved, and `base` their old ones too.
   */
  movedFailed?: true;
}

/** What the child is given, on stdin as one JSON object. */
export interface PassInput {
  /** The merge base commit. */
  mergeBase: string;
  /** The files the change touches, as the working-tree diff lists them. */
  files: { path: string; status: "A" | "M" | "D" | "R" }[];
  /** The ids of the symbols the change adds, alters or removes (at most `MAX_PASS_CHANGED`; more are cut). */
  changed: string[];
  /** The scratch copy to make: `crossrepo-<pid>-<n>.db` in the data directory. The parent deletes it afterwards. */
  scratchPath: string;
  /**
   * The store to write the base into, when it is not the one of the directory the child runs in: the temporary store of
   * the Action's lookup (`withHeadStore`): the detached checkout of `HEAD` at `root`, whose data directory is `dataDir` and whose
   * repository is `repo`. No copy is made of it, and `scratchPath` (in that directory) is not used. Without `store` the
   * child copies the store of its own paths, as `codeplumb changes` does.
   */
  store?: { dataDir: string; repo: string; root: string };
  /** With `store`: also find the files outside the diff whose routes moved (`movedRoutes.ts`). */
  moved?: true;
}

/** Runs the base pass and answers its result, or null for "ask about head keys only". Never rejects. */
export type PassRunner = (input: PassInput, timeoutMs: number) => Promise<PassResult | null>;

/** The most files a pass is given (the same number as `CROSS_REPO_BASE_MAX_TOUCHED`, kept here to avoid a cycle). */
const MAX_PASS_FILES = 200;
/**
 * The most modified and deleted files the Action's pass is given (`PassInput.store` set; the local interactive path
 * keeps 200). The pass reads each one's blob at the merge base once; a pull request that changes more is skipped as
 * `many`. 10 times the local limit: a pass that gets this many still fits in its 60 s on a hosted runner.
 */
export const CROSS_REPO_ACTION_MAX_TOUCHED = 2000;
/** The most changed symbol ids a pass is given. */
export const MAX_PASS_CHANGED = 20_000;
/** The most bytes of the child's answer that are read. */
const MAX_PASS_OUTPUT = 16 * 1024 * 1024;

/** Scratch copies of the store (`crossrepo-*.db`, with their `-wal` and `-shm` files) older than this are swept. */
const SCRATCH_STALE_MS = 60 * 60 * 1000;
const SCRATCH_NAME = /^crossrepo-[\w.-]+\.db(-wal|-shm)?$/;

/** Deletes a scratch copy with its `-wal` and `-shm` files. Never throws. */
export function removeScratchFiles(scratchPath: string): void {
  for (const ext of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(scratchPath + ext, { force: true });
    } catch {
      // not ours to remove, or gone: the sweep tries again
    }
  }
}

/**
 * Removes the scratch copies of the store a pass leaves behind when a run is killed: every `crossrepo-*.db` in
 * `dataDir`, with its `-wal` and `-shm` files, that was last written more than an hour before `now`. A younger one may
 * belong to a run that is still going. Never throws.
 */
export function sweepCrossRepoScratch(dataDir: string, now: number = Date.now()): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dataDir).filter((n) => SCRATCH_NAME.test(n));
  } catch {
    return;
  }
  for (const n of names) {
    const file = path.join(dataDir, n);
    try {
      if (now - fs.statSync(file).mtimeMs > SCRATCH_STALE_MS) fs.rmSync(file, { force: true });
    } catch {
      // gone already, or not ours to remove: the next run tries again
    }
  }
}

const isRecords = (v: unknown, max: number): v is EndpointRecord[] =>
  Array.isArray(v) && v.length <= max && v.every((r) => EndpointRecordSchema.safeParse(r).success);

/** The child's answer, or null when it is `null`, not JSON or not shaped as a result (nothing of it is trusted). */
export function readPassResult(text: string): PassResult | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const max = LIMITS.endpoint_records;
  if (!isRecords(v.records, max) || !isRecords(v.served, max) || !isRecords(v.base, max)) return null;
  // Without `alsoChanged` (an answer that predates it) there are none: only keys the head records give.
  const also = v.alsoChanged === undefined ? [] : v.alsoChanged;
  if (!isRecords(also, max)) return null;
  return {
    records: v.records,
    served: v.served,
    base: v.base,
    alsoChanged: also,
    ...(v.movedFailed === true ? { movedFailed: true as const } : {}),
  };
}

/** Whether a directory on the way to `rel` under `root` is a symbolic link (a missing one ends the walk: not a link). */
function underSymlink(root: string, rel: string): boolean {
  const parts = rel.split("/").slice(0, -1);
  let dir = root;
  for (const part of parts) {
    dir = path.join(dir, part);
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * The input of the child, checked by the child: a merge base that is a commit id, at most 200 files with repo-relative
 * paths none of whose directories is a symbolic link, at most `MAX_PASS_CHANGED` symbol ids, and a scratch file that is a `crossrepo-*.db` directly inside the data directory. Null for anything else.
 */
export function readPassInput(text: string, dataDir: string, root: string): PassInput | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.mergeBase !== "string" || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v.mergeBase)) return null;
  let store: PassInput["store"];
  if (v.store !== undefined) {
    const o = v.store as { dataDir?: unknown; repo?: unknown; root?: unknown } | null;
    if (typeof o?.dataDir !== "string" || !path.isAbsolute(o.dataDir)) return null;
    if (typeof o.root !== "string" || !path.isAbsolute(o.root)) return null;
    if (typeof o.repo !== "string" || o.repo === "" || o.repo.length > 1024) return null;
    if (path.resolve(o.dataDir) === path.resolve(dataDir)) return null; // the pass writes into it: never the user's
    store = { dataDir: path.resolve(o.dataDir), repo: o.repo, root: path.resolve(o.root) };
  }
  if (
    !Array.isArray(v.files) ||
    v.files.length > (store === undefined ? MAX_PASS_FILES : CROSS_REPO_ACTION_MAX_TOUCHED)
  )
    return null;
  const files: PassInput["files"] = [];
  for (const f of v.files) {
    const e = f as { path?: unknown; status?: unknown } | null;
    if (typeof e?.path !== "string" || e.path === "" || e.path.length > 1024) return null;
    if (e.path.startsWith("/") || e.path.split("/").includes("..") || e.path.includes("\0")) return null;
    if (e.status !== "A" && e.status !== "M" && e.status !== "D" && e.status !== "R") return null;
    if (underSymlink(store?.root ?? root, e.path)) return null;
    files.push({ path: e.path, status: e.status });
  }
  const changed: string[] = [];
  if (v.changed !== undefined) {
    if (!Array.isArray(v.changed) || v.changed.length > MAX_PASS_CHANGED) return null;
    for (const id of v.changed) {
      if (typeof id !== "string" || id.length > 1024) return null;
      changed.push(id);
    }
  }
  if (typeof v.scratchPath !== "string") return null;
  const scratch = path.resolve(v.scratchPath);
  if (
    path.dirname(scratch) !== (store?.dataDir ?? path.resolve(dataDir)) ||
    !/^crossrepo-[\w.-]+\.db$/.test(path.basename(scratch))
  )
    return null;
  return {
    mergeBase: v.mergeBase,
    files,
    changed,
    scratchPath: scratch,
    ...(store === undefined ? {} : { store, ...(v.moved === true ? { moved: true as const } : {}) }),
  };
}

/**
 * The CLI bundle (`cli.js`) a caller can start the pass with: next to the caller's own bundle (`fromUrl` is the
 * caller's `import.meta.url`), or, when running from source, the repository's built `plugin/dist/cli.js` (`up` levels
 * above the caller's directory). Undefined when there is none, and the lookup then asks about head keys only.
 */
export function findCliBundle(fromUrl: string, up = 4): string | undefined {
  const here = path.dirname(fileURLToPath(fromUrl));
  const source = path.join(here, ...Array<string>(up).fill(".."), "plugin", "dist", "cli.js");
  return [path.join(here, "cli.js"), source].find((p) => fs.existsSync(p));
}

/** SIGKILL to the child, or to its whole process group when it leads one. */
function killChild(child: ChildProcess, grouped: boolean): void {
  try {
    if (grouped && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * A `PassRunner` that starts `node <cli> team base-pass` (no shell, arguments as an array, the working directory the
 * repository root, `env` as given), writes the input to its stdin and reads one JSON line from its stdout. At
 * `timeoutMs` it sends SIGKILL, waits a moment for the exit and deletes the scratch copy itself. The child never keeps
 * the caller alive, and the answer is `null` for a child that is too slow, fails to start, exits non-zero or prints
 * anything that is not a result.
 */
export function spawnPassRunner(o: {
  cli: string;
  root: string;
  env: NodeJS.ProcessEnv;
  /** The child leads its own process group and the kill reaches all of it (git's helpers too); not on Windows. */
  group?: boolean;
}): PassRunner {
  const grouped = o.group === true && process.platform !== "win32";
  return (input, timeoutMs) =>
    new Promise<PassResult | null>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [o.cli, "team", "base-pass"], {
          cwd: o.root,
          env: o.env,
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
          ...(grouped ? { detached: true } : {}),
        });
      } catch {
        resolve(null);
        return;
      }
      let out = "";
      let size = 0;
      let done = false;
      let exited = false;
      // A child that leads its own process group is not reached by a kill of ours (the Action stops the CLI by its
      // group): when this process is told to stop, or exits, the child's group goes first.
      const onSignal = (signal: NodeJS.Signals): void => {
        killChild(child, grouped);
        dropHandlers();
        process.kill(process.pid, signal);
      };
      const onExit = (): void => killChild(child, grouped);
      const dropHandlers = (): void => {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
        process.off("exit", onExit);
      };
      if (grouped) {
        // First in line: the head store's own handler (registered earlier) deletes a temporary checkout and store
        // synchronously, which can outlast the caller's wait before its SIGKILL; the group kill is instant.
        process.prependListener("SIGTERM", onSignal);
        process.prependListener("SIGINT", onSignal);
        process.on("exit", onExit);
      }
      const finish = (result: PassResult | null): void => {
        if (done) return;
        done = true;
        dropHandlers();
        clearTimeout(timer);
        const cleanup = (): void => {
          child.stdout?.destroy();
          child.stdin?.destroy();
          removeScratchFiles(input.scratchPath);
          resolve(result);
        };
        if (exited) {
          cleanup();
          return;
        }
        killChild(child, grouped);
        // SIGKILL ends the child at once; wait for it so that it cannot create the copy again after we delete it.
        const wait = setTimeout(cleanup, 500);
        child.once("exit", () => {
          clearTimeout(wait);
          cleanup();
        });
      };
      const timer = setTimeout(() => finish(null), Math.max(0, timeoutMs));
      child.unref();
      child.once("error", () => {
        exited = true;
        finish(null);
      });
      child.once("exit", () => {
        exited = true;
      });
      child.stdin?.on("error", () => undefined);
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_PASS_OUTPUT) finish(null);
        else out += chunk.toString("utf8");
      });
      child.once("close", (code) => finish(code === 0 ? readPassResult(out.trim()) : null));
      child.stdin?.end(JSON.stringify(input));
    });
}

/**
 * The `pass` option of `addCrossRepo` for a caller whose own bundle sits at `fromUrl` (its `import.meta.url`): a runner
 * that starts the CLI bundle found by `findCliBundle`, or nothing when there is none.
 */
export function cliPassOption(
  fromUrl: string,
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): { pass?: PassRunner } {
  const cli = findCliBundle(fromUrl);
  return cli === undefined ? {} : { pass: spawnPassRunner({ cli, root, env }) };
}
