import { describe, expect, it } from "vitest";
import { type Waiver, WaiverSchema } from "./schema.js";
import { activeWaivers, addedWaivers, formatReason, parseWaivers, waiverFor } from "./waivers.js";

const NOW = new Date("2026-12-11T15:30:00Z");
const K1 = "0123456789abcdef";
const K2 = "fedcba9876543210";
const w = (over: Partial<Waiver> = {}): Waiver => ({
  key: K1,
  check: "boundary",
  reason: "Orders API move",
  expires: "2026-12-20",
  ...over,
});
const file = (waivers: unknown[]): string => JSON.stringify({ version: 1, waivers });

describe("parseWaivers", () => {
  it("gives none for missing text", () => {
    expect(parseWaivers(undefined)).toEqual({ waivers: [] });
  });

  it("gives an error for invalid JSON and an invalid shape, and never throws", () => {
    expect(parseWaivers("{nope").error).toMatch(/^waivers\.json is invalid: /);
    const r = parseWaivers(file([{ ...w(), extra: 1 }]));
    expect(r.waivers).toEqual([]);
    expect(r.error).toMatch(/^waivers\.json is invalid: /);
  });

  it("refuses a 201-character reason, a reason with a newline, a bad date and a check that cannot be waived", () => {
    expect(parseWaivers(file([w({ reason: "x".repeat(201) })])).error).toBeDefined();
    expect(parseWaivers(file([w({ reason: "two\nlines" })])).error).toBeDefined();
    expect(parseWaivers(file([w({ reason: "x".repeat(200) })])).waivers).toHaveLength(1);
    expect(parseWaivers(file([w({ expires: "2026-02-30" })])).error).toBeDefined();
    expect(WaiverSchema.safeParse({ ...w(), check: "import" }).success).toBe(false);
  });
});

describe("activeWaivers", () => {
  it("counts a waiver through its expires day and not the day after", () => {
    expect(activeWaivers([w({ expires: "2026-12-11" })], NOW).active).toHaveLength(1);
    const r = activeWaivers([w({ expires: "2026-12-10" })], NOW);
    expect(r.active).toEqual([]);
    expect(r.ignored).toEqual([{ key: K1, why: "expired" }]);
  });

  it("ignores a waiver that expires more than 90 days ahead", () => {
    expect(activeWaivers([w({ expires: "2027-03-11" })], NOW).active).toHaveLength(1);
    const r = activeWaivers([w({ expires: "2027-03-12" })], NOW);
    expect(r.active).toEqual([]);
    expect(r.ignored).toEqual([{ key: K1, why: "expires more than 90 days ahead" }]);
  });
});

describe("waiverFor key written by v0.15.0", () => {
  it("a waiver under the key built from rule ids still matches, and only for its check", () => {
    const list = [w({ key: K2 })];
    expect(waiverFor(list, "boundary", K1)).toBeUndefined();
    expect(waiverFor(list, "boundary", K1, K2)).toBe(list[0]);
    expect(waiverFor(list, "cycle", K1, K2)).toBeUndefined();
  });
});

describe("waiverFor", () => {
  it("needs both the check and the key", () => {
    const list = [w()];
    expect(waiverFor(list, "boundary", K1)).toBe(list[0]);
    expect(waiverFor(list, "cycle", K1)).toBeUndefined();
    expect(waiverFor(list, "boundary", K2)).toBeUndefined();
  });
});

describe("addedWaivers", () => {
  it("counts a later expires or a new reason as added and an identical entry as not", () => {
    const base = [w()];
    expect(addedWaivers(base, [w()])).toEqual([]);
    expect(addedWaivers(base, [w({ expires: "2026-12-21" })])).toHaveLength(1);
    expect(addedWaivers(base, [w({ reason: "other" })])).toHaveLength(1);
    expect(addedWaivers([], [w(), w({ key: K2 })])).toHaveLength(2);
  });
});

describe("formatReason", () => {
  it("replaces backticks, strips control characters and wraps one code span", () => {
    const out = formatReason("see `ADR 12`\u001b[31m <b>x</b>\r\nnext");
    expect(out.startsWith("`")).toBe(true);
    expect(out.endsWith("`")).toBe(true);
    expect(out.slice(1, -1)).not.toContain("`");
    expect([...out].some((c) => c.charCodeAt(0) < 32)).toBe(false);
    expect(out).toContain("'ADR 12'");
  });
});
