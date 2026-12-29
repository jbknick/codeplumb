import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { ParsedFile } from "./index.js";

/**
 * Bump when `parseSource` output changes for the same input (new fields, different symbol ids, ...):
 * every cached entry written under another version is dropped on open.
 */
export const PARSE_CACHE_VERSION = 6;

export const PARSE_CACHE_FILE = "parse-cache.db";

interface Wire extends Omit<ParsedFile, "bodies"> {
  bodies: [string, { start: number; end: number }][];
}

export function encodeParsed(pf: ParsedFile): string {
  const wire: Wire = { ...pf, bodies: [...pf.bodies] };
  return JSON.stringify(wire);
}

export function decodeParsed(data: string): ParsedFile {
  const wire = JSON.parse(data) as Wire;
  return { ...wire, bodies: new Map(wire.bodies) };
}

/** A `ParsedFile` map that decodes cached entries on first `get`, so unread files cost nothing. */
export class LazyParsedMap extends Map<string, ParsedFile> {
  private readonly raw = new Map<string, string>();
  private readonly known = new Set<string>();
  private readonly missed = new Set<string>();
  private loader?: (fileId: string) => ParsedFile | undefined;

  setRaw(fileId: string, data: string): void {
    this.raw.set(fileId, data);
    this.known.delete(fileId);
    this.missed.delete(fileId);
  }

  /** Registers a file id that exists in the repo and can be loaded on demand via `setLoader`. */
  addKnown(fileId: string): void {
    if (!super.has(fileId) && !this.raw.has(fileId)) this.known.add(fileId);
  }

  /** Installs an on-demand loader for ids registered with `addKnown`. */
  setLoader(fn: (fileId: string) => ParsedFile | undefined): void {
    this.loader = fn;
  }

  override has(key: string): boolean {
    return super.has(key) || this.raw.has(key) || (this.known.has(key) && !this.missed.has(key));
  }

  /** Every file id, those still undecoded included (a resolver that needs all files, like Go's package index, walks these). */
  override keys(): MapIterator<string> {
    return new Set([...super.keys(), ...this.raw.keys(), ...this.known]).values();
  }

  override get(key: string): ParsedFile | undefined {
    let v = super.get(key);
    if (v === undefined) {
      const data = this.raw.get(key);
      if (data !== undefined) {
        v = decodeParsed(data);
        this.raw.delete(key);
        super.set(key, v);
        return v;
      }
      if (this.known.has(key) && !this.missed.has(key) && this.loader) {
        v = this.loader(key);
        this.known.delete(key);
        if (v !== undefined) {
          super.set(key, v);
        } else {
          this.missed.add(key);
        }
      }
    }
    return v;
  }
}

/**
 * Disposable parse results per file, keyed by file id (which carries the repo, so repos of one workspace do not meet) and validated by content hash, in a sidecar SQLite
 * file in the data dir. It is a pure accelerator: any failure to open, read or write it degrades to
 * parsing, and deleting the file is always safe. It is not part of the store schema.
 */
export class ParseCache {
  private getStmt?: Database.Statement<[string]>;
  private constructor(
    private readonly db: Database.Database,
    private readonly frozen = false,
  ) {}

  /**
   * `readonly` opens the file only to read it: its contents are never written, migrated or pruned (a missing file, or
   * one made by another version, gives undefined). SQLite may still create the empty `-shm` and `-wal` side files that
   * a WAL-mode database needs, and they stay; the cache's own file is not changed.
   */
  static open(dataDir: string, opts: { readonly?: boolean } = {}): ParseCache | undefined {
    if (opts.readonly === true) {
      try {
        const db = new Database(path.join(dataDir, PARSE_CACHE_FILE), {
          readonly: true,
          fileMustExist: true,
        });
        if ((db.pragma("user_version", { simple: true }) as number) !== PARSE_CACHE_VERSION) {
          db.close();
          return undefined;
        }
        return new ParseCache(db, true);
      } catch {
        return undefined;
      }
    }
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const db = new Database(path.join(dataDir, PARSE_CACHE_FILE), { timeout: 2000 });
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = OFF");
      const version = db.pragma("user_version", { simple: true }) as number;
      if (version !== PARSE_CACHE_VERSION) {
        db.transaction(() => {
          db.exec("DROP TABLE IF EXISTS parsed");
          db.exec("CREATE TABLE parsed(key TEXT PRIMARY KEY, hash TEXT NOT NULL, data TEXT NOT NULL)");
          db.pragma(`user_version = ${PARSE_CACHE_VERSION}`);
        }).immediate();
      }
      return new ParseCache(db);
    } catch {
      return undefined;
    }
  }

  /** Looks up a single cached file by id without scanning the whole table. */
  get(key: string): { hash: string; data: string } | undefined {
    try {
      this.getStmt ??= this.db.prepare<[string]>("SELECT hash, data FROM parsed WHERE key = ?");
      return this.getStmt.get(key) as { hash: string; data: string } | undefined;
    } catch {
      return undefined;
    }
  }

  /** file id -> { hash, data } for every cached file. */
  loadAll(): Map<string, { hash: string; data: string }> {
    const out = new Map<string, { hash: string; data: string }>();
    try {
      for (const r of this.db.prepare("SELECT key, hash, data FROM parsed").iterate() as Iterable<{
        key: string;
        hash: string;
        data: string;
      }>) {
        out.set(r.key, { hash: r.hash, data: r.data });
      }
    } catch {
      out.clear();
    }
    return out;
  }

  /** Upserts fresh entries (`key` is a file id). */
  save(entries: { key: string; hash: string; data: string }[]): void {
    if (this.frozen) return;
    try {
      this.db
        .transaction(() => {
          const up = this.db.prepare(
            "INSERT INTO parsed(key, hash, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET hash = excluded.hash, data = excluded.data",
          );
          for (const e of entries) up.run(e.key, e.hash, e.data);
        })
        .immediate();
    } catch {
      // The cache is best effort.
    }
  }

  /** Deletes the rows of every file id not in `keep` (a run that saw the whole tree of every repo). */
  prune(keep: Set<string>): void {
    if (this.frozen) return;
    try {
      this.db
        .transaction(() => {
          const del = this.db.prepare("DELETE FROM parsed WHERE key = ?");
          const rows = this.db.prepare("SELECT key FROM parsed").all() as { key: string }[];
          for (const r of rows) if (!keep.has(r.key)) del.run(r.key);
        })
        .immediate();
    } catch {
      // The cache is best effort.
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}
