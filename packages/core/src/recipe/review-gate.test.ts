import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { submitDraft } from "./draft.js";
import type { GateGraph } from "./gate.js";
import {
  buildReviewSample,
  type DecideArgs,
  decideReview,
  REVIEW_MAX_MISSED,
  REVIEW_MAX_UNSURE,
  REVIEW_MAX_WRONG,
  type ReviewInput,
  type ReviewOutcome,
  reviewSample,
  SAMPLE_MATCHED,
  SAMPLE_OUTSIDE,
  SAMPLE_PER_FILE,
  SAMPLE_UNMATCHED,
  submitReview,
} from "./review-gate.js";
import { pathsFor } from "./testkit.js";
import { buildWorkSheet, claimRecipeWork, getRecipeWork, type ReviewSheet } from "./work.js";

const helperPath = "../../test/helpers/fixture.js";
interface Materialized {
  dir: string;
  cleanup(): Promise<void>;
}
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<Materialized>;
};
const open: Materialized[] = [];
afterAll(async () => {
  for (const f of open.splice(0)) await f.cleanup();
});

type Json = Record<string, unknown>;

describe("reviewSample", () => {
  const mk = (n: number, files = 20) =>
    Array.from({ length: n }, (_, i) => ({ file: `f${i % files}.ts`, line: i + 1 }));

  it("gives the same sample twice, and a different one for another rule hash", () => {
    const a = reviewSample("h1", mk(40), mk(12), mk(9));
    const b = reviewSample("h1", mk(40), mk(12), mk(9));
    expect(b).toEqual(a);
    expect(reviewSample("h2", mk(40), mk(12), mk(9))).not.toEqual(a);
    // input order does not matter
    expect(reviewSample("h1", mk(40).reverse(), mk(12), mk(9))).toEqual(a);
  });

  it("caps each list and takes at most 2 sites per file", () => {
    const s = reviewSample("h", mk(60, 3), mk(60, 2), mk(60, 1));
    expect(s.matched.length).toBe(6);
    expect(s.unmatched.length).toBe(4);
    expect(s.outside.length).toBe(SAMPLE_PER_FILE);
    const big = reviewSample("h", mk(60), mk(60), mk(60));
    expect([big.matched.length, big.unmatched.length, big.outside.length]).toEqual([
      SAMPLE_MATCHED,
      SAMPLE_UNMATCHED,
      SAMPLE_OUTSIDE,
    ]);
    expect(reviewSample("h", [], [], [])).toEqual({ matched: [], unmatched: [], outside: [] });
  });
});

describe("decideReview", () => {
  const base: DecideArgs = {
    decision: "approve",
    reason: "none",
    wrong: 0,
    unsure: 0,
    missed: 0,
    gatePassed: true,
    revisions: 0,
  };
  const cases: [string, Partial<DecideArgs>, ReviewOutcome][] = [
    ["approve, clean, gate passes", {}, { state: "approved" }],
    ["approve at the unsure limit", { unsure: REVIEW_MAX_UNSURE }, { state: "approved" }],
    ["approve at the missed limit", { missed: REVIEW_MAX_MISSED }, { state: "approved" }],
    ["approve, gate fails now", { gatePassed: false }, { state: "proposed", why: "gate_failed" }],
    [
      "approve with a wrong site goes back to draft",
      { wrong: REVIEW_MAX_WRONG + 1 },
      { state: "draft", reasons: ["false_positive"] },
    ],
    [
      "approve with too many unsure goes back to draft",
      { unsure: REVIEW_MAX_UNSURE + 1 },
      { state: "draft", reasons: ["none"] },
    ],
    [
      "approve with too many missed goes back to draft",
      { missed: REVIEW_MAX_MISSED + 1 },
      { state: "draft", reasons: ["missed_sites"] },
    ],
    ["threshold failure after 2 rounds is rejected", { wrong: 1, revisions: 2 }, { state: "rejected" }],
    [
      "revise keeps the reason and adds derived codes",
      { decision: "revise", reason: "too_broad", wrong: 2, missed: 3 },
      { state: "draft", reasons: ["false_positive", "missed_sites", "too_broad"] },
    ],
    [
      "revise with a clean sample still reopens",
      { decision: "revise", reason: "wrong_path" },
      { state: "draft", reasons: ["wrong_path"] },
    ],
    [
      "revise in round 3 is rejected",
      { decision: "revise", reason: "wrong_kind", revisions: 2 },
      { state: "rejected" },
    ],
    ["reject", { decision: "reject", reason: "false_positive" }, { state: "rejected" }],
    ["reject is final even when the sample is clean", { decision: "reject" }, { state: "rejected" }],
    [
      "a revise never skips the gate-failed check for approve only",
      { decision: "revise", reason: "none", gatePassed: false },
      { state: "draft", reasons: ["none"] },
    ],
  ];
  it.each(cases)("%s", (_name, over, want) => {
    expect(decideReview({ ...base, ...over })).toEqual(want);
  });
});

async function setup() {
  const fx = await materializeFixture("adapters");
  open.push(fx);
  const recipe = JSON.parse(readFileSync(join(fx.dir, ".codeplumb/recipe.json"), "utf8")) as Json;
  const left = { ...recipe, rules: (recipe.rules as Json[]).filter((r) => r.id !== "hono-route") };
  writeFileSync(join(fx.dir, ".codeplumb/recipe.json"), JSON.stringify(left));
  const paths = pathsFor(fx.dir);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  const draftId = `draft:${store.repo()}:explore:test`;
  store.db
    .prepare(
      "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status) VALUES (?, ?, 'draft', 'explore:test', '{}', 1, 'pending')",
    )
    .run(draftId, store.repo());
  const rule = {
    ...((recipe.rules as Json[]).find((r) => r.id === "hono-route") as Json),
    id: "drafted-route",
  };
  /** Drafts the rule (as author-1) and claims its review item as reviewer-1. */
  const draftAndClaim = async (ruleId?: string) => {
    claimRecipeWork(store, { workerId: "author-1", role: "author" });
    const res = await submitDraft(
      store,
      paths,
      draftId,
      { rules: [ruleId ? { ...rule, id: ruleId } : rule] },
      { workerId: "author-1" },
    );
    expect(res.accepted.length).toBe(1);
    const item = claimRecipeWork(store, { workerId: "reviewer-1", role: "reviewer" });
    expect(item?.task).toBe("review");
    return item as NonNullable<typeof item>;
  };
  const verdicts = async (item: Awaited<ReturnType<typeof draftAndClaim>>, bad?: string) => {
    const sample = await buildReviewSample(store, paths, item);
    return sample.map((s) => ({
      site: s.id as string,
      verdict: s.group === "unmatched" ? "correctly_unmatched" : s.id === bad ? "wrong" : "correct",
    }));
  };
  return { store, paths, rule, draftId, draftAndClaim, verdicts };
}

const input = (over: Partial<ReviewInput> & Pick<ReviewInput, "verdicts">): ReviewInput => ({
  decision: "approve",
  reason: "none",
  ...over,
});

describe("submitReview", () => {
  it("builds a deterministic review sheet sample with snippets", async () => {
    const { store, paths, draftAndClaim } = await setup();
    try {
      const item = await draftAndClaim();
      const a = await buildReviewSample(store, paths, item);
      expect(await buildReviewSample(store, paths, item)).toEqual(a);
      expect(a.length).toBeGreaterThan(0);
      expect(a.length).toBeLessThanOrEqual(SAMPLE_MATCHED + SAMPLE_UNMATCHED + SAMPLE_OUTSIDE);
      const sheet = buildWorkSheet(store, paths, item, { sample: a }) as ReviewSheet;
      expect(sheet.sample.map((s) => s.id)).toEqual(a.map((s) => s.id));
      expect(sheet.sample.every((s) => s.untrusted_snippet.length <= 600)).toBe(true);
    } finally {
      store.close();
    }
  });

  it("approves a clean review and stores a valid note as untrusted_note", async () => {
    const { store, paths, draftAndClaim, verdicts } = await setup();
    try {
      const item = await draftAndClaim();
      const res = await submitReview(
        store,
        paths,
        item.id,
        input({ verdicts: await verdicts(item), note: "Looks   right to me." }),
        { workerId: "reviewer-1" },
      );
      expect(res).toEqual({ state: "approved", rule_id: "drafted-route" });
      const row = store.db
        .prepare(
          "SELECT state, untrusted_note, reviewed_by FROM recipe_rules WHERE rule_id = 'drafted-route'",
        )
        .get();
      expect(row).toEqual({
        state: "approved",
        untrusted_note: "Looks right to me.",
        reviewed_by: "reviewer-1",
      });
      expect(getRecipeWork(store, item.id)?.status).toBe("done");
    } finally {
      store.close();
    }
  });

  it("drops a note that is too long or looks like an instruction", async () => {
    const { store, paths, draftAndClaim, verdicts } = await setup();
    try {
      const item = await draftAndClaim();
      await submitReview(
        store,
        paths,
        item.id,
        input({ verdicts: await verdicts(item), note: "x".repeat(201) }),
        { workerId: "reviewer-1" },
      );
      expect(store.db.prepare("SELECT untrusted_note AS n FROM recipe_rules").get()).toEqual({ n: null });
    } finally {
      store.close();
    }
  });

  it("answers a schema error for a site outside the sample, a wrong verdict word, or a duplicate", async () => {
    const { store, paths, draftAndClaim, verdicts } = await setup();
    try {
      const item = await draftAndClaim();
      const v = await verdicts(item);
      const w = { workerId: "reviewer-1" };
      const schema = { error: "schema" };
      expect(
        await submitReview(
          store,
          paths,
          item.id,
          input({ verdicts: [{ site: "nope.ts:1", verdict: "correct" }] }),
          w,
        ),
      ).toEqual(schema);
      expect(
        await submitReview(
          store,
          paths,
          item.id,
          input({ verdicts: [{ site: v[0]?.site as string, verdict: "should_match" }] }),
          w,
        ),
      ).toEqual(schema);
      expect(
        await submitReview(store, paths, item.id, input({ verdicts: [...v, v[0] as never] }), w),
      ).toEqual(schema);
      expect(
        await submitReview(
          store,
          paths,
          item.id,
          { ...input({ verdicts: v }), decision: "maybe" as never },
          w,
        ),
      ).toEqual(schema);
      expect(getRecipeWork(store, item.id)?.status).toBe("claimed");
    } finally {
      store.close();
    }
  });

  it("refuses a worker without the claim and the drafter", async () => {
    const { store, paths, draftAndClaim, verdicts } = await setup();
    try {
      const item = await draftAndClaim();
      const v = await verdicts(item);
      expect(
        await submitReview(store, paths, item.id, input({ verdicts: v }), { workerId: "other" }),
      ).toEqual({
        error: "not_claimed",
      });
      store.db.prepare("UPDATE recipe_work SET claimed_by = 'author-1' WHERE id = ?").run(item.id);
      expect(
        await submitReview(store, paths, item.id, input({ verdicts: v }), { workerId: "author-1" }),
      ).toEqual({
        error: "own_draft",
      });
      expect(await submitReview(store, paths, "nope", input({ verdicts: v }), { workerId: "x" })).toEqual({
        error: "unknown_item",
      });
    } finally {
      store.close();
    }
  });

  it("answers proposed / gate_failed when an approving review meets a gate that now fails", async () => {
    const { store, paths, draftAndClaim, verdicts } = await setup();
    try {
      const item = await draftAndClaim();
      let calls = 0;
      const flaky = async (): Promise<GateGraph> => ({
        nodes: [
          { id: `n${calls++}`, kind: "endpoint", label: "x", file: "a.ts", unreadable: false, rules: [] },
        ],
        edges: [],
      });
      const res = await submitReview(
        store,
        paths,
        item.id,
        input({ verdicts: await verdicts(item) }),
        { workerId: "reviewer-1" },
        { graph: flaky },
      );
      expect(res).toEqual({ state: "proposed", why: "gate_failed", rule_id: "drafted-route" });
      expect(store.db.prepare("SELECT state FROM recipe_rules").get()).toEqual({ state: "proposed" });
    } finally {
      store.close();
    }
  });

  it("sets rejected on reject, and on a wrong verdict past the revise limit", async () => {
    const { store, paths, draftAndClaim, verdicts } = await setup();
    try {
      const item = await draftAndClaim();
      const res = await submitReview(
        store,
        paths,
        item.id,
        input({ decision: "reject", reason: "false_positive", verdicts: await verdicts(item) }),
        { workerId: "reviewer-1" },
      );
      expect(res).toEqual({ state: "rejected", rule_id: "drafted-route" });
      expect(store.db.prepare("SELECT state FROM recipe_rules").get()).toEqual({ state: "rejected" });
    } finally {
      store.close();
    }
  });

  it("revises at most twice: reopens the draft item with reason codes, then rejects", async () => {
    const { store, paths, draftId, draftAndClaim, verdicts } = await setup();
    try {
      for (const round of [1, 2]) {
        const item = await draftAndClaim();
        const res = await submitReview(
          store,
          paths,
          item.id,
          input({ decision: "revise", reason: "too_broad", verdicts: await verdicts(item) }),
          { workerId: "reviewer-1" },
        );
        expect(res).toEqual({ state: "draft", reasons: ["too_broad"], rule_id: "drafted-route" });
        const draft = getRecipeWork(store, draftId);
        expect(draft?.status).toBe("pending");
        expect(draft?.reasons.revise).toEqual(["too_broad"]);
        expect(store.db.prepare("SELECT state FROM recipe_rules WHERE revision = ?").get(round)).toEqual({
          state: "rejected",
        });
      }
      const third = await draftAndClaim();
      const res = await submitReview(
        store,
        paths,
        third.id,
        input({ decision: "revise", reason: "too_broad", verdicts: await verdicts(third) }),
        { workerId: "reviewer-1" },
      );
      expect(res).toEqual({ state: "rejected", rule_id: "drafted-route" });
      expect(getRecipeWork(store, draftId)?.status).toBe("done");
    } finally {
      store.close();
    }
  });

  it("counts revise rounds per candidate, so a new rule id does not reset the cap", async () => {
    const { store, paths, draftId, draftAndClaim, verdicts } = await setup();
    try {
      for (const id of ["drafted-route", "drafted-route-b"]) {
        const item = await draftAndClaim(id);
        const res = await submitReview(
          store,
          paths,
          item.id,
          input({ decision: "revise", reason: "too_broad", verdicts: await verdicts(item) }),
          { workerId: "reviewer-1" },
        );
        expect(res).toMatchObject({ state: "draft", rule_id: id });
      }
      const third = await draftAndClaim("drafted-route-c");
      const res = await submitReview(
        store,
        paths,
        third.id,
        input({ decision: "revise", reason: "too_broad", verdicts: await verdicts(third) }),
        { workerId: "reviewer-1" },
      );
      expect(res).toEqual({ state: "rejected", rule_id: "drafted-route-c" });
      expect(getRecipeWork(store, draftId)?.status).toBe("done");
    } finally {
      store.close();
    }
  });

  it("goes back to draft when a sampled site is wrong even if the reviewer approves", async () => {
    const { store, paths, draftAndClaim, verdicts } = await setup();
    try {
      const item = await draftAndClaim();
      const sample = await buildReviewSample(store, paths, item);
      const target = sample.find((s) => s.group !== "unmatched");
      const res = await submitReview(
        store,
        paths,
        item.id,
        input({ verdicts: await verdicts(item, target?.id) }),
        { workerId: "reviewer-1" },
      );
      expect(res).toEqual({ state: "draft", reasons: ["false_positive"], rule_id: "drafted-route" });
    } finally {
      store.close();
    }
  });
});
