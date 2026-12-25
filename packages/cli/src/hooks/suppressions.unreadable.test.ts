import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { baseReader, CodePlumbConfig } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { suppressionFindings } from "./suppressions.js";

type Reader = ReturnType<typeof baseReader>;
const CAP = 50;
const OLD = "// @ts-ignore\nexport const a: number = 'x' as any;\n";
const NEW = `${OLD}// @ts-ignore\nexport const b = 1;\n`;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codeplumb-supp-unreadable-"));
  mkdirSync(join(root, "src"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A reader whose per-file reads ran out past `CAP` files: those answer "not readable"; a new file is known absent. */
function reader(): Reader {
  const index = (p: string): number => Number(/(\d+)\.ts$/.exec(p)?.[1] ?? -1);
  return {
    ref: "abc",
    read: () => undefined,
    tooLarge: () => false,
    lookUp: () => undefined,
    prefetch: () => undefined,
    notCompared: () => 0,
    readOutcome: (p: string) => {
      if (p.endsWith("brand-new.ts") || p.endsWith("ignore.json") || p.endsWith("rules.json"))
        return { ok: true as const, text: undefined };
      return index(p) < CAP ? { ok: true as const, text: OLD } : { ok: false as const };
    },
  } as Reader;
}

describe("suppression check with a base copy that cannot be read", () => {
  it("finds nothing for the 60 changed files that hold an old suppression, and says which were not read", () => {
    const lookup = suppressionFindings(root, {} as CodePlumbConfig, undefined, undefined, reader());
    for (let i = 0; i < 60; i++) {
      writeFileSync(join(root, `src/f${i}.ts`), OLD);
      expect(lookup(`src/f${i}.ts`)).toEqual([]);
      expect(lookup.unreadable?.(`src/f${i}.ts`)).toBe(i >= CAP);
    }
  });

  it("a file past the cap that really grew a suppression is not reported either: unknown is not new", () => {
    const lookup = suppressionFindings(root, {} as CodePlumbConfig, undefined, undefined, reader());
    writeFileSync(join(root, "src/f59.ts"), NEW);
    expect(lookup("src/f59.ts")).toEqual([]);
    writeFileSync(join(root, "src/f1.ts"), NEW);
    expect(lookup("src/f1.ts")).toHaveLength(1);
  });

  it("a file the base does not have is new, whatever the cap: its suppressions are reported", () => {
    const lookup = suppressionFindings(root, {} as CodePlumbConfig, undefined, undefined, reader());
    writeFileSync(join(root, "src/brand-new.ts"), OLD);
    expect(lookup("src/brand-new.ts").length).toBeGreaterThan(0);
    expect(lookup.unreadable?.("src/brand-new.ts")).toBe(false);
  });

  it("an unreadable base copy of rules.json finds nothing (the switch is unknown)", () => {
    const r = {
      ...reader(),
      readOutcome: (p: string) =>
        p.endsWith("rules.json") ? { ok: false as const } : { ok: true as const, text: undefined },
    } as Reader;
    const lookup = suppressionFindings(root, {} as CodePlumbConfig, undefined, undefined, r);
    writeFileSync(join(root, "src/brand-new.ts"), OLD);
    expect(lookup("src/brand-new.ts")).toEqual([]);
  });
});
