import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodePlumbConfig } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[][] = [];
/** Paths the base lists but cannot read (a failed `git show`, an `ls-tree` that still names them). */
const unreadable = new Set(["abc123:.codeplumb/rules.json"]);

vi.mock("node:child_process", () => ({
  spawnSync: (_cmd: string, args: string[]) => {
    calls.push(args);
    if (args.includes("cat-file")) return { status: 128, stdout: Buffer.alloc(0), error: undefined };
    if (args.includes("ls-tree")) {
      const asked = args.slice(args.indexOf("--") + 1);
      return { status: 0, stdout: asked.map((p) => `100644 blob abc123\t${p}\0`).join("") };
    }
    if (args.includes("show")) {
      const spec = args[args.indexOf("show") + 1] as string;
      return unreadable.has(spec)
        ? { status: 128, stdout: "", error: undefined }
        : { status: 0, stdout: "export const a = 1;\n", error: undefined };
    }
    return { status: 0, stdout: "abc123\n", error: undefined };
  },
}));

const { suppressionFindings } = await import("./suppressions.js");

let root: string;
beforeEach(() => {
  calls.length = 0;
  root = mkdtempSync(join(tmpdir(), "codeplumb-supp-rules-read-"));
  mkdirSync(join(root, "src"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a base rules.json that cannot be read", () => {
  it("is read once for the run, not once for each file; every file is reported as not evaluated", () => {
    const lookup = suppressionFindings(root, {} as CodePlumbConfig);
    for (let i = 0; i < 40; i++) {
      writeFileSync(join(root, `src/f${i}.ts`), "// @ts-ignore\nexport const a = 1;\n");
      expect(lookup(`src/f${i}.ts`)).toEqual([]);
      expect(lookup.unreadable?.(`src/f${i}.ts`)).toBe(true);
    }
    const rulesReads = calls.filter((a) => a.includes("show") && a.some((x) => x.endsWith("rules.json")));
    expect(rulesReads).toHaveLength(1);
    // Nothing else was asked of git for the files either: the lookup stopped at the unknown switch.
    expect(calls.filter((a) => a.includes("show") && a.some((x) => x.includes("src/f")))).toHaveLength(0);
  });
});
