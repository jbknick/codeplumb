import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { type CodePlumbPaths, resolvePaths } from "../paths/index.js";
import { expectProportionalAsync } from "../testing/ratio.js";
import {
  parseChangedLines,
  parseRange,
  type ReviewDiff,
  reviewChangedLines,
  reviewDiff,
  reviewWorkingTree,
  type SymbolChange,
} from "./diff.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const fixtures: MaterializedFixture[] = [];
const dataDirs: string[] = [];
afterEach(async () => {
  for (const d of dataDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const f of fixtures.splice(0)) await f.cleanup();
});

function pathsFor(dir: string): CodePlumbPaths {
  const data = mkdtempSync(join(tmpdir(), "codeplumb-review-data-"));
  dataDirs.push(data);
  return resolvePaths(dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
}

async function setup() {
  const fx = await materializeFixture("pnpm-turbo");
  fixtures.push(fx);
  return { fx, paths: pathsFor(fx.dir) };
}

function write(fx: MaterializedFixture, rel: string, text: string): void {
  const p = join(fx.dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}
const read = (fx: MaterializedFixture, rel: string): string => readFileSync(join(fx.dir, rel), "utf8");

function commit(fx: MaterializedFixture, message: string): void {
  fx.git(["add", "-A"]);
  fx.git(["commit", "-m", message]);
}

const byId = (d: ReviewDiff, id: string): SymbolChange => {
  const c = d.changes.find((x) => x.id === id);
  if (!c)
    throw new Error(`no change for ${id}; have ${d.changes.map((x) => `${x.kind}:${x.id}`).join(", ")}`);
  return c;
};

/** Every scenario of the issue, on one branch of a temp copy of fixtures/pnpm-turbo. */
function applyScenarios(fx: MaterializedFixture): void {
  // body change
  write(
    fx,
    "packages/utils/src/date.ts",
    read(fx, "packages/utils/src/date.ts").replace('"just now"', '"now"'),
  );
  // signature change only: a new defaulted parameter, same body
  write(
    fx,
    "packages/utils/src/time.ts",
    read(fx, "packages/utils/src/time.ts").replace(
      "current: Date = new Date()",
      "current: Date = new Date(), tz = 0",
    ),
  );
  // added
  write(
    fx,
    "packages/utils/src/slug.ts",
    `${read(fx, "packages/utils/src/slug.ts")}export function slugifyAll(xs: string[]): string[] {\n  return xs.map((x) => slugify(x));\n}\n`,
  );
  // removed (and the import that used it)
  write(fx, "packages/ui/src/internal.ts", "// Not exposed by the exports map.\n");
  // export flip: same code, no longer exported
  write(
    fx,
    "apps/web/src/lib/slug.ts",
    read(fx, "apps/web/src/lib/slug.ts").replace("export function slugify", "function slugify"),
  );
  // move to another file (the old file stays with other code, so git sees no file rename)
  const hook = read(fx, "apps/web/src/hooks/useDebounce.ts");
  write(fx, "apps/web/src/hooks/useDebounce.ts", "export const DEBOUNCE_DEFAULT_MS = 250;\n");
  write(fx, "apps/web/src/lib/debounce.ts", hook);
  // rename in place
  write(
    fx,
    "packages/db/src/queries.ts",
    read(fx, "packages/db/src/queries.ts").replace(/\blistPosts\b/g, "listAllPosts"),
  );
  // import changes
  write(
    fx,
    "packages/ui/src/card.tsx",
    `import { clsx } from "clsx";\n${read(fx, "packages/ui/src/card.tsx")}`,
  );
}

describe("reviewDiff on fixtures/pnpm-turbo branches", () => {
  it("classifies added, removed, modified, signature-only, export flip, moved and renamed", async () => {
    const { fx, paths } = await setup();
    // sanity: the fixture has what the scenarios edit
    expect(read(fx, "packages/db/src/queries.ts")).toContain("listPosts");
    fx.git(["checkout", "-b", "feature"]);
    applyScenarios(fx);
    commit(fx, "scenarios");

    const d = await reviewDiff(paths, "main", "feature");
    const out = d.changes.map((c) => `${c.kind} ${c.id}`);

    const body = byId(d, "sym:pnpm-turbo:packages/utils/src/date.ts#formatRelativeDate");
    expect(body.kind).toBe("modified");
    expect(body.signatureChanged).toBe(false);
    expect(body.exportedChanged).toBe(false);
    expect(body.before?.exactHash).not.toBe(body.after?.exactHash);
    // every side carries the last line of its range, in the same 1-based line base as `line`
    for (const side of [body.before, body.after])
      expect(side?.endLine).toBeGreaterThan(side?.line ?? Number.POSITIVE_INFINITY);

    const sig = byId(d, "sym:pnpm-turbo:packages/utils/src/time.ts#parseTimestamp");
    expect(sig.kind).toBe("modified");
    expect(sig.signatureChanged).toBe(true);
    expect(sig.after?.signature).toContain("tz = 0");

    const added = byId(d, "sym:pnpm-turbo:packages/utils/src/slug.ts#slugifyAll");
    expect(added.kind).toBe("added");
    expect(added.before).toBeUndefined();
    expect(added.locDelta).toBe(3);

    const flip = byId(d, "sym:pnpm-turbo:apps/web/src/lib/slug.ts#slugify");
    expect(flip.kind).toBe("modified");
    expect(flip.exportedChanged).toBe(true);
    expect(flip.signatureChanged).toBe(false);
    expect(flip.before?.exactHash).toBe(flip.after?.exactHash);

    const moved = byId(d, "sym:pnpm-turbo:apps/web/src/lib/debounce.ts#useDebounce");
    expect(moved.kind).toBe("moved");
    expect(moved.before?.id).toBe("sym:pnpm-turbo:apps/web/src/hooks/useDebounce.ts#useDebounce");
    expect(moved.before?.path).toBe("apps/web/src/hooks/useDebounce.ts");
    expect(moved.after?.path).toBe("apps/web/src/lib/debounce.ts");
    expect(moved.locDelta).toBe(0);

    const renamed = byId(d, "sym:pnpm-turbo:packages/db/src/queries.ts#listAllPosts");
    expect(renamed.kind).toBe("renamed");
    expect(renamed.before?.id).toBe("sym:pnpm-turbo:packages/db/src/queries.ts#listPosts");

    // the constant removed from internal.ts is a removal, and the new constant in useDebounce.ts an addition
    expect(out).toContain("removed sym:pnpm-turbo:packages/ui/src/internal.ts#INTERNAL_PADDING");
    expect(byId(d, "sym:pnpm-turbo:packages/ui/src/internal.ts#INTERNAL_PADDING").after).toBeUndefined();
    expect(out).toContain("added sym:pnpm-turbo:apps/web/src/hooks/useDebounce.ts#DEBOUNCE_DEFAULT_MS");

    expect(d.importChanges).toContainEqual({
      path: "packages/ui/src/card.tsx",
      added: ["clsx"],
      removed: [],
    });
    expect(d.files.map((f) => f.path)).toEqual([...d.files.map((f) => f.path)].sort());
    expect(d.files.find((f) => f.path === "apps/web/src/lib/debounce.ts")?.status).toBe("A");
    expect(d.base).toBe("main");
    expect(d.head).toBe("feature");
    expect(d.mergeBase).toBe(fx.git(["rev-parse", "main"]).trim());
    // nothing unrelated is reported
    expect(d.changes.every((c) => !c.id.includes("apps/api"))).toBe(true);
  });

  it("detects a renamed file as a move, with a content change inside it as a move of the same name", async () => {
    const { fx, paths } = await setup();
    fx.git(["checkout", "-b", "renamefile"]);
    fx.git(["mv", "packages/utils/src/time.ts", "packages/utils/src/clock.ts"]);
    commit(fx, "rename file");
    let d = await reviewDiff(paths, "main", "renamefile");
    expect(d.files).toEqual([{ path: "packages/utils/src/clock.ts", status: "R" }]);
    expect(d.changes).toHaveLength(1);
    expect(d.changes[0]?.kind).toBe("moved");
    expect(d.changes[0]?.id).toBe("sym:pnpm-turbo:packages/utils/src/clock.ts#parseTimestamp");

    write(
      fx,
      "packages/utils/src/clock.ts",
      read(fx, "packages/utils/src/clock.ts").replace('"just now"', '"moments ago"'),
    );
    commit(fx, "edit renamed file");
    d = await reviewDiff(paths, "main", "renamefile");
    expect(d.changes.map((c) => c.kind)).toEqual(["moved"]);
    expect(d.changes[0]?.before?.exactHash).not.toBe(d.changes[0]?.after?.exactHash);
  });

  it("reports a deleted file's functions as removed and ignores non-source files", async () => {
    const { fx, paths } = await setup();
    fx.git(["checkout", "-b", "del"]);
    fx.git(["rm", "-q", "packages/utils/src/time.ts"]);
    write(fx, "README.md", "hello\n");
    write(fx, ".env", "SECRET=1\n");
    commit(fx, "delete");
    const d = await reviewDiff(paths, "main", "del");
    expect(d.files).toEqual([{ path: "packages/utils/src/time.ts", status: "D" }]);
    expect(d.changes.map((c) => `${c.kind} ${c.id}`)).toEqual([
      "removed sym:pnpm-turbo:packages/utils/src/time.ts#parseTimestamp",
    ]);
    expect(d.changes[0]?.locDelta).toBeLessThan(0);
    expect(d.importChanges).toEqual([]);
  });

  it("diffs from the merge base: changes that landed on base after the branch point are not the branch's", async () => {
    const { fx, paths } = await setup();
    fx.git(["checkout", "-b", "topic"]);
    write(fx, "packages/utils/src/extra.ts", "export function extra(): number {\n  return 1;\n}\n");
    commit(fx, "topic");
    fx.git(["checkout", "main"]);
    write(fx, "packages/utils/src/other.ts", "export function other(): number {\n  return 2;\n}\n");
    commit(fx, "main moved on");
    const d = await reviewDiff(paths, "main", "topic");
    expect(d.mergeBase).not.toBe(fx.git(["rev-parse", "main"]).trim());
    expect(d.changes.map((c) => c.id)).toEqual(["sym:pnpm-turbo:packages/utils/src/extra.ts#extra"]);
    expect(d.changes[0]?.kind).toBe("added");
  });

  it("is deterministic and writes nothing: store untouched, no store created, working tree clean", async () => {
    const { fx, paths } = await setup();
    await indexRepo(paths, { layer: "main" });
    const sum = () => createHash("sha256").update(readFileSync(paths.dbPath)).digest("hex");
    fx.git(["checkout", "-b", "feature"]);
    applyScenarios(fx);
    commit(fx, "scenarios");
    fx.git(["checkout", "main"]);
    const before = sum();
    const a = await reviewDiff(paths, "main", "feature");
    const b = await reviewDiff(paths, "main", "feature");
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(sum()).toBe(before);
    expect(existsSync(`${paths.dbPath}-wal`)).toBe(false);
    expect(fx.git(["status", "--porcelain", "--ignored"])).toBe("");
    expect(fx.git(["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("main");

    // and with no store at all: still works and creates nothing
    const fresh = await setup();
    fresh.fx.git(["checkout", "-b", "feature"]);
    applyScenarios(fresh.fx);
    commit(fresh.fx, "scenarios");
    const d = await reviewDiff(fresh.paths, "main", "feature");
    expect(d.changes.length).toBeGreaterThan(5);
    expect(existsSync(fresh.paths.dataDir)).toBe(false);
  });

  it("rejects unknown refs, option-looking refs and bad ranges", async () => {
    const { paths } = await setup();
    await expect(reviewDiff(paths, "main", "nope")).rejects.toThrow(/unknown git ref: nope/);
    await expect(reviewDiff(paths, "--upload-pack=x", "main")).rejects.toThrow(/invalid git ref/);
    expect(parseRange("main...feature")).toEqual({ base: "main", head: "feature" });
    expect(parseRange("a/b..c")).toEqual({ base: "a/b", head: "c" });
    expect(() => parseRange("main")).toThrow(/expected <base>\.\.\.<head>/);
  });

  it("a 20-file synthetic diff (10 functions each) costs time proportional to the number of files", async () => {
    const { fx, paths } = await setup();
    const fn = (f: number, i: number, tweak: string) =>
      `export function f${f}n${i}(a: number, b: number): number {\n  const x = a * ${i} + b;\n  if (x > ${f}) {\n    return x - ${tweak};\n  }\n  return x + ${tweak};\n}\n`;
    const file = (f: number, tweak: string) =>
      `import { z } from "z${tweak}";\n${Array.from({ length: 10 }, (_, i) => fn(f, i, tweak)).join("\n")}`;
    for (let f = 0; f < 20; f++) write(fx, `packages/utils/src/gen/g${f}.ts`, file(f, "1"));
    commit(fx, "base gen");
    // A branch that changes 2 of the files and one that changes all 20: the review of the second costs no more than a
    // linear path over the first (a busy machine slows both; a quadratic path would cost 100 times as much).
    // The measure is the CPU time of this process, which does not include the `git` child processes it starts (no
    // cheap child-inclusive CPU measure exists in Node), so it covers this code's parsing and comparing, which is where
    // a quadratic path would live, and not the cost of the git calls, which grow with the number of files and are left
    // to the number of spawns the code makes.
    fx.git(["checkout", "-b", "small"]);
    for (let f = 0; f < 2; f++) write(fx, `packages/utils/src/gen/g${f}.ts`, file(f, "2"));
    commit(fx, "change two");
    fx.git(["checkout", "main"]);
    fx.git(["checkout", "-b", "big"]);
    for (let f = 0; f < 20; f++) write(fx, `packages/utils/src/gen/g${f}.ts`, file(f, "2"));
    commit(fx, "change gen");
    const d = await reviewDiff(paths, "main", "big");
    expect(d.files).toHaveLength(20);
    expect(d.changes.filter((c) => c.kind === "modified")).toHaveLength(200);
    expect(d.importChanges).toHaveLength(20);
    await expectProportionalAsync(
      () => reviewDiff(paths, "main", "small"),
      () => reviewDiff(paths, "main", "big"),
      10,
    );
  }, 120_000);
});

describe("reviewWorkingTree on fixtures/pnpm-turbo", () => {
  const SLUG = "packages/utils/src/slug.ts";
  const SLUGIFY = "sym:pnpm-turbo:packages/utils/src/slug.ts#slugify";

  it("is empty on a clean checkout", async () => {
    const { paths } = await setup();
    const d = await reviewWorkingTree(paths, "main");
    expect(d).toMatchObject({ head: "working-tree", files: [], changes: [], importChanges: [] });
  });

  it("reports an unstaged edit, a staged new file and an untracked file; skips ignored and sensitive files", async () => {
    const { fx, paths } = await setup();
    write(
      fx,
      SLUG,
      `${read(fx, SLUG)}export function extra(): number {\n  const a = 1;\n  return a + 1;\n}\n`,
    );
    write(
      fx,
      "packages/utils/src/fresh.ts",
      "export function fresh(a: number): number {\n  return a * 2;\n}\n",
    );
    write(
      fx,
      "packages/utils/src/staged.ts",
      "export function staged(a: number): number {\n  return a * 3;\n}\n",
    );
    fx.git(["add", "packages/utils/src/staged.ts"]);
    write(fx, ".gitignore", "ignored.ts\n");
    write(fx, "packages/utils/src/ignored.ts", "export function ignored(): number {\n  return 1;\n}\n");
    write(fx, ".env", "SECRET=1\n");
    const d = await reviewWorkingTree(paths, "main");
    expect(d.files.map((f) => `${f.status} ${f.path}`)).toEqual([
      "A packages/utils/src/fresh.ts",
      `M ${SLUG}`,
      "A packages/utils/src/staged.ts",
    ]);
    expect(d.changes.map((c) => `${c.kind} ${c.id.split("#")[1]}`).sort()).toEqual([
      "added extra",
      "added fresh",
      "added staged",
    ]);
    expect(d.mergeBase).toBe(fx.git(["rev-parse", "HEAD"]).trim());
  });

  it("sees a modified function and diffs from the merge base after a commit on the branch", async () => {
    const { fx, paths } = await setup();
    fx.git(["checkout", "-b", "feat/slug"]);
    write(fx, SLUG, read(fx, SLUG).replace('"v1"', '"v2"'));
    commit(fx, "feat: version bump");
    write(fx, SLUG, read(fx, SLUG).replace("toLowerCase()", "toUpperCase()"));
    const d = await reviewWorkingTree(paths, "main");
    expect(byId(d, SLUGIFY).kind).toBe("modified");
    expect(d.files.map((f) => f.path)).toEqual([SLUG]);
  });

  it("writes nothing: not the working tree, not .git/index (bytes and mtime), not a ref", async () => {
    const { fx, paths } = await setup();
    write(
      fx,
      "packages/utils/src/fresh.ts",
      "export function fresh(a: number): number {\n  return a * 2;\n}\n",
    );
    // A touched tracked file has a stale stat entry: a plain `git diff` would refresh the index and rewrite it.
    const touched = join(fx.dir, SLUG);
    const later = new Date(Date.now() + 5000);
    utimesSync(touched, later, later);
    const indexFile = join(fx.dir, ".git", "index");
    const indexBefore = { bytes: readFileSync(indexFile), mtimeMs: statSync(indexFile).mtimeMs };
    const before = [fx.git(["for-each-ref"]), fx.git(["count-objects", "-v"])];
    const d = await reviewWorkingTree(paths, "main");
    expect(d.files.map((f) => f.path)).toEqual(["packages/utils/src/fresh.ts"]); // the touched file did not change
    expect(readFileSync(indexFile).equals(indexBefore.bytes)).toBe(true);
    expect(statSync(indexFile).mtimeMs).toBe(indexBefore.mtimeMs);
    expect(existsSync(join(fx.dir, ".git", "index.lock"))).toBe(false);
    expect([fx.git(["for-each-ref"]), fx.git(["count-objects", "-v"])]).toEqual(before);
  });

  it("rejects, and sends back no whole-repo diff, when the index cannot be copied", async () => {
    const { fx, paths } = await setup();
    const index = join(fx.dir, ".git", "index");
    rmSync(index);
    mkdirSync(index);
    await expect(reviewWorkingTree(paths, "main")).rejects.toThrow(/index/);
  });

  it("from a linked worktree reads and leaves alone that worktree's own index", async () => {
    const { fx } = await setup();
    const parent = mkdtempSync(join(tmpdir(), "codeplumb-wt-"));
    dataDirs.push(parent);
    const wt = join(parent, "pnpm-turbo");
    fx.git(["worktree", "add", "-q", "-b", "wt-branch", wt]);
    try {
      const wtGit = (...args: string[]) => {
        const r = spawnSync("git", args, { cwd: wt, encoding: "utf8" });
        return r.stdout.trim();
      };
      const indexFile = resolve(wt, wtGit("rev-parse", "--git-path", "index"));
      expect(indexFile).not.toBe(join(fx.dir, ".git", "index"));
      writeFileSync(join(wt, SLUG), `${readFileSync(join(wt, SLUG), "utf8")}export const wtMarker = 1;\n`);
      const later = new Date(Date.now() + 5000);
      utimesSync(join(wt, "packages/utils/src/date.ts"), later, later); // a stale stat entry
      const before = { bytes: readFileSync(indexFile), mtimeMs: statSync(indexFile).mtimeMs };
      const d = await reviewWorkingTree(pathsFor(wt), "main");
      expect(d.files.map((f) => f.path)).toEqual([SLUG]);
      expect(readFileSync(indexFile).equals(before.bytes)).toBe(true);
      expect(statSync(indexFile).mtimeMs).toBe(before.mtimeMs);
    } finally {
      fx.git(["worktree", "remove", "--force", wt]);
    }
  });

  it("rejects an unknown base", async () => {
    const { paths } = await setup();
    await expect(reviewWorkingTree(paths, "nope")).rejects.toThrow(/unknown git ref/);
  });
});

describe("reviewChangedLines", () => {
  const helper = "../../test/helpers/routes-fixture.js";
  const sha = (p: string): string => createHash("sha256").update(readFileSync(p)).digest("hex");
  async function setupRoutes() {
    const mod = (await import(/* @vite-ignore */ helper)) as {
      materializeRoutesFixture(): {
        dir: string;
        git: (args: string[]) => string;
        write(rel: string, text: string): void;
        cleanup(): void;
      };
      ROUTES: string;
      HANDLERS: string;
    };
    const fx = mod.materializeRoutesFixture();
    const data = mkdtempSync(join(tmpdir(), "codeplumb-lines-data-"));
    dataDirs.push(data);
    const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    const base = fx.git(["rev-parse", "HEAD"]).trim();
    return { fx, paths, base, cleanup: fx.cleanup };
  }
  const edits = (fx: { write(rel: string, text: string): void }, lines: string[]): void => {
    // line 8 edited, a three-line block added after line 10, line 12 deleted
    const out = [...lines];
    out[7] = 'app.get("/posts/:id", requireAdmin, getPost);';
    out.splice(10, 0, 'app.get("/a", listUsers);', 'app.get("/b", listUsers);', 'app.get("/c", listUsers);');
    out.splice(out.indexOf('export const note = "x";'), 1);
    fx.write("routes.ts", out.join("\n"));
  };

  it("gives the ranges of an edited line, an added block and a pure deletion, for a commit range", async () => {
    const t = await setupRoutes();
    try {
      const lines = readFileSync(join(t.fx.dir, "routes.ts"), "utf8").split("\n");
      edits(t.fx, lines);
      t.fx.git(["commit", "-qam", "edit"]);
      const got = reviewChangedLines(t.paths, t.base, "HEAD");
      expect([...got.keys()]).toEqual(["routes.ts"]);
      // the edited line 8, and the block that follows line 10 (lines 11 to 13); the deleted last line adds no range
      expect(got.get("routes.ts")).toEqual([
        [8, 8],
        [11, 13],
      ]);
    } finally {
      t.cleanup();
    }
  });

  it("gives the same for the working tree, with staged and unstaged edits, and leaves the git index file alone", async () => {
    const t = await setupRoutes();
    try {
      const lines = readFileSync(join(t.fx.dir, "routes.ts"), "utf8").split("\n");
      edits(t.fx, lines);
      t.fx.write(
        "handlers.ts",
        `${readFileSync(join(t.fx.dir, "handlers.ts"), "utf8")}export const z = 1;\n`,
      );
      t.fx.git(["add", "handlers.ts"]);
      t.fx.write("untracked.ts", "export const u = 1;\n");
      const index = join(t.fx.dir, ".git", "index");
      const before = sha(index);
      const got = reviewChangedLines(t.paths, t.base, null);
      expect(sha(index)).toBe(before);
      expect(got.get("routes.ts")).toEqual([
        [8, 8],
        [11, 13],
      ]);
      expect(got.get("handlers.ts")).toEqual([[8, 8]]);
      expect(got.has("untracked.ts")).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("gives no entry for a pure deletion, a deleted file or a quoted path, and does not read file text as a header", async () => {
    const t = await setupRoutes();
    try {
      t.fx.write("odd \u00e9.ts", "export const o = 1;\n");
      t.fx.write("tab\tname.ts", "export const o = 1;\n");
      t.fx.git(["add", "-A"]);
      t.fx.git(["commit", "-qm", "odd"]);
      const base = t.fx.git(["rev-parse", "HEAD"]).trim();
      const lines = readFileSync(join(t.fx.dir, "routes.ts"), "utf8").split("\n");
      lines.splice(10, 1);
      t.fx.write("routes.ts", lines.join("\n"));
      rmSync(join(t.fx.dir, "auth.ts"));
      t.fx.write("odd \u00e9.ts", "export const o = 2;\n");
      t.fx.write("tab\tname.ts", "export const o = 2;\n");
      // a line of file text that looks like a diff header
      t.fx.write("handlers.ts", `${readFileSync(join(t.fx.dir, "handlers.ts"), "utf8")}++ b/fake.ts\n`);
      t.fx.git(["add", "-A"]);
      t.fx.git(["commit", "-qm", "more"]);
      const got = reviewChangedLines(t.paths, base, "HEAD");
      expect([...got.keys()].sort()).toEqual(["handlers.ts", "odd \u00e9.ts"]);
      expect(got.get("handlers.ts")).toEqual([[8, 8]]);
    } finally {
      t.cleanup();
    }
  });

  it("reads only the lines a diff adds, whatever the git configuration or environment asks for", async () => {
    const t = await setupRoutes();
    const saved = process.env.GIT_DIFF_OPTS;
    try {
      t.fx.git(["config", "diff.interHunkContext", "3"]);
      t.fx.git(["config", "diff.context", "5"]);
      const routes = readFileSync(join(t.fx.dir, "routes.ts"), "utf8").split("\n");
      routes[1] = `${routes[1]} // two`;
      routes[3] = "// four";
      t.fx.write("routes.ts", routes.join("\n"));
      const handlers = readFileSync(join(t.fx.dir, "handlers.ts"), "utf8").split("\n");
      handlers[5] = "  return c.json([1]);";
      t.fx.write("handlers.ts", handlers.join("\n"));
      const want = [
        [2, 2],
        [4, 4],
      ];
      for (const head of [null, "commit"]) {
        process.env.GIT_DIFF_OPTS = "--unified=3";
        if (head === "commit") {
          t.fx.git(["commit", "-qam", "edits"]);
        }
        const got = reviewChangedLines(t.paths, t.base, head === null ? null : "HEAD");
        expect(got.get("routes.ts")).toEqual(want);
        expect(got.get("handlers.ts")).toEqual([[6, 6]]);
        expect(got.size).toBe(2);
      }
    } finally {
      if (saved === undefined) delete process.env.GIT_DIFF_OPTS;
      else process.env.GIT_DIFF_OPTS = saved;
      t.cleanup();
    }
  });

  it("builds ranges from the added lines of a hunk with context, over several files, and trusts no file whose hunk does not add up", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,4 +1,5 @@",
      " one",
      "-two",
      "+TWO",
      "+extra",
      " three",
      " four",
      "\\ No newline at end of file",
      "diff --git a/c.ts b/c.ts",
      "--- a/c.ts",
      "+++ b/c.ts",
      "@@ -30 +30 @@",
      "-old",
      "+new",
      "diff --git a/d.ts b/d.ts",
      "--- a/d.ts",
      "+++ b/d.ts",
      "@@ -1,3 +1,3 @@",
      " x",
      "+y",
      "diff --git a/e.ts b/e.ts",
      "--- a/e.ts",
      "+++ b/e.ts",
      "@@ -5,2 +5,0 @@",
      "-gone",
      "-gone",
      "",
    ].join("\n");
    const got = parseChangedLines(diff);
    expect(got.get("a.ts")).toEqual([[2, 3]]);
    expect(got.get("c.ts")).toEqual([[30, 30]]);
    // d.ts: the hunk ends before its counts are met
    expect(got.has("d.ts")).toBe(false);
    // e.ts: a pure deletion
    expect(got.has("e.ts")).toBe(false);
  });

  it("refuses a merge base that is not a commit id and a head that looks like an option", async () => {
    const t = await setupRoutes();
    try {
      expect(() => reviewChangedLines(t.paths, "--output=x", null)).toThrow();
      expect(() => reviewChangedLines(t.paths, t.base, "--output=x")).toThrow();
    } finally {
      t.cleanup();
    }
  });
});
