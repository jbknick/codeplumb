import { afterEach, describe, expect, it } from "vitest";
import { fileId, symId, workspaceId } from "../ids.js";
import { openStore, type Store } from "../store/index.js";
import type { SymbolRecord } from "../types.js";
import {
  areaSymbols,
  deleteEstimate,
  listEstimates,
  MAX_AREA_SYMBOLS,
  readEstimate,
  saveEstimate,
} from "./estimates.js";
import type { PlanEstimate } from "./types.js";

const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

function open(): Store {
  const s = openStore(":memory:", { repo: "r" });
  stores.push(s);
  return s;
}

const estimate = (over: Partial<PlanEstimate> = {}): PlanEstimate => ({
  plan_id: "plan:text:0123456789ab",
  state: "proposed",
  base_sha: "a".repeat(40),
  area: [{ id: "file:r:a.ts", confidence: 0.5 }],
  ...over,
});

describe("estimates", () => {
  it("saves, replaces, reads, lists and deletes one estimate per plan", () => {
    const s = open();
    expect(readEstimate(s, estimate().plan_id)).toBeUndefined();
    saveEstimate(s, estimate());
    expect(readEstimate(s, estimate().plan_id)).toEqual(estimate());
    const next = estimate({ state: "confirmed", area: [{ id: "file:r:b.ts", confidence: 1 }] });
    saveEstimate(s, next);
    saveEstimate(s, estimate({ plan_id: "plan:file:docs/plan.md" }));
    saveEstimate(s, estimate({ plan_id: "plan:ticket:ABC-1" }));
    expect(readEstimate(s, next.plan_id)).toEqual(next);
    expect(listEstimates(s).map((e) => e.plan_id)).toEqual([
      "plan:file:docs/plan.md",
      "plan:text:0123456789ab",
      "plan:ticket:ABC-1",
    ]);
    expect(deleteEstimate(s, next.plan_id)).toBe(true);
    expect(deleteEstimate(s, next.plan_id)).toBe(false);
    expect(readEstimate(s, next.plan_id)).toBeUndefined();
  });

  it("keeps the 40 most confident, rounded to 2 places, by confidence then id", () => {
    const s = open();
    const area = Array.from({ length: 50 }, (_, i) => ({
      id: `file:r:${String(i).padStart(2, "0")}.ts`,
      confidence: i / 100 + 0.001,
    }));
    const saved = saveEstimate(s, estimate({ area }));
    expect(saved.area).toHaveLength(40);
    expect(saved.area[0]).toEqual({ id: "file:r:49.ts", confidence: 0.49 });
    expect(saved.area.at(-1)).toEqual({ id: "file:r:10.ts", confidence: 0.1 });
    const tied = saveEstimate(
      s,
      estimate({
        area: [
          { id: "b", confidence: 0.5 },
          { id: "c", confidence: 0.904 },
          { id: "a", confidence: 0.5 },
          { id: "b", confidence: 0.2 },
        ],
      }),
    );
    expect(tied.area).toEqual([
      { id: "c", confidence: 0.9 },
      { id: "a", confidence: 0.5 },
      { id: "b", confidence: 0.5 },
    ]);
    expect(readEstimate(s, tied.plan_id)?.area).toEqual(tied.area);
  });

  it("rejects a bad plan_id and a confidence outside 0 to 1", () => {
    const s = open();
    for (const plan_id of ["plan:url:x", "text:abc", "plan:text:", ""]) {
      expect(() => saveEstimate(s, estimate({ plan_id }))).toThrow();
    }
    for (const confidence of [2, -1, Number.NaN]) {
      expect(() => saveEstimate(s, estimate({ area: [{ id: "a", confidence }] }))).toThrow();
    }
    expect(listEstimates(s)).toEqual([]);
  });
});

describe("areaSymbols", () => {
  const ws = workspaceId("r", "@a/one");

  function seed(files: Record<string, { workspace: string | null; symbols: number }>): Store {
    const s = open();
    for (const [path, f] of Object.entries(files)) {
      const id = fileId("r", path);
      const symbols = Array.from({ length: f.symbols }, (_, i): SymbolRecord => {
        const name = `f${String(i).padStart(4, "0")}`;
        return {
          id: symId("r", path, name),
          fileId: id,
          name,
          kind: "function",
          lang: "typescript",
          exported: true,
          signature: "()",
          startLine: 1,
          endLine: 2,
          loc: 2,
          complexity: 1,
          stmtCount: 1,
          exactHash: "",
          shapeHash: "",
          minhash: new Uint32Array(64),
        };
      });
      const file = { id, path, lang: "typescript" as const, workspaceId: f.workspace, contentHash: "h" };
      s.replaceFile("main", { ...file, mtimeMs: 0, deleted: false }, symbols, []);
    }
    return s;
  }

  it("expands symbol, file and workspace ids, sorted and without repeats", () => {
    const s = seed({
      "a.ts": { workspace: ws, symbols: 2 },
      "b.ts": { workspace: ws, symbols: 1 },
      "c.ts": { workspace: null, symbols: 2 },
    });
    const c1 = symId("r", "c.ts", "f0001");
    expect(areaSymbols(s, [{ id: c1 }])).toEqual([c1]);
    expect(areaSymbols(s, [{ id: fileId("r", "a.ts") }])).toEqual([
      symId("r", "a.ts", "f0000"),
      symId("r", "a.ts", "f0001"),
    ]);
    expect(
      areaSymbols(s, [
        { id: c1 },
        { id: ws },
        { id: fileId("r", "a.ts") },
        { id: symId("r", "a.ts", "f0000") },
      ]),
    ).toEqual([symId("r", "a.ts", "f0000"), symId("r", "a.ts", "f0001"), symId("r", "b.ts", "f0000"), c1]);
  });

  it("cuts to 2,000 symbols", () => {
    const s = seed({ "big.ts": { workspace: null, symbols: MAX_AREA_SYMBOLS + 5 } });
    const out = areaSymbols(s, [{ id: fileId("r", "big.ts") }]);
    expect(out).toHaveLength(2000);
    expect(out.at(-1)).toBe(symId("r", "big.ts", "f1999"));
  });
});
