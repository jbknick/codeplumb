import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { detectAndSync } from "./detect.js";
import { makeRepo, pathsFor } from "./testkit.js";
import {
  buildWorkSheet,
  claimRecipeWork,
  type DraftSheet,
  getRecipeWork,
  RECIPE_CLAIM_TTL_MS,
  type ReviewSheet,
  SHEET_NON_SITES,
  SHEET_SITES,
  SNIPPET_MAX,
  sheetSnippet,
} from "./work.js";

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

async function openQueue(extra: Record<string, string> = {}) {
  const repo = await makeRepo({ ...readTree(join(fixtures, "recipe-probes")), ...extra });
  const paths = pathsFor(repo.dir);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  detectAndSync(store, paths);
  return { store, paths };
}

const T0 = Date.parse("2026-01-01T00:00:00Z");

describe("claimRecipeWork", () => {
  it("claims one author item, reissues it to the same worker, expires it and hands it on", async () => {
    const { store } = await openQueue();
    try {
      const first = claimRecipeWork(store, { workerId: "a", role: "author", now: T0 });
      expect(first?.status).toBe("claimed");
      expect(first?.task).toBe("draft");
      // reissue: the same worker gets the same item, others get another one
      expect(claimRecipeWork(store, { workerId: "a", role: "author", now: T0 + 1000 })?.id).toBe(first?.id);
      const other = claimRecipeWork(store, { workerId: "b", role: "author", now: T0 + 1000 });
      expect(other?.id).not.toBe(first?.id);
      // a reviewer sees no draft
      expect(claimRecipeWork(store, { workerId: "r", role: "reviewer", now: T0 })).toBeNull();
      // after the TTL (from the last reissue) the claim is released and another worker gets it
      const later = T0 + 1000 + RECIPE_CLAIM_TTL_MS + 1;
      const got = claimRecipeWork(store, { workerId: "c", role: "author", now: later });
      expect(got).not.toBeNull();
      expect(getRecipeWork(store, first?.id as string)?.claimedBy).not.toBe("a");
    } finally {
      store.close();
    }
  });

  it("never gives a review item to the worker that drafted the rule", async () => {
    const { store } = await openQueue();
    try {
      store.db
        .prepare(
          "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status) VALUES ('review:x@1', ?, 'review', 'rule:x@1', ?, 0, 'pending')",
        )
        .run(store.repo(), JSON.stringify({ drafted_by: "author-1" }));
      expect(claimRecipeWork(store, { workerId: "author-1", role: "reviewer", now: T0 })).toBeNull();
      const got = claimRecipeWork(store, { workerId: "reviewer-1", role: "reviewer", now: T0 });
      expect(got?.id).toBe("review:x@1");
    } finally {
      store.close();
    }
  });
});

describe("buildWorkSheet", () => {
  it("redacts and caps snippets, and bounds the number of sites", async () => {
    const { store, paths } = await openQueue();
    try {
      const rows = store.db
        .prepare(
          "SELECT target FROM recipe_work WHERE repo = ? AND target LIKE 'shape:%' ORDER BY priority DESC",
        )
        .all(store.repo()) as { target: string }[];
      expect(rows.length).toBeGreaterThan(0);
      for (const { target } of rows) {
        const item = getRecipeWork(store, `draft:${store.repo()}:${target}`);
        expect(item).toBeDefined();
        const sheet = buildWorkSheet(store, paths, item as NonNullable<typeof item>) as DraftSheet;
        expect(sheet.task).toBe("draft");
        expect(sheet.site_count).toBeGreaterThan(0);
        expect(sheet.sites.length).toBeLessThanOrEqual(SHEET_SITES);
        expect(sheet.non_sites.length).toBeLessThanOrEqual(SHEET_NON_SITES);
        expect(sheet.rule_shape.length).toBeGreaterThan(0);
        for (const s of [...sheet.sites, ...sheet.non_sites]) {
          expect(s.untrusted_snippet.length).toBeLessThanOrEqual(SNIPPET_MAX);
          expect(typeof s.path).toBe("string");
        }
      }
      const explore = getRecipeWork(
        store,
        (store.db.prepare("SELECT id FROM recipe_work WHERE target LIKE 'explore:%'").get() as { id: string })
          .id,
      );
      const es = buildWorkSheet(store, paths, explore as NonNullable<typeof explore>) as DraftSheet;
      expect(es.sites.length).toBeLessThanOrEqual(SHEET_SITES);
    } finally {
      store.close();
    }
  });

  it("sheetSnippet redacts secrets and caps length", () => {
    const text = `const key = "AKIAIOSFODNN7EXAMPLE"; ${"x".repeat(2000)}`;
    const out = sheetSnippet(text);
    expect(out).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(out.length).toBeLessThanOrEqual(SNIPPET_MAX);
  });

  it("a review sheet carries the rule, the gate report and the provided sample, redacted", async () => {
    const { store, paths } = await openQueue();
    try {
      store.db
        .prepare(
          "INSERT INTO recipe_rules(repo, rule_id, revision, rule_hash, body, shell, state, origin, gate, drafted_by) VALUES (?, 'r1', 1, 'h', ?, '{}', 'proposed', 'model', ?, 'a')",
        )
        .run(store.repo(), JSON.stringify({ id: "r1" }), JSON.stringify({ id: "r1", passed: true }));
      const item = {
        id: "review:r1@1",
        repo: store.repo(),
        task: "review" as const,
        target: "rule:r1@1",
        reasons: {},
        priority: 0,
        status: "claimed" as const,
        claimedBy: "b",
        claimedAt: null,
        attempts: 0,
        lastError: null,
      };
      const sheet = buildWorkSheet(store, paths, item, {
        sample: [{ path: "a.ts", line: 1, untrusted_snippet: "AKIAIOSFODNN7EXAMPLE" }],
      }) as ReviewSheet;
      expect(sheet.rule).toEqual({ id: "r1" });
      expect(sheet.gate).toEqual({ id: "r1", passed: true });
      expect(JSON.stringify(sheet.sample)).not.toContain("AKIAIOSFODNN7EXAMPLE");
    } finally {
      store.close();
    }
  });
});
