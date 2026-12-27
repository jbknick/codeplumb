import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { PARSE_CACHE_FILE } from "../parse/cache.js";
import type { CodePlumbPaths } from "../paths/index.js";
import {
  CARRIED,
  type CarryResult,
  carryPath,
  carryTables,
  countCarried,
  describeCarry,
  EARLIER_CARRY,
  hasCarry,
  kindOf,
  mergeCarryFile,
  tolerantCount,
} from "./carry.js";
import { readSchemaVersion, SCHEMA_VERSION } from "./db.js";
import { SCHEMA } from "./schema.js";

const LOCK_SUFFIX = ".reset-lock";
/** A waiter gives up (and fails, deleting nothing) after this long. */
export const LOCK_WAIT_MS = 40_000;
/**
 * The lock of a live process is taken over only after this long, as a guard against a reused pid: a holder frozen past
 * this age inside the few syscalls of the delete could resume and delete a store another process created.
 */
export const LOCK_TAKEOVER_MS = 600_000;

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

/** How long a read that meets a store in mid-delete is tried again: a delete by another process takes far less. */
const VANISHING_MS = 2000;

/**
 * The first read of the version, before any lock. A process that resets the same store may be deleting it (the sidecars
 * first), and SQLite then answers with an I/O, cannot-open or read-only error: the read is tried again for a
 * moment.
 */
function firstVersion(dbPath: string): number | undefined {
  const until = Date.now() + VANISHING_MS;
  for (;;) {
    try {
      return readSchemaVersion(dbPath);
    } catch (err) {
      const code = (err as { code?: string }).code ?? "";
      if (!/^SQLITE_(IOERR|CANTOPEN|READONLY)/.test(code) || Date.now() >= until) throw err;
      sleep(50);
    }
  }
}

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
 * is taken over at once, that of a live one only after `takeoverMs` (600 s). Every pass sleeps and checks the deadline.
 */
function acquireLock(dbPath: string, opts: ResetOptions, deadline: number): Lock | "done" {
  const file = `${dbPath}${LOCK_SUFFIX}`;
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
        held === undefined
          ? `the reset lock ${file} cannot be read (is it a directory?); remove it and try again`
          : held.pid === undefined
            ? "another codeplumb process is rebuilding the index; try again in a minute"
            : `another codeplumb process (pid ${held.pid}) is rebuilding the index; try again in a minute, or remove ${file} if that process is not codeplumb`,
      );
    opts.onWait?.();
    sleep(50);
  }
}

/** Deletes the staging temp files of reset processes that no longer exist. */
function sweepTemps(dbPath: string): void {
  const prefix = `${basename(carryPath(dbPath))}.`;
  const re = /^(\d+)\.[0-9a-f]+\.tmp(-journal)?$/;
  for (const f of tolerant(() => readdirSync(dirname(dbPath))) ?? []) {
    const m = f.startsWith(prefix) ? re.exec(f.slice(prefix.length)) : null;
    if (m && !alive(Number(m[1]))) tolerant(() => rmSync(join(dirname(dbPath), f), { force: true }));
  }
}

/**
 * Copies the carried tables of the old store into `codeplumb.db.carry` and deletes the old store. The staging file is
 * built under a name of this process from the stale store, merged with the complete carry file that already exists (if
 * any: a stale store wins on the same key, and rows only the file has are kept, such as rows the store's WAL held before
 * it was lost), renamed into place only when whole, and the old store is deleted only after that. Before the rename and
 * again before the delete the lock must still be ours and the store still stale; otherwise this process abandons,
 * removes only its own temp file and returns undefined. Throws when the copy itself fails; the caller then deletes the
 * old store without a carry.
 */
function carryAndRemove(dbPath: string, lock: Lock, opts: ResetOptions): CarryResult[] | undefined {
  const stale = (): boolean => {
    const v = versionNow(dbPath);
    return v !== undefined && v !== "unknown" && v !== SCHEMA_VERSION;
  };
  const tmp = `${carryPath(dbPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let crashed = false;
  let old: Database.Database | undefined;
  let results: CarryResult[] = [];
  try {
    old = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
    const out = new Database(tmp);
    try {
      out.exec(SCHEMA);
      results = carryTables(old, out);
      const fromStore = results;
      let fromFile: CarryResult[] | "unreadable" = [];
      if (hasCarry(dbPath)) fromFile = mergeCarryFile(dbPath, out);
      // What the new staging file holds is what was kept; what the stale store could not give stays counted as lost.
      const kept = countCarried(out);
      results = [];
      for (const spec of CARRIED) {
        const s1 = fromStore.find((r) => r.table === spec.table);
        const n = kept.find((k) => k.table === spec.table)?.kept ?? 0;
        const failed =
          s1?.failed === true || (fromFile !== "unreadable" && fromFile.some((r) => r.table === spec.table));
        const lost = s1 && !s1.failed ? s1.lost : (s1?.lost ?? 0);
        if (n > 0 || lost > 0 || failed) results.push({ table: spec.table, kept: n, lost, failed });
      }
      if (fromFile === "unreadable") results.push({ table: EARLIER_CARRY, kept: 0, lost: 0, failed: true });
      out.exec("PRAGMA wal_checkpoint(TRUNCATE)");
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
  opts.step?.("before-delete");
  if (!lock.holds() || !stale()) return undefined;
  removeStore(dbPath);
  return results;
}

const EMBEDDINGS_DROPPED =
  "codeplumb: the old index had embeddings, which are not kept; once the index is rebuilt, run codeplumb embed\n";

/**
 * Whether the store holds any vector. The `_rowids` tables are ordinary tables that sqlite-vec keeps for its virtual
 * ones, so they can be counted without the extension. False when they are missing or the store cannot be read.
 */
function hasEmbeddings(dbPath: string): boolean {
  let db: Database.Database | undefined;
  try {
    const open = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
    db = open;
    return ["vec_code_rowids", "vec_descriptions_rowids"].some(
      // A view of that name is not read.
      (t) => kindOf(open, t) === "table" && tolerantCount(open, `SELECT count(*) AS n FROM ${t}`) > 0,
    );
  } catch {
    return false;
  } finally {
    db?.close();
  }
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
  const deadline = Date.now() + (opts.waitMs ?? LOCK_WAIT_MS);
  let first: number | undefined;
  try {
    first = firstVersion(dbPath);
  } catch (err) {
    throw unreadableIndex(dbPath, err);
  }
  if (first === undefined || first === SCHEMA_VERSION) return { reset: false };
  let said = false;
  for (;;) {
    const lock = acquireLock(dbPath, opts, deadline);
    if (lock === "done") return { reset: false };
    let crashed = false;
    try {
      const found = readSchemaVersion(dbPath); // another process may have reset while this one waited
      if (found === undefined || found === SCHEMA_VERSION) return { reset: false };
      sweepTemps(dbPath);
      if (!said) {
        said = true;
        process.stderr.write(
          `codeplumb: the index was built by an older version of CodePlumb (schema ${found}, now ${SCHEMA_VERSION}); rebuilding it\n`,
        );
      }
      const embedded = hasEmbeddings(dbPath);
      let carried: CarryResult[] | undefined;
      try {
        carried = carryAndRemove(dbPath, lock, opts);
      } catch (err) {
        if (err instanceof SimulatedCrash) {
          crashed = true;
          throw err;
        }
        const v = versionNow(dbPath);
        if (lock.holds() && v !== undefined && v !== "unknown" && v !== SCHEMA_VERSION) {
          removeStore(dbPath);
          process.stderr.write("codeplumb: could not keep descriptions and overviews from the old index\n");
          if (embedded) process.stderr.write(EMBEDDINGS_DROPPED);
          return { reset: true, found };
        }
      }
      if (carried !== undefined) {
        const line = describeCarry(carried);
        if (line) process.stderr.write(line);
        if (embedded) process.stderr.write(EMBEDDINGS_DROPPED);
        return carried.length > 0 ? { reset: true, found, carried } : { reset: true, found };
      }
      // Abandoned (the lock or the store changed under this process): wait on whoever took over, within the deadline.
    } finally {
      if (!crashed) lock.release();
    }
  }
}

/** One accurate line for an index that cannot be opened to read its version. */
function unreadableIndex(dbPath: string, err: unknown): ResetBlockedError {
  const code = (err as { code?: string }).code ?? "";
  const msg = err instanceof Error ? err.message : String(err);
  if (code.startsWith("SQLITE_READONLY") || code === "EACCES" || code === "EPERM")
    return new ResetBlockedError(
      `cannot write to the data directory ${dirname(dbPath)}, so the index cannot be rebuilt; check its permissions`,
    );
  if (code === "SQLITE_NOTADB" || code.startsWith("SQLITE_CORRUPT"))
    return new ResetBlockedError(
      `the index file ${dbPath} cannot be read as a database (${msg}); it may be damaged: move it aside (for example to ${dbPath}.damaged) and run the command again`,
    );
  return new ResetBlockedError(`cannot open the index at ${dbPath} (${msg}); try again in a minute`);
}
