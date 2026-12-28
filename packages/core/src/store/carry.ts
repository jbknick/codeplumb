import { existsSync, rmSync, statSync } from "node:fs";
import Database from "better-sqlite3";

/** A carried table: what is copied across a schema reset, and how it reads in the message. */
interface CarriedTable {
  table: string;
  /** Narrows the rows carried (SQL on the old table's columns). */
  where?: string;
  singular: string;
  plural: string;
  /** An append-only log whose integer `id` names nothing, so a merge of two copies matches rows by content. */
  log?: boolean;
}

/**
 * The tables that do not come from the source files and cannot be rebuilt by indexing (spec section 9): the
 * model-written descriptions and overviews, the recipe rule drafts with the queued reviews of those drafts, the
 * description backlog, the usage log, and the rows of `meta` that record a choice (the `core.hooksPath` that
 * `hooks install` replaced, and what the recipe workers skipped). Every other table and `meta` row is rebuilt by
 * indexing, or is a cache, and goes with the old store.
 */
export const CARRIED: readonly CarriedTable[] = [
  { table: "descriptions", singular: "function description", plural: "function descriptions" },
  { table: "overviews", singular: "overview", plural: "overviews" },
  { table: "recipe_rules", singular: "recipe rule draft", plural: "recipe rule drafts" },
  {
    // The review of a drafted rule is queued only when the draft is submitted; nothing re-queues it, so the draft would
    // wait forever without it. Drift and update items are recomputed by the next heal and are not carried.
    table: "recipe_work",
    where: "task = 'review' AND target LIKE 'rule:%' AND status <> 'done'",
    singular: "queued recipe rule review",
    plural: "queued recipe rule reviews",
  },
  {
    table: "backlog",
    singular: "function waiting for a description",
    plural: "functions waiting for a description",
  },
  { table: "usage_log", singular: "usage record", plural: "usage records", log: true },
  {
    table: "meta",
    where: "key GLOB 'prev_hooks_path*' OR key GLOB 'recipe:dismissed:*' OR key GLOB 'recipe:gaps:*'",
    singular: "saved setting",
    plural: "saved settings",
  },
];

/** What the carry did for one table. `lost` counts rows the target could not take; `failed` is a table skipped whole. */
export interface CarryResult {
  table: string;
  kept: number;
  lost: number;
  failed: boolean;
}

/** The `table` of a result that stands for a waiting carry file of an earlier reset that could not be read. */
export const EARLIER_CARRY = "(earlier carry file)";

/** The file a schema reset leaves the carried rows in until the next store is created: `codeplumb.db.carry`. */
export const carryPath = (dbPath: string): string => `${dbPath}.carry`;

/** The kind `sqlite_master` gives `name` (`table`, `view`, ...); undefined when nothing has that name. */
export function kindOf(db: Database.Database, name: string): string | undefined {
  return (
    db.prepare("SELECT type FROM sqlite_master WHERE name = ?").get(name) as { type: string } | undefined
  )?.type;
}

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((r) => r.name);
}

/**
 * Copies the columns `table` has in both databases, by name, in one transaction on `to`. `INSERT OR IGNORE` skips a row
 * the target's constraints turn away (a NOT NULL column the source lacks, a CHECK, a duplicate key) and keeps the rest;
 * any other failure rolls the table back and skips it. `from` is only read. Undefined: nothing to carry.
 */
function carryTable(
  from: Database.Database,
  to: Database.Database,
  spec: CarriedTable,
  merging: boolean,
): CarryResult | undefined {
  const kind = kindOf(from, spec.table);
  if (kind === undefined) return undefined;
  // Only a real table is read: a view of that name (a file made by hand) could run any query or never finish.
  if (kind !== "table" || kindOf(to, spec.table) !== "table")
    return { table: spec.table, kept: 0, lost: 0, failed: true };
  const fromCols = columnsOf(from, spec.table);
  if (fromCols.length === 0) return undefined;
  const where = spec.where ? ` WHERE ${spec.where}` : "";
  let total = 0;
  try {
    total = (from.prepare(`SELECT count(*) AS n FROM "${spec.table}"${where}`).get() as { n: number }).n;
    if (total === 0) return undefined;
    const common = columnsOf(to, spec.table).filter((c) => fromCols.includes(c));
    if (common.length === 0) return { table: spec.table, kept: 0, lost: total, failed: true };
    if (merging && spec.log)
      return { table: spec.table, kept: mergeLog(from, to, spec.table, common), lost: 0, failed: false };
    const list = common.map((c) => `"${c}"`).join(", ");
    const insert = to.prepare(
      `INSERT OR IGNORE INTO "${spec.table}" (${list}) VALUES (${common.map(() => "?").join(", ")})`,
    );
    const select = from.prepare(`SELECT ${list} FROM "${spec.table}"${where}`).raw();
    let kept = 0;
    to.transaction(() => {
      for (const row of select.iterate()) kept += insert.run(row as unknown[]).changes;
    })();
    return { table: spec.table, kept, lost: total - kept, failed: false };
  } catch {
    return { table: spec.table, kept: 0, lost: total, failed: true };
  }
}

/**
 * Adds to `to` the rows of a log that it does not hold yet, comparing `columns` (those both databases have). The rows are
 * a multiset: a row already in `to` accounts for one row of `from`, so merging again adds nothing and two equal records
 * stay two. A row with the same id and content is matched first, then one equal in everything but the id. A new row
 * keeps its id when `to` does not use it, and gets a new one when it does. Returns the number of rows added.
 */
function mergeLog(from: Database.Database, to: Database.Database, table: string, columns: string[]): number {
  const data = columns.filter((c) => c !== "id");
  const hasId = columns.includes("id");
  const list = (cols: string[]): string => cols.map((c) => `"${c}"`).join(", ");
  const rows = from
    .prepare(`SELECT ${list(hasId ? ["id", ...data] : data)} FROM "${table}"`)
    .raw()
    .all() as unknown[][];
  const values = (row: unknown[]): unknown[] => (hasId ? row.slice(1) : row);
  const same = data.map((c) => `"${c}" IS ?`).join(" AND ") || "1";
  return to.transaction(() => {
    const exact = hasId
      ? to.prepare(`SELECT id FROM "${table}" WHERE id IS ? AND ${same}`).pluck()
      : undefined;
    const alike = to.prepare(`SELECT id FROM "${table}" WHERE ${same}`).pluck();
    const used = new Set<unknown>();
    const unmatched = rows.filter((row) => {
      const id = exact?.get(row);
      if (id === undefined) return true;
      used.add(id);
      return false;
    });
    const missing = unmatched.filter((row) => {
      for (const id of alike.iterate(values(row))) {
        if (used.has(id)) continue;
        used.add(id);
        return false;
      }
      return true;
    });
    const marks = (cols: string[]): string => cols.map(() => "?").join(", ");
    const withId = ["id", ...data];
    const taken = to.prepare(`SELECT 1 FROM "${table}" WHERE id = ?`);
    const insert = to.prepare(`INSERT INTO "${table}" (${list(data)}) VALUES (${marks(data)})`);
    const insertWithId = to.prepare(`INSERT INTO "${table}" (${list(withId)}) VALUES (${marks(withId)})`);
    // Rows that keep their id go in first, so that a newly numbered row cannot take the id of one of them.
    const renumbered: unknown[][] = [];
    for (const row of missing) {
      if (hasId && !taken.get(row[0])) insertWithId.run(row);
      else renumbered.push(values(row));
    }
    for (const row of renumbered) insert.run(row);
    return missing.length;
  })();
}

/** Copies every carried table from `from` into `to`; the tables with nothing to carry have no entry. Never throws. */
export function carryTables(from: Database.Database, to: Database.Database, merging = false): CarryResult[] {
  const results: CarryResult[] = [];
  for (const spec of CARRIED) {
    const r = carryTable(from, to, spec, merging);
    if (r) results.push(r);
  }
  return results;
}

/**
 * Called by `openStore` inside the transaction that creates a new store: copies the rows a schema reset left in
 * `codeplumb.db.carry`. Never throws; a carry file that cannot be read is skipped.
 */
export function absorbCarry(db: Database.Database, dbPath: string): void {
  const file = carryPath(dbPath);
  if (!existsSync(file)) return;
  let src: Database.Database | undefined;
  try {
    if (!statSync(file).isFile()) return; // a directory or a FIFO there is not ours; opening a FIFO would block
    src = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
    carryTables(src, db);
  } catch {
    // the rows are lost, the store is still created
  } finally {
    src?.close();
  }
}

/** Removes the carry file once the store that absorbed it is committed (or when it holds nothing). */
export function dropCarry(dbPath: string): void {
  for (const f of [carryPath(dbPath), `${carryPath(dbPath)}-journal`]) {
    try {
      if (existsSync(f)) rmSync(f, { force: true });
    } catch {
      // a directory or a file that cannot be removed stays; it is never read as a carry file
    }
  }
}

/** True when `codeplumb.db.carry` is a regular file (a complete carry; it is renamed into place only when whole). */
export function hasCarry(dbPath: string): boolean {
  try {
    return statSync(carryPath(dbPath)).isFile();
  } catch {
    return false;
  }
}

/** One plain line for the user: what a reset kept and what it could not; undefined when it carried nothing. */
export function describeCarry(results: CarryResult[]): string | undefined {
  const spec = (r: CarryResult): CarriedTable | undefined => CARRIED.find((c) => c.table === r.table);
  const name = (r: CarryResult, n: number): string => `${n} ${n === 1 ? spec(r)?.singular : spec(r)?.plural}`;
  const kept = results.filter((r) => r.kept > 0).map((r) => name(r, r.kept));
  const unreadable = results.some((r) => r.table === EARLIER_CARRY);
  const lost = results
    .filter((r) => r.table !== EARLIER_CARRY && (r.lost > 0 || r.failed))
    .map((r) => (r.lost > 0 ? name(r, r.lost) : (spec(r)?.plural ?? r.table)));
  if (kept.length === 0 && lost.length === 0 && !unreadable) return undefined;
  const parts: string[] = [];
  if (kept.length > 0) parts.push(`kept ${kept.join(", ")}`);
  if (lost.length > 0) parts.push(`could not keep ${lost.join(", ")}`);
  if (unreadable) parts.push("could not read the rows kept by an earlier rebuild");
  return `codeplumb: ${parts.join("; ")}\n`;
}

/** The rows now in each carried table of `db` (the tables with none are left out), as results with nothing lost. */
export function countCarried(db: Database.Database): CarryResult[] {
  const out: CarryResult[] = [];
  for (const spec of CARRIED) {
    const where = spec.where ? ` WHERE ${spec.where}` : "";
    const n = tolerantCount(db, `SELECT count(*) AS n FROM "${spec.table}"${where}`);
    if (n > 0) out.push({ table: spec.table, kept: n, lost: 0, failed: false });
  }
  return out;
}

export function tolerantCount(db: Database.Database, sql: string): number {
  try {
    return (db.prepare(sql).get() as { n: number }).n;
  } catch {
    return 0;
  }
}

/**
 * Merges the rows of the complete carry file `codeplumb.db.carry` into `to` (a store-shaped database that already holds
 * the stale store's rows): `INSERT OR IGNORE`, so a row of `to` wins on the same key and a row only the file has is kept.
 * The usage log has no key that means anything, so it is merged by content (`mergeLog`) and no record is lost.
 * Read like any carry file: a regular file, real tables only. Returns "unreadable" when it cannot be read at all.
 */
export function mergeCarryFile(dbPath: string, to: Database.Database): CarryResult[] | "unreadable" {
  let src: Database.Database | undefined;
  try {
    const file = carryPath(dbPath);
    if (!statSync(file).isFile()) return "unreadable";
    src = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
    return carryTables(src, to, true).filter((r) => r.failed);
  } catch {
    return "unreadable";
  } finally {
    src?.close();
  }
}
