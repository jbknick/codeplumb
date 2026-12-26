import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChangeSet, RadiusEntry } from "@codeplumb/protocol";
import { describe, expect, it } from "vitest";
import { changeSet, REPO } from "./cacheTestkit.js";
import {
  type ChangesAnswer,
  type ChangesInput,
  changesFor,
  cleanChanges,
  type ResolvedTarget,
  targetKind,
} from "./changes.js";
import { collisions } from "./collisions.js";
import { visibleCollisions } from "./visible.js";

const sym = (path: string, name: string) => `sym:${REPO}:${path}#${name}`;
const file = (path: string) => `file:${REPO}:${path}`;
const radius = (id: string, tier: RadiusEntry["tier"], via_hub = false): RadiusEntry => ({
  id,
  hop: tier === "direct" ? 1 : tier === "potential" ? 2 : 4,
  tier,
  via_hub,
});

/** A change set by number that changes `nodes` and has `rad` as its radius, on its own head branch `feat/change-<n>`. */
const cs = (n: number, nodes: string[], rad: RadiusEntry[] = [], patch: Partial<ChangeSet> = {}) =>
  changeSet(n, { nodes, radius: rad, ...patch });

const SLUG = "src/slug.ts";
const SLUG_FILE = file(SLUG);
const SLUGIFY = sym(SLUG, "slugify");
const SLUG_VERSION = sym(SLUG, "SLUG_VERSION");
const OTHER_IN_SLUG = sym(SLUG, "other");

/** `slug.ts` as the local index holds it: the file and three symbols. */
const slugFile: ResolvedTarget = {
  id: SLUG_FILE,
  path: SLUG,
  symbols: [SLUGIFY, SLUG_VERSION, OTHER_IN_SLUG],
};
const resolver = (target: string): ResolvedTarget | null => {
  if (target === SLUG || target === "./src/slug.ts") return slugFile;
  if (target === SLUGIFY || target === `${SLUG}:3`) return { id: SLUGIFY, path: SLUG, symbols: [] };
  if (target === SLUG_FILE) return { ...slugFile };
  return null;
};

const input = (sets: ChangeSet[], extra: Partial<ChangesInput> = {}): ChangesInput => ({
  sets,
  ownRef: "feat/mine",
  baseBranch: "main",
  resolve: resolver,
  ...extra,
});
const answer = (i: ChangesInput): ChangesAnswer => {
  const r = changesFor(i);
  if ("error" in r) throw new Error(`unexpected ${r.error}`);
  return r;
};
const touches = (a: ChangesAnswer) => a.changes.map((c) => [c.ref, c.touches, c.tier]);

describe("targetKind", () => {
  it("tells the five kinds of target apart", () => {
    expect(targetKind(undefined)).toBe("own");
    expect(targetKind("  ")).toBe("own");
    expect(targetKind("pr:138")).toBe("pr");
    expect(targetKind(SLUGIFY)).toBe("node");
    expect(targetKind(SLUG_FILE)).toBe("node");
    expect(targetKind("route:web:.:/posts")).toBe("node");
    expect(targetKind("src/slug.ts:12")).toBe("path_line");
    expect(targetKind("src/slug.ts")).toBe("path");
  });
});

describe("a path target", () => {
  const sets = [
    cs(1, [SLUG_FILE, SLUGIFY]),
    cs(2, [OTHER_IN_SLUG]),
    cs(3, [file("src/a.ts")], [radius(SLUG_VERSION, "direct")]),
    cs(4, [file("src/b.ts")], [radius(SLUG_FILE, "reachable"), radius(OTHER_IN_SLUG, "potential")]),
    cs(5, [file("src/elsewhere.ts")]),
  ];

  it("lists node and radius touches only, never file", () => {
    const a = answer(input(sets, { target: SLUG }));
    expect(touches(a)).toEqual([
      ["feat/change-1", "node", undefined],
      ["feat/change-2", "node", undefined],
      ["feat/change-3", "radius", "direct"],
      ["feat/change-4", "radius", "potential"],
    ]);
    expect(a.target).toBe(SLUG);
    expect(a.changes_total).toBe(4);
    expect(a.changes.some((c) => c.touches === "file")).toBe(false);
  });

  it("counts a change set that changes only a symbol of the file as touching the node", () => {
    const a = answer(input([cs(2, [OTHER_IN_SLUG])], { target: SLUG }));
    expect(touches(a)).toEqual([["feat/change-2", "node", undefined]]);
  });

  it("looks at no more than 200 symbols of the file", () => {
    const many = Array.from({ length: 205 }, (_, i) => sym(SLUG, `s${i}`));
    const big: ResolvedTarget = { id: SLUG_FILE, path: SLUG, symbols: many };
    const sets2 = [cs(1, [many[199] as string]), cs(2, [many[200] as string])];
    const a = answer(input(sets2, { target: SLUG, resolve: () => big }));
    expect(a.changes.map((c) => c.ref)).toEqual(["feat/change-1"]);
  });

  it("lists collisions among the listed change sets only", () => {
    const a = answer(input(sets, { target: SLUG }));
    expect(a.collisions).toEqual(
      collisions([sets[0] as ChangeSet, sets[1] as ChangeSet, sets[2] as ChangeSet, sets[3] as ChangeSet]),
    );
    expect(a.collisions_total).toBe(a.collisions.length);
  });

  it("is not found when the index cannot place the target", () => {
    expect(changesFor(input(sets, { target: "src/none.ts:9" }))).toEqual({
      error: "not_found",
      target: "src/none.ts:9",
    });
  });
});

describe("a node id or path:line target", () => {
  const sets = [
    cs(1, [SLUGIFY]), // the node itself
    cs(2, [OTHER_IN_SLUG]), // the same file
    cs(3, [file("src/a.ts")], [radius(SLUGIFY, "potential")]), // in its radius
    cs(4, [SLUG_FILE, SLUGIFY], [radius(SLUGIFY, "direct")]), // node wins over radius
    cs(5, [SLUG_FILE], [radius(SLUGIFY, "reachable")]), // file wins over radius
    cs(6, [file("src/elsewhere.ts")]),
  ];

  it("gives node, file and radius, the strongest winning, ordered node then file then radius then id", () => {
    for (const target of [SLUGIFY, `${SLUG}:3`]) {
      const a = answer(input(sets, { target }));
      expect(touches(a)).toEqual([
        ["feat/change-1", "node", undefined],
        ["feat/change-4", "node", undefined],
        ["feat/change-2", "file", undefined],
        ["feat/change-5", "file", undefined],
        ["feat/change-3", "radius", "potential"],
      ]);
    }
  });

  it("treats a file id as a node: file is the same file, node is the file itself", () => {
    const a = answer(input(sets, { target: SLUG_FILE }));
    expect(touches(a)).toEqual([
      ["feat/change-4", "node", undefined],
      ["feat/change-5", "node", undefined],
      ["feat/change-1", "file", undefined],
      ["feat/change-2", "file", undefined],
    ]);
  });

  it("takes the strongest tier of several radius entries", () => {
    const a = answer(
      input([cs(1, [file("src/a.ts")], [radius(SLUGIFY, "reachable"), radius(SLUGIFY, "direct")])], {
        target: SLUGIFY,
      }),
    );
    expect(touches(a)).toEqual([["feat/change-1", "radius", "direct"]]);
  });
});

describe("filters", () => {
  const heads = (sets: ChangeSet[], extra: Partial<ChangesInput> = {}) =>
    answer(input(sets, { target: SLUG, ...extra })).changes.map((c) => c.ref);

  it("lists in_review and in_progress sets", () => {
    expect(
      heads([cs(1, [SLUGIFY], [], { state: "in_review" }), cs(2, [SLUGIFY], [], { state: "in_progress" })]),
    ).toEqual(["feat/change-1", "feat/change-2"]);
  });

  it("leaves out merged and proposed sets", () => {
    expect(
      heads([
        cs(1, [SLUGIFY], [], { state: "merged" }),
        cs(2, [SLUGIFY], [], { state: "proposed" }),
        cs(3, [SLUGIFY]),
      ]),
    ).toEqual(["feat/change-3"]);
  });

  it("leaves out another base branch, and filters by none when the base is null", () => {
    const sets = [cs(1, [SLUGIFY]), cs(2, [SLUGIFY], [], { base_branch: "release" })];
    expect(heads(sets)).toEqual(["feat/change-1"]);
    expect(heads(sets, { baseBranch: null })).toEqual(["feat/change-1", "feat/change-2"]);
  });

  it("leaves out the caller's own branch", () => {
    const sets = [cs(1, [SLUGIFY], [], { head_ref: "feat/mine" }), cs(2, [SLUGIFY])];
    expect(heads(sets)).toEqual(["feat/change-2"]);
    expect(heads(sets, { ownRef: null })).toEqual(["feat/mine", "feat/change-2"]);
  });
});

describe("a pr: target", () => {
  // 1 is the target; 2 collides directly, 3 potentially (a node of 1 is in its radius), 4 not at all.
  const a = cs(1, [SLUGIFY], [], { pr: 1, head_ref: "feat/one" });
  const b = cs(2, [SLUGIFY, SLUG_FILE]);
  const c = cs(3, [file("src/c.ts")], [radius(SLUGIFY, "direct")]);
  const d = cs(4, [file("src/d.ts")]);
  const sets = [a, b, c, d];

  it("lists the other change sets that collide, node for direct and radius otherwise, with the collision's tier", () => {
    const r = answer(input(sets, { target: "pr:1" }));
    expect(r.target).toBe("pr:1");
    expect(touches(r)).toEqual([
      ["feat/change-2", "node", "direct"],
      ["feat/change-3", "radius", "potential"],
    ]);
    // 1-2 direct, 1-3 potential, and the two listed sets collide with each other too (2 changes what 3 reaches).
    expect(r.collisions.map((x) => x.tier)).toEqual(["direct", "potential", "potential"]);
    expect(r.changes_total).toBe(2);
    expect(r.collisions_total).toBe(3);
  });

  it("answers wherever the caller is checked out, and does not drop the caller's own branch", () => {
    const mine = cs(5, [SLUGIFY], [], { head_ref: "feat/mine" });
    const r = answer(input([...sets, mine], { target: "pr:1", ownRef: "feat/mine" }));
    expect(r.changes.map((x) => x.ref)).toEqual(["feat/change-2", "feat/mine", "feat/change-3"]);
    expect(
      answer(input([...sets, mine], { target: "pr:1", ownRef: "feat/one", baseBranch: null })).changes_total,
    ).toBe(3);
  });

  it("uses the pull request's own base branch, not the caller's", () => {
    const release = cs(1, [SLUGIFY], [], { pr: 1, head_ref: "feat/one", base_branch: "release" });
    const onRelease = cs(2, [SLUGIFY], [], { base_branch: "release" });
    const onMain = cs(3, [SLUGIFY]);
    const r = answer(input([release, onRelease, onMain], { target: "pr:1", baseBranch: "main" }));
    expect(r.changes.map((x) => x.ref)).toEqual(["feat/change-2"]);
  });

  it("counts the node entries as the direct collisions", () => {
    const r = answer(input(sets, { target: "pr:1" }));
    expect(r.changes.filter((x) => x.touches === "node").length).toBe(
      r.collisions.filter((x) => x.tier === "direct").length,
    );
  });

  it("lists a collision among the other sets too", () => {
    const e = cs(6, [SLUGIFY]);
    const r = answer(input([a, b, e], { target: "pr:1" }));
    expect(r.collisions.map((x) => [x.a, x.b])).toEqual(collisions([a, b, e]).map((x) => [x.a, x.b]));
    expect(r.collisions.length).toBe(3);
    expect(r.collisions_total).toBe(3);
  });

  it("is no_open_change for an unknown pull request, a closed one and a bad number", () => {
    expect(changesFor(input(sets, { target: "pr:999" }))).toEqual({
      error: "no_open_change",
      target: "pr:999",
    });
    const merged = cs(1, [SLUGIFY], [], { pr: 1, state: "merged" });
    expect(changesFor(input([merged, b], { target: "pr:1" }))).toEqual({
      error: "no_open_change",
      target: "pr:1",
    });
    const progress = cs(1, [SLUGIFY], [], { pr: 1, state: "in_progress" });
    expect(changesFor(input([progress, b], { target: "pr:1" }))).toEqual({
      error: "no_open_change",
      target: "pr:1",
    });
    expect(changesFor(input(sets, { target: "pr:abc" }))).toEqual({
      error: "no_open_change",
      target: "pr:abc",
    });
  });

  it("leaves a merged and a proposed set out of the answer", () => {
    const merged = cs(7, [SLUGIFY], [], { state: "merged" });
    const proposed = cs(8, [SLUGIFY], [], { state: "proposed" });
    const r = answer(input([...sets, merged, proposed], { target: "pr:1" }));
    expect(r.changes.map((x) => x.ref)).toEqual(["feat/change-2", "feat/change-3"]);
  });
});

describe("no target: the current branch's change set", () => {
  const mine = cs(1, [SLUGIFY], [], { head_ref: "feat/mine", pr: 1 });
  const other = cs(2, [SLUGIFY]);

  it("answers as pr:<n> of that change set does", () => {
    const own = answer(input([mine, other]));
    const byPr = answer(input([mine, other], { target: "pr:1" }));
    expect(own.target).toBeNull();
    expect({ ...own, target: "pr:1" }).toEqual(byPr);
    expect(touches(own)).toEqual([["feat/change-2", "node", "direct"]]);
  });

  it("answers for the pull request when a branch change set has the same head", () => {
    const branch = changeSet(9, {
      id: `cs:branch:${REPO}:feat/mine`,
      source: "branch",
      ref: "feat/mine",
      head_ref: "feat/mine",
      nodes: [OTHER_IN_SLUG],
      pr: undefined,
    });
    delete (branch as { pr?: number }).pr;
    const r = answer(input([branch, mine, other]));
    expect(touches(r)).toEqual([["feat/change-2", "node", "direct"]]);
  });

  it("is empty when the cache holds no change set for the branch", () => {
    expect(changesFor(input([other]))).toEqual({
      target: null,
      changes: [],
      collisions: [],
      changes_total: 0,
      collisions_total: 0,
      cross_repo: [],
    });
    expect(changesFor(input([other, mine], { ownRef: null }))).toMatchObject({ changes_total: 0 });
  });

  it("is empty when the branch's change set is merged", () => {
    expect(changesFor(input([{ ...mine, state: "merged" }, other]))).toMatchObject({ changes_total: 0 });
  });

  it("does not list the caller's own session", () => {
    const session = changeSet(3, {
      id: `cs:session:${REPO}:abcdef012345`,
      source: "session",
      ref: "abcdef012345",
      head_ref: "feat/mine",
      nodes: [SLUGIFY],
    });
    const r = answer(input([mine, session, other]));
    expect(r.changes.map((x) => x.id)).toEqual([other.id]);
  });
});

describe("sessions", () => {
  /** Another person's agent session: open work not pushed yet, on a head of its own or the caller's. */
  const session = (n: number, nodes: string[], patch: Partial<ChangeSet> = {}) =>
    changeSet(n, {
      id: `cs:session:${REPO}:abcdef01234${n}`,
      source: "session",
      state: "in_progress",
      ref: `abcdef01234${n}`,
      head_ref: `feat/session-${n}`,
      owner: "colleague",
      nodes,
      radius: [],
      ...patch,
    });
  const noPr = (cs: ChangeSet): ChangeSet => {
    const { pr: _pr, ...rest } = cs;
    return rest as ChangeSet;
  };

  it("lists another person's session in a path answer with its source and state", () => {
    const a = answer(input([noPr(session(1, [OTHER_IN_SLUG]))], { target: SLUG }));
    expect(a.changes).toEqual([
      {
        id: `cs:session:${REPO}:abcdef012341`,
        source: "session",
        state: "in_progress",
        owner: "colleague",
        ref: "feat/session-1",
        touches: "node",
      },
    ]);
  });

  it("counts a session that collides directly with a pull request as a node entry of the pr: answer", () => {
    const pr = cs(1, [SLUGIFY], [], { pr: 1, head_ref: "feat/one" });
    const r = answer(input([pr, noPr(session(2, [SLUGIFY]))], { target: "pr:1" }));
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]).toMatchObject({
      source: "session",
      state: "in_progress",
      touches: "node",
      tier: "direct",
    });
  });

  it("lists a colleague's session on the caller's own head in the no-target answer", () => {
    const mine = cs(1, [SLUGIFY], [], { head_ref: "feat/mine", pr: 1 });
    const ownSession = noPr(session(2, [SLUGIFY], { head_ref: "feat/mine", owner: mine.owner }));
    const theirs = noPr(session(3, [SLUGIFY], { head_ref: "feat/mine", owner: "colleague" }));
    const r = answer(input([mine, ownSession, theirs]));
    // The owner's own session on this head is part of the same work; the colleague's is not.
    expect(r.changes.map((c) => [c.id, c.touches, c.tier])).toEqual([[theirs.id, "node", "direct"]]);
    expect({ ...r, target: "pr:1" }).toEqual(answer(input([mine, ownSession, theirs], { target: "pr:1" })));
  });
});

describe("ordering", () => {
  it("sorts node, then file, then radius, then by id", () => {
    const sets = [
      cs(9, [file("src/a.ts")], [radius(SLUGIFY, "potential")]),
      cs(7, [OTHER_IN_SLUG]),
      cs(3, [SLUGIFY]),
      cs(8, [OTHER_IN_SLUG]),
      cs(2, [file("src/a.ts")], [radius(SLUGIFY, "direct")]),
      cs(1, [SLUGIFY]),
    ];
    const a = answer(input(sets, { target: SLUGIFY }));
    expect(a.changes.map((c) => [c.touches, c.id.slice(-1)])).toEqual([
      ["node", "1"],
      ["node", "3"],
      ["file", "7"],
      ["file", "8"],
      ["radius", "2"],
      ["radius", "9"],
    ]);
  });

  it("does not depend on the order of the input", () => {
    const sets = [cs(1, [SLUGIFY]), cs(2, [SLUG_FILE]), cs(3, [SLUGIFY])];
    expect(changesFor(input([...sets].reverse(), { target: SLUG }))).toEqual(
      changesFor(input(sets, { target: SLUG })),
    );
  });
});

describe("cleanChanges", () => {
  it("strips controls and backticks from text a server supplied and cuts owner and branch to 60 characters", () => {
    const r = cleanChanges({
      target: "pr:1",
      changes: [
        {
          id: "cs:pr:acme/storefront#1",
          source: "pr" as const,
          state: "in_review" as const,
          owner: "ev\u001b[31mil`\nowner",
          ref: `feat/${"x".repeat(100)}`,
          touches: "node" as const,
        },
      ],
      collisions: [],
      changes_total: 1,
      collisions_total: 0,
      cross_repo: [],
    });
    expect(r.changes[0]?.owner).not.toContain("`");
    expect(r.changes[0]?.owner).not.toContain("\n");
    expect(r.changes[0]?.owner).not.toContain("\u001b");
    expect([...(r.changes[0]?.ref ?? "")].length).toBe(60);
    expect(r.changes[0]?.id).toBe("cs:pr:acme/storefront#1");
  });

  it("keeps an id long enough to match its collisions", () => {
    const id = `sym:${REPO}:${"deep/".repeat(20)}file.ts#name`;
    const r = cleanChanges({
      target: null,
      changes: [],
      collisions: [
        { a: "cs:pr:a/b#1", b: "cs:pr:a/b#2", tier: "direct" as const, nodes: [id], nodes_total: 1 },
      ],
      changes_total: 0,
      collisions_total: 1,
      cross_repo: [],
    });
    expect((r as ChangesAnswer).collisions[0]?.nodes).toEqual([id]);
  });

  it("cleans the text of a cross-repo line", () => {
    const r = cleanChanges({
      target: null,
      changes: [],
      collisions: [],
      changes_total: 0,
      collisions_total: 0,
      cross_repo: [
        {
          role: "calls" as const,
          method: "GET",
          path: "/users/\u001b[31m{}\u202e`x",
          possible: false,
          repo: "acme/we`b\n",
          main: true,
          prs: [7],
        },
      ],
    });
    const line = (r as ChangesAnswer).cross_repo[0];
    for (const bad of ["\u001b", "\u202e", "`", "\n"]) {
      expect(line?.path).not.toContain(bad);
      expect(line?.repo).not.toContain(bad);
    }
  });
});

describe("over the Team layer fixture", () => {
  const sets = JSON.parse(
    readFileSync(join(import.meta.dirname, "../../../../fixtures/team-changesets/change-sets.json"), "utf8"),
  ) as ChangeSet[];
  const R = "fixture/pnpm-turbo";
  const slug = `file:${R}:packages/utils/src/slug.ts`;
  const resolve = (t: string): ResolvedTarget | null =>
    t === "packages/utils/src/slug.ts"
      ? {
          id: slug,
          path: t,
          symbols: [
            `sym:${R}:packages/utils/src/slug.ts#slugify`,
            `sym:${R}:packages/utils/src/slug.ts#SLUG_VERSION`,
          ],
        }
      : null;

  it("slug.ts: the three slug changes by node, three direct collisions, two of one person", () => {
    const a = answer({
      sets,
      ownRef: "main",
      baseBranch: "main",
      resolve,
      target: "packages/utils/src/slug.ts",
    });
    expect(touches(a)).toEqual([
      ["feat/slug-docs", "node", undefined],
      ["feat/slug-cache", "node", undefined],
      ["feat/slug-rename", "node", undefined],
    ]);
    expect(a.collisions.map((c) => c.tier)).toEqual(["direct", "direct", "direct"]);
    // ana's slug-docs and slug-cache are one person's; the pairs with sam's slug-rename are not.
    expect(a.collisions.map((c) => c.own)).toEqual([true, undefined, undefined]);
  });

  it("pr:138: slug-docs and the rename by node (direct) and the queries change by radius (potential)", () => {
    const a = answer({ sets, ownRef: "main", baseBranch: "main", resolve, target: "pr:138" });
    expect(touches(a)).toEqual([
      ["feat/slug-docs", "node", "direct"],
      ["feat/slug-rename", "node", "direct"],
      ["feat/queries", "radius", "potential"],
    ]);
    // The collisions among pr:138 and the changes listed: ana's slug-docs and queries are hers, sam's rename is not.
    const short = (id: string) => id.split(/[:#]/).pop();
    expect(a.collisions.map((c) => [short(c.a), short(c.b), c.tier, c.own])).toEqual([
      ["feat/slug-docs", "138", "direct", true],
      ["feat/slug-docs", "142", "direct", undefined],
      ["138", "142", "direct", undefined],
      ["138", "145", "potential", true],
    ]);
  });
});

describe("visibleCollisions", () => {
  const found = collisions([
    cs(1, [SLUGIFY]),
    cs(2, [SLUGIFY]),
    cs(3, [file("src/a.ts")], [radius(SLUGIFY, "potential")]),
  ]);

  it("returns the input itself with no feature list or with deep_collisions", () => {
    expect(visibleCollisions(found, undefined)).toBe(found);
    expect(visibleCollisions(found, new Set(["deep_collisions", "owners"]))).toBe(found);
  });

  it("keeps only direct collisions, without landing advice, when deep_collisions is off", () => {
    expect(found.some((c) => c.tier !== "direct")).toBe(true);
    for (const features of [new Set<string>(), new Set(["owners"])]) {
      const shown = visibleCollisions(found, features);
      expect(shown.map((c) => c.tier)).toEqual(["direct"]);
      expect(shown[0]).not.toHaveProperty("land_first");
      expect(shown[0]).not.toHaveProperty("land_first_reason");
    }
    expect(found[0]).toHaveProperty("land_first");
  });
});
