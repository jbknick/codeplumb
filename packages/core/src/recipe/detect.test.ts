import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { detectAndSync, detectCandidates, detectionLines, recipeStatus, syncRecipeWork } from "./detect.js";
import { submitDraft } from "./draft.js";
import type { RecipeLock } from "./lock.js";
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
      // Every route, table, read and write is covered; `rawPostCount` holds SQL text no rule reads, on purpose.
      expect(d.candidates.map((c) => [c.probe, c.sites, c.examples])).toEqual([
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
