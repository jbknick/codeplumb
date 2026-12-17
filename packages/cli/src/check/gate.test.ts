import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { baselineText, cycleKey } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertTempHome } from "../hooks/testkit.js";
import { formatJson, formatSarif, formatText, runCheck } from "./run.js";

// The gate's suppression and ratchet rules, on temp git repos. Base commits are on `main`, the pull request is the
// work tree of branch `feature`; `now` is fixed so waivers expire the same way on every day.

const NOW = new Date("2026-12-11T12:00:00Z");
const GOOD_DAY = "2026-12-31";

let dir: string;
let repo: string;
const saved = { ...process.env };

const g = (...a: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const put = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const rulesOf = (checks: Record<string, string>): string =>
  JSON.stringify({ version: 2, groups: [], checks });
const waiversOf = (list: { key: string; check: string; reason: string; expires: string }[]): string =>
  JSON.stringify({ version: 1, waivers: list });
const B = "import { a } from './a';\nexport const b: number = typeof a === 'number' ? 1 : 2;\n";
const ACYC = "import { b } from './b';\nexport const a: number = 1 + (b ? 0 : 0);\n";
const FLAT = (n: string): string => `export const ${n} = 1;\n`;

/** A repo whose `main` commit holds `files`; the work then moves to branch `feature`. */
function makeRepo(files: Record<string, string>): void {
  g("init", "-b", "main");
  put("package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  g("add", "-A");
  g("commit", "-m", "base");
  g("checkout", "-b", "feature");
}

/** Adds a commit on main (the policy of the next run), then rebases `feature` over it. */
function onBase(files: Record<string, string>): void {
  const dirty = g("status", "--porcelain") !== "";
  if (dirty) g("stash", "-u");
  g("checkout", "main");
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  g("add", "-A");
  g("commit", "-m", "base policy");
  g("checkout", "feature");
  g("rebase", "main");
  if (dirty) g("stash", "pop");
}

let stderr: string[];
/** Runs the gate on the head. The pull request is committed first (the gate reads policy files at HEAD), unless `commit` is false. */
async function check(commit = true): ReturnType<typeof runCheck> {
  if (commit) {
    g("add", "-A");
    g("commit", "--allow-empty", "-m", "head");
  }
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((s) => {
    stderr.push(String(s));
    return true;
  });
  try {
    // As the Action runs it: the policy is exactly the base commit's.
    return await runCheck(repo, { base: "main", policyFrom: "main", now: NOW });
  } finally {
    vi.restoreAllMocks();
  }
}

const KEY = (r: Awaited<ReturnType<typeof runCheck>>, c: string, p?: string): string =>
  r.findings.find((f) => f.check === c && (p === undefined || f.path === p))?.key ?? "";
const messages = (r: Awaited<ReturnType<typeof runCheck>>, c: string): string[] =>
  r.findings.filter((f) => f.check === c).map((f) => f.message);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-gate-"));
  process.env.HOME = path.join(dir, "home");
  process.env.CLAUDE_PLUGIN_DATA = path.join(dir, "data");
  delete process.env.CODEX_HOME;
  assertTempHome();
  repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
});
afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const SUPP_BASE = { ".codeplumb/rules.json": rulesOf({ suppressions: "block" }), "src/util.ts": FLAT("one") };
const SUPP_HEAD = "export const one = 1;\n// @ts-ignore\nexport const two: number = 'x';\n";

describe("the gate and suppressions", () => {
  it("fails a pull request that adds @ts-ignore when the base says block", async () => {
    makeRepo(SUPP_BASE);
    put("src/util.ts", SUPP_HEAD);
    const r = await check();
    expect(r.blocking).toBe(1);
    expect(r.findings.find((f) => f.check === "suppression")?.mode).toBe("block");
  });

  it("still fails when the same pull request lowers suppressions in rules.json", async () => {
    makeRepo(SUPP_BASE);
    put("src/util.ts", SUPP_HEAD);
    put(".codeplumb/rules.json", rulesOf({ suppressions: "warn" }));
    const r = await check();
    expect(r.blocking).toBe(2);
    const blocking = r.findings.filter((f) => f.mode === "block" && f.status === "new").map((f) => f.message);
    expect(blocking.some((m) => m.includes("@ts-ignore"))).toBe(true);
    expect(blocking.some((m) => m.includes("rules.json checks.suppressions block -> warn"))).toBe(true);
    const policy = r.findings.filter((f) => f.check === "policy");
    expect(policy.map((f) => [f.mode, f.message])).toEqual([
      ["warn", `rules changed: the gate used the rules of ${g("rev-parse", "main").slice(0, 12)}`],
    ]);
  });

  it("never counts a waiver the pull request adds, only reports it as a warning", async () => {
    makeRepo(SUPP_BASE);
    put("src/util.ts", SUPP_HEAD);
    const key = KEY(await check(), "suppression");
    put(
      ".codeplumb/waivers.json",
      waiversOf([{ key, check: "suppression", reason: "generated file", expires: GOOD_DAY }]),
    );
    const r = await check();
    expect(r.blocking).toBe(1);
    expect(r.waived).toBe(0);
    expect(messages(r, "policy")).toEqual([
      `waiver added: ${key} (suppression), expires ${GOOD_DAY}: \`generated file\`; does not count until its pull request is merged to the base branch`,
    ]);
    expect(r.findings.filter((f) => f.check === "policy").every((f) => f.mode === "warn")).toBe(true);
    expect(r.findings.find((f) => f.key === key)?.status).toBe("new");
  });

  it("counts a waiver on the base, and ignores it past its expiry with one stderr line", async () => {
    makeRepo(SUPP_BASE);
    put("src/util.ts", SUPP_HEAD);
    const key = KEY(await check(), "suppression");
    onBase({
      ".codeplumb/waivers.json": waiversOf([
        { key, check: "suppression", reason: "generated", expires: GOOD_DAY },
      ]),
    });
    const ok = await check();
    expect(ok.blocking).toBe(0);
    expect(ok.waived).toBe(1);
    expect(messages(ok, "policy")).toEqual([]);
    expect(stderr.join("")).toBe("");
    onBase({
      ".codeplumb/waivers.json": waiversOf([
        { key, check: "suppression", reason: "generated", expires: "2026-12-10" },
      ]),
    });
    const late = await check();
    expect(late.blocking).toBe(1);
    expect(late.waived).toBe(0);
    expect(stderr.join("")).toBe(`check: waiver ${key} ignored: expired\n`);
  });

  it("blocks a deleted test file under suppressions block", async () => {
    makeRepo({ ...SUPP_BASE, "src/util.test.ts": "export const t = 1;\n" });
    fs.rmSync(path.join(repo, "src/util.test.ts"));
    const r = await check();
    expect(r.blocking).toBe(1);
    expect(messages(r, "suppression")[0]).toContain("test file deleted");
  });

  it("prints a waiver reason with backticks as one code span in text, JSON and SARIF", async () => {
    makeRepo(SUPP_BASE);
    put("src/util.ts", SUPP_HEAD);
    const key = KEY(await check(), "suppression");
    onBase({
      ".codeplumb/waivers.json": waiversOf([
        { key, check: "suppression", reason: "a `b` `c`", expires: GOOD_DAY },
      ]),
    });
    const r = await check();
    const span = "`a 'b' 'c'`";
    expect(formatText(r)).toContain(`  waived until ${GOOD_DAY}: ${span}\n`);
    expect(formatText(r)).toContain("(waived)");
    const j = JSON.parse(formatJson(r)) as { findings: { note?: string; level: string }[] };
    expect(j.findings.find((f) => f.note !== undefined)).toMatchObject({
      note: `waived until ${GOOD_DAY}: ${span}`,
      level: "note",
    });
    const sarif = JSON.parse(formatSarif(r, "1")) as {
      runs: { results: { level: string; message: { text: string } }[] }[];
    };
    const res = sarif.runs[0]?.results.find((x) => x.message.text.includes(span));
    expect(res?.level).toBe("note");
    expect(res?.message.text.match(/`/g)).toHaveLength(2);
  });
});

describe("policy files are read at HEAD, never from the working tree", () => {
  const msgs = (r: Awaited<ReturnType<typeof runCheck>>): string[] => messages(r, "policy");

  it("reports no policy finding for rules.json, waivers.json or baseline.json changed only in the working tree", async () => {
    makeRepo({ ...SUPP_BASE, "src/a.ts": FLAT("a"), "src/b.ts": FLAT("b") });
    put(".codeplumb/rules.json", rulesOf({ suppressions: "warn" }));
    put(
      ".codeplumb/waivers.json",
      waiversOf([{ key: "0123456789abcdef", check: "suppression", reason: "x", expires: GOOD_DAY }]),
    );
    put(
      ".codeplumb/baseline.json",
      baselineText({ version: 1, cycles: ["0123456789abcdef"], duplicates: [] }),
    );
    expect(msgs(await check(false))).toEqual([]);
  });

  it("reports each one once it is committed", async () => {
    makeRepo({ ...SUPP_BASE, "src/a.ts": FLAT("a"), "src/b.ts": FLAT("b") });
    put(".codeplumb/rules.json", rulesOf({ suppressions: "warn" }));
    put(
      ".codeplumb/waivers.json",
      waiversOf([{ key: "0123456789abcdef", check: "suppression", reason: "x", expires: GOOD_DAY }]),
    );
    put(
      ".codeplumb/baseline.json",
      baselineText({ version: 1, cycles: ["0123456789abcdef"], duplicates: [] }),
    );
    const m = msgs(await check());
    expect(m).toHaveLength(3);
    expect(m.some((x) => x.startsWith("rules changed:"))).toBe(true);
    expect(m.some((x) => x.startsWith("waiver added: 0123456789abcdef"))).toBe(true);
    expect(m).toContain("baseline changed: +1 cycle(s), +0 duplicate(s)");
  });
});

describe("quiet", () => {
  it("prints the stderr line for a bad waivers file, and none with quiet", async () => {
    makeRepo(SUPP_BASE);
    put(".codeplumb/waivers.json", "{broken");
    await check();
    expect(stderr.join("")).toMatch(/^check: waivers\.json is invalid: .*; added waivers ignored\n$/);
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
    stderr = [];
    await runCheck(repo, { base: "main", now: NOW, quiet: true });
    expect(stderr.join("")).toBe("");
  });
});

describe("the gate and the ratchet baseline", () => {
  const CYCLE_RULES = { ".codeplumb/rules.json": rulesOf({ cycles: "block" }) };

  it("lets a pull request edit a file of a baselined cycle, and blocks one that adds a file to it", async () => {
    const key = cycleKey(["src/a.ts", "src/b.ts"]);
    makeRepo({
      ...CYCLE_RULES,
      ".codeplumb/baseline.json": baselineText({ version: 1, cycles: [key], duplicates: [] }),
      "src/a.ts": ACYC,
      "src/b.ts": B,
    });
    put("src/a.ts", `${ACYC}export const more = 2;\n`);
    const edit = await check();
    expect(edit.blocking).toBe(0);
    expect(edit.existing).toBe(1);
    expect(edit.existingBy).toEqual({ cycles: 1, duplicates: 0 });
    expect(edit.findings.filter((f) => f.check === "cycle")).toEqual([]);
    put(
      "src/a.ts",
      "import { b } from './b';\nimport { c } from './c';\nexport const a: number = 1 + (b ? 0 : c);\n",
    );
    put("src/c.ts", "import { a } from './a';\nexport const c: number = typeof a === 'number' ? 1 : 2;\n");
    const grown = await check();
    expect(grown.blocking).toBe(1);
    expect(grown.existing).toBe(0);
  });

  it("warns that a pull request grew baseline.json, and its new cycle still blocks", async () => {
    makeRepo({ ...CYCLE_RULES, "src/a.ts": FLAT("a"), "src/b.ts": FLAT("b") });
    put("src/a.ts", ACYC);
    put("src/b.ts", B);
    const key = cycleKey(["src/a.ts", "src/b.ts"]);
    put(".codeplumb/baseline.json", baselineText({ version: 1, cycles: [key], duplicates: [] }));
    const r = await check();
    expect(r.blocking).toBe(1);
    expect(r.existing).toBe(0);
    expect(messages(r, "policy")).toEqual(["baseline changed: +1 cycle(s), +0 duplicate(s)"]);
  });

  it("with an invalid baseline.json on the base, warns and does not block an edit of an existing cycle's file", async () => {
    makeRepo({
      ...CYCLE_RULES,
      ".codeplumb/baseline.json": "{ this is not json",
      "src/a.ts": ACYC,
      "src/b.ts": B,
    });
    put("src/a.ts", `${ACYC}export const more = 2;\n`);
    const r = await check();
    expect(r.blocking).toBe(0);
    expect(r.findings.every((f) => f.mode !== "block")).toBe(true);
    expect(stderr.join("")).toContain("baseline.json is invalid: not JSON; cycles and duplicates only warn");
  });

  it("with an invalid baseline.json, a cycle that holds a file the pull request adds still blocks", async () => {
    makeRepo({
      ...CYCLE_RULES,
      ".codeplumb/baseline.json": "{ this is not json",
      "src/a.ts": FLAT("a"),
    });
    put("src/a.ts", "import { c } from './c';\nexport const a: number = 1 + (c ? 0 : 0);\n");
    put("src/c.ts", "import { a } from './a';\nexport const c: number = typeof a === 'number' ? 1 : 2;\n");
    const r = await check();
    expect(r.blocking).toBe(1);
    expect(r.findings.find((x) => x.check === "cycle")?.mode).toBe("block");
    expect(stderr.join("")).toContain("baseline.json is invalid: not JSON");
  });

  it("with an invalid baseline.json, a cycle made only of files the base has is a warning with a note", async () => {
    makeRepo({
      ...CYCLE_RULES,
      ".codeplumb/baseline.json": "{ this is not json",
      "src/a.ts": FLAT("a"),
      "src/b.ts": FLAT("b"),
    });
    put("src/a.ts", ACYC);
    put("src/b.ts", B);
    const r = await check();
    expect(r.blocking).toBe(0);
    const f = r.findings.find((x) => x.check === "cycle");
    expect(f?.mode).toBe("warn");
    expect(f?.note).toContain("baseline.json is invalid");
  });

  it("treats a baseline.json of the wrong shape like invalid JSON", async () => {
    makeRepo({
      ...CYCLE_RULES,
      ".codeplumb/baseline.json": '{"version":1,"cycles":"x"}',
      "src/a.ts": ACYC,
      "src/b.ts": B,
    });
    put("src/a.ts", `${ACYC}export const more = 2;\n`);
    const r = await check();
    expect(r.blocking).toBe(0);
    expect(stderr.join("")).toMatch(/check: baseline\.json is invalid: .*; cycles and duplicates only warn/);
  });

  it("with an invalid baseline.json, a suppression at block still blocks", async () => {
    makeRepo({
      ".codeplumb/rules.json": rulesOf({ suppressions: "block", cycles: "block" }),
      ".codeplumb/baseline.json": "{ this is not json",
      "src/util.ts": FLAT("one"),
    });
    put("src/util.ts", SUPP_HEAD);
    const r = await check();
    expect(r.blocking).toBe(1);
    expect(r.findings.find((f) => f.check === "suppression")?.mode).toBe("block");
  });

  it("with an invalid baseline.json, a duplicate at block in an existing file is a warning; in an added file it blocks", async () => {
    const SUM = (n: string): string =>
      `export function ${n}(rows: { id: number; total: number }[]): number {\n  let sum = 0;\n  for (const row of rows) {\n    if (row.total > 0) sum += row.total * 2 + row.id;\n  }\n  return sum;\n}\n`;
    makeRepo({
      ".codeplumb/rules.json": rulesOf({ duplicates: "block" }),
      ".codeplumb/baseline.json": "{ this is not json",
      "src/rows.ts": SUM("summarizeRows"),
      "src/orders.ts": FLAT("one"),
    });
    put("src/orders.ts", `${FLAT("one")}${SUM("summarizeOrders")}`);
    const old = await check();
    const dup = old.findings.find((f) => f.check === "duplicate");
    expect(dup?.mode).toBe("warn");
    expect(dup?.note).toContain("baseline.json is invalid");
    expect(old.blocking).toBe(0);
    put("src/fresh.ts", SUM("summarizeFresh"));
    const fresh = await check();
    expect(fresh.findings.find((f) => f.check === "duplicate" && f.path === "src/fresh.ts")?.mode).toBe(
      "block",
    );
  });

  it("says nothing about the baseline when the file is missing, and still blocks an edit of an old cycle", async () => {
    makeRepo({ ...CYCLE_RULES, "src/a.ts": ACYC, "src/b.ts": B });
    put("src/a.ts", `${ACYC}export const more = 2;\n`);
    const r = await check();
    expect(r.blocking).toBe(1);
    expect(stderr.join("")).not.toContain("only warn");
  });

  it("blocks a new 2-file cycle when the base has cycles block and no baseline.json", async () => {
    makeRepo({ ...CYCLE_RULES, "src/a.ts": FLAT("a"), "src/b.ts": FLAT("b") });
    put("src/a.ts", ACYC);
    put("src/b.ts", B);
    const r = await check();
    expect(r.blocking).toBe(1);
    expect(r.findings.find((f) => f.check === "cycle")?.key).toBe(cycleKey(["src/a.ts", "src/b.ts"]));
  });
});
