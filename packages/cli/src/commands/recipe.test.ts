import { describe, expect, it } from "vitest";
import { recipeAdoptText, recipePromoteText } from "./recipe.js";

describe("recipeAdoptText", () => {
  it("prints the reviewer's reasons before it says the rule was adopted", () => {
    const text = recipeAdoptText({
      report: { rules: [], nodesHash: "" },
      adopted: ["chi-use"],
      unknown: [],
      alreadyApproved: [],
      wrote: true,
      errors: [],
      flagged: [{ rule_id: "chi-use", why: "revise", reasons: ["too_broad"] }],
    });
    expect(text.indexOf("chi-use: the reviewer asked for a revision (too_broad)")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("(too_broad)")).toBeLessThan(text.indexOf("adopted chi-use"));
  });
});

describe("recipePromoteText", () => {
  it("warns about a router the recipe lacks, with the rules that need it and how to add it", () => {
    const text = recipePromoteText({
      added: ["chi-verb"],
      updated: [],
      changes: [],
      unlocked: [],
      wrote: true,
      dryRun: false,
      errors: [],
      unrouted: [{ router: "chi-router", rule: { id: "chi-router" }, needed_by: ["chi-verb"] }],
    });
    expect(text).toContain(
      "warning: chi-verb make nothing without the router rule chi-router, which is not in the recipe.",
    );
    expect(text).toContain('`codeplumb recipe adopt chi-router`: {"id":"chi-router"}');
  });
});
