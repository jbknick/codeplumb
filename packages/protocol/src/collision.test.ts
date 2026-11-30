import { describe, expect, it } from "vitest";
import { CollisionSchema, CollisionTierSchema } from "./schemas.js";
import { REPO } from "./testing/samples.js";

const collision = (over: Record<string, unknown> = {}) => ({
  a: `cs:pr:${REPO}#1`,
  b: `cs:pr:${REPO}#2`,
  tier: "direct",
  nodes: [`sym:${REPO}:src/a.ts#f`],
  nodes_total: 1,
  ...over,
});

describe("CollisionSchema", () => {
  it("accepts a collision, with and without via_hub", () => {
    expect(CollisionSchema.safeParse(collision()).success).toBe(true);
    expect(CollisionSchema.safeParse(collision({ tier: "reachable", via_hub: true })).success).toBe(true);
  });

  it("accepts own as a boolean and rejects any other type", () => {
    expect(CollisionSchema.safeParse(collision({ own: true })).success).toBe(true);
    expect(CollisionSchema.safeParse(collision({ own: "yes" })).success).toBe(false);
  });

  it("accepts land_first and land_first_reason, both optional, and rejects an unknown reason or a bad id", () => {
    const reasons = ["upstream", "smaller_radius", "older"];
    for (const land_first_reason of reasons)
      expect(
        CollisionSchema.safeParse(collision({ land_first: `cs:pr:${REPO}#1`, land_first_reason })).success,
      ).toBe(true);
    expect(CollisionSchema.safeParse(collision({ land_first: `cs:pr:${REPO}#1` })).success).toBe(true);
    expect(CollisionSchema.safeParse(collision({ land_first_reason: "newer" })).success).toBe(false);
    expect(CollisionSchema.safeParse(collision({ land_first: "not-an-id" })).success).toBe(false);
  });

  it("holds at most five nodes: a sixth is rejected", () => {
    const five = Array.from({ length: 5 }, (_, i) => `sym:${REPO}:src/a.ts#f${i}`);
    expect(CollisionSchema.safeParse(collision({ nodes: five, nodes_total: 5 })).success).toBe(true);
    expect(CollisionSchema.safeParse(collision({ nodes: [...five, "sym:x"], nodes_total: 6 })).success).toBe(
      false,
    );
  });

  it("rejects an unknown key", () => {
    expect(CollisionSchema.safeParse(collision({ extra: 1 })).success).toBe(false);
  });

  it("rejects an unknown tier, a change set id that is not one and a negative total", () => {
    expect(CollisionSchema.safeParse(collision({ tier: "own" })).success).toBe(false);
    expect(CollisionSchema.safeParse(collision({ a: "not-an-id" })).success).toBe(false);
    expect(CollisionSchema.safeParse(collision({ nodes_total: -1 })).success).toBe(false);
  });
});

describe("CollisionTierSchema", () => {
  it("is direct, potential or reachable", () => {
    expect(CollisionTierSchema.options).toEqual(["direct", "potential", "reachable"]);
  });
});
