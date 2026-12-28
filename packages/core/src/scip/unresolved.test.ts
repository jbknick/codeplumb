// What precise mode does where the index did not resolve a reference (spec section 11, "Replacing"):
// `fixtures/precise-unresolved` and the index made from it (`fixtures/scip/README.md`).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dumpGraph, type IndexResult, indexRepo } from "../indexer.js";
import { ensureDataDir, resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import type { EdgeRecord } from "../types.js";

interface MaterializedFixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const scip = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../fixtures/scip/precise-unresolved.scip",
);

let fx: MaterializedFixture;
let data: string;
let result: IndexResult;
let edges: EdgeRecord[];

beforeAll(async () => {
  fx = await materializeFixture("precise-unresolved");
  data = mkdtempSync(join(tmpdir(), "codeplumb-unresolved-"));
  const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  ensureDataDir(paths);
  result = await indexRepo(paths, { layer: "main", scip, scipIgnoreMtime: true });
  const store = openStore(paths.dbPath);
  try {
    edges = dumpGraph(store).edges as EdgeRecord[];
  } finally {
    store.close();
  }
});
afterAll(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
});

/** `<target> <source of the edge>` of each call from a symbol of `file`, sorted. */
const calls = (file: string): string[] =>
  edges
    .filter((e) => e.kind === "calls" && e.src.includes(`:${file}#`))
    .map((e) => `${e.src.split("#")[1]} > ${e.dst.split("#")[1]} ${e.source ?? "inferred"}`)
    .sort();

describe("precise mode where the index did not resolve a reference", () => {
  it("keeps the call through a package whose exports point at dist", () => {
    expect(calls("src/dist.ts")).toEqual(["label > formatPrice inferred"]);
  });

  it("keeps the unresolved call of a file pair the index resolves another call of", () => {
    expect(calls("src/mixed.ts")).toEqual(["receipt > formatPrice inferred", "receipt > roundPrice scip"]);
  });

  it("keeps the call through an import TypeScript does not resolve", () => {
    expect(calls("src/extensionless.ts")).toEqual(["gross > addTax inferred"]);
  });

  it("keeps those three and drops the one the index resolves to something else", () => {
    // Without an index `head` calls `Words.slice`; the index knows it is `String.slice`.
    expect(calls("src/words.ts")).toEqual([]);
    expect(result.scip?.kept).toBe(3);
  });
});
