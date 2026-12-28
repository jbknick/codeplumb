import { describe, expect, it } from "vitest";
import { recipeAdoptText } from "./recipe.js";

describe("recipeAdoptText", () => {
  it("prints the reviewer's reasons before it says the rule was adopted", () => {
    const text = recipeAdoptText({
      report: { rules: [], nodesHash: "" },
      adopted: ["chi-use"],
      unknown: [],
      alreadyApproved: [],
      wrote: true,
      errors: [],
      flagged: [{ rule_id: "chi-use", reasons: ["too_broad"] }],
    });
    expect(text.indexOf("chi-use: the reviewer asked for a revision (too_broad)")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("(too_broad)")).toBeLessThan(text.indexOf("adopted chi-use"));
  });
});
