import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CodePlumbPaths } from "../paths/index.js";
import { makeRepo, pathsFor, type TestRepo } from "../recipe/testkit.js";
import { reviewDiff } from "../review/diff.js";

// Where the index of each working-layer run was, to see where the copy of the store is made.
const stores = vi.hoisted(() => [] as string[]);
vi.mock("../indexer.js", async (original) => {
  const real = await original<typeof import("../indexer.js")>();
  return {
    ...real,
    indexRepo: (...args: Parameters<typeof real.indexRepo>) => {
      if (args[1].layer === "working" && args[1].store !== undefined) stores.push(args[1].store.db.name);
      return real.indexRepo(...args);
    },
  };
});

import { buildCrossRepoOfHead, crossRepoKeys, runBasePass } from "./crossRepo.js";
import { type PassInput, type PassRunner, readPassInput, readPassResult } from "./crossRepoPass.js";
import { movedRoutes } from "./movedRoutes.js";
import { buildChangeSetOfHead, withHeadStore } from "./upload.js";

// A mount prefix edited in one file moves the routes another, untouched, file registers.
const hono = 'import { Hono } from "hono";\n';
const route = (name: string) => `${name}.get("/list", (c) => c.text("x"));\n`;
const router = (name: string) =>
  `${hono}export const ${name} = new Hono();\n${route(name)}${name}.post("/new", (c) => c.text("x"));\n`;
const app = (prefix: string) =>
  `${hono}import { users } from "./users";\nimport { health } from "./health";\nexport const app = new Hono();\napp.route("${prefix}", users);\napp.route("/health", health);\n`;
const files = {
  "package.json": JSON.stringify({ name: "api", dependencies: { hono: "4.0.0" } }),
  "src/app.ts": app("/v1"),
  "src/users.ts": router("users"),
  "src/health.ts": router("health"),
};

async function branch(
  edit: Record<string, string>,
  before: Record<string, string> = files,
): Promise<{ repo: TestRepo; head: string }> {
  const repo = await makeRepo(before, "api");
  repo.git(["remote", "add", "origin", "https://github.com/acme/api.git"]);
  repo.git(["checkout", "-q", "-b", "feat"]);
  for (const [p, text] of Object.entries(edit)) writeFileSync(join(repo.dir, p), text);
  repo.git(["add", "-A"]);
  repo.git(["commit", "-q", "-m", "edit"]);
  return { repo, head: repo.git(["rev-parse", "HEAD"]).trim() };
}

const input = (repo: TestRepo, head: string) => ({
  base: repo.git(["rev-parse", "HEAD~1"]).trim(),
  head,
  pr: 1,
  owner: "ana",
  head_ref: "feat",
  base_branch: "main",
});

const served = async (edit: Record<string, string>) => {
  const { repo, head } = await branch(edit);
  const built = await buildChangeSetOfHead(pathsFor(repo.dir), input(repo, head));
  expect(built.warnings.filter((w) => w.includes("routes"))).toEqual([]);
  return (built.changeSet.endpoints ?? []).map(
    (r) => `${r.method} /${r.segs.join("/")} ${r.file_id.split(":").pop()}`,
  );
};

describe("a change set whose edit moves routes of an untouched file", () => {
  it("carries the records of that file, and of no file whose paths are the same", async () => {
    expect(await served({ "src/app.ts": app("/v2") })).toEqual([
      "GET /v2/list src/users.ts",
      "POST /v2/new src/users.ts",
    ]);
  });

  it("sees a mount taken over by an added file", async () => {
    const moved = await served({
      "src/app.ts": app("/v1").replace('app.route("/v1", users);\n', ""),
      "src/more.ts": `${hono}import { users } from "./users";\nconst more = new Hono();\nmore.route("/v3", users);\n`,
    });
    expect(moved).toEqual(["GET /v3/list src/users.ts", "POST /v3/new src/users.ts"]);
  });

  it("carries nothing of the other files when no path moved", async () => {
    expect(await served({ "src/app.ts": `${app("/v1")}// a note\n` })).toEqual([]);
  });

  it("gives the cross-repo lookup the old paths, so they read as removed and the others as new", async () => {
    const { repo, head } = await branch({ "src/app.ts": app("/v2") });
    const own = await buildCrossRepoOfHead(pathsFor(repo.dir), input(repo, head));
    if (own.base === null || own.served === null) throw new Error("no base");
    const asked = crossRepoKeys(own.records, own.changed, { base: own.base, served: own.served });
    expect(
      asked.keys.map((k, i) => `${asked.removed[i] ? "-" : "+"}${k.method} /${k.segs.join("/")}`),
    ).toEqual(["-GET /v1/list", "-POST /v1/new", "+GET /v2/list", "+POST /v2/new"]);
  });
});

// The base pass as `codeplumb team base-pass` runs it, in this process: its input and answer go through the same
// readers.
const childPass =
  (repo: TestRepo, seen: PassInput[] = []): PassRunner =>
  async (sent) => {
    const input = readPassInput(JSON.stringify(sent), pathsFor(repo.dir).dataDir, repo.dir);
    if (input?.store === undefined) return null;
    seen.push(input);
    const { dataDir, repo: name, root } = input.store;
    const paths: CodePlumbPaths = {
      ...pathsFor(repo.dir),
      repo: name,
      root,
      workspace: { file: null, repos: [{ name, root }] },
      dataDir,
      dbPath: join(dataDir, "codeplumb.db"),
      overlayPath: join(dataDir, "overlay.db"),
      configPath: join(dataDir, "config.json"),
      catalogDir: join(dataDir, "catalog"),
      logsDir: join(dataDir, "logs"),
    };
    return readPassResult(JSON.stringify(await runBasePass(paths, input)));
  };

const lookup = async (repo: TestRepo, head: string, pass: PassRunner | undefined = childPass(repo)) => {
  const own = await buildCrossRepoOfHead(pathsFor(repo.dir), input(repo, head), {
    pass,
    limitMs: 180_000,
    startedAt: performance.now(),
  });
  const sides = own.base === null || own.served === null ? undefined : { base: own.base, served: own.served };
  const asked = crossRepoKeys(own.records, own.changed, sides);
  const keys = asked.keys.map((k, i) => `${asked.removed[i] ? "-" : "+"}${k.method} /${k.segs.join("/")}`);
  return { own, keys };
};

const roots = {
  ...files,
  "src/users.ts": `${hono}export const users = new Hono();\nusers.get("/", (c) => c.text("x"));\nusers.get("/:id", (c) => c.text("x"));\n`,
};
const unmounted = app("/v1").replace('app.route("/v1", users);\n', "");

describe("moved routes of a lookup with a bounded base pass", () => {
  it("are found by the child, not before it", async () => {
    const { repo, head } = await branch({ "src/app.ts": app("/v2") });
    stores.length = 0;
    const seen: PassInput[] = [];
    const { keys } = await lookup(repo, head, childPass(repo, seen));
    expect(keys).toEqual(["-GET /v1/list", "-POST /v1/new", "+GET /v2/list", "+POST /v2/new"]);
    expect(seen.map((i) => i.moved)).toEqual([true]);
    // one working-layer run, the child's, into the temporary store itself: no copy was made
    expect(stores.map((p) => p.endsWith("codeplumb.db"))).toEqual([true]);
  });

  it("are found when the diff only adds a file", async () => {
    const { repo, head } = await branch(
      {
        "src/more.ts": `${hono}import { users } from "./users";\nconst more = new Hono();\nmore.route("/v3", users);\n`,
      },
      { ...files, "src/app.ts": unmounted },
    );
    const { own, keys } = await lookup(repo, head);
    expect(own.base).not.toBeNull();
    expect(keys).toEqual(expect.arrayContaining(["+GET /v3/list", "-GET /list"]));
  });

  it.each([
    ["the mount is removed", unmounted],
    ["the prefix becomes a parameter", app("/:tenant")],
  ])("reports the old paths as removed when the file is left with no record: %s", async (_name, after) => {
    const { repo, head } = await branch({ "src/app.ts": after }, roots);
    const { keys } = await lookup(repo, head);
    expect(keys.filter((k) => k.startsWith("-")).sort()).toEqual(["-GET /v1", "-GET /v1/{}"]);
  });

  it("counts them as unchecked when the pass is stopped or answers nothing", async () => {
    const { repo, head } = await branch({ "src/app.ts": app("/v2") });
    const none = await lookup(repo, head, async () => null);
    expect(none.own).toMatchObject({ skipped: "unread", unchecked: true });
    // the prefix change is in a file with no route of its own, which alone would not be `unchecked`
    const slow = await buildCrossRepoOfHead(pathsFor(repo.dir), input(repo, head), {
      pass: async () => null,
      limitMs: 1,
      startedAt: performance.now(),
    });
    expect(slow).toMatchObject({ skipped: "slow", unchecked: true });
  });
});

describe("a comparison of moved routes that cannot be trusted", () => {
  it("is not made on a checkout of another tree than the head, and says so", async () => {
    const { repo, head } = await branch({ "src/app.ts": `${app("/v1")}// a note\n` });
    repo.git(["checkout", "-q", "-B", "merged", "main"]);
    writeFileSync(join(repo.dir, "src/app.ts"), app("/v2"));
    repo.git(["commit", "-q", "-a", "-m", "main moves the prefix"]);
    repo.git(["merge", "-q", "--no-edit", "-X", "ours", "feat"]);
    const i = { ...input(repo, head), base: repo.git(["rev-parse", "HEAD^1"]).trim(), head };
    const built = await buildChangeSetOfHead(pathsFor(repo.dir), i);
    expect(built.warnings.join()).toContain("not the head of the change");
    const own = await buildCrossRepoOfHead(pathsFor(repo.dir), i, {
      pass: childPass(repo),
      limitMs: 180_000,
      startedAt: performance.now(),
    });
    expect(own.unmoved).toContain("not the head of the change");
    expect((own.base ?? []).map((r) => r.segs.join("/"))).not.toContain("v1/list");
  });

  it("is dropped when a base file does not parse", async () => {
    const broken = { ...files, "src/app.ts": app("/v1").replace("app.route(", "app.route(((") };
    const { repo, head } = await branch({ "src/app.ts": app("/v1") }, broken);
    const built = await buildChangeSetOfHead(pathsFor(repo.dir), input(repo, head));
    expect(built.warnings.join()).toContain("does not parse at the base");
    expect(built.movedBase).toEqual([]);
    const { own, keys } = await lookup(repo, head);
    expect(own.unmoved).toBe("the base could not be compared");
    expect(keys.filter((k) => k.startsWith("-"))).toEqual([]);
  });

  it("treats a base file the indexer skips as absent", async () => {
    const generated = { ...files, "src/app.ts": `// @generated Do not edit.\n${app("/v1")}` };
    const { repo, head } = await branch({ "src/app.ts": app("/v1") }, generated);
    const built = await buildChangeSetOfHead(pathsFor(repo.dir), input(repo, head));
    expect(built.movedBase.map((r) => r.segs.join("/"))).toContain("list");
    const { keys } = await lookup(repo, head);
    expect(keys).toEqual(expect.arrayContaining(["-GET /list", "+GET /v1/list"]));
  });

  it("copies the store into the data directory, and leaves nothing of the copy", async () => {
    const { repo, head } = await branch({ "src/app.ts": app("/v2") });
    stores.length = 0;
    let dataDir = "";
    await withHeadStore(pathsFor(repo.dir), {}, async (store, tmp) => {
      dataDir = tmp.dataDir;
      const diff = await reviewDiff(tmp, input(repo, head).base, head);
      expect((await movedRoutes(store, tmp, diff)).files).toHaveLength(1);
      expect(readdirSync(tmp.dataDir).filter((n) => n.startsWith("crossrepo-"))).toEqual([]);
    });
    expect(stores.map((p) => p.startsWith(join(dataDir, "crossrepo-")))).toEqual([true]);
  });

  it("is not started, and reads no index, for a diff with no source file", async () => {
    const { repo, head } = await branch({ "README.md": "notes\n" });
    const paths = pathsFor(repo.dir);
    const diff = await reviewDiff(paths, input(repo, head).base, head);
    const unread = new Proxy({} as Parameters<typeof movedRoutes>[0], {
      get: () => {
        throw new Error("the store was read");
      },
    });
    expect(await movedRoutes(unread, paths, diff)).toEqual({ files: [], base: [] });
  });
});
