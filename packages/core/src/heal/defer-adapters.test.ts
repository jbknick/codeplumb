import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFER_ADAPTERS_OVER, indexRepo, pendingAdapterFiles } from "../indexer.js";
import { type CodePlumbPaths, resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import { heal, refreshWorking, staleFiles } from "./index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const APP = `import { Hono } from "hono";
import { listUsers } from "./users.js";
import { posts } from "./posts.js";

export const app = new Hono();
app.get("/users", listUsers);
app.route("/posts", posts);
`;
const POSTS = `import { Hono } from "hono";

export function onePost(c: unknown) {
  return c;
}
export const posts = new Hono();
posts.get("/:id", onePost);
`;
const USERS = `export function listUsers(c: unknown) {
  return c;
}
`;

async function makeRepo(extra: number): Promise<{ root: string; paths: CodePlumbPaths }> {
  const tmp = mkdtempSync(join(tmpdir(), "codeplumb-defer-"));
  dirs.push(tmp);
  const root = join(tmp, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  const put = (p: string, text: string) => writeFileSync(join(root, p), text);
  put("package.json", JSON.stringify({ name: "api", version: "0.0.0", dependencies: { hono: "4.0.0" } }));
  put("src/app.ts", APP);
  put("src/posts.ts", POSTS);
  put("src/users.ts", USERS);
  for (let i = 0; i < extra; i++) put(`src/m${i}.ts`, `export const v${i} = ${i};\n`);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "CodePlumb Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const paths = resolvePaths(root, { HOME: join(tmp, "home"), CLAUDE_PLUGIN_DATA: join(tmp, "data") });
  await heal(paths);
  return { root, paths };
}

function graph(paths: CodePlumbPaths) {
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    const nodes = store.effectiveAdapterNodes();
    return {
      endpoints: nodes.filter((n) => n.kind === "endpoint").map((n) => n.label),
      handles: store
        .effectiveEdges()
        .filter((e) => e.kind === "handles")
        .map((e) => e.dst.replace(/^.*#/, ""))
        .sort(),
      pending: pendingAdapterFiles(store, paths.repo),
      stale: staleFiles(paths, store).files,
      sites: (
        store.db.prepare("SELECT start_line AS l FROM recipe_sites WHERE layer = 'working'").all() as {
          l: number;
        }[]
      ).map((r) => r.l),
      symbols: store.effectiveSymbols({}).map((s) => s.name),
      stats: store.db.prepare("SELECT rule_id, matches FROM recipe_rule_stats WHERE layer = 'working'").all(),
    };
  } finally {
    store.close();
  }
}

const hookIndex = (paths: CodePlumbPaths, file: string) =>
  indexRepo(paths, { layer: "working", files: [file], deferAdapters: true });

describe("deferred adapters (edit hooks, spec section 14)", () => {
  it("keeps the stored endpoints at the edit and brings them up to date at the next refresh", async () => {
    const { root, paths } = await makeRepo(DEFER_ADAPTERS_OVER);
    expect(graph(paths).endpoints.sort()).toEqual(["GET /posts/:id", "GET /users"]);

    writeFileSync(
      join(root, "src/posts.ts"),
      `${POSTS.replace("/:id", "/:postId")}export function makePost(c: unknown) {\n  return c;\n}\nposts.post("/", makePost);\n`,
    );
    await hookIndex(paths, "src/posts.ts");
    const edited = graph(paths);
    expect(edited.endpoints.sort()).toEqual(["GET /posts/:id", "GET /users"]);
    expect(edited.handles).toEqual(["listUsers", "onePost"]);
    expect(edited.symbols).toContain("makePost"); // the checks of the hook see the new function
    expect(edited.pending).toEqual(["src/posts.ts"]);
    expect(edited.stale).toEqual(["src/posts.ts"]);
    expect(edited.stats).toEqual([]); // a partial read counts nothing, so no rule looks stale
    expect(edited.sites).toEqual([]); // the rules cover both routes, so none counts as uncovered

    await refreshWorking(paths);
    const fresh = graph(paths);
    expect(fresh.endpoints.sort()).toEqual(["GET /posts/:postId", "GET /users", "POST /posts"]);
    expect(fresh.handles).toEqual(["listUsers", "makePost", "onePost"]);
    expect(fresh.pending).toEqual([]);
    expect(fresh.stale).toEqual([]);
  });

  it("drops an edge to a handler that is gone, and forgets the edit when it is undone", async () => {
    const { root, paths } = await makeRepo(DEFER_ADAPTERS_OVER);
    writeFileSync(join(root, "src/users.ts"), USERS.replace("listUsers", "allUsers"));
    await hookIndex(paths, "src/users.ts");
    expect(graph(paths).handles).toEqual(["onePost"]);
    writeFileSync(join(root, "src/users.ts"), USERS);
    await hookIndex(paths, "src/users.ts");
    await refreshWorking(paths);
    const g = graph(paths);
    expect(g.handles).toEqual(["listUsers", "onePost"]);
    expect(g.pending).toEqual([]);
  });

  it("indexes a new file at the edit, and finds the committed file that was waiting for it at the next refresh", async () => {
    for (const extra of [3, DEFER_ADAPTERS_OVER]) {
      const { root, paths } = await makeRepo(extra);
      writeFileSync(
        join(root, "src/waits.ts"),
        `import { late } from "./late.js";\nexport const w = late();\n`,
      );
      execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
      execFileSync("git", ["commit", "-q", "-m", "waits"], { cwd: root, stdio: "ignore" });
      await heal(paths);
      const importers = (): string[] => {
        const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
        try {
          return store.effectiveImporters([`file:${paths.repo}:src/late.ts`]).sort();
        } finally {
          store.close();
        }
      };
      // An edited file that names the new one gains its edge at once.
      writeFileSync(
        join(root, "src/m0.ts"),
        `import { late } from "./late.js";\nexport const v0 = late();\n`,
      );
      await hookIndex(paths, "src/m0.ts");
      writeFileSync(join(root, "src/late.ts"), "export function late() {\n  return 1;\n}\n");
      await hookIndex(paths, "src/late.ts");
      expect(graph(paths).symbols).toContain("late");
      expect(importers()).toContain(`file:${paths.repo}:src/m0.ts`);
      expect(graph(paths).pending).toContain("src/late.ts");

      await refreshWorking(paths);
      expect(importers()).toEqual([`file:${paths.repo}:src/m0.ts`, `file:${paths.repo}:src/waits.ts`]);
      expect(graph(paths).pending).toEqual([]);
    }
  });

  it("keeps a new file noted across a run that names no file, so its importers are still found", async () => {
    const { root, paths } = await makeRepo(3);
    writeFileSync(join(root, "src/a.ts"), `import { b } from "./b.js";\nexport const a = b();\n`);
    execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "a"], { cwd: root, stdio: "ignore" });
    await heal(paths);
    writeFileSync(join(root, "src/b.ts"), "export function b() {\n  return 1;\n}\n");
    await hookIndex(paths, "src/b.ts");
    // What Stop runs after a `package.json` edit.
    await indexRepo(paths, { layer: "working", files: [] });
    expect(graph(paths).pending).toEqual(["src/b.ts"]);

    await refreshWorking(paths);
    const store = openStore(paths.dbPath, { repo: paths.repo });
    try {
      expect(store.effectiveImporters([`file:${paths.repo}:src/b.ts`])).toEqual([
        `file:${paths.repo}:src/a.ts`,
      ]);
    } finally {
      store.close();
    }
    expect(graph(paths).pending).toEqual([]);
  });

  it("runs the adapters at once in a small repo", async () => {
    const { root, paths } = await makeRepo(3);
    writeFileSync(join(root, "src/posts.ts"), POSTS.replace("/:id", "/:postId"));
    await hookIndex(paths, "src/posts.ts");
    const g = graph(paths);
    expect(g.endpoints.sort()).toEqual(["GET /posts/:postId", "GET /users"]);
    expect(g.pending).toEqual([]);
  });
});

describe("duplicate links of an edited file", () => {
  it("stay for the functions whose body did not change", async () => {
    const { root, paths } = await makeRepo(0);
    const body = (name: string, k: number): string =>
      `export function ${name}(rows: number[]): number {\n  let sum = ${k};\n  for (const r of rows) {\n    if (r > ${k}) sum += r * ${k};\n    else sum -= r;\n  }\n  const mean = sum / rows.length;\n  return Math.round(mean);\n}\n`;
    writeFileSync(join(root, "src/a.ts"), body("one", 3) + body("two", 40).replace("sum -= r", "sum *= 2"));
    writeFileSync(join(root, "src/b.ts"), body("one", 3) + body("two", 40).replace("sum -= r", "sum *= 2"));
    execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "twins"], { cwd: root, stdio: "ignore" });
    await heal(paths);
    const exact = (): string[] => {
      const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
      try {
        return store
          .effectiveEdges({ kind: ["similar_to"] })
          .filter((e) => e.evidence[0] === "exact")
          .map((e) => e.src.replace(/^.*#/, ""))
          .sort();
      } finally {
        store.close();
      }
    };
    expect(exact()).toEqual(["one", "two"]);
    writeFileSync(
      join(root, "src/a.ts"),
      `${body("one", 3)}export function two(): number {\n  return 1;\n}\n`,
    );
    await hookIndex(paths, "src/a.ts");
    expect(exact()).toEqual(["one"]);
    await refreshWorking(paths);
    expect(exact()).toEqual(["one"]);
  });
});
