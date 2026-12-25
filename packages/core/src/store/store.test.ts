import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { build } from "tsup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EdgeRecord, FileRecord, SymbolRecord } from "../types.js";
import { openStore, SCHEMA_VERSION, StaleStoreError, splitIdentifier } from "./index.js";
import type { Store } from "./repo.js";
import { SCHEMA } from "./schema.js";

const here = dirname(fileURLToPath(import.meta.url));

const file = (id: string, extra: Partial<FileRecord> = {}): FileRecord => ({
  id: `file:repo:${id}`,
  path: id,
  lang: "typescript",
  workspaceId: "ws:repo:.",
  contentHash: `h-${id}`,
  mtimeMs: 1,
  deleted: false,
  ...extra,
});
const sym = (path: string, name: string, extra: Partial<SymbolRecord> = {}): SymbolRecord => ({
  id: `sym:repo:${path}#${name}`,
  fileId: `file:repo:${path}`,
  name,
  kind: "function",
  lang: "typescript",
  exported: true,
  signature: `function ${name}()`,
  startLine: 1,
  endLine: 3,
  loc: 3,
  complexity: 1,
  stmtCount: 1,
  exactHash: `e-${name}`,
  shapeHash: `s-${name}`,
  minhash: Uint32Array.from({ length: 64 }, (_, i) => (i * 2654435761) >>> 0),
  ...extra,
});
const edge = (path: string, src: string, dst: string): EdgeRecord => ({
  src,
  dst,
  kind: "calls",
  confidence: "high",
  count: 2,
  evidence: ["a.ts:1"],
  fileId: `file:repo:${path}`,
});

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeplumb-store-"));
  store = openStore(join(dir, "nested", "codeplumb.db"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("openStore", () => {
  it("creates every spec table and sets pragmas", () => {
    const names = (
      store.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table')").all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    for (const t of [
      "meta",
      "workspaces",
      "files",
      "symbols",
      "edges",
      "descriptions",
      "backlog",
      "usage_log",
      "overviews",
      "fts_symbols",
      "recipe_sites",
      "recipe_rule_stats",
      "recipe_rules",
      "recipe_work",
    ]) {
      expect(names).toContain(t);
    }
    expect(names).toContain("vec_descriptions"); // created by openStore when sqlite-vec loads
    expect(names).toContain("vec_code");
    expect(store.getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
    expect(SCHEMA_VERSION).toBe(28);
    expect(store.db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(store.db.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(store.db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(store.db.pragma("synchronous", { simple: true })).toBe(1);
  });

  it("is reopenable and throws StaleStoreError for a newer version", () => {
    const p = join(dir, "again.db");
    const s = openStore(p);
    s.setMeta("schema_version", "99");
    s.close();
    expect(() => openStore(p)).toThrow(StaleStoreError);
    const raw = new Database(p);
    raw.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION));
    raw.close();
    openStore(p).close();
  });

  it("files.lines is a column of a new store and round-trips", () => {
    const cols = (store.db.prepare("PRAGMA table_info(files)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toContain("lines");
    store.replaceFile("main", file("a.ts", { lines: 700 }), [], []);
    store.replaceFile("main", file("b.ts"), [], []);
    expect(store.effectiveFile("file:repo:a.ts")?.lines).toBe(700);
    expect(store.effectiveFile("file:repo:b.ts")?.lines).toBeUndefined();
    // Written again without a count (a file whose text was not read), the old number does not stay.
    store.replaceFile("main", file("a.ts"), [], []);
    expect(store.effectiveFile("file:repo:a.ts")?.lines).toBeUndefined();
  });

  it("a store of the same schema version without files.lines gets the column in place, rows intact", () => {
    const p = join(dir, "before-lines.db");
    const old = new Database(p);
    old.exec(SCHEMA.replace("lang TEXT NOT NULL, lines INTEGER,", "lang TEXT NOT NULL,"));
    old.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    old
      .prepare(
        "INSERT INTO files(id, layer, repo, path, workspace_id, content_hash, mtime_ms, deleted, directives, lang) VALUES (?, 'main', 'repo', 'old.ts', 'ws:repo:.', 'h-old', 5, 0, '[]', 'typescript')",
      )
      .run("file:repo:old.ts");
    expect(
      (old.prepare("PRAGMA table_info(files)").all() as { name: string }[]).map((c) => c.name),
    ).not.toContain("lines");
    old.close();

    const s = openStore(p); // no StaleStoreError: the version is the current one
    try {
      expect(s.getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
      const cols = (s.db.prepare("PRAGMA table_info(files)").all() as { name: string }[]).map((c) => c.name);
      expect(cols).toContain("lines");
      const row = s.effectiveFile("file:repo:old.ts");
      expect(row).toMatchObject({ id: "file:repo:old.ts", path: "old.ts", contentHash: "h-old", mtimeMs: 5 });
      expect(row?.lines).toBeUndefined(); // NULL until the file is indexed again
      s.replaceFile("main", file("old.ts", { lines: 12 }), [], []);
      expect(s.effectiveFile("file:repo:old.ts")?.lines).toBe(12);
    } finally {
      s.close();
    }
    openStore(p).close(); // a store that has the column opens unchanged
  });

  it("files.directives round-trips", () => {
    const cols = (store.db.prepare("PRAGMA table_info(files)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toContain("directives");
    store.replaceFile("main", file("a.tsx", { directives: ["use client"] }), [], []);
    store.replaceFile("main", file("b.ts"), [], []);
    expect(store.effectiveFile("file:repo:a.tsx")?.directives).toEqual(["use client"]);
    expect(store.effectiveFile("file:repo:b.ts")?.directives).toBeUndefined();
    expect(store.effectiveFile("file:repo:missing.ts")).toBeUndefined();
    // A working row overrides main, and a deleted working row hides the file.
    store.replaceFile("working", file("a.tsx"), [], []);
    expect(store.effectiveFile("file:repo:a.tsx")?.directives).toBeUndefined();
    store.markDeleted("working", "file:repo:a.tsx");
    expect(store.effectiveFile("file:repo:a.tsx")).toBeUndefined();
  });

  it("meta round-trips and overwrites", () => {
    expect(store.getMeta("k")).toBeUndefined();
    store.setMeta("k", "abc");
    store.setMeta("k", "def");
    expect(store.getMeta("k")).toBe("def");
  });

  it("keeps a root and a head per repo; repo() is the only repo, or the one the store was opened for", () => {
    expect(() => store.repo()).toThrow(/not indexed/);
    store.upsertRepo("a/api", "/w/api");
    expect(store.repo()).toBe("a/api");
    store.upsertRepo("web", "/w/web");
    expect(() => store.repo()).toThrow(/several repos/);
    store.setHeadSha("web", "abc");
    store.setHeadSha("web", "def");
    expect(store.headSha("web")).toBe("def");
    expect(store.headSha("a/api")).toBeUndefined();
    expect(store.repoRoot("web")).toBe("/w/web");
    store.upsertRepo("web"); // keeps the root it has
    expect(store.listRepos()).toEqual([
      { name: "a/api", root: "/w/api", headSha: null },
      { name: "web", root: "/w/web", headSha: "def" },
    ]);
    const second = openStore(join(dir, "nested", "codeplumb.db"), { repo: "web" });
    expect(second.repo()).toBe("web");
    expect(second.headSha()).toBe("def");
    second.close();
  });

  it("removeReposExcept deletes every row of the repos it is not given and nothing else", () => {
    const put = (repo: string, path: string): void => {
      store.upsertRepo(repo, `/w/${repo}`);
      const f: FileRecord = {
        id: `file:${repo}:${path}`,
        path,
        lang: "typescript",
        workspaceId: `ws:${repo}:.`,
        contentHash: "h",
        mtimeMs: 1,
        deleted: false,
      };
      const s = { ...sym(path, "f"), id: `sym:${repo}:${path}#f`, fileId: f.id };
      store.upsertWorkspaces([
        {
          id: `ws:${repo}:.`,
          name: repo,
          dir: ".",
          kind: "unknown",
          frameworks: [],
          deps: [],
          exportsMap: null,
        },
      ]);
      store.replaceFile("main", f, [s], [{ ...edge(path, s.id, s.id), fileId: f.id }]);
      store.fts.upsert(s.id, { nameTokens: "f", suggestedName: "", path, behavior: "", searchTerms: "" });
    };
    put("api", "a.ts");
    put("web", "a.ts");
    expect(store.removeReposExcept(["web"])).toEqual(["api"]);
    expect(store.listRepos().map((r) => r.name)).toEqual(["web"]);
    expect(store.listWorkspaces().map((w) => w.id)).toEqual(["ws:web:."]);
    expect(store.effectiveFiles().map((f) => f.id)).toEqual(["file:web:a.ts"]);
    expect(store.effectiveSymbols().map((x) => x.id)).toEqual(["sym:web:a.ts#f"]);
    expect(store.effectiveEdges()).toHaveLength(1);
    const fts = store.db.prepare("SELECT symbol_id FROM fts_symbols").all();
    expect(fts).toEqual([{ symbol_id: "sym:web:a.ts#f" }]);
    expect(store.removeReposExcept(["web"])).toEqual([]);
  });

  it("upserts workspaces with JSON columns", () => {
    const w = {
      id: "ws:repo:.",
      name: "root",
      dir: ".",
      kind: "app" as const,
      frameworks: ["react"],
      deps: ["zod"],
      exportsMap: [{ subpath: ".", target: "./index.js" }],
    };
    store.upsertWorkspaces([w]);
    store.upsertWorkspaces([{ ...w, kind: "package" }]);
    const rows = store.db.prepare("SELECT * FROM workspaces").all() as Record<string, string>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("package");
    expect(JSON.parse(rows[0]?.frameworks ?? "")).toEqual(["react"]);
    expect(JSON.parse(rows[0]?.exports_map ?? "")).toEqual([{ subpath: ".", target: "./index.js" }]);
  });

  it("listWorkspaces returns records ordered by id", () => {
    const base = { dir: ".", kind: "package" as const, frameworks: [], deps: [], exportsMap: null };
    store.upsertWorkspaces([
      { ...base, id: "ws:repo:b", name: "b", deps: ["a"] },
      { ...base, id: "ws:repo:a", name: "a", exportsMap: [{ subpath: ".", target: "./x.js" }] },
    ]);
    const list = store.listWorkspaces();
    expect(list.map((w) => w.id)).toEqual(["ws:repo:a", "ws:repo:b"]);
    expect(list[0]?.exportsMap).toEqual([{ subpath: ".", target: "./x.js" }]);
    expect(list[1]?.deps).toEqual(["a"]);
  });
});

describe("effective view", () => {
  const seedMain = () => {
    store.replaceFile(
      "main",
      file("a.ts"),
      [sym("a.ts", "foo"), sym("a.ts", "bar", { exported: false, kind: "const" })],
      [edge("a.ts", "sym:repo:a.ts#foo", "sym:repo:a.ts#bar")],
    );
    store.replaceFile("main", file("b.ts"), [sym("b.ts", "baz")], []);
  };

  it("main only, sorted by id, with round-tripped fields", () => {
    seedMain();
    expect(store.effectiveFiles().map((f) => f.id)).toEqual(["file:repo:a.ts", "file:repo:b.ts"]);
    const syms = store.effectiveSymbols();
    expect(syms.map((s) => s.id)).toEqual(["sym:repo:a.ts#bar", "sym:repo:a.ts#foo", "sym:repo:b.ts#baz"]);
    const foo = store.getSymbol("sym:repo:a.ts#foo");
    expect(foo).toEqual(sym("a.ts", "foo"));
    expect(foo?.minhash).toBeInstanceOf(Uint32Array);
    expect(foo?.minhash.length).toBe(64);
    expect(store.effectiveEdges()).toEqual([edge("a.ts", "sym:repo:a.ts#foo", "sym:repo:a.ts#bar")]);
    const blob = store.db.prepare("SELECT minhash FROM symbols LIMIT 1").get() as {
      minhash: Buffer;
    };
    expect(blob.minhash.length).toBe(256);
  });

  it("filters", () => {
    seedMain();
    expect(store.effectiveSymbols({ fileId: "file:repo:b.ts" }).map((s) => s.name)).toEqual(["baz"]);
    expect(store.effectiveSymbols({ kind: ["const"] }).map((s) => s.name)).toEqual(["bar"]);
    expect(store.effectiveSymbols({ exported: false }).map((s) => s.name)).toEqual(["bar"]);
    expect(store.effectiveSymbols({ exported: true })).toHaveLength(2);
    expect(store.effectiveEdges({ src: "sym:repo:a.ts#foo" })).toHaveLength(1);
    expect(store.effectiveEdges({ dst: "sym:repo:nope" })).toHaveLength(0);
    expect(store.effectiveEdges({ kind: ["imports"] })).toHaveLength(0);
    expect(store.effectiveEdges({ kind: ["calls", "imports"] })).toHaveLength(1);
  });

  it("working row overrides main for that file only", () => {
    seedMain();
    store.replaceFile(
      "working",
      file("a.ts", { contentHash: "new" }),
      [sym("a.ts", "foo", { signature: "function foo(x)" })],
      [],
    );
    expect(store.effectiveFiles().find((f) => f.id === "file:repo:a.ts")?.contentHash).toBe("new");
    expect(store.effectiveSymbols().map((s) => s.id)).toEqual(["sym:repo:a.ts#foo", "sym:repo:b.ts#baz"]);
    expect(store.getSymbol("sym:repo:a.ts#foo")?.signature).toBe("function foo(x)");
    expect(store.getSymbol("sym:repo:a.ts#bar")).toBeUndefined();
    expect(store.effectiveEdges()).toEqual([]);
  });

  it("working delete hides main rows; clearWorking restores main", () => {
    seedMain();
    store.markDeleted("working", "file:repo:a.ts");
    expect(store.effectiveFiles().map((f) => f.id)).toEqual(["file:repo:b.ts"]);
    expect(store.effectiveSymbols().map((s) => s.id)).toEqual(["sym:repo:b.ts#baz"]);
    expect(store.effectiveEdges()).toEqual([]);
    expect(store.getSymbol("sym:repo:a.ts#foo")).toBeUndefined();
    // main rows physically remain
    expect(store.db.prepare("SELECT count(*) c FROM symbols WHERE layer='main'").get()).toEqual({
      c: 3,
    });
    store.clearWorking("file:repo:a.ts");
    expect(store.effectiveFiles()).toHaveLength(2);
    expect(store.effectiveSymbols()).toHaveLength(3);
    expect(store.effectiveEdges()).toHaveLength(1);
  });

  it("clearWorking() with no argument clears all working rows", () => {
    seedMain();
    store.replaceFile("working", file("a.ts"), [sym("a.ts", "other")], []);
    store.markDeleted("working", "file:repo:b.ts");
    store.replaceFile("working", file("c.ts"), [sym("c.ts", "only")], []);
    store.clearWorking();
    expect(store.effectiveFiles().map((f) => f.id)).toEqual(["file:repo:a.ts", "file:repo:b.ts"]);
    expect(store.effectiveSymbols()).toHaveLength(3);
    expect(store.db.prepare("SELECT count(*) c FROM files WHERE layer='working'").get()).toEqual({
      c: 0,
    });
  });

  it("markDeleted on main removes the file from the view", () => {
    seedMain();
    store.markDeleted("main", "file:repo:a.ts");
    expect(store.effectiveFiles().map((f) => f.id)).toEqual(["file:repo:b.ts"]);
    expect(store.effectiveSymbols()).toHaveLength(1);
    store.markDeleted("working", "file:repo:never-seen.ts");
    expect(store.effectiveFiles().map((f) => f.id)).toEqual(["file:repo:b.ts"]);
  });

  it("replaceFile is idempotent and removes stale rows", () => {
    seedMain();
    const snap = () => [store.effectiveFiles(), store.effectiveSymbols(), store.effectiveEdges()];
    const before = snap();
    seedMain();
    seedMain();
    expect(snap()).toEqual(before);
    store.replaceFile("main", file("a.ts"), [sym("a.ts", "foo")], []);
    expect(store.effectiveSymbols({ fileId: "file:repo:a.ts" }).map((s) => s.name)).toEqual(["foo"]);
    expect(store.effectiveEdges()).toEqual([]);
    expect(store.effectiveSymbols({ fileId: "file:repo:b.ts" })).toHaveLength(1);
  });

  it("tx rolls back on throw and nests", () => {
    expect(() =>
      store.tx(() => {
        store.setMeta("k", "v");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.getMeta("k")).toBeUndefined();
    expect(store.tx(() => store.tx(() => 7))).toBe(7);
  });
});

describe("fts", () => {
  it("upserts and removes rows", () => {
    const row = {
      nameTokens: "parse http",
      suggestedName: "",
      path: "a.ts",
      behavior: "parses",
      searchTerms: "parser",
    };
    store.fts.upsert("sym:repo:a.ts#x", row);
    store.fts.upsert("sym:repo:a.ts#x", { ...row, behavior: "changed" });
    const count = () =>
      store.db.prepare("SELECT count(*) c FROM fts_symbols WHERE symbol_id = 'sym:repo:a.ts#x'").get();
    expect(count()).toEqual({ c: 1 });
    expect(
      store.db.prepare("SELECT behavior FROM fts_symbols WHERE fts_symbols MATCH 'changed'").get(),
    ).toEqual({ behavior: "changed" });
    store.fts.remove("sym:repo:a.ts#x");
    expect(count()).toEqual({ c: 0 });
  });
});

describe("schema", () => {
  const norm = (sql: string) =>
    sql
      .split("\n")
      .map((l) => l.replace(/--.*$/, "").trim())
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ");

  it("SCHEMA equals schema.sql", () => {
    expect(SCHEMA).toBe(readFileSync(join(here, "schema.sql"), "utf8"));
  });

  it("SCHEMA equals the SQL block of spec section 9", () => {
    const spec = readFileSync(join(here, "../../../../docs/SPEC.md"), "utf8");
    const sec = spec.split("## 9. SQLite schema")[1] ?? "";
    const block = /```sql\n([\s\S]*?)```/.exec(sec)?.[1] ?? "";
    expect(norm(SCHEMA)).toBe(norm(block));
  });
});

describe("adapter nodes", () => {
  it("keeps adapter nodes per file and layer, like symbols", () => {
    const s = openStore(":memory:");
    const node = (id: string, label: string) => ({
      id,
      kind: "route",
      ws: "ws:repo:a",
      label,
      fileId: "file:repo:r.tsx",
      data: { urlPath: label },
    });
    s.replaceFile("main", file("r.tsx"), [], [], [node("route:a:/", "/")]);
    expect(s.effectiveAdapterNodes().map((n) => n.label)).toEqual(["/"]);
    // A working row for the same file wins over main: the main node is hidden.
    s.replaceFile("working", file("r.tsx"), [], [], [node("route:a:/x", "/x")]);
    expect(s.effectiveAdapterNodes().map((n) => n.id)).toEqual(["route:a:/x"]);
    expect(s.effectiveAdapterNodes({ kind: "other" })).toEqual([]);
    s.clearWorking("file:repo:r.tsx");
    expect(s.effectiveAdapterNodes().map((n) => n.id)).toEqual(["route:a:/"]);
    // A working delete hides the main file and so its nodes.
    s.markDeleted("working", "file:repo:r.tsx");
    expect(s.effectiveAdapterNodes()).toEqual([]);
    s.clearWorking();
    // Replacing a file without nodes drops its old ones.
    s.replaceFile("main", file("r.tsx"), [], []);
    expect(s.effectiveAdapterNodes()).toEqual([]);
    s.close();
  });
});

describe("splitIdentifier", () => {
  it.each([
    ["parseHTTPResponse2xx", ["parse", "http", "response", "2", "xx"]],
    ["snake_case_name", ["snake", "case", "name"]],
    ["PascalCase", ["pascal", "case"]],
    ["useAuth", ["use", "auth"]],
    ["$weird__id", ["weird", "id"]],
    ["", []],
    ["ABC", ["abc"]],
    ["ABCd", ["ab", "cd"]],
    ["Ab", ["ab"]],
    ["aBc", ["a", "bc"]],
    ["x2Y", ["x", "2", "y"]],
    ["IOError", ["io", "error"]],
  ])("%s", (input, expected) => {
    expect(splitIdentifier(input)).toEqual(expected);
  });

  it("takes linear time on a long run of capitals", () => {
    const t0 = performance.now();
    expect(splitIdentifier(`${"A".repeat(200_000)}_`)).toEqual(["a".repeat(200_000)]);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe("concurrent writers", () => {
  it("two worker threads writing at once neither corrupt nor throw SQLITE_BUSY", async () => {
    // Workers cannot load .ts, so bundle the store once into a temp dir.
    const out = join(dir, "bundle");
    mkdirSync(out, { recursive: true });
    await build({
      entry: { store: join(here, "index.ts") },
      outDir: out,
      format: ["esm"],
      platform: "node",
      target: "node22",
      external: ["better-sqlite3"],
      silent: true,
      dts: false,
      config: false,
    });
    symlinkSync(join(here, "../../node_modules"), join(out, "node_modules"), "dir");
    const workerPath = join(out, "worker.mjs");
    writeFileSync(
      workerPath,
      `import { parentPort, workerData } from "node:worker_threads";
import { openStore } from "./store.js";
const s = openStore(workerData.db);
const mh = new Uint32Array(64);
for (let i = 0; i < workerData.n; i++) {
  const path = workerData.tag + i + ".ts";
  s.replaceFile("main", { id: "file:repo:" + path, path, lang: "typescript", workspaceId: null, contentHash: "h", mtimeMs: 1, deleted: false },
    [{ id: "sym:repo:" + path + "#f", fileId: "file:repo:" + path, name: "f", kind: "function", lang: "typescript", exported: true, signature: "",
       startLine: 1, endLine: 1, loc: 1, complexity: 1, stmtCount: 1, exactHash: "e", shapeHash: "s", minhash: mh }], []);
  s.setMeta("last_" + workerData.tag, String(i));
}
s.close();
parentPort.postMessage("done");
`,
    );
    const dbPath = join(dir, "shared.db");
    openStore(dbPath).close(); // pre-create; the first-open race is covered below
    const n = 150;
    const run = (tag: string) =>
      new Promise<void>((resolve, reject) => {
        const w = new Worker(workerPath, { workerData: { db: dbPath, tag, n } });
        w.on("message", () => resolve());
        w.on("error", reject);
        w.on("exit", (c) => c !== 0 && reject(new Error(`worker exit ${c}`)));
      });
    await Promise.all([run("a"), run("b")]);
    const s = openStore(dbPath);
    expect(s.effectiveFiles()).toHaveLength(n * 2);
    expect(s.effectiveSymbols()).toHaveLength(n * 2);
    expect(s.db.pragma("integrity_check", { simple: true })).toBe("ok");
    s.close();
  }, 60_000);
});
