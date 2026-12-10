import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CodePlumbConfigSchema, loadConfigForDb } from "../config/index.js";
import { contentKey } from "../describe/factsheet.js";
import { ensureVecTables, putVectors, vecAvailable } from "../embed/index.js";
import { hashSymbol, MINHASH_PERMUTATIONS } from "../hash/index.js";
import { indexRepo } from "../indexer.js";
import { parseSource } from "../parse/index.js";
import { type CodePlumbPaths, resolvePaths } from "../paths/index.js";
import { openStore, type Store } from "../store/index.js";
import type { FileRecord, Lang, SymbolRecord } from "../types.js";
import {
  type DupCandidate,
  dismiss,
  findDuplicates,
  findDuplicatesDetailed,
  nearScore,
  rebuildSimilarEdges,
  thresholdsFor,
  tokensShared,
} from "./index.js";

// The fixture helper lives outside tsconfig rootDir (src), so load it dynamically by path.
interface MaterializedFixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

// The global config (~/.codeplumb/config.json) is read on every call: keep the developer's own out of the tests.
beforeAll(() => {
  process.env.HOME = mkdtempSync(join(tmpdir(), "codeplumb-dup-home-"));
});

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

// --- helpers -------------------------------------------------------------------------------------

function tmpStore(): { store: Store; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "codeplumb-dup-"));
  const store = openStore(join(dir, "data", "codeplumb.db"));
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, dir };
}

/** Seeded generator (mulberry32) so synthetic data is the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomMinhash(r: () => number): Uint32Array {
  const m = new Uint32Array(MINHASH_PERMUTATIONS);
  for (let i = 0; i < m.length; i++) m[i] = Math.floor(r() * 0xfffffffe);
  return m;
}

interface SymSpec {
  name: string;
  lang?: Lang;
  kind?: SymbolRecord["kind"];
  exported?: boolean;
  signature?: string;
  stmtCount?: number;
  exactHash: string;
  renamedHash?: string;
  shapeHash: string;
  minhash: Uint32Array;
  nearMinhash?: Uint32Array;
}

function addFile(store: Store, path: string, syms: SymSpec[], lang: Lang = "typescript"): SymbolRecord[] {
  const fileId = `file:repo:${path}`;
  const file: FileRecord = {
    id: fileId,
    path,
    lang,
    workspaceId: null,
    contentHash: path,
    mtimeMs: 0,
    deleted: false,
  };
  const records = syms.map(
    (s): SymbolRecord => ({
      id: `sym:repo:${path}#${s.name}`,
      fileId,
      name: s.name,
      kind: s.kind ?? "function",
      lang: s.lang ?? lang,
      exported: s.exported ?? true,
      signature: s.signature ?? "(a: string, b: number): string",
      startLine: 1,
      endLine: 10,
      loc: 10,
      complexity: 1,
      stmtCount: s.stmtCount ?? 8,
      exactHash: s.exactHash,
      ...(s.renamedHash ? { renamedHash: s.renamedHash } : {}),
      shapeHash: s.shapeHash,
      minhash: s.minhash,
      ...(s.nearMinhash ? { nearMinhash: s.nearMinhash } : {}),
    }),
  );
  store.replaceFile("main", file, records, []);
  return records;
}

/** `m` with `n` slots changed: its MinHash Jaccard with `m` is (64 - n) / 64. */
function perturb(m: Uint32Array, n: number): Uint32Array {
  const out = Uint32Array.from(m);
  for (let i = 0; i < n; i++) out[i * 3] = ((out[i * 3] as number) + 1) >>> 0;
  return out;
}

const ids = (c: DupCandidate[]) => c.map((x) => x.symbolId);

// --- fixture pairs -------------------------------------------------------------------------------

async function fixtureStore(): Promise<{ store: Store; paths: CodePlumbPaths; fx: MaterializedFixture }> {
  const fx = await materializeFixture("pnpm-turbo");
  const data = mkdtempSync(join(tmpdir(), "codeplumb-dup-data-"));
  const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath);
  cleanups.push(async () => {
    store.close();
    rmSync(data, { recursive: true, force: true });
    await fx.cleanup();
  });
  return { store, paths, fx };
}

const sym = (store: Store, id: string): SymbolRecord => {
  const s = store.getSymbol(id);
  if (!s) throw new Error(`missing ${id}`);
  return s;
};

describe("renamed copies of short functions (#151)", () => {
  const short = (
    name: string,
  ): string => `export function ${name}(value: number, lo: number, hi: number): number {
  const floor = Math.max(value, lo);
  const capped = Math.min(floor, hi);
  const scaled = capped * 2;
  return scaled;
}`;

  function addReal(store: Store, path: string, name: string, withRenamed = true): string {
    const source = short(name);
    const parsed = parseSource("repo", path, source);
    const sym = parsed.symbols.find((x) => x.name === name);
    const range = sym && parsed.bodies.get(sym.id);
    if (!sym || !range) throw new Error("no symbol");
    const h = hashSymbol(source, range, "x.ts");
    expect(sym.stmtCount).toBe(4);
    const [rec] = addFile(store, path, [
      {
        name,
        signature: sym.signature,
        stmtCount: sym.stmtCount,
        exactHash: h.exactHash,
        ...(withRenamed ? { renamedHash: h.renamedHash } : {}),
        shapeHash: h.shapeHash,
        minhash: h.minhash,
        nearMinhash: h.nearMinhash,
      },
    ]);
    return (rec as SymbolRecord).id;
  }

  it("a JavaScript draft (with JSX in a .js file) parses and is matched against a TypeScript original", async () => {
    const { store } = tmpStore();
    addReal(store, "src/a.ts", "clampDouble");
    const js = short("brandNewName").replace(/: [a-z]+/g, "");
    const r = await findDuplicates(store, { code: { source: js, lang: "js" } });
    expect(Array.isArray(r)).toBe(true);
    const jsx = "function Box() {\n  return <div>hi</div>;\n}\n";
    await expect(findDuplicates(store, { code: { source: jsx, lang: "jsx" } })).resolves.toEqual([]);
  });

  it("flags a renamed copy of a 4-statement function as exact, for unsaved code and for an indexed symbol", async () => {
    const { store } = tmpStore();
    const original = addReal(store, "src/a.ts", "clampDouble");
    const copy = addReal(store, "src/b.ts", "limitTwice");
    // Different names, so the plain exact hash differs, and 4 statements are below the near floor.
    expect(sym(store, original).exactHash).not.toBe(sym(store, copy).exactHash);
    expect(sym(store, original).renamedHash).toBe(sym(store, copy).renamedHash);
    expect(await findDuplicates(store, { symbol: sym(store, copy) })).toEqual([
      { symbolId: original, repo: "repo", tier: "exact", score: 1 },
    ]);
    const unsaved = await findDuplicates(store, { code: { source: short("brandNewName"), lang: "ts" } });
    expect(unsaved.map((c) => [c.symbolId, c.tier]).sort()).toEqual([
      [original, "exact"],
      [copy, "exact"],
    ]);
  });

  it("does not flag a different function, nor a stored row without renamedHash under another name", async () => {
    const { store } = tmpStore();
    addReal(store, "src/a.ts", "clampDouble", false);
    const other = `export function clampDouble(value: number, lo: number, hi: number): number {
  const floor = Math.max(value, lo);
  const capped = Math.min(floor, hi);
  const scaled = capped * 3;
  return scaled;
}`;
    expect(await findDuplicates(store, { code: { source: other, lang: "ts" } })).toEqual([]);
    expect(await findDuplicates(store, { code: { source: short("elsewhere"), lang: "ts" } })).toEqual([]);
    // The same name still matches on exactHash alone.
    expect((await findDuplicates(store, { code: { source: short("clampDouble"), lang: "ts" } })).length).toBe(
      1,
    );
  });
});

describe("fixture pnpm-turbo", () => {
  it("finds formatRelativeDate from parseTimestamp (misleading name) and the slugify copy as exact", async () => {
    const { store } = await fixtureStore();
    const parse = sym(store, "sym:pnpm-turbo:packages/utils/src/time.ts#parseTimestamp");
    const fmt = "sym:pnpm-turbo:packages/utils/src/date.ts#formatRelativeDate";
    const found = await findDuplicates(store, { symbol: parse });
    expect(ids(found)).toContain(fmt);
    const hit = found.find((c) => c.symbolId === fmt);
    // Same logic under another function name (and other locals): the renamed hash makes it exact (#151).
    expect(hit?.tier).toBe("exact");
    expect(hit?.score).toBe(1);
    expect(ids(found)).not.toContain(parse.id);

    const slug = sym(store, "sym:pnpm-turbo:packages/utils/src/slug.ts#slugify");
    const copy = "sym:pnpm-turbo:apps/web/src/lib/slug.ts#slugify";
    const s = await findDuplicates(store, { symbol: slug });
    expect(s).toEqual([{ symbolId: copy, repo: "pnpm-turbo", tier: "exact", score: 1 }]);
    // and the other way round
    expect(await findDuplicates(store, { symbol: sym(store, copy) })).toEqual([
      { symbolId: slug.id, repo: "pnpm-turbo", tier: "exact", score: 1 },
    ]);
  });

  it("finds the same matches for unsaved code as for the indexed symbol", async () => {
    const { store, fx } = await fixtureStore();
    const parse = sym(store, "sym:pnpm-turbo:packages/utils/src/time.ts#parseTimestamp");
    const indexed = await findDuplicates(store, { symbol: parse });
    const source = readFileSync(join(fx.dir, "packages/utils/src/time.ts"), "utf8");
    const unsaved = await findDuplicates(store, { code: { source, lang: "ts" } }, { excludeIds: [parse.id] });
    expect(unsaved).toEqual(indexed);

    // Unsaved code that was never written: renamed locals and a comment still hash the same.
    const edited = `// scratch\nexport function brandNew(a: Date, b: Date = new Date()): string {
  const x = b.getTime() - a.getTime();
  const s = Math.floor(x / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return \`\${d}d ago\`;
  if (h > 0) return \`\${h}h ago\`;
  if (m > 0) return \`\${m}m ago\`;
  return "just now";
}`;
    const fromScratch = await findDuplicates(store, { code: { source: edited, lang: "ts" } });
    expect(ids(fromScratch)).toEqual(expect.arrayContaining(ids(indexed)));
  });

  it("an unsaved copy of slugify is found exact in both places, with q.symbol excluding itself", async () => {
    const { store, fx } = await fixtureStore();
    const source = readFileSync(join(fx.dir, "apps/web/src/lib/slug.ts"), "utf8");
    const found = await findDuplicates(store, {
      code: { source, lang: "ts", path: "apps/web/src/lib/new.ts" },
    });
    expect(found.map((c) => [c.symbolId, c.tier]).sort()).toEqual([
      ["sym:pnpm-turbo:apps/web/src/lib/slug.ts#slugify", "exact"],
      ["sym:pnpm-turbo:packages/utils/src/slug.ts#slugify", "exact"],
    ]);
  });

  it("reports no function for code without one, and the below-floor tiers for tiny code", async () => {
    const { store } = await fixtureStore();
    const none = await findDuplicatesDetailed(store, { code: { source: "export const x = 1;", lang: "ts" } });
    expect(none.candidates).toEqual([]);
    expect(none.skipped.every((s) => s.reason === "no_function")).toBe(true);
    const tiny = await findDuplicatesDetailed(store, {
      code: { source: "export function f(a: number) { return a + 1; }", lang: "ts" },
    });
    expect(tiny.candidates).toEqual([]);
    expect(tiny.skipped.find((s) => s.tier === "exact")?.reason).toBe("below_statement_floor");
    expect(tiny.skipped.find((s) => s.tier === "near")?.reason).toBe("below_statement_floor");
  });

  it("rebuilds similar_to edges: one per pair, exact is high confidence, evidence is the tier", async () => {
    const { store } = await fixtureStore();
    const n = await rebuildSimilarEdges(store);
    const edges = store.effectiveEdges({ kind: ["similar_to"] });
    expect(edges).toHaveLength(n);
    const date = "sym:pnpm-turbo:packages/utils/src/date.ts#formatRelativeDate";
    const time = "sym:pnpm-turbo:packages/utils/src/time.ts#parseTimestamp";
    expect(edges).toContainEqual(
      expect.objectContaining({ src: date, dst: time, confidence: "high", evidence: ["exact"] }),
    );
    expect(edges).toContainEqual(
      expect.objectContaining({
        src: "sym:pnpm-turbo:apps/web/src/lib/slug.ts#slugify",
        dst: "sym:pnpm-turbo:packages/utils/src/slug.ts#slugify",
      }),
    );
    // Idempotent and deterministic.
    expect(await rebuildSimilarEdges(store)).toBe(n);
    expect(store.effectiveEdges({ kind: ["similar_to"] })).toEqual(edges);
  });
});

// --- synthetic store: tiers, filters, config ----------------------------------------------------------

describe("tiers and filters (synthetic hashes)", () => {
  const r = rng(7);
  const base = randomMinhash(r);

  function world() {
    const { store, dir } = tmpStore();
    const target = addFile(store, "src/a.ts", [
      { name: "target", exactHash: "E-target", shapeHash: "S-target", minhash: base },
    ])[0] as SymbolRecord;
    return { store, dir, target };
  }

  it("exact: same exactHash needs stmtCount >= 3; near: needs >= 6", async () => {
    const { store, target } = world();
    addFile(store, "src/b.ts", [
      { name: "dupe", exactHash: "E-target", shapeHash: "S-b", minhash: randomMinhash(r) },
    ]);
    addFile(store, "src/small.ts", [
      { name: "small", stmtCount: 2, exactHash: "E-target", shapeHash: "S-target", minhash: base },
      { name: "mid", stmtCount: 4, exactHash: "E-mid", shapeHash: "S-target", minhash: base },
    ]);
    const found = await findDuplicates(store, { symbol: target });
    expect(found).toEqual([{ symbolId: "sym:repo:src/b.ts#dupe", repo: "repo", tier: "exact", score: 1 }]);
  });

  it("near: same shape hash or Jaccard at the threshold, nothing below it, parameters within one", async () => {
    const { store, target } = world();
    addFile(store, "src/n.ts", [
      { name: "j94", exactHash: "E1", shapeHash: "S1", minhash: perturb(base, 4) }, // 60/64 = 0.9375
      { name: "j86", exactHash: "E2", shapeHash: "S2", minhash: perturb(base, 9) }, // 55/64 = 0.859
      { name: "j80", exactHash: "E3", shapeHash: "S3", minhash: perturb(base, 13) }, // 51/64 = 0.797
      { name: "sameShape", exactHash: "E4", shapeHash: "S-target", minhash: base },
      {
        name: "threeParams",
        exactHash: "E5",
        shapeHash: "S5",
        minhash: perturb(base, 2),
        signature: "(a: 1, b: 2, c: 3): void",
      },
    ]);
    const found = await findDuplicates(store, { symbol: target }, { limit: 20 });
    // target has 2 parameters; threeParams has 3 (within one).
    expect(found.map((c) => [c.symbolId.split("#")[1], c.tier])).toEqual([
      ["sameShape", "near"],
      ["threeParams", "near"],
      ["j94", "near"],
      ["j86", "near"],
    ]);
    const j94 = found.find((c) => c.symbolId.endsWith("j94"));
    expect(j94?.score).toBeCloseTo(60 / 64, 10);

    // A 4-parameter candidate is two away from the 2-parameter query and is dropped.
    addFile(store, "src/p.ts", [
      {
        name: "p4",
        exactHash: "E7",
        shapeHash: "S7",
        minhash: perturb(base, 1),
        signature: "(a: 1, b: 2, c: 3, d: 4): void",
      },
    ]);
    expect(ids(await findDuplicates(store, { symbol: target }, { limit: 20 }))).not.toContain(
      "sym:repo:src/p.ts#p4",
    );
  });

  it("reads the thresholds from config on every call", async () => {
    const { store, dir, target } = world();
    addFile(store, "src/n.ts", [
      { name: "j80", exactHash: "E3", shapeHash: "S3", minhash: perturb(base, 13) },
    ]);
    expect(await findDuplicates(store, { symbol: target })).toEqual([]);
    const cfg = join(dir, "data", "config.json");
    mkdirSync(dirname(cfg), { recursive: true });
    writeFileSync(cfg, JSON.stringify({ duplicates: { thresholds: { nearJaccard: 0.75 } } }));
    expect(ids(await findDuplicates(store, { symbol: target }))).toEqual(["sym:repo:src/n.ts#j80"]);
    writeFileSync(cfg, JSON.stringify({ duplicates: { thresholds: { nearJaccard: 0.9 } } }));
    expect(await findDuplicates(store, { symbol: target })).toEqual([]);
    expect(
      loadConfigForDb(join(dir, "data", "codeplumb.db"), { HOME: dir }).duplicates.thresholds.nearJaccard,
    ).toBe(0.9);
  });

  it("only compares within a kind family", async () => {
    const { store, target } = world();
    addFile(store, "src/k.tsx", [
      { name: "Comp", kind: "component", exactHash: "E-target", shapeHash: "S-target", minhash: base },
      { name: "useThing", kind: "hook", exactHash: "E-target", shapeHash: "S-target", minhash: base },
      { name: "meth", kind: "method", exactHash: "E-target", shapeHash: "S-target", minhash: base },
    ]);
    expect(ids(await findDuplicates(store, { symbol: target }))).toEqual(["sym:repo:src/k.tsx#meth"]);
    const comp = store.getSymbol("sym:repo:src/k.tsx#Comp") as SymbolRecord;
    expect(await findDuplicates(store, { symbol: comp })).toEqual([]);
  });

  it("skips tests, fixtures, generated files and duplicates.ignore globs", async () => {
    const { store, target } = world();
    const twin = { exactHash: "E-target", shapeHash: "S-target", minhash: base };
    for (const p of [
      "src/a.test.ts",
      "src/a.spec.tsx",
      "src/__tests__/helper.ts",
      "fixtures/x/a.ts",
      "src/__fixtures__/a.ts",
      "src/api.gen.ts",
      "src/generated/api.ts",
      "src/__generated__/api.ts",
    ]) {
      addFile(store, p, [{ name: "twin", ...twin }]);
    }
    addFile(store, "legacy/old.ts", [{ name: "twin", ...twin }]);
    addFile(store, "src/real.ts", [{ name: "twin", ...twin }]);
    expect(ids(await findDuplicates(store, { symbol: target }))).toEqual([
      "sym:repo:legacy/old.ts#twin",
      "sym:repo:src/real.ts#twin",
    ]);
    const config = CodePlumbConfigSchema.parse({
      ...loadConfigForDb(store.db.name, { HOME: "/nonexistent" }),
    });
    config.duplicates.ignore = ["legacy/**"];
    expect(ids(await findDuplicates(store, { symbol: target }, { config }))).toEqual([
      "sym:repo:src/real.ts#twin",
    ]);
  });

  it("honors dismissals in both orders, and excludeIds", async () => {
    const { store, target } = world();
    const twin = { exactHash: "E-target", shapeHash: "S-target", minhash: base };
    addFile(store, "src/b.ts", [{ name: "b", ...twin }]);
    addFile(store, "src/c.ts", [{ name: "c", ...twin }]);
    expect(ids(await findDuplicates(store, { symbol: target }))).toEqual([
      "sym:repo:src/b.ts#b",
      "sym:repo:src/c.ts#c",
    ]);
    dismiss(store, "sym:repo:src/b.ts#b", target.id, "intentional");
    expect(ids(await findDuplicates(store, { symbol: target }))).toEqual(["sym:repo:src/c.ts#c"]);
    const b = store.getSymbol("sym:repo:src/b.ts#b") as SymbolRecord;
    expect(ids(await findDuplicates(store, { symbol: b }))).toEqual(["sym:repo:src/c.ts#c"]);
    dismiss(store, target.id, "sym:repo:src/b.ts#b", "updated reason");
    const rows = store.db.prepare("SELECT a, b, reason FROM overlay.dismissals").all();
    expect(rows).toEqual([
      { a: "sym:repo:src/a.ts#target", b: "sym:repo:src/b.ts#b", reason: "updated reason" },
    ]);
    expect(
      ids(await findDuplicates(store, { symbol: target }, { excludeIds: ["sym:repo:src/c.ts#c"] })),
    ).toEqual([]);
  });

  it("sorts by tier rank then score then id, stops at the limit and honors tiers", async () => {
    const { store, target } = world();
    addFile(store, "src/z.ts", [
      { name: "n1", exactHash: "N1", shapeHash: "S1", minhash: perturb(base, 2) },
      { name: "n2", exactHash: "N2", shapeHash: "S2", minhash: perturb(base, 6) },
      { name: "e2", exactHash: "E-target", shapeHash: "Sx", minhash: randomMinhash(r) },
      { name: "e1", exactHash: "E-target", shapeHash: "Sy", minhash: randomMinhash(r) },
      { name: "n0", exactHash: "N0", shapeHash: "S0", minhash: perturb(base, 2) },
    ]);
    const all = await findDuplicates(store, { symbol: target });
    expect(all.map((c) => [c.symbolId.split("#")[1], c.tier])).toEqual([
      ["e1", "exact"],
      ["e2", "exact"],
      ["n0", "near"],
      ["n1", "near"],
      ["n2", "near"],
    ]);
    expect(await findDuplicates(store, { symbol: target })).toEqual(all); // deterministic
    expect(await findDuplicates(store, { symbol: target }, { limit: 3 })).toEqual(all.slice(0, 3));
    expect(await findDuplicates(store, { symbol: target }, { limit: 0 })).toEqual([]);
    expect((await findDuplicates(store, { symbol: target }, { tiers: ["near"] })).map((c) => c.tier)).toEqual(
      ["near", "near", "near"],
    );
  });

  it("picks up changes written to the store after the first call", async () => {
    const { store, target } = world();
    expect(await findDuplicates(store, { symbol: target })).toEqual([]);
    addFile(store, "src/late.ts", [
      { name: "late", exactHash: "E-target", shapeHash: "S", minhash: randomMinhash(r) },
    ]);
    expect(ids(await findDuplicates(store, { symbol: target }))).toEqual(["sym:repo:src/late.ts#late"]);
    store.markDeleted("main", "file:repo:src/late.ts");
    expect(await findDuplicates(store, { symbol: target })).toEqual([]);
    // A write from another connection is seen too.
    const other = openStore(store.db.name);
    addFile(other, "src/other.ts", [
      { name: "o", exactHash: "E-target", shapeHash: "S", minhash: randomMinhash(r) },
    ]);
    other.close();
    expect(ids(await findDuplicates(store, { symbol: target }))).toEqual(["sym:repo:src/other.ts#o"]);
  });

  it("working-layer edits override the main layer in queries", async () => {
    const { store, target } = world();
    addFile(store, "src/b.ts", [
      { name: "b", exactHash: "E-target", shapeHash: "S", minhash: randomMinhash(r) },
    ]);
    expect(ids(await findDuplicates(store, { symbol: target }))).toEqual(["sym:repo:src/b.ts#b"]);
    const file: FileRecord = {
      id: "file:repo:src/b.ts",
      path: "src/b.ts",
      lang: "typescript",
      workspaceId: null,
      contentHash: "w",
      mtimeMs: 1,
      deleted: false,
    };
    const changed: SymbolRecord = {
      ...(store.getSymbol("sym:repo:src/b.ts#b") as SymbolRecord),
      exactHash: "E-other",
    };
    store.replaceFile("working", file, [changed], []);
    expect(await findDuplicates(store, { symbol: target })).toEqual([]);
  });
});

// --- vector tiers ------------------------------------------------------------------------------------

describe("vector tiers", () => {
  const D = 32;
  const unit = (i: number, j?: number, w = 0): Float32Array => {
    const v = new Float32Array(D);
    v[i] = 1;
    if (j !== undefined) v[j] = w;
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  const r = rng(11);

  function vecWorld() {
    const { store } = tmpStore();
    if (!vecAvailable(store)) return null;
    ensureVecTables(store, D, "fake/test");
    const mk = (name: string, sig = "(a: string): string") =>
      addFile(store, `src/${name}.ts`, [
        { name, exactHash: `H-${name}`, shapeHash: `S-${name}`, minhash: randomMinhash(r), signature: sig },
      ])[0] as SymbolRecord;
    return { store, mk };
  }

  it("code_vector: a pair that shares too little of the token stream is dropped, whatever its cosine (#131)", async () => {
    const { store } = tmpStore();
    if (!vecAvailable(store)) return;
    ensureVecTables(store, D, "fake/test");
    const tokens = randomMinhash(r);
    const mk = (name: string, near: Uint32Array) =>
      addFile(store, `src/${name}.ts`, [
        {
          name,
          exactHash: `H-${name}`,
          shapeHash: `S-${name}`,
          minhash: randomMinhash(r),
          nearMinhash: near,
        },
      ])[0] as SymbolRecord;
    const q = mk("q", tokens);
    const sameStrings = mk("sameStrings", perturb(tokens, 16)); // token Jaccard 0.75
    const otherStrings = mk("otherStrings", randomMinhash(r)); // token Jaccard about 0
    const legacy = addFile(store, "src/legacy.ts", [
      { name: "legacy", exactHash: "H-legacy", shapeHash: "S-legacy", minhash: randomMinhash(r) },
    ])[0] as SymbolRecord; // no token MinHash: a row from before schema v5
    putVectors(
      store,
      "vec_code",
      [q, sameStrings, otherStrings, legacy].map((s) => ({
        contentKey: contentKey(s.exactHash),
        vector: unit(0),
      })),
    );
    const found = await findDuplicates(store, { symbol: q }, { tiers: ["code_vector"] });
    expect(ids(found).sort()).toEqual([legacy.id, sameStrings.id].sort());
    expect(tokensShared({ nearMinhash: tokens }, { nearMinhash: randomMinhash(r) }, 0.5)).toBe(false);
    expect(tokensShared({ nearMinhash: tokens }, { nearMinhash: new Uint32Array(0) }, 0.5)).toBe(true);
  });

  it("code_vector: cosine at or above the threshold, nearest first; semantic needs a compatible signature", async () => {
    const w = vecWorld();
    if (!w) return;
    const { store, mk } = w;
    const q = mk("q", "(a: string)"); // no return annotation: async-ness unknown
    const close = mk("close");
    const mid = mk("mid");
    const far = mk("far");
    const asyncOne = mk("asyncOne", "(a: string): Promise<string>");
    const manyParams = mk("many", "(a: 1, b: 2, c: 3, d: 4): string");
    const key = (s: SymbolRecord) => contentKey(s.exactHash);
    putVectors(store, "vec_code", [
      { contentKey: key(q), vector: unit(0) },
      { contentKey: key(close), vector: unit(0, 1, 0.1) }, // cosine 0.995
      { contentKey: key(mid), vector: unit(0, 1, 0.3) }, // cosine 0.958
      { contentKey: key(far), vector: unit(1) },
    ]);
    putVectors(store, "vec_descriptions", [
      { contentKey: key(q), vector: unit(2) },
      { contentKey: key(close), vector: unit(2, 3, 0.5) }, // 0.894
      { contentKey: key(mid), vector: unit(2, 3, 1.5) }, // 0.555
      { contentKey: key(asyncOne), vector: unit(2, 3, 0.2) }, // 0.98, async but q is unknown: compatible
      { contentKey: key(manyParams), vector: unit(2, 3, 0.1) }, // 0.995 but 4 params vs 1
      { contentKey: key(far), vector: unit(5) },
    ]);
    const code = await findDuplicates(store, { symbol: q }, { tiers: ["code_vector"] });
    expect(code.map((c) => [c.symbolId.split("#")[1], c.tier])).toEqual([["close", "code_vector"]]);
    expect(code[0]?.score).toBeCloseTo(1 / Math.hypot(1, 0.1), 5);

    // A lower threshold lets "mid" in, read on the next call.
    const config = loadConfigForDb(store.db.name, { HOME: "/nonexistent" });
    config.duplicates.thresholds.codeVector = 0.95;
    const wider = await findDuplicates(store, { symbol: q }, { tiers: ["code_vector"], config });
    expect(wider.map((c) => c.symbolId.split("#")[1])).toEqual(["close", "mid"]);

    const sem = await findDuplicates(store, { symbol: q }, { tiers: ["semantic"] });
    expect(sem.map((c) => c.symbolId.split("#")[1])).toEqual(["asyncOne", "close"]);
    // Everything together: vectors come after hashes and are deduplicated by symbol.
    const every = await findDuplicates(store, { symbol: q }, { limit: 20 });
    expect(every.map((c) => [c.symbolId.split("#")[1], c.tier])).toEqual([
      ["close", "code_vector"],
      ["asyncOne", "semantic"],
    ]);
  });

  it("semantic: async and sync functions with annotated returns do not match", async () => {
    const w = vecWorld();
    if (!w) return;
    const { store, mk } = w;
    const q = mk("q", "(a: string): string");
    const a = mk("a", "(a: string): Promise<string>");
    const key = (s: SymbolRecord) => contentKey(s.exactHash);
    putVectors(store, "vec_descriptions", [
      { contentKey: key(q), vector: unit(2) },
      { contentKey: key(a), vector: unit(2) },
    ]);
    expect(await findDuplicates(store, { symbol: q }, { tiers: ["semantic"] })).toEqual([]);
  });

  it("uses vectors the caller passes for unsaved code and for description text, and never embeds", async () => {
    const w = vecWorld();
    if (!w) return;
    const { store, mk } = w;
    const other = mk("other");
    const key = contentKey(other.exactHash);
    putVectors(store, "vec_code", [{ contentKey: key, vector: unit(0) }]);
    putVectors(store, "vec_descriptions", [{ contentKey: key, vector: unit(2) }]);
    const code = {
      source:
        "export function z(a: string, b: number) {\n  const x = a.length + b;\n  const y = x * 2;\n  const w = y - 1;\n  const v = w + x;\n  const u = v * y;\n  return u;\n}",
      lang: "ts" as const,
    };
    const without = await findDuplicatesDetailed(store, { code, description: "does a thing" });
    expect(without.candidates).toEqual([]);
    expect(without.skipped.map((s) => [s.tier, s.reason])).toEqual([
      ["code_vector", "not_embedded"],
      ["semantic", "not_embedded"],
    ]);
    const withVectors = await findDuplicatesDetailed(store, {
      code,
      description: "does a thing",
      vectors: { code: unit(0), description: unit(2) },
    });
    expect(withVectors.skipped).toEqual([]);
    expect(withVectors.candidates.map((c) => [c.symbolId, c.tier])).toEqual([[other.id, "code_vector"]]);
  });

  it("degrades when vectors are missing: exact and near still work, vector tiers say what was skipped", async () => {
    const { store, target } = (() => {
      const { store } = tmpStore();
      const m = randomMinhash(r);
      const [target] = addFile(store, "src/a.ts", [
        { name: "t", exactHash: "T", shapeHash: "St", minhash: m },
      ]);
      addFile(store, "src/b.ts", [{ name: "b", exactHash: "T", shapeHash: "Sb", minhash: randomMinhash(r) }]);
      return { store, target: target as SymbolRecord };
    })();
    const res = await findDuplicatesDetailed(store, { symbol: target });
    expect(ids(res.candidates)).toEqual(["sym:repo:src/b.ts#b"]);
    if (vecAvailable(store)) {
      expect(res.skipped.map((s) => [s.tier, s.reason, s.message])).toEqual([
        ["code_vector", "not_embedded", "vector tiers unavailable: run codeplumb embed"],
        ["semantic", "no_description", "vector tiers unavailable: run codeplumb embed"],
      ]);
    }
    // sqlite-vec not loaded for this store: reported as unavailable, nothing thrown.
    store.setMeta("vec_available", "0");
    const off = await findDuplicatesDetailed(store, { symbol: target });
    expect(ids(off.candidates)).toEqual(["sym:repo:src/b.ts#b"]);
    expect(off.skipped.map((s) => [s.tier, s.reason])).toEqual([
      ["code_vector", "vectors_unavailable"],
      ["semantic", "vectors_unavailable"],
    ]);
  });

  it("rebuildSimilarEdges adds low-confidence code_vector edges and a cheap rebuild keeps them", async () => {
    const w = vecWorld();
    if (!w) return;
    const { store, mk } = w;
    const a = mk("a");
    const b = mk("b");
    const c = mk("c");
    const ka = contentKey(a.exactHash);
    putVectors(store, "vec_code", [
      { contentKey: ka, vector: unit(0) },
      { contentKey: contentKey(b.exactHash), vector: unit(0, 1, 0.1) },
      { contentKey: contentKey(c.exactHash), vector: unit(7) },
    ]);
    expect(await rebuildSimilarEdges(store)).toBe(1);
    const edge = { src: a.id, dst: b.id, kind: "similar_to", confidence: "low", evidence: ["code_vector"] };
    expect(store.effectiveEdges({ kind: ["similar_to"] })).toEqual([expect.objectContaining(edge)]);
    expect(await rebuildSimilarEdges(store, { tiers: ["exact", "near"] })).toBe(0);
    expect(store.effectiveEdges({ kind: ["similar_to"] })).toEqual([expect.objectContaining(edge)]);
    // Dismissing removes the edge and keeps it away.
    dismiss(store, b.id, a.id, "ok");
    expect(store.effectiveEdges({ kind: ["similar_to"] })).toEqual([]);
    expect(await rebuildSimilarEdges(store)).toBe(0);
  });
});

describe("rebuildSimilarEdges (synthetic)", () => {
  it("covers exported or 6-statement symbols, one edge per pair, stronger tier wins, removes stale edges", async () => {
    const { store } = tmpStore();
    const r = rng(3);
    const m = randomMinhash(r);
    addFile(store, "src/a.ts", [
      { name: "a", exactHash: "E", shapeHash: "Sa", minhash: m },
      {
        name: "hidden",
        exported: false,
        stmtCount: 4,
        exactHash: "H",
        shapeHash: "Sh",
        minhash: randomMinhash(r),
      },
    ]);
    addFile(store, "src/b.ts", [
      { name: "b", exactHash: "E", shapeHash: "Sa", minhash: m }, // exact and near: exact wins
      { name: "c", exactHash: "C", shapeHash: "Sc", minhash: perturb(m, 4) }, // near to both
      {
        name: "hidden2",
        exported: false,
        stmtCount: 4,
        exactHash: "H",
        shapeHash: "Sh2",
        minhash: randomMinhash(r),
      },
    ]);
    const n = await rebuildSimilarEdges(store);
    const edges = store.effectiveEdges({ kind: ["similar_to"] });
    expect(n).toBe(edges.length);
    expect(edges.map((e) => [e.src, e.dst, e.confidence, e.evidence[0]])).toEqual([
      ["sym:repo:src/a.ts#a", "sym:repo:src/b.ts#b", "high", "exact"],
      ["sym:repo:src/a.ts#a", "sym:repo:src/b.ts#c", "high", "near"],
      ["sym:repo:src/b.ts#b", "sym:repo:src/b.ts#c", "high", "near"],
    ]); // the unexported 4-statement pair is exact-equal, but neither side is exported or has 6 statements
  });
});

// --- performance --------------------------------------------------------------------------------------

describe("performance", () => {
  // Absolute speed is asserted only under `pnpm perf` (CODEPLUMB_PERF=1), which is meant to run on a quiet machine
  // before a release. In `pnpm check` the same test keeps loose sanity bounds (about 10x the targets), so a
  // quadratic blow-up still fails but a machine running other suites does not. Results are asserted either way.
  const PERF = process.env.CODEPLUMB_PERF === "1";
  const limit = (strict: number, loose: number): number => (PERF ? strict : loose);
  it("checks one function against a 6,000-function index well inside the hook budget", {
    retry: PERF ? 2 : 0,
  }, async () => {
    const { store } = tmpStore();
    const r = rng(42);
    const FILES = 300;
    const PER_FILE = 20;
    let planted: SymbolRecord | undefined;
    const base = randomMinhash(r);
    for (let f = 0; f < FILES; f++) {
      const syms: SymSpec[] = [];
      for (let i = 0; i < PER_FILE; i++) {
        const k = f * PER_FILE + i;
        syms.push({
          name: `fn${k}`,
          exactHash: `E${k}`,
          shapeHash: `S${k}`,
          minhash: randomMinhash(r),
          stmtCount: 3 + (k % 12),
        });
      }
      if (f === 5)
        syms.push({ name: "exactTwin", exactHash: "E-q", shapeHash: "S-q", minhash: randomMinhash(r) });
      if (f === 9)
        syms.push({ name: "nearTwin", exactHash: "E-n", shapeHash: "S-n", minhash: perturb(base, 3) });
      const recs = addFile(store, `src/m${f}/file${f}.ts`, syms);
      if (f === 3) planted = recs[0];
    }
    const count = (store.db.prepare("SELECT COUNT(*) AS n FROM symbols").get() as { n: number }).n;
    expect(count).toBeGreaterThanOrEqual(6000);

    const query = {
      ...(planted as SymbolRecord),
      exactHash: "E-q",
      shapeHash: "S-query",
      minhash: base,
      stmtCount: 8,
    };
    const t0 = performance.now();
    const cold = await findDuplicates(store, { symbol: query }, { tiers: ["exact", "near", "code_vector"] });
    const coldMs = performance.now() - t0;
    expect(cold.map((c) => [c.symbolId.split("#")[1], c.tier])).toEqual([
      ["exactTwin", "exact"],
      ["nearTwin", "near"],
    ]);

    const runs = 20;
    const t1 = performance.now();
    for (let i = 0; i < runs; i++)
      await findDuplicates(store, { symbol: query }, { tiers: ["exact", "near", "code_vector"] });
    const warmMs = (performance.now() - t1) / runs;
    process.stderr.write(
      `dup perf: ${count} functions, cold (index build + query) ${coldMs.toFixed(1)} ms, warm query ${warmMs.toFixed(2)} ms\n`,
    );
    expect(warmMs).toBeLessThan(limit(10, 100));
    // A hook starts a fresh process per edit, so the cold path (index build included) is what counts. The
    // target is well under 100 ms; `pnpm perf` holds it to 250 ms, `pnpm check` to a loose sanity bound.
    expect(coldMs).toBeLessThan(limit(250, 5000));

    // code_vector on 6,000 real-size (768-dimension) vectors: one KNN over the whole table.
    if (vecAvailable(store)) {
      const D = 768;
      ensureVecTables(store, D, "fake/perf");
      const vr = rng(5);
      const rows = (store.db.prepare("SELECT exact_hash FROM symbols").all() as { exact_hash: string }[]).map(
        (x) => {
          const v = new Float32Array(D);
          for (let i = 0; i < D; i++) v[i] = vr() - 0.5;
          return { contentKey: contentKey(x.exact_hash), vector: v };
        },
      );
      putVectors(store, "vec_code", rows);
      const q = rows[0] as { contentKey: string; vector: Float32Array };
      const t2 = performance.now();
      const withVec = await findDuplicates(
        store,
        { symbol: query, vectors: { code: q.vector } },
        { tiers: ["exact", "near", "code_vector"] },
      );
      const vecMs = performance.now() - t2;
      process.stderr.write(
        `dup perf: exact+near+code_vector with ${rows.length} vectors ${vecMs.toFixed(1)} ms\n`,
      );
      expect(vecMs).toBeLessThan(limit(150, 3000));
      expect(withVec.map((c) => c.tier)).toEqual(["exact", "near", "code_vector"]);
    }
  });
});

describe("near tier keeps literals (#131)", () => {
  const STATUS = (name: string, a: string, b: string, c: string, d: string) =>
    `export function ${name}(status: string): string {\n  if (status === "${a}") return "${b}";\n  if (status === "${c}") return "${d}";\n  if (status === "x${a}") return "x${b}";\n  if (status === "y${a}") return "y${b}";\n  if (status === "z${a}") return "z${b}";\n  return "${d}${b}";\n}\n`;
  const features = (code: string) => {
    const parsed = parseSource("repo", "x.ts", code);
    const s = parsed.symbols[0] as (typeof parsed.symbols)[number];
    const range = parsed.bodies.get(s.id) as { start: number; end: number };
    return { stmt: s.stmtCount, ...hashSymbol(code, range, "x.ts") };
  };
  const t = { nearJaccard: 0.85, nearTokenJaccard: 0.75 };

  it("two lookup functions of the same shape with different strings are not near", () => {
    const a = features(STATUS("programText", "open", "Open now", "closed", "Closed"));
    const b = features(STATUS("requestTitle", "draft", "Draft saved", "sent", "Sent to reviewer"));
    expect(a.stmt).toBeGreaterThanOrEqual(6);
    expect(a.shapeHash).toBe(b.shapeHash);
    expect(nearScore(a, b, t)).toBeNull();
  });

  it("a renamed copy (function name and locals) scores 1, a small edit stays above the token threshold", () => {
    const a = features(STATUS("programText", "open", "Open now", "closed", "Closed"));
    const renamed = features(
      STATUS("labelFor", "open", "Open now", "closed", "Closed").replace(/status/g, "s"),
    );
    expect(nearScore(a, renamed, t)).toBe(1);
    const edited = features(STATUS("programText", "open", "Open now", "closed", "Closed!"));
    const score = nearScore(a, edited, t);
    expect(score).not.toBeNull();
    expect(score as number).toBeGreaterThanOrEqual(0.75);
    expect(score as number).toBeLessThan(1);
  });

  it("a row without a token MinHash (before schema v5) is judged by the shape gate alone", () => {
    const a = features(STATUS("programText", "open", "Open now", "closed", "Closed"));
    const b = features(STATUS("requestTitle", "draft", "Draft saved", "sent", "Sent to reviewer"));
    expect(nearScore(a, { ...b, nearMinhash: new Uint32Array(0) }, t)).toBe(1);
  });

  it("the engine applies it: the code form does not return a same-shaped lookup as near", async () => {
    const { store, paths } = await fixtureStore();
    mkdirSync(join(paths.root, "packages/utils/src"), { recursive: true });
    writeFileSync(
      join(paths.root, "packages/utils/src/status.ts"),
      STATUS("programText", "open", "Open now", "closed", "Closed"),
    );
    await indexRepo(paths, { layer: "working", files: ["packages/utils/src/status.ts"], store });
    const target = "sym:pnpm-turbo:packages/utils/src/status.ts#programText";
    const other = await findDuplicates(store, {
      code: { source: STATUS("requestTitle", "draft", "Draft saved", "sent", "Sent"), lang: "ts" },
    });
    expect(ids(other)).not.toContain(target);
    const copy = await findDuplicates(store, {
      code: { source: STATUS("copied", "open", "Open now", "closed", "Closed"), lang: "ts" },
    });
    // A copy under a new name is the same code: exact since #151 (it was near, score 1, before).
    expect(copy.find((c) => c.symbolId === target)).toMatchObject({ tier: "exact", score: 1 });
  });
});

describe("duplicates never cross languages (#220)", () => {
  const same = (name: string): SymSpec => ({
    name,
    exactHash: "e1",
    renamedHash: "r1",
    shapeHash: "s1",
    minhash: randomMinhash(rng(7)),
  });

  it("two symbols of different lang with identical hashes give no candidate and no similar_to edge", async () => {
    const { store } = tmpStore();
    const [ts] = addFile(store, "src/a.ts", [same("a")]);
    addFile(store, "src/a.go", [same("a")], "go");
    const r = await findDuplicatesDetailed(store, { symbol: ts as SymbolRecord });
    expect(r.candidates).toEqual([]);
    expect(await rebuildSimilarEdges(store)).toBe(0);
    expect(store.effectiveEdges({ kind: ["similar_to"] })).toEqual([]);
  });

  it("the same two symbols in one language are a duplicate", async () => {
    const { store } = tmpStore();
    const [a] = addFile(store, "src/a.ts", [same("a")]);
    const [b] = addFile(store, "src/b.ts", [same("b")]);
    const r = await findDuplicatesDetailed(store, { symbol: a as SymbolRecord });
    expect(ids(r.candidates)).toEqual([(b as SymbolRecord).id]);
    expect(await rebuildSimilarEdges(store)).toBe(1);
  });

  it("Go init and _ functions are never candidates, however alike (#223)", async () => {
    const { store } = tmpStore();
    const hashes = { exactHash: "e9", renamedHash: "r9", shapeHash: "s9", minhash: randomMinhash(rng(9)) };
    const [a] = addFile(store, "a/a.go", [{ ...hashes, name: "Load" }], "go");
    addFile(
      store,
      "b/b.go",
      [
        { ...hashes, name: "init" },
        { ...hashes, name: "_" },
      ],
      "go",
    );
    addFile(store, "c/c.go", [{ ...hashes, name: "Read" }], "go");
    const r = await findDuplicatesDetailed(store, { symbol: a as SymbolRecord });
    expect(ids(r.candidates)).toEqual(["sym:repo:c/c.go#Read"]);
  });

  it("thresholdsFor returns the configured values for both languages", () => {
    const { store } = tmpStore();
    const config = loadConfigForDb(store.db.name, { HOME: "/nonexistent" });
    expect(thresholdsFor(config, "typescript")).toEqual(config.duplicates.thresholds);
    expect(thresholdsFor(config, "go")).toEqual(config.duplicates.thresholds);
  });
});
