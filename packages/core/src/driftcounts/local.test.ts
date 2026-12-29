import { DriftCountsSchema } from "@codeplumb/protocol";
import { describe, expect, it } from "vitest";
import type { CatchEntry } from "../catchlog/log.js";
import { emptyRules, type Rules } from "../rules/schema.js";
import { buildLocalCounts } from "./local.js";
import { serializeDriftCounts } from "./serialize.js";

const INSTALL = "0123456789abcdef";
const e = (
  event: CatchEntry["event"],
  check: string,
  p: string,
  ts = "2026-12-05T10:00:00.000Z",
  key = "k1",
): CatchEntry => ({ ts, session: "feedfacefeedface", check, key, path: p, event, reprompted: true });
const counts = (entries: CatchEntry[], rules?: Rules, month = "2026-12") =>
  buildLocalCounts({ month, install: INSTALL, entries, ...(rules === undefined ? {} : { rules }) });
const find = (p: ReturnType<typeof counts>, check: string, group: string | null, event: string) =>
  p.rows.find((r) => r.check === check && r.group === group && r.event === event)?.count;

const rules = (...groups: { id: string; glob: string }[]): Rules => ({
  ...emptyRules(),
  version: 2,
  groups: groups.map((g) => ({
    id: g.id,
    name: g.id,
    selectors: [{ type: "glob", glob: g.glob }],
    mayUse: null,
    source: "manual",
    approved: true,
  })) as Rules["groups"],
});

describe("buildLocalCounts", () => {
  it("leaves lint findings out of the payload, byte for byte", () => {
    const entries = [e("caught", "boundary", "a.ts"), e("fixed", "boundary", "a.ts")];
    const lint = [e("caught", "lint", "a.ts"), e("fixed", "lint", "a.ts"), e("stale", "lint", "b.ts")];
    const g = rules({ id: "app", glob: "**" });
    expect(serializeDriftCounts(counts([...entries, ...lint], g))).toBe(
      serializeDriftCounts(counts(entries, g)),
    );
  });

  it("maps check names", () => {
    const p = counts([
      e("caught", "boundary", "a.ts"),
      e("caught", "cycle", "a.ts"),
      e("caught", "duplicate", "a.ts"),
      e("caught", "suppression", "a.ts"),
      e("caught", "import", "a.ts"),
      e("caught", "undeclared-import", "b.ts"),
      e("caught", "future-check", "a.ts"),
    ]);
    for (const c of ["crossings", "cycles", "duplicates", "suppressions", "other"])
      expect(find(p, c, null, "caught")).toBe(1);
    expect(find(p, "imports", null, "caught")).toBe(2);
  });

  it("counts caught, fixed and stale apart", () => {
    const p = counts([
      e("caught", "boundary", "a.ts"),
      e("caught", "boundary", "b.ts"),
      e("fixed", "boundary", "a.ts"),
      e("stale", "boundary", "b.ts"),
    ]);
    expect(find(p, "crossings", null, "caught")).toBe(2);
    expect(find(p, "crossings", null, "fixed")).toBe(1);
    expect(find(p, "crossings", null, "stale")).toBe(1);
  });

  it("counts a timestamp in its UTC month", () => {
    const entries = [
      e("caught", "cycle", "a.ts", "2026-11-30T23:59:59.999Z"),
      e("caught", "cycle", "a.ts", "2026-12-01T00:00:00.000Z"),
      e("caught", "cycle", "a.ts", "not a date"),
    ];
    expect(find(counts(entries, undefined, "2026-11"), "cycles", null, "caught")).toBe(1);
    expect(find(counts(entries, undefined, "2026-12"), "cycles", null, "caught")).toBe(1);
  });

  it("takes the group from the first rules.json group that matches, null with no rules file or one that did not load", () => {
    const r = rules({ id: "web", glob: "packages/web/**" }, { id: "all", glob: "packages/**" });
    const entries = [
      e("caught", "boundary", "packages/web/src/a.ts"),
      e("caught", "boundary", "packages/api/b.ts"),
    ];
    const p = counts(entries, r);
    expect(find(p, "crossings", "web", "caught")).toBe(1);
    expect(find(p, "crossings", "all", "caught")).toBe(1);
    expect(find(p, "crossings", null, "caught")).toBe(0);
    // loadRules gives empty rules for a missing file and for one that does not load
    expect(find(counts(entries, emptyRules()), "crossings", null, "caught")).toBe(2);
    expect(find(counts(entries), "crossings", null, "caught")).toBe(2);
  });

  it("always has the four zero caught rows with group null", () => {
    const p = counts([]);
    expect(p.rows.map((r) => `${r.check}/${r.group}/${r.event}/${r.count}`)).toEqual([
      "crossings/null/caught/0",
      "cycles/null/caught/0",
      "duplicates/null/caught/0",
      "suppressions/null/caught/0",
    ]);
    expect(DriftCountsSchema.safeParse(p).success).toBe(true);
  });

  it("puts no path, key or session in the bytes", () => {
    const entries = [
      e("caught", "boundary", "packages/secret/src/payroll.ts", undefined, "abcdef0123456789"),
      { ...e("caught", "cycle", "packages/x/y.ts"), members: ["packages/x/y.ts", "packages/x/z.ts"] },
    ];
    const bytes = serializeDriftCounts(counts(entries, rules({ id: "secret", glob: "packages/secret/**" })));
    for (const forbidden of ["packages", "payroll", ".ts", "abcdef0123456789", "feedfacefeedface"])
      expect(bytes).not.toContain(forbidden);
    expect(bytes).toContain('"group":"secret"');
    expect(Object.keys(JSON.parse(bytes))).toEqual(["month", "source", "install", "rows"]);
  });

  it("gives the same bytes twice", () => {
    const entries = [
      e("caught", "boundary", "a.ts"),
      e("fixed", "duplicate", "b.ts"),
      e("caught", "cycle", "c.ts"),
    ];
    expect(serializeDriftCounts(counts(entries))).toBe(serializeDriftCounts(counts([...entries].reverse())));
  });
});
