import { describe, expect, it } from "vitest";
import type { ReviewDiff, SymbolChange, SymbolSide } from "../review/diff.js";
import type { Impact } from "../review/impact.js";
import { type HealthDeltaInput, healthDelta } from "./delta.js";

const side = (path: string, name: string, hash: string): SymbolSide => ({
  id: `sym:repo:${path}#${name}`,
  path,
  line: 1,
  endLine: 1,
  signature: "()",
  exactHash: hash,
  kind: "function",
  exported: true,
  complexity: 1,
});
const change = (
  kind: SymbolChange["kind"],
  before: SymbolSide | undefined,
  after: SymbolSide | undefined,
): SymbolChange => ({
  id: (after ?? before)?.id ?? "",
  kind,
  ...(before === undefined ? {} : { before }),
  ...(after === undefined ? {} : { after }),
  signatureChanged: false,
  exportedChanged: false,
  locDelta: 0,
});

const diffOf = (changes: SymbolChange[], files: ReviewDiff["files"] = []): ReviewDiff => ({
  base: "main",
  head: "feature",
  mergeBase: "0".repeat(40),
  files,
  changes,
  importChanges: [],
});
const impactOf = (over: Partial<Impact> = {}): Impact => ({
  changed: [],
  callersByHop: [],
  crossings: [],
  risk: { level: "low", score: 0, reasons: [] } as unknown as Impact["risk"],
  notes: [],
  consumers: [],
  reachable: { total: 0, byHop: [] },
  hubs: [],
  ...over,
});
const inputOf = (over: Partial<HealthDeltaInput> = {}): HealthDeltaInput => ({
  diff: diffOf([]),
  impact: impactOf(),
  dupsHead: new Set(),
  headExactHashes: new Set(),
  groupOfFile: () => null,
  ...over,
});

describe("healthDelta", () => {
  it("is all zeros and no areas for an empty change", () => {
    expect(healthDelta(inputOf())).toEqual({
      dup_added: 0,
      dup_removed: 0,
      crossings_added: 0,
      radius_direct: 0,
      radius_potential: 0,
      radius_reachable: 0,
      areas: [],
    });
  });

  it("dup_added counts added and modified symbols that are members of a duplicate group at the head", () => {
    const added = change("added", undefined, side("a.ts", "added", "h1"));
    const modified = change("modified", side("b.ts", "mod", "h2"), side("b.ts", "mod", "h3"));
    const notDup = change("added", undefined, side("c.ts", "fresh", "h4"));
    const removed = change("removed", side("d.ts", "gone", "h5"), undefined);
    const renamed = change("renamed", side("e.ts", "old", "h6"), side("e.ts", "new", "h6"));
    const out = healthDelta(
      inputOf({
        diff: diffOf([added, modified, notDup, removed, renamed]),
        dupsHead: new Set([
          added.after?.id as string,
          // a modified function that is already in a group still counts: the pull request edits a duplicate member
          modified.after?.id as string,
          removed.before?.id as string,
          renamed.after?.id as string,
        ]),
      }),
    );
    expect(out.dup_added).toBe(2);
  });

  it("dup_removed counts a removed or rewritten function whose exact code still exists at the head", () => {
    const removedWithCopy = change("removed", side("a.ts", "f", "copy"), undefined);
    const removedAlone = change("removed", side("b.ts", "g", "unique"), undefined);
    const rewrittenWithCopy = change("modified", side("c.ts", "h", "copy2"), side("c.ts", "h", "new2"));
    const rewrittenAlone = change("modified", side("d.ts", "i", "unique2"), side("d.ts", "i", "new3"));
    const sameHash = change("modified", side("e.ts", "j", "copy"), side("e.ts", "j", "copy"));
    const added = change("added", undefined, side("f.ts", "k", "copy"));
    const moved = change("moved", side("g.ts", "l", "copy"), side("h.ts", "l", "copy"));
    const out = healthDelta(
      inputOf({
        diff: diffOf([
          removedWithCopy,
          removedAlone,
          rewrittenWithCopy,
          rewrittenAlone,
          sameHash,
          added,
          moved,
        ]),
        headExactHashes: new Set(["copy", "copy2"]),
      }),
    );
    // the removal and the rewrite whose old code is still at the head; not a removal with no copy, a modified symbol
    // that kept its hash, an added symbol or a move
    expect(out.dup_removed).toBe(2);
  });

  it("crossings_added is the number of crossings in the blast radius", () => {
    const crossings = [
      { from: "ws:a", to: "ws:b", kind: "workspace" as const },
      { from: "ws:b", to: "ws:c", kind: "app" as const },
      { from: "ws:c", to: "ws:d", kind: "client_server" as const },
    ];
    expect(healthDelta(inputOf({ impact: impactOf({ crossings }) })).crossings_added).toBe(3);
  });

  it("counts the radius by distinct id: hop 1, hops 2 and 3 together, and the reachable total", () => {
    const impact = impactOf({
      callersByHop: [
        { hop: 1, ids: ["a", "b", "c"] },
        { hop: 2, ids: ["d", "e"] },
        { hop: 3, ids: ["f", "e"] },
      ],
      reachable: { total: 21, byHop: [{ hop: 4, count: 21 }] },
    });
    const out = healthDelta(inputOf({ impact }));
    expect(out).toMatchObject({ radius_direct: 3, radius_potential: 3, radius_reachable: 21 });
  });

  it("areas: the distinct non-null groups of the head-side path of every change and file, sorted", () => {
    const seen: string[] = [];
    const groups: Record<string, string | null> = {
      "web/a.ts": "default:web",
      "web/b.ts": "default:web",
      "lib/c.ts": "default:lib",
      "old/gone.ts": "default:old",
      "none/x.ts": null,
      "files/only.ts": "default:files",
    };
    const modified = change("modified", side("moved-from.ts", "m", "x"), side("web/a.ts", "m", "y"));
    const added = change("added", undefined, side("lib/c.ts", "n", "z"));
    const removed = change("removed", side("old/gone.ts", "o", "w"), undefined);
    const noGroup = change("added", undefined, side("none/x.ts", "p", "v"));
    const out = healthDelta(
      inputOf({
        diff: diffOf(
          [modified, added, removed, noGroup],
          [
            { path: "web/b.ts", status: "M" },
            { path: "files/only.ts", status: "A" },
          ],
        ),
        groupOfFile: (p) => {
          seen.push(p);
          return groups[p] ?? null;
        },
      }),
    );
    expect(out.areas).toEqual(["default:files", "default:lib", "default:old", "default:web"]);
    // the head-side path of a modified change is asked, not the path before it
    expect(seen).not.toContain("moved-from.ts");
  });

  it("areas is cut to 500, keeping the first ones in order", () => {
    const files = Array.from({ length: 600 }, (_, i) => ({ path: `p${i}.ts`, status: "A" as const }));
    const out = healthDelta(
      inputOf({ diff: diffOf([], files), groupOfFile: (p) => `g${p.slice(1, -3).padStart(4, "0")}` }),
    );
    expect(out.areas).toHaveLength(500);
    expect(out.areas[0]).toBe("g0000");
    expect(out.areas).toEqual([...out.areas].sort());
  });

  it("the same input gives the same bytes", () => {
    const input = inputOf({
      diff: diffOf([change("added", undefined, side("web/a.ts", "n", "z"))]),
      groupOfFile: () => "default:web",
    });
    expect(JSON.stringify(healthDelta(input))).toBe(JSON.stringify(healthDelta(input)));
  });
});
