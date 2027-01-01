import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { createVecTables, loadVec } from "../embed/vec.js";
import { absorbCarry, dropCarry } from "./carry.js";
import { attachOverlay } from "./overlay.js";
import { createStore, type Store } from "./repo.js";
import { SCHEMA } from "./schema.js";

/**
 * The one store schema version (spec section 9). There are no numbered migrations: a store whose `meta.schema_version`
 * is not this number is replaced by an empty one by the next non-hook command (`resetStaleStore`), which carries over the tables that do not come from the source files (spec section 9). Any change
 * that makes a full re-index necessary bumps it: a schema change, or a change to what indexing writes for unchanged
 * files (the extractor, an adapter or the resolver), because incremental indexing only rewrites changed files.
 */
export const SCHEMA_VERSION = 38;

/** The time (ms) a statement waits on another process's write lock. Hooks keep it, so that they never stall. */
const BUSY_TIMEOUT_MS = 5000;
/**
 * The `createWaitMs` of long-running commands and servers: the creator of a new store holds the write lock while it
 * absorbs the rows a schema reset kept, which can take longer than the busy timeout with millions of them.
 */
export const LONG_CREATE_WAIT_MS = 120_000;

/** The store was built by a different version of CodePlumb (older, or newer) than this one. */
export class StaleStoreError extends Error {
  constructor(
    readonly found: number,
    readonly expected: number,
    readonly dbPath: string,
  ) {
    super(
      `The index at ${dbPath} was built by a different version of CodePlumb (schema ${found}, now ${expected}); a non-hook command rebuilds it`,
    );
    this.name = "StaleStoreError";
  }
}

/** The `meta.schema_version` of an open database; undefined when it has no `meta` table (a new file). */
function storedVersion(db: Database.Database): number | undefined {
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (!hasMeta) return undefined;
  const r = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined;
  const n = r ? Number(r.value) : 0;
  return Number.isFinite(n) ? n : 0;
}

/** The `schema_version` stored in `dbPath`; undefined when the file is missing or has no `meta` table. */
export function readSchemaVersion(dbPath: string): number | undefined {
  if (!existsSync(dbPath)) return undefined;
  let db: Database.Database;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
  } catch (err) {
    // Another process deleted the store between the check and the open (a reset): it is gone.
    if (!existsSync(dbPath)) return undefined;
    throw err;
  }
  try {
    return storedVersion(db);
  } finally {
    db.close();
  }
}

/** A `meta` value of the store in `dbPath`; undefined when the file, the `meta` table or the key is missing. */
export function readMeta(dbPath: string, key: string): string | undefined {
  if (!existsSync(dbPath)) return undefined;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    const row =
      storedVersion(db) === undefined
        ? undefined
        : db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    return (row as { value: string } | undefined)?.value;
  } finally {
    db.close();
  }
}

/**
 * Switches the store to WAL. SQLite answers "database is locked" at once, without its busy handler, when another
 * connection makes the same switch (processes that open a new store together), so the wait is made here.
 */
function enableWal(db: Database.Database): void {
  const until = Date.now() + 5000;
  for (;;) {
    try {
      db.pragma("journal_mode = WAL");
      return;
    } catch (err) {
      if (!(err as { code?: string }).code?.startsWith("SQLITE_BUSY") || Date.now() >= until) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/** True when this call created the store. */
function initOrCheck(db: Database.Database, dbPath: string, vec: boolean): boolean {
  // Checked inside BEGIN IMMEDIATE so concurrent first-time openers serialize.
  return db
    .transaction(() => {
      const found = storedVersion(db);
      if (found === undefined) {
        db.exec(SCHEMA);
        if (vec) createVecTables(db);
        db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
        if (dbPath !== ":memory:") absorbCarry(db, dbPath); // the rows a schema reset kept (spec section 9)
        return true;
      }
      if (found !== SCHEMA_VERSION) throw new StaleStoreError(found, SCHEMA_VERSION, dbPath);
      return false;
    })
    .immediate();
}

/**
 * Opens (creating) the store at `dbPath` and attaches the overlay (`overlay.db`, see `overlay.ts`) as `overlay`.
 * The overlay defaults to `overlay.db` beside `dbPath`; callers that have `CodePlumbPaths` pass `paths.overlayPath`.
 * `repo` is the repo the caller works in (`paths.repo`): `store.repo()` answers it, which a store of several repos
 * cannot know on its own.
 * `createWaitMs` is the busy timeout while the store is created, for a caller that can wait for another process to
 * finish creating it. A store that already has a version, and every later statement, waits `BUSY_TIMEOUT_MS`.
 */
export function openStore(
  dbPath: string,
  opts: { overlayPath?: string; repo?: string; createWaitMs?: number } = {},
): Store {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { timeout: BUSY_TIMEOUT_MS });
  try {
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    enableWal(db);
    db.pragma("synchronous = NORMAL");
    db.pragma("foreign_keys = ON");
    // The long wait is for a store that is being created: one that has a version waits as usual.
    if (opts.createWaitMs !== undefined && storedVersion(db) === undefined)
      db.pragma(`busy_timeout = ${Math.trunc(opts.createWaitMs)}`);
    const vec = loadVec(db); // fail open: without sqlite-vec everything but vector search still works
    // A carry file never waits beside a committed current store: the creator absorbed it inside the creating transaction
    // (an opener that did not create the store waited for that commit), so what is left is removed.
    if (dbPath !== ":memory:") {
      initOrCheck(db, dbPath, vec);
      dropCarry(dbPath);
    } else initOrCheck(db, dbPath, vec);
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.prepare(
      "INSERT INTO meta(key, value) VALUES ('vec_available', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(vec ? "1" : "0");
    const overlay =
      opts.overlayPath ?? (dbPath === ":memory:" ? ":memory:" : join(dirname(dbPath), "overlay.db"));
    attachOverlay(db, overlay);
  } catch (err) {
    db.close();
    throw err;
  }
  return createStore(db, opts.repo);
}

const isUpper = (c: string): boolean => c >= "A" && c <= "Z";
const isLower = (c: string): boolean => c >= "a" && c <= "z";
const isDigit = (c: string): boolean => c >= "0" && c <= "9";

/** The end of the run from `from` while `ok` holds. */
function runEnd(id: string, from: number, ok: (c: string) => boolean): number {
  let end = from;
  while (end < id.length && ok(id.charAt(end))) end++;
  return end;
}

/**
 * Splits camelCase, PascalCase, snake_case and digits into lowercase words: a run of capitals (without the last
 * one when a lowercase letter follows it), a capital with its lowercase letters, or a run of digits. One pass; the
 * equivalent pattern `/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g` backtracks quadratically on a long run of capitals.
 */
export function splitIdentifier(id: string): string[] {
  const words: string[] = [];
  let at = 0;
  while (at < id.length) {
    const c = id.charAt(at);
    let end = at;
    if (isUpper(c)) {
      end = runEnd(id, at, isUpper);
      if (end < id.length && isLower(id.charAt(end))) {
        end = end - at > 1 ? end - 1 : runEnd(id, end, isLower);
      }
    } else if (isLower(c)) {
      end = runEnd(id, at, isLower);
    } else if (isDigit(c)) {
      end = runEnd(id, at, isDigit);
    } else {
      at++;
      continue;
    }
    words.push(id.slice(at, end).toLowerCase());
    at = end;
  }
  return words;
}
