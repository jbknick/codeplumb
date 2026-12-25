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
  it("a read that failed or timed out is unreadable, not an absent file", () => {
    expect(look(fake({ ok: false }))?.("src/a.ts")).toBe("unreadable");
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
});
