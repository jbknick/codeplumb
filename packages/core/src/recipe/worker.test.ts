import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CodePlumbConfig, loadConfig } from "../config/index.js";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { pathsFor } from "./testkit.js";
import { getRecipeWork } from "./work.js";
import {
  AUTHOR_JSON_SCHEMA,
  parseAuthorPayload,
  parseReviewerPayload,
  recipeWorkerText,
  runRecipeWorker,
} from "./worker.js";

const fixturePath = "../../test/helpers/fixture.js";
const fakePath = "../../test/helpers/fakeRecipeClaude.js";
interface Materialized {
  dir: string;
  cleanup(): Promise<void>;
}
const { materializeFixture } = (await import(/* @vite-ignore */ fixturePath)) as {
  materializeFixture: (name: string) => Promise<Materialized>;
};
const { writeFakeRecipeClaude } = (await import(/* @vite-ignore */ fakePath)) as {
  writeFakeRecipeClaude: (
    dir: string,
    initial?: Record<string, unknown>,
  ) => {
    bin: string;
    configure(patch: Record<string, unknown>): void;
    calls(): {
      kind: string;
      role: string | null;
      argv: string[];
      stdin: string;
      codeplumbWorker: string | null;
    }[];
    runCalls(role?: string): { argv: string[]; stdin: string; codeplumbWorker: string | null }[];
  };
};

type Json = Record<string, unknown>;
const open: Materialized[] = [];
afterAll(async () => {
  for (const f of open.splice(0)) await f.cleanup();
});

let fakeDir: string;
beforeEach(() => {
  fakeDir = mkdtempSync(join(tmpdir(), "codeplumb-fake-recipe-"));
});
afterEach(() => rmSync(fakeDir, { recursive: true, force: true }));

async function setup() {
  const fx = await materializeFixture("adapters");
  open.push(fx);
  const recipe = JSON.parse(readFileSync(join(fx.dir, ".codeplumb/recipe.json"), "utf8")) as Json;
  const left = { ...recipe, rules: (recipe.rules as Json[]).filter((r) => r.id !== "hono-route") };
  writeFileSync(join(fx.dir, ".codeplumb/recipe.json"), JSON.stringify(left));
  const paths = pathsFor(fx.dir);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  store.db
    .prepare(
      "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status) VALUES (?, ?, 'draft', 'explore:test', '{}', 1, 'pending')",
    )
    .run(`draft:${store.repo()}:explore:test`, store.repo());
  const rule: Json = {
    ...((recipe.rules as Json[]).find((r) => r.id === "hono-route") as Json),
    id: "drafted-route",
  };
  const config = (bin: string): CodePlumbConfig => ({ ...loadConfig(paths), worker: { binary: bin } });
  return { store, paths, rule, config, workId: `draft:${store.repo()}:explore:test` };
}

describe("runRecipeWorker", () => {
  it("counts a template rule sent back with revise, which stays proposed", async () => {
    const { store, paths, rule, config } = await setup();
    const fake = writeFakeRecipeClaude(fakeDir, {
      authorReplies: [{ rules: [rule] }],
      reviewerMode: "revise",
    });
    try {
      await runRecipeWorker(store, paths, { config: config(fake.bin), role: "author", limit: 1 });
      store.db.prepare("UPDATE recipe_rules SET origin = 'template', drafted_by = 'template:hono'").run();
      const r = await runRecipeWorker(store, paths, { config: config(fake.bin), role: "reviewer", limit: 1 });
      expect(r).toMatchObject({ reviewed: 1, revised: 1, approved: 0, rejectedRules: 0 });
      expect(store.db.prepare("SELECT state FROM recipe_rules").get()).toEqual({ state: "proposed" });
    } finally {
      store.close();
    }
  });

  it("drives one item through draft and review as two processes with two worker ids", async () => {
    const { store, paths, rule, config, workId } = await setup();
    const fake = writeFakeRecipeClaude(fakeDir, { authorReplies: [{ rules: [rule] }] });
    try {
      const r = await runRecipeWorker(store, paths, { config: config(fake.bin), limit: 1 });
      expect(r).toMatchObject({
        outcome: "done",
        drafted: 1,
        accepted: 1,
        rejected: 0,
        reviewed: 1,
        approved: 1,
      });
      expect(r.workers.author).toMatch(/^h-author-/);
      expect(r.workers.reviewer).toMatch(/^h-reviewer-/);
      expect(r.workers.author).not.toBe(r.workers.reviewer);

      // two separate child processes, each with the recursion guard and its own system prompt and schema
      const runs = fake.runCalls();
      expect(runs.length).toBe(2);
      expect(new Set(runs.map((c) => c.codeplumbWorker))).toEqual(new Set(["1"]));
      expect(fake.runCalls("author")[0]?.stdin).toContain("=== RECIPE WORK SHEET author ===");
      expect(fake.runCalls("reviewer")[0]?.stdin).toContain("=== RECIPE WORK SHEET reviewer ===");
      for (const c of runs) {
        expect(c.argv).toContain("--json-schema");
        expect(c.argv[c.argv.indexOf("--tools") + 1]).toBe("");
        expect(c.argv).toContain("--strict-mcp-config");
      }
      expect(runs[0]?.argv[runs[0].argv.indexOf("--system-prompt-file") + 1]).toMatch(/recipe-author\.md$/);
      expect(runs[1]?.argv[runs[1].argv.indexOf("--system-prompt-file") + 1]).toMatch(/recipe-reviewer\.md$/);

      const row = store.db
        .prepare(
          "SELECT state, drafted_by, reviewed_by, review, untrusted_note FROM recipe_rules WHERE rule_id = 'drafted-route'",
        )
        .get() as {
        state: string;
        drafted_by: string;
        reviewed_by: string;
        review: string;
        untrusted_note: string;
      };
      expect(row.state).toBe("approved");
      expect(row.drafted_by).toBe(r.workers.author);
      expect(row.reviewed_by).toBe(r.workers.reviewer);
      expect(row.reviewed_by).not.toBe(row.drafted_by);
      expect(JSON.parse(row.review).independent).toBe(true);
      expect(row.untrusted_note).toBe("Looks right.");
      expect(getRecipeWork(store, workId)?.status).toBe("done");
      const usage = store.db.prepare("SELECT task FROM usage_log ORDER BY id").all() as { task: string }[];
      expect(usage.map((u) => u.task)).toEqual(["recipe.draft", "recipe.review"]);
      expect(recipeWorkerText(r)).toContain("1 approved");
    } finally {
      store.close();
    }
  });

  it("runs one role only with --role", async () => {
    const { store, paths, rule, config } = await setup();
    const fake = writeFakeRecipeClaude(fakeDir, { authorReplies: [{ rules: [rule] }] });
    try {
      const a = await runRecipeWorker(store, paths, { config: config(fake.bin), role: "author" });
      expect(a).toMatchObject({ drafted: 1, accepted: 1, reviewed: 0 });
      expect(fake.runCalls("reviewer").length).toBe(0);
      const b = await runRecipeWorker(store, paths, { config: config(fake.bin), role: "reviewer" });
      expect(b).toMatchObject({ drafted: 0, reviewed: 1, approved: 1 });
      expect(b.workers.author).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("answers no worker and leaves the queue untouched when not signed in", async () => {
    const { store, paths, config } = await setup();
    const fake = writeFakeRecipeClaude(fakeDir, { loggedIn: false });
    try {
      const before = store.db.prepare("SELECT id, status, claimed_by, attempts FROM recipe_work").all();
      const r = await runRecipeWorker(store, paths, { config: config(fake.bin) });
      expect(r.outcome).toBe("no_worker");
      expect(recipeWorkerText(r)).toBe("no worker\n");
      expect(fake.runCalls().length).toBe(0);
      expect(store.db.prepare("SELECT id, status, claimed_by, attempts FROM recipe_work").all()).toEqual(
        before,
      );
    } finally {
      store.close();
    }
  });

  it("answers no worker when the binary does not exist", async () => {
    const { store, paths, config } = await setup();
    try {
      const r = await runRecipeWorker(store, paths, { config: config(join(fakeDir, "missing-claude")) });
      expect(r.outcome).toBe("no_worker");
      expect(store.db.prepare("SELECT status FROM recipe_work").all()).toEqual([{ status: "pending" }]);
    } finally {
      store.close();
    }
  });

  it("puts the claim back when the reviewer call gives no answer", async () => {
    const { store, paths, rule, config } = await setup();
    const fake = writeFakeRecipeClaude(fakeDir, {
      authorReplies: [{ rules: [rule] }],
      reviewerMode: "crash",
    });
    try {
      const r = await runRecipeWorker(store, paths, { config: config(fake.bin) });
      expect(r).toMatchObject({ accepted: 1, reviewed: 0, failedCalls: 1 });
      const review = store.db
        .prepare("SELECT status, claimed_by FROM recipe_work WHERE task = 'review'")
        .get();
      expect(review).toEqual({ status: "pending", claimed_by: null });
    } finally {
      store.close();
    }
  });

  it("resubmits after a gate rejection with the fixed fix text only", async () => {
    const { store, paths, rule, config } = await setup();
    const bad: Json = {
      ...rule,
      rule: { pattern: "neverCalled_zz($A)" },
      examples: { match: ["neverCalled_zz(1)", "neverCalled_zz(2)"], noMatch: ["x(1)", "y(2)"] },
    };
    const fake = writeFakeRecipeClaude(fakeDir, { authorReplies: [{ rules: [bad] }, { rules: [rule] }] });
    try {
      const r = await runRecipeWorker(store, paths, { config: config(fake.bin), role: "author" });
      expect(r).toMatchObject({ drafted: 1, rejected: 1, accepted: 1 });
      const second = fake.runCalls("author")[1]?.stdin ?? "";
      expect(second).toContain("=== PREVIOUS ATTEMPT REJECTED ===");
      expect(second).not.toContain("neverCalled_zz(1)\n=== PREV");
    } finally {
      store.close();
    }
  });

  it("closes an item with a skip", async () => {
    const { store, paths, config, workId } = await setup();
    const fake = writeFakeRecipeClaude(fakeDir, { authorReplies: [{ skip: "cannot_express" }] });
    try {
      const r = await runRecipeWorker(store, paths, { config: config(fake.bin) });
      expect(r).toMatchObject({ drafted: 1, skipped: 1, reviewed: 0 });
      expect(getRecipeWork(store, workId)?.status).toBe("done");
    } finally {
      store.close();
    }
  });
});

describe("payload parsing", () => {
  it("accepts rules or a skip and nothing else", () => {
    expect(parseAuthorPayload({ skip: "not_a_pattern" })).toEqual({ skip: "not_a_pattern" });
    expect(parseAuthorPayload({ rules: [{}] })).toEqual({ rules: [{}] });
    expect(parseAuthorPayload({ skip: "later" })).toBeUndefined();
    expect(parseAuthorPayload(undefined)).toBeUndefined();
    expect(AUTHOR_JSON_SCHEMA.additionalProperties).toBe(false);
  });

  it("checks reviewer decisions against the fixed enums", () => {
    const ok = { verdicts: [{ site_id: "a:1", verdict: "correct" }], decision: "approve", reason: "none" };
    expect(parseReviewerPayload(ok)).toEqual({
      decision: "approve",
      reason: "none",
      verdicts: [{ site: "a:1", verdict: "correct" }],
    });
    expect(parseReviewerPayload({ ...ok, decision: "maybe" })).toBeUndefined();
    expect(parseReviewerPayload({ ...ok, reason: "because" })).toBeUndefined();
    expect(parseReviewerPayload({ ...ok, verdicts: [{ site_id: 1 }] })).toBeUndefined();
  });
});
