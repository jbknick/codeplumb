import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { detectAndSync, detectCandidates, detectionLines, recipeStatus, syncRecipeWork } from "./detect.js";
import { submitDraft } from "./draft.js";
import { parseRecipe } from "./load.js";
import { RECIPE_ENGINE_VERSION, type RecipeLock, ruleHash, serializeLock, shellHash } from "./lock.js";
import { makeRepo, pathsFor } from "./testkit.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "../../../../fixtures");

function readTree(root: string, dir = root, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) readTree(root, p, out);
    else out[relative(root, p).split("\\").join("/")] = readFileSync(p, "utf8");
  }
  return out;
}

async function openIndexed(fixture: string) {
  const repo = await makeRepo(readTree(join(fixtures, fixture)));
  const paths = pathsFor(repo.dir);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  return { store, paths };
}

const workRows = (store: ReturnType<typeof openStore>) =>
  store.db.prepare("SELECT id, task, target, status FROM recipe_work ORDER BY id").all() as {
    id: string;
    task: string;
    target: string;
    status: string;
  }[];

describe("recipe detect on fixtures/recipe-probes", () => {
  it("finds uncovered candidates, queues them once and marks gone ones done", async () => {
    const { store, paths } = await openIndexed("recipe-probes");
    try {
      const first = detectAndSync(store, paths);
      expect(first.candidates.length).toBeGreaterThan(0);
      for (const c of first.candidates) {
        expect(c.sites).toBeGreaterThanOrEqual(c.probe === "sql-text" || c.probe === "schema-block" ? 1 : 3);
      }
      expect(first.explore.length).toBeGreaterThan(0);
      expect(first.added).toBe(first.candidates.length + first.explore.length);
      expect(detectionLines(first).length).toBe(first.added);
      const rows = workRows(store);
      expect(rows.every((r) => r.task === "draft" && r.status === "pending")).toBe(true);
      expect(rows.filter((r) => r.target.startsWith("explore:")).length).toBe(first.explore.length);

      // A second run adds nothing.
      const second = detectAndSync(store, paths);
      expect(second.added).toBe(0);
      expect(second.done).toBe(0);
      expect(workRows(store)).toEqual(rows);

      // Dismissing a key removes the candidate and marks its item done.
      const key = (first.candidates[0] as { shapeKey: string }).shapeKey;
      const lock = { dismissed: [key] } as unknown as RecipeLock;
      expect(detectCandidates(store, lock).map((c) => c.shapeKey)).not.toContain(key);
      const sync = syncRecipeWork(store, {
        candidates: detectCandidates(store, lock),
        explore: first.explore,
      });
      expect(sync).toEqual({ added: 0, done: 1 });
      expect(workRows(store).find((r) => r.target === `shape:${key}`)?.status).toBe("done");
    } finally {
      store.close();
    }
  });

  it("a not_a_pattern skip keeps its candidate closed on the next detect, and an explore skip writes no lock key", async () => {
    const { store, paths } = await openIndexed("recipe-probes");
    try {
      const first = detectAndSync(store, paths);
      const key = (first.candidates[0] as { shapeKey: string }).shapeKey;
      const ws = (first.explore[0] as { workspace: string }).workspace;
      for (const target of [`shape:${key}`, `explore:${ws}`]) {
        const id = `draft:${store.repo()}:${target}`;
        store.db.prepare("UPDATE recipe_work SET status = 'claimed', claimed_by = 'w' WHERE id = ?").run(id);
        await submitDraft(store, paths, id, { skip: "not_a_pattern" }, { workerId: "w" });
      }
      const again = detectAndSync(store, paths);
      expect(again.added).toBe(0);
      const status = (t: string) => workRows(store).find((r) => r.target === t)?.status;
      expect(status(`shape:${key}`)).toBe("done");
      expect(status(`explore:${ws}`)).toBe("done");
    } finally {
      store.close();
    }
  });

  it("recipe status counts the queue and finds the index", async () => {
    const { store, paths } = await openIndexed("recipe-probes");
    try {
      const d = detectAndSync(store, paths);
      store.close();
      const s = recipeStatus(paths);
      expect(s.indexed).toBe(true);
      expect(s.candidates).toBe(d.candidates.length);
      expect(s.work.pending).toBe(d.added);
      expect(s.rules.total).toBe(0);
    } finally {
      // already closed
    }
  });
});

describe("recipe detect on a covered fixture", () => {
  it("fixtures/adapters has no candidate but its one deliberate raw SQL site", async () => {
    const { store, paths } = await openIndexed("adapters");
    try {
      const d = detectAndSync(store, paths);
      // Every route, table, read and write in declared-dependency packages is covered;
      // `packages/legacy` declares no dependency (so `schema-decl` flags its `sqliteTable` call),
      // and `rawPostCount` holds SQL text no rule reads, on purpose.
      expect(d.candidates.map((c) => [c.probe, c.sites, c.examples])).toEqual([
        ["schema-decl", 1, ["packages/legacy/src/index.ts:12"]],
        ["sql-text", 1, ["packages/db/src/queries.ts:40"]],
      ]);
    } finally {
      store.close();
    }
  });
});

describe("recipe status", () => {
  it("creates no data directory for an unindexed repo", async () => {
    const repo = await makeRepo({ "a.ts": "export const a = 1;\n" });
    const paths = pathsFor(repo.dir);
    const s = recipeStatus(paths);
    expect(s.indexed).toBe(false);
    expect(s.work).toEqual({ pending: 0, claimed: 0, failed: 0, done: 0 });
    const { existsSync } = await import("node:fs");
    expect(existsSync(paths.dataDir)).toBe(false);
  });
});

describe("recipe detect on request calls (fixtures/recipe-requests)", () => {
  const requestRule = {
    id: "env-base-fetch",
    language: "typescript",
    rule: { pattern: "http.get($URL)" },
    constraints: { URL: { regex: "^`\\$\\{base\\}/" } },
    emit: { kind: "request", method: "=GET", path: "$URL" },
    examples: { match: ["http.get(`${base}/a`);"], noMatch: ['http.get("/a");'] },
  };
  const recipe = { version: 1, helpers: ["leading-base"], rules: [requestRule] };
  const approvedFiles = (): Record<string, string> => {
    const body = `${JSON.stringify(recipe, null, 2)}\n`;
    const parsed = parseRecipe(body).recipe;
    if (!parsed) throw new Error("recipe");
    const lock: RecipeLock = {
      version: 1,
      engine: RECIPE_ENGINE_VERSION,
      dismissed: [],
      shell: { hash: shellHash(parsed), revision: 1 },
      rules: {
        [requestRule.id]: {
          hash: ruleHash(parsed.rules[0] as never),
          revision: 1,
          origin: "human",
          drafted: {},
          evidence: { matches: 5, nodes: {}, sha: "0".repeat(40) },
          review: { by: "human", correct: 0, independent: false, sampled: 0 },
        },
      } as RecipeLock["rules"],
    };
    return {
      ".codeplumb/recipe.json": body,
      ".codeplumb/recipe.lock.json": serializeLock(lock),
    };
  };
  const requestCandidates = (store: ReturnType<typeof openStore>, paths: ReturnType<typeof pathsFor>) =>
    detectAndSync(store, paths).candidates.filter((c) => c.probe === "http-request");

  it("queues one http-request candidate for five calls no rule reads, and none once a rule covers them", async () => {
    const plain = await openIndexed("recipe-requests");
    try {
      const found = requestCandidates(plain.store, plain.paths);
      expect(found).toHaveLength(1);
      expect(found[0]?.sites).toBe(5);
      expect(found[0]?.dependency).toBe("local");
      expect(found[0]?.examples).toEqual(["src/api.ts:4", "src/api.ts:5", "src/api.ts:6"]);
      const item = workRows(plain.store).find((r) => r.target === `shape:${found[0]?.shapeKey}`);
      expect(item).toMatchObject({ task: "draft", status: "pending" });
      expect(detectionLines({ candidates: found, explore: [] })).toEqual([
        "recipe candidate: http-request in ws:repo:. (local code), 5 sites, e.g. src/api.ts:4, src/api.ts:5, src/api.ts:6",
      ]);
      // The built-in scan does not know the client: it recorded none of the five.
      const gaps = plain.store.mainAdapterNodes().filter((n) => n.kind === "client_call");
      expect(gaps).toEqual([]);
    } finally {
      plain.store.close();
    }
    // The same rule with a lock that does not match it (not approved) covers nothing.
    const stale = approvedFiles();
    const staleLock = JSON.parse(stale[".codeplumb/recipe.lock.json"] as string) as RecipeLock;
    (staleLock.rules[requestRule.id] as { hash: string }).hash = "0".repeat(64);
    stale[".codeplumb/recipe.lock.json"] = JSON.stringify(staleLock);
    const unapproved = await makeRepo({ ...readTree(join(fixtures, "recipe-requests")), ...stale });
    const upaths = pathsFor(unapproved.dir);
    await indexRepo(upaths, { layer: "main" });
    const ustore = openStore(upaths.dbPath, { overlayPath: upaths.overlayPath, repo: upaths.repo });
    try {
      expect(requestCandidates(ustore, upaths)).toHaveLength(1);
    } finally {
      ustore.close();
    }
    const repo = await makeRepo({ ...readTree(join(fixtures, "recipe-requests")), ...approvedFiles() });
    const paths = pathsFor(repo.dir);
    await indexRepo(paths, { layer: "main" });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      expect(requestCandidates(store, paths)).toEqual([]);
      // The rule's own records: one call links, four have a readable path and no endpoint.
      expect(store.mainEdges().filter((e) => e.kind === "requests")).toHaveLength(1);
      expect(
        store
          .mainAdapterNodes()
          .filter((n) => n.kind === "client_call")
          .map((n) => n.data.reason),
      ).toEqual(Array(4).fill("no_endpoint"));
    } finally {
      store.close();
    }
  });

  it("lists no call a built-in rule links or reads, and nothing for a repository without client code", async () => {
    const calls = [
      'export const a = () => fetch("/api/users");',
      'export const b = () => fetch("/api/users", { method: "GET" });',
      'export const c = () => fetch("/api/missing");',
      'export const d = () => fetch("/api/other");',
      "",
    ].join("\n");
    const linked = await makeRepo({
      "package.json": JSON.stringify({ name: "web", dependencies: { hono: "^4.0.0" } }),
      "src/server.ts":
        'import { Hono } from "hono";\nexport const app = new Hono();\napp.get("/api/users", (c) => c.json([]));\n',
      "src/calls.ts": calls,
    });
    const lpaths = pathsFor(linked.dir);
    await indexRepo(lpaths, { layer: "main" });
    const lstore = openStore(lpaths.dbPath, { overlayPath: lpaths.overlayPath, repo: lpaths.repo });
    try {
      const reasons = lstore
        .mainAdapterNodes()
        .filter((n) => n.kind === "client_call")
        .map((n) => n.data.reason);
      expect(reasons).not.toContain("dynamic_url");
      expect(lstore.mainEdges().some((e) => e.kind === "requests")).toBe(true);
      expect(requestCandidates(lstore, lpaths)).toEqual([]);
    } finally {
      lstore.close();
    }
    const none = await makeRepo({
      "package.json": JSON.stringify({ name: "lib" }),
      "src/a.ts": "export const a = (x: number) => x + 1;\n",
    });
    const npaths = pathsFor(none.dir);
    await indexRepo(npaths, { layer: "main" });
    const nstore = openStore(npaths.dbPath, { overlayPath: npaths.overlayPath, repo: npaths.repo });
    try {
      expect(detectAndSync(nstore, npaths).candidates).toEqual([]);
    } finally {
      nstore.close();
    }
  });
});
