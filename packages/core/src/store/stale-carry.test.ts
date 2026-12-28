import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadVec, vecToBlob } from "../embed/vec.js";
import { openStore, resetStaleStore, SCHEMA_VERSION } from "./index.js";
import { SimulatedCrash } from "./stale.js";

let dir: string;
let dbPath: string;
let stderr: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-carry-"));
  dbPath = join(dir, "codeplumb.db");
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** A store at `version` with a row in every carried table and in some derived ones; `edit` changes the raw file after. */
function build(version: number, edit?: (db: Database.Database) => void): void {
  const s = openStore(dbPath);
  s.upsertRepo("r", "/somewhere");
  s.close();
  const db = new Database(dbPath);
  db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(version));
  db.prepare("INSERT INTO meta(key, value) VALUES ('indexed_at', 'then')").run();
  db.prepare(
    "INSERT INTO descriptions(content_key, behavior, search_terms, name_fits, suggested_name, provenance, model, prompt_version, created_at) VALUES ('k1:2', 'does a thing', '[\"a\"]', 1, NULL, 'model', 'm', 'p1', '2026-01-01'), ('k2:2', 'does another', '[]', 0, 'better', 'model', 'm', 'p1', '2026-01-02')",
  ).run();
  db.prepare(
    "INSERT INTO overviews(node_id, text, input_key, model, created_at) VALUES ('dir:src', 'The src folder', 'ik', 'm', '2026-01-03')",
  ).run();
  db.prepare(
    "INSERT INTO recipe_rules(repo, rule_id, revision, rule_hash, body, shell, state, origin, drafted_by, promoted) VALUES ('r', 'rule-a', 1, 'h', '{}', 's', 'proposed', 'model', 'w1', 0)",
  ).run();
  db.prepare(
    "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status, attempts) VALUES ('review:r:rule-a@1', 'r', 'review', 'rule:rule-a@1', '{}', 0, 'pending', 0), ('drift1', 'r', 'review', 'drift:rule-a', '{}', 100, 'pending', 0), ('upd1', 'r', 'update', 'rule:rule-a', '{}', 1, 'pending', 0), ('done1', 'r', 'review', 'rule:rule-b@1', '{}', 0, 'done', 0)",
  ).run();
  db.prepare(
    "INSERT INTO backlog(content_key, symbol_id, priority, status, claimed_by, claimed_at, attempts, last_error) VALUES ('k3:2', 'sym:x', 5, 'failed', 'w', 't', 2, 'shape: bad')",
  ).run();
  db.prepare(
    "INSERT INTO usage_log(id, at, task, model, effort, functions, input_tokens, output_tokens, cost_estimate_usd, source) VALUES (7, 't', 'describe', 'm', 'low', 3, 100, 20, 0.5, 'cli')",
  ).run();
  db.prepare("INSERT INTO workspaces(id, repo, name, dir, kind) VALUES ('w', 'r', 'n', '.', 'app')").run();
  db.prepare(
    "INSERT INTO pending_files(session_id, repo, path, baseline, created_at) VALUES ('s', 'r', 'a.ts', 'b', 't')",
  ).run();
  edit?.(db);
  db.close();
}

function all(table: string): Record<string, unknown>[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

/** The files in the data directory but the overlay, which a reset leaves alone. */
function files(): string[] {
  return readdirSync(dir)
    .filter((f) => !f.startsWith("overlay.db"))
    .sort();
}

/** What the next command does after a reset: opens (and so creates) the new store. */
function reopen(): void {
  openStore(dbPath).close();
}

describe("a schema reset carries the tables that do not come from source", () => {
  it("carries the rows of meta that record a choice, and no other (#690)", () => {
    const choices = [
      "prev_hooks_path",
      "prev_hooks_path:web",
      "prev_hooks_path_scope",
      "recipe:dismissed:r",
      "recipe:gaps:r",
    ];
    build(SCHEMA_VERSION - 1, (db) => {
      const put = db.prepare("INSERT INTO meta(key, value) VALUES (?, 'v')");
      for (const key of [...choices, "recipe:template-sites:r", "prevXhooks_path", "worker_auth"])
        put.run(key);
    });
    resetStaleStore({ dbPath });
    openStore(dbPath).close();
    const keys = all("meta").map((r) => r.key as string);
    expect(
      keys.filter((k) => !["schema_version", "vec_available", "embed_model", "embed_dim"].includes(k)).sort(),
    ).toEqual(choices);
    expect(stderr.join("")).toContain("5 saved settings");
  });

  it("keeps every row of each carried table, equal, and rebuilds the derived tables", () => {
    build(6);
    const names = ["descriptions", "overviews", "recipe_rules", "backlog", "usage_log"];
    const before = Object.fromEntries(names.map((n) => [n, all(n)]));
    writeFileSync(join(dir, "parse-cache.db"), "");
    const r = resetStaleStore({ dbPath });
    expect(r).toMatchObject({ reset: true, found: 6 });
    // The old store is gone as before; the carried rows wait in one file for the store the next command creates.
    expect(files()).toEqual(["codeplumb.db.carry"]);
    reopen();
    expect(files()).toEqual(["codeplumb.db"]);
    for (const n of names) expect(all(n)).toEqual(before[n]);
    // Only the queued review of a drafted rule is carried from the work queue.
    expect(all("recipe_work").map((w) => w.id)).toEqual(["review:r:rule-a@1"]);
    for (const t of ["repos", "workspaces", "pending_files", "files", "symbols", "edges"])
      expect(all(t)).toEqual([]);
    const meta = Object.fromEntries(all("meta").map((m) => [m.key, m.value]));
    expect(meta.schema_version).toBe(String(SCHEMA_VERSION));
    expect(meta.indexed_at).toBeUndefined();
    expect(stderr.join("")).toBe(
      `codeplumb: the index was built by an older version of CodePlumb (schema 6, now ${SCHEMA_VERSION}); rebuilding it\n` +
        "codeplumb: kept 2 function descriptions, 1 overview, 1 recipe rule draft, 1 queued recipe rule review, 1 function waiting for a description, 1 usage record\n",
    );
    expect(resetStaleStore({ dbPath })).toEqual({ reset: false });
  });

  it("keeps what fits when a table gained a column, lost one with a default, or has a different shape", () => {
    build(6, (db) => {
      db.exec("ALTER TABLE descriptions ADD COLUMN retired_column TEXT");
      db.exec("UPDATE descriptions SET retired_column = 'x'");
      db.exec("ALTER TABLE backlog DROP COLUMN attempts"); // the new column has a default
      db.exec("ALTER TABLE usage_log DROP COLUMN source");
    });
    resetStaleStore({ dbPath });
    reopen();
    expect(all("descriptions").map((d) => d.content_key)).toEqual(["k1:2", "k2:2"]);
    expect(all("descriptions")[0]).not.toHaveProperty("retired_column");
    expect(all("backlog")).toEqual([
      {
        content_key: "k3:2",
        symbol_id: "sym:x",
        priority: 5,
        status: "failed",
        claimed_by: "w",
        claimed_at: "t",
        attempts: 0,
        last_error: "shape: bad",
      },
    ]);
    expect(all("usage_log")).toMatchObject([{ id: 7, task: "describe", source: null, input_tokens: 100 }]);
    expect(stderr.join("")).not.toContain("could not keep");
  });

  it("skips a table whose copy fails, keeps the others, and finishes the reset", () => {
    build(6, (db) => {
      db.exec("DROP TABLE overviews");
      db.exec("CREATE TABLE overviews(unrelated TEXT)");
      db.exec("INSERT INTO overviews VALUES ('a'), ('b')");
      db.exec("DROP TABLE recipe_work");
      db.exec("CREATE TABLE recipe_work(id TEXT, target TEXT)"); // no `task`: the filter cannot run
      db.exec("INSERT INTO recipe_work VALUES ('x', 'rule:a@1')");
      db.exec("DROP TABLE recipe_rules");
      db.exec("CREATE TABLE recipe_rules(rule_id TEXT, revision INTEGER, body TEXT)"); // no `repo`: NOT NULL in the new one
      db.exec("INSERT INTO recipe_rules VALUES ('a', 1, '{}')");
    });
    const r = resetStaleStore({ dbPath });
    expect(r.reset).toBe(true);
    reopen();
    expect(all("descriptions")).toHaveLength(2);
    expect(all("backlog")).toHaveLength(1);
    expect(all("usage_log")).toHaveLength(1);
    expect(all("overviews")).toEqual([]);
    expect(all("recipe_rules")).toEqual([]);
    expect(all("recipe_work")).toEqual([]);
    const out = stderr.join("");
    expect(out).toContain(
      "kept 2 function descriptions, 1 function waiting for a description, 1 usage record",
    );
    expect(out).toContain("could not keep 2 overviews, 1 recipe rule draft, queued recipe rule reviews");
    expect(files().filter((f) => /\.(carry|tmp|reset-lock)$/.test(f))).toEqual([]);
  });

  it("skips a table the old store does not have and prints nothing about it", () => {
    build(6, (db) => {
      db.exec("DROP TABLE overviews");
      db.exec("DELETE FROM descriptions");
      db.exec("DELETE FROM recipe_rules");
      db.exec("DELETE FROM recipe_work");
      db.exec("DELETE FROM backlog");
      db.exec("DELETE FROM usage_log");
    });
    expect(resetStaleStore({ dbPath })).toEqual({ reset: true, found: 6 });
    expect(stderr.join("")).not.toContain("kept");
    expect(files()).toEqual([]); // nothing to carry, no carry file
    reopen();
    expect(all("overviews")).toEqual([]);
  });

  it("leaves rows keyed by something the new index lacks, and never writes the old store", () => {
    build(6);
    resetStaleStore({ dbPath });
    reopen();
    expect(all("backlog").map((b) => b.symbol_id)).toEqual(["sym:x"]); // no symbol "sym:x" in the new store, not pruned
  });

  it("deletes the old store as before when the new one cannot be built, and says so", () => {
    build(6);
    mkdirSync(`${dbPath}.carry`); // a directory where the carry file must go
    expect(resetStaleStore({ dbPath })).toEqual({ reset: true, found: 6 });
    expect(existsSync(dbPath)).toBe(false);
    expect(stderr.join("")).toContain("could not keep descriptions and overviews from the old index");
  });

  it("a leftover half-built file and a dead process's lock do not stop the next reset", () => {
    build(6);
    writeFileSync(`${dbPath}.carry.2147483646.abcdef.tmp`, "half built"); // a dead process's temp file
    writeFileSync(`${dbPath}.reset-lock`, JSON.stringify({ pid: 2147483646, token: "dead" })); // no such process
    const r = resetStaleStore({ dbPath });
    expect(r).toMatchObject({ reset: true });
    reopen();
    expect(all("descriptions")).toHaveLength(2);
    expect(files().filter((f) => /\.(carry|tmp|reset-lock)$/.test(f))).toEqual([]);
  });

  it("takes over a reset lock that is older than the limit", () => {
    build(6);
    const lock = `${dbPath}.reset-lock`;
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "old" })); // a live process, but the lock is older than the limit
    const old = new Date(Date.now() - 200_000);
    utimesSync(lock, old, old);
    expect(resetStaleStore({ dbPath }, { takeoverMs: 100_000 })).toMatchObject({ reset: true });
    reopen();
    expect(all("descriptions")).toHaveLength(2);
    expect(existsSync(lock)).toBe(false);
  });

  it("a store created without a carry file starts empty, and a second store does not absorb the first one's rows", () => {
    build(6);
    resetStaleStore({ dbPath });
    reopen();
    rmSync(dbPath);
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    reopen();
    expect(all("descriptions")).toEqual([]);
  });

  /** Puts usage records straight into a database file (the store or the waiting carry file). */
  function logRecords(file: string, rows: [number, string][]): void {
    const db = new Database(file);
    const insert = db.prepare("INSERT INTO usage_log(id, at, task) VALUES (?, ?, 'describe')");
    for (const [id, at] of rows) insert.run(id, at);
    db.close();
  }

  const times = (): unknown[] =>
    all("usage_log")
      .map((r) => r.at)
      .sort();

  /** A waiting carry file with records `extra` beside record 7, and a stale index made after it. */
  function waitingBesideStale(extra: [number, string][], edit?: (db: Database.Database) => void): void {
    build(6);
    resetStaleStore({ dbPath }); // the file holds record 7 at 't'
    logRecords(`${dbPath}.carry`, extra);
    renameSync(`${dbPath}.carry`, `${dbPath}.aside`);
    build(6, edit);
    renameSync(`${dbPath}.aside`, `${dbPath}.carry`);
    stderr.length = 0;
  }

  const differing = (db: Database.Database): void => {
    db.exec("UPDATE usage_log SET at = 'index-7' WHERE id = 7");
    db.exec("INSERT INTO usage_log(id, at, task) VALUES (8, 'index-8', 'describe')");
  };

  it("keeps every usage record when the waiting file and the stale index use the same ids", () => {
    waitingBesideStale([[8, "file-8"]], differing);
    resetStaleStore({ dbPath });
    expect(stderr.join("")).toContain("4 usage records");
    reopen();
    expect(times()).toEqual(["file-8", "index-7", "index-8", "t"]);
  });

  it("adds no usage record when a reset that died before the delete runs again", () => {
    waitingBesideStale([[8, "file-8"]], differing);
    const step = (name: string) => {
      if (name === "before-delete") throw new SimulatedCrash();
    };
    expect(() => resetStaleStore({ dbPath }, { step })).toThrow(SimulatedCrash);
    rmSync(`${dbPath}.reset-lock`); // the lock of the dead process; here its pid is this one
    resetStaleStore({ dbPath });
    reopen();
    expect(times()).toEqual(["file-8", "index-7", "index-8", "t"]);
  });

  it("keeps two equal usage records of one source as two", () => {
    waitingBesideStale([
      [8, "twin"],
      [9, "twin"],
    ]);
    resetStaleStore({ dbPath });
    reopen();
    expect(times()).toEqual(["t", "twin", "twin"]);
  });

  const EMBED_LINE =
    "codeplumb: the old index had embeddings, which are not kept; once the index is rebuilt, run codeplumb embed\n";
  const embedLines = (): number => stderr.filter((l) => l === EMBED_LINE).length;

  const withVector = (table: string) => (db: Database.Database) => {
    expect(loadVec(db)).toBe(true);
    db.prepare(`INSERT INTO ${table} (content_key, embedding) VALUES ('k1:2', ?)`).run(
      vecToBlob(new Float32Array(768).fill(0.5)),
    );
  };

  it.each(["vec_code", "vec_descriptions"])("says once that the vectors of %s are not kept", (table) => {
    build(6, withVector(table));
    resetStaleStore({ dbPath });
    expect(embedLines()).toBe(1);
    expect(stderr.at(-1)).toBe(EMBED_LINE); // after the "kept ..." line
  });

  it("says nothing about embeddings when the old store had empty vector tables or none", () => {
    build(6);
    resetStaleStore({ dbPath });
    rmSync(`${dbPath}.carry`);
    build(6, (db) => {
      loadVec(db);
      db.exec("DROP TABLE vec_code");
      db.exec("DROP TABLE vec_descriptions");
    });
    resetStaleStore({ dbPath });
    expect(embedLines()).toBe(0);
  });

  it("reads no view that has the name of a vector table", () => {
    build(6, (db) => {
      loadVec(db);
      db.exec("DROP TABLE vec_code");
      db.exec("CREATE VIEW vec_code_rowids AS SELECT 1 AS rowid");
    });
    resetStaleStore({ dbPath });
    expect(embedLines()).toBe(0);
  });

  it("says that the vectors are not kept when the copy of the kept tables fails too", () => {
    build(6, withVector("vec_code"));
    mkdirSync(`${dbPath}.carry`); // a directory where the carry file must go
    resetStaleStore({ dbPath });
    expect(stderr.join("")).toContain("could not keep descriptions and overviews");
    expect(embedLines()).toBe(1);
  });
});

describe("opening a store that another process is creating", () => {
  /** Holds the write lock of a new database; told to go on, it commits 6 s later, past the usual 5 s wait. */
  const creator = `
    const Database = require(process.argv[1]);
    const db = new Database(process.argv[2]);
    db.pragma("journal_mode = WAL");
    db.exec("BEGIN IMMEDIATE");
    process.stdin.once("data", () => setTimeout(() => { db.exec("COMMIT"); process.exit(0); }, 6000));
    process.stdout.write("locked");
  `;

  it("does not give an existing store the long wait", async () => {
    openStore(dbPath).close();
    const sqlite = createRequire(import.meta.url).resolve("better-sqlite3");
    const child = spawn(process.execPath, ["-e", creator, sqlite, dbPath]);
    try {
      await once(child.stdout, "data"); // holds the write lock until told to go on
      const before = Date.now();
      expect(() => openStore(dbPath, { createWaitMs: 60_000 })).toThrow(/database is locked/);
      expect(Date.now() - before).toBeLessThan(30_000);
    } finally {
      child.kill();
    }
  }, 90_000);

  it("waits createWaitMs for the creator, then keeps the usual busy timeout", async () => {
    const sqlite = createRequire(import.meta.url).resolve("better-sqlite3");
    const child = spawn(process.execPath, ["-e", creator, sqlite, dbPath]);
    try {
      await once(child.stdout, "data");
      expect(() => openStore(dbPath, { createWaitMs: 50 })).toThrow(/database is locked/);
      child.stdin.end("go"); // the open below blocks this process; the child commits on its own clock
      const store = openStore(dbPath, { createWaitMs: 60_000 });
      expect(store.db.pragma("busy_timeout", { simple: true })).toBe(5000);
      store.close();
    } finally {
      child.kill();
    }
  }, 60_000);
});
