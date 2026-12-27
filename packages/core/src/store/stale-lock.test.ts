import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openStore, resetStaleStore, SCHEMA_VERSION } from "./index.js";
import { ResetBlockedError, SimulatedCrash } from "./stale.js";

/** Version reads that fail first, as when another process is deleting the store. */
const failing = vi.hoisted(() => ({ reads: 0 }));
vi.mock("./db.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./db.js")>();
  return {
    ...real,
    readSchemaVersion: (dbPath: string) => {
      if (failing.reads > 0) {
        failing.reads--;
        throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_SHORT_READ" });
      }
      return real.readSchemaVersion(dbPath);
    },
  };
});

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../../..");
const coreDir = join(here, "../..");

let dir: string;
let dbPath: string;
let lock: string;
let stderr: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-lock-"));
  dbPath = join(dir, "codeplumb.db");
  lock = `${dbPath}.reset-lock`;
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  failing.reads = 0;
  vi.restoreAllMocks();
  chmodSync(dir, 0o755);
  rmSync(dir, { recursive: true, force: true });
});

/** A store at version 6 with `n` descriptions and one overview. */
function build(n = 3): void {
  openStore(dbPath).close();
  const db = new Database(dbPath);
  db.prepare("UPDATE meta SET value = '6' WHERE key = 'schema_version'").run();
  const ins = db.prepare("INSERT INTO descriptions(content_key, behavior) VALUES (?, ?)");
  for (let i = 0; i < n; i++) ins.run(`k${i}:2`, `does ${i}`);
  db.prepare("INSERT INTO overviews(node_id, text, input_key) VALUES ('dir:src', 'text', 'ik')").run();
  db.close();
}

function rows(table: string): Record<string, unknown>[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

const leftovers = (): string[] =>
  readdirSync(dir).filter((f) => /\.(carry|tmp|reset-lock)$|\.carry\.|-journal$/.test(f));

const versionOnDisk = (): string => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string })
      .value;
  } finally {
    db.close();
  }
};

const otherLock = JSON.stringify({ pid: process.pid, token: "someone-else" });

describe("the reset lock", () => {
  it("several processes reset one stale store at once: all exit cleanly, one resets, every row survives", async () => {
    build(200);
    const script = join(dir, "child.mts");
    writeFileSync(
      script,
      `import { openStore, resetStaleStore } from ${JSON.stringify(join(here, "index.ts"))};
const dbPath = process.argv[2] as string;
const r = resetStaleStore({ dbPath });
openStore(dbPath, { overlayPath: ":memory:" }).close();
process.stdout.write(JSON.stringify({ reset: r.reset }));
`,
    );
    const runs = Array.from(
      { length: 5 },
      () =>
        new Promise<{ code: number | null; out: string }>((resolve) => {
          const c = spawn(process.execPath, ["--import", "tsx", script, dbPath], { cwd: repoRoot });
          let out = "";
          c.stdout.on("data", (d) => {
            out += String(d);
          });
          c.on("close", (code) => resolve({ code, out }));
        }),
    );
    const done = await Promise.all(runs);
    expect(done.map((d) => d.code)).toEqual([0, 0, 0, 0, 0]);
    expect(done.filter((d) => (JSON.parse(d.out) as { reset: boolean }).reset)).toHaveLength(1);
    expect(rows("descriptions")).toHaveLength(200);
    expect(rows("overviews")).toHaveLength(1);
    expect(versionOnDisk()).toBe(String(SCHEMA_VERSION));
    expect(leftovers()).toEqual([]);
  }, 60_000);

  it("reads the version again after an I/O error from a store that is being deleted", () => {
    build();
    failing.reads = 2;
    expect(resetStaleStore({ dbPath }).reset).toBe(true);
    expect(failing.reads).toBe(0);
  });

  it("waits on a live holder younger than the limit and then fails without deleting anything", () => {
    build();
    writeFileSync(lock, otherLock);
    const t0 = Date.now();
    expect(() => resetStaleStore({ dbPath }, { waitMs: 300 })).toThrow(
      `another codeplumb process (pid ${process.pid}) is rebuilding the index; try again in a minute, or remove ${lock} if that process is not codeplumb`,
    );
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(versionOnDisk()).toBe("6");
    expect(readFileSync(lock, "utf8")).toBe(otherLock);
    expect(rows("descriptions")).toHaveLength(3);
  });

  it("takes over a live holder's lock once it is older than the limit, and a dead holder's at once", () => {
    build();
    writeFileSync(lock, otherLock);
    const past = new Date(Date.now() - 5000);
    utimesSync(lock, past, past);
    expect(resetStaleStore({ dbPath }, { takeoverMs: 1000, waitMs: 300 }).reset).toBe(true);
    expect(existsSync(lock)).toBe(false);
    rmSync(`${dbPath}.carry`, { force: true });
    build();
    writeFileSync(lock, JSON.stringify({ pid: 2147483646, token: "dead" })); // fresh, but the process is gone
    expect(resetStaleStore({ dbPath }, { waitMs: 300 }).reset).toBe(true);
  });

  it("abandons before the rename when the lock is no longer its own, and touches nothing of the other process", () => {
    build();
    // Another process took over; this one goes back to waiting on it and fails at the deadline, deleting nothing.
    expect(() =>
      resetStaleStore(
        { dbPath },
        {
          waitMs: 300,
          step: (name) => {
            if (name === "before-rename") writeFileSync(lock, otherLock);
          },
        },
      ),
    ).toThrow(ResetBlockedError);
    expect(versionOnDisk()).toBe("6");
    expect(readFileSync(lock, "utf8")).toBe(otherLock);
    expect(leftovers()).toEqual(["codeplumb.db.reset-lock"]);
  });

  it("abandons before the delete when the lock is no longer its own: the store and the other's lock stay", () => {
    build();
    expect(() =>
      resetStaleStore(
        { dbPath },
        {
          waitMs: 300,
          step: (name) => {
            if (name === "before-delete") writeFileSync(lock, otherLock);
          },
        },
      ),
    ).toThrow(ResetBlockedError);
    expect(versionOnDisk()).toBe("6");
    expect(readFileSync(lock, "utf8")).toBe(otherLock);
  });

  it("abandons when the store became current meanwhile, and leaves the new store alone", () => {
    build();
    const result = resetStaleStore(
      { dbPath },
      {
        step: (name) => {
          if (name === "before-rename") {
            rmSync(dbPath);
            openStore(dbPath).close(); // another process finished
          }
        },
      },
    );
    expect(result).toEqual({ reset: false });
    expect(versionOnDisk()).toBe(String(SCHEMA_VERSION));
    expect(leftovers()).toEqual([]);
  });

  it("a directory at the lock path fails with the clear line inside the deadline, the store untouched", () => {
    build();
    mkdirSync(lock);
    const t0 = Date.now();
    expect(() => resetStaleStore({ dbPath }, { waitMs: 300 })).toThrow(/reset lock .* cannot be read/);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(versionOnDisk()).toBe("6");
  });

  it("an unwritable data directory fails with the clear line and deletes nothing", () => {
    build();
    chmodSync(dir, 0o555);
    let error: unknown;
    try {
      resetStaleStore({ dbPath }, { waitMs: 300 });
    } catch (e) {
      error = e;
    }
    chmodSync(dir, 0o755);
    if (statSync(dir).uid === 0) return; // root can write anywhere; nothing to test
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/cannot write to the data directory/);
    expect(versionOnDisk()).toBe("6");
  });

  it("a waiter whose holder deletes the store meanwhile does not throw", () => {
    build();
    writeFileSync(lock, otherLock);
    const result = resetStaleStore(
      { dbPath },
      {
        waitMs: 5000,
        onWait: () => {
          for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });
        },
      },
    );
    expect(result).toEqual({ reset: false });
  });
});

describe("the staging file after a crash", () => {
  it("a complete carry file with a stale store whose WAL is gone is not rebuilt: rows only the WAL held survive", async () => {
    build();
    const holder = join(dir, "holder.mjs");
    writeFileSync(
      holder,
      `import { createRequire } from "node:module";
const D = createRequire(${JSON.stringify(join(coreDir, "package.json"))})("better-sqlite3");
const db = new D(process.argv[2]);
globalThis.keepAlive = db; // the engine must not collect the handle: its finalizer would close it and checkpoint the WAL
db.pragma("journal_mode = WAL");
db.pragma("wal_autocheckpoint = 0");
db.prepare("INSERT INTO descriptions(content_key, behavior) VALUES ('walonly:2', 'only in the WAL')").run();
process.stdout.write("ready");
setInterval(() => {}, 1000);
`,
    );
    const child = spawn(process.execPath, [holder, dbPath]);
    let childErr = "";
    child.stderr.on("data", (d) => {
      childErr += String(d);
    });
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    expect(existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0).toBe(true); // alive and holding the WAL
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("close", resolve));
    expect(childErr).toBe("");
    expect(existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0).toBe(true);
    // The process dies after the carry file is in place and before the old store is deleted.
    expect(() =>
      resetStaleStore(
        { dbPath },
        {
          step: (name) => {
            if (name === "before-delete") throw new SimulatedCrash("died");
          },
        },
      ),
    ).toThrow(SimulatedCrash);
    expect(existsSync(`${dbPath}.carry`)).toBe(true);
    // ...and the WAL is gone (the second unlink of the removal had run).
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    rmSync(lock, { force: true }); // a crashed process leaves its lock; this one is "dead" in the test
    expect(resetStaleStore({ dbPath }).reset).toBe(true);
    openStore(dbPath).close();
    expect(rows("descriptions").map((r) => r.content_key)).toContain("walonly:2");
    expect(rows("descriptions")).toHaveLength(4);
    expect(leftovers()).toEqual([]);
  }, 30_000);

  it("a leftover carry file beside a current store is removed on open and never absorbed into a later store", () => {
    build();
    resetStaleStore({ dbPath });
    const carry = readFileSync(`${dbPath}.carry`);
    openStore(dbPath).close(); // creates the store, absorbs, removes
    expect(existsSync(`${dbPath}.carry`)).toBe(false);
    writeFileSync(`${dbPath}.carry`, carry); // a leftover appears beside the current store
    openStore(dbPath).close();
    expect(existsSync(`${dbPath}.carry`)).toBe(false);
    rmSync(dbPath);
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    openStore(dbPath).close(); // a later store
    expect(rows("descriptions")).toEqual([]); // the leftover was gone before this store was created
  });

  it("a view named like a carried table in the carry file is skipped, and the store is created", () => {
    const carry = new Database(`${dbPath}.carry`);
    carry.exec("CREATE TABLE secret(x TEXT); INSERT INTO secret VALUES ('x');");
    carry.exec("CREATE VIEW descriptions AS SELECT x AS content_key FROM secret");
    carry.exec(
      "CREATE TABLE overviews(node_id TEXT, text TEXT); INSERT INTO overviews VALUES ('dir:a', 'kept')",
    );
    carry.close();
    openStore(dbPath).close();
    expect(rows("descriptions")).toEqual([]);
    expect(rows("overviews")).toMatchObject([{ node_id: "dir:a", text: "kept" }]);
    expect(existsSync(`${dbPath}.carry`)).toBe(false);
  });

  it("a FIFO or a directory at the carry path is skipped: the store is created and nothing hangs", () => {
    spawnSync("mkfifo", [`${dbPath}.carry`]);
    expect(statSync(`${dbPath}.carry`).isFIFO()).toBe(true);
    openStore(dbPath).close();
    expect(versionOnDisk()).toBe(String(SCHEMA_VERSION));
    rmSync(dbPath);
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    mkdirSync(`${dbPath}.carry`);
    openStore(dbPath).close();
    expect(versionOnDisk()).toBe(String(SCHEMA_VERSION));
  });

  it("a stale store with newer rows than a complete carry file keeps both sets, the store's row winning on a key; the line is printed", () => {
    build(); // k0..k2 with "does N"
    resetStaleStore({ dbPath }); // the carry file holds k0..k2 and the overview
    // An older build creates its own store at the same path and writes to it, then it goes stale again.
    const old = new Database(dbPath);
    old.exec(readFileSync(join(here, "schema.sql"), "utf8"));
    old.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '5')").run();
    old
      .prepare(
        "INSERT INTO descriptions(content_key, behavior) VALUES ('k1:2', 'newer wording'), ('new:2', 'newer row')",
      )
      .run();
    old.close();
    stderr.length = 0;
    expect(resetStaleStore({ dbPath }).reset).toBe(true);
    expect(stderr.join("")).toContain("kept 4 function descriptions, 1 overview");
    openStore(dbPath).close();
    const d = Object.fromEntries(rows("descriptions").map((r) => [r.content_key, r.behavior]));
    expect(d).toEqual({ "k0:2": "does 0", "k1:2": "newer wording", "k2:2": "does 2", "new:2": "newer row" });
    expect(rows("overviews")).toHaveLength(1);
    expect(leftovers()).toEqual([]);
  });

  it("an unreadable carry file is counted as not kept and the stale store's rows are still carried", () => {
    build();
    writeFileSync(`${dbPath}.carry`, "not a database, and not empty either");
    expect(resetStaleStore({ dbPath }).reset).toBe(true);
    expect(stderr.join("")).toContain(
      "kept 3 function descriptions, 1 overview; could not read the rows kept by an earlier rebuild\n",
    );
    expect(stderr.join("")).not.toContain("could not keep");
    openStore(dbPath).close();
    expect(rows("descriptions")).toHaveLength(3);
  });

  it("a process that abandons waits for the other, and proceeds once the other has finished", () => {
    build();
    let waits = 0;
    const result = resetStaleStore(
      { dbPath },
      {
        waitMs: 5000,
        step: (name) => {
          if (name === "before-rename") writeFileSync(lock, otherLock);
        },
        onWait: () => {
          if (waits++ === 0) {
            // the other process finishes: the store is replaced by a current one and its lock goes
            for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });
            openStore(dbPath).close();
            rmSync(lock, { force: true });
          }
        },
      },
    );
    expect(result).toEqual({ reset: false });
    expect(versionOnDisk()).toBe(String(SCHEMA_VERSION));
  });

  it("a file that is not a database fails with a line that says so, not one about permissions", () => {
    writeFileSync(
      dbPath,
      "this is not a database file, but it is long enough to be read as one by sqlite....",
    );
    expect(() => resetStaleStore({ dbPath })).toThrow(
      /cannot be read as a database \(.*\); it may be damaged: move it aside \(for example to .*codeplumb\.db\.damaged\) and run the command again/,
    );
  });
});
