import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { PARSE_CACHE_FILE } from "../parse/cache.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { type CarryResult, carryPath, carryTables, describeCarry } from "./carry.js";
import { readSchemaVersion, SCHEMA_VERSION } from "./db.js";
import { SCHEMA } from "./schema.js";

const LOCK_SUFFIX = ".reset-lock";
/** A reset takes well under a second on a large store; a lock older than this belongs to a process that died. */
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 40_000;

function removeStore(dbPath: string): void {
  // The sidecars go first: a WAL left beside a missing or new database file would be replayed into it.
  for (const f of [`${dbPath}-wal`, `${dbPath}-shm`, dbPath]) rmSync(f, { force: true });
  rmSync(join(dirname(dbPath), PARSE_CACHE_FILE), { force: true });
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Takes the reset lock (`codeplumb.db.reset-lock`, created exclusively). "held": this process resets. "done": another
 * process reset while this one waited, so the store is current or gone. "none": the lock file cannot be made here.
 */
function acquireLock(dbPath: string): "held" | "done" | "none" {
  const lock = `${dbPath}${LOCK_SUFFIX}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      return "held";
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return "none";
    }
    try {
      const holder = Number(readFileSync(lock, "utf8"));
      const old = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
      if (old || (Number.isInteger(holder) && holder > 0 && !alive(holder))) {
        rmSync(lock, { force: true });
        continue;
      }
    } catch {
      continue; // the holder finished between the two reads
    }
    const v = readSchemaVersion(dbPath);
    if (v === undefined || v === SCHEMA_VERSION) return "done";
    if (Date.now() > deadline) return "none";
    sleep(50);
  }
}

/**
 * Copies the carried tables of the old store into `codeplumb.db.carry` (built as `codeplumb.db.carry.tmp` and renamed
 * when complete, so a carry file that exists is whole), then deletes the old store. The old store is opened read-only
 * and is deleted only after the carry file is in place; `openStore` copies the rows into the store it creates next.
 * Throws when anything but a single table's copy fails; the caller then deletes the old store without a carry.
 */
function carryAndRemove(dbPath: string): CarryResult[] {
  const tmp = `${carryPath(dbPath)}.tmp`;
  rmSync(tmp, { force: true }); // what an earlier, interrupted reset left
  let old: Database.Database | undefined;
  let results: CarryResult[];
  try {
    old = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
    const out = new Database(tmp);
    try {
      out.exec(SCHEMA);
      results = carryTables(old, out);
    } finally {
      out.close();
    }
    if (results.some((r) => r.kept > 0)) renameSync(tmp, carryPath(dbPath));
    else rmSync(tmp, { force: true });
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  } finally {
    old?.close();
  }
  removeStore(dbPath);
  return results;
}

/**
 * Replaces a store that was built by another version of CodePlumb (spec section 9): when `codeplumb.db` exists and its
 * `meta.schema_version` is not `SCHEMA_VERSION` (an older or a newer one), says why on stderr, copies the tables that do
 * not come from the source files (descriptions, overviews, recipe rule drafts, the description backlog, the usage log:
 * the columns that exist in both versions, by name) into `codeplumb.db.carry`, and deletes `codeplumb.db`, its `-wal` and
 * `-shm` and `parse-cache.db`. A second stderr line says what was kept and what could not be. `openStore` copies the
 * carried rows into the store it creates next and deletes the carry file. If the carry fails the old store is deleted
 * without it: the reset itself never fails. The caller then goes on as on a repository with no index: the new store is
 * created by the first command that opens it, as before. (A repo whose name changed, or that left the workspace file, is
 * not a stale store: the next full index deletes the rows of every repo it was not given and keeps the rest.) Every
 * non-hook entry point calls it before it opens the store; hooks never do. A missing store, or one that is current, is
 * left untouched. Processes that reset at once take turns on a lock file.
 */
export function resetStaleStore(paths: Pick<CodePlumbPaths, "dbPath">): {
  reset: boolean;
  found?: number;
  carried?: CarryResult[];
} {
  const first = readSchemaVersion(paths.dbPath);
  if (first === undefined || first === SCHEMA_VERSION) return { reset: false };
  const lock = acquireLock(paths.dbPath);
  if (lock === "done") return { reset: false };
  try {
    const found = readSchemaVersion(paths.dbPath); // another process may have reset while this one waited
    if (found === undefined || found === SCHEMA_VERSION) return { reset: false };
    process.stderr.write(
      `codeplumb: the index was built by an older version of CodePlumb (schema ${found}, now ${SCHEMA_VERSION}); rebuilding it\n`,
    );
    let carried: CarryResult[] | undefined;
    if (lock === "held") {
      try {
        carried = carryAndRemove(paths.dbPath);
      } catch {
        carried = undefined;
      }
    }
    if (carried === undefined) {
      removeStore(paths.dbPath);
      process.stderr.write("codeplumb: could not keep descriptions and overviews from the old index\n");
      return { reset: true, found };
    }
    const line = describeCarry(carried);
    if (line) process.stderr.write(line);
    return carried.length > 0 ? { reset: true, found, carried } : { reset: true, found };
  } finally {
    if (lock === "held") rmSync(`${paths.dbPath}${LOCK_SUFFIX}`, { force: true });
  }
}
