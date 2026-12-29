import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { rebuildSimilarEdges } from "../dup/index.js";
import { rebuildIndex } from "../heal/index.js";
import { healthOfCheckout } from "../health/index.js";
import { type CodePlumbPaths, resolvePaths } from "../paths/index.js";
import { restrictScipEdges, type ScipResult } from "../scip/index.js";
import { openStore } from "../store/index.js";
import type { EdgeRecord } from "../types.js";
import {
  buildMainSnapshotChecked,
  buildMainSnapshotOfHead,
  sweepUploadLeftovers,
  withDetachedCheckout,
  withHeadStore,
} from "./upload.js";

interface Fixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
interface Multirepo {
  root: string;
  repos: { web: string; api: string };
  cleanup(): Promise<void>;
}
const fixtureHelper = "../../test/helpers/fixture.js";
const uploadHelper = "../../test/helpers/upload-fixture.js";
const { materializeMultirepo } = (await import(/* @vite-ignore */ fixtureHelper)) as {
  materializeMultirepo: () => Promise<Multirepo>;
};
const { materializeUploadFixture } = (await import(/* @vite-ignore */ uploadHelper)) as {
  materializeUploadFixture: (name: string, opts: { dirName: string; origin?: string }) => Promise<Fixture>;
};
const scipFixture = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../../../fixtures/scip/pnpm-turbo.scip",
);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});
const dataDir = (): { dir: string; env: NodeJS.ProcessEnv } => {
  const dir = mkdtempSync(join(tmpdir(), "codeplumb-data-head-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, env: { HOME: join(dir, "home"), CLAUDE_PLUGIN_DATA: dir } };
};
const upload = async (): Promise<{ fx: Fixture; paths: CodePlumbPaths }> => {
  const fx = await materializeUploadFixture("pnpm-turbo", {
    dirName: "pnpm-turbo",
    origin: "https://github.com/fixture/pnpm-turbo.git",
  });
  cleanups.push(() => fx.cleanup());
  return { fx, paths: resolvePaths(fx.dir, dataDir().env) };
};
const body = async (paths: CodePlumbPaths): Promise<string> =>
  JSON.stringify((await buildMainSnapshotOfHead(paths)).snapshot);

describe("a main snapshot of a multi-repo workspace", () => {
  async function workspace() {
    const mr = await materializeMultirepo();
    cleanups.push(() => mr.cleanup());
    writeFileSync(
      join(mr.root, "codeplumb-workspace.json"),
      JSON.stringify({
        repos: [
          { path: "./web", repo: "acme/web" },
          { path: "./api", repo: "acme/api" },
        ],
      }),
    );
    return { mr, web: resolvePaths(mr.repos.web, dataDir().env) };
  }

  it("keeps the edges into a sibling repo, as the user's own index has them", async () => {
    const { web } = await workspace();
    await rebuildIndex(web);
    const s = openStore(web.dbPath, { overlayPath: web.overlayPath, repo: web.repo });
    const own = buildMainSnapshotChecked(s, web).snapshot;
    s.close();
    const head = (await buildMainSnapshotOfHead(web)).snapshot;
    expect(head.edges).toEqual(own.edges);
    expect(head.edges).toHaveLength(13);
    const cross = head.edges.filter((e) => e.to.includes(":acme/api:"));
    expect(cross.map((e) => `${e.kind} ${e.to}`).sort()).toEqual([
      "calls sym:acme/api:packages/contracts/src/index.ts#formatDate",
      "imports file:acme/api:packages/contracts/src/index.ts",
    ]);
  });

  it("a dirty sibling repo changes nothing in the body", async () => {
    const { mr, web } = await workspace();
    const clean = await body(web);
    const contracts = join(mr.repos.api, "packages/contracts/src/index.ts");
    writeFileSync(
      contracts,
      `${readFileSync(contracts, "utf8")}\nexport function siblingDirty(): number {\n  return 1;\n}\n`,
    );
    writeFileSync(
      join(mr.repos.api, "packages/contracts/src/untracked.ts"),
      "export const siblingUntracked = 1;\n",
    );
    const text = await body(web);
    expect(text).not.toMatch(/siblingDirty|siblingUntracked/);
    expect(text).toBe(clean);
  });
});

describe("health in a main snapshot of a fresh index", () => {
  it("is the same on two machines with different duplicate settings in their config files", async () => {
    const { paths } = await upload();
    const repoMetrics = (h: Awaited<ReturnType<typeof buildMainSnapshotOfHead>>["snapshot"]["health"]) =>
      h?.scopes.find((sc) => sc.kind === "repo")?.metrics;
    const plain = (await buildMainSnapshotOfHead(paths, { health: true })).snapshot;
    expect(repoMetrics(plain.health)?.dup_groups).toBeGreaterThan(0);

    // This machine's project file and global file both tighten the thresholds and ignore every path.
    const custom = JSON.stringify({
      duplicates: {
        ignore: ["**"],
        thresholds: { nearJaccard: 1, nearTokenJaccard: 1, codeVector: 1, codeVectorTokenJaccard: 1 },
      },
    });
    mkdirSync(dirname(paths.configPath), { recursive: true });
    writeFileSync(paths.configPath, custom);
    mkdirSync(dirname(paths.globalConfigPath), { recursive: true });
    writeFileSync(paths.globalConfigPath, custom);

    const other = (await buildMainSnapshotOfHead(paths, { health: true })).snapshot;
    expect(JSON.stringify(other.health)).toBe(JSON.stringify(plain.health));
  });

  it("counts the exact and near duplicates, as health on the user's own index does, and sends no similar_to edge", async () => {
    const { fx, paths } = await upload();
    const built = await buildMainSnapshotOfHead(paths, { health: true });
    const repoMetrics = (h: typeof built.snapshot.health) =>
      h?.scopes.find((sc) => sc.kind === "repo")?.metrics;
    const m = repoMetrics(built.snapshot.health);
    expect(m?.dup_groups).toBeGreaterThan(0);
    expect(m?.dup_functions).toBeGreaterThan(0);
    expect(m?.dup_rate).toBeGreaterThan(0);

    // The same checkout indexed in place, with the cheap tiers rebuilt: the numbers `codeplumb health` gives.
    await rebuildIndex(paths);
    const s = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      await rebuildSimilarEdges(s, { tiers: ["exact", "near"], repo: paths.repo });
      const own = healthOfCheckout(s, fx.dir, { shared: true });
      expect(built.snapshot.health).toEqual(own);
      const ownSnapshot = buildMainSnapshotChecked(s, paths, { health: true }).snapshot;
      // The wire edges are the same with or without similarity edges in the store.
      expect(built.snapshot.edges).toEqual(ownSnapshot.edges);
    } finally {
      s.close();
    }
    expect(built.snapshot.edges.some((e) => (e.kind as string) === "similar_to")).toBe(false);
  });

  it("is the same bytes on every run, and a snapshot without health is unchanged by it", async () => {
    const { paths } = await upload();
    const a = JSON.stringify((await buildMainSnapshotOfHead(paths, { health: true })).snapshot);
    const b = JSON.stringify((await buildMainSnapshotOfHead(paths, { health: true })).snapshot);
    expect(b).toBe(a);
    const plain = (await buildMainSnapshotOfHead(paths)).snapshot;
    const withHealth = (await buildMainSnapshotOfHead(paths, { health: true })).snapshot;
    expect({ ...withHealth, health: undefined }).toEqual({ ...plain, health: undefined });
  });
});

describe("precise mode in a main upload", () => {
  it("reads precise.scip from the user's checkout, ignores file times, and differs from the inferred edges", async () => {
    const { fx, paths } = await upload();
    const plain = await body(paths);
    // The SCIP file is untracked, so it exists only in the user's checkout; it is older than every file.
    writeFileSync(join(fx.dir, "precise.scip"), readFileSync(scipFixture));
    const old = new Date(Date.now() - 3600 * 1000);
    utimesSync(join(fx.dir, "precise.scip"), old, old);
    mkdirSync(paths.dataDir, { recursive: true });
    writeFileSync(paths.configPath, JSON.stringify({ precise: { scip: "precise.scip" } }));
    const precise = await body(paths);
    expect(precise).not.toBe(plain);
    expect(JSON.parse(precise).edges.length).toBeGreaterThan(0);
  });

  it("reuses SCIP indexes already in the user's dataDir when precise.scip is not configured", async () => {
    const { paths } = await upload();
    const plain = await body(paths);
    const scipDir = join(paths.dataDir, "scip", paths.repo);
    mkdirSync(scipDir, { recursive: true });
    writeFileSync(join(scipDir, "ts.scip"), readFileSync(scipFixture));
    const prev = process.env.CODEPLUMB_PRECISE;
    delete process.env.CODEPLUMB_PRECISE;
    try {
      const reused = await body(paths);
      expect(reused).not.toBe(plain);
      expect(JSON.parse(reused).edges.length).toBeGreaterThan(0);
    } finally {
      if (prev === undefined) delete process.env.CODEPLUMB_PRECISE;
      else process.env.CODEPLUMB_PRECISE = prev;
    }
  });

  it("keeps only the SCIP edges whose ends are nodes of the index", () => {
    const edge = (src: string, dst: string): EdgeRecord => ({
      src,
      dst,
      kind: "calls",
      confidence: "high",
      count: 1,
      evidence: [],
      fileId: "file:r:a.ts",
      source: "scip",
    });
    const result: ScipResult = {
      edges: new Map([
        [
          "file:r:a.ts",
          [edge("sym:r:a.ts#f", "sym:r:b.ts#g"), edge("sym:r:a.ts#f", "sym:r:b.ts#uncommitted")],
        ],
      ]),
      stats: {
        documents: 1,
        edges: 2,
        unmapped: 0,
        external: 0,
        unmodeled: 0,
        memberRefs: 0,
        stale: 0,
        otherRefs: 0,
        overlap: 0,
        kept: 0,
      },
    };
    restrictScipEdges(result, new Set(["file:r:a.ts", "sym:r:a.ts#f", "sym:r:b.ts#g"]));
    expect(result.edges.get("file:r:a.ts")?.map((e) => e.dst)).toEqual(["sym:r:b.ts#g"]);
    expect(result.stats.edges).toBe(1);
  });
});

describe("the temporary checkout", () => {
  it("runs no smudge filter, whatever its name", async () => {
    const { fx, paths } = await upload();
    const marker = join(dataDir().dir, "smudge-ran");
    fx.git(["config", "filter.fake.smudge", `sh -c 'echo ran >> ${marker}; cat'`]);
    fx.git(["config", "filter.fake.clean", "cat"]);
    fx.git(["config", "filter.lfs.smudge", `sh -c 'echo lfs >> ${marker}; cat'`]);
    writeFileSync(join(fx.dir, ".gitattributes"), "*.ts filter=fake\n*.json filter=lfs\n");
    fx.git(["add", ".gitattributes"]);
    fx.git(["commit", "-q", "-m", "attributes"]);
    const built = await buildMainSnapshotOfHead(paths);
    expect(built.snapshot.symbols.length).toBeGreaterThan(0);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("the sweep of leftovers", () => {
  it("removes stale registered worktrees and temp dirs of an upload that was killed, and keeps young ones", async () => {
    const { fx } = await upload();
    const scratch = mkdtempSync(join(tmpdir(), "codeplumb-sweep-"));
    cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    cleanups.push(() => {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    });
    const made = (name: string): string => join(scratch, name);
    const add = (dir: string) => fx.git(["worktree", "add", "--detach", "-q", dir, "HEAD"]);
    const stale = made("codeplumb-upload-head-stale");
    const young = made("codeplumb-upload-head-young");
    const gone = made("codeplumb-upload-head-gone");
    const other = made("someone-elses");
    for (const d of [stale, young, gone]) add(d);
    rmSync(gone, { recursive: true, force: true }); // registered, directory gone
    mkdirSync(other);
    const plain = made("codeplumb-upload-head-plain-old");
    mkdirSync(plain);
    const hours = (n: number) => new Date(Date.now() - n * 3600 * 1000);
    for (const d of [stale, plain, other]) utimesSync(d, hours(2), hours(2));

    sweepUploadLeftovers(fx.dir);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(plain)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(other)).toBe(true); // not ours
    const listed = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: fx.dir,
      encoding: "utf8",
    });
    expect(listed).toContain("codeplumb-upload-head-young");
    expect(listed).not.toContain("codeplumb-upload-head-stale");
    expect(listed).not.toContain("codeplumb-upload-head-gone");
  });
});

// Uploads from worktrees of one clone share `.git/worktrees`: what one run does there must not touch another's.
describe("the temporary worktrees of runs that share a clone", () => {
  const entries = (dir: string): string[] => {
    try {
      return readdirSync(join(dir, ".git", "worktrees"));
    } catch {
      return [];
    }
  };

  it("are named for one run each, keep the checkout's own directory name, and are removed", async () => {
    const { fx, paths } = await upload();
    const seen: { entry: string; dir: string }[] = [];
    for (let i = 0; i < 2; i++) {
      await withHeadStore(paths, {}, (_store, tmp) => {
        seen.push({ entry: entries(fx.dir).join(), dir: basename(tmp.root) });
      });
    }
    await withDetachedCheckout(paths, "HEAD", async (tmp) => {
      seen.push({ entry: entries(fx.dir).join(), dir: basename(tmp.root) });
    });
    expect(seen.map((s) => s.dir)).toEqual(["repo0", "repo0", "repo"]);
    expect(seen.map((s) => s.entry.replace(/-.*/, ""))).toEqual(["repo0", "repo0", "repo"]);
    expect(new Set(seen.map((s) => s.entry)).size).toBe(3);
    for (const s of seen) expect(s.entry).toContain("-");
    expect(entries(fx.dir)).toEqual([]);
  });

  it("leaves entries that are not its own, also ones whose directory is not there", async () => {
    const { fx, paths } = await upload();
    const scratch = mkdtempSync(join(tmpdir(), "codeplumb-others-"));
    cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
    const run = mkdtempSync(join(tmpdir(), "codeplumb-upload-head-"));
    cleanups.push(() => rmSync(run, { recursive: true, force: true }));
    // A user's deleted worktree, and another run's worktree between the two steps of a move.
    for (const dir of [join(scratch, "mine"), join(run, "moving")]) {
      fx.git(["worktree", "add", "--detach", "-q", dir, "HEAD"]);
      rmSync(dir, { recursive: true, force: true });
    }
    await withHeadStore(paths, {}, () => {});
    await withDetachedCheckout(paths, "HEAD", async () => {});
    expect(entries(fx.dir).sort()).toEqual(["mine", "moving"]);
  });

  it("adds the worktree again when git fails once", async () => {
    const { paths } = await upload();
    const bin = mkdtempSync(join(tmpdir(), "codeplumb-git-shim-"));
    cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
case "$*" in *"worktree add"*)
  if [ ! -e "${bin}/failed" ]; then
    : > "${bin}/failed"
    echo "fatal: Could not write new index file." >&2
    exit 128
  fi ;;
esac
exec "${real}" "$@"
`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${saved ?? ""}`;
    cleanups.push(() => {
      process.env.PATH = saved;
    });
    const built = await buildMainSnapshotOfHead(paths);
    expect(existsSync(join(bin, "failed"))).toBe(true);
    expect(built.snapshot.symbols.length).toBeGreaterThan(0);
  });
});
