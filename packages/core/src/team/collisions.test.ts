import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChangeSet, RadiusEntry } from "@codeplumb/protocol";
import { describe, expect, it } from "vitest";
import { changeSet, REPO } from "./cacheTestkit.js";
import { collide, collisions, landFirst } from "./collisions.js";

const node = (name: string) => `sym:${REPO}:src/${name}.ts#${name}`;
const entry = (name: string, tier: RadiusEntry["tier"], via_hub = false, hop?: number): RadiusEntry => ({
  id: node(name),
  hop: hop ?? (tier === "direct" ? 1 : tier === "potential" ? 2 : 4),
  tier,
  via_hub,
});

/**
 * A change set by number: it changes `nodes` (names), has the given radius, its own head branch and its own owner
 * (`dev-<n>`), so two of them are not one person's unless `patch.owner` says so.
 */
const cs = (n: number, nodes: string[], radius: RadiusEntry[] = [], patch: Partial<ChangeSet> = {}) =>
  changeSet(n, { nodes: nodes.map(node), radius, owner: `dev-${n}`, ...patch });

describe("which pairs are compared", () => {
  it("skips two change sets on different base branches", () => {
    const a = cs(1, ["x"]);
    const b = cs(2, ["x"], [], { base_branch: "release" });
    expect(collide(a, b)).toBeNull();
    expect(collide(a, cs(2, ["x"]))).not.toBeNull();
  });

  it("skips two change sets of different repos", () => {
    expect(collide(cs(1, ["x"]), cs(2, ["x"], [], { repo: "other/repo" }))).toBeNull();
  });

  it("skips a pair when either is merged or proposed", () => {
    for (const state of ["merged", "proposed"] as const) {
      expect(collide(cs(1, ["x"], [], { state }), cs(2, ["x"]))).toBeNull();
      expect(collide(cs(1, ["x"]), cs(2, ["x"], [], { state }))).toBeNull();
    }
    for (const state of ["in_progress", "in_review"] as const)
      expect(collide(cs(1, ["x"], [], { state }), cs(2, ["x"]))).not.toBeNull();
  });

  it("skips a pull request and the branch of the same head, whose refs differ", () => {
    const pr = cs(1, ["x"], [], { head_ref: "feat/same" });
    const branch = cs(2, ["x"], [], {
      id: `cs:branch:${REPO}:feat/same`,
      source: "branch",
      ref: "feat/same",
      head_ref: "feat/same",
    });
    expect(collide(pr, branch)).toBeNull();
    expect(collisions([pr, branch])).toEqual([]);
  });

  it("compares two change sets that both have an empty head_ref", () => {
    expect(collide(cs(1, ["x"], [], { head_ref: "" }), cs(2, ["x"], [], { head_ref: "" }))).not.toBeNull();
  });

  it("compares a session change set like any open one, whatever its source", () => {
    const session = (n: number, nodes: string[], patch: Partial<ChangeSet> = {}) =>
      cs(n, nodes, [], {
        id: `cs:session:${REPO}:00000000000${n}`,
        source: "session",
        state: "in_progress",
        ref: `00000000000${n}`,
        head_ref: "",
        ...patch,
      });
    const first = session(1, ["x"]);
    expect(collide(first, cs(2, ["x"]))).toMatchObject({ tier: "direct" });
    expect(collide(first, session(2, ["x"]))).toMatchObject({ tier: "direct" }); // two sessions, both detached
    expect(collide(first, cs(2, ["y"], [entry("x", "potential")]))).toMatchObject({ tier: "potential" });
    expect(collisions([first, cs(2, ["x"])])).toHaveLength(1);
  });

  describe("a session on the same head", () => {
    const sess = (n: number, owner: string, head: string, patch: Partial<ChangeSet> = {}) =>
      cs(n, ["x"], [], {
        id: `cs:session:${REPO}:00000000000${n}`,
        source: "session",
        state: "in_progress",
        ref: `00000000000${n}`,
        head_ref: head,
        owner,
        ...patch,
      });

    it("compares two owners' sessions on main", () => {
      expect(collide(sess(1, "ana", "main"), sess(2, "ben", "main"))).toMatchObject({ tier: "direct" });
    });

    it("compares a session with another person's pull request on the same head", () => {
      const pr = cs(3, ["x"], [], { head_ref: "feat/theirs", owner: "ben" });
      expect(collide(sess(1, "ana", "feat/theirs"), pr)).toMatchObject({ tier: "direct" });
      expect(collisions([sess(1, "ana", "feat/theirs"), pr])).toHaveLength(1);
    });

    it("skips a session and its own owner's pull request or branch on the same head, without case", () => {
      const pr = cs(3, ["x"], [], { head_ref: "feat/mine", owner: "Ana" });
      expect(collide(sess(1, "ana", "feat/mine"), pr)).toBeNull();
      expect(collide(pr, sess(1, "ANA", "feat/mine"))).toBeNull();
      expect(collisions([sess(1, "ana", "feat/mine"), pr])).toEqual([]);
    });

    it("skips two sessions of one owner on one head (one work tree, one change) and compares them elsewhere", () => {
      expect(collide(sess(1, "ana", "main"), sess(2, "ana", "main"))).toBeNull();
      expect(collide(sess(1, "ana", "main"), sess(2, " ANA ", "main"))).toBeNull();
      expect(collide(sess(1, "ana", "main"), sess(2, "ana", "feat/y"))).toMatchObject({ own: true });
      expect(collide(sess(1, "ana", ""), sess(2, "ana", ""))).toMatchObject({ own: true });
    });
  });

  it("does not compare a change set with itself", () => {
    const a = cs(1, ["x"]);
    expect(collide(a, a)).toBeNull();
  });
});

describe("own: both change sets have one owner", () => {
  const owned = (n: number, owner: string, patch: Partial<ChangeSet> = {}) =>
    cs(n, ["x"], [], { owner, ...patch });

  it("(a) marks a pair of one owner own: true, at every tier", () => {
    expect(collide(owned(1, "ana"), owned(2, "ana"))).toMatchObject({ tier: "direct", own: true });
    const potential = collide(
      cs(1, ["y"], [entry("x", "potential")], { owner: "ana" }),
      cs(2, ["x"], [], { owner: "ana" }),
    );
    expect(potential).toMatchObject({ tier: "potential", own: true });
    const hub = collide(
      cs(1, ["y"], [entry("x", "potential", true)], { owner: "ana" }),
      cs(2, ["x"], [], { owner: "ana" }),
    );
    expect(hub).toMatchObject({ tier: "reachable", via_hub: true, own: true });
  });

  it("(b) leaves the key out for two owners: absent, not false", () => {
    const c = collide(owned(1, "ana"), owned(2, "sam"));
    expect(c).not.toBeNull();
    expect(c).not.toHaveProperty("own");
    expect(Object.keys(c as object)).toEqual([
      "a",
      "b",
      "tier",
      "nodes",
      "nodes_total",
      "land_first",
      "land_first_reason",
    ]);
  });

  it("(c) leaves the key out when both owners are empty, or one is", () => {
    expect(collide(owned(1, ""), owned(2, ""))).not.toHaveProperty("own");
    expect(collide(owned(1, "  "), owned(2, ""))).not.toHaveProperty("own");
    expect(collide(owned(1, "ana"), owned(2, ""))).not.toHaveProperty("own");
  });

  it("(d) compares the logins without case or edge spaces", () => {
    expect(collide(owned(1, "Alice"), owned(2, "alice "))).toMatchObject({ own: true });
    expect(collide(owned(1, " ALICE"), owned(2, "alice"))).toMatchObject({ own: true });
    expect(collide(owned(1, "alice"), owned(2, "alice-b"))).not.toHaveProperty("own");
  });

  it("(e) still reports a pair of one owner: nothing filters it, and the order is unchanged", () => {
    const sets = [owned(3, "ana"), owned(1, "sam"), owned(2, "ana")];
    const found = collisions(sets);
    expect(found.map((c) => [c.a.slice(-1), c.b.slice(-1), c.own])).toEqual([
      ["1", "2", undefined],
      ["1", "3", undefined],
      ["2", "3", true],
    ]);
    expect(collisions(sets, { only: `cs:pr:${REPO}#2` })).toHaveLength(2);
  });

  it("marks a pair of one owner on different heads, branch and pull request alike", () => {
    const branch = owned(2, "ana", {
      id: `cs:branch:${REPO}:feat/two`,
      source: "branch",
      ref: "feat/two",
      head_ref: "feat/two",
    });
    expect(collide(owned(1, "ana"), branch)).toMatchObject({ tier: "direct", own: true });
  });
});

describe("tiers", () => {
  it("is direct when both change the same node, and lists the shared nodes sorted", () => {
    const c = collide(cs(2, ["z", "x", "y"]), cs(1, ["y", "x", "w"]));
    expect(c).toEqual({
      a: `cs:pr:${REPO}#1`,
      b: `cs:pr:${REPO}#2`,
      tier: "direct",
      nodes: [node("x"), node("y")],
      nodes_total: 2,
      // Equal (empty) radii and equal times: the smaller id lands first.
      land_first: `cs:pr:${REPO}#1`,
      land_first_reason: "older",
    });
  });

  it("is direct even when the radius also holds evidence for a lower tier", () => {
    const c = collide(cs(1, ["x", "p"], [entry("q", "direct")]), cs(2, ["x", "q"], [entry("p", "direct")]));
    expect(c).toMatchObject({ tier: "direct", nodes: [node("x")], nodes_total: 1 });
  });

  it("is potential when a node one changed is a direct or potential entry in the other's radius, in each direction", () => {
    for (const tier of ["direct", "potential"] as const) {
      const radius = [entry("q", tier)];
      const forward = collide(cs(1, ["p"], radius), cs(2, ["q"]));
      const backward = collide(cs(1, ["q"]), cs(2, ["p"], radius));
      const expected = { tier: "potential", nodes: [node("q")], nodes_total: 1 };
      expect(forward).toMatchObject({ a: `cs:pr:${REPO}#1`, b: `cs:pr:${REPO}#2`, ...expected });
      expect(backward).toMatchObject({ a: `cs:pr:${REPO}#1`, b: `cs:pr:${REPO}#2`, ...expected });
      expect(forward).not.toHaveProperty("via_hub");
    }
  });

  it("is reachable when the entry is a distant one", () => {
    const c = collide(cs(1, ["p"], [entry("q", "reachable")]), cs(2, ["q"]));
    expect(c).toMatchObject({ tier: "reachable", nodes: [node("q")], nodes_total: 1 });
    expect(c).not.toHaveProperty("via_hub");
  });

  it("turns a potential entry through a hub into reachable, with via_hub", () => {
    const c = collide(cs(1, ["p"], [entry("q", "potential", true)]), cs(2, ["q"]));
    expect(c).toMatchObject({ tier: "reachable", nodes: [node("q")], nodes_total: 1, via_hub: true });
    const direct = collide(cs(1, ["p"], [entry("q", "direct", true)]), cs(2, ["q"]));
    expect(direct).toMatchObject({ tier: "reachable", via_hub: true });
  });

  it("keeps a reachable entry through a hub reachable", () => {
    const c = collide(cs(1, ["p"], [entry("q", "reachable", true)]), cs(2, ["q"]));
    expect(c).toMatchObject({ tier: "reachable", via_hub: true });
  });

  it("is never potential or direct when the only link goes through a hub", () => {
    const tiers = ["direct", "potential", "reachable"] as const;
    for (const tier of tiers) {
      const c = collide(cs(1, ["p"], [entry("q", tier, true)]), cs(2, ["q"]));
      expect(c?.tier).toBe("reachable");
      expect(c?.via_hub).toBe(true);
    }
  });

  it("takes the highest tier with evidence: a plain potential link beats a hub one, and via_hub is then absent", () => {
    const c = collide(
      cs(1, ["p", "r"], [entry("q", "potential", true), entry("s", "reachable")]),
      cs(2, ["q", "s"], [entry("r", "potential")]),
    );
    expect(c).toMatchObject({ tier: "potential", nodes: [node("r")], nodes_total: 1 });
    expect(c).not.toHaveProperty("via_hub");
  });

  it("sets via_hub only when every piece of evidence at the reported tier came through a hub", () => {
    const mixed = collide(
      cs(1, ["p"], [entry("q", "potential", true), entry("s", "reachable", false)]),
      cs(2, ["q", "s"]),
    );
    expect(mixed).toMatchObject({ tier: "reachable", nodes: [node("q"), node("s")], nodes_total: 2 });
    expect(mixed).not.toHaveProperty("via_hub");
    const hubOnly = collide(
      cs(1, ["p"], [entry("q", "potential", true), entry("s", "reachable", true)]),
      cs(2, ["q", "s"]),
    );
    expect(hubOnly).toMatchObject({ tier: "reachable", via_hub: true, nodes_total: 2 });
  });

  it("reads a node listed twice in a radius as its best entry", () => {
    const c = collide(
      cs(1, ["p"], [entry("q", "potential", true), entry("q", "potential", false, 3)]),
      cs(2, ["q"]),
    );
    expect(c).toMatchObject({ tier: "potential" });
    expect(c).not.toHaveProperty("via_hub");
  });

  it("is null when the change sets share nothing", () => {
    expect(collide(cs(1, ["p"], [entry("r", "direct")]), cs(2, ["q"]))).toBeNull();
  });
});

describe("nodes and pairs", () => {
  const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

  it("lists at most 5 nodes, sorted, and counts all in nodes_total", () => {
    const names = many("n", 8);
    const direct = collide(cs(1, [...names].reverse()), cs(2, names));
    expect(direct?.nodes).toEqual(names.slice(0, 5).map(node));
    expect(direct?.nodes_total).toBe(8);
    const potential = collide(
      cs(
        1,
        ["p"],
        names.map((n) => entry(n, "potential")),
      ),
      cs(2, [...names].reverse()),
    );
    expect(potential?.tier).toBe("potential");
    expect(potential?.nodes).toEqual(names.slice(0, 5).map(node));
    expect(potential?.nodes_total).toBe(8);
  });

  it("gives one pair with a < b whichever way the arguments and the evidence run", () => {
    const one = cs(1, ["p"], [entry("q", "potential")]);
    const two = cs(2, ["q"], [entry("p", "potential")]);
    const expected = collide(one, two);
    expect(expected).toMatchObject({ a: one.id, b: two.id, tier: "potential", nodes_total: 2 });
    expect(collide(two, one)).toEqual(expected);
    expect(collisions([two, one])).toEqual([expected]);
    expect(collisions([one, two])).toEqual([expected]);
  });

  it("reduces change sets with the same id to the copy with the smallest JSON, whatever the input order", () => {
    const one = cs(1, ["x"]);
    const copyA = cs(2, ["x"]);
    const copyB = cs(2, ["y"]);
    const kept = JSON.stringify(copyA) < JSON.stringify(copyB) ? copyA : copyB;
    const expected = collisions([one, kept]);
    expect(collisions([one, copyA, copyB])).toEqual(expected);
    expect(collisions([copyB, copyA, one])).toEqual(expected);
    expect(collisions([copyA, one, copyB])).toEqual(expected);
    expect(collisions([one, copyB, { ...copyB }]).length).toBe(collisions([one, copyB]).length);
  });

  it("never writes via_hub: false", () => {
    const all = collisions([
      cs(1, ["p"], [entry("q", "potential", true), entry("r", "potential"), entry("s", "reachable")]),
      cs(2, ["q"]),
      cs(3, ["r"]),
      cs(4, ["s"]),
      cs(5, ["p"]),
    ]);
    expect(all.length).toBeGreaterThan(3);
    for (const c of all) expect(c.via_hub).not.toBe(false);
  });
});

describe("collisions()", () => {
  const sets = [
    cs(1, ["a"], [entry("b", "potential")]), // potential with 2
    cs(2, ["b", "c"]), // potential with 1, direct with 3
    cs(3, ["c"], [entry("e", "reachable")]), // direct with 2, reachable with 4
    cs(4, ["e"]),
    cs(5, ["z"]), // collides with none
  ];

  it("is sorted by tier, then a, then b", () => {
    const found = collisions([...sets].reverse());
    expect(found.map((c) => [c.tier, c.a.split("#")[1], c.b.split("#")[1]])).toEqual([
      ["direct", "2", "3"],
      ["potential", "1", "2"],
      ["reachable", "3", "4"],
    ]);
  });

  it("is the same whatever the input order", () => {
    const expected = collisions(sets);
    expect(collisions([...sets].reverse())).toEqual(expected);
    expect(collisions([sets[2], sets[4], sets[0], sets[3], sets[1]] as ChangeSet[])).toEqual(expected);
  });

  it("with only, compares that change set with all the others and nothing else", () => {
    const only = collisions(sets, { only: sets[1]?.id });
    expect(only.map((c) => c.tier)).toEqual(["direct", "potential"]);
    expect(only.every((c) => c.a === sets[1]?.id || c.b === sets[1]?.id)).toBe(true);
    expect(collisions(sets, { only: sets[4]?.id })).toEqual([]);
    expect(collisions(sets, { only: "cs:pr:fixture/pnpm-turbo#999" })).toEqual([]);
  });

  it("is empty for no change sets and for one", () => {
    expect(collisions([])).toEqual([]);
    expect(collisions([sets[0] as ChangeSet])).toEqual([]);
  });

  it("does not change its input", () => {
    const copy = structuredClone(sets);
    collisions(sets);
    expect(sets).toEqual(copy);
  });
});

describe("landFirst", () => {
  const pad = (prefix: string, n: number): RadiusEntry[] =>
    Array.from({ length: n }, (_, i) => entry(`${prefix}${i}`, "direct"));

  it("(a) lands b first when only a's changed node is in b's radius", () => {
    const a = cs(1, ["x"]);
    const b = cs(2, ["y"], [entry("x", "potential")]);
    // a's changed node x is in b's radius: a uses b's change, so b is upstream and lands first.
    expect(landFirst(a, b, "potential")).toEqual({ land_first: b.id, land_first_reason: "upstream" });
  });

  it("(b) lands a first when only b's changed node is in a's radius", () => {
    const a = cs(1, ["x"], [entry("y", "direct")]);
    const b = cs(2, ["y"]);
    // b's changed node y is in a's radius: b uses a's change, so a is upstream and lands first.
    expect(landFirst(a, b, "potential")).toEqual({ land_first: a.id, land_first_reason: "upstream" });
  });

  it("(c) on a direct collision the change with fewer radius entries lands first", () => {
    const a = cs(1, ["x"], pad("p", 3));
    const b = cs(2, ["x"], pad("q", 10));
    expect(landFirst(a, b, "direct")).toEqual({ land_first: a.id, land_first_reason: "smaller_radius" });
    expect(landFirst(b, a, "direct")).toEqual({ land_first: a.id, land_first_reason: "smaller_radius" });
  });

  it("(c) a direct collision never gets upstream: a shared node counts as both, even with a cross-radius node", () => {
    // a changes x and y, b changes x; b's radius holds y, so only one direction holds, but x is shared.
    const a = cs(1, ["x", "y"], pad("p", 1));
    const b = cs(2, ["x"], [entry("y", "potential"), ...pad("q", 3)]);
    expect(landFirst(a, b, "direct")).toEqual({ land_first: a.id, land_first_reason: "smaller_radius" });
    const found = collide(a, b);
    expect(found).toMatchObject({ tier: "direct", land_first: a.id, land_first_reason: "smaller_radius" });
    // With equal sizes it falls to the date, then the id.
    const same = cs(3, ["x"], [entry("y", "potential")]);
    const twin = cs(1, ["x", "y"], pad("p", 1));
    expect(landFirst(twin, same, "direct").land_first_reason).toBe("older");
  });

  it("(c) also decides it when both changed nodes are in the other's radius", () => {
    const a = cs(1, ["x"], [entry("y", "direct"), ...pad("p", 4)]);
    const b = cs(2, ["y"], [entry("x", "direct")]);
    expect(landFirst(a, b, "potential")).toEqual({ land_first: b.id, land_first_reason: "smaller_radius" });
  });

  it("(d) on equal radius sizes the change created earlier lands first", () => {
    const a = cs(1, ["x"], pad("p", 2), { created_at: "2026-11-22T09:00:00.000Z" });
    const b = cs(2, ["x"], pad("q", 2), { created_at: "2026-11-21T09:00:00.000Z" });
    expect(landFirst(a, b, "direct")).toEqual({ land_first: b.id, land_first_reason: "older" });
    expect(landFirst(b, a, "direct")).toEqual({ land_first: b.id, land_first_reason: "older" });
  });

  it("(e) on equal times the smaller id lands first", () => {
    const a = cs(2, ["x"], pad("p", 2));
    const b = cs(1, ["x"], pad("q", 2));
    expect(landFirst(a, b, "direct")).toEqual({ land_first: b.id, land_first_reason: "older" });
    expect(landFirst(b, a, "direct")).toEqual({ land_first: b.id, land_first_reason: "older" });
  });

  it("(e) a missing or invalid created_at falls to the smaller id, in either order", () => {
    const valid = cs(2, ["x"], pad("p", 2), { created_at: "2026-11-21T09:00:00.000Z" });
    const invalid = cs(1, ["x"], pad("q", 2), { created_at: "not a date" });
    const empty = cs(3, ["x"], pad("r", 2), { created_at: "" });
    for (const [a, b, first] of [
      [valid, invalid, invalid],
      [valid, empty, valid],
    ] as const) {
      const want = { land_first: first.id, land_first_reason: "older" };
      expect(landFirst(a, b, "direct")).toEqual(want);
      expect(landFirst(b, a, "direct")).toEqual(want);
    }
  });

  it("(f) a containing entry that is only through a hub does not fire the upstream rule or count in the size", () => {
    const a = cs(1, ["x"], pad("p", 3));
    const b = cs(2, ["y"], [entry("x", "potential", true), ...pad("q", 1)]);
    // Through the hub, b's radius would hold x and a would land first as upstream; without it the sizes decide
    // (a has 3, b has 1 once the hub entry is left out).
    expect(landFirst(a, b, "potential")).toEqual({ land_first: b.id, land_first_reason: "smaller_radius" });
    const same = cs(3, ["y"], [entry("x", "potential", true), ...pad("r", 3)]);
    expect(landFirst(a, same, "potential").land_first_reason).toBe("older");
  });

  it("(g) a reachable collision gets neither field, from landFirst and from collide", () => {
    const a = cs(1, ["x"]);
    const b = cs(2, ["y"], [entry("x", "reachable")]);
    expect(landFirst(a, b, "reachable")).toEqual({});
    const found = collide(a, b);
    expect(found?.tier).toBe("reachable");
    expect(found).not.toHaveProperty("land_first");
    expect(found).not.toHaveProperty("land_first_reason");
  });

  it("collide carries the fields on a direct and a potential collision", () => {
    const direct = collide(cs(1, ["x"], pad("p", 1)), cs(2, ["x"], pad("q", 5)));
    expect(direct).toMatchObject({ land_first: cs(1, []).id, land_first_reason: "smaller_radius" });
    const potential = collide(cs(1, ["x"]), cs(2, ["y"], [entry("x", "potential")]));
    // b's radius holds x, which a changes: a's changed node x is in b's radius, so b is upstream.
    expect(potential).toMatchObject({
      tier: "potential",
      land_first: cs(2, []).id,
      land_first_reason: "upstream",
    });
  });

  it("gives the same answer whichever order the pair is passed in", () => {
    const a = cs(1, ["x"], pad("p", 2));
    const b = cs(2, ["y"], [entry("x", "potential"), ...pad("q", 3)]);
    expect(collisions([a, b])).toEqual(collisions([b, a]));
    expect(collide(a, b)).toEqual(collide(b, a));
  });
});

describe("the Team layer fixture's sessions", () => {
  const FIXTURES = join(import.meta.dirname, "../../../../fixtures/team-changesets");
  const sets = JSON.parse(readFileSync(join(FIXTURES, "change-sets.json"), "utf8")) as ChangeSet[];
  const sessions = sets.filter((c) => c.source === "session");

  it("has two sessions of one owner on one head, which collisions() treats as one change", () => {
    expect(sessions.map((c) => [c.owner, c.head_ref, c.nodes.length])).toEqual([
      ["ana", "feat/slug-cache", 3],
      ["ana", "feat/slug-cache", 2],
    ]);
  });

  it("finds no collision that involves a session, so expected-collisions.json holds none", () => {
    const ids = new Set(sessions.map((c) => c.id));
    const found = collisions(sets);
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((c) => ids.has(c.a) || ids.has(c.b))).toEqual([]);
    const expected = JSON.parse(readFileSync(join(FIXTURES, "expected-collisions.json"), "utf8")) as {
      a: string;
      b: string;
    }[];
    expect(expected.filter((c) => ids.has(c.a) || ids.has(c.b))).toEqual([]);
  });
});

describe("purity", () => {
  it("has no import of node:fs, node:child_process or the index in collisions.ts", () => {
    const source = readFileSync(join(import.meta.dirname, "collisions.ts"), "utf8");
    expect(source).not.toMatch(/from ['"](node:fs|node:child_process)/);
    expect(source).not.toMatch(/store/i);
    expect(source).not.toMatch(/\bfetch\b/);
  });
});
