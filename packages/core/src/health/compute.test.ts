import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dismiss } from "../dup/index.js";
import type { Group } from "../overlay/types.js";
import { openStore, type Store } from "../store/index.js";
import type { EdgeKind, EdgeRecord, FileRecord, SymbolKind, SymbolRecord } from "../types.js";
import { computeHealth } from "./compute.js";
import { HUB_FAN_IN } from "./constants.js";
import { groupOfFile } from "./group-of-file.js";
import type { HealthMetrics, HealthScope } from "./types.js";

const REPO = "repo";
const opts = { repo: REPO, sha: "a".repeat(40), committedAt: "2026-01-01T00:00:00Z" };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function tmpStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), "codeplumb-health-"));
  const store = openStore(join(dir, "data", "codeplumb.db"));
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

const ws = (name: string): string => `ws:${REPO}:${name}`;
const sid = (path: string, name: string): string => `sym:${REPO}:${path}#${name}`;
const fid = (path: string): string => `file:${REPO}:${path}`;

interface Sym {
  name: string;
  kind?: SymbolKind;
}
interface Link {
  src: string;
  dst: string;
  kind?: EdgeKind;
  evidence?: string[];
}

/** One file with its symbols and the edges stored on it. */
function addFile(
  store: Store,
  path: string,
  workspace: string | null,
  syms: Sym[],
  edges: Link[] = [],
): void {
  const file: FileRecord = {
    id: fid(path),
    path,
    lang: "typescript",
    workspaceId: workspace,
    contentHash: path,
    mtimeMs: 0,
    deleted: false,
  };
  const records = syms.map(
    (s): SymbolRecord => ({
      id: sid(path, s.name),
      fileId: file.id,
      name: s.name,
      kind: s.kind ?? "function",
      lang: "typescript",
      exported: true,
      signature: "()",
      startLine: 1,
      endLine: 2,
      loc: 2,
      complexity: 1,
      stmtCount: 1,
      exactHash: `h-${path}-${s.name}`,
      shapeHash: "s",
      minhash: new Uint32Array(64),
    }),
  );
  const edgeRecords = edges.map(
    (e): EdgeRecord => ({
      src: e.src,
      dst: e.dst,
      kind: e.kind ?? "calls",
      confidence: "high",
      count: 1,
      evidence: e.evidence ?? [],
      fileId: file.id,
    }),
  );
  store.replaceFile("main", file, records, edgeRecords);
}

function setWorkspaces(store: Store, names: string[]): void {
  store.upsertWorkspaces(
    names.map((n) => ({
      id: ws(n),
      name: n,
      dir: n,
      kind: "package" as const,
      frameworks: [],
      deps: [],
      exportsMap: null,
    })),
  );
}

const scope = (scopes: HealthScope[], kind: HealthScope["kind"], id: string): HealthMetrics => {
  const s = scopes.find((x) => x.kind === kind && x.id === id);
  if (!s) throw new Error(`no scope ${kind} ${id}`);
  return s.metrics;
};

const G_A: Group = { id: "area-a", name: "A", selectors: [{ type: "glob", glob: "a/**" }], mayUse: null };
const G_B: Group = { id: "area-b", name: "B", selectors: [{ type: "glob", glob: "b/**" }], mayUse: null };

describe("computeHealth: functions", () => {
  it("counts function-like symbols outside tests, fixtures and generated files, per scope", () => {
    const store = tmpStore();
    setWorkspaces(store, ["a", "b"]);
    addFile(store, "a/one.ts", ws("a"), [
      { name: "f1" },
      { name: "Box", kind: "interface" },
      { name: "K", kind: "const" },
    ]);
    addFile(store, "a/two.ts", ws("a"), [
      { name: "f2", kind: "method" },
      { name: "Cmp", kind: "component" },
    ]);
    addFile(store, "b/one.ts", ws("b"), [{ name: "g1", kind: "hook" }]);
    addFile(store, "a/one.test.ts", ws("a"), [{ name: "t1" }]);
    addFile(store, "a/__tests__/x.ts", ws("a"), [{ name: "t2" }]);
    addFile(store, "a/fixtures/x.ts", ws("a"), [{ name: "t3" }]);
    addFile(store, "a/api.generated.ts", ws("a"), [{ name: "t4" }]);
    const { scopes } = computeHealth(store, [G_A, G_B], opts);
    expect(scope(scopes, "repo", REPO).functions).toBe(4);
    expect(scope(scopes, "workspace", ws("a")).functions).toBe(3);
    expect(scope(scopes, "workspace", ws("b")).functions).toBe(1);
    expect(scope(scopes, "group", "area-a").functions).toBe(3);
    expect(scope(scopes, "group", "area-b").functions).toBe(1);
  });

  it("returns the repo, then workspaces, then groups, each sorted by id, and copies sha and date", () => {
    const store = tmpStore();
    setWorkspaces(store, ["b", "a"]);
    addFile(store, "a/x.ts", ws("a"), [{ name: "f" }]);
    const snap = computeHealth(store, [G_B, G_A], opts);
    expect(snap.repo).toBe(REPO);
    expect(snap.sha).toBe(opts.sha);
    expect(snap.committed_at).toBe(opts.committedAt);
    expect(snap.scopes.map((s) => `${s.kind}:${s.id}`)).toEqual([
      `repo:${REPO}`,
      `workspace:${ws("a")}`,
      `workspace:${ws("b")}`,
      "group:area-a",
      "group:area-b",
    ]);
  });

  it("gives an empty scope zeros", () => {
    const store = tmpStore();
    setWorkspaces(store, ["a"]);
    const m = scope(computeHealth(store, [G_A], opts).scopes, "group", "area-a");
    expect(m).toEqual({
      functions: 0,
      dup_groups: 0,
      dup_functions: 0,
      dup_rate: 0,
      cross_out: 0,
      cross_in: 0,
      hubs: 0,
      max_fan_in: 0,
      avg_direct_consumers: 0,
      large_files: 0,
      max_file_lines: 0,
    });
  });

  it("carries the two file-size numbers of a scope, and neither when a counted file has no line count", () => {
    const store = tmpStore();
    setWorkspaces(store, ["a"]);
    addFile(store, "a/big.ts", ws("a"), [{ name: "big" }]);
    addFile(store, "a/small.ts", ws("a"), [{ name: "small" }]);
    store.db.prepare("UPDATE files SET lines = ? WHERE path = ?").run(700, "a/big.ts");
    store.db.prepare("UPDATE files SET lines = ? WHERE path = ?").run(50, "a/small.ts");
    const sizes = (maxLines?: number) => {
      const m = scope(
        computeHealth(store, [], { ...opts, ...(maxLines === undefined ? {} : { maxLines }) }).scopes,
        "repo",
        REPO,
      );
      return { large_files: m.large_files, max_file_lines: m.max_file_lines };
    };
    expect(sizes()).toEqual({ large_files: 1, max_file_lines: 700 });
    expect(sizes(800)).toEqual({ large_files: 0, max_file_lines: 700 });
    store.db.prepare("UPDATE files SET lines = NULL WHERE path = ?").run("a/small.ts");
    const missing = scope(computeHealth(store, [], opts).scopes, "repo", REPO);
    expect("large_files" in missing).toBe(false);
    expect("max_file_lines" in missing).toBe(false);
  });
});

describe("computeHealth: duplication", () => {
  function dupStore(): Store {
    const store = tmpStore();
    setWorkspaces(store, ["a", "b"]);
    const f = (p: string, n: string): string => sid(p, n);
    addFile(
      store,
      "a/x.ts",
      ws("a"),
      [{ name: "p" }, { name: "q" }, { name: "solo" }],
      [
        { src: f("a/x.ts", "p"), dst: f("b/y.ts", "p2"), kind: "similar_to", evidence: ["exact"] },
        { src: f("a/x.ts", "q"), dst: f("b/y.ts", "p2"), kind: "similar_to", evidence: ["near"] },
        // not counted: a vector tier, and a link to a test file
        {
          src: f("a/x.ts", "solo"),
          dst: f("b/y.ts", "other"),
          kind: "similar_to",
          evidence: ["code_vector"],
        },
        { src: f("a/x.ts", "solo"), dst: f("a/x.test.ts", "tt"), kind: "similar_to", evidence: ["exact"] },
      ],
    );
    addFile(store, "b/y.ts", ws("b"), [{ name: "p2" }, { name: "other" }]);
    addFile(store, "a/x.test.ts", ws("a"), [{ name: "tt" }]);
    return store;
  }

  it("counts exact and near groups with at least one member in the scope", () => {
    const { scopes } = computeHealth(dupStore(), [G_A, G_B], opts);
    const repo = scope(scopes, "repo", REPO);
    expect(repo).toMatchObject({ functions: 5, dup_groups: 1, dup_functions: 3, dup_rate: 0.6 });
    const a = scope(scopes, "workspace", ws("a"));
    expect(a).toMatchObject({ functions: 3, dup_groups: 1, dup_functions: 2, dup_rate: 0.6667 });
    const b = scope(scopes, "workspace", ws("b"));
    expect(b).toMatchObject({ functions: 2, dup_groups: 1, dup_functions: 1, dup_rate: 0.5 });
    expect(scope(scopes, "group", "area-b")).toMatchObject({ dup_groups: 1, dup_functions: 1 });
  });

  it("ignores a dismissed pair that was removed from the links", () => {
    const store = dupStore();
    dismiss(store, sid("a/x.ts", "p"), sid("b/y.ts", "p2"), "test");
    const repo = scope(computeHealth(store, [], opts).scopes, "repo", REPO);
    // q-p2 still link, p is left out
    expect(repo).toMatchObject({ dup_groups: 1, dup_functions: 2 });
  });

  it("ignores a dismissed pair whose link is still stored", () => {
    const store = dupStore();
    const [lo, hi] = [sid("a/x.ts", "p"), sid("b/y.ts", "p2")].sort() as [string, string];
    store.db.prepare("INSERT INTO overlay.dismissals(a, b, reason) VALUES (?, ?, ?)").run(lo, hi, "test");
    expect(store.effectiveEdges({ kind: ["similar_to"] }).length).toBeGreaterThan(2);
    const repo = scope(computeHealth(store, [], opts).scopes, "repo", REPO);
    expect(repo).toMatchObject({ dup_groups: 1, dup_functions: 2 });
  });

  /** A function of another repo of the index, with the links stored on its file. */
  function addOther(store: Store, links: Link[]): string {
    const file: FileRecord = {
      id: "file:other:z.ts",
      path: "z.ts",
      lang: "typescript",
      workspaceId: null,
      contentHash: "z",
      mtimeMs: 0,
      deleted: false,
    };
    const symbol: SymbolRecord = {
      id: "sym:other:z.ts#z",
      fileId: file.id,
      name: "z",
      kind: "function",
      lang: "typescript",
      exported: true,
      signature: "()",
      startLine: 1,
      endLine: 2,
      loc: 2,
      complexity: 1,
      stmtCount: 1,
      exactHash: "z",
      shapeHash: "s",
      minhash: new Uint32Array(64),
    };
    store.upsertRepo("other");
    store.replaceFile(
      "main",
      file,
      [symbol],
      links.map((l) => ({
        src: l.src,
        dst: l.dst,
        kind: "similar_to" as const,
        confidence: "high" as const,
        count: 1,
        evidence: l.evidence ?? [],
        fileId: file.id,
      })),
    );
    return symbol.id;
  }

  it("counts a group whose only other copy is in another repo, in the scope of the member", () => {
    const store = tmpStore();
    setWorkspaces(store, ["a", "b"]);
    addFile(store, "a/x.ts", ws("a"), [{ name: "p" }, { name: "n" }]);
    addFile(store, "b/y.ts", ws("b"), [{ name: "m" }]);
    addOther(store, [{ src: sid("a/x.ts", "p"), dst: "sym:other:z.ts#z", evidence: ["exact"] }]);
    const { scopes } = computeHealth(store, [G_A, G_B], opts);
    for (const [kind, id] of [
      ["repo", REPO],
      ["workspace", ws("a")],
      ["group", "area-a"],
    ] as const) {
      expect(scope(scopes, kind, id)).toMatchObject({ dup_groups: 1, dup_functions: 1 });
    }
    expect(scope(scopes, "repo", REPO).dup_rate).toBe(0.3333);
    for (const [kind, id] of [
      ["workspace", ws("b")],
      ["group", "area-b"],
    ] as const) {
      expect(scope(scopes, kind, id)).toMatchObject({ dup_groups: 0, dup_functions: 0 });
    }
  });

  it("keeps a chain through another repo together", () => {
    const store = tmpStore();
    setWorkspaces(store, ["a", "b"]);
    addFile(store, "a/x.ts", ws("a"), [{ name: "p" }]);
    addFile(store, "b/y.ts", ws("b"), [{ name: "m" }]);
    addOther(store, [
      { src: sid("a/x.ts", "p"), dst: "sym:other:z.ts#z", evidence: ["near"] },
      { src: sid("b/y.ts", "m"), dst: "sym:other:z.ts#z", evidence: ["exact"] },
    ]);
    const { scopes } = computeHealth(store, [G_A, G_B], opts);
    expect(scope(scopes, "repo", REPO)).toMatchObject({ dup_groups: 1, dup_functions: 2, dup_rate: 1 });
    for (const [kind, id] of [
      ["workspace", ws("a")],
      ["workspace", ws("b")],
      ["group", "area-a"],
      ["group", "area-b"],
    ] as const) {
      expect(scope(scopes, kind, id)).toMatchObject({ dup_groups: 1, dup_functions: 1 });
    }
  });
});

describe("computeHealth: coupling and hubs", () => {
  /** a/one: caller; b/one: callee; each edge below is stored on the caller's file. */
  function edgeStore(edges: Link[], callerSyms: Sym[] = [{ name: "caller" }]): Store {
    const store = tmpStore();
    setWorkspaces(store, ["a", "b"]);
    addFile(store, "a/one.ts", ws("a"), callerSyms, edges);
    addFile(store, "b/one.ts", ws("b"), [{ name: "callee" }, { name: "Shape", kind: "type" }]);
    return store;
  }
  const caller = sid("a/one.ts", "caller");
  const callee = sid("b/one.ts", "callee");
  const repoM = (s: Store): HealthMetrics => scope(computeHealth(s, [G_A, G_B], opts).scopes, "repo", REPO);

  it("counts a call between functions of different workspaces and groups, out of one and into the other", () => {
    const { scopes } = computeHealth(edgeStore([{ src: caller, dst: callee }]), [G_A, G_B], opts);
    expect(scope(scopes, "repo", REPO)).toMatchObject({ cross_out: 1, cross_in: 1 });
    expect(scope(scopes, "workspace", ws("a"))).toMatchObject({ cross_out: 1, cross_in: 0 });
    expect(scope(scopes, "workspace", ws("b"))).toMatchObject({ cross_out: 0, cross_in: 1 });
    expect(scope(scopes, "group", "area-a")).toMatchObject({ cross_out: 1, cross_in: 0 });
    expect(scope(scopes, "group", "area-b")).toMatchObject({ cross_out: 0, cross_in: 1 });
  });

  it("does not count a call inside one workspace", () => {
    const store = tmpStore();
    setWorkspaces(store, ["a"]);
    addFile(
      store,
      "a/one.ts",
      ws("a"),
      [{ name: "x" }, { name: "y" }],
      [{ src: sid("a/one.ts", "x"), dst: sid("a/one.ts", "y") }],
    );
    expect(repoM(store)).toMatchObject({ cross_out: 0, cross_in: 0, max_fan_in: 1 });
  });

  it("does not count an edge to an ext: end, a self edge, an edge from a file: node or an edge into a type", () => {
    const store = edgeStore([
      { src: caller, dst: "ext:npm:lodash#chunk" },
      { src: "ext:npm:lodash#chunk", dst: callee },
      { src: caller, dst: caller },
      { src: fid("a/one.ts"), dst: callee, kind: "references_type" },
      { src: caller, dst: sid("b/one.ts", "Shape"), kind: "references_type" },
    ]);
    expect(repoM(store)).toMatchObject({ cross_out: 0, cross_in: 0, hubs: 0, max_fan_in: 0 });
  });

  it("does not count an edge from a test file, nor a kind that is not a use", () => {
    const store = tmpStore();
    setWorkspaces(store, ["a", "b"]);
    addFile(
      store,
      "a/one.test.ts",
      ws("a"),
      [{ name: "tcaller" }],
      [{ src: sid("a/one.test.ts", "tcaller"), dst: sid("b/one.ts", "callee") }],
    );
    addFile(
      store,
      "a/two.ts",
      ws("a"),
      [{ name: "other" }],
      [{ src: sid("a/two.ts", "other"), dst: sid("b/one.ts", "callee"), kind: "imports" }],
    );
    addFile(store, "b/one.ts", ws("b"), [{ name: "callee" }]);
    expect(repoM(store)).toMatchObject({ cross_out: 0, cross_in: 0, max_fan_in: 0 });
  });

  it("counts a target outside every group as another group", () => {
    const store = tmpStore();
    setWorkspaces(store, ["a"]);
    addFile(
      store,
      "a/one.ts",
      ws("a"),
      [{ name: "x" }],
      [{ src: sid("a/one.ts", "x"), dst: sid("lib/y.ts", "y") }],
    );
    addFile(store, "lib/y.ts", ws("a"), [{ name: "y" }]);
    const { scopes } = computeHealth(store, [G_A], opts);
    expect(scope(scopes, "group", "area-a")).toMatchObject({ cross_out: 1, cross_in: 0 });
    expect(scope(scopes, "repo", REPO)).toMatchObject({ cross_out: 0, cross_in: 0 });
  });

  it("computes fan-in as distinct sources, with max, mean and hubs above the cutoff", () => {
    const store = tmpStore();
    setWorkspaces(store, ["a"]);
    const callers: Sym[] = Array.from({ length: HUB_FAN_IN + 1 }, (_, i) => ({ name: `c${i}` }));
    const edges: Link[] = callers.flatMap((c) => [
      { src: sid("a/c.ts", c.name), dst: sid("a/hub.ts", "hub") },
      // a second kind from the same source does not raise the fan-in
      { src: sid("a/c.ts", c.name), dst: sid("a/hub.ts", "hub"), kind: "renders" as EdgeKind },
    ]);
    // exactly HUB_FAN_IN callers of "edge" is not above the cutoff
    for (const c of callers.slice(0, HUB_FAN_IN))
      edges.push({ src: sid("a/c.ts", c.name), dst: sid("a/hub.ts", "edge") });
    addFile(store, "a/c.ts", ws("a"), callers, edges);
    addFile(store, "a/hub.ts", ws("a"), [{ name: "hub" }, { name: "edge" }]);
    const m = scope(computeHealth(store, [], opts).scopes, "repo", REPO);
    const total = HUB_FAN_IN + 1 + HUB_FAN_IN;
    expect(m.functions).toBe(HUB_FAN_IN + 3);
    expect(m.max_fan_in).toBe(HUB_FAN_IN + 1);
    expect(m.hubs).toBe(1);
    expect(m.avg_direct_consumers).toBe(Math.round((total / (HUB_FAN_IN + 3)) * 10_000) / 10_000);
  });

  it("leaves another repo of the index out of every scope", () => {
    const store = tmpStore();
    setWorkspaces(store, ["a"]);
    addFile(store, "a/one.ts", ws("a"), [{ name: "x" }]);
    store.upsertRepo("other");
    const otherFile: FileRecord = {
      id: "file:other:z.ts",
      path: "z.ts",
      lang: "typescript",
      workspaceId: null,
      contentHash: "z",
      mtimeMs: 0,
      deleted: false,
    };
    const otherSym: SymbolRecord = {
      id: "sym:other:z.ts#z",
      fileId: otherFile.id,
      name: "z",
      kind: "function",
      lang: "typescript",
      exported: true,
      signature: "()",
      startLine: 1,
      endLine: 2,
      loc: 2,
      complexity: 1,
      stmtCount: 1,
      exactHash: "z",
      shapeHash: "s",
      minhash: new Uint32Array(64),
    };
    store.replaceFile(
      "main",
      otherFile,
      [otherSym],
      [
        {
          src: otherSym.id,
          dst: sid("a/one.ts", "x"),
          kind: "calls",
          confidence: "high",
          count: 1,
          evidence: [],
          fileId: otherFile.id,
        },
      ],
    );
    const m = scope(computeHealth(store, [], opts).scopes, "repo", REPO);
    expect(m).toMatchObject({ functions: 1, cross_out: 0, cross_in: 0, max_fan_in: 0 });
  });
});

describe("groupOfFile", () => {
  const user: Group = {
    id: "mine",
    name: "Mine",
    selectors: [{ type: "glob", glob: "packages/core/src/**" }],
    mayUse: null,
  };
  const shallow: Group = {
    id: "default:packages/core",
    name: "packages/core",
    selectors: [{ type: "glob", glob: "packages/core/**" }],
    mayUse: null,
  };
  const deep: Group = {
    id: "default:packages/core/x/y",
    name: "d",
    selectors: [{ type: "glob", glob: "packages/core/x/y/**" }],
    mayUse: null,
  };

  it("prefers a user group, then the deepest default directory, else null", () => {
    expect(groupOfFile([shallow, deep, user], "packages/core/src/a.ts")).toBe("mine");
    expect(groupOfFile([shallow, deep, user], "packages/core/x/y/a.ts")).toBe("default:packages/core/x/y");
    expect(groupOfFile([shallow, deep, user], "packages/core/README.md")).toBe("default:packages/core");
    expect(groupOfFile([shallow, deep, user], "apps/web/a.ts")).toBeNull();
  });

  it("takes the first user group in the order given", () => {
    const other: Group = { ...user, id: "other" };
    expect(groupOfFile([other, user], "packages/core/src/a.ts")).toBe("other");
  });
});
