import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capReprompts, MAX_REPROMPTS_PER_TURN } from "./wrapper.js";

const CI_LINE = (n: number) =>
  `CodePlumb: ${n} finding(s) marked Required in CI will fail this pull request's CodePlumb check until fixed or waived.\n`;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-cap-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Spends the turn's re-prompts, so the next one is past the cap. */
function spend(): void {
  for (let i = 0; i < MAX_REPROMPTS_PER_TURN; i++)
    capReprompts(dir, "s", i > 0, { kind: "reprompt", text: "x" });
}

describe("the Required in CI line at the re-prompt cap", () => {
  it("puts the CI line first when the cap turns a reprompt with required: 2 into context", () => {
    spend();
    expect(capReprompts(dir, "s", true, { kind: "reprompt", text: "note", required: 2 })).toEqual({
      kind: "context",
      text: `${CI_LINE(2)}note`,
    });
  });

  it("leaves the text alone with required: 0 or no required", () => {
    spend();
    expect(capReprompts(dir, "s", true, { kind: "reprompt", text: "note", required: 0 })).toEqual({
      kind: "context",
      text: "note",
    });
    expect(capReprompts(dir, "s", true, { kind: "reprompt", text: "note" })).toEqual({
      kind: "context",
      text: "note",
    });
  });

  it("returns the reprompt as is below the cap", () => {
    const re = { kind: "reprompt", text: "note", required: 3 } as const;
    expect(capReprompts(dir, "s", false, re)).toEqual(re);
    expect(capReprompts(dir, "s", true, re)).toEqual(re);
  });
});
