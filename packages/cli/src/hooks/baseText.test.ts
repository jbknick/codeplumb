import type { baseReader, CodePlumbConfig } from "@codeplumb/core";
import { describe, expect, it } from "vitest";
import { suppressionFindings } from "./suppressions.js";

type Reader = ReturnType<typeof baseReader>;
const fake = (outcome: ReturnType<Reader["readOutcome"]>): Reader =>
  ({
    ref: "abc",
    read: () => undefined,
    tooLarge: () => false,
    lookUp: () => undefined,
    prefetch: () => undefined,
    notCompared: () => 0,
    readOutcome: () => outcome,
  }) as Reader;

describe("SuppressionLookup.baseText", () => {
  const look = (r: Reader) =>
    suppressionFindings("/x", {} as CodePlumbConfig, undefined, undefined, r).baseText;

  it("a base without the file gives no text", () => {
    expect(look(fake({ ok: true, text: undefined }))?.("src/a.ts")).toEqual({ text: undefined });
  });
  it("a base with the file gives its text", () => {
    expect(look(fake({ ok: true, text: "x\n" }))?.("src/a.ts")).toEqual({ text: "x\n" });
  });
  it("a read that failed or timed out gives nothing to compare with, not an absent file", () => {
    expect(look(fake({ ok: false }))?.("src/a.ts")).toBeUndefined();
  });
  it("no base gives nothing to compare with", () => {
    const none = { ...fake({ ok: true, text: undefined }), ref: undefined } as Reader;
    expect(look(none)?.("src/a.ts")).toBeUndefined();
  });
  it("reads a moved file at its old path, through a chain of moves", () => {
    const asked: string[] = [];
    const r = {
      ...fake({ ok: true, text: "x\n" }),
      readOutcome: (p: string) => {
        asked.push(p);
        return { ok: true as const, text: "x\n" };
      },
    } as Reader;
    const moves = new Map([
      ["src/a.ts", "src/b.ts"],
      ["src/b.ts", "src/c.ts"],
    ]);
    const lookup = suppressionFindings("/x", {} as CodePlumbConfig, moves, undefined, r);
    lookup.baseText?.("src/c.ts");
    lookup.baseText?.("src/z.ts");
    expect(asked).toEqual(["src/a.ts", "src/z.ts"]);
    expect(lookup.baseOf?.("src/c.ts")).toBe("src/a.ts");
  });

  describe("baseOf", () => {
    const of = (moves: [string, string][]) =>
      suppressionFindings(
        "/x",
        {} as CodePlumbConfig,
        new Map(moves),
        undefined,
        fake({ ok: true, text: "" }),
      ).baseOf;
    it("resolves a swap of two files to the other one", () => {
      const f = of([
        ["a.ts", "b.ts"],
        ["b.ts", "a.ts"],
      ]);
      expect(f?.("a.ts")).toBe("b.ts");
      expect(f?.("b.ts")).toBe("a.ts");
    });
    it("follows a chain a to b to c", () => {
      const f = of([
        ["a.ts", "b.ts"],
        ["b.ts", "c.ts"],
      ]);
      expect(f?.("c.ts")).toBe("a.ts");
      expect(f?.("b.ts")).toBe("a.ts");
    });
    it("a longer cycle, a chain over 8 hops and a path that was never moved give the path itself", () => {
      const cycle = of([
        ["a.ts", "b.ts"],
        ["b.ts", "c.ts"],
        ["c.ts", "a.ts"],
      ]);
      expect(cycle?.("a.ts")).toBe("a.ts");
      const long = of(Array.from({ length: 12 }, (_, i): [string, string] => [`f${i}.ts`, `f${i + 1}.ts`]));
      expect(long?.("f12.ts")).toBe("f12.ts");
      expect(of([["a.ts", "b.ts"]])?.("never.ts")).toBe("never.ts");
    });
  });
});
