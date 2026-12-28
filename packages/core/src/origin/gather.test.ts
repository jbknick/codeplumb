import { BugOriginReportSchema, canonicalReportJson } from "@codeplumb/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { buildOriginReport, type OriginInput } from "./gather.js";
import { OriginError, OriginGitError, runGit } from "./git.js";
import { MAX_REPORT_BYTES } from "./rank.js";
import { buildIndexedHistory, CHAIN_FILES, type IndexedHistory, replaceLine } from "./testindex.js";
import type { CommitSpec, HistoryStep } from "./testkit.js";

const made: IndexedHistory[] = [];
afterEach(() => {
  for (const h of made.splice(0)) h.cleanup();
});
async function scenario(steps: HistoryStep[]): Promise<IndexedHistory> {
  const h = await buildIndexedHistory(steps);
  made.push(h);
  return h;
}

const JOIN = '  const joined = words.join("-");';
const JOIN_FILTERED = '  const joined = words.filter(Boolean).join("-");';
const SLUG = "src/slug.ts";
/** The chain project, one pull request per function (each changes one line), then the fix of `slugify`. */
function chainSteps(extra: HistoryStep[] = [], fixFiles?: Record<string, string>): HistoryStep[] {
  const slug2 = replaceLine(CHAIN_FILES[SLUG] as string, JOIN, JOIN_FILTERED);
  const normalize3 = replaceLine(
    CHAIN_FILES["src/normalize.ts"] as string,
    'normalize("NFKD")',
    'normalize("NFC")',
  );
  const strip4 = replaceLine(
    CHAIN_FILES["src/strip.ts"] as string,
    't.replace(/\\s+/g, " ")',
    't.replace(/\\s+/g, "_")',
  );
  const fold5 = replaceLine(CHAIN_FILES["src/fold.ts"] as string, "t.toLowerCase()", "t.toLocaleLowerCase()");
  return [
    { label: "p1", message: "Initial project (#1)", files: CHAIN_FILES },
    { label: "p2", message: "Skip empty words when joining (#2)", files: { [SLUG]: slug2 } },
    { label: "p3", message: "Use NFC (#3)", files: { "src/normalize.ts": normalize3 } },
    { label: "p4", message: "Underscore for runs (#4)", files: { "src/strip.ts": strip4 } },
    { label: "p5", message: "Locale lower case (#5)", files: { "src/fold.ts": fold5 } },
    {
      label: "fix",
      message: "Fix slugify keeping empty words out (#6)",
      files: fixFiles ?? {
        [SLUG]: replaceLine(
          slug2,
          JOIN_FILTERED,
          '  const joined = words.filter((w) => w !== "").join("-");',
        ),
      },
    },
    ...extra,
  ];
}

function input(h: IndexedHistory, over: Partial<OriginInput> = {}): OriginInput {
  return {
    paths: h.paths,
    store: h.store,
    base: h.shas.p5 as string,
    head: h.shas.fix as string,
    fix: { kind: "pr", pr: 6, untrusted_title: "Fix slugify keeping empty words out" },
    cliVersion: "0.0.0-test",
    ...over,
  };
}

const all = (r: { likely: unknown[]; possible: unknown[] }) =>
  [...r.likely, ...r.possible] as import("@codeplumb/protocol").Candidate[];
const byKey = (r: { likely: unknown[]; possible: unknown[] }, key: string) =>
  all(r).find((c) => c.key === key);

describe("buildOriginReport on a chain of calls", () => {
  it("finds the change that edited the fixed function, with both blame and history, as one candidate", async () => {
    const h = await scenario(chainSteps());
    const report = await buildOriginReport(input(h));
    expect(BugOriginReportSchema.safeParse(report).success).toBe(true);
    expect(report.targets.map((t) => [t.name, t.path])).toEqual([["slugify", SLUG]]);
    expect(report.targets_total).toBe(1);
    expect(report.fix).toMatchObject({ kind: "pr", pr: 6, base: h.shas.p5, head: h.shas.fix });
    expect(report.fix.date).toBe(
      `${new Date(Number(h.git(["log", "-1", "--format=%ct", h.shas.fix as string])) * 1000).toISOString().slice(0, 19)}Z`,
    );
    expect(report.blame).toEqual({ mode: "changed", fixed_lines: 1, blamed_lines: 1 });
    const two = report.likely[0];
    expect(two).toMatchObject({
      key: "pr:2",
      pr: 2,
      untrusted_title: "Skip empty words when joining",
      match: "changed",
      hop: 0,
      blame: { lines: 1, share: 1, adjacent_lines: 0 },
      via: [{ name: "slugify", path: SLUG }],
    });
    expect(two?.age_days).toBe(4);
    expect(all(report).filter((c) => c.key === "pr:2")).toHaveLength(1);
  });

  it("does not list the fix's own pull request", async () => {
    const h = await scenario(chainSteps());
    const report = await buildOriginReport(input(h));
    expect(byKey(report, "pr:6")).toBeUndefined();
  });

  it("reaches code the fixed function depends on: direct at hop 1, potential at hops 2 and 3", async () => {
    const h = await scenario(chainSteps());
    const report = await buildOriginReport(input(h));
    expect(byKey(report, "pr:3")).toMatchObject({
      match: "direct",
      hop: 1,
      blame: null,
      via: [{ name: "normalize", path: "src/normalize.ts" }],
    });
    expect(byKey(report, "pr:5")).toMatchObject({
      match: "potential",
      hop: 2,
      via: [{ name: "fold", path: "src/fold.ts" }],
    });
    expect(byKey(report, "pr:4")).toMatchObject({
      match: "potential",
      hop: 3,
      via: [{ name: "strip", path: "src/strip.ts" }],
    });
    expect(report.computed).toEqual({
      cli_version: "0.0.0-test",
      graph: "deterministic",
      order: "blame-history-v1",
    });
    expect(report.limits).toEqual({ history_skipped: 0 });
    expect(report.candidates_total).toBe(5);
    expect(report.likely.map((c) => c.key)).toEqual(["pr:2", "pr:1"]);
    expect(report.possible.map((c) => c.key)).toEqual(["pr:3", "pr:5", "pr:4"]);
  });

  it("gives the same bytes on every run and for any pool size, and carries the context it is given", async () => {
    const h = await scenario(chainSteps());
    const ctx = { context: { direct: 3, potential: 9 } };
    const a = await buildOriginReport(input(h, ctx));
    const b = await buildOriginReport(input(h, ctx));
    const one = await buildOriginReport(input(h, ctx), { poolSize: 1 });
    expect(canonicalReportJson(b)).toBe(canonicalReportJson(a));
    expect(canonicalReportJson(one)).toBe(canonicalReportJson(a));
    expect(a.context).toEqual({ direct: 3, potential: 9 });
    expect((await buildOriginReport(input(h))).context).toBeNull();
  });

  it("reports the phases it ran through onTiming and keeps them out of the report", async () => {
    const h = await scenario(chainSteps());
    const seen: string[] = [];
    const report = await buildOriginReport(input(h), {
      onTiming: (name, ms) => void (ms >= 0 && seen.push(name)),
    });
    expect(seen).toEqual(["targets", "blame", "history", "mapping", "assemble"]);
    expect(JSON.stringify(report)).not.toMatch(/timing|"ms"/);
  });

  it("skips one history call that never returns and says so, keeping everything else", async () => {
    const h = await scenario(chainSteps());
    const stall: typeof runGit = (cwd, args, opts) =>
      args.some((a) => a.endsWith(":src/normalize.ts"))
        ? new Promise(() => undefined)
        : runGit(cwd, args, opts);
    const report = await buildOriginReport(input(h), { runGit: stall, callTimeoutMs: 100 });
    expect(report.limits.history_skipped).toBe(1);
    expect(byKey(report, "pr:3")).toBeUndefined();
    expect(byKey(report, "pr:5")).toBeDefined();
    expect(byKey(report, "pr:4")).toBeDefined();
    expect(report.likely.map((c) => c.key)).toEqual(["pr:2", "pr:1"]);
  });

  it("skips all history when the deadline has passed but still returns the blame", async () => {
    const h = await scenario(chainSteps());
    const report = await buildOriginReport(input(h, { maxSeconds: 0 }));
    expect(report.limits.history_skipped).toBe(4); // slugify and its three dependencies
    expect(report.likely.map((c) => [c.key, c.match])).toEqual([["pr:2", null]]);
    expect(report.candidates_total).toBe(1);
    expect(BugOriginReportSchema.safeParse(report).success).toBe(true);
  });

  it("throws git_failed with git's message when every history call fails", async () => {
    const h = await scenario(chainSteps());
    const fail: typeof runGit = (_cwd, args) =>
      Promise.reject(new OriginGitError("git_failed", args[0] ?? "", "fatal: no such path"));
    await expect(buildOriginReport(input(h), { runGit: fail })).rejects.toMatchObject({
      code: "git_failed",
      message: "git log failed: fatal: no such path",
    });
  });

  it("keeps counting skips when only some calls fail", async () => {
    const h = await scenario(chainSteps());
    const fail: typeof runGit = (cwd, args, opts) =>
      args.some((a) => a.endsWith(":src/fold.ts"))
        ? Promise.reject(new OriginGitError("git_failed", "log", "fatal: bad range"))
        : runGit(cwd, args, opts);
    expect((await buildOriginReport(input(h), { runGit: fail })).limits.history_skipped).toBe(1);
  });

  it("counts a failed history call as skipped too", async () => {
    const h = await scenario(chainSteps());
    const fail: typeof runGit = (cwd, args, opts) =>
      args.some((a) => a.endsWith(":src/fold.ts"))
        ? Promise.reject(new OriginError("git_output_too_large", "too much"))
        : runGit(cwd, args, opts);
    const report = await buildOriginReport(input(h), { runGit: fail });
    expect(report.limits.history_skipped).toBe(1);
  });
});

describe("an index that is not at HEAD", () => {
  it("refuses with stale_index when a commit came after the index was built", async () => {
    const h = await scenario(chainSteps());
    const normalize = CHAIN_FILES["src/normalize.ts"] as string;
    h.git(["checkout", "-q", "-b", "extra"]);
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    writeFileSync(join(h.dir, "src/normalize.ts"), `// a\n// b\n// c\n${normalize}`);
    h.git(["add", "-A"]);
    h.git(["-c", "user.name=T", "-c", "user.email=t@e.x", "commit", "-q", "-m", "Comments (#9)"]);
    const err = await buildOriginReport(input(h, { headIsCheckout: true })).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "stale_index" });
    expect((err as Error).message).toMatch(/sync the index first/);
  });
});

describe("uncommitted edits", () => {
  it("leaves out closure nodes in a file with uncommitted edits, and marks the report truncated", async () => {
    const h = await scenario(chainSteps());
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    writeFileSync(join(h.dir, "src/fold.ts"), `// edit\n${CHAIN_FILES["src/fold.ts"]}`);
    const report = await buildOriginReport(input(h));
    expect(byKey(report, "pr:3")).toMatchObject({ hop: 1 });
    expect(byKey(report, "pr:5")).toBeUndefined();
    expect(byKey(report, "pr:4")).toBeUndefined(); // reached only through fold
    expect(report.truncated).toBe(true);
  });
});

describe("a fix that is not at the checkout", () => {
  const later = (): HistoryStep[] => [
    {
      label: "later",
      message: "Later tweak to normalize (#7)",
      files: {
        "src/normalize.ts": replaceLine(
          CHAIN_FILES["src/normalize.ts"] as string,
          'normalize("NFKD")',
          'normalize("NFD")',
        ),
      },
    },
  ];

  it("refuses with head_mismatch when the checkout is not the fix head", async () => {
    const h = await scenario(chainSteps(later()));
    const err = await buildOriginReport(input(h)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OriginError);
    expect(err).toMatchObject({
      code: "head_mismatch",
      message: `the checkout is at ${(h.shas.later as string).slice(0, 7)}, not the fix head ${(h.shas.fix as string).slice(0, 7)}`,
    });
  });

  it("with headIsCheckout reports the fix head and its date, reads the closure at the checkout and drops what came after the base", async () => {
    const h = await scenario(chainSteps(later()));
    const report = await buildOriginReport(input(h, { headIsCheckout: true }));
    expect(report.fix.head).toBe(h.shas.fix);
    expect(report.fix.date).toBe(
      `${new Date(Number(h.git(["log", "-1", "--format=%ct", h.shas.fix as string])) * 1000).toISOString().slice(0, 19)}Z`,
    );
    expect(report.limits.history_skipped).toBe(0);
    expect(byKey(report, "pr:7")).toBeUndefined(); // came after the base
    expect(byKey(report, "pr:3")).toMatchObject({ match: "direct", hop: 1 });
    expect(report.likely[0]).toMatchObject({ key: "pr:2", age_days: 4 });
  });

  it("refuses a pull request fix without its number and a head that does not fit the kind", async () => {
    const h = await scenario(chainSteps());
    await expect(
      buildOriginReport(input(h, { fix: { kind: "pr", pr: null, untrusted_title: null } })),
    ).rejects.toMatchObject({ code: "bad_ref" });
    await expect(
      buildOriginReport(input(h, { fix: { kind: "working", pr: null, untrusted_title: null } })),
    ).rejects.toMatchObject({ code: "bad_ref" });
  });
});

describe("other shapes of fix", () => {
  it("gives a report with no causes, not an error, for a fix that changes only a submodule", async () => {
    const h = await scenario([
      {
        label: "p1",
        message: "Initial project (#1)",
        files: CHAIN_FILES,
        submodules: { "vendored/lib": "a".repeat(40) },
      },
      { label: "fix", message: "Move the library (#6)", submodules: { "vendored/lib": "b".repeat(40) } },
    ]);
    const report = await buildOriginReport(input(h, { base: h.shas.p1 as string }));
    expect(BugOriginReportSchema.safeParse(report).success).toBe(true);
    expect(report.blame).toEqual({ mode: "none", fixed_lines: 0, blamed_lines: 0 });
    expect(report.target_files).toEqual([]);
    expect([...report.likely, ...report.possible]).toEqual([]);
  });

  it("finds the change a rename followed: the function moved files after the culprit change", async () => {
    const slug2 = replaceLine(CHAIN_FILES[SLUG] as string, JOIN, JOIN_FILTERED);
    const h = await scenario([
      { label: "p1", message: "Initial project (#1)", files: CHAIN_FILES },
      { label: "p2", message: "Skip empty words when joining (#2)", files: { [SLUG]: slug2 } },
      { label: "p3", message: "Move the slug module (#3)", renames: { [SLUG]: "src/slugify.ts" } },
      {
        label: "fix",
        message: "Split on any space (#4)",
        files: { "src/slugify.ts": replaceLine(slug2, 'base.split(" ")', "base.split(/ +/)") },
      },
    ]);
    const report = await buildOriginReport(
      input(h, { base: h.shas.p3 as string, fix: { kind: "pr", pr: 4, untrusted_title: null } }),
    );
    expect(report.targets.map((t) => t.path)).toEqual(["src/slugify.ts"]);
    // the fixed line was written by the first pull request; the second only shows in the function's history
    expect(byKey(report, "pr:2")).toMatchObject({ match: "changed", hop: 0, blame: null });
    expect(byKey(report, "pr:1")).toMatchObject({ blame: { lines: 1, share: 1, adjacent_lines: 0 } });
  });

  it("falls back to the files when the fix changed no function", async () => {
    const h = await scenario([
      {
        label: "p1",
        message: "Initial config (#1)",
        files: { "config/settings.json": '{\n  "retries": 2,\n  "timeout": 5\n}\n' },
      },
      {
        label: "p2",
        message: "Longer timeout (#2)",
        files: { "config/settings.json": '{\n  "retries": 2,\n  "timeout": 10\n}\n' },
      },
      {
        label: "fix",
        message: "Fix the timeout (#3)",
        files: { "config/settings.json": '{\n  "retries": 2,\n  "timeout": 30\n}\n' },
      },
    ]);
    const report = await buildOriginReport(
      input(h, { base: h.shas.p2 as string, fix: { kind: "pr", pr: 3, untrusted_title: null } }),
    );
    expect(report.targets).toEqual([]);
    expect(report.targets_total).toBe(0);
    expect(report.target_files).toEqual(["config/settings.json"]);
    expect(report.computed.graph).toBe("none");
    expect(report.likely[0]).toMatchObject({
      key: "pr:2",
      match: "file",
      hop: 0,
      via: [{ name: "config/settings.json", path: "config/settings.json" }],
      blame: { lines: 1, share: 1 },
    });
    expect(byKey(report, "pr:1")).toMatchObject({ match: "file", hop: 0, blame: null });
  });

  it("blames the lines around a fix that only adds code", async () => {
    const slug2 = replaceLine(CHAIN_FILES[SLUG] as string, JOIN, JOIN_FILTERED);
    const h = await scenario(
      chainSteps([], {
        [SLUG]: replaceLine(
          slug2,
          '  const words = base.split(" ");',
          '  if (base === "") return "";\n  const words = base.split(" ");',
        ),
      }),
    );
    const report = await buildOriginReport(input(h));
    expect(report.blame.mode).toBe("adjacent");
    expect(report.blame.fixed_lines).toBe(0);
    expect(report.blame.blamed_lines).toBeGreaterThan(0);
    const withBlame = all(report).filter((c) => c.blame !== null);
    expect(withBlame.length).toBeGreaterThan(0);
    for (const c of withBlame) expect(c.blame?.adjacent_lines).toBe(c.blame?.lines);
    expect(report.targets.map((t) => t.name)).toEqual(["slugify"]);
  });

  it("lists 20 targets and counts all 21", async () => {
    const fns = (n: number) =>
      Array.from(
        { length: 21 },
        (_, i) => `export function f${String(i).padStart(2, "0")}(): number {\n  return ${n};\n}\n`,
      ).join("\n");
    const h = await scenario([
      { label: "p1", message: "Many functions (#1)", files: { "src/many.ts": fns(1) } },
      { label: "fix", message: "Return two everywhere (#2)", files: { "src/many.ts": fns(2) } },
    ]);
    const report = await buildOriginReport(
      input(h, { base: h.shas.p1 as string, fix: { kind: "pr", pr: 2, untrusted_title: null } }),
    );
    expect(report.targets).toHaveLength(20);
    expect(report.targets_total).toBe(21);
    expect(report.targets.map((t) => t.name)).toEqual(
      Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, "0")}`),
    );
    expect(report.likely[0]).toMatchObject({ key: "pr:1", match: "changed" });
  });

  it("reads a working-tree fix against HEAD", async () => {
    const h = await scenario(chainSteps().slice(0, 5));
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const slug2 = replaceLine(CHAIN_FILES[SLUG] as string, JOIN, JOIN_FILTERED);
    writeFileSync(
      join(h.dir, SLUG),
      replaceLine(slug2, JOIN_FILTERED, '  const joined = words.filter((w) => w).join("-");'),
    );
    const report = await buildOriginReport(
      input(h, { base: "HEAD", head: null, fix: { kind: "working", pr: null, untrusted_title: null } }),
    );
    expect(report.fix).toMatchObject({ kind: "working", head: null, pr: null, base: h.shas.p5 });
    expect(report.likely[0]).toMatchObject({ key: "pr:2", match: "changed" });
    expect(BugOriginReportSchema.safeParse(report).success).toBe(true);
  });
});

describe("hostile text", () => {
  it("carries a commit subject with markup and control characters only in untrusted_title, cut to the schema limit", async () => {
    const hostile = `<script>alert(1)</script> \u001b[31m\u0007 [click](http://evil.example) ${"x".repeat(300)}`;
    const steps = chainSteps();
    (steps[1] as CommitSpec).message = `${hostile} (#2)`;
    const h = await scenario(steps);
    const report = await buildOriginReport(input(h));
    const two = byKey(report, "pr:2");
    expect(two?.untrusted_title).toHaveLength(200);
    expect(two?.untrusted_title.startsWith("<script>alert(1)</script> \u001b[31m\u0007")).toBe(true);
    expect(BugOriginReportSchema.safeParse(report).success).toBe(true);
    // everything outside that one field is free of the text
    const text = canonicalReportJson(report).replace(JSON.stringify(two?.untrusted_title), '""');
    expect(text).not.toContain("<script>");
    expect(text).not.toContain("evil.example");
    expect(Buffer.byteLength(canonicalReportJson(report))).toBeLessThanOrEqual(MAX_REPORT_BYTES);
  });
});
