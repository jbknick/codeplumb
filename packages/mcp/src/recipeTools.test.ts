import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  heal,
  openStore,
  promoteRecipe,
  proposeFromTemplates,
  RECIPE_LOCK_PATH,
  resetStaleStore,
} from "@codeplumb/core";
import { describe, expect, it } from "vitest";
import { conns, type Json, registerCleanup, repos, setup } from "./recipeTestkit.js";
import { call, connect, makeRepo } from "./testkit.js";
import { TOOLS } from "./tools/index.js";
import { indexed, resetRecipeRuns } from "./tools/recipeClaim.js";

registerCleanup();

describe("recipe tools", () => {
  it("registers the four tools with the untrusted notice and the claim cap", () => {
    const names = ["status", "claim", "submit", "review"].map((n) => `codeplumb_recipe_${n}`);
    for (const n of names) {
      const t = TOOLS.find((x) => x.name === n);
      expect(t?.description).toContain("untrusted_snippet");
    }
    expect(TOOLS.find((t) => t.name === "codeplumb_recipe_claim")?.maxResponseChars).toBe(20_000);
  });

  it("drives a draft to approved with two workers, and hands a reviewer its own draft never", async () => {
    const { client, hono } = await setup();

    const before = await call(client, "codeplumb_recipe_status");
    expect((before.json.work as Json).draft).toBe(1);
    expect(before.text.length).toBeLessThanOrEqual(4000);

    const claim = await call(client, "codeplumb_recipe_claim", { worker_id: "author-1", role: "author" });
    expect(claim.text.length).toBeLessThanOrEqual(20_000);
    expect(claim.json.task).toBe("draft");
    const workId = claim.json.work_id as string;
    expect(typeof claim.json.rule_help).toBe("string");

    // A reviewer does not get a draft item.
    const none = await call(client, "codeplumb_recipe_claim", { worker_id: "reviewer-1", role: "reviewer" });
    expect(none.json).toMatchObject({ items: 0, stop: "queue_empty" });

    const sub = await call(client, "codeplumb_recipe_submit", {
      work_id: workId,
      claim_token: claim.json.claim_token,
      rules: [{ ...hono, id: "drafted-route" }],
    });
    expect(sub.json.rejected).toEqual([]);
    expect(sub.json.accepted).toEqual([{ rule_id: "drafted-route", state: "proposed" }]);

    // The author's id gets no review item; another worker does.
    const own = await call(client, "codeplumb_recipe_claim", { worker_id: "author-1", role: "reviewer" });
    expect(own.json).toMatchObject({ items: 0, stop: "queue_empty" });
    const review = await call(client, "codeplumb_recipe_claim", {
      worker_id: "reviewer-1",
      role: "reviewer",
    });
    expect(review.text.length).toBeLessThanOrEqual(20_000);
    expect(review.json.task).toBe("review");
    expect((review.json.rule as Json).id).toBe("drafted-route");
    const sites = review.json.sites as { site_id: string; untrusted_snippet: string }[];
    const unmatched = (review.json.unmatched ?? []) as { site_id: string }[];
    expect(sites.length + unmatched.length).toBeGreaterThan(0);
    expect(sites.every((s) => s.untrusted_snippet.length <= 600)).toBe(true);

    // The same worker is handed the same item again until it submits.
    const again = await call(client, "codeplumb_recipe_claim", { worker_id: "reviewer-1", role: "reviewer" });
    expect(again.json.work_id).toBe(review.json.work_id);
    expect(again.json.claim_token).not.toBe(review.json.claim_token);

    const done = await call(client, "codeplumb_recipe_review", {
      work_id: review.json.work_id,
      claim_token: again.json.claim_token,
      verdicts: sites.map((s) => ({ site_id: s.site_id, verdict: "correct" })),
      unmatched: unmatched.map((s) => ({ site_id: s.site_id, verdict: "correctly_unmatched" })),
      decision: "approve",
      reason: "none",
      note: "Looks right.",
    });
    expect(done.json).toEqual({ rule_id: "drafted-route", state: "approved", why: "approved" });

    const after = await call(client, "codeplumb_recipe_status");
    expect((after.json.rules as Json).proposed).toBe(0);
    expect((after.json.work as Json).review).toBe(0);
    expect(after.json.promoted_pending).toBe(1);
    expect(after.text.length).toBeLessThanOrEqual(4000);
  });

  it("refuses a submit without the claim, a reviewer on a draft item, and a bad input", async () => {
    const { client } = await setup();
    const claim = await call(client, "codeplumb_recipe_claim", { worker_id: "author-1", role: "author" });
    const workId = claim.json.work_id as string;
    const tok = claim.json.claim_token as string;
    expect(
      (await call(client, "codeplumb_recipe_submit", { work_id: "nope", skip: "not_a_pattern" })).json.error,
    ).toBe("unknown_item");
    expect(
      (await call(client, "codeplumb_recipe_submit", { work_id: workId, claim_token: tok })).json.error,
    ).toBe("bad_input");
    expect(
      (
        await call(client, "codeplumb_recipe_review", {
          work_id: workId,
          claim_token: tok,
          verdicts: [],
          decision: "approve",
          reason: "none",
        })
      ).json.error,
    ).toBe("not_review");
    const skip = await call(client, "codeplumb_recipe_submit", {
      work_id: workId,
      claim_token: tok,
      skip: "cannot_express",
    });
    expect(skip.json).toMatchObject({ status: "done", skipped: "cannot_express" });
  });

  it("ends a run after 8 claims with run_limit", async () => {
    const { client, repo } = await setup();
    repo.withStore((s) => {
      const ins = s.db.prepare(
        "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status) VALUES (?, ?, 'draft', ?, '{}', 1, 'pending')",
      );
      for (let i = 0; i < 10; i++) ins.run(`draft:${s.repo()}:explore:x${i}`, s.repo(), `explore:x${i}`);
    });
    for (let i = 0; i < 8; i++) {
      const c = await call(client, "codeplumb_recipe_claim", { worker_id: "a1", role: "author" });
      expect(c.json.work_id).toBeDefined();
      await call(client, "codeplumb_recipe_submit", {
        work_id: c.json.work_id,
        claim_token: c.json.claim_token,
        skip: "not_a_pattern",
      });
    }
    const stop = await call(client, "codeplumb_recipe_claim", { worker_id: "a1", role: "author" });
    expect(stop.json).toMatchObject({ items: 0, stop: "run_limit" });
    expect(typeof stop.json.remaining).toBe("number");
  });

  it("reports not_indexed on an empty data dir", async () => {
    const repo = makeRepo();
    repos.push(repo);
    const conn = await connect(repo, { getEmbedder: async () => undefined });
    conns.push(conn);
    const r = await call(conn.client, "codeplumb_recipe_claim", { worker_id: "a1", role: "author" });
    expect(r.json).toMatchObject({ items: 0 });
    expect(r.json.stop).toBe("not_indexed");
  });

  it("a store that holds only the review items a schema reset carried is not indexed", async () => {
    const repo = makeRepo();
    repos.push(repo);
    const old = openStore(repo.paths.dbPath, { overlayPath: repo.paths.overlayPath, repo: repo.paths.repo });
    old.db
      .prepare(
        "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status, attempts) VALUES ('review:r:a@1', ?, 'review', 'rule:a@1', '{}', 0, 'pending', 0)",
      )
      .run(repo.paths.repo);
    old.setMeta("schema_version", "1");
    old.close();
    resetStaleStore(repo.paths); // carries the review item, deletes the store
    const fresh = openStore(repo.paths.dbPath, {
      overlayPath: repo.paths.overlayPath,
      repo: repo.paths.repo,
    });
    try {
      expect(fresh.db.prepare("SELECT count(*) AS n FROM recipe_work").get()).toEqual({ n: 1 });
      expect(indexed(fresh)).toBe(false);
      fresh.upsertRepo(repo.paths.repo, repo.paths.root);
      expect(indexed(fresh)).toBe(true);
    } finally {
      fresh.close();
    }
  });

  it("says what follows a revise of a template rule", async () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "solo", dependencies: { react: "^19.0.0" } }),
      "src/calls.ts": 'export const a = () => fetch("/api/a");\nexport const b = () => fetch("/api/b");\n',
    });
    repos.push(repo);
    await heal(repo.paths);
    const store = openStore(repo.paths.dbPath, {
      overlayPath: repo.paths.overlayPath,
      repo: repo.paths.repo,
    });
    try {
      await proposeFromTemplates(store, repo.paths);
    } finally {
      store.close();
    }
    const conn = await connect(repo, { getEmbedder: async () => undefined });
    conns.push(conn);
    const claim = await call(conn.client, "codeplumb_recipe_claim", { worker_id: "r1", role: "reviewer" });
    const review = await call(conn.client, "codeplumb_recipe_review", {
      work_id: claim.json.work_id,
      claim_token: claim.json.claim_token,
      verdicts: [],
      decision: "revise",
      reason: "too_broad",
    });
    expect(review.json).toMatchObject({ rule_id: "fetch-get", state: "proposed", why: "revise" });
    expect(review.json.next).toContain("codeplumb recipe reject");
  });

  it("rejects a missing or wrong claim token, and an author cannot review its own rule through another claim", async () => {
    const { client, hono } = await setup();
    const claim = await call(client, "codeplumb_recipe_claim", { worker_id: "author-1", role: "author" });
    expect(typeof claim.json.claim_token).toBe("string");
    const workId = claim.json.work_id as string;
    const skip = { skip: "not_a_pattern" };
    expect((await call(client, "codeplumb_recipe_submit", { work_id: workId, ...skip })).json.error).toBe(
      "not_claimed",
    );
    expect(
      (await call(client, "codeplumb_recipe_submit", { work_id: workId, claim_token: "guess", ...skip })).json
        .error,
    ).toBe("not_claimed");
    const sub = await call(client, "codeplumb_recipe_submit", {
      work_id: workId,
      claim_token: claim.json.claim_token,
      rules: [{ ...hono, id: "drafted-route" }],
    });
    expect(sub.json.accepted).toEqual([{ rule_id: "drafted-route", state: "proposed" }]);

    const review = await call(client, "codeplumb_recipe_claim", {
      worker_id: "reviewer-1",
      role: "reviewer",
    });
    const reviewId = review.json.work_id as string;
    const approve = { work_id: reviewId, verdicts: [], decision: "approve", reason: "none" };
    // The author guesses the review id (it is derivable) but holds no token for it.
    expect((await call(client, "codeplumb_recipe_review", approve)).json).toEqual({ error: "not_claimed" });
    expect(
      (await call(client, "codeplumb_recipe_review", { ...approve, claim_token: claim.json.claim_token }))
        .json,
    ).toEqual({ error: "not_claimed" });
    const status = await call(client, "codeplumb_recipe_status");
    expect((status.json.rules as Json).proposed).toBe(1);
  });

  it("records review.independent false when one server process minted both worker ids, true for named workers", async () => {
    for (const named of [false, true]) {
      const { client, hono, repo } = await setup();
      const id = (w: string) => (named ? { worker_id: w } : {});
      const claim = await call(client, "codeplumb_recipe_claim", { ...id("author-1"), role: "author" });
      await call(client, "codeplumb_recipe_submit", {
        work_id: claim.json.work_id,
        claim_token: claim.json.claim_token,
        rules: [{ ...hono, id: "drafted-route" }],
      });
      const review = await call(client, "codeplumb_recipe_claim", { ...id("reviewer-1"), role: "reviewer" });
      expect(review.json.worker_id).not.toBe(claim.json.worker_id);
      await call(client, "codeplumb_recipe_review", {
        work_id: review.json.work_id,
        claim_token: review.json.claim_token,
        verdicts: [],
        decision: "reject",
        reason: "false_positive",
      });
      const row = repo.withStore(
        (s) =>
          s.db.prepare("SELECT review FROM recipe_rules WHERE rule_id = 'drafted-route'").get() as {
            review: string;
          },
      );
      expect(JSON.parse(row.review).independent).toBe(named);
      resetRecipeRuns();
      for (const c of conns.splice(0)) await c.close();
      for (const r of repos.splice(0)) r.cleanup();
    }
  });

  it("carries review.independent from the MCP review into the promoted lock entry", async () => {
    for (const named of [false, true]) {
      const { client, hono, repo } = await setup();
      const id = (w: string) => (named ? { worker_id: w } : {});
      const claim = await call(client, "codeplumb_recipe_claim", { ...id("author-1"), role: "author" });
      await call(client, "codeplumb_recipe_submit", {
        work_id: claim.json.work_id,
        claim_token: claim.json.claim_token,
        rules: [{ ...hono, id: "drafted-route" }],
      });
      const review = await call(client, "codeplumb_recipe_claim", { ...id("reviewer-1"), role: "reviewer" });
      const sites = review.json.sites as { site_id: string }[];
      const unmatched = (review.json.unmatched ?? []) as { site_id: string }[];
      const done = await call(client, "codeplumb_recipe_review", {
        work_id: review.json.work_id,
        claim_token: review.json.claim_token,
        verdicts: sites.map((s) => ({ site_id: s.site_id, verdict: "correct" })),
        unmatched: unmatched.map((s) => ({ site_id: s.site_id, verdict: "correctly_unmatched" })),
        decision: "approve",
        reason: "none",
      });
      expect(done.json.state).toBe("approved");
      const r = promoteRecipe(repo.paths);
      expect(r.errors).toEqual([]);
      const lock = JSON.parse(readFileSync(join(repo.dir, RECIPE_LOCK_PATH), "utf8"));
      expect(lock.rules["drafted-route"].review.independent).toBe(named);
      resetRecipeRuns();
      for (const c of conns.splice(0)) await c.close();
      for (const r of repos.splice(0)) r.cleanup();
    }
  });
});
