import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { collide } from "../../packages/core/src/team/collisions.js";
import type { ChangeSet } from "../../packages/protocol/src/index.js";
import {
  buildBoundarySummary,
  buildComment,
  type CollisionFinding,
  type CommentInput,
  type CrossingFinding,
  code,
  type GateResult,
  GITHUB_COMMENT_LIMIT,
  landingWarning,
  MARKER,
  MAX_BODY,
  nameOfId,
  ORIGIN_MAX,
  OVERLAP_BESIDE,
  type RecipeState,
  type ReviewJson,
  TEAM_HINT,
} from "./comment.js";
import { APPROVED, NO_RECIPE } from "./recipe.js";
import { sampleCandidate, sampleDuplicates, sampleOriginReport, sampleReview } from "./sample.js";

const input = (over: Partial<CommentInput> = {}): CommentInput => ({
  review: sampleReview(),
  duplicates: sampleDuplicates(),
  recipe: APPROVED,
  embed: false,
  ...over,
});

/**
 * The largest size limit at which the comment no longer holds `mark`, or -1 when it holds it at every limit.
 * A section that is present at a limit is present at every larger one, so a binary search finds the edge.
 */
function largestLimitWithout(base: CommentInput, fullLength: number, mark: string): number {
  const has = (limit: number): boolean => buildComment(base, limit).includes(mark);
  if (!has(fullLength)) return fullLength;
  if (has(0)) return -1;
  let absent = 0;
  let present = fullLength;
  while (present - absent > 1) {
    const mid = Math.floor((absent + present) / 2);
    if (has(mid)) present = mid;
    else absent = mid;
  }
  return absent;
}

describe("comment body", () => {
  it("starts with the hidden marker and shows risk, duplicates, changed symbols, crossings and consumers", () => {
    const body = buildComment(input());
    expect(body.startsWith(`${MARKER}\n`)).toBe(true);
    expect(body).toContain("**Risk: medium (45/100)**");
    expect(body).toContain("### Duplicates");
    expect(body).toContain("**changed here**"); // doThing0 is a modified symbol and the group's keep candidate
    expect(body).toContain("### Changed symbols (2)");
    expect(body).toContain("### Crossings (2)");
    expect(body).toContain("### Consumers");
    expect(body).toContain("Directly affected (3):");
    expect(body).toContain("Potentially affected (3):");
    expect(body).toContain("duplicate tiers: exact and near");
    expect(body).not.toContain("Structural radius only");
  });

  it("says when the radius is structural only, and when code vectors are on", () => {
    const body = buildComment(input({ recipe: NO_RECIPE, embed: true }));
    expect(body).toContain("Structural radius only");
    expect(body).toContain("exact, near and code-vector");
  });

  describe("recipe section", () => {
    const rs = (over: Partial<RecipeState>): RecipeState => ({ ...APPROVED, ...over });

    it("state none: structural radius only, no Recipe section", () => {
      const body = buildComment(input({ recipe: NO_RECIPE }));
      expect(body).toContain("Structural radius only");
      expect(body).not.toContain("### Recipe");
    });

    it("state approved with nothing changed: no Recipe section and no structural note", () => {
      const body = buildComment(input({ recipe: rs({ approved: 3 }) }));
      expect(body).not.toContain("### Recipe");
      expect(body).not.toContain("Structural radius only");
    });

    it("state approved with a changed rule: shows the section with from and to", () => {
      const body = buildComment(
        input({
          recipe: rs({ approved: 3, changed: [{ rule_id: "hono-route", from: "aaaaaaaa", to: "bbbbbbbb" }] }),
        }),
      );
      expect(body).toContain("### Recipe");
      expect(body).toContain("approved · 3 approved · 0 stale · 0 unapproved · the head lock verifies");
      expect(body).toContain("- `hono-route`: `aaaaaaaa` to `bbbbbbbb`");
    });

    it("state stale: counts, uncovered sites capped at 5 with the total", () => {
      const uncovered = Array.from({ length: 7 }, (_, i) => ({
        path: `src/f${i}.ts`,
        line: i + 1,
        probe: "shape:ab",
      }));
      const body = buildComment(input({ recipe: rs({ state: "stale", approved: 2, stale: 1, uncovered }) }));
      expect(body).toContain("stale · 2 approved · 1 stale · 0 unapproved");
      expect(body).toContain("Sites no rule covers (7):");
      expect(body).toContain("- `src/f4.ts:5` (`shape:ab`)");
      expect(body).not.toContain("src/f5.ts");
      expect(body).toContain("- and 2 more");
    });

    it("state unapproved: says the lock does not verify, and a lock that could not be checked", () => {
      const bad = buildComment(
        input({ recipe: rs({ state: "unapproved", approved: 0, unapproved: 2, verifies: false }) }),
      );
      expect(bad).toContain(
        "unapproved · 0 approved · 0 stale · 2 unapproved · the head lock does not verify",
      );
      expect(bad).toContain("Structural radius only");
      const unknown = buildComment(
        input({ recipe: rs({ state: "unapproved", unapproved: 1, verifies: null }) }),
      );
      expect(unknown).toContain("the lock could not be checked");
    });

    it("shows ids and paths from the repository as code spans only", () => {
      const evil = "x`\n[click](http://evil.example) <img src=x>";
      const body = buildComment(
        input({
          recipe: rs({
            state: "stale",
            changed: [{ rule_id: evil, from: "a", to: "b" }],
            uncovered: [{ path: evil, line: 1, probe: evil }],
          }),
        }),
      );
      const section = body.split("### Recipe")[1]?.split("###")[0] ?? "";
      for (const l of section.split("\n").filter((x) => x.startsWith("- "))) {
        expect(l.replace(/`[^`]*`/g, "")).not.toMatch(/[<>[\]]/);
      }
    });
  });

  it("lists the top 10 direct and top 10 potential consumers of a change, with path:line, and counts the rest", () => {
    const body = buildComment(input({ review: sampleReview({ symbols: 1, consumersPer: 14 }) }));
    const direct = body.split("Potentially affected")[0] ?? "";
    expect(direct.match(/^- `caller/gm)).toHaveLength(10);
    expect(direct).toContain("- and 4 more");
    const potential = body.split("Potentially affected")[1] ?? "";
    expect(potential.match(/^- `caller/gm)).toHaveLength(10);
    expect(potential).toContain("- and 4 more");
    expect(body).toMatch(/- `caller0 \(function, apps\/web\/src\/use0-0-1\.ts:1\)/);
  });

  it("shows the reachable total and the hubs on deep-radius, and neither when the tier is empty", () => {
    const deep = JSON.parse(
      readFileSync(join(import.meta.dirname, "../../fixtures/deep-radius.review.json"), "utf8"),
    ) as ReviewJson;
    const body = buildComment(input({ review: deep }));
    expect(body).toContain("Reachable (4+ hops): 615");
    expect(body).toContain("Hubs: `hub` (610)");
    const plain = buildComment(input());
    expect(plain).not.toContain("Reachable (4+ hops)");
    expect(plain).not.toContain("Hubs:");
  });

  it("renders the deep-radius review with duplicate groups and two hubs as one comment (snapshot)", async () => {
    const deep = JSON.parse(
      readFileSync(join(import.meta.dirname, "../../fixtures/deep-radius.review.json"), "utf8"),
    ) as ReviewJson;
    const impact = deep.impact;
    if (!impact) throw new Error("deep-radius.review.json has no impact");
    impact.hubs = [
      ...impact.hubs,
      { hub: "sym:repo:packages/core/src/shared.ts#shared", consumersTotal: 240 },
    ];
    const body = buildComment(input({ review: deep, duplicates: sampleDuplicates(4) }));
    expect(body.length).toBeLessThan(GITHUB_COMMENT_LIMIT);
    expect(body).toContain("Hubs: `hub` (610), `shared` (240)");
    expect(body.match(/^\d+\. /gm)?.length ?? 0).toBeGreaterThanOrEqual(3);
    await expect(body).toMatchFileSnapshot("./__snapshots__/deep-radius-comment.md");
  });

  it("is the same text every time", () => {
    expect(buildComment(input())).toBe(buildComment(input()));
  });

  it("says so when there are no duplicates or the duplicate check did not run", () => {
    expect(
      buildComment(
        input({
          duplicates: {
            summary: { clusters: 0, functions: 0, duplicateLines: 0, crossWorkspace: 0 },
            clusters: [],
          },
        }),
      ),
    ).toContain("No duplicates in the code this pull request adds or changes.");
    const failed = buildComment(
      input({ duplicates: null, duplicatesError: "codeplumb duplicates failed (exit 1)" }),
    );
    expect(failed).toContain("The duplicate check did not run");
    // the review's own duplicate notes stay when the check did not run
    expect(failed).toContain("New function sym:repo:a.ts#f duplicates");
    expect(buildComment(input())).not.toContain("New function sym:repo:a.ts#f duplicates");
  });

  it("handles a range with no impact data and no changed symbols", () => {
    const noIndex = { ...sampleReview(), impact: null };
    expect(buildComment(input({ review: noIndex }))).toContain("No impact data");
    const empty = sampleReview({ symbols: 0 });
    expect(buildComment(input({ review: empty }))).toContain("No indexed symbols changed");
  });

  it("keeps names from the repository inside code spans", () => {
    const review = sampleReview();
    const evil = "a`b|c\n[x](http://evil.example) @someone <img src=x>";
    const first = review.changes[0];
    if (!first?.after) throw new Error("sample has a change");
    first.after.path = evil;
    const body = buildComment(input({ review }));
    expect(body).not.toContain("a`b");
    expect(body).toContain("`a'b\\|c [x](http://evil.example) @someone <img src=x>:10`");
    expect(body.split("\n").every((l) => !l.includes("\r"))).toBe(true);
  });

  it("removes invisible format characters and collapses odd spaces in a code span", () => {
    expect(code("ui\u200b\u200dx\u202eevil\u2066")).toBe("`uixevil`");
    expect(code(`Orders${String.fromCodePoint(0xe0069, 0xe0067, 0xe006e)}`)).toBe("`Orders`");
    expect(code("a\u00a0\u3000b\ue000c\ud800d")).toBe("`a bcd`");
    expect(code("\u200b\u202e")).toBe("`-`");
  });

  it("keeps joiners between visible characters in a code span and drops the blanks", () => {
    expect(code("👩\u200d💻")).toBe("`👩\u200d💻`");
    expect(code("می\u200cخواهم")).toBe("`می\u200cخواهم`");
    expect(code(`a${String.fromCodePoint(0xe0100, 0xe0101)}\u3164\u2800b`)).toBe("`ab`");
  });

  it("shows a consumer's name as code in its summary line, where a backtick protects nothing", () => {
    const review = sampleReview();
    const consumers = review.impact?.consumers[0];
    if (!consumers) throw new Error("the sample has no consumers");
    consumers.id = "file:repo:pkg/@octocat/<b> & GH-5 https:/x";
    const body = buildComment(input({ review }));
    expect(body).toContain("<summary><code>pkg/@octocat/&lt;b&gt; &amp; GH-5 https:/x</code>: ");
    expect(body).not.toMatch(/<summary>`/);
  });

  it("breaks a reference in the head shown in the footer", () => {
    const review = { ...sampleReview(), head: "fix-gh-5@x" };
    expect(buildComment(input({ review }))).toContain("updated for fix-gh-\u200b5@\u200bx</sub>");
  });

  it("names a node from its id", () => {
    expect(nameOfId("sym:repo:src/a.ts#f")).toBe("f");
    expect(nameOfId("file:repo:src/a.ts")).toBe("src/a.ts");
    expect(code("")).toBe("`-`");
    expect(code("x".repeat(500), 10)).toBe(`\`${"x".repeat(9)}…\``);
  });

  it("stays under the size limit when everything is huge", () => {
    // 2,000 changed symbols with 200 consumers each, 150-character names, 500 duplicate groups.
    const review = sampleReview({ symbols: 2000, consumersPer: 200, nameLength: 150 });
    if (review.impact) {
      review.impact.notes = Array.from({ length: 300 }, (_, i) => `note ${i} ${"y".repeat(2000)}`);
      review.impact.risk.reasons = Array.from({ length: 50 }, (_, i) => `reason ${i} ${"z".repeat(1000)}`);
    }
    const body = buildComment(input({ review, duplicates: sampleDuplicates(500) }));
    expect(body.length).toBeLessThanOrEqual(MAX_BODY);
    expect(MAX_BODY).toBeLessThan(GITHUB_COMMENT_LIMIT);
    expect(body.startsWith(MARKER)).toBe(true);
    expect(body).toContain("**Risk: medium (45/100)**");
    expect(body).toContain("### Duplicates");
  });

  it("drops the least important sections first, then cuts, to fit a smaller limit", () => {
    const full = buildComment(input({ review: sampleReview({ symbols: 20, consumersPer: 5 }) }));
    const noConsumers = buildComment(
      input({ review: sampleReview({ symbols: 20, consumersPer: 5 }) }),
      full.length - 1,
    );
    expect(noConsumers.length).toBeLessThanOrEqual(full.length - 1);
    expect(noConsumers).not.toContain("### Consumers");
    expect(noConsumers).toContain("### Changed symbols");
    expect(noConsumers).toContain("left out to stay under GitHub's comment size limit");

    const cut = buildComment(input({ review: sampleReview({ symbols: 20, consumersPer: 5 }) }), 700);
    expect(cut.length).toBeLessThanOrEqual(700);
    expect(cut.startsWith(MARKER)).toBe(true);
    expect(cut).toContain("left out to stay under GitHub's comment size limit");
  });

  it("is bounded for a one-line input of a million characters per field", () => {
    const review = sampleReview({ symbols: 40, consumersPer: 5, nameLength: 1_000_000 });
    const body = buildComment(input({ review }));
    expect(body.length).toBeLessThanOrEqual(MAX_BODY);
    expect(body.startsWith(MARKER)).toBe(true);
  });
});

const found = (
  srcGroup: string,
  dstGroup: string,
  srcName: string,
  dstName: string,
  over: Partial<CrossingFinding> = {},
): CrossingFinding => ({
  kind: "crossing",
  srcName,
  srcPath: `src/${srcGroup.toLowerCase()}/a.ts`,
  srcLine: 3,
  srcGroup,
  dstName,
  dstPath: `src/${dstGroup.toLowerCase()}/b.ts`,
  dstLine: 1,
  dstGroup,
  team: true,
  ...over,
});
const team = (crossings: CrossingFinding[]): CommentInput["teamBoundaries"] => ({
  crossings,
  total: crossings.length,
});
const sectionOf = (body: string): string =>
  body.slice(body.indexOf("### Team boundaries"), body.indexOf("### Consumers"));

describe("team boundaries section", () => {
  it("lists the pairs of groups sorted by name, 3 items per pair, the pair's total, between Crossings and Consumers", () => {
    const body = buildComment(
      input({
        teamBoundaries: team([
          found("Payments", "Shipping", "shippingCost", "rateFor"),
          found("Payments", "Checkout", "applyDiscount", "getCart"),
          found("Payments", "Checkout", "totalWithTax", "getCart"),
          found("Payments", "Checkout", "roundCents", "getCart"),
          found("Payments", "Checkout", "fourth", "getCart"),
          found("Payments", "Checkout", "fifth", "getCart"),
        ]),
      }),
    );
    expect(sectionOf(body)).toBe(
      [
        "### Team boundaries (2)",
        "",
        "- `Payments` → `Checkout`: `applyDiscount` uses `getCart`, `totalWithTax` uses `getCart`, `roundCents` uses `getCart` (5 edges in total)",
        "- `Payments` → `Shipping`: `shippingCost` uses `rateFor` (1 edge in total)",
        "",
        "",
      ].join("\n"),
    );
    expect(body.indexOf("### Crossings")).toBeLessThan(body.indexOf("### Team boundaries"));
    expect(body.indexOf("### Team boundaries")).toBeLessThan(body.indexOf("### Consumers"));
    // The Crossings section is the one that was there before.
    expect(body).toContain("### Crossings (2)");
  });

  it("shows file paths for an added import", () => {
    const body = buildComment(
      input({
        teamBoundaries: team([
          found("Orders", "Catalog", "src/orders/a.ts", "src/catalog/b.ts", {
            srcPath: "src/orders/a.ts",
            dstPath: "src/catalog/b.ts",
            srcLine: 0,
            dstLine: 0,
          }),
        ]),
      }),
    );
    expect(sectionOf(body)).toContain(
      "- `Orders` → `Catalog`: `src/orders/a.ts` uses `src/catalog/b.ts` (1 edge in total)",
    );
  });

  it("shows 10 pairs and counts the rest: 12 pairs end with and 2 more", () => {
    const crossings = Array.from({ length: 12 }, (_, i) =>
      found(`Team${String(i).padStart(2, "0")}`, "Core", `fn${i}`, "helper"),
    );
    const section = sectionOf(buildComment(input({ teamBoundaries: team(crossings) })));
    expect(section.startsWith("### Team boundaries (12)\n")).toBe(true);
    expect(section.match(/^- `Team/gm)).toHaveLength(10);
    expect(section).toContain("- and 2 more\n");
  });

  it("escapes group and function names: no backtick, link, mention or line break gets out", () => {
    const body = buildComment(
      input({
        teamBoundaries: team([found("A`b\n[x](http://evil) @all", "<img src=x>", "f`n\n# head", "g | h")]),
      }),
    );
    const section = sectionOf(body);
    expect(section.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(1);
    expect(section).toContain("- `A'b [x](http://evil) @all` → `<img src=x>`: `f'n # head` uses `g | h`");
  });

  it("is absent, and the body is byte-identical, with no team values, null or none found", () => {
    const plain = buildComment(input());
    expect(buildComment(input({ teamBoundaries: null }))).toBe(plain);
    expect(buildComment(input({ teamBoundaries: team([]) }))).toBe(plain);
    expect(plain).not.toContain("Team boundaries");
  });

  it("is dropped after consumers and notes, and before Crossings, when the comment is too long", () => {
    const base = input({
      review: sampleReview({ symbols: 20, consumersPer: 5 }),
      teamBoundaries: team([found("Orders", "Catalog", "totalDue", "formatPrice")]),
    });
    const full = buildComment(base);
    // The size at which each heading first disappears, as the limit falls from the full length.
    const goneAt = new Map<string, number>();
    for (const h of ["### Consumers", "### Notes", "### Team boundaries", "### Crossings"]) {
      goneAt.set(h, largestLimitWithout(base, full.length, h));
    }
    const at = (h: string): number => goneAt.get(h) ?? -1;
    expect(at("### Consumers")).toBeGreaterThan(at("### Notes"));
    expect(at("### Notes")).toBeGreaterThan(at("### Team boundaries"));
    expect(at("### Team boundaries")).toBeGreaterThan(at("### Crossings"));
    expect(at("### Crossings")).toBeGreaterThan(0);
  });
});

describe("the boundary check in the team section", () => {
  const crossings = [
    found("Web", "Billing", "chargeCustomer", "createCharge"),
    found("Web", "Billing", "refundOrder", "createRefund"),
  ];
  const sectionStart = (body: string): string =>
    body.slice(body.indexOf("### Team boundaries"), body.indexOf("### Consumers"));

  it("opens with the failed status line and the crossing count, then the pairs", () => {
    const body = buildComment(input({ teamBoundaries: team(crossings), boundaryCheck: "failed" }));
    expect(sectionStart(body)).toBe(
      [
        "### Team boundaries (1)",
        "",
        "Boundary check: failed (2 crossings)",
        "",
        "- `Web` → `Billing`: `chargeCustomer` uses `createCharge`, `refundOrder` uses `createRefund` (2 edges in total)",
        "",
        "",
      ].join("\n"),
    );
  });

  it("counts one crossing in the singular", () => {
    const body = buildComment(
      input({ teamBoundaries: team(crossings.slice(0, 1)), boundaryCheck: "failed" }),
    );
    expect(sectionStart(body)).toContain("Boundary check: failed (1 crossing)\n");
  });

  it("with no crossing and a passed check, still shows the section, as Team boundaries (0) with the passed line", () => {
    const body = buildComment(input({ teamBoundaries: team([]), boundaryCheck: "passed" }));
    expect(sectionStart(body)).toBe("### Team boundaries (0)\n\nBoundary check: passed\n\n");
  });

  it("is the section it was without a check: no status line", () => {
    const warn = buildComment(input({ teamBoundaries: team(crossings) }));
    expect(warn).not.toContain("Boundary check");
    expect(sectionStart(warn).startsWith("### Team boundaries (1)\n\n- `Web`")).toBe(true);
  });

  it("(g) the free Crossings section and the team section have different titles, and both show", () => {
    const body = buildComment(input({ teamBoundaries: team(crossings), boundaryCheck: "failed" }));
    const titles = body.split("\n").filter((l) => /^### (Crossings|Team boundaries) \(\d+\)$/.test(l));
    expect(titles).toEqual(["### Crossings (2)", "### Team boundaries (1)"]);
    expect(new Set(titles).size).toBe(2);
    // The free section is byte for byte what it is without any team input.
    const free = (b: string): string => {
      const from = b.indexOf("### Crossings");
      return b.slice(from, b.indexOf("\n### ", from + 1));
    };
    expect(free(body)).toContain("### Crossings (2)");
    expect(free(body)).toBe(free(buildComment(input())));
  });
});

describe("buildBoundarySummary", () => {
  it("is a heading and one line per crossing, `<from> → <to>: <symbol> (<path>)`", () => {
    expect(buildBoundarySummary([found("Orders", "Catalog", "totalDue", "formatPrice")])).toBe(
      "## Boundary check failed\n\n- Orders → Catalog: totalDue (src/orders/a.ts)\n",
    );
  });

  it("writes an import as its path and (import), not the path twice", () => {
    const f = found("Orders", "Catalog", "src/orders/a.ts", "src/catalog/b.ts", {
      srcPath: "src/orders/a.ts",
      srcLine: 0,
      dstLine: 0,
    });
    expect(buildBoundarySummary([f])).toContain("- Orders → Catalog: src/orders/a.ts (import)\n");
  });

  it("lists at most 20, then says how many more", () => {
    const many = Array.from({ length: 23 }, (_, i) => found("Web", "Billing", `fn${i}`, "g"));
    const lines = buildBoundarySummary(many).trimEnd().split("\n");
    expect(lines.filter((l) => l.startsWith("- Web"))).toHaveLength(20);
    expect(lines.at(-1)).toBe("- and 3 more");
    const exactly = buildBoundarySummary(many.slice(0, 20));
    expect(exactly).not.toContain("more");
  });

  it("writes names as escaped plain text: no link, mention, HTML, heading or extra line gets out", () => {
    const f = found("A`b\n# [x](http://evil)", "<img src=x>", "f_n\n- hi", "g", { srcPath: "src/a|b.ts" });
    const text = buildBoundarySummary([f]);
    const lines = text.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("- A'b \\# \\[x\\](http://evil) → \\<img src=x\\>: f\\_n - hi (src/a\\|b.ts)");
    expect(text).not.toContain("`");
  });
});

describe("the collisions section", () => {
  const PR = 138;
  const own = `cs:pr:acme/app#${PR}`;
  const pr = (n: number) => `cs:pr:acme/app#${n}`;
  const branch = (name: string) => `cs:branch:acme/app:${name}`;
  const SESSION = "cs:session:acme/app:0123456789ab";
  const sym = (name: string) => `sym:acme/app:src/a.ts#${name}`;
  const file = (path: string) => `file:acme/app:${path}`;
  const collision = (other: string, over: Partial<CollisionFinding> = {}): CollisionFinding => {
    const nodes = over.nodes ?? [file("src/a.ts"), sym("slugify")];
    return { a: other, b: own, tier: "direct", nodes, nodes_total: nodes.length, ...over };
  };
  const many = (n: number) => Array.from({ length: n }, (_, i) => collision(pr(200 + i)));
  type Extra = Omit<NonNullable<CommentInput["collisions"]>, "list" | "pr">;
  const section = (list: CollisionFinding[], extra: Extra = {}): string => {
    const body = buildComment(input({ collisions: { list, pr: PR, ...extra } }));
    const at = body.indexOf("### Collisions");
    return at === -1 ? "" : body.slice(at, body.indexOf("\n### ", at + 1)).trimEnd();
  };
  const lineOf = (row: CollisionFinding, extra: Extra = {}): string =>
    section([row], extra).split("\n")[2] ?? "";

  it("changes nothing without a collision: the body is byte-identical", () => {
    const plain = buildComment(input());
    expect(buildComment(input({ collisions: null }))).toBe(plain);
    expect(buildComment(input({ collisions: { list: [], pr: PR } }))).toBe(plain);
    expect(landingWarning([], PR)).toBeNull();
  });

  describe("with the overlap section beside it", () => {
    const rows = [412, 413].map((number) => ({ number, paths: ["guide.md", "src/a.ts"] }));
    const overlapOf = (collisions?: CommentInput["collisions"]): string => {
      const body = buildComment(
        input({ overlap: rows, ...(collisions === undefined ? {} : { collisions }) }),
      );
      const at = body.indexOf("### Overlap");
      return body.slice(at, body.indexOf("\n### ", at + 1)).trimEnd();
    };
    const plain = overlapOf();

    it("is the same with no answer, `null` and an empty one, with no line under it", () => {
      expect(plain).toContain("### Overlap with open pull requests (2)\n");
      expect(plain).not.toContain(OVERLAP_BESIDE);
      expect(overlapOf(null)).toBe(plain);
      expect(overlapOf({ list: [], pr: PR })).toBe(plain);
    });

    it.each(["direct", "potential", "reachable"] as const)(
      "keeps the heading and rows beside %s collisions with the same pull requests, and adds one line",
      (tier) => {
        const list = [collision(pr(412), { tier }), collision(pr(413), { tier })];
        expect(overlapOf({ list, pr: PR })).toBe(`${plain}\n\n${OVERLAP_BESIDE}`);
      },
    );

    it("is gone, with the left-out note, before the collisions section is dropped", () => {
      const sized = input({ overlap: rows, collisions: { list: many(3), pr: PR } });
      let limit = buildComment(sized).length;
      while (buildComment(sized, limit).includes("### Collisions")) limit -= 20;
      const cut = buildComment(sized, limit);
      expect(cut).not.toContain("### Overlap");
      expect(cut).toContain("Part of this comment was left out");
    });
  });

  it("is the heading, one line per change and the note on the advice, before the consumers", () => {
    const list = [
      collision(pr(412), { land_first: pr(412), land_first_reason: "smaller_radius" }),
      collision(branch("feat/checkout"), {
        tier: "potential",
        nodes: [sym("parsePrice")],
        land_first: branch("feat/checkout"),
        land_first_reason: "upstream",
      }),
      collision(pr(430), { tier: "reachable", nodes: [sym("renderCart")] }),
    ];
    expect(section(list)).toBe(
      [
        "### Collisions with open changes (3)",
        "",
        "- **#412** changes the same code: `slugify`. Land #412 first (less code depends on it).",
        "- branch `feat/checkout` is linked to this pull request through `parsePrice`. Land `feat/checkout` first (this pull request depends on it).",
        "- **#430** is linked to this pull request at a distance: `renderCart`.",
        "",
        "<sub>Landing order is advice for each pair.</sub>",
      ].join("\n"),
    );
    const body = buildComment(input({ collisions: { list, pr: PR } }));
    expect(body.indexOf("### Consumers")).toBeGreaterThan(body.indexOf("advice for each pair"));
  });

  it("has a text for every kind of row", () => {
    const n = { nodes: [sym("parsePrice")] };
    const potential = { tier: "potential", ...n } as const;
    for (const reason of ["upstream", "older", "smaller_radius"])
      for (const first of [pr(9), own])
        expect(
          lineOf(collision(pr(9), { ...potential, land_first: first, land_first_reason: reason })),
        ).toContain("**#9** is linked to this pull request through `parsePrice`. Land ");
    expect(lineOf(collision(pr(9), potential))).toBe(
      "- **#9** is linked to this pull request through `parsePrice`.",
    );
    expect(lineOf(collision(pr(9), { tier: "potential", nodes: [] }))).toBe(
      "- **#9** is linked to this pull request.",
    );
    expect(lineOf(collision(pr(9), { tier: "reachable", ...n }))).toBe(
      "- **#9** is linked to this pull request at a distance: `parsePrice`.",
    );
  });

  it("names a pull request, a branch, a session with and without its owner, and an id it cannot parse", () => {
    const owners = new Map([[SESSION, "ana"]]);
    const start = (other: string, extra: Extra = {}) => lineOf(collision(other), extra).split(" changes")[0];
    expect(start(pr(412))).toBe("- **#412**");
    expect(start(branch("feat/x"))).toBe("- branch `feat/x`");
    expect(start(SESSION, { owners })).toBe("- agent session of `ana`");
    expect(start(SESSION)).toBe("- an agent session");
    expect(start(SESSION, { owners: new Map() })).toBe("- an agent session");
    expect(start("cs:what:ever")).toBe("- another open change");
    // The side of the pair does not matter.
    expect(lineOf(collision(pr(9), { a: own, b: pr(412) }))).toContain("**#412** changes");
  });

  it("gives each reason in both directions, and no parentheses for an unknown one", () => {
    const advice = (other: string, first: string, reason: string) =>
      lineOf(collision(other, { land_first: first, land_first_reason: reason })).split("`slugify`.")[1];
    expect(advice(pr(9), pr(9), "smaller_radius")).toBe(" Land #9 first (less code depends on it).");
    expect(advice(pr(9), own, "smaller_radius")).toBe(" Land this one first (less code depends on it).");
    expect(advice(pr(9), pr(9), "older")).toBe(" Land #9 first (it is older).");
    expect(advice(pr(9), own, "older")).toBe(" Land this one first (it is older).");
    expect(advice(pr(9), pr(9), "upstream")).toBe(" Land #9 first (this pull request depends on it).");
    expect(advice(pr(9), own, "upstream")).toBe(" Land this one first (the other change depends on it).");
    expect(advice(pr(9), pr(9), "constructor")).toBe(" Land #9 first.");
    expect(advice(branch("feat/x"), branch("feat/x"), "older")).toBe(" Land `feat/x` first (it is older).");
    expect(advice(SESSION, SESSION, "older")).toBe(" Land that session's change first (it is older).");
    expect(advice(pr(9), pr(1000), "older")).toBe("");
  });

  const changeSet = (n: number, changed: string, radius: string[] = [], day = 1): ChangeSet => ({
    id: pr(n),
    repo: "acme/app",
    source: "pr",
    state: "in_review",
    ref: `#${n}`,
    head_ref: `feat/${n}`,
    base_branch: "main",
    nodes: [sym(changed)],
    radius: radius.map((name) => ({ id: sym(name), hop: 1, tier: "direct", via_hub: false })),
    estimated: false,
    owner: `user${n}`,
    head_sha: "a".repeat(40),
    created_at: `2026-01-0${day}T00:00:00Z`,
    updated_at: "2026-01-09T00:00:00Z",
    links: [],
  });
  const found = (mine: ChangeSet, theirs: ChangeSet): CollisionFinding => {
    const row = collide(mine, theirs);
    if (row === null) throw new Error("no collision");
    return row;
  };

  it("reads right for a potential row of collide(), whichever side changed the shared code", () => {
    // A radius holds what depends on a change. Here total, changed by this pull request, depends on the code of #9.
    const theirs = found(changeSet(PR, "total"), changeSet(9, "parsePrice", ["total"]));
    expect(lineOf(theirs)).toBe(
      "- **#9** is linked to this pull request through `total`. Land #9 first (this pull request depends on it).",
    );
    // Here total, changed by #9, depends on the code of this pull request.
    const mine = found(changeSet(PR, "parsePrice", ["total"]), changeSet(9, "total"));
    expect(lineOf(mine)).toBe(
      "- **#9** is linked to this pull request through `total`. Land this one first (the other change depends on it).",
    );
  });

  it("says this pull request lands first when it is the older one of a tie, with no warning", () => {
    const row = found(changeSet(PR, "slugify", [], 1), changeSet(9, "slugify", [], 2));
    expect(lineOf(row)).toBe("- **#9** changes the same code: `slugify`. Land this one first (it is older).");
    expect(landingWarning([row], PR)).toBeNull();
  });

  it("marks the person's own changes", () => {
    expect(lineOf(collision(pr(9), { own: true }))).toBe(
      "- **#9** (yours) changes the same code: `slugify`.",
    );
  });

  it("leaves the advice and its note out with landing-order off, and without advice", () => {
    const row = collision(pr(9), { land_first: pr(9), land_first_reason: "older" });
    for (const text of [section([row], { landingOrder: "off" }), section([collision(pr(9))])]) {
      expect(text).not.toContain("Land ");
      expect(text).not.toContain("<sub>");
    }
  });

  it("orders direct, potential, reachable and then the CLI's order, and shows at most 10 of 11", () => {
    const tiers = section([
      collision(pr(1), { tier: "reachable" }),
      collision(pr(2), { tier: "potential" }),
      collision(pr(3)),
      collision(pr(4), { tier: "potential" }),
      collision(pr(5)),
    ]);
    expect([...tiers.matchAll(/\*\*#(\d+)\*\*/g)].map((m) => m[1])).toEqual(["3", "5", "2", "4", "1"]);
    const lines = section(many(11)).split("\n");
    expect(lines[0]).toBe("### Collisions with open changes (11)");
    expect(lines.filter((l) => l.startsWith("- **"))).toHaveLength(10);
    expect(lines.at(-1)).toBe("- and 1 more");
  });

  it("names at most 3 shared symbols, with a count only when the whole list is known", () => {
    const five = ["a", "b", "c", "d", "e"].map(sym);
    expect(lineOf(collision(pr(9), { nodes: five }))).toContain("code: `a`, `b`, `c` and 2 more.");
    expect(lineOf(collision(pr(9), { nodes: five, nodes_total: 8 }))).toContain("`a`, `b`, `c` and more.");
    // Files are not counted beside symbols, unless some of the shared nodes are not listed.
    expect(lineOf(collision(pr(9)))).toContain("code: `slugify`.");
    expect(lineOf(collision(pr(9), { nodes_total: 6 }))).toContain("code: `slugify` and more.");
    const files = ["a", "b", "c", "d"].map((f) => file(`${f}.ts`));
    expect(lineOf(collision(pr(9), { nodes: files }))).toContain("files: `a.ts`, `b.ts`, `c.ts` and 1 more.");
    expect(lineOf(collision(pr(9), { nodes: ["ep:acme/app:@acme/api:GET /x"] }))).toContain(
      "the same code: `@acme/api:GET /x`.",
    );
    expect(lineOf(collision(pr(9), { nodes: [] }))).toBe("- **#9** changes the same code.");
  });

  it("prints a hostile branch name, owner and node inert, and no name in the warning", () => {
    const evil = "`</sub>@ana[x](http://x)";
    const owners = new Map([[SESSION, "bo\n::error::owned"]]);
    const list = [
      collision(branch(evil), { nodes: [sym(evil)], land_first: branch(evil), land_first_reason: "older" }),
      collision(SESSION, { land_first: SESSION, land_first_reason: "older" }),
    ];
    const text = section(list, { owners });
    expect(text).toContain(
      "- branch `'</sub>@ana[x](http://x)` changes the same code: `'</sub>@ana[x](http://x)`.",
    );
    expect(text).toContain("Land `'</sub>@ana[x](http://x)` first");
    expect(text).toContain("- agent session of `bo ::error::owned` changes");
    // Outside code spans nothing of it is left, and every span closes.
    expect(text.replace(/`[^`\n]*`/g, "").replace(/^<sub>.*<\/sub>$/m, "")).not.toMatch(/[`@<]|http|::/);
    expect(landingWarning(list, PR)).toBe(
      "::warning title=CodePlumb landing order::This pull request should land after 2 other open changes. The CodePlumb comment has the reasons.",
    );
  });

  it("warns by number only, for other people's changes that should land first", () => {
    const first = (other: string, over: Partial<CollisionFinding> = {}) =>
      collision(other, { land_first: other, ...over });
    const text = (list: CollisionFinding[]) =>
      landingWarning(list, PR)?.match(
        /should land after (.*)\. The CodePlumb comment has the reasons\./,
      )?.[1];
    expect(landingWarning([first(pr(412))], PR)).toBe(
      "::warning title=CodePlumb landing order::This pull request should land after #412. The CodePlumb comment has the reasons.",
    );
    expect(text([first(pr(412)), first(branch("x"))])).toBe("#412 and 1 more open change");
    expect(text([first(pr(1)), first(pr(2)), first(pr(3))])).toBe("#1, #2 and #3");
    expect(text([1, 2, 3, 4, 5].map((n) => first(pr(n))))).toBe("#1, #2, #3 and 2 more open changes");
    expect(text([first(branch("x"))])).toBe("1 other open change");
    expect(text([first(branch("x")), first(SESSION)])).toBe("2 other open changes");
    expect(landingWarning([first(pr(9), { own: true })], PR)).toBeNull();
    expect(landingWarning([collision(pr(9), { land_first: own })], PR)).toBeNull();
    expect(landingWarning([collision(pr(9))], PR)).toBeNull();
  });

  it("is dropped after the notes and before Team boundaries and Crossings, with the cut note, when the comment is too long", () => {
    const base = input({
      review: sampleReview({ symbols: 20, consumersPer: 5 }),
      teamBoundaries: {
        crossings: [
          {
            kind: "crossing",
            srcName: "totalDue",
            srcPath: "src/orders/invoice.ts",
            srcLine: 3,
            srcGroup: "Orders",
            dstName: "formatPrice",
            dstPath: "src/catalog/price.ts",
            dstLine: 1,
            dstGroup: "Catalog",
            team: true,
          },
        ],
        total: 1,
      },
      collisions: { list: many(3), pr: PR },
    });
    const full = buildComment(base);
    const marks = ["### Consumers", "### Notes", "### Collisions", "### Team boundaries", "### Crossings"];
    const goneAt = new Map<string, number>();
    for (const h of marks) goneAt.set(h, largestLimitWithout(base, full.length, h));
    const at = (h: string): number => goneAt.get(h) ?? -1;
    expect(at("### Consumers")).toBeGreaterThan(at("### Notes"));
    expect(at("### Notes")).toBeGreaterThan(at("### Collisions"));
    expect(at("### Collisions")).toBeGreaterThan(-1);
    const justAfter = buildComment(base, at("### Collisions"));
    expect(justAfter).toContain("left out to stay under GitHub's comment size limit");
    expect(justAfter).toContain("### Team boundaries");
    expect(justAfter).toContain("### Crossings");
  });
});

describe("gate section", () => {
  const gate = (over: Partial<GateResult> = {}): GateResult => ({
    conclusion: "failure",
    title: "2 blocking finding(s)",
    blocking: 2,
    warnings: 1,
    existing: 3,
    waived: 1,
    policy: "a".repeat(40),
    blockingFindings: [
      { path: "src/orders/invoice.ts", line: 3, check: "boundary", message: "Orders must not use Catalog" },
      { path: "src/orders/total.ts", line: 8, check: "cycles", message: "new import cycle" },
    ],
    blockingMore: 0,
    notes: [],
    ...over,
  });
  const section = (g: GateResult): string => {
    const body = buildComment(input({ gate: g }));
    const start = body.indexOf("### Gate");
    return body.slice(start, body.indexOf("### Duplicates"));
  };

  it("shows a failed gate with two blocking findings, after the header and before the duplicates", () => {
    const body = buildComment(input({ gate: gate() }));
    expect(section(gate())).toBe(
      [
        "### Gate",
        "",
        "**Failed:** 2 blocking finding(s).",
        "",
        "Policy from `aaaaaaa` (the base commit) · 3 existing (baseline) · 1 waived",
        "",
        "#### Blocking",
        "",
        "- `src/orders/invoice.ts:3` `codeplumb/boundary`: `Orders must not use Catalog`",
        "- `src/orders/total.ts:8` `codeplumb/cycles`: `new import cycle`",
        "",
        "",
      ].join("\n"),
    );
    expect(body.indexOf("### Gate")).toBeGreaterThan(
      body.indexOf("## CodePlumb: what this pull request changes"),
    );
    expect(body.indexOf("### Gate")).toBeLessThan(body.indexOf("### Duplicates"));
  });

  it("shows a passed gate with warnings", () => {
    const s = section(
      gate({
        conclusion: "success",
        title: "No blocking findings (4 warnings)",
        blocking: 0,
        warnings: 4,
        blockingFindings: [],
      }),
    );
    expect(s).toContain("**Passed:** no blocking findings (4 warnings).");
    expect(s).not.toContain("#### Blocking");
  });

  it("shows a passed gate with no findings", () => {
    const s = section(
      gate({ conclusion: "success", title: "No findings", blocking: 0, warnings: 0, blockingFindings: [] }),
    );
    expect(s).toContain("**Passed:** no findings.");
    // and without a gate result the comment is today's, byte for byte
    expect(buildComment(input({ gate: null }))).toBe(buildComment(input()));
    expect(buildComment(input())).not.toContain("### Gate");
  });

  it("shows a gate that could not check, with a hostile reason in a code span", () => {
    const reason = "bad `ref`\n## Injected\n[x](http://evil.example) <script>";
    const s = section(
      gate({
        conclusion: "neutral",
        title: "CodePlumb could not check this pull request",
        blockingFindings: [],
        blocking: 0,
        reason,
      }),
    );
    expect(s).toContain("**Not checked:** CodePlumb could not check this pull request: `");
    expect(s.split("\n").filter((l) => l.startsWith("##"))).toEqual(["### Gate"]);
    expect(s).not.toContain("`ref`");
    expect(s).not.toContain("Policy from");
  });

  it("lists 20 of 25 blocking findings with `and 5 more`, and each block-not-applied note once", () => {
    const list = Array.from({ length: 20 }, (_, i) => ({
      path: `src/f${i}.ts`,
      line: i + 1,
      check: "boundary",
      message: `m${i}`,
    }));
    const note = "block not applied: go edge precision 0.91 is below 0.97";
    const s = section(gate({ blocking: 25, blockingFindings: list, blockingMore: 5, notes: [note] }));
    expect(s.match(/^- `src\/f/gm)).toHaveLength(20);
    expect(s).toContain("- and 5 more");
    expect(s).toContain(
      "#### Not blocking yet\n\n- `block not applied: go edge precision 0.91 is below 0.97`",
    );
    expect(s.split(note)).toHaveLength(2);
    // bounded, so a tiny size limit still keeps it
    expect(
      buildComment(input({ gate: gate({ blocking: 25, blockingFindings: list, blockingMore: 5 }) }), 2000),
    ).toContain("### Gate");
  });
});

describe("the CodePlumb Team line under the overlap section (issue #431)", () => {
  const overlap = [{ number: 412, paths: ["a.ts"] }];
  const LINE = TEAM_HINT.slice(0, -1);
  const withHint = (over: Partial<CommentInput> = {}) => input({ overlap, teamHint: true, ...over });

  it("pins the exact line, with no currency sign, no trial and no card", () => {
    expect(LINE).toBe(
      "<sub>File-level overlap between open pull requests. CodePlumb Team also warns before a pull request opens, finds code that depends on what another change touches, and gives a landing order: [codeplumb.dev/team/](https://codeplumb.dev/team/?utm_source=github&utm_medium=product&utm_campaign=pr-comment)</sub>",
    );
    expect(LINE).not.toMatch(/[$€£¥]/);
    expect(LINE.toLowerCase()).not.toContain("trial");
    expect(LINE.toLowerCase()).not.toContain("card");
  });

  it("is shown directly after the overlap section, with a blank line on each side", () => {
    const body = buildComment(withHint());
    const at = body.indexOf(LINE);
    expect(at).toBeGreaterThan(body.indexOf("### Overlap with open pull requests"));
    expect(body.slice(at - 2, at)).toBe("\n\n");
    expect(body.slice(at + LINE.length, at + LINE.length + 2)).toBe("\n\n");
    expect(body.split(LINE)).toHaveLength(2);
  });

  it("is hidden with no overlap, and when the flag is off or absent", () => {
    expect(buildComment(input({ teamHint: true }))).not.toContain(LINE);
    expect(buildComment(input({ overlap: [], teamHint: true }))).not.toContain(LINE);
    expect(buildComment(input({ overlap }))).not.toContain(LINE);
    expect(buildComment(input({ overlap, teamHint: false }))).not.toContain(LINE);
  });

  it("is the only change to the body, and the footer is the same", () => {
    const plain = buildComment(input({ overlap }));
    const hinted = buildComment(withHint());
    expect(hinted.replace(`${LINE}\n\n`, "")).toBe(plain);
  });

  it("is dropped first at the size limit, with no left-out note", () => {
    const full = buildComment(withHint());
    const without = buildComment(input({ overlap }));
    // Just under the full length, only the line goes: the body is the one without it, and has no note.
    const cut = buildComment(withHint(), full.length - 1);
    expect(cut).toBe(without);
    expect(cut).toContain("### Overlap with open pull requests");
    expect(cut).not.toContain("Part of this comment was left out");
    expect(cut).not.toContain(LINE);
  });

  it("goes with the overlap section when that is dropped", () => {
    const sized = input({ review: sampleReview({ symbols: 20, consumersPer: 5 }), overlap, teamHint: true });
    const limit = largestLimitWithout(sized, buildComment(sized).length, "### Overlap");
    expect(limit).toBeGreaterThan(0);
    expect(buildComment(sized, limit)).not.toContain(LINE);
  });
});

describe("the cross-repo note when removed routes were not checked", () => {
  const found = [{ role: "calls", method: "GET", path: "/u", possible: false, repos: 2 }] as NonNullable<
    CommentInput["crossRepo"]
  >;
  const NOTES = {
    large: "<sub>Removed routes were not checked on this run: the repository is too large.</sub>",
    slow: "<sub>Removed routes were not checked on this run: the check took too long.</sub>",
    many: "<sub>Removed routes were not checked on this run: this pull request changes too many files.</sub>",
    unread: "<sub>Removed routes were not checked on this run: the base could not be compared.</sub>",
  } as const;
  it("adds one line after the section for each reason, whether or not a route may have been removed", () => {
    const plain = buildComment(input({ crossRepo: found }));
    for (const why of ["large", "slow", "many", "unread"] as const) {
      for (const unchecked of [false, true]) {
        const body = buildComment(
          input({ crossRepo: found, crossRepoSkipped: why, crossRepoUnchecked: unchecked }),
        );
        expect(body).toBe(
          plain.replace("from 2 other repositories.\n", `from 2 other repositories.\n\n${NOTES[why]}\n`),
        );
      }
    }
    expect(buildComment(input({ crossRepo: found, crossRepoSkipped: null }))).toBe(plain);
  });
  it("prints the note alone when no line is left and a route may have been removed, and nothing otherwise", () => {
    const none = buildComment(input({ crossRepo: [] }));
    expect(buildComment(input({ crossRepo: null, crossRepoSkipped: "slow" }))).toBe(none);
    expect(buildComment(input({ crossRepo: [], crossRepoSkipped: "slow", crossRepoUnchecked: false }))).toBe(
      none,
    );
    expect(buildComment(input({ crossRepo: [], crossRepoUnchecked: true }))).toBe(none);
    const golden: string[] = [];
    for (const why of ["large", "slow", "many", "unread"] as const) {
      const body = buildComment(input({ crossRepo: [], crossRepoSkipped: why, crossRepoUnchecked: true }));
      expect(body).not.toBe(none);
      expect(body).toContain(`${NOTES[why]}\n`);
      expect(body.replace(`\n### Callers in other repositories\n\n${NOTES[why]}\n`, "")).toBe(none);
      golden.push(`### Callers in other repositories\n\n${NOTES[why]}`);
    }
    expect(`${golden.join("\n\n")}\n`).toBe(
      readFileSync(join(import.meta.dirname, "../fixtures/comment-cross-repo-note-only.md"), "utf8"),
    );
  });
});

describe("the cross-repo note when the lookup did not finish", () => {
  it("is the whole section", () => {
    const none = buildComment(input({ crossRepo: null }));
    const body = buildComment(input({ crossRepoSkipped: "unfinished", crossRepoUnchecked: true }));
    const golden = readFileSync(
      join(import.meta.dirname, "../fixtures/comment-cross-repo-unfinished.md"),
      "utf8",
    );
    expect(body.replace(`\n${golden}`, "")).toBe(none);
    expect(body).toContain(golden);
  });
});

describe("the cross-repo sections", () => {
  type Line = NonNullable<CommentInput["crossRepo"]>[number];
  const calls = (over: Partial<Line> & { repo: string }): Line => ({
    role: "calls",
    method: "GET",
    path: "/users/{}",
    possible: false,
    main: true,
    prs: [],
    ...over,
  });
  const serves = (over: Partial<Line> & { repo: string }): Line => ({
    role: "serves",
    method: "GET",
    path: "/users/{}",
    possible: false,
    main: true,
    prs: [31],
    ...over,
  });
  /** The two sections of the body, from the first heading to the next unrelated one. */
  const sections = (found: CommentInput["crossRepo"], limit?: number): string => {
    const body = buildComment(input({ crossRepo: found }), limit);
    const at = body.indexOf("### Callers in other repositories");
    const other = body.indexOf("### Endpoints changed in other repositories");
    const start = at === -1 ? other : at;
    if (start === -1) return "";
    const last = other === -1 ? start : other;
    const end = body.indexOf("\n### ", last + 1);
    return `${body.slice(start, end === -1 ? undefined : end).trimEnd()}\n`;
  };
  const NAMED: Line[] = [
    calls({ repo: "acme/web", method: "DELETE", path: "/sessions/{}", removed: true }),
    calls({ repo: "acme/web", prs: [77] }),
    calls({ repo: "acme/mobile" }),
    calls({
      repo: "acme/shop",
      method: "POST",
      path: "/orders/{}",
      possible: true,
      main: false,
      prs: [12, 13],
    }),
    serves({ repo: "acme/api" }),
    serves({ repo: "acme/billing", method: "*", path: "/invoices", possible: true, main: false }),
  ];

  it("renders the named sections from a parsed answer, and the committed fixture is that text", () => {
    const text = sections(NAMED);
    expect(text).toBe(readFileSync(join(import.meta.dirname, "../fixtures/comment-cross-repo.md"), "utf8"));
    expect(text).toContain("### Callers in other repositories (4)");
    expect(text).toContain(
      "- `GET /users/{}` is called by `acme/web`. `acme/web#77` also changes that call.",
    );
    expect(text).toContain("- `GET /users/{}` is called by `acme/mobile`.");
    expect(text).toContain("### Endpoints changed in other repositories (2)");
    expect(text).toContain("- `GET /users/{}` is served by `acme/api`. `acme/api#31` changes it.");
  });

  it("lists a removed endpoint first in Callers in other repositories, named and counted", () => {
    const text = sections([
      calls({ repo: "acme/mobile", method: "POST", path: "/orders" }),
      calls({ repo: "acme/web", removed: true }),
      { role: "calls", method: "GET", path: "/gone", possible: false, repos: 2, removed: true },
      { role: "calls", method: "GET", path: "/maybe", possible: true, repos: 1, removed: true },
    ]);
    expect(text).toBe(
      [
        "### Callers in other repositories (4)",
        "",
        "- `GET /users/{}` is removed here and is called by `acme/web`.",
        "- `GET /gone` is removed here and is called from 2 other repositories.",
        "- `GET /maybe` is removed here and may be called from 1 other repository.",
        "- `POST /orders` is called by `acme/mobile`.",
        "",
      ].join("\n"),
    );
  });

  it("words a possible match as may be called by, may be changed by, may be served by", () => {
    const text = sections([
      ...NAMED,
      serves({ repo: "acme/ledger", possible: true, prs: [4] }),
      calls({ repo: "acme/cron", possible: true }),
    ]);
    expect(text).toContain("`POST /orders/{}` may be called by `acme/shop#12`, `acme/shop#13`.");
    expect(text).toContain("`ANY /invoices` may be changed by `acme/billing#31`.");
    expect(text).toContain("`GET /users/{}` may be served by `acme/ledger`. `acme/ledger#4` changes it.");
    expect(text).toContain("`GET /users/{}` may be called by `acme/cron`.");
  });

  it("prints at most a count for a public repository: no name and no number", () => {
    const text = sections([
      { role: "calls", method: "GET", path: "/users/{}", possible: false, repos: 2 },
      { role: "calls", method: "GET", path: "/users/{}", possible: true, repos: 1 },
      { role: "serves", method: "GET", path: "/users/{}", possible: false, repos: 1 },
    ]);
    expect(text).toContain("- `GET /users/{}` is called from 2 other repositories.");
    expect(text).toContain("- `GET /users/{}` may be called from 1 other repository.");
    expect(text).toContain("- `GET /users/{}` is changed in 1 other repository.");
    expect(text).not.toMatch(/acme|#\d/);
  });

  it("has no section and no all-clear line without a match", () => {
    const plain = buildComment(input());
    expect(buildComment(input({ crossRepo: [] }))).toBe(plain);
    expect(buildComment(input({ crossRepo: null }))).toBe(plain);
    expect(plain).not.toContain("other repositories");
  });

  it("lists at most 10 lines of each section, then and N more, with the full count in the heading", () => {
    const many = Array.from({ length: 13 }, (_, i) => calls({ repo: `acme/r${String(i).padStart(2, "0")}` }));
    const text = sections(many);
    expect(text).toContain("### Callers in other repositories (13)");
    expect(text.match(/^- `GET/gm)).toHaveLength(10);
    expect(text).toContain("- and 3 more");
    expect(text).not.toContain("acme/r10");
  });

  it("shows a repository name or pull request text from the server in code spans, never as a link, and escaped", () => {
    const hostile = "`x` <!-- ";
    const text = sections([
      calls({ repo: hostile, prs: [9] }),
      calls({ repo: "evil/\u202ename\u001b[31m\n### Heading", main: false, prs: [1] }),
      calls({ repo: "a/b", path: "/x`</sub>[l](http://e)" }),
    ]);
    for (const bad of ["\u202e", "\u001b", "\n### Heading"]) expect(text).not.toContain(bad);
    // every line is a list line or a heading, and outside its code spans holds nothing a renderer would act on
    for (const line of text.trimEnd().split("\n")) {
      expect(line).toMatch(/^(- |### |$)/);
      const outside = line.startsWith("- ") ? line.replace(/`[^`]*`/g, "") : "";
      expect(outside).not.toMatch(/[<>[\]()]/);
    }
    expect(text).toContain("<!--");
  });

  it("is placed after the collisions section and dropped before the overlap section", () => {
    const rows = [412, 413].map((number) => ({ number, paths: ["guide.md"] }));
    const col = {
      list: [
        {
          a: "cs:pr:acme/app#200",
          b: "cs:pr:acme/app#138",
          tier: "direct" as const,
          nodes: ["sym:acme/app:src/a.ts#slugify"],
          nodes_total: 1,
        },
      ],
      pr: 138,
    };
    const sized = input({ overlap: rows, collisions: col, crossRepo: NAMED });
    const full = buildComment(sized);
    expect(full.indexOf("### Callers in other repositories")).toBeGreaterThan(full.indexOf("### Collisions"));
    expect(full.indexOf("### Callers in other repositories")).toBeLessThan(full.indexOf("### Consumers"));
    let limit = full.length;
    while (buildComment(sized, limit).includes("### Callers in other repositories")) limit -= 20;
    const cut = buildComment(sized, limit);
    expect(cut).toContain("### Overlap");
    expect(cut).toContain("### Collisions");
    expect(cut).not.toContain("### Endpoints changed in other repositories");
  });
});

describe("possible causes section", () => {
  const ALL = ["closes_bug", "label", "title"] as const;
  const origin = (
    report = sampleOriginReport(),
    evidence: readonly ("closes_bug" | "label" | "title")[] = ["title"],
  ) => ({
    evidence: [...evidence],
    report,
  });
  /** The section of a comment, from its `<details>` to the closing tag, or "" when there is none. */
  const sectionOf = (body: string): string => {
    const at = body.indexOf("<details>\n<summary>Possible causes of this bug</summary>");
    return at === -1 ? "" : body.slice(at, body.indexOf("</details>", at) + "</details>\n".length);
  };
  const section = (o: CommentInput["origin"]): string => sectionOf(buildComment(input({ origin: o })));

  it("lists two likely and the first three possible causes, five lines, with the evidence", () => {
    expect(section(origin(sampleOriginReport(), ALL))).toBe(
      [
        "<details>",
        "<summary>Possible causes of this bug</summary>",
        "",
        "This looks like a fix (closes a bug issue, bug label, title). These earlier changes may have introduced the bug. They are leads to check, not verdicts.",
        "",
        "1. #40 Add the slug cache (merged 2026-03-04): last wrote 75% of the fixed lines; edited the fixed function",
        "2. #38 Rename the slug helpers (merged 2026-02-20): last wrote 25% of the fixed lines; edited code `normalize` calls",
        "3. #35 Speed up the router (merged 2026-03-04): edited code `route` depends on (2 steps away)",
        "4. #31 Move the helpers (merged 2026-03-04): edited a file the fix changed",
        "5. commit 5555555 Tidy the imports (merged 2026-03-04): edited code `load` depends on (3 steps away)",
        "",
        "</details>",
        "",
      ].join("\n"),
    );
  });

  it("names the evidence in plain words", () => {
    expect(section(origin(undefined, ["title"]))).toContain("This looks like a fix (title).");
    expect(section(origin(undefined, ["label"]))).toContain("This looks like a fix (bug label).");
    expect(section(origin(undefined, ["closes_bug"]))).toContain(
      "This looks like a fix (closes a bug issue).",
    );
    expect(section(origin(undefined, ["label", "title"]))).toContain("(bug label, title).");
  });

  it("shows fewer lines when there are fewer candidates, and none of the sixth possible one", () => {
    const one = sampleOriginReport({ likely: [sampleCandidate()], possible: [], candidates_total: 1 });
    expect(section(origin(one)).match(/^\d+\. /gm)).toHaveLength(1);
    const many = sampleOriginReport({
      possible: Array.from({ length: 9 }, (_, i) =>
        sampleCandidate({
          pr: 100 + i,
          sha: String(i).repeat(40),
          untrusted_title: `P${i}`,
          blame: null,
          match: "file",
        }),
      ),
      candidates_total: 11,
    });
    const lines = section(origin(many)).match(/^\d+\. .*$/gm) ?? [];
    expect(lines).toHaveLength(5);
    expect(lines[4]).toContain("#102 P2");
  });

  it("says each way a candidate touched the fixed code", () => {
    const via = [{ name: "load", path: "a.ts" }];
    const line = (over: Parameters<typeof sampleCandidate>[0]): string => {
      const c = sampleCandidate(over);
      return (
        section(origin(sampleOriginReport({ likely: [c], possible: [], candidates_total: 1 }))).split(
          "\n",
        )[5] ?? ""
      );
    };
    const tail = (l: string): string => l.slice(l.indexOf("): ") + 3);
    expect(
      tail(line({ blame: { lines: 1, share: 0.004, adjacent_lines: 0 }, match: null, hop: null, via: [] })),
    ).toBe("last wrote 1% of the fixed lines");
    expect(tail(line({ blame: null, match: "changed" }))).toBe("edited the fixed function");
    expect(tail(line({ blame: null, match: "direct", hop: 1, via }))).toBe("edited code `load` calls");
    expect(tail(line({ blame: null, match: "direct", hop: 1, via: [] }))).toBe("edited code the fix calls");
    expect(tail(line({ blame: null, match: "potential", hop: 2, via }))).toBe(
      "edited code `load` depends on (2 steps away)",
    );
    expect(tail(line({ blame: null, match: "potential", hop: 3, via: [] }))).toBe(
      "edited code the fix depends on (3 steps away)",
    );
    expect(tail(line({ blame: null, match: "file", via: [] }))).toBe("edited a file the fix changed");
    expect(
      tail(line({ blame: { lines: 0, share: 0, adjacent_lines: 0 }, match: null, hop: null, via: [] })),
    ).toBe("touched the fixed code");
    expect(tail(line({ blame: { lines: 3, share: 1, adjacent_lines: 0 }, match: "file", via: [] }))).toBe(
      "last wrote 100% of the fixed lines; edited a file the fix changed",
    );
  });

  it("says the lines around the fix, not fixed lines, when the fix only adds code", () => {
    const sample = sampleOriginReport();
    const report = (mode: "changed" | "adjacent") => ({ ...sample, blame: { ...sample.blame, mode } });
    const adjacent = section(origin(report("adjacent")));
    expect(adjacent).toContain("last wrote 75% of the lines around the fix; edited the fixed function");
    expect(adjacent).toContain("last wrote 25% of the lines around the fix; edited code `normalize` calls");
    expect(adjacent).not.toContain("fixed lines");
    expect(section(origin(report("changed")))).toContain("last wrote 75% of the fixed lines;");
  });

  describe("when history lookups were skipped", () => {
    const NOTE =
      "Note: 2 history lookups were skipped (time limit or a git error); the list may be incomplete.";
    const skipped = (report: ReturnType<typeof sampleOriginReport>, n = 2) => ({
      ...report,
      limits: { history_skipped: n },
    });

    it("says the list may be incomplete after the list, in the CLI's words", () => {
      const text = section(origin(skipped(sampleOriginReport())));
      expect(text).toContain(
        `5. commit 5555555 Tidy the imports (merged 2026-03-04): edited code \`load\` depends on (3 steps away)\n\n${NOTE}\n\n</details>`,
      );
      expect(section(origin(skipped(sampleOriginReport(), 1)))).toContain(
        "Note: 1 history lookup was skipped (time limit or a git error); the list may be incomplete.",
      );
    });

    it("does not state an absence as fact", () => {
      const none = skipped(sampleOriginReport({ likely: [], possible: [], candidates_total: 0 }));
      expect(section(origin(none))).toBe(
        [
          "<details>",
          "<summary>Possible causes of this bug</summary>",
          "",
          "No earlier change touched the fixed code.",
          "",
          NOTE,
          "",
          "</details>",
          "",
        ].join("\n"),
      );
      const weak = skipped(sampleOriginReport({ likely: [], candidates_total: 4 }));
      expect(section(origin(weak))).toContain(NOTE);
    });

    it("has no note when nothing was skipped, and stays within the cap with the note", () => {
      expect(section(origin(sampleOriginReport()))).not.toContain("Note:");
      const heavy = (n: number) =>
        sampleCandidate({
          pr: 200 + n,
          sha: String(n + 1).repeat(40),
          untrusted_title: "*".repeat(80),
          blame: { lines: 4, share: 0.5, adjacent_lines: 0 },
          match: "potential",
          hop: 2,
          via: [{ name: "n".repeat(90), path: "a.ts" }],
        });
      for (const count of [2, 3, 4, 5]) {
        const report = skipped(
          sampleOriginReport({
            likely: [heavy(0), heavy(1)],
            possible: [2, 3, 4].slice(0, count - 2).map(heavy),
            candidates_total: count,
          }),
          12345,
        );
        const text = section(origin(report, ALL));
        expect(text.length).toBeLessThanOrEqual(ORIGIN_MAX);
        expect(text).toContain("12345 history lookups were skipped");
      }
    });
  });

  it("with no likely cause says so and lists the first three possible ones", () => {
    const report = sampleOriginReport({
      likely: [],
      possible: sampleOriginReport().possible,
      candidates_total: 4,
    });
    expect(section(origin(report, ALL))).toBe(
      [
        "<details>",
        "<summary>Possible causes of this bug</summary>",
        "",
        "No likely cause found. These earlier changes touched the fixed code, but the evidence is weak.",
        "",
        "1. #35 Speed up the router (merged 2026-03-04): edited code `route` depends on (2 steps away)",
        "2. #31 Move the helpers (merged 2026-03-04): edited a file the fix changed",
        "3. commit 5555555 Tidy the imports (merged 2026-03-04): edited code `load` depends on (3 steps away)",
        "",
        "</details>",
        "",
      ].join("\n"),
    );
  });

  it("with no candidate at all says no earlier change touched the fixed code", () => {
    const report = sampleOriginReport({ likely: [], possible: [], candidates_total: 0 });
    expect(section(origin(report))).toBe(
      [
        "<details>",
        "<summary>Possible causes of this bug</summary>",
        "",
        "No earlier change touched the fixed code.",
        "",
        "</details>",
        "",
      ].join("\n"),
    );
  });

  it("with no report and the shallow note says to set fetch-depth: 0; with neither, there is no section", () => {
    expect(section({ evidence: ["title"], report: null, note: "needs fetch-depth: 0" })).toBe(
      [
        "<details>",
        "<summary>Possible causes of this bug</summary>",
        "",
        "Possible causes could not be computed: this checkout is shallow. Set fetch-depth: 0 on the checkout step.",
        "",
        "</details>",
        "",
      ].join("\n"),
    );
    expect(section({ evidence: ["title"], report: null })).toBe("");
    expect(section(null)).toBe("");
  });

  it("has no section and the same bytes as before for a pull request that is not a fix", () => {
    const before = buildComment(input());
    expect(buildComment(input({ origin: null }))).toBe(before);
    expect(buildComment(input({ origin: undefined }))).toBe(before);
    expect(before).not.toContain("Possible causes");
  });

  it("sits after the consumers and before the notes and the footer", () => {
    const body = buildComment(input({ origin: origin() }));
    const at = body.indexOf("<summary>Possible causes of this bug</summary>");
    expect(at).toBeGreaterThan(
      body.lastIndexOf("</details>", at - 1) === -1 ? 0 : body.indexOf("### Consumers"),
    );
    expect(body.indexOf("### Consumers")).toBeLessThan(at);
    expect(body.indexOf("duplicate tiers")).toBeGreaterThan(at);
  });

  describe("an untrusted title", () => {
    const withTitle = (untrusted_title: string, over: Parameters<typeof sampleCandidate>[0] = {}): string => {
      const c = sampleCandidate({ untrusted_title, ...over });
      const text = section(origin(sampleOriginReport({ likely: [c], possible: [], candidates_total: 1 })));
      return text.split("\n")[5] ?? "";
    };

    it("is escaped, cut to 80 characters and cannot mention anyone", () => {
      const line = withTitle(
        "*bold* _it_ [link](http://x.example) <b>hi</b> | a `code` @octocat and @org/team",
      );
      expect(line).toBe(
        "1. #40 \\*bold\\* \\_it\\_ \\[link\\](http:\u200b//x.example) \\<b\\>hi\\</b\\> \\| a 'code' @\u200boctocat and @\u200borg/team (merged 2026-03-04): last wrote 75% of the fixed lines; edited the fixed function",
      );
      expect(line).not.toMatch(/@[A-Za-z]/);
      // Cut to 80 characters in all, the last one the ellipsis.
      const long = withTitle("x".repeat(500));
      expect(long).toContain(` ${"x".repeat(79)}\u2026 (merged`);
      expect(long).not.toContain("x".repeat(80));
    });

    it("cannot leave the section or forge another one", () => {
      const forged = [
        "</details>\n## CodePlumb: forged\n<details>",
        "line\r\n\r\n### Consumers\n- item",
        "a\u2028b\u2029c\u0085d",
        "<!-- codeplumb:pr-comment -->",
        "\u202eevil\u200b\u0000",
      ];
      for (const title of forged) {
        const body = buildComment(
          input({
            origin: origin(
              sampleOriginReport({
                likely: [sampleCandidate({ untrusted_title: title })],
                possible: [],
                candidates_total: 1,
              }),
            ),
          }),
        );
        const text = sectionOf(body);
        expect(text.split("\n")).toHaveLength(9);
        expect(text.split("</details>").length).toBe(2);
        expect(text.match(/<details>/g)).toHaveLength(1);
        expect(text).not.toMatch(/^#{1,6} /m);
        expect(text).not.toContain("<!--");
        const lineBreaks = new Set([0x85, 0x2028, 0x2029, 0x202e]);
        for (const ch of text.replaceAll("\n", "")) {
          const cp = ch.codePointAt(0) as number;
          expect(cp >= 0x20 && cp !== 0x7f && !lineBreaks.has(cp), `U+${cp.toString(16)}`).toBe(true);
        }
        // The comment still has exactly one marker, the first line.
        expect(body.startsWith(MARKER)).toBe(true);
        expect(body.split(MARKER)).toHaveLength(2);
        expect(body.split("\n### Consumers")).toHaveLength(2);
      }
    });

    it("breaks references and URLs that GitHub would turn into links", () => {
      const Z = "\u200b";
      const cases: [string, string][] = [
        ["fix #12 and #3", `fix \\#${Z}12 and \\#${Z}3`],
        ["see owner/repo#12", `see owner/repo\\#${Z}12`],
        ["GH-45 and gh-6", `GH-${Z}45 and gh-${Z}6`],
        ["http://evil.example/x", `http:${Z}//evil.example/x`],
        ["HTTPS://evil.example", `HTTPS:${Z}//evil.example`],
        ["go to www.evil.example now", `go to www${Z}.evil.example now`],
        ["ftp://x and mailto://y", `ftp:${Z}//x and mailto:${Z}//y`],
      ];
      for (const [title, shown] of cases) {
        const line = withTitle(title);
        expect(line, title).toContain(` ${shown} (merged`);
        // Without the zero-width spaces nothing of a reference or URL is left whole.
        expect(line.replace(/^1\. #40 /, "").split(" (merged")[0]).not.toMatch(
          /[a-z]+:\/\/|www\.|#\d|GH-\d/i,
        );
      }
      // The section's own reference to the candidate pull request stays a reference.
      expect(withTitle("x")).toMatch(/^1\. #40 x /);
    });

    it("an empty title shows a dash, and a commit candidate shows its short hash", () => {
      expect(withTitle("")).toContain("1. #40 - (merged");
      expect(withTitle("Tidy", { pr: null, sha: "abcdef0".padEnd(40, "1") })).toContain(
        "1. commit abcdef0 Tidy (merged",
      );
    });

    it("keeps names in a code span without backticks", () => {
      const c = sampleCandidate({
        blame: null,
        match: "direct",
        hop: 1,
        via: [{ name: "a`b\nc|d", path: "x.ts" }],
      });
      const text = section(origin(sampleOriginReport({ likely: [c], possible: [], candidates_total: 1 })));
      expect(text).toContain("edited code `a'b c|d` calls");
    });
  });

  it("holds at most ORIGIN_MAX characters, dropping candidate 5, then 4, then 3", () => {
    const heavy = (n: number) =>
      sampleCandidate({
        pr: 200 + n,
        sha: String(n + 1).repeat(40),
        untrusted_title: "*".repeat(80),
        blame: { lines: 4, share: 0.5, adjacent_lines: 0 },
        match: "potential",
        hop: 2,
        via: [{ name: "n".repeat(90), path: "a.ts" }],
      });
    const full = (count: number) =>
      sampleOriginReport({
        likely: [heavy(0), heavy(1)],
        possible: [2, 3, 4].slice(0, Math.max(0, count - 2)).map(heavy),
        candidates_total: count,
      });
    const lines = (count: number): number => (section(origin(full(count))).match(/^\d+\. /gm) ?? []).length;
    expect(ORIGIN_MAX).toBe(1200);
    for (let count = 2; count <= 5; count++) {
      expect(section(origin(full(count))).length).toBeLessThanOrEqual(ORIGIN_MAX);
    }
    // The text of five such lines is over the limit, so the fifth goes first, then the fourth, then the third.
    expect(lines(5)).toBeLessThan(5);
    const text = section(origin(full(5)));
    expect(text).toContain("1. #200");
    expect(text).toContain("2. #201");
    expect(text.includes("5. #204")).toBe(false);
    expect(lines(5)).toBeGreaterThanOrEqual(2);
  });

  it("is the first section dropped when the comment is over its limit", () => {
    const withOrigin = input({ origin: origin(sampleOriginReport(), ALL) });
    const full = buildComment(withOrigin);
    const without = buildComment(input());
    expect(full.length).toBeGreaterThan(without.length);
    // A limit that the comment without the section fits: only the section goes, with the usual note.
    const cut = buildComment(withOrigin, without.length);
    expect(cut).not.toContain("Possible causes of this bug");
    expect(cut).toContain("### Consumers");
    expect(cut).toContain("### Changed symbols");
    expect(cut).toContain("Part of this comment was left out");
    expect(cut.length).toBeLessThanOrEqual(without.length + 120);
    // The section is there at any limit where nothing else is dropped.
    expect(buildComment(withOrigin, full.length)).toBe(full);
  });
});
