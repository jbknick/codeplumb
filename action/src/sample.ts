// Typed sample inputs for the Action's tests: the shapes of `codeplumb review --json` and `codeplumb duplicates --json`,
// checked against the real types by tsc, so a change to either output breaks the build here first.
import type { BugOriginReport, Candidate } from "../../packages/protocol/src/origin.js";
import type { DuplicatesJson, ReviewJson } from "./comment.js";

const SHA_BASE = "a".repeat(40);
const SHA_HEAD = "b".repeat(40);

export function sampleReview(
  over: { symbols?: number; consumersPer?: number; nameLength?: number } = {},
): ReviewJson {
  const n = over.symbols ?? 2;
  const per = over.consumersPer ?? 3;
  const pad = "x".repeat(over.nameLength ?? 0);
  const changed: ReviewJson["changes"] = [];
  const consumers: NonNullable<ReviewJson["impact"]>["consumers"] = [];
  for (let i = 0; i < n; i++) {
    const path = `packages/app/src/feature${i}${pad}.ts`;
    const id = `sym:repo:${path}#doThing${i}${pad}`;
    const side = {
      id,
      path,
      line: 10 + i,
      endLine: 12 + i,
      signature: "(a: string) => string",
      exactHash: `h${i}`,
      kind: "function" as const,
      exported: true,
      complexity: 3,
    };
    changed.push({
      id,
      kind: i % 2 === 0 ? "modified" : "added",
      before: i % 2 === 0 ? side : undefined,
      after: side,
      signatureChanged: i % 2 === 0,
      exportedChanged: false,
      locDelta: 4,
    });
    const make = (hop: number, k: number) => ({
      id: `sym:repo:apps/web/src/use${i}-${k}-${hop}${pad}.ts#caller${k}`,
      name: `caller${k}${pad}`,
      kind: "function",
      path: `apps/web/src/use${i}-${k}-${hop}${pad}.ts`,
      line: k + 1,
      workspace: "web",
      hop,
      uses: ["calls" as const],
      crosses: hop === 1 ? ["workspace" as const] : [],
      via: hop === 1 ? undefined : `sym:repo:apps/web/src/use${i}-0-1.ts#caller0`,
    });
    consumers.push({
      id,
      target: "symbol",
      direct: Array.from({ length: Math.min(per, 200) }, (_, k) => make(1, k)),
      directTotal: per,
      potential: Array.from({ length: Math.min(per, 200) }, (_, k) => make(2, k)),
      potentialTotal: per,
      reachable: [],
      reachableTotal: 0,
      hubs: [],
    });
  }
  return {
    base: SHA_BASE,
    head: SHA_HEAD,
    mergeBase: SHA_BASE,
    files: [{ path: "packages/app/src/feature0.ts", status: "M" }],
    changes: changed,
    importChanges: [],
    impact: {
      changed,
      callersByHop: [],
      reachable: { total: 0, byHop: [] },
      hubs: [],
      crossings: changed
        .slice(0, 12)
        .map((c) => ({ from: c.id, to: `sym:repo:apps/web/src/a.ts#a`, kind: "workspace" as const })),
      risk: {
        score: 45,
        level: "medium",
        reasons: ["signature changed on an exported symbol (+30)", "3 direct callers (+15)"],
      },
      notes: [
        "New function sym:repo:a.ts#f duplicates sym:repo:b.ts#f (exact, score 1.00).",
        "Removed export x is still used.",
      ],
      consumers,
    },
  };
}

export function sampleDuplicates(clusters = 1): DuplicatesJson {
  const member = (path: string, name: string, keep: boolean, id: string) => ({
    id,
    name,
    kind: "function",
    path,
    line: 3,
    endLine: 9,
    loc: 7,
    workspaceId: null,
    exported: true,
    fanIn: 1,
    tier: keep ? null : ("exact" as const),
    score: keep ? null : 1,
    keep,
  });
  const out: DuplicatesJson["clusters"] = [];
  for (let i = 0; i < clusters; i++) {
    out.push({
      id: `c${i}`,
      tier: "exact",
      tiers: { exact: 1, near: 0, code_vector: 0, semantic: 0 },
      size: 2,
      loc: 14,
      rank: 28,
      keep: `sym:repo:packages/app/src/feature${i}.ts#doThing${i}`,
      keepReason: "most callers",
      workspaces: [],
      members: [
        member(
          `packages/app/src/feature${i}.ts`,
          `doThing${i}`,
          true,
          `sym:repo:packages/app/src/feature${i}.ts#doThing${i}`,
        ),
        member(
          `packages/lib/src/old${i}.ts`,
          `doThing${i}`,
          false,
          `sym:repo:packages/lib/src/old${i}.ts#doThing${i}`,
        ),
      ],
      links: [],
    });
  }
  return {
    summary: { clusters, functions: clusters * 2, duplicateLines: clusters * 7, crossWorkspace: 0 },
    clusters: out,
  };
}

/** A candidate cause of a bug fix, as `codeplumb origin --json` prints one; the fields in `over` replace the defaults. */
export function sampleCandidate(over: Partial<Candidate> = {}): Candidate {
  const pr = over.pr === undefined ? 40 : over.pr;
  const sha = over.sha ?? "c".repeat(40);
  return {
    key: pr === null ? `sha:${sha}` : `pr:${pr}`,
    pr,
    sha,
    untrusted_title: "Add the slug cache",
    merged_at: "2026-03-04T05:06:07Z",
    age_days: 12,
    blame: { lines: 6, share: 0.75, adjacent_lines: 0 },
    match: "changed",
    hop: 0,
    via: [{ name: "slugify", path: "packages/utils/src/slug.ts" }],
    ...over,
  };
}

/** The report of `codeplumb origin --pr 7 --json`: two likely causes and four possible ones, unless `over` says otherwise. */
export function sampleOriginReport(over: Partial<BugOriginReport> = {}): BugOriginReport {
  const likely = over.likely ?? [
    sampleCandidate({ pr: 40, sha: "1".repeat(40), untrusted_title: "Add the slug cache" }),
    sampleCandidate({
      pr: 38,
      sha: "2".repeat(40),
      untrusted_title: "Rename the slug helpers",
      merged_at: "2026-02-20T01:02:03Z",
      blame: { lines: 2, share: 0.25, adjacent_lines: 0 },
      match: "direct",
      hop: 1,
      via: [{ name: "normalize", path: "packages/utils/src/normalize.ts" }],
    }),
  ];
  const possible = over.possible ?? [
    sampleCandidate({
      pr: 35,
      sha: "3".repeat(40),
      untrusted_title: "Speed up the router",
      blame: null,
      match: "potential",
      hop: 2,
      via: [{ name: "route", path: "packages/web/src/route.ts" }],
    }),
    sampleCandidate({
      pr: 31,
      sha: "4".repeat(40),
      untrusted_title: "Move the helpers",
      blame: null,
      match: "file",
      hop: 0,
      via: [],
    }),
    sampleCandidate({
      pr: null,
      sha: "5".repeat(40),
      untrusted_title: "Tidy the imports",
      blame: null,
      match: "potential",
      hop: 3,
      via: [{ name: "load", path: "a.ts" }],
    }),
    sampleCandidate({
      pr: 20,
      sha: "6".repeat(40),
      untrusted_title: "Early cleanup",
      blame: null,
      match: "file",
      hop: 0,
      via: [],
    }),
  ];
  const total = over.candidates_total ?? likely.length + possible.length;
  return {
    v: 1,
    fix: {
      kind: "pr",
      pr: 7,
      base: "a".repeat(40),
      head: "b".repeat(40),
      date: "2026-03-16T00:00:00Z",
      untrusted_title: "fix: keep underscores in slugs",
    },
    targets: [
      {
        id: "sym:repo:packages/utils/src/slug.ts#slugify",
        name: "slugify",
        path: "packages/utils/src/slug.ts",
        line: 2,
      },
    ],
    targets_total: 1,
    target_files: [],
    blame: { mode: "changed", fixed_lines: 8, blamed_lines: 8 },
    likely,
    possible,
    candidates_total: total,
    truncated: false,
    no_likely_reason: likely.length > 0 ? null : total === 0 ? "no_candidates" : "weak_evidence",
    context: { direct: 1, potential: 0 },
    limits: { history_skipped: 0 },
    computed: { cli_version: "0.0.0", graph: "deterministic", order: "blame-history-v1" },
    ...over,
  };
}
