import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, saveProjectConfig } from "../config/index.js";
import { dumpGraph, indexRepo } from "../indexer.js";
import { type CodePlumbPaths, ensureDataDir, resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import type { EdgeRecord, SymbolKind } from "../types.js";
import { mapScip, mergeScipResults, SCIP_EDGE_KINDS, type ScipResult, type ScipSourceFile } from "./index.js";
import { isJsxPath, matchDefinition, scipDescriptor, useAt } from "./map.js";
import { fields, WIRE_LEN } from "./proto.js";

interface MaterializedFixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const scipFixture = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../fixtures/scip/pnpm-turbo.scip",
);

const fixtures: MaterializedFixture[] = [];
const dataDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of dataDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const f of fixtures.splice(0)) await f.cleanup();
});

const HOUR = 3600 * 1000;
/** Gives a file a modification time `ms` from now. */
const touch = (file: string, ms: number): void => {
  const t = new Date(Date.now() + ms);
  utimesSync(file, t, t);
};

/**
 * The fixture is copied to a temp dir, so its files are newer than the committed index. A copy of the index dated an
 * hour ahead stands for an index made after the checkout, as a user's own indexer makes it.
 */
async function setup(): Promise<{
  fx: MaterializedFixture;
  paths: CodePlumbPaths;
  scip: string;
  fresh: () => CodePlumbPaths;
}> {
  const fx = await materializeFixture("pnpm-turbo");
  fixtures.push(fx);
  const data = mkdtempSync(join(tmpdir(), "codeplumb-scip-index-"));
  dataDirs.push(data);
  const scip = join(data, "pnpm-turbo.scip");
  copyFileSync(scipFixture, scip);
  touch(scip, HOUR);
  const fresh = (): CodePlumbPaths => {
    const d = mkdtempSync(join(tmpdir(), "codeplumb-data-"));
    dataDirs.push(d);
    return resolvePaths(fx.dir, { HOME: join(d, "home"), CLAUDE_PLUGIN_DATA: d });
  };
  return { fx, paths: fresh(), scip, fresh };
}

function dump(paths: CodePlumbPaths): ReturnType<typeof dumpGraph> {
  const s = openStore(paths.dbPath);
  try {
    return dumpGraph(s);
  } finally {
    s.close();
  }
}

const edgesOf = (d: ReturnType<typeof dumpGraph>): EdgeRecord[] => d.edges as EdgeRecord[];
const inferredKinds = (e: EdgeRecord): boolean => SCIP_EDGE_KINDS.includes(e.kind);
const short = (id: string): string => id.replace("sym:pnpm-turbo:", "").replace("file:pnpm-turbo:", "file ");
const triple = (e: EdgeRecord): string => `${e.kind} ${short(e.src)} -> ${short(e.dst)}`;
const scipTriples = (paths: CodePlumbPaths): string[] =>
  edgesOf(dump(paths))
    .filter((e) => e.source === "scip")
    .map(triple)
    .sort();

const enc = (no: number, wire: number, bytes: Uint8Array | number): number[] => {
  const varint = (n: number): number[] => {
    const out: number[] = [];
    let v = n;
    while (v >= 128) {
      out.push((v % 128) | 128);
      v = Math.floor(v / 128);
    }
    out.push(v);
    return out;
  };
  return typeof bytes === "number"
    ? [...varint(no * 8 + wire), ...varint(bytes)]
    : [...varint(no * 8 + wire), ...varint(bytes.length), ...bytes];
};

/**
 * Writes the index `scip` again as `parts` index files in the same folder, each with the metadata and every
 * `parts`-th document, rewritten field by field with a small protobuf writer. `strip` is cut off the front of each
 * document's path (documents without it are dropped) and `projectRoot` replaces the metadata's `project_root`.
 */
function splitIndex(
  scip: string,
  parts: number,
  opts: { projectRoot?: string; strip?: string } = {},
): string[] {
  const metadata: number[][] = [];
  const documents: number[][] = [];
  for (const f of fields(readFileSync(scip))) {
    if (f.wire !== WIRE_LEN) continue;
    if (f.no === 1) {
      const meta: number[] = [];
      for (const m of fields(f.bytes)) {
        if (m.no === 3 && opts.projectRoot !== undefined) continue;
        meta.push(...(m.wire === WIRE_LEN ? enc(m.no, 2, m.bytes) : enc(m.no, 0, m.num)));
      }
      if (opts.projectRoot !== undefined) {
        meta.push(...enc(3, 2, Buffer.from(`file://${opts.projectRoot}`, "utf8")));
      }
      metadata.push(meta);
    } else if (f.no === 2) {
      const doc: number[] = [];
      let keep = true;
      for (const d of fields(f.bytes)) {
        if (d.no === 1 && opts.strip !== undefined) {
          const path = Buffer.from(d.bytes).toString("utf8");
          if (!path.startsWith(opts.strip)) keep = false;
          doc.push(...enc(1, 2, Buffer.from(path.slice(opts.strip.length), "utf8")));
        } else {
          doc.push(...(d.wire === WIRE_LEN ? enc(d.no, 2, d.bytes) : enc(d.no, 0, d.num)));
        }
      }
      if (keep) documents.push(doc);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "codeplumb-scip-split-"));
  dataDirs.push(dir);
  return Array.from({ length: parts }, (_, k) => {
    const file = join(dir, `part${k}.scip`);
    const body = [
      ...metadata.flatMap((m) => enc(1, 2, Uint8Array.from(m))),
      ...documents.filter((_d, i) => i % parts === k).flatMap((d) => enc(2, 2, Uint8Array.from(d))),
    ];
    writeFileSync(file, Buffer.from(body));
    touch(file, HOUR);
    return file;
  });
}

describe("precise mode on the pnpm-turbo fixture", () => {
  it("reports what it read and writes exactly these edges, with source scip", async () => {
    const { paths, scip } = await setup();
    const r = await indexRepo(paths, { layer: "main", scip });
    // 23 documents in the index, one of them (routeTree.gen.ts) a file CodePlumb does not index.
    expect(r.scip).toEqual({
      documents: 22,
      edges: 16,
      unmapped: 214,
      external: 210,
      unmodeled: 4,
      memberRefs: 20,
      otherRefs: 25,
      stale: 0,
      overlap: 0,
      kept: 0,
    });
    // Every edge of the index: a call needs a `(` after the name, a render a `<` before it; a read of a value
    // (the table `posts`) and an import make none; a function passed along is `references`, and a call at the top of a file comes from the file.
    expect(scipTriples(paths)).toEqual(
      [
        "calls apps/api/src/router.ts#router -> packages/db/src/queries.ts#createPost",
        "calls apps/api/src/router.ts#router -> packages/db/src/queries.ts#listPosts",
        "calls apps/web/src/components/PostList.tsx#PostList -> apps/web/src/lib/slug.ts#slugify",
        "calls apps/web/src/routes/posts.$postId.tsx#PostPage -> packages/utils/src/date.ts#formatRelativeDate",
        "calls file apps/api/src/app.ts -> packages/db/src/queries.ts#createPost",
        "calls file apps/api/src/app.ts -> packages/db/src/queries.ts#getPost",
        "calls packages/utils/src/slug.ts#SLUG_VERSION -> packages/utils/src/slug.ts#slugify",
        // A route's `component: HomePage` passes the component along, no call: `references`.
        "references apps/web/src/routes/__root.tsx#Route -> apps/web/src/routes/__root.tsx#RootLayout",
        "references apps/web/src/routes/index.tsx#Route -> apps/web/src/routes/index.tsx#HomePage",
        "references apps/web/src/routes/posts.$postId.tsx#Route -> apps/web/src/routes/posts.$postId.tsx#PostPage",
        "references apps/web/src/routes/settings/profile.tsx#Route -> apps/web/src/routes/settings/profile.tsx#ProfilePage",
        "renders apps/web/src/routes/index.tsx#HomePage -> apps/web/src/components/PostList.tsx#PostList",
        "renders apps/web/src/routes/index.tsx#HomePage -> packages/ui/src/button.tsx#Button",
        "renders apps/web/src/routes/settings/profile.tsx#ProfilePage -> packages/ui/src/button.tsx#Button",
        "renders apps/web/src/routes/settings/profile.tsx#ProfilePage -> packages/ui/src/card.tsx#Card",
        "uses_hook apps/web/src/components/PostList.tsx#PostList -> apps/web/src/hooks/useDebounce.ts#useDebounce",
      ].sort(),
    );
    const call = edgesOf(dump(paths)).find(
      (e) => e.kind === "calls" && e.dst === "sym:pnpm-turbo:packages/utils/src/date.ts#formatRelativeDate",
    );
    expect(call).toMatchObject({
      src: "sym:pnpm-turbo:apps/web/src/routes/posts.$postId.tsx#PostPage",
      kind: "calls",
      source: "scip",
      evidence: ["apps/web/src/routes/posts.$postId.tsx:11"],
    });
    const edges = edgesOf(dump(paths));
    expect(
      edges.filter((e) => e.source === "scip").every((e) => e.confidence === "high" && e.level === undefined),
    ).toBe(true);
  });

  it("leaves only source scip on the call and type edges of the files the index covers", async () => {
    const { paths, scip } = await setup();
    await indexRepo(paths, { layer: "main", scip });
    const code = edgesOf(dump(paths)).filter((e) => inferredKinds(e) && /\.tsx?$/.test(pathOf(e.fileId)));
    expect(code.length).toBeGreaterThan(0);
    expect(code.every((e) => e.source === "scip")).toBe(true);
  });

  it("is the same dump without the index as before: no edge has a source", async () => {
    const { paths } = await setup();
    const r = await indexRepo(paths, { layer: "main" });
    expect(r.scip).toBeUndefined();
    expect(JSON.stringify(dump(paths))).not.toContain('"source"');
  });

  it("gives byte-identical dumps into two fresh data dirs", async () => {
    const { fresh, scip } = await setup();
    const a = fresh();
    const b = fresh();
    await indexRepo(a, { layer: "main", scip });
    await indexRepo(b, { layer: "main", scip });
    expect(JSON.stringify(dump(a), null, 2)).toBe(JSON.stringify(dump(b), null, 2));
  });

  it("reads several indexes: the first has a document for a path, a later one's is ignored and counted", async () => {
    const { paths, scip, fresh } = await setup();
    const single = await indexRepo(paths, { layer: "main", scip });
    const two = fresh();
    const r = await indexRepo(two, { layer: "main", scip: [scip, scip] });
    expect(r.scip).toEqual({
      documents: 22,
      edges: 16,
      unmapped: 214,
      external: 210,
      unmodeled: 4,
      memberRefs: 20,
      otherRefs: 25,
      stale: 0,
      overlap: 22,
      kept: 0,
    });
    expect(single.scip?.overlap).toBe(0);
    expect(JSON.stringify(dump(two), null, 2)).toBe(JSON.stringify(dump(paths), null, 2));
  });

  it("reads several indexes from precise.scip as a list", async () => {
    const { fx, paths, scip } = await setup();
    copyFileSync(scip, join(fx.dir, "a.scip"));
    copyFileSync(scip, join(fx.dir, "b.scip"));
    touch(join(fx.dir, "a.scip"), HOUR);
    touch(join(fx.dir, "b.scip"), HOUR);
    saveProjectConfig(paths, { precise: { scip: ["a.scip", "b.scip"] } });
    expect(loadConfig(paths).precise).toEqual({ scip: ["a.scip", "b.scip"] });
    const r = await indexRepo(paths, { layer: "main" });
    expect(r.scip).toMatchObject({ edges: 16, overlap: 22 });
  });

  it("resolves a reference in one index to a definition in another: two halves give the edges of the whole", async () => {
    const { paths, scip, fresh } = await setup();
    await indexRepo(paths, { layer: "main", scip });
    const whole = scipTriples(paths);
    const [a, b] = splitIndex(scip, 2);
    const two = fresh();
    const r = await indexRepo(two, { layer: "main", scip: [a as string, b as string] });
    expect(r.scip).toMatchObject({ documents: 22, edges: 16, overlap: 0 });
    expect(scipTriples(two)).toEqual(whole);
  });

  it("rebases document paths by the project root of the index", async () => {
    const { fx, paths, scip } = await setup();
    // The same index with the documents' paths cut by a folder and project_root set to that folder.
    const [rebased] = splitIndex(scip, 1, { projectRoot: join(fx.dir, "apps"), strip: "apps/" });
    const r = await indexRepo(paths, { layer: "main", scip: rebased as string });
    // Only the documents under apps/ keep a path that is a file of the repo once rebased; none of the others do.
    expect(r.scip?.documents).toBeGreaterThan(0);
    expect(scipTriples(paths).every((t) => t.includes("apps/"))).toBe(true);
    expect(scipTriples(paths)).toContain(
      "renders apps/web/src/routes/index.tsx#HomePage -> apps/web/src/components/PostList.tsx#PostList",
    );
  });

  it("merges disjoint indexes and sums the stats", () => {
    const e = (src: string): EdgeRecord => ({ src, dst: "d", kind: "calls" }) as EdgeRecord;
    const result = (files: Record<string, number>, n: number): ScipResult => ({
      edges: new Map(Object.entries(files).map(([id, c]) => [id, Array.from({ length: c }, () => e(id))])),
      stats: {
        documents: Object.keys(files).length,
        edges: Object.values(files).reduce((a, b) => a + b, 0),
        unmapped: n,
        external: n,
        unmodeled: 0,
        memberRefs: n,
        stale: n,
        otherRefs: n,
        overlap: 0,
        kept: 0,
      },
    });
    const m = mergeScipResults([result({ a: 2, b: 1 }, 1), result({ b: 3, c: 4 }, 2)]);
    expect([...m.edges.keys()]).toEqual(["a", "b", "c"]);
    expect(m.edges.get("b")).toHaveLength(1);
    expect(m.stats).toEqual({
      documents: 4,
      edges: 7,
      unmapped: 3,
      external: 3,
      unmodeled: 0,
      memberRefs: 3,
      stale: 3,
      otherRefs: 3,
      overlap: 3,
      kept: 0,
    });
  });

  it("ignores and counts a document whose definitions moved, and keeps that file's inferred edges", async () => {
    const { fx, paths, scip } = await setup();
    const file = join(fx.dir, "apps/web/src/components/PostList.tsx");
    writeFileSync(file, `// moved down\n${readFileSync(file, "utf8")}`);
    const r = await indexRepo(paths, { layer: "main", scip });
    expect(r.scip).toMatchObject({ documents: 22, stale: 1 });
    const edges = edgesOf(dump(paths));
    const own = edges.filter((e) => inferredKinds(e) && e.fileId.endsWith("PostList.tsx"));
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((e) => e.source === undefined)).toBe(true);
    // The other files are still covered.
    expect(edges.some((e) => e.source === "scip" && e.fileId.endsWith("index.tsx"))).toBe(true);
  });

  it("ignores a document whose file was edited after the index, though no definition moved", async () => {
    const { fx, paths, scip } = await setup();
    const file = join(fx.dir, "apps/web/src/components/PostList.tsx");
    const before = readFileSync(file, "utf8");
    // A second call in the body of PostList, on a line that already exists: nothing moves.
    const after = before.replace("{slugify(debounced)}", "{slugify(debounced)}{slugify(query)}");
    expect(after).not.toBe(before);
    writeFileSync(file, after);
    touch(file, 2 * HOUR);
    expect(statSync(file).mtimeMs).toBeGreaterThan(statSync(scip).mtimeMs);
    const r = await indexRepo(paths, { layer: "main", scip });
    expect(r.scip).toMatchObject({ documents: 22, stale: 1 });
    const own = edgesOf(dump(paths)).filter((e) => inferredKinds(e) && e.fileId.endsWith("PostList.tsx"));
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((e) => e.source === undefined)).toBe(true);
  });

  it("reads precise.scip of the config, relative to the repo root, and a targeted run keeps the edges", async () => {
    const { fx, paths, scip } = await setup();
    copyFileSync(scip, join(fx.dir, "index.scip"));
    touch(join(fx.dir, "index.scip"), HOUR);
    ensureDataDir(paths);
    saveProjectConfig(paths, { precise: { scip: "index.scip" } });
    expect(loadConfig(paths).precise).toEqual({ scip: "index.scip" });
    const full = await indexRepo(paths, { layer: "main" });
    expect(full.scip?.edges).toBeGreaterThan(0);
    const before = JSON.stringify(dump(paths));
    // The targeted run writes this file and re-resolves its importers, which must come out with the same edges.
    const targeted = await indexRepo(paths, { layer: "main", files: ["apps/web/src/lib/slug.ts"] });
    expect(targeted.scip).toBeDefined();
    expect(JSON.stringify(dump(paths))).toBe(before);
  });

  it("warns once and keeps the inferred edges when the file the config names is missing", async () => {
    const { paths } = await setup();
    ensureDataDir(paths);
    saveProjectConfig(paths, { precise: { scip: "no-such-dir/missing.scip" } });
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const r = await indexRepo(paths, { layer: "main" });
    await indexRepo(paths, { layer: "main", files: ["apps/web/src/lib/slug.ts"] });
    const lines = write.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("SCIP index"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("missing.scip not found; keeping inferred edges");
    expect(r.scip).toBeUndefined();
    expect(JSON.stringify(dump(paths))).not.toContain('"source"');
  });

  it("rejects a file that is not a SCIP index", async () => {
    const { fx, paths } = await setup();
    const bad = join(fx.dir, "bad.scip");
    writeFileSync(bad, Buffer.from([0x12, 0xff, 0x01]));
    await expect(indexRepo(paths, { layer: "main", scip: bad })).rejects.toThrow(/not a readable SCIP index/);
  });
});

const pathOf = (fileId: string): string => fileId.split(":").slice(2).join(":");

const scipDir = join(dirname(fileURLToPath(import.meta.url)), "../../../../fixtures/scip");

/** Indexes a fixture with its committed index (dated an hour ahead of the copy) and returns the scip edges of one file. */
async function shapeEdges(fixture: string, file: string): Promise<string[]> {
  const fx = await materializeFixture(fixture);
  fixtures.push(fx);
  const data = mkdtempSync(join(tmpdir(), "codeplumb-scip-shapes-"));
  dataDirs.push(data);
  const scip = join(data, `${fixture}.scip`);
  copyFileSync(join(scipDir, `${fixture}.scip`), scip);
  touch(scip, HOUR);
  const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  await indexRepo(paths, { layer: "main", scip });
  const prefix = (id: string): string =>
    id.replace(`sym:${fixture}:`, "").replace(`file:${fixture}:`, "file ");
  return edgesOf(dump(paths))
    .filter((e) => e.source === "scip" && pathOf(e.fileId) === file)
    .map((e) => `${e.kind} ${prefix(e.src)} -> ${prefix(e.dst)}`)
    .sort();
}

describe("precise mode on the precise_shapes file of go, rust and python", () => {
  // The exact scip edges of each new file as map.ts writes them today. A line marked `wrong today: <bug id>` is wrong,
  // and a comment with that mark stands for an edge that is missing; the slice that fixes the bug flips that line.
  it("go: writes these edges", async () => {
    const f = "internal/precise/precise_shapes.go";
    expect(await shapeEdges("go-basic", f)).toEqual(
      [
        `calls ${f}#Build -> ${f}#Apply`,
        `calls ${f}#Build -> ${f}#NewWidget`,
        `calls ${f}#Build -> ${f}#Identity`,
        // `double` passed as a value to Apply is no call: a `references` edge.
        `references ${f}#Build -> ${f}#double`,
        `calls ${f}#Outer -> ${f}#double`,
        // A read of a field of Widget in Build: the field has no node, so the edge goes to its owner.
        `references_type ${f}#Build -> ${f}#Widget`,
        `references_type ${f}#NewWidget -> ${f}#Widget`,
        `references_type ${f}#Red -> ${f}#Color`,
        `references_type ${f}#Widgets -> ${f}#Widget`,
      ].sort(),
    );
  });

  it("rust: writes these edges", async () => {
    const f = "crates/core/src/bin/precise_shapes.rs";
    expect(await shapeEdges("rust-basic", f)).toEqual(
      [
        `calls ${f}#build -> ${f}#Widget.new`,
        `calls ${f}#build -> ${f}#apply`,
        `calls ${f}#build -> ${f}#identity`,
        // `twice!(total)` is a call of the macro `twice!`.
        `calls ${f}#build -> ${f}#twice!`,
        // `double` passed as a value to apply is no call: a `references` edge.
        `references ${f}#build -> ${f}#double`,
        `calls ${f}#main -> ${f}#build`,
        `calls ${f}#main -> ${f}#outer`,
        `calls ${f}#main -> ${f}#widgets`,
        `calls ${f}#outer -> ${f}#double`,
        // The call of `build()` in `mod tests { fn builds }` is attributed to `tests.builds`, which has a node.
        `calls ${f}#tests.builds -> ${f}#build`,
        `references_type ${f}#Widget.new -> ${f}#Widget`,
        `references_type ${f}#build -> ${f}#Color`,
        `references_type ${f}#build -> ${f}#Widget`,
        // `Vec<Widget>` in the return type of widgets is a type argument, not a JSX tag.
        `references_type ${f}#widgets -> ${f}#Widget`,
        // A type alias is a source: `type Sizes = Vec<Widget>` uses Widget.
        `references_type ${f}#Sizes -> ${f}#Widget`,
        // `impl Widget {` is outside every symbol: a file-level type reference is an edge from the file.
        `references_type file ${f} -> ${f}#Widget`,
      ].sort(),
    );
  });

  it("python: writes these edges", async () => {
    const f = "src/acme/precise_shapes.py";
    expect(await shapeEdges("python-basic", f)).toEqual(
      [
        `calls ${f}#build -> ${f}#apply`,
        `calls ${f}#build -> ${f}#identity`,
        // `Widget(3)` constructs: a type-like target followed by `(` is `calls`, not `references_type`.
        `calls ${f}#build -> ${f}#Widget`,
        // `double` passed as a value to apply is no call: a `references` edge.
        `references ${f}#build -> ${f}#double`,
        // The decorator `@tracked` is a call; the python symbol range starts at `def`, and a decorator line belongs to
        // the definition below it, so the edge is from `double`.
        `calls ${f}#double -> ${f}#tracked`,
        `calls ${f}#outer -> ${f}#double`,
        `references_type ${f}#build -> ${f}#Color`,
        // A read of an attribute set in `Widget.__init__` (`self.size = ...`): the attribute belongs to Widget.
        `references_type ${f}#build -> ${f}#Widget`,
        `references_type ${f}#widgets -> ${f}#Widget`,
      ].sort(),
    );
  });
});

describe("precise mode on rust tuple structs, patterns and traits (fixture rust-precise)", () => {
  it("rust: writes these edges", async () => {
    const f = "src/main.rs";
    expect(await shapeEdges("rust-precise", f)).toEqual(
      [
        // `impl_unit!(Meters => "m", Marker => "-");` at the top of the file: the macro is called, the types are named.
        `calls file ${f} -> ${f}#impl_unit!`,
        `references_type file ${f} -> ${f}#Marker`,
        `calls ${f}#Area.describe -> ${f}#Area.area`,
        // `Meters(self.0 * 2.0)` builds a tuple struct: a construction, so a call of the type.
        `calls ${f}#Meters.double -> ${f}#Meters`,
        `calls ${f}#Meters.extract -> ${f}#Meters`,
        `calls ${f}#Meters.extract -> ${f}#TooLong`,
        // `define_error! { pub struct TooLong(Meters); }`: the struct the macro declares is a node, and the call that
        // declares it belongs to it, as rust-analyzer's range of the struct holds the call.
        `calls ${f}#TooLong -> ${f}#define_error!`,
        `calls ${f}#build -> ${f}#Meters`,
        `calls ${f}#build -> ${f}#Meters.double`,
        `calls ${f}#build -> ${f}#Meters.new`,
        `calls ${f}#build -> ${f}#Shape.area`,
        `calls ${f}#build -> ${f}#Wrap`,
        `calls ${f}#build -> ${f}#first`,
        `calls ${f}#build -> ${f}#fresh`,
        `calls ${f}#build -> ${f}#total`,
        `calls ${f}#build -> ${f}#unwrap_meters`,
        `calls ${f}#checked -> ${f}#Meters.extract`,
        // `A::default().area()` on a type parameter bound by Area: the trait's method.
        `calls ${f}#fresh -> ${f}#Area.area`,
        `calls ${f}#main -> ${f}#Area.describe`,
        `calls ${f}#main -> ${f}#Meters`,
        `calls ${f}#main -> ${f}#Shape.default`,
        `calls ${f}#main -> ${f}#build`,
        `calls ${f}#main -> ${f}#checked`,
        `calls ${f}#main -> ${f}#units`,
        // `unit_fn!(metre, "m");`: rust-analyzer defines `metre` at the argument; the index gives it a node over the
        // call (the parser sees only a macro call), and the call belongs to it.
        `calls ${f}#marker -> ${f}#unit_fn!`,
        `calls ${f}#metre -> ${f}#unit_fn!`,
        `calls ${f}#units -> ${f}#marker`,
        `calls ${f}#units -> ${f}#metre`,
        // `.map(Area::area)` passes the method: a reference, no call.
        `references ${f}#total -> ${f}#Area.area`,
        // `impl Area for Shape {` and the other impl headers sit outside every symbol: edges from the file.
        `references_type file ${f} -> ${f}#Area`,
        `references_type file ${f} -> ${f}#Extract`,
        `references_type file ${f} -> ${f}#Meters`,
        `references_type file ${f} -> ${f}#Shape`,
        // `type Error = TooLong;` in `impl Extract for Meters` (an associated type of an impl is no node).
        `references_type file ${f} -> ${f}#TooLong`,
        // `Self::Error` names the trait's associated type, a member of the trait.
        `references_type ${f}#Extract.extract -> ${f}#Extract`,
        `references_type ${f}#Meters.double -> ${f}#Meters`,
        `references_type ${f}#Meters.extract -> ${f}#Extract`,
        `references_type ${f}#Shape.area -> ${f}#Shape`,
        `references_type ${f}#Shape.default -> ${f}#Shape`,
        `references_type ${f}#TooLong -> ${f}#Meters`,
        `references_type ${f}#build -> ${f}#Marker`,
        `references_type ${f}#build -> ${f}#Meters`,
        `references_type ${f}#build -> ${f}#Shape`,
        `references_type ${f}#checked -> ${f}#Meters`,
        // `if let Some(Meters(v)) = ...` and `let Meters(v) = m;` take a value apart: patterns, no construction.
        `references_type ${f}#first -> ${f}#Meters`,
        `references_type ${f}#fresh -> ${f}#Area`,
        // `Meters::unit()` and `<Marker as Unit>::unit()`: the methods come from the macro and have no node of their
        // own; the types and the trait are named.
        `references_type ${f}#main -> ${f}#Marker`,
        `references_type ${f}#main -> ${f}#Meters`,
        `references_type ${f}#main -> ${f}#Shape`,
        `references_type ${f}#main -> ${f}#Unit`,
        `references_type ${f}#total -> ${f}#Area`,
        `references_type ${f}#unwrap_meters -> ${f}#Meters`,
        // The parameter pattern `Wrap(m): Wrap<Meters>`.
        `references_type ${f}#unwrap_meters -> ${f}#Wrap`,
      ].sort(),
    );
  });
});

describe("precise mode on the shapes files of java, c# and typescript", () => {
  // Same convention as above: the exact scip edges as map.ts writes them today, `wrong today: <bug id>` on a wrong or
  // missing edge.
  it("java: writes these edges", async () => {
    const f = "core/src/main/java/com/acme/core/PreciseShapes.java";
    expect(await shapeEdges("java-basic", f)).toEqual(
      [
        `calls ${f}#PreciseShapes.build -> ${f}#PreciseShapes.apply`,
        `calls ${f}#PreciseShapes.build -> ${f}#PreciseShapes.identity`,
        // `new Widget(3)` reaches the constructor `Widget.Widget` and the implicit constructor of `new Plain()` (no
        // symbol of its own) reaches the class `Plain`.
        `calls ${f}#PreciseShapes.build -> ${f}#Plain`,
        `calls ${f}#PreciseShapes.build -> ${f}#Widget.Widget`,
        // `PreciseShapes::twice` is a method reference, no call: a `references` edge.
        `references ${f}#PreciseShapes.build -> ${f}#PreciseShapes.twice`,
        `calls ${f}#PreciseShapes.outer -> ${f}#PreciseShapes.twice`,
        // The local class `Local` has no node of its own: its call of twice is attributed to outer, and `new Local()`
        // makes no edge.
        `references_type ${f}#PreciseShapes.build -> ${f}#Color`,
        `references_type ${f}#PreciseShapes.build -> ${f}#Plain`,
        `references_type ${f}#PreciseShapes.build -> ${f}#PreciseShapes`,
        `references_type ${f}#PreciseShapes.build -> ${f}#Tag`,
        `references_type ${f}#PreciseShapes.build -> ${f}#Widget`,
        // The constructor assigns the field `size`, which has no node: the edge goes to its owner.
        `references_type ${f}#Widget.Widget -> ${f}#Widget`,
        // `List<Widget>` in the return type of widgets is a type argument, not a JSX tag.
        `references_type ${f}#PreciseShapes.widgets -> ${f}#Widget`,
      ].sort(),
    );
  });

  it("java: a tab-indented file keeps its document and its edges (#210)", async () => {
    // scip-java 0.12.3 reports columns with tabs expanded (a tab to the next multiple of 8, minus 7 for each tab of the
    // leading run), so before #210 this document was stale and had no edges.
    const f = "core/src/main/java/com/acme/core/TabIndented.java";
    const fx = await materializeFixture("java-basic");
    fixtures.push(fx);
    const data = mkdtempSync(join(tmpdir(), "codeplumb-scip-tabs-"));
    dataDirs.push(data);
    const scip = join(data, "java-basic.scip");
    copyFileSync(join(scipDir, "java-basic.scip"), scip);
    touch(scip, HOUR);
    const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    const r = await indexRepo(paths, { layer: "main", scip });
    expect(r.scip).toMatchObject({ stale: 0 });
    const prefix = (id: string): string => id.replace("sym:java-basic:", "");
    const edges = edgesOf(dump(paths))
      .filter((e) => e.source === "scip" && pathOf(e.fileId) === f)
      .map((e) => `${e.kind} ${prefix(e.src)} -> ${prefix(e.dst)}`)
      .sort();
    const g = "core/src/main/java/com/acme/core";
    expect(edges).toEqual(
      [
        `calls ${f}#TabIndented.loud -> ${g}/Greeter.java#Greeter.greet`,
        `calls ${f}#TabIndented.loud -> ${g}/LoudGreeter.java#LoudGreeter`,
        `calls ${f}#TabIndented.loud -> ${g}/Strings.java#Strings.shout`,
        `calls ${f}#TabIndented.spaced -> ${g}/Strings.java#Strings.shout`,
        `calls ${f}#TabIndented.twice -> ${g}/Strings.java#Strings.shout`,
        `references_type ${f}#TabIndented.loud -> ${g}/Greeter.java#Greeter`,
        `references_type ${f}#TabIndented.loud -> ${g}/Strings.java#Strings`,
        `references_type ${f}#TabIndented.spaced -> ${g}/Strings.java#Strings`,
        `references_type ${f}#TabIndented.twice -> ${g}/Strings.java#Strings`,
      ].sort(),
    );
  });

  it("java: the definition of the annotation element Tag#value() maps to the node Tag.value", async () => {
    const f = "core/src/main/java/com/acme/core/PreciseShapes.java";
    const fx = await materializeFixture("java-basic");
    fixtures.push(fx);
    const data = mkdtempSync(join(tmpdir(), "codeplumb-scip-shapes-"));
    dataDirs.push(data);
    const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    await indexRepo(paths, { layer: "main" });
    const symbols = (
      dump(paths).symbols as {
        id: string;
        name: string;
        kind: SymbolKind;
        startLine: number;
        endLine: number;
      }[]
    ).filter((s) => s.id.startsWith("sym:java-basic:") && s.id.includes(`${f}#`));
    const tagValue = symbols.find((s) => s.name === "Tag.value");
    expect(tagValue?.kind).toBe("method");
    const descriptor = scipDescriptor("semanticdb maven maven/com.acme/core 1.0 com/acme/core/Tag#value().");
    expect(descriptor?.name).toBe("value");
    expect(
      matchDefinition(symbols, tagValue?.startLine ?? 0, descriptor?.name ?? "", descriptor?.suffix),
    ).toBe(tagValue);
  });

  // scip-dotnet 0.2.16 is not installed on the machine that made the other indexes, so there is no
  // `fixtures/scip/csharp-basic.scip` and C# is unmeasured. The source is `fixtures/csharp-basic/src/Core/PreciseShapes.cs`;
  // once the index exists, replace this with an `it` that calls `shapeEdges("csharp-basic", "src/Core/PreciseShapes.cs")`.
  // Expected to show (`.ctor` of the primary constructor and of `Gadget`, now matched), b4 (a `.ctor` at the
  // class name) and b10 (the method group `Twice`).
  it.todo("csharp: writes these edges (unmeasured: no scip-dotnet index)");

  it("typescript: writes these edges for shapes.ts", async () => {
    const f = "src/shapes.ts";
    expect(await shapeEdges("ts-precise", f)).toEqual(
      [
        `calls ${f}#build -> ${f}#Widget.constructor`,
        `calls ${f}#build -> ${f}#apply`,
        `calls ${f}#build -> ${f}#identity`,
        // `double` is passed by name to apply, which is no call: a `references` edge.
        `references ${f}#build -> ${f}#double`,
        // In `double\n  (total)` the `(` is on the next line: a call.
        `calls ${f}#build -> ${f}#double`,
        // The getter and the setter of `size` are callables: reading and writing `w.size` are `references`, not calls.
        `references ${f}#build -> ${f}#Widget.size`,
        `references ${f}#build -> ${f}#Widget.size~2`,
        `calls ${f}#load -> ${f}#Widget.constructor`,
        `calls ${f}#outer -> ${f}#double`,
        `references_type ${f}#build -> ${f}#Color`,
        // The constructor and the accessors of `size` use the field `current`, which has no node: the edge goes
        // to its owner Widget.
        `references_type ${f}#Widget.constructor -> ${f}#Widget`,
        `references_type ${f}#Widget.size -> ${f}#Widget`,
        `references_type ${f}#Widget.size~2 -> ${f}#Widget`,
        // `Promise<Widget>` in the return type of load is a type argument, not a JSX tag.
        `references_type ${f}#load -> ${f}#Widget`,
      ].sort(),
    );
  });

  it("typescript: writes these edges for view.tsx", async () => {
    const f = "src/view.tsx";
    const shapes = "src/shapes.ts";
    expect(await shapeEdges("ts-precise", f)).toEqual(
      [
        `calls ${f}#Page -> ${shapes}#Widget.constructor`,
        `calls ${f}#Page -> ${shapes}#load`,
        // Panel reads and writes `size` of Widget (its getter and setter): `references`.
        `references ${f}#Panel -> ${shapes}#Widget.size`,
        `references ${f}#Panel -> ${shapes}#Widget.size~2`,
        `references_type ${f}#Panel -> ${shapes}#Widget`,
        // `IntrinsicElements` is declared inside `declare global { namespace JSX { } }`: it is a symbol now.
        `references_type ${f}#Panel -> ${f}#IntrinsicElements`,
        // `Promise<Widget>` in a `.tsx` file has a type target: `references_type`, not `renders`.
        `references_type ${f}#Page -> ${shapes}#Widget`,
        `renders ${f}#Page -> ${f}#Panel`,
      ].sort(),
    );
  });

  it("typescript: keeps labels.ts despite the quoted property name", async () => {
    // The descriptor name of `"aria-label"` carries the quotes while the file text does not: compared unquoted, the
    // document is not stale and `references_type label -> Labels` is written.
    expect(await shapeEdges("ts-precise", "src/labels.ts")).toEqual([
      "references_type src/labels.ts#label -> src/labels.ts#Labels",
    ]);
  });
});

describe("staleness of a document whose text is not in the index", () => {
  const SCHEME = "scip-test npm pkg 1.0.0";
  const varint = (n: number): number[] => {
    const out: number[] = [];
    let v = n;
    while (v >= 128) {
      out.push((v % 128) | 128);
      v = Math.floor(v / 128);
    }
    out.push(v);
    return out;
  };
  const str = (no: number, s: string): number[] => enc(no, 2, Buffer.from(s, "utf8"));
  const occurrence = (line: number, start: number, end: number, symbol: string, roles: number): number[] =>
    enc(
      2,
      2,
      Uint8Array.from([
        ...enc(1, 2, Uint8Array.from([...varint(line), ...varint(start), ...varint(end)])),
        ...str(2, symbol),
        ...(roles ? enc(3, 0, roles) : []),
      ]),
    );

  /** One document `src/a.ts` in an index file, with `ref` as the project root metadata. */
  function writeIndex(occurrences: number[][], path = "src/a.ts"): string {
    const dir = mkdtempSync(join(tmpdir(), "codeplumb-scip-stale-"));
    dataDirs.push(dir);
    const file = join(dir, "a.scip");
    const doc = [...str(1, path), ...occurrences.flat()];
    writeFileSync(
      file,
      Buffer.from([...enc(1, 2, Uint8Array.from(str(3, "file:///x"))), ...enc(2, 2, Uint8Array.from(doc))]),
    );
    return file;
  }

  const sourceFile = (
    source: string,
    symbols: ScipSourceFile["symbols"],
    path = "src/a.ts",
  ): ((p: string) => ScipSourceFile | undefined) => {
    return (p) => (p === path ? { id: "file:a", source, contentHash: "", mtimeMs: 0, symbols } : undefined);
  };

  it("resolves a symbol two packages define (a copied package.json) to the copy in the reference's package", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeplumb-scip-shared-"));
    dataDirs.push(dir);
    const index = join(dir, "a.scip");
    const docs: [string, number[][]][] = [
      ["apps/one/src/b.ts", [occurrence(0, 16, 22, `${SCHEME} src/b.ts/target().`, 1)]],
      ["apps/two/src/b.ts", [occurrence(0, 16, 22, `${SCHEME} src/b.ts/target().`, 1)]],
      [
        "apps/two/src/a.ts",
        [
          occurrence(0, 16, 22, `${SCHEME} src/a.ts/caller().`, 1),
          occurrence(1, 2, 8, `${SCHEME} src/b.ts/target().`, 0),
        ],
      ],
    ];
    writeFileSync(
      index,
      Buffer.from([
        ...enc(1, 2, Uint8Array.from(str(3, "file:///x"))),
        ...docs.flatMap(([path, occ]) => enc(2, 2, Uint8Array.from([...str(1, path), ...occ.flat()]))),
      ]),
    );
    const files: Record<string, ScipSourceFile> = {};
    for (const app of ["one", "two"]) {
      files[`apps/${app}/src/b.ts`] = {
        id: `file:${app}:b`,
        source: "export function target() {}\n",
        contentHash: "",
        mtimeMs: 0,
        symbols: [{ id: `sym:${app}:target`, name: "target", kind: "function", startLine: 1, endLine: 1 }],
      };
    }
    files["apps/two/src/a.ts"] = {
      id: "file:two:a",
      source: "export function caller() {\n  target();\n}\n",
      contentHash: "",
      mtimeMs: 0,
      symbols: [{ id: "sym:two:caller", name: "caller", kind: "function", startLine: 1, endLine: 3 }],
    };
    const r = await mapScip(index, (p) => files[p], { ignoreMtime: true });
    expect(r.edges.get("file:two:a")?.map((e) => [e.src, e.dst, e.kind])).toEqual([
      ["sym:two:caller", "sym:two:target", "calls"],
    ]);
  });

  it("keeps lines in step when the indexer counts U+2028 or a lone CR as a line break", async () => {
    // scip-typescript 0.6.2 on this file puts `later` on line 2 and the call of `msg` on line 3 (0-based): the TypeScript
    // compiler ends a line at U+2028. tree-sitter does not, so the graph has them on lines 2 and 3 (1-based).
    const source =
      'export function msg(): string { return "one\u2028two"; }\nexport function later(): string {\n  return msg();\n}\n';
    const symbols: ScipSourceFile["symbols"] = [
      { id: "sym:msg", name: "msg", kind: "function", startLine: 1, endLine: 1 },
      { id: "sym:later", name: "later", kind: "function", startLine: 2, endLine: 4 },
    ];
    const occ = [
      occurrence(0, 16, 19, `${SCHEME} src/a.ts/msg().`, 1),
      occurrence(2, 16, 21, `${SCHEME} src/a.ts/later().`, 1),
      occurrence(3, 9, 12, `${SCHEME} src/a.ts/msg().`, 0),
    ];
    const r = await mapScip(writeIndex(occ), sourceFile(source, symbols), { ignoreMtime: true });
    expect(r.stats.stale).toBe(0);
    expect(r.edges.get("file:a")?.map((e) => [e.src, e.dst, e.kind])).toEqual([
      ["sym:later", "sym:msg", "calls"],
    ]);
    // A lone CR in a comment: javac and pyright end a line there (so `later` is on line 3), go/token and rust-analyzer do not.
    const cr = "class Msg:\n    pass  # a\rb\ndef later():\n    return Msg()\n";
    const pyOcc = [
      occurrence(0, 6, 9, `${SCHEME} src/a.py/Msg#`, 1),
      occurrence(3, 4, 9, `${SCHEME} src/a.py/later().`, 1),
      occurrence(4, 11, 14, `${SCHEME} src/a.py/Msg#`, 0),
    ];
    const pySymbols: ScipSourceFile["symbols"] = [
      { id: "sym:Msg", name: "Msg", kind: "class", startLine: 1, endLine: 2 },
      { id: "sym:later", name: "later", kind: "function", startLine: 3, endLine: 4 },
    ];
    const py = await mapScip(writeIndex(pyOcc, "src/a.py"), sourceFile(cr, pySymbols, "src/a.py"), {
      ignoreMtime: true,
    });
    expect(py.stats.stale).toBe(0);
    expect(py.edges.get("file:a")?.map((e) => [e.src, e.dst, e.kind])).toEqual([
      ["sym:later", "sym:Msg", "calls"],
    ]);
  });

  it("rust: an attribute line belongs to the item below it, as rust-analyzer's range of the item holds it", async () => {
    const source =
      "#[derive(Clone)]\n#[marker(Meters)]\npub struct Wrapper(u32);\n\npub struct Meters(f64);\n";
    const symbols: ScipSourceFile["symbols"] = [
      { id: "sym:Wrapper", name: "Wrapper", kind: "class", startLine: 3, endLine: 3 },
      { id: "sym:Meters", name: "Meters", kind: "class", startLine: 5, endLine: 5 },
    ];
    const occ = [
      occurrence(1, 9, 15, `${SCHEME} src/lib.rs/Meters#`, 0),
      occurrence(2, 11, 18, `${SCHEME} src/lib.rs/Wrapper#`, 1),
      occurrence(4, 11, 17, `${SCHEME} src/lib.rs/Meters#`, 1),
    ];
    const r = await mapScip(writeIndex(occ, "src/lib.rs"), sourceFile(source, symbols, "src/lib.rs"), {
      ignoreMtime: true,
    });
    expect(r.edges.get("file:a")?.map((e) => [e.src, e.dst, e.kind])).toEqual([
      ["sym:Wrapper", "sym:Meters", "references_type"],
    ]);
  });

  it("does not drop a document for a quoted property name", async () => {
    const source = 'class Labels {\n  "aria-label": string;\n}\n';
    const index = writeIndex([
      occurrence(0, 6, 12, `${SCHEME} src/a.ts/Labels#`, 1),
      occurrence(1, 3, 13, `${SCHEME} src/a.ts/Labels#\`"aria-label"\`.`, 1),
    ]);
    const r = await mapScip(
      index,
      sourceFile(source, [{ id: "sym:Labels", name: "Labels", kind: "class", startLine: 1, endLine: 3 }]),
    );
    expect(r.stats).toMatchObject({ documents: 1, stale: 0 });
  });

  it("does not drop a document for a constructor defined at the class name", async () => {
    const source = "class Widget {\n  Widget() {}\n}\n";
    const index = writeIndex([
      occurrence(0, 6, 12, `${SCHEME} src/a.ts/Widget#`, 1),
      occurrence(0, 6, 12, `${SCHEME} src/a.ts/Widget#\`.ctor\`().`, 1),
      occurrence(1, 2, 8, `${SCHEME} src/a.ts/Widget#\`<init>\`().`, 1),
    ]);
    const r = await mapScip(
      index,
      sourceFile(source, [{ id: "sym:Widget", name: "Widget", kind: "class", startLine: 1, endLine: 3 }]),
    );
    expect(r.stats.stale).toBe(0);
  });

  describe("java tab columns (#210)", () => {
    const source = "class A {\n\tint\tcount;\n\tvoid run() {}\n}\n";
    const symbols: ScipSourceFile["symbols"] = [
      { id: "sym:A", name: "A", kind: "class", startLine: 1, endLine: 4 },
    ];
    const run = (countStart: number) =>
      mapScip(
        writeIndex(
          [
            occurrence(0, 6, 7, `${SCHEME} src/A.java/A#`, 1),
            occurrence(1, countStart, countStart + 5, `${SCHEME} src/A.java/A#count.`, 1),
            occurrence(2, 6, 9, `${SCHEME} src/A.java/A#run().`, 1),
          ],
          "src/A.java",
        ),
        sourceFile(source, symbols, "src/A.java"),
      );

    it("maps scip-java's expanded columns back: the document is not stale and every definition matches", async () => {
      // `count` is at character 5 of `\tint\tcount;`; scip-java reports 9 (16 with tabs to 8-column stops, minus 7 for
      // the leading tab). `run` at character 6 of `\tvoid run()` is reported at 6, the same number.
      const r = await run(9);
      expect(r.stats).toMatchObject({ documents: 1, stale: 0, unmodeled: 0 });
    });

    it("leaves columns that are already character offsets alone", async () => {
      const r = await run(5);
      expect(r.stats).toMatchObject({ documents: 1, stale: 0, unmodeled: 0 });
    });
  });

  describe("definition matching", () => {
    type Sym = ScipSourceFile["symbols"][number];
    const sym = (name: string, kind: Sym["kind"], startLine: number, endLine: number): Sym => ({
      id: `sym:${name}`,
      name,
      kind,
      startLine,
      endLine,
    });
    /** The id each definition (one per entry of `defs`, all on line 1) maps to, through the call `use()` at line 2. */
    async function mapped(symbols: Sym[], descriptors: string[]): Promise<(string | undefined)[]> {
      const out: (string | undefined)[] = [];
      for (const d of descriptors) {
        // Line 1 spells the declared name (the stale check compares it), line 2 calls it.
        const spelled = d.replace(/[`().#]/g, "");
        const index = writeIndex([
          occurrence(0, 0, spelled.length, `${SCHEME} src/a.ts/Foo#${d}`, 1),
          occurrence(1, 0, 3, `${SCHEME} src/a.ts/Foo#${d}`, 0),
        ]);
        const r = await mapScip(
          index,
          sourceFile(`${spelled}\nFoo()\n`, [...symbols, sym("use", "function", 2, 2)]),
          { ignoreMtime: true },
        );
        out.push([...r.edges.values()].flat()[0]?.dst);
      }
      return out;
    }

    it("(a) prefers the innermost symbol whose last segment is the name over the innermost by span", async () => {
      const symbols = [
        sym("Foo", "class", 1, 1),
        sym("Foo.x", "method", 1, 1),
        sym("Foo.Foo", "method", 1, 1),
      ];
      expect(await mapped(symbols, ["x.", "Foo#"])).toEqual(["sym:Foo.x", "sym:Foo"]);
    });

    it("(b) maps <init>, .ctor and <constructor> to the constructor, else the class", async () => {
      const withCtor = [sym("Foo", "class", 1, 1), sym("Foo.Foo", "method", 1, 1)];
      expect(await mapped(withCtor, ["`<init>`().", "`.ctor`().", "`<constructor>`()."])).toEqual([
        "sym:Foo.Foo",
        "sym:Foo.Foo",
        "sym:Foo.Foo",
      ]);
      const named = [sym("Foo", "class", 1, 1), sym("Foo.constructor", "method", 1, 1)];
      expect(await mapped(named, ["`<init>`()."])).toEqual(["sym:Foo.constructor"]);
      expect(await mapped([sym("Foo", "class", 1, 1)], ["`<init>`()."])).toEqual(["sym:Foo"]);
    });

    it("(c) maps <clinit> and .cctor to the innermost class-like symbol", async () => {
      const symbols = [sym("Foo", "class", 1, 1), sym("Foo.Foo", "method", 1, 1)];
      expect(await mapped(symbols, ["`<clinit>`().", "`.cctor`()."])).toEqual(["sym:Foo", "sym:Foo"]);
    });

    it("(d) maps <get>x and <set>x to the symbol named x; the rest is a member of its owner", async () => {
      const symbols = [sym("Foo", "class", 1, 1), sym("Foo.x", "method", 1, 1)];
      expect(await mapped(symbols, ["`<get>x`().", "`<set>x`().", "`<get>y`().", "other()."])).toEqual([
        "sym:Foo.x",
        "sym:Foo.x",
        "sym:Foo",
        "sym:Foo",
      ]);
    });

    it("leaves a definition that no symbol contains unmapped", async () => {
      expect(await mapped([sym("Bar", "class", 5, 6)], ["`<get>y`().", "other()."])).toEqual([
        undefined,
        undefined,
      ]);
    });
  });

  describe("owner attribution", () => {
    type Sym = ScipSourceFile["symbols"][number];
    const sym = (name: string, kind: Sym["kind"], startLine: number, endLine: number): Sym => ({
      id: `sym:${name}`,
      name,
      kind,
      startLine,
      endLine,
    });
    /**
     * `source` has a definition of `member` on line 2 (`member` is the text at columns 2..) and a reference to it from
     * `use`, a function on line 4. Returns the edges and the stats.
     */
    async function run(
      symbols: Sym[],
      source: string,
      member: string,
      refLine = 3,
      refText = "x",
    ): Promise<ScipResult> {
      const col = (source.split("\n")[refLine] ?? "").indexOf(refText);
      const index = writeIndex([
        occurrence(1, 2, 2 + member.length, `${SCHEME} src/a.ts/Owner#${member}.`, 1),
        occurrence(refLine, col, col + refText.length, `${SCHEME} src/a.ts/Owner#${member}.`, 0),
      ]);
      return mapScip(index, sourceFile(source, symbols), { ignoreMtime: true });
    }
    const classSource = "class Owner {\n  size: number;\n}\nfunction use(o: Owner) { return o.size; }\n";

    it("makes a read of a field a references_type edge to its class", async () => {
      const r = await run(
        [sym("Owner", "class", 1, 3), sym("use", "function", 4, 4)],
        classSource,
        "size",
        3,
        "size",
      );
      const edges = [...r.edges.values()].flat();
      expect(edges.map((e) => `${e.kind} ${e.src} -> ${e.dst}`)).toEqual([
        "references_type sym:use -> sym:Owner",
      ]);
      expect(r.stats).toMatchObject({ memberRefs: 0, unmodeled: 0, external: 0 });
    });

    it("makes a read of an enum member a references_type edge to the enum", async () => {
      const source = "enum Color {\n  Red,\n}\nfunction use() { return Color.Red; }\n";
      const r = await run(
        [sym("Color", "enum", 1, 3), sym("use", "function", 4, 4)],
        source,
        "Red",
        3,
        "Red",
      );
      expect([...r.edges.values()].flat().map((e) => `${e.kind} ${e.src} -> ${e.dst}`)).toEqual([
        "references_type sym:use -> sym:Color",
      ]);
    });

    it("makes no edge for a nested function called from its parent, and counts it in memberRefs", async () => {
      const source = "function parent() {\n  function inner() {}\n  inner();\n}\n";
      const index = writeIndex([
        occurrence(1, 11, 16, `${SCHEME} src/a.ts/parent().inner().`, 1),
        occurrence(2, 2, 7, `${SCHEME} src/a.ts/parent().inner().`, 0),
      ]);
      const r = await mapScip(index, sourceFile(source, [sym("parent", "function", 1, 4)]), {
        ignoreMtime: true,
      });
      expect([...r.edges.values()].flat()).toEqual([]);
      expect(r.stats).toMatchObject({ memberRefs: 1, otherRefs: 0 });
    });

    it("makes no edge for a Python keyword argument, whose parameter is a member of the function", async () => {
      const source = "def f(a):\n  return a\nf(a=1)\n";
      const index = writeIndex([
        occurrence(0, 6, 7, `${SCHEME} src/a.ts/f().(a)`, 1),
        occurrence(2, 2, 3, `${SCHEME} src/a.ts/f().(a)`, 0),
      ]);
      const r = await mapScip(index, sourceFile(source, [sym("f", "function", 1, 2)]), { ignoreMtime: true });
      expect([...r.edges.values()].flat()).toEqual([]);
      expect(r.stats.memberRefs).toBe(1);
    });

    it("makes no edge from a method to its class for the class's type parameter, and counts it in memberRefs", async () => {
      const source = "class Box<T> {\n  get(): T {}\n}\n";
      const index = writeIndex([
        occurrence(0, 10, 11, `${SCHEME} src/a.ts/Box#[T]`, 1),
        occurrence(1, 9, 10, `${SCHEME} src/a.ts/Box#[T]`, 0),
      ]);
      const r = await mapScip(
        index,
        sourceFile(source, [sym("Box", "class", 1, 3), sym("get", "method", 2, 2)]),
        { ignoreMtime: true },
      );
      expect([...r.edges.values()].flat()).toEqual([]);
      expect(r.stats).toMatchObject({ memberRefs: 1, unmodeled: 0, external: 0 });
    });

    it("makes no edge from a method to its class for a method parameter", async () => {
      const source = "class Box {\n  put(x: number) { return x; }\n}\n";
      const index = writeIndex([
        occurrence(1, 6, 7, `${SCHEME} src/a.ts/Box#put().(x)`, 1),
        occurrence(1, 26, 27, `${SCHEME} src/a.ts/Box#put().(x)`, 0),
      ]);
      const r = await mapScip(
        index,
        sourceFile(source, [sym("Box", "class", 1, 3), sym("put", "method", 2, 2)]),
        { ignoreMtime: true },
      );
      expect([...r.edges.values()].flat()).toEqual([]);
      expect(r.stats.memberRefs).toBe(1);
    });

    it("counts a definition with no owner as unmodeled, and keeps external for symbols without a definition", async () => {
      const r = await run([sym("use", "function", 4, 4)], classSource, "size", 3, "size");
      expect(r.stats).toMatchObject({ unmodeled: 2, external: 0, unmapped: 2 });
    });
  });

  // 30 functions `function f<i>() {}`, one per line, then `main` calling f0 and f1.
  const names = Array.from({ length: 30 }, (_, i) => `f${i}`);
  const lines = [...names.map((n) => `function ${n}() {}`), "function main() { f0(); f1(); }"];
  const symbols: ScipSourceFile["symbols"] = [
    ...names.map((n, i) => ({
      id: `sym:${n}`,
      name: n,
      kind: "function" as const,
      startLine: i + 1,
      endLine: i + 1,
    })),
    { id: "sym:main", name: "main", kind: "function", startLine: 31, endLine: 31 },
  ];
  const fn = (n: string): string => `${SCHEME} src/a.ts/${n}().`;
  const definitions = (shiftFirst: number): number[][] => [
    ...names.map((n, i) =>
      occurrence(i, 9 + (i === 0 ? shiftFirst : 0), 9 + n.length + (i === 0 ? shiftFirst : 0), fn(n), 1),
    ),
    occurrence(30, 9, 13, fn("main"), 1),
    occurrence(30, 18, 20, fn("f0"), 0),
    occurrence(30, 24, 26, fn("f1"), 0),
  ];

  it("tolerates one moved definition among 30 and leaves its symbol unmapped", async () => {
    const index = writeIndex(definitions(1));
    const r = await mapScip(index, sourceFile(lines.join("\n"), symbols));
    expect(r.stats).toMatchObject({ documents: 1, stale: 0 });
    const edges = [...r.edges.values()].flat().map((e) => `${e.src} -> ${e.dst}`);
    // f0's definition does not spell its name, so the call of f0 has no definition; the call of f1 does.
    expect(edges).toEqual(["sym:main -> sym:f1"]);
  });

  it("drops a document when a line was inserted near the top of the file", async () => {
    const index = writeIndex(definitions(0));
    const r = await mapScip(index, sourceFile(["// inserted", ...lines].join("\n"), symbols));
    expect(r.stats).toMatchObject({ documents: 1, stale: 1 });
    expect(r.edges.size).toBe(0);
  });
});

describe("call detection by language", () => {
  /** `src` has the range `name` once; the use is read at it. */
  const at = (lang: string, src: string, name = "f") => {
    const lines = src.split("\n");
    const i = lines.findIndex((l) => new RegExp(`\\b${name}\\b`).test(l));
    const start = (lines[i] as string).search(new RegExp(`\\b${name}\\b`));
    return useAt(lines, i, start, start + name.length, lang);
  };

  it("typescript, java and c#: generic arguments in <...> before the (", () => {
    for (const lang of ["typescript", "java", "csharp"]) {
      expect(at(lang, "x = f<number>(1);").called).toBe(true);
      expect(at(lang, "x = f<Map<string, int>>(1);").called).toBe(true);
      expect(at(lang, "x = f;").called).toBe(false);
      expect(at(lang, "x = f < 3;").called).toBe(false);
    }
  });

  it("go: generic arguments in [...] before the (", () => {
    expect(at("go", "x := f[int](1)").called).toBe(true);
    expect(at("go", "x := f[int]").called).toBe(false);
    expect(at("go", "x := f<int>(1)").called).toBe(false);
  });

  it("rust: ::<...> before the (", () => {
    expect(at("rust", "let x = f::<i32>(1);").called).toBe(true);
    expect(at("rust", "let x = f::<i32>;").called).toBe(false);
    expect(at("rust", "let x = f<i32>(1);").called).toBe(false);
  });

  it("rust: name! followed by (, [ or { is a call", () => {
    for (const open of ["(", "[", "{"]) expect(at("rust", `let x = f!${open}1);`).called).toBe(true);
    expect(at("rust", "let x = f!;").called).toBe(false);
    expect(at("typescript", "x = f!(1);").called).toBe(false); // the bang is Rust-only
  });

  it("python: a decorator is a call", () => {
    expect(at("python", "@f\ndef g(): pass").called).toBe(true);
    expect(at("python", "  @pkg.mod.f\ndef g(): pass", "f").called).toBe(true);
    expect(at("python", "@f(1)\ndef g(): pass").called).toBe(true);
    expect(at("python", "@Widget.register\ndef g(): pass", "register").called).toBe(true);
    expect(at("python", "x = f\ny = 1").called).toBe(false);
    expect(at("python", "x = [f]").called).toBe(false);
  });

  it("python: only the last name of a dotted decorator is a call", () => {
    expect(at("python", "@size.setter\ndef size(self): pass", "size").called).toBe(false);
    expect(at("python", "@Widget.register\ndef g(): pass", "Widget").called).toBe(false);
  });

  it("all languages: a ( at the start of the next line is a call", () => {
    for (const lang of ["typescript", "java", "csharp", "go", "rust", "python"]) {
      expect(at(lang, "x = f\n  (1)").called).toBe(true);
      expect(at(lang, "x = f\n  + 1").called).toBe(false);
      expect(at(lang, "x = f").called).toBe(false);
    }
  });

  it("new before the range constructs in typescript, java and c# only", () => {
    for (const lang of ["typescript", "java", "csharp"])
      expect(at(lang, "x = new f(1);").constructed).toBe(true);
    expect(at("go", "x = new f(1);").constructed).toBe(false);
    expect(at("typescript", "x = renew f;").constructed).toBe(false);
  });

  it("python and rust: a called name is a construction when its target is a type", () => {
    expect(at("python", "x = f(1)").constructed).toBe(true);
    expect(at("python", "x = f").constructed).toBe(false);
    expect(at("rust", "let x = f(1);").constructed).toBe(true);
    expect(at("typescript", "x = f(1);").constructed).toBe(false);
  });

  it("rust: a tuple-struct pattern is no call", () => {
    for (const line of [
      "let f(v) = m;",
      "if let Some(f(v)) = items.first() {",
      "for f(v) in items {",
      "fn g(f(m): f<T>) -> u8 {",
      "f(r) => r * 2.0,",
      "f(r) if r > 0.0 => r,",
      "f(a) | Other(a) => a,",
      "Some(f(v)) => {",
    ]) {
      expect(at("rust", line), line).toMatchObject({ called: false, constructed: false });
    }
    for (const line of [
      "let x = f(1);",
      "x == f(1) || y",
      "map.insert(k, f(v));",
      "Some(f(v)),",
      "g(f(1)) | 2",
    ]) {
      expect(at("rust", line).called, line).toBe(true);
    }
  });
});

describe("a macro definition and its call", () => {
  const symbols = [
    { name: "twice", kind: "function" as const, startLine: 1, endLine: 3 },
    { name: "twice!", kind: "function" as const, startLine: 5, endLine: 9 },
  ];

  it("matches a definition with the macro suffix to the symbol named `<name>!`", () => {
    const d = scipDescriptor("rust-analyzer cargo acme 0.1.0 twice!");
    expect(d).toEqual({ name: "twice", suffix: "macro" });
    expect(matchDefinition(symbols, 6, "twice", "macro")).toBe(symbols[1]);
    expect(matchDefinition(symbols, 2, "twice")).toBe(symbols[0]);
    expect(matchDefinition(symbols, 2, "twice", "macro")).toBeUndefined();
  });

  it("reads `name!` followed by an opener as a call", () => {
    expect(useAt(["twice!(total)"], 0, 0, 5, "rust").called).toBe(true);
    expect(useAt(["twice!{ total }"], 0, 0, 5, "rust").called).toBe(true);
  });
});

describe("precise mode on JavaScript (js-basic)", () => {
  it("javascript: JSX inside a .js file is a renders edge", async () => {
    expect(await shapeEdges("js-basic", "src/components/panel.js")).toEqual([
      "renders src/components/panel.js#Panel -> src/components/Badge.jsx#Badge",
    ]);
  });

  it("javascript: writes calls and references between the files", async () => {
    expect(await shapeEdges("js-basic", "src/index.js")).toEqual(
      [
        "calls src/index.js#main -> src/format.js#formatTotal",
        "calls src/index.js#main -> src/math.js#add",
        "references src/index.js#main -> src/components/Badge.jsx#Badge",
        "references src/index.js#main -> src/components/panel.js#Panel",
      ].sort(),
    );
    expect(await shapeEdges("js-basic", "src/config.mjs")).toEqual([
      "calls src/config.mjs#limit -> src/math.js#add",
    ]);
  });

  it("isJsxPath: every JavaScript extension and .tsx may hold JSX, .ts may not", () => {
    for (const p of ["a.tsx", "a.jsx", "a.js", "a.mjs", "a.cjs"]) expect(isJsxPath(p)).toBe(true);
    for (const p of ["a.ts", "a.mts", "a.d.ts", "a.go"]) expect(isJsxPath(p)).toBe(false);
  });
});
