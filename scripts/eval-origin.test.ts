import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  countRanks,
  formatTable,
  insideRepo,
  locateCause,
  missesExpected,
  type Pair,
  type PairResult,
  pairsFileSchema,
  parseArgs,
  percentile,
  readPairs,
  readState,
  realSteps,
  reportFileName,
  reusable,
  runAll,
  type Steps,
  saveReport,
  summarize,
  withResult,
  writeState,
} from "./eval-origin.js";

const tmp = mkdtempSync(join(tmpdir(), "eval-origin-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const hex = (n: number) => n.toString(16).padStart(40, "0");
function pair(n: number, expected: number | null = 1): Pair {
  return {
    id: `acme/widget#${n}`,
    repo: "acme/widget",
    clone_url: "https://github.com/acme/widget.git",
    fix_pr: n,
    fix_base_sha: hex(n),
    fix_head_sha: hex(n + 1000),
    cause_pr: n + 100,
    cause_sha: hex(n + 2000),
    expected_rank: expected,
  };
}

const cand = (pr: number | null, sha: string) => ({ pr, sha });

describe("pairs file", () => {
  const file = readPairs();

  it("holds 30 pairs with only repository, numbers and commit ids", () => {
    expect(file.pairs).toHaveLength(30);
    for (const p of file.pairs) expect(Object.keys(p).sort()).toEqual(Object.keys(pair(1)).sort());
  });

  it("expects 19 at rank 1, 25 in the top 2, 28 in ranks 1 to 9 and 29 anywhere", () => {
    expect(file.expected).toEqual({ rank_1: 19, top_2: 25, ranks_1_to_9: 28, any_rank: 29 });
    expect(countRanks(file.pairs.map((p) => p.expected_rank))).toEqual(file.expected);
  });

  it("rejects an expected count that the ranks do not give", () => {
    const r = pairsFileSchema.safeParse({
      v: 1,
      expected: { rank_1: 2, top_2: 1, ranks_1_to_9: 1, any_rank: 1 },
      pairs: [pair(1, 1)],
    });
    expect(r.success).toBe(false);
  });

  it("rejects a bad id, a clone url that is not the repository's, an unknown key and a repeated id", () => {
    const good = { v: 1, expected: { rank_1: 1, top_2: 1, ranks_1_to_9: 1, any_rank: 1 } };
    expect(pairsFileSchema.safeParse({ ...good, pairs: [pair(1)] }).success).toBe(true);
    expect(pairsFileSchema.safeParse({ ...good, pairs: [{ ...pair(1), id: "acme/widget#2" }] }).success).toBe(
      false,
    );
    expect(
      pairsFileSchema.safeParse({ ...good, pairs: [{ ...pair(1), clone_url: "https://example.com/x.git" }] })
        .success,
    ).toBe(false);
    expect(pairsFileSchema.safeParse({ ...good, pairs: [{ ...pair(1), title: "x" }] }).success).toBe(false);
    expect(
      pairsFileSchema.safeParse({
        ...good,
        expected: { rank_1: 2, top_2: 2, ranks_1_to_9: 2, any_rank: 2 },
        pairs: [pair(1), pair(1)],
      }).success,
    ).toBe(false);
  });
});

describe("rank of the cause", () => {
  const p = pair(5);
  it("counts likely first, then possible, from 1", () => {
    const report = {
      likely: [cand(1, hex(1))],
      possible: [cand(2, hex(2)), cand(p.cause_pr, hex(77))],
    };
    expect(locateCause(report, p)).toEqual({ rank: 3, section: "possible" });
    expect(locateCause({ likely: [cand(p.cause_pr, hex(9))], possible: [] }, p)).toEqual({
      rank: 1,
      section: "likely",
    });
  });

  it("finds a cause with no pull request number by its commit", () => {
    const report = { likely: [], possible: [cand(null, p.cause_sha)] };
    expect(locateCause(report, p)).toEqual({ rank: 1, section: "possible" });
  });

  it("is null when the cause is absent", () => {
    expect(locateCause({ likely: [cand(1, hex(1))], possible: [] }, p)).toBeNull();
  });
});

describe("summary and table", () => {
  const result = (n: number, rank: number | null, report: number): PairResult => ({
    id: pair(n).id,
    fix_head_sha: pair(n).fix_head_sha,
    cause_pr: pair(n).cause_pr,
    rank,
    section: rank === null ? null : rank <= 2 ? "likely" : "possible",
    index_seconds: 10,
    report_seconds: report,
  });
  const ranks = [1, 2, 5, 12, null];
  const results = ranks.map((r, i) => result(i + 1, r, (i + 1) * 2));

  it("counts ranks 1, 1 to 2, 1 to 9 and any", () => {
    expect(countRanks(ranks)).toEqual({ rank_1: 1, top_2: 2, ranks_1_to_9: 3, any_rank: 4 });
    expect(summarize(results)).toMatchObject({ total: 5, rank_1: 1, top_2: 2, ranks_1_to_9: 3, any_rank: 4 });
  });

  it("gives percentiles by nearest rank", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 90)).toBe(5);
    expect(summarize(results)).toMatchObject({ time_p50: 6, time_p90: 10, time_max: 10 });
  });

  it("prints a row per pair, the counts, the times and every difference from the expected rank", () => {
    const pairs = [1, 2, 3, 4, 5].map((n) => pair(n, [1, 2, 5, 3, null][n - 1] ?? null));
    const text = formatTable(pairs, results);
    expect(text).toContain("acme/widget#1");
    expect(text).toMatch(/rank 1:\s+1 of 5 \(expected 1 of 5\)/);
    expect(text).toMatch(/top 2:\s+2 of 5/);
    expect(text).toMatch(/ranks 1 to 9:\s+3 of 5/);
    expect(text).toMatch(/any rank:\s+4 of 5/);
    expect(text).toContain("report time:   p50 6.0 s, p90 10.0 s, max 10.0 s");
    expect(text).toContain("differences:   1");
    expect(text).toContain("acme/widget#4: rank 12, expected 3");
    expect(text.split("\n").filter((l) => l.endsWith("*"))).toHaveLength(1);
  });

  it("says when fewer pairs ran than there are", () => {
    const pairs = [1, 2, 3].map((n) => pair(n));
    expect(formatTable(pairs, results.slice(0, 1))).toContain("pairs run:     1 of 3");
  });

  it("flags a count below the expected one and an incomplete run", () => {
    const pairs = [1, 2].map((n) => pair(n, 1));
    const expected = countRanks([1, 1]);
    expect(missesExpected(pairs, [result(1, 1, 1), result(2, 1, 1)], expected)).toBe(false);
    expect(missesExpected(pairs, [result(1, 1, 1), result(2, 3, 1)], expected)).toBe(true);
    expect(missesExpected(pairs, [result(1, 1, 1)], expected)).toBe(true);
  });
});

describe("resume", () => {
  const pairs = [1, 2, 3].map((n) => pair(n));
  const done = (p: Pair, rank: number | null = 1): PairResult => ({
    id: p.id,
    fix_head_sha: p.fix_head_sha,
    cause_pr: p.cause_pr,
    rank,
    section: "likely",
    index_seconds: 1,
    report_seconds: 1,
  });

  it("round-trips the state file and treats a missing file as empty", () => {
    const f = join(tmp, "results.json");
    expect(readState(f)).toEqual([]);
    writeState(f, [done(pairs[0] as Pair)]);
    expect(readState(f)).toEqual([done(pairs[0] as Pair)]);
  });

  it("reuses a pair of the same fix head and cause, not a changed one", () => {
    const p = pairs[0] as Pair;
    expect(reusable(p, [done(p)], undefined)).toBeDefined();
    expect(reusable({ ...p, fix_head_sha: hex(1) }, [done(p)], undefined)).toBeUndefined();
    expect(reusable({ ...p, cause_pr: 99 }, [done(p)], undefined)).toBeUndefined();
  });

  it("needs the saved report when reports are saved", () => {
    const p = pairs[0] as Pair;
    const dir = join(tmp, "reports-resume");
    mkdirSync(dir, { recursive: true });
    expect(reusable(p, [done(p)], dir)).toBeUndefined();
    writeFileSync(join(dir, reportFileName(p)), "{}\n");
    expect(reusable(p, [done(p)], dir)).toBeDefined();
  });

  it("keeps the order of the pairs when a result is added", () => {
    const state = withResult(pairs, [done(pairs[2] as Pair)], done(pairs[0] as Pair));
    expect(state.map((r) => r.id)).toEqual([pairs[0]?.id, pairs[2]?.id]);
    expect(withResult(pairs, state, done(pairs[0] as Pair, 4)).find((r) => r.id === pairs[0]?.id)?.rank).toBe(
      4,
    );
  });

  function fakeSteps(log: string[], failOn?: string, free: () => number = () => 1e12): Steps {
    let t = 0;
    return {
      async prepare(p) {
        log.push(`prepare ${p.fix_pr}`);
        return "/dir";
      },
      async index(p) {
        t += 4000;
        log.push(`index ${p.fix_pr}`);
      },
      async origin(p) {
        t += 1500;
        if (p.id === failOn) throw new Error("boom\nsecond line");
        return JSON.stringify({ likely: [], possible: [cand(p.cause_pr, hex(1))] });
      },
      cleanup(p) {
        log.push(`cleanup ${p.fix_pr}`);
      },
      now: () => t,
      freeBytes: free,
    };
  }

  it("runs the pairs not done, records each at once and skips the finished ones", async () => {
    const log: string[] = [];
    const written: number[] = [];
    const first = await runAll(pairs, pairs, fakeSteps(log), {
      state: [done(pairs[0] as Pair)],
      onResult: (s) => written.push(s.length),
    });
    expect(log.filter((l) => l.startsWith("index"))).toEqual(["index 2", "index 3"]);
    expect(log.filter((l) => l.startsWith("cleanup"))).toEqual(["cleanup 2", "cleanup 3"]);
    expect(written).toEqual([2, 3]);
    expect(first.results.map((r) => r.id)).toEqual(pairs.map((p) => p.id));
    expect(first.results[1]).toMatchObject({
      rank: 1,
      section: "possible",
      index_seconds: 4,
      report_seconds: 1.5,
    });
  });

  it("goes on after a pair fails, reports it with its first line, and leaves it out of the results", async () => {
    const log: string[] = [];
    const out = await runAll(pairs, pairs, fakeSteps(log, pairs[1]?.id), { state: [] });
    expect(out.failed).toEqual([{ id: pairs[1]?.id, message: "boom" }]);
    expect(out.results.map((r) => r.id)).toEqual([pairs[0]?.id, pairs[2]?.id]);
    expect(log).toContain("cleanup 2");
  });

  it("stops before a pair when free space is under the limit, and keeps what finished", async () => {
    const log: string[] = [];
    const gib = 1024 ** 3;
    const frees = [50 * gib, 29 * gib];
    const out = await runAll(
      pairs,
      pairs,
      fakeSteps(log, undefined, () => frees.shift() ?? 0),
      {
        state: [],
        minFreeGb: 30,
      },
    );
    expect(out.results.map((r) => r.id)).toEqual([pairs[0]?.id]);
    expect(out.stopped).toMatch(/stopped before acme\/widget#2: 29\.0 GiB free, under the limit of 30 GiB/);
    expect(log.filter((l) => l.startsWith("prepare"))).toEqual(["prepare 1"]);
  });

  it("does not check free space when the limit is 0", async () => {
    const out = await runAll(
      pairs,
      pairs,
      fakeSteps([], undefined, () => 0),
      { state: [], minFreeGb: 0 },
    );
    expect(out.stopped).toBeUndefined();
    expect(out.results).toHaveLength(3);
  });

  it("runs only the selected pair", async () => {
    const log: string[] = [];
    const out = await runAll(pairs, [pairs[1] as Pair], fakeSteps(log), { state: [] });
    expect(out.results).toHaveLength(1);
    expect(log.filter((l) => l.startsWith("prepare"))).toEqual(["prepare 2"]);
  });
});

describe("--save-reports", () => {
  it("writes the report as <owner>__<name>-<fix pr>.json and adds a newline", () => {
    const p = pair(7);
    const dir = join(tmp, "reports");
    const file = saveReport(dir, p, '{"v":1}');
    expect(file).toBe(join(dir, "acme__widget-7.json"));
    expect(readFileSync(file, "utf8")).toBe('{"v":1}\n');
  });

  it("refuses a directory inside this repository", () => {
    expect(() => saveReport(join(process.cwd(), "reports-out"), pair(7), "{}")).toThrow(
      /inside this repository/,
    );
    expect(insideRepo(tmp)).toBe(false);
  });

  it("saves the report of every pair run, and running again with the files present skips them", async () => {
    const pairs = [pair(1), pair(2)];
    const dir = join(tmp, "reports-run");
    let t = 0;
    const steps: Steps = {
      async prepare() {
        return "/dir";
      },
      async index() {
        t += 1000;
      },
      async origin(p) {
        t += 1000;
        return JSON.stringify({ likely: [cand(p.cause_pr, hex(1))], possible: [] });
      },
      cleanup() {},
      now: () => t,
      freeBytes: () => 1e12,
    };
    const first = await runAll(pairs, pairs, steps, { state: [], saveDir: dir });
    for (const p of pairs) expect(existsSync(join(dir, reportFileName(p)))).toBe(true);
    const steps2 = { ...steps, prepare: async () => Promise.reject(new Error("must not run")) };
    const again = await runAll(pairs, pairs, steps2, { state: first.results, saveDir: dir });
    expect(again.failed).toEqual([]);
    expect(again.results).toHaveLength(2);
  });
});

describe("arguments", () => {
  it("reads the flags and defaults the cache outside the repository", () => {
    const a = parseArgs(
      ["--pair", "a/b#1", "--save-reports", "/x", "--fresh", "--check", "--max-seconds", "90"],
      {},
    );
    expect(a).toMatchObject({ pair: "a/b#1", saveReports: "/x", fresh: true, check: true, maxSeconds: 90 });
    expect(insideRepo(a.cache)).toBe(false);
    expect(parseArgs([], { CODEPLUMB_ORIGIN_CACHE: "/c" })).toMatchObject({
      cache: "/c",
      minFreeGb: 30,
      noPrecise: false,
    });
    expect(parseArgs(["--min-free-gb", "0", "--no-precise"], {})).toMatchObject({
      minFreeGb: 0,
      noPrecise: true,
    });
    expect(parseArgs(["--cache", "/d"], { CODEPLUMB_ORIGIN_CACHE: "/c" }).cache).toBe("/d");
  });

  it("rejects an unknown flag, a missing value and a bad --max-seconds", () => {
    expect(() => parseArgs(["--nope"], {})).toThrow(/unknown argument/);
    expect(() => parseArgs(["--pair"], {})).toThrow(/needs a value/);
    expect(() => parseArgs(["--pair", "--fresh"], {})).toThrow(/needs a value/);
    expect(() => parseArgs(["--max-seconds", "0"], {})).toThrow(/1 to 600/);
    expect(() => parseArgs(["--min-free-gb", "x"], {})).toThrow(/whole number/);
  });
});

describe("real steps on a local repository (no network)", () => {
  it("clones in full, checks the fix head out, runs the CLI in it and removes the scratch data", async () => {
    const src = join(tmp, "src");
    mkdirSync(src);
    const git = (...a: string[]) =>
      execFileSync("git", ["-C", src, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], {
        encoding: "utf8",
      }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(src, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(src, "a.txt"), "two\n");
    git("commit", "-q", "-am", "second (#2)");
    const head = git("rev-parse", "HEAD");
    // A fake CLI: `index` writes a file into CLAUDE_PLUGIN_DATA, `origin` prints a report naming its arguments.
    const cli = join(tmp, "fake-cli.mjs");
    writeFileSync(
      cli,
      `import { writeFileSync, readFileSync } from "node:fs";
const [cmd, range] = process.argv.slice(2);
const data = process.env.CLAUDE_PLUGIN_DATA;
if (cmd === "index") writeFileSync(data + "/indexed", readFileSync("a.txt", "utf8") + process.argv.slice(3).join(" ") + "|" + process.env.GOCACHE + "|" + process.env.GOMODCACHE + "|" + process.env.TMPDIR);
else process.stdout.write(JSON.stringify({ range, indexed: readFileSync(data + "/indexed", "utf8"), likely: [{ pr: 41, sha: "${"0".repeat(40)}" }], possible: [{ pr: null, sha: "${"1".repeat(40)}" }] }) + "\\n");
`,
    );
    const cache = join(tmp, "cache");
    const p: Pair = {
      ...pair(2),
      id: "local/src#2",
      repo: "local/src",
      clone_url: `file://${src}`,
      fix_base_sha: base,
      fix_head_sha: head,
      cause_pr: 41,
      cause_sha: "2".repeat(40),
    };
    const steps = realSteps(cache, cli, undefined, true);
    const dir = await steps.prepare(p);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("two\n");
    expect(
      execFileSync("git", ["-C", dir, "rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).trim(),
    ).toBe("false");
    await steps.index(p, dir);
    const report = JSON.parse(await steps.origin(p, dir)) as { range: string; indexed: string };
    expect(report.range).toBe(`${base}...${head}`);
    expect(report.indexed).toBe(
      `two\n--no-precise|${join(cache, "go-build")}|${join(cache, "go-mod")}|${join(cache, "tmp")}`,
    );
    expect(steps.freeBytes()).toBeGreaterThan(0);
    steps.cleanup(p);
    expect(existsSync(join(cache, "data", "local__src-2"))).toBe(false);
    // a second prepare reuses the clone and refuses a first parent that is not the recorded base
    await expect(steps.prepare({ ...p, fix_base_sha: "3".repeat(40) })).rejects.toThrow(/first parent/);
  });
});
