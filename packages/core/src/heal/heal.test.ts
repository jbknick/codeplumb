import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dumpGraph, indexRepo } from "../indexer.js";
import { type CodePlumbPaths, resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import { heal, rebuildIndex, refreshWorking, staleFiles } from "./index.js";

// The helper lives outside tsconfig rootDir (src), so load it dynamically by path.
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
  vi.unstubAllEnvs();
  for (const d of dataDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const f of fixtures.splice(0)) await f.cleanup();
});

function pathsFor(dir: string): CodePlumbPaths {
  const data = mkdtempSync(join(tmpdir(), "codeplumb-heal-data-"));
  dataDirs.push(data);
  return resolvePaths(dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
}

async function setup(name: "pnpm-turbo" | "single-pkg" = "pnpm-turbo") {
  const fx = await materializeFixture(name);
  fixtures.push(fx);
  const paths = pathsFor(fx.dir);
  await indexRepo(paths, { layer: "main" });
  return { fx, paths };
}

function dump(paths: CodePlumbPaths) {
  const s = openStore(paths.dbPath);
  try {
    return JSON.stringify(dumpGraph(s));
  } finally {
    s.close();
  }
}

/** Dump of a fresh full index of whatever is checked out (the tree must be clean). */
async function freshDump(fx: MaterializedFixture): Promise<string> {
  const p = pathsFor(fx.dir);
  await indexRepo(p, { layer: "main" });
  return dump(p);
}

function write(fx: MaterializedFixture, rel: string, text: string): void {
  writeFileSync(join(fx.dir, rel), text);
}
function commit(fx: MaterializedFixture, msg: string, extra: string[] = []): void {
  fx.git(["add", "-A", "-f"]);
  fx.git(["commit", "-q", "-m", msg, ...extra]);
}
/** A commit that adds one function to `time.ts` and one new file. */
function featureCommit(fx: MaterializedFixture, tag: string): void {
  const time = readFileSync(join(fx.dir, "packages/utils/src/time.ts"), "utf8");
  write(
    fx,
    "packages/utils/src/time.ts",
    `${time}\nexport const ${tag}Hours = (n: number): number => n * 3600;\n`,
  );
  write(
    fx,
    `packages/utils/src/${tag}.ts`,
    `export function ${tag}Label(x: string): string {\n  return x + "${tag}";\n}\n`,
  );
  commit(fx, `feature ${tag}`);
}
function head(fx: MaterializedFixture): string {
  return fx.git(["rev-parse", "HEAD"]).trim();
}
function metaHead(paths: CodePlumbPaths): string | undefined {
  const s = openStore(paths.dbPath);
  try {
    return s.headSha();
  } finally {
    s.close();
  }
}

describe("heal: git-flow matrix", () => {
  const cases: [string, (fx: MaterializedFixture) => void, ((fx: MaterializedFixture) => void)?][] = [
    [
      "checkout another branch",
      (fx) => {
        fx.git(["checkout", "-q", "-b", "other"]);
        featureCommit(fx, "alpha");
        fx.git(["checkout", "-q", "main"]);
        fx.git(["checkout", "-q", "other"]); // indexed at main, healed after switching
      },
    ],
    [
      "fast-forward merge",
      (fx) => {
        fx.git(["checkout", "-q", "-b", "other"]);
        featureCommit(fx, "alpha");
        fx.git(["checkout", "-q", "main"]);
        fx.git(["merge", "-q", "--ff-only", "other"]);
      },
    ],
    [
      "merge commit",
      (fx) => {
        fx.git(["checkout", "-q", "-b", "other"]);
        featureCommit(fx, "alpha");
        fx.git(["checkout", "-q", "main"]);
        write(
          fx,
          "packages/utils/src/slug.ts",
          `${readFileSync(join(fx.dir, "packages/utils/src/slug.ts"), "utf8")}\nexport const extraSlug = 1;\n`,
        );
        commit(fx, "main side");
        fx.git(["merge", "-q", "--no-ff", "-m", "merge", "other"]);
      },
    ],
    [
      "rebase",
      (fx) => {
        fx.git(["checkout", "-q", "-b", "other"]);
        featureCommit(fx, "alpha");
        fx.git(["checkout", "-q", "main"]);
        write(
          fx,
          "packages/utils/src/slug.ts",
          `${readFileSync(join(fx.dir, "packages/utils/src/slug.ts"), "utf8")}\nexport const extraSlug = 1;\n`,
        );
        commit(fx, "main side");
        fx.git(["checkout", "-q", "other"]);
        fx.git(["rebase", "-q", "main"]);
      },
    ],
    [
      "reset --hard HEAD~2",
      (fx) => {
        fx.git(["reset", "-q", "--hard", "HEAD~2"]);
      },
      (fx) => {
        featureCommit(fx, "alpha");
        featureCommit(fx, "beta");
      },
    ],
    [
      "amend",
      (fx) => {
        featureCommit(fx, "alpha");
        write(
          fx,
          "packages/utils/src/alpha.ts",
          "export function alphaLabel(x: string): string {\n  return x;\n}\n",
        );
        fx.git(["add", "-A"]);
        fx.git(["commit", "-q", "--amend", "--no-edit"]);
      },
    ],
    [
      "cherry-pick",
      (fx) => {
        fx.git(["checkout", "-q", "-b", "other"]);
        featureCommit(fx, "alpha");
        fx.git(["checkout", "-q", "main"]);
        fx.git(["cherry-pick", "other"]);
      },
    ],
    [
      "detached HEAD",
      (fx) => {
        fx.git(["checkout", "-q", "--detach", "HEAD~1"]);
      },
      (fx) => featureCommit(fx, "alpha"),
    ],
    [
      "commit with --no-verify",
      (fx) => {
        write(fx, "packages/utils/src/gamma.ts", "export const gamma = 3;\n");
        commit(fx, "skip hooks", ["--no-verify"]);
      },
    ],
    [
      "file deletion",
      (fx) => {
        fx.git(["rm", "-q", "packages/utils/src/time.ts"]);
        // time.ts has importers; removing the barrel line keeps the commit consistent
        const idx = readFileSync(join(fx.dir, "packages/utils/src/index.ts"), "utf8");
        write(
          fx,
          "packages/utils/src/index.ts",
          idx
            .split("\n")
            .filter((l) => !l.includes("time"))
            .join("\n"),
        );
        commit(fx, "remove time");
      },
    ],
  ];

  it.each(cases)("%s", async (_name, ops, pre) => {
    const fx = await materializeFixture("pnpm-turbo");
    fixtures.push(fx);
    pre?.(fx);
    const paths = pathsFor(fx.dir);
    await indexRepo(paths, { layer: "main" });
    ops(fx);
    const r = await heal(paths);
    expect(r.changed).toBeGreaterThan(0);
    expect(r.full).toBe(false);
    expect(metaHead(paths)).toBe(head(fx));
    expect(dump(paths)).toBe(await freshDump(fx));
    // Healing again is a no-op.
    expect(await heal(paths)).toMatchObject({ changed: 0, full: false });
  });
});

describe("heal: fallbacks and no-ops", () => {
  it("returns immediately when head_sha already matches HEAD", async () => {
    const { paths } = await setup();
    expect(await heal(paths)).toMatchObject({ changed: 0, full: false });
  });

  it("does a full re-index when the old sha is not a commit", async () => {
    const { fx, paths } = await setup();
    featureCommit(fx, "alpha");
    const r = await heal(paths, { from: "0123456789abcdef0123456789abcdef01234567" });
    expect(r.full).toBe(true);
    expect(dump(paths)).toBe(await freshDump(fx));
  });

  it("does a full re-index when nothing was indexed before", async () => {
    const fx = await materializeFixture("pnpm-turbo");
    fixtures.push(fx);
    const paths = pathsFor(fx.dir);
    const r = await heal(paths);
    expect(r.full).toBe(true);
    expect(metaHead(paths)).toBe(head(fx));
    expect(dump(paths)).toBe(await freshDump(fx));
  });

  it("does a full re-index when the diff touches more than 30% of the indexed files", async () => {
    const { fx, paths } = await setup();
    for (const f of ["a", "b", "c", "d", "e", "f", "g"]) {
      write(fx, `packages/utils/src/${f}.ts`, `export const ${f} = 1;\n`);
    }
    commit(fx, "many files");
    const r = await heal(paths);
    expect(r.full).toBe(true);
    expect(dump(paths)).toBe(await freshDump(fx));
  });

  it("honors --from by diffing against that commit", async () => {
    const { fx, paths } = await setup();
    const first = head(fx);
    featureCommit(fx, "alpha");
    // Pretend the recorded head is somewhere else entirely; --from says where main really was.
    const s = openStore(paths.dbPath);
    s.setHeadSha(paths.repo, "0".repeat(40));
    s.close();
    const r = await heal(paths, { from: first });
    expect(r.full).toBe(false);
    expect(r.changed).toBe(2);
    expect(dump(paths)).toBe(await freshDump(fx));
  });

  it("reads blobs at HEAD, not the dirty working tree", async () => {
    const { fx, paths } = await setup();
    featureCommit(fx, "alpha");
    // Uncommitted rewrite of a file that the commit also changed.
    write(fx, "packages/utils/src/alpha.ts", "export function somethingElse(): number {\n  return 1;\n}\n");
    await heal(paths);
    const s = openStore(paths.dbPath);
    const names = (
      s.db
        .prepare(
          "SELECT name FROM symbols WHERE layer = 'main' AND file_id = 'file:pnpm-turbo:packages/utils/src/alpha.ts'",
        )
        .all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    s.close();
    expect(names).toEqual(["alphaLabel"]);
  });

  /** The manifest row of `apps/api` in the main layer and the `depends_on` edges stored with it. */
  function manifest(paths: CodePlumbPaths) {
    const s = openStore(paths.dbPath);
    try {
      const id = "file:pnpm-turbo:apps/api/package.json";
      return {
        row: s.db.prepare("SELECT content_hash FROM files WHERE layer = 'main' AND id = ?").get(id),
        edges: s.db
          .prepare("SELECT dst FROM edges WHERE layer = 'main' AND file_id = ? ORDER BY dst")
          .all(id),
      };
    } finally {
      s.close();
    }
  }
  const addDependency = (fx: MaterializedFixture): void => {
    const file = "apps/api/package.json";
    const text = readFileSync(join(fx.dir, file), "utf8");
    write(fx, file, text.replace('"@acme/db":', '"@acme/utils": "workspace:*", "@acme/db":'));
  };

  it("keeps an uncommitted manifest edit out of the main layer", async () => {
    const { fx, paths } = await setup();
    const before = manifest(paths);
    expect(before.edges.length).toBeGreaterThan(0);
    featureCommit(fx, "alpha");
    addDependency(fx); // not committed
    expect(await heal(paths)).toMatchObject({ full: false });
    expect(manifest(paths)).toEqual(before);
  });

  it("takes a committed manifest change", async () => {
    const { fx, paths } = await setup();
    const before = manifest(paths);
    addDependency(fx);
    commit(fx, "add a dependency");
    await heal(paths);
    const after = manifest(paths);
    expect(after.row).not.toEqual(before.row);
    expect(after.edges.length).toBe(before.edges.length + 1);
  });
});

describe("heal and the working layer", () => {
  const workingIds = (paths: CodePlumbPaths): string[] => {
    const s = openStore(paths.dbPath);
    try {
      return (
        s.db.prepare("SELECT id FROM files WHERE layer = 'working' ORDER BY id").all() as { id: string }[]
      ).map((r) => r.id);
    } finally {
      s.close();
    }
  };

  it("keeps working rows for files that are still modified", async () => {
    const { fx, paths } = await setup();
    write(fx, "packages/utils/src/slug.ts", "export const dirtySlug = 1;\n");
    expect((await refreshWorking(paths)).reindexed).toBe(1);
    expect(workingIds(paths)).toContain("file:pnpm-turbo:packages/utils/src/slug.ts");

    write(fx, "packages/utils/src/alpha.ts", "export const alpha = 1;\n");
    fx.git(["add", "packages/utils/src/alpha.ts"]);
    fx.git(["commit", "-q", "-m", "alpha only"]);
    const r = await heal(paths);
    expect(r.full).toBe(false);
    expect(workingIds(paths)).toContain("file:pnpm-turbo:packages/utils/src/slug.ts");
    const s = openStore(paths.dbPath);
    const names = s
      .effectiveSymbols({ fileId: "file:pnpm-turbo:packages/utils/src/slug.ts" })
      .map((x) => x.name);
    s.close();
    expect(names).toEqual(["dirtySlug"]);
  });

  it("clears working rows when the commit made main equal the tree", async () => {
    const { fx, paths } = await setup();
    write(fx, "packages/utils/src/slug.ts", "export const committedSlug = 1;\n");
    await refreshWorking(paths);
    expect(workingIds(paths)).toEqual(["file:pnpm-turbo:packages/utils/src/slug.ts"]);
    commit(fx, "commit the dirty file");
    await heal(paths);
    expect(workingIds(paths)).toEqual([]);
    expect(dump(paths)).toBe(await freshDump(fx));
  });
});

describe("refreshWorking", () => {
  const rel = "packages/utils/src/slug.ts";
  const workingRows = (paths: CodePlumbPaths) => {
    const s = openStore(paths.dbPath);
    try {
      return s.db.prepare("SELECT id, deleted FROM files WHERE layer = 'working' ORDER BY id").all() as {
        id: string;
        deleted: number;
      }[];
    } finally {
      s.close();
    }
  };

  it("re-indexes edits, tracks new and deleted files, and clears reverted ones", async () => {
    const { fx, paths } = await setup();
    const clean = dump(paths);

    write(fx, rel, "export const changedSlug = 1;\n");
    write(fx, "packages/utils/src/fresh.ts", "export const fresh = 1;\n");
    unlinkSync(join(fx.dir, "packages/utils/src/time.ts"));
    const r = await refreshWorking(paths);
    expect(r.reindexed).toBe(2);
    const rows = workingRows(paths);
    expect(rows.find((x) => x.id === "file:pnpm-turbo:packages/utils/src/time.ts")?.deleted).toBe(1);
    expect(rows.map((x) => x.id)).toContain("file:pnpm-turbo:packages/utils/src/fresh.ts");
    const s = openStore(paths.dbPath);
    const eff = s.effectiveFiles().map((f) => f.path);
    s.close();
    expect(eff).toContain("packages/utils/src/fresh.ts");
    expect(eff).not.toContain("packages/utils/src/time.ts");

    // The tree matches a fresh index of itself (main stays at HEAD, working holds the diff).
    const fresh = pathsFor(fx.dir);
    await indexRepo(fresh, { layer: "main" });
    expect(dump(paths)).toBe(dump(fresh));

    // Reverting through git drops every working row again.
    fx.git(["checkout", "--", "."]);
    fx.git(["clean", "-fdq"]);
    const r2 = await refreshWorking(paths);
    expect(r2.cleared).toBeGreaterThanOrEqual(3);
    expect(workingRows(paths)).toEqual([]);
    expect(dump(paths)).toBe(clean);
  });

  it("clears the working row when an edit is typed back to the committed text", async () => {
    const { fx, paths } = await setup();
    const original = readFileSync(join(fx.dir, rel), "utf8");
    write(fx, rel, `${original}\nexport const extra = 1;\n`);
    await refreshWorking(paths);
    expect(workingRows(paths)).toHaveLength(1);
    await new Promise((res) => setTimeout(res, 20));
    write(fx, rel, original); // git status is clean again, mtime differs
    const r = await refreshWorking(paths);
    expect(r.cleared).toBe(1);
    expect(workingRows(paths)).toEqual([]);
  });

  it("takes under 150 ms of its own when nothing changed", async () => {
    const { fx, paths } = await setup();
    await refreshWorking(paths); // warm up git and sqlite
    // The call runs `git status` once; a busy machine slows that process and not this code, so the time of the same
    // `git status` taken just now is allowed on top of the 150 ms. Both are the best of three.
    const gitMs = (): number => {
      const t = performance.now();
      execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: fx.dir });
      return performance.now() - t;
    };
    let elapsed = Number.POSITIVE_INFINITY;
    let baseline = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      baseline = Math.min(baseline, gitMs());
      const t0 = performance.now();
      const r = await refreshWorking(paths);
      elapsed = Math.min(elapsed, performance.now() - t0);
      expect(r).toMatchObject({ reindexed: 0, cleared: 0 });
    }
    expect(elapsed - baseline).toBeLessThan(150);
  });

  it("does nothing for a second call after the first has caught up", async () => {
    const { fx, paths } = await setup();
    write(fx, rel, "export const changedSlug = 1;\n");
    await refreshWorking(paths);
    expect(await refreshWorking(paths)).toMatchObject({ reindexed: 0, cleared: 0 });
  });
});

describe("staleFiles", () => {
  const rel = "packages/utils/src/slug.ts";
  const stale = (paths: CodePlumbPaths) => {
    const s = openStore(paths.dbPath);
    try {
      return staleFiles(paths, s);
    } finally {
      s.close();
    }
  };

  it("lists edited, new, deleted and reverted files until refreshWorking catches up, and writes nothing", async () => {
    const { fx, paths } = await setup();
    await heal(paths);
    expect(stale(paths)).toEqual({ files: [], head: false });
    const before = dump(paths);

    write(fx, rel, "export const changedSlug = 1;\n");
    write(fx, "packages/utils/src/fresh.ts", "export const fresh = 1;\n");
    unlinkSync(join(fx.dir, "packages/utils/src/time.ts"));
    write(fx, "README.notes", "not indexable\n");
    expect(stale(paths).files).toEqual(["packages/utils/src/fresh.ts", rel, "packages/utils/src/time.ts"]);
    expect(dump(paths)).toBe(before);

    await refreshWorking(paths);
    expect(stale(paths).files).toEqual([]);

    // Typed again after the refresh: stale again, by mtime.
    await new Promise((res) => setTimeout(res, 20));
    write(fx, rel, "export const changedSlug = 2;\n");
    expect(stale(paths).files).toEqual([rel]);
    await refreshWorking(paths);

    // Reverted through git: the working rows are now out of date.
    fx.git(["checkout", "--", "."]);
    fx.git(["clean", "-fdq"]);
    expect(stale(paths).files).toEqual(["packages/utils/src/fresh.ts", rel, "packages/utils/src/time.ts"]);
    await refreshWorking(paths);
    expect(stale(paths).files).toEqual([]);
  });

  it("reports a pending heal with the files the commit changed", async () => {
    const { fx, paths } = await setup();
    await heal(paths);
    featureCommit(fx, "stale");
    const r = stale(paths);
    expect(r.head).toBe(true);
    expect(r.files).toEqual(["packages/utils/src/stale.ts", "packages/utils/src/time.ts"]);
    await heal(paths);
    expect(stale(paths)).toEqual({ files: [], head: false });
  });
});

describe("concurrent heals", () => {
  const distCore = join(dirname(fileURLToPath(import.meta.url)), "../../dist/index.js");
  it.skipIf(!existsSync(distCore))(
    "a second process waits on the lock, then no-ops",
    async () => {
      const { fx, paths } = await setup();
      featureCommit(fx, "alpha");
      const code = `
      const { heal, resolvePaths } = await import(${JSON.stringify(pathToFileURL(distCore).href)});
      const r = await heal(resolvePaths(${JSON.stringify(fx.dir)}));
      process.stdout.write(JSON.stringify(r));`;
      const env = {
        ...process.env,
        HOME: join(dirname(paths.dataDir), "..", "home"),
        CLAUDE_PLUGIN_DATA: dirname(dirname(paths.dataDir)),
      };
      const run = () =>
        new Promise<{ changed: number; full: boolean }>((resolve, reject) => {
          const c = spawn(process.execPath, ["--input-type=module", "-e", code], { env });
          let out = "";
          let err = "";
          c.stdout.on("data", (d) => {
            out += d;
          });
          c.stderr.on("data", (d) => {
            err += d;
          });
          c.on("close", (n) => (n === 0 ? resolve(JSON.parse(out)) : reject(new Error(err))));
        });
      const results = await Promise.all([run(), run()]);
      expect(results.map((r) => r.changed).sort()).toEqual([0, 2]);
      expect(dump(paths)).toBe(await freshDump(fx));
    },
    30_000,
  );
});

describe("heal and precise mode", () => {
  it("never starts a SCIP indexer, even on a full re-index", async () => {
    const fx = await materializeFixture("pnpm-turbo");
    fixtures.push(fx);
    const dir = mkdtempSync(join(tmpdir(), "codeplumb-heal-tripwire-"));
    dataDirs.push(dir);
    const marker = join(dir, "ran");
    const bin = join(dir, "scip-typescript");
    writeFileSync(bin, `#!/bin/sh\ntouch "${marker}"\nexit 9\n`);
    chmodSync(bin, 0o755);
    vi.stubEnv("CODEPLUMB_PRECISE", ""); // the suite's off switch would make this tripwire vacuous
    vi.stubEnv("CODEPLUMB_SCIP_TS", bin);
    const paths = pathsFor(fx.dir);
    // No index yet: heal indexes the whole tree on the main layer.
    await heal(paths);
    expect(existsSync(paths.dbPath)).toBe(true);
    await rebuildIndex(pathsFor(fx.dir));
    expect(existsSync(marker)).toBe(false);
  });
});

describe("depends_on from the manifests of other languages", () => {
  const cases = [
    {
      fixture: "go-basic",
      manifest: "go.mod",
      source: "internal/text/format.go",
      add: "require example.com/gobasic/tools v0.0.0\n",
      edge: { src: "ws:go-basic:example.com/gobasic", dst: "ws:go-basic:example.com/gobasic/tools" },
    },
    {
      fixture: "rust-basic",
      manifest: "crates/core/Cargo.toml",
      source: "crates/core/src/lib.rs",
      add: '\n[dependencies]\nacme-app = { path = "../app" }\n',
      edge: { src: "ws:rust-basic:acme-core", dst: "ws:rust-basic:acme-app" },
    },
  ];

  function dependsOn(paths: CodePlumbPaths) {
    const s = openStore(paths.dbPath);
    try {
      return s.db
        .prepare("SELECT src, dst FROM edges WHERE layer = 'main' AND kind = 'depends_on' ORDER BY src, dst")
        .all();
    } finally {
      s.close();
    }
  }

  it("writes manifests only inside the temporary directory", async () => {
    const fx = await materializeFixture("go-basic");
    fixtures.push(fx);
    const paths = pathsFor(fx.dir);
    await indexRepo(paths, { layer: "main" });
    const c = cases[0] as (typeof cases)[number];
    write(fx, c.manifest, `${readFileSync(join(fx.dir, c.manifest), "utf8")}${c.add}`);
    commit(fx, "require a sibling");

    // Adds `a/../../../go.mod` to the commit. Git writes such a tree only when asked to take it literally.
    const object = (args: string[], input: string | Buffer): string =>
      execFileSync("git", args, { cwd: fx.dir, input, encoding: "utf8" }).trim();
    const tree = (mode: string, name: string, sha: string): string =>
      object(
        ["hash-object", "-w", "-t", "tree", "--literally", "--stdin"],
        Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(sha, "hex")]),
      );
    let sha = tree(
      "100644",
      "go.mod",
      object(["hash-object", "-w", "--stdin"], "module example.com/other\n"),
    );
    for (let i = 0; i < 3; i++) sha = tree("40000", "..", sha);
    const top = object(["mktree"], `${fx.git(["ls-tree", "HEAD"]).trim()}\n040000 tree ${sha}\ta\n`);
    fx.git(["update-ref", "HEAD", object(["commit-tree", top, "-p", "HEAD", "-m", "add a path"], "")]);

    // Three levels up from the folder the manifests are written to is the temporary directory itself.
    const temp = mkdtempSync(join(tmpdir(), "codeplumb-heal-tmp-"));
    dataDirs.push(temp);
    vi.stubEnv("TMPDIR", temp);
    expect(await heal(paths)).toMatchObject({ full: false });
    expect(existsSync(join(temp, "go.mod"))).toBe(false);
    // The root manifest and the nested `tools/go.mod` were both read.
    expect(dependsOn(paths)).toContainEqual(c.edge);
  });

  for (const c of cases) {
    it.each([true, false])(`takes the committed ${c.manifest}, source edit too: %s`, async (withSource) => {
      const fx = await materializeFixture(c.fixture);
      fixtures.push(fx);
      const paths = pathsFor(fx.dir);
      await indexRepo(paths, { layer: "main" });
      expect(dependsOn(paths)).not.toContainEqual(c.edge);
      const append = (rel: string, text: string) =>
        write(fx, rel, `${readFileSync(join(fx.dir, rel), "utf8")}${text}`);
      const committed = `${readFileSync(join(fx.dir, c.manifest), "utf8")}${c.add}`;
      write(fx, c.manifest, committed);
      if (withSource) append(c.source, "\n// edited\n");
      commit(fx, "require a sibling");
      // Not committed: the manifest goes back to what it was.
      write(fx, c.manifest, committed.replace(c.add, ""));
      expect(await heal(paths)).toMatchObject({ full: false });
      expect(dependsOn(paths)).toContainEqual(c.edge);
    });
  }
});
