import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { PARSE_CACHE_FILE } from "../parse/cache.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { type CarryResult, carryPath, carryTables, describeCarry, hasCarry } from "./carry.js";
import { readSchemaVersion, SCHEMA_VERSION } from "./db.js";
import { SCHEMA } from "./schema.js";

const LOCK_SUFFIX = ".reset-lock";
/** A waiter gives up (and fails, deleting nothing) after this long. */
export const LOCK_WAIT_MS = 40_000;
/** A lock held by a live process is taken over only after this long; a reset of a million rows takes about 3 s. */
export const LOCK_TAKEOVER_MS = 120_000;

/** The reset could not take its lock, so it deleted nothing; the command fails with this one line. */
export class ResetBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResetBlockedError";
  }
}

/** Test seams: the limits, a hook at each step of a reset, and a hook on every wait. Not part of the public API. */
export interface ResetOptions {
  waitMs?: number;
  takeoverMs?: number;
  /** Called at "built" (the staging file is built), "before-rename" and "before-delete"; may throw `SimulatedCrash`. */
  step?: (name: "built" | "before-rename" | "before-delete") => void;
  /** Called on each pass of the wait loop, before the sleep. */
  onWait?: () => void;
}

/** Thrown by a test's `step` to stand for the process dying there: nothing after that point runs, not even cleanup. */
export class SimulatedCrash extends Error {}

function removeStore(dbPath: string): void {
  // The sidecars go first: a WAL left beside a missing or new database file would be replayed into it.
  for (const f of [`${dbPath}-wal`, `${dbPath}-shm`, dbPath]) rmSync(f, { force: true });
  rmSync(join(dirname(dbPath), PARSE_CACHE_FILE), { force: true });
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** False only when the process certainly does not exist. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const tolerant = <T>(f: () => T): T | undefined => {
  try {
    return f();
  } catch {
    return undefined;
  }
};

/** The stored version, or undefined when the store is gone; any other failure (a store being replaced) is retried by the caller. */
function versionNow(dbPath: string): number | undefined | "unknown" {
  try {
    return readSchemaVersion(dbPath);
  } catch {
    return "unknown";
  }
}

interface Lock {
  token: string;
  holds(): boolean;
  release(): void;
}

function readLock(file: string): { pid?: number; token?: string; raw?: string } | undefined {
  try {
    const raw = readFileSync(file, "utf8");
    try {
      const j = JSON.parse(raw) as { pid?: unknown; token?: unknown };
      return {
        raw,
        pid: typeof j.pid === "number" ? j.pid : undefined,
        token: typeof j.token === "string" ? j.token : undefined,
      };
    } catch {
      return { raw };
    }
  } catch {
    return undefined; // a directory, or unreadable
  }
}

/**
 * Takes the reset lock (`codeplumb.db.reset-lock`, created exclusively, holding the pid and a random token). Returns the
 * lock, or "done" when another process reset while this one waited (the store is current or gone). Throws
 * `ResetBlockedError`, deleting nothing, when the lock cannot be made or the deadline passes. The lock of a dead process
 * is taken over at once, that of a live one after `takeoverMs`. Every pass sleeps and checks the deadline.
 */
function acquireLock(dbPath: string, opts: ResetOptions): Lock | "done" {
  const file = `${dbPath}${LOCK_SUFFIX}`;
  const deadline = Date.now() + (opts.waitMs ?? LOCK_WAIT_MS);
  const takeoverMs = opts.takeoverMs ?? LOCK_TAKEOVER_MS;
  const token = randomBytes(16).toString("hex");
  for (;;) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, token }), { flag: "wx" });
      return {
        token,
        holds: () => readLock(file)?.token === token,
        release: () => {
          if (readLock(file)?.token === token) tolerant(() => rmSync(file, { force: true }));
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST")
        throw new ResetBlockedError(
          `cannot write to the data directory ${dirname(dbPath)}, so the index cannot be rebuilt; check its permissions`,
        );
    }
    const held = readLock(file);
    const age = tolerant(() => Date.now() - statSync(file).mtimeMs);
    const dead = held?.pid !== undefined && !alive(held.pid);
    const old = held !== undefined && age !== undefined && age > takeoverMs;
    if (held !== undefined && (dead || old)) {
      // Take over: remove it only if it is still the lock judged stale, then try to create ours.
      if (readLock(file)?.raw === held.raw && tolerant(() => rmSync(file, { force: true })) !== undefined)
        continue;
    }
    const v = versionNow(dbPath);
    if (v === undefined || v === SCHEMA_VERSION) return "done";
    if (Date.now() >= deadline)
      throw new ResetBlockedError(
        "another codeplumb process is rebuilding the index, or its lock cannot be read; try again in a minute",
      );
    opts.onWait?.();
    sleep(50);
  }
}

/** Deletes the staging temp files of reset processes that no longer exist. */
function sweepTemps(dbPath: string): void {
  const re = new RegExp(
    `^${basename(carryPath(dbPath)).replace(/[.]/g, "\\.")}\\.(\\d+)\\.[0-9a-f]+\\.tmp(-journal)?$`,
  );
  for (const f of tolerant(() => readdirSync(dirname(dbPath))) ?? []) {
    const m = re.exec(f);
    if (m && !alive(Number(m[1]))) tolerant(() => rmSync(join(dirname(dbPath), f), { force: true }));
  }
}

/**
 * Copies the carried tables of the old store into `codeplumb.db.carry` and deletes the old store. The staging file is
 * built under a name of this process, renamed into place only when whole, and the old store is deleted only after that.
 * Before the rename and again before the delete the lock must still be ours and the store still stale; otherwise this
 * process abandons, removes only its own temp file and returns undefined. A complete carry file that already exists
 * (an earlier reset got that far) is not rebuilt: the store may have lost its WAL since, and a rebuild would be shorter.
 * Throws when the copy itself fails; the caller then deletes the old store without a carry.
 */
function carryAndRemove(dbPath: string, lock: Lock, opts: ResetOptions): CarryResult[] | undefined {
  const stale = (): boolean => {
    const v = versionNow(dbPath);
    return v !== undefined && v !== "unknown" && v !== SCHEMA_VERSION;
  };
  let results: CarryResult[] = [];
  if (!hasCarry(dbPath)) {
    const tmp = `${carryPath(dbPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    let crashed = false;
    let old: Database.Database | undefined;
    try {
      old = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
      const out = new Database(tmp);
      try {
        out.exec(SCHEMA);
        results = carryTables(old, out);
      } finally {
        out.close();
      }
      opts.step?.("built");
      if (results.some((r) => r.kept > 0)) {
        opts.step?.("before-rename");
        if (!lock.holds() || !stale()) return undefined;
        renameSync(tmp, carryPath(dbPath));
      }
    } catch (err) {
      crashed = err instanceof SimulatedCrash;
      throw err;
    } finally {
      old?.close();
      if (!crashed) for (const f of [tmp, `${tmp}-journal`]) tolerant(() => rmSync(f, { force: true }));
    }
  }
  opts.step?.("before-delete");
  if (!lock.holds() || !stale()) return undefined;
  removeStore(dbPath);
  return results;
}

/**
 * Replaces a store that was built by another version of CodePlumb (spec section 9): when `codeplumb.db` exists and its
 * `meta.schema_version` is not `SCHEMA_VERSION` (an older or a newer one), says why on stderr, copies the tables that do
 * not come from the source files (descriptions, overviews, recipe rule drafts, the description backlog, the usage log:
 * the columns that exist in both versions, by name) into `codeplumb.db.carry`, and deletes `codeplumb.db`, its `-wal` and
 * `-shm` and `parse-cache.db`. A second stderr line says what was kept and what could not be. `openStore` copies the
 * carried rows into the store it creates next and deletes the carry file. If the copy fails the old store is deleted
 * without it. The caller then goes on as on a repository with no index: the new store is created by the first command
 * that opens it, as before. (A repo whose name changed, or that left the workspace file, is not a stale store: the next
 * full index deletes the rows of every repo it was not given and keeps the rest.) Every non-hook entry point calls it
 * before it opens the store; hooks never do. A missing store, or one that is current, is left untouched.
 *
 * Processes that reset at once take turns on a lock file; nothing is deleted without the lock. When the lock cannot be
 * taken the call throws `ResetBlockedError` and the stale store is left as it is.
 */
export function resetStaleStore(
  paths: Pick<CodePlumbPaths, "dbPath">,
  opts: ResetOptions = {},
): {
  reset: boolean;
  found?: number;
  carried?: CarryResult[];
} {
  const dbPath = paths.dbPath;
  let first: number | undefined;
  try {
    first = readSchemaVersion(dbPath);
  } catch (err) {
    throw new ResetBlockedError(
      `cannot open the index at ${dbPath} (${err instanceof Error ? err.message : String(err)}); check that its directory is writable and that no other process is replacing it`,
    );
  }
  if (first === undefined || first === SCHEMA_VERSION) return { reset: false };
  const lock = acquireLock(dbPath, opts);
  if (lock === "done") return { reset: false };
  let crashed = false;
  try {
    const found = readSchemaVersion(dbPath); // another process may have reset while this one waited
    if (found === undefined || found === SCHEMA_VERSION) return { reset: false };
    sweepTemps(dbPath);
    process.stderr.write(
      `codeplumb: the index was built by an older version of CodePlumb (schema ${found}, now ${SCHEMA_VERSION}); rebuilding it\n`,
    );
    let carried: CarryResult[] | undefined;
    try {
      carried = carryAndRemove(dbPath, lock, opts);
    } catch (err) {
      if (err instanceof SimulatedCrash) {
        crashed = true;
        throw err;
      }
      const v = versionNow(dbPath);
      if (!lock.holds() || v === undefined || v === "unknown" || v === SCHEMA_VERSION)
        return { reset: false };
      removeStore(dbPath);
      process.stderr.write("codeplumb: could not keep descriptions and overviews from the old index\n");
      return { reset: true, found };
    }
    if (carried === undefined) return { reset: false }; // abandoned: another process took over
    const line = describeCarry(carried);
    if (line) process.stderr.write(line);
    return carried.length > 0 ? { reset: true, found, carried } : { reset: true, found };
  } finally {
    if (!crashed) lock.release();
  }
}
