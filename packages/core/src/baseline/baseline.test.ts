import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { baselineGrowth, inBaseline, parseBaseline, writeBaseline } from "./baseline.js";
import { BASELINE_FILE } from "./schema.js";

const A = "aaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbb";
const C = "cccccccccccccccc";
let dir: string | undefined;
afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("baseline file", () => {
  it("gives an empty baseline for missing text", () => {
    expect(parseBaseline(undefined)).toEqual({ baseline: { version: 1, cycles: [], duplicates: [] } });
  });

  it("gives an empty baseline and an error for invalid JSON and never throws", () => {
    for (const text of ["{", "", "null", "[]", '{"version":2,"cycles":[],"duplicates":[]}']) {
      const r = parseBaseline(text);
      expect(r.baseline).toEqual({ version: 1, cycles: [], duplicates: [] });
      expect(r.error).toMatch(/^baseline\.json is invalid: /);
    }
  });

  it("refuses a key that is not 16 hex characters and an unknown field", () => {
    const bad = (cycles: string[]) => JSON.stringify({ version: 1, cycles, duplicates: [] });
    for (const k of ["short", "ABCDEFABCDEFABCD", "src/a.ts", `${A}0`]) {
      expect(parseBaseline(bad([k])).error).toMatch(/^baseline\.json is invalid: cycles/);
    }
    expect(
      parseBaseline(JSON.stringify({ version: 1, cycles: [], duplicates: [], paths: [] })).error,
    ).toBeDefined();
    expect(parseBaseline(bad([A, B])).error).toBeUndefined();
  });

  it("writes sorted, unique keys with 2-space indent and a trailing newline, byte-stable", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-baseline-"));
    writeBaseline(dir, { version: 1, cycles: [C, A, C], duplicates: [B] });
    const first = fs.readFileSync(path.join(dir, BASELINE_FILE), "utf8");
    expect(first).toBe(
      `{\n  "version": 1,\n  "cycles": [\n    "${A}",\n    "${C}"\n  ],\n  "duplicates": [\n    "${B}"\n  ]\n}\n`,
    );
    writeBaseline(dir, parseBaseline(first).baseline);
    expect(fs.readFileSync(path.join(dir, BASELINE_FILE), "utf8")).toBe(first);
  });

  it("maps cycle and duplicate to their lists and is false for any other check", () => {
    const b = { version: 1 as const, cycles: [A], duplicates: [B] };
    expect(inBaseline(b, "cycle", A)).toBe(true);
    expect(inBaseline(b, "cycle", B)).toBe(false);
    expect(inBaseline(b, "duplicate", B)).toBe(true);
    expect(inBaseline(b, "duplicate", A)).toBe(false);
    expect(inBaseline(b, "boundary", A)).toBe(false);
  });

  it("lists only the keys the head adds, sorted", () => {
    const base = { version: 1 as const, cycles: [A], duplicates: [] };
    const head = { version: 1 as const, cycles: [C, A, B], duplicates: [B] };
    expect(baselineGrowth(base, head)).toEqual({ cycles: [B, C], duplicates: [B] });
    expect(baselineGrowth(head, base)).toEqual({ cycles: [], duplicates: [] });
  });
});
