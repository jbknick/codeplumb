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
});
