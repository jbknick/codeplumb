import { describe, expect, it } from "vitest";
import { assertNoSource, UploadRefused } from "./guard.js";
import { type DriftCounts, DriftCountsSchema } from "./schemas.js";

const row = (check: string, group: string | null, event: string, count = 1) => ({
  check,
  group,
  event,
  count,
});
const local = (rows: unknown[] = [row("crossings", null, "caught", 4)]) => ({
  month: "2026-12",
  source: "local",
  install: "0123456789abcdef",
  rows,
});
const ci = (rows: unknown[] = [row("crossings", null, "blocked", 2)]) => ({
  month: "2026-12",
  source: "ci",
  rows,
});

describe("assertNoSource and drift counts", () => {
  it("accepts both payloads and the q record", () => {
    const p: DriftCounts = DriftCountsSchema.parse(local());
    expect(() => assertNoSource(p)).not.toThrow();
    expect(() => assertNoSource(ci())).not.toThrow();
    expect(() => assertNoSource({ t: "q", ...ci() })).not.toThrow();
  });
  it("refuses any key outside the fields, on the payload or a row", () => {
    expect(() => assertNoSource({ ...local(), path: "a" })).toThrow(UploadRefused);
    expect(() => assertNoSource(local([{ ...row("crossings", null, "caught"), file: "a.ts" }]))).toThrow(
      UploadRefused,
    );
    expect(() => assertNoSource({ ...ci(), install: "0123456789abcdef" })).toThrow(UploadRefused);
    expect(() => assertNoSource(local([row("crossings", "packages/api/src", "caught")]))).toThrow(
      UploadRefused,
    );
  });
});
