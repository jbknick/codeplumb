import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({ heal: undefined as undefined | (() => Promise<never>) }));
vi.mock("@codeplumb/core", async (orig) => {
  const actual = await orig<typeof import("@codeplumb/core")>();
  return { ...actual, heal: (...a: Parameters<typeof actual.heal>) => seam.heal?.() ?? actual.heal(...a) };
});

import { catchKey, type Group, resolvePaths } from "@codeplumb/core";
import { registerCheck } from "../commands/check.js";
import { assertTempHome } from "../hooks/testkit.js";
import { seedTeamCache } from "../testing/teamCacheSeed.js";
import { CheckFailure, CheckUsageError, formatJson, formatSarif, formatText, runCheck } from "./run.js";
import { toSarif } from "./sarif.js";
import { validateSchema } from "./schemaCheck.js";

const schema = JSON.parse(
  fs.readFileSync(new URL("./testdata/sarif-schema-2.1.0.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

let dir: string;
let repo: string;
const saved = { ...process.env };
// The object the process started with: a child is looked up with its PATH, also after `process.env` is replaced below.
const startEnv = process.env;
const setPath = (value: string | undefined): void => {
  startEnv.PATH = value;
  process.env.PATH = value;
};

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

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-check-"));
  process.env.HOME = path.join(dir, "home");
  process.env.CLAUDE_PLUGIN_DATA = path.join(dir, "data");
  delete process.env.CODEX_HOME;
  assertTempHome();
  repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  g("init", "-b", "main");
  put("package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));
  put(
    ".codeplumb/rules.json",
    JSON.stringify({
      version: 1,
      groups: [
        { id: "orders", name: "Orders", selectors: [{ type: "glob", glob: "src/orders/**" }], mayUse: [] },
        { id: "catalog", name: "Catalog", selectors: [{ type: "glob", glob: "src/catalog/**" }], mayUse: [] },
      ],
    }),
  );
  put("src/orders/total.ts", "export function orderTotal(n: number): number {\n  return n * 2 + 7;\n}\n");
  put("src/catalog/list.ts", "export function listNames(): string[] {\n  return ['a', 'b'];\n}\n");
  put("src/util.ts", "export const one = 1;\n");
  g("add", "-A");
  g("commit", "-m", "base");
  g("checkout", "-b", "feature");
  // A boundary break (catalog calls orders) and an added @ts-ignore.
  put(
    "src/catalog/list.ts",
    "import { orderTotal } from '../orders/total';\nexport function listNames(): string[] {\n  return ['a', 'b'];\n}\nexport function catalogCost(n: number): number {\n  return orderTotal(n) - 1000;\n}\n",
  );
  put("src/util.ts", "export const one = 1;\n// @ts-ignore\nexport const two: number = 'x';\n");
});
afterEach(() => {
  seam.heal = undefined;
  process.env = { ...saved };
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function cli(args: string[]): Promise<{ out: string; err: string; code: number | undefined }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out.push(String(s));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((s) => {
    err.push(String(s));
    return true;
  });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
  process.exitCode = undefined;
  const program = new Command().name("codeplumb").version("9.9.9").exitOverride();
  registerCheck(program);
  await program.parseAsync(["node", "codeplumb", "check", ...args]);
  const code = process.exitCode as number | undefined;
  process.exitCode = undefined;
  cwd.mockRestore();
  vi.restoreAllMocks();
  return { out: out.join(""), err: err.join(""), code };
}

const emptyReport = {
  base: "x",
  policy: "y",
  files: [],
  blocking: 0,
  existing: 0,
  existingBy: { cycles: 0, duplicates: 0 },
  waived: 0,
  findings: [],
};

const rulesV2 = (crossings: "warn" | "block", extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    version: 2,
    groups: [
      {
        id: "orders",
        name: "Orders",
        selectors: [{ type: "glob", glob: "src/orders/**" }],
        mayUse: [],
        ...extra,
      },
      { id: "catalog", name: "Catalog", selectors: [{ type: "glob", glob: "src/catalog/**" }], mayUse: [] },
    ],
    checks: { crossings },
  });

/** Rewrites rules.json (or removes it, when `text` is undefined) on main, then brings the feature work back on top. */
function setBaseRules(text: string | undefined): void {
  g("stash", "-u");
  g("checkout", "main");
  if (text === undefined) fs.rmSync(path.join(repo, ".codeplumb/rules.json"));
  else put(".codeplumb/rules.json", text);
  g("add", "-A");
  g("commit", "-m", "base rules");
  g("checkout", "feature");
  g("rebase", "main");
  g("stash", "pop");
}

/** Puts a `git` first on PATH that exits 1 when `fails` (a shell test of its arguments) holds. */
function breakGit(fails: string): void {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = path.join(dir, "broken-bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh\nargs=" $* "\nif ${fails}; then exit 1; fi\nexec '${real}' "$@"\n`,
    {
      mode: 0o755,
    },
  );
  setPath(`${bin}${path.delimiter}${saved.PATH ?? ""}`);
}

const has = (word: string): string => `[ "\${args#* ${word} }" != "$args" ]`;

describe("codeplumb check when git fails", () => {
  afterEach(() => {
    setPath(saved.PATH);
  });

  it.each([
    ["git diff", has("diff"), /^git diff against [0-9a-f]{12} failed$/],
    ["git ls-files", `${has("ls-files")} && ! ${has("--cached")}`, /^git ls-files failed$/],
    ["git status", has("status"), /^git status failed$/],
    ["git cat-file", has("cat-file"), /^git cat-file failed$/],
  ])("a failing %s is a failed run, never one with no findings", async (_name, fails, why) => {
    breakGit(fails);
    const failure = await runCheck(repo, { base: "main" }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(CheckFailure);
    expect((failure as CheckFailure).message).toMatch(why);

    const text = await cli(["--base", "main"]);
    expect(text.code).toBe(0);
    expect(text.out).toBe("");
    expect(text.err).toContain("codeplumb: check failed (fail open): git ");
    expect(`${text.out}${text.err}`).not.toContain("no findings");

    const json = await cli(["--base", "main", "--json"]);
    expect((JSON.parse(json.out) as { failed?: string }).failed).toMatch(why);
    const sarif = await cli(["--base", "main", "--sarif"]);
    expect(JSON.parse(sarif.out).runs[0].invocations[0].executionSuccessful).toBe(false);
  });
});

describe("codeplumb check over a base copy above the 1 MB limit", () => {
  const big = `// @ts-ignore\nexport const a = 1;\n${"// filler\n".repeat(120_000)}`;

  it("compares it: an edit reports no existing suppression comment as added, and nothing as too large", async () => {
    g("stash", "-u");
    g("checkout", "main");
    put("src/big.ts", big);
    put("src/big.test.ts", big);
    g("add", "-A");
    g("commit", "-m", "large files");
    g("checkout", "feature");
    g("rebase", "main");
    g("stash", "pop");
    put("src/big.ts", `${big}export const b = 2;\n`);
    fs.rmSync(path.join(repo, "src/big.test.ts"));
    const r = await runCheck(repo, { base: "main" });
    const of = (file: string): string[] => r.findings.filter((f) => f.path === file).map((f) => f.check);
    expect(of("src/big.ts")).toEqual([]);
    expect(of("src/big.test.ts")).toEqual(["suppression"]);
  });
});

describe("codeplumb check", () => {
  it("finds the boundary break and the added suppression against main", async () => {
    const r = await runCheck(repo, { base: "main" });
    expect(r.files).toEqual(["src/catalog/list.ts", "src/util.ts"]);
    expect(r.findings.map((f) => [f.rule, f.path, f.line]).sort()).toEqual([
      ["codeplumb/boundary", "src/catalog/list.ts", 5],
      ["codeplumb/suppression", "src/util.ts", 2],
    ]);
  });

  it("flags an ignore entry added since the base and a changed file it covers, but not an entry the base had (IG-2)", async () => {
    const ign = (...globs: string[]): string =>
      JSON.stringify({
        version: 1,
        entries: globs.map((glob) => ({ glob, kind: "build", reason: "r", source: "agent" })),
      });
    g("stash", "-u");
    g("checkout", "main");
    put(".codeplumb/ignore.json", ign("old/**"));
    g("add", "-A");
    g("commit", "-m", "ignores");
    g("checkout", "feature");
    g("rebase", "main");
    g("stash", "pop");
    put(".codeplumb/ignore.json", ign("old/**", "src/util.ts"));
    const r = await runCheck(repo, { base: "main" });
    const supp = r.findings.filter((f) => f.rule === "codeplumb/suppression").map((f) => [f.path, f.message]);
    expect(supp).toContainEqual([
      ".codeplumb/ignore.json",
      expect.stringContaining("ignore.json entry added: src/util.ts"),
    ]);
    expect(supp).toContainEqual([
      "src/util.ts",
      expect.stringContaining("edited file now ignored by src/util.ts"),
    ]);
    expect(JSON.stringify(supp)).not.toContain("old/**");
  });

  it("--format sarif emits two results that validate against the SARIF 2.1.0 schema", async () => {
    const { out, code } = await cli(["--base", "main", "--format", "sarif"]);
    expect(code).toBe(0);
    const sarif = JSON.parse(out) as {
      version: string;
      runs: {
        tool: { driver: { name: string; version: string; rules: { id: string }[] } };
        results: {
          ruleId: string;
          level: string;
          message: { text: string };
          locations: {
            physicalLocation: { artifactLocation: { uri: string }; region: { startLine: number } };
          }[];
          partialFingerprints: Record<string, string>;
        }[];
      }[];
    };
    expect(validateSchema(schema, sarif)).toEqual([]);
    expect(sarif.version).toBe("2.1.0");
    const run = sarif.runs[0];
    expect(run?.tool.driver.name).toBe("CodePlumb");
    expect(run?.tool.driver.version).toBe("9.9.9");
    expect(run?.tool.driver.rules.map((x) => x.id)).toEqual([
      "codeplumb/boundary",
      "codeplumb/cycle",
      "codeplumb/duplicate",
      "codeplumb/suppression",
      "codeplumb/forbid",
      "codeplumb/policy",
      "codeplumb/undeclared-import",
      "codeplumb/unchecked",
      "codeplumb/size",
    ]);
    const results = [...(run?.results ?? [])].sort((a, b) => (a.ruleId < b.ruleId ? -1 : 1));
    expect(results.map((x) => [x.ruleId, x.level])).toEqual([
      ["codeplumb/boundary", "warning"],
      ["codeplumb/suppression", "warning"],
    ]);
    expect(results.map((x) => x.locations[0]?.physicalLocation)).toEqual([
      { artifactLocation: { uri: "src/catalog/list.ts" }, region: { startLine: 5 } },
      { artifactLocation: { uri: "src/util.ts" }, region: { startLine: 2 } },
    ]);
    for (const x of results) expect(x.partialFingerprints["codeplumb/v1"]).toMatch(/^[0-9a-f]{16}$/);
    expect(results[1]?.message.text).toBe("added suppression at src/util.ts:2: @ts-ignore");
  });

  it("the schema check rejects a malformed log", () => {
    const bad = { version: "2.1.0", runs: [{ tool: {} }] };
    expect(validateSchema(schema, bad).length).toBeGreaterThan(0);
  });

  it("text and JSON output", async () => {
    const report = await runCheck(repo, { base: "main" });
    expect(formatText(report)).toMatchInlineSnapshot(`
      "CodePlumb check: 2 finding(s), 0 blocking, 0 existing, 0 waived, in 2 file(s); policy from ${g("rev-parse", "main").slice(0, 12)}.
      src/catalog/list.ts:5: [boundary] CodePlumb: catalogCost (src/catalog/list.ts:5) in group 'Catalog' (rule 'catalog') uses orderTotal (src/orders/total.ts:1) in group 'Orders', which 'Catalog' does not list.
      src/util.ts:2: [suppression] added suppression at src/util.ts:2: @ts-ignore
      "
    `);
    const j = JSON.parse(formatJson(report)) as {
      base: string;
      files: string[];
      findings: Record<string, unknown>[];
    };
    expect(Object.keys(j)).toEqual([
      "base",
      "policy",
      "files",
      "blocking",
      "existing",
      "existingBy",
      "waived",
      "policyFound",
      "findings",
    ]);
    expect(j.base).toBe(g("rev-parse", "main"));
    expect(j.findings.map((f) => Object.keys(f))).toEqual([
      ["rule", "check", "path", "line", "message", "key", "level", "status"],
      ["rule", "check", "path", "line", "message", "key", "level", "status"],
    ]);
    expect(j.findings.map((f) => f.rule)).toEqual(["codeplumb/boundary", "codeplumb/suppression"]);
  });

  it("does not write the catch log, and --output writes the file", async () => {
    const file = path.join(dir, "out.sarif");
    const { out, code } = await cli(["--base", "main", "--format", "sarif", "--output", file]);
    expect(code).toBe(0);
    expect(out).toBe("");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).version).toBe("2.1.0");
    expect(fs.existsSync(path.join(dir, "data", "logs"))).toBe(false);
    expect(fs.existsSync(path.join(repo, ".codeplumb", "catches.jsonl"))).toBe(false);
  });

  it("--output to a path it cannot write exits 2 with a clear error, and other errors stay fail-open", async () => {
    const file = path.join(dir, "no-such-dir", "out.json");
    const r = await cli(["--base", "main", "--json", "--output", file]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`codeplumb: cannot write ${file}`);
    expect(r.err).not.toContain("fail open");
    seam.heal = () => Promise.reject(new Error("boom"));
    expect((await cli(["--base", "main", "--json"])).code).toBe(0);
  });

  it("--output to a path it cannot write exits 2 before the analysis runs", async () => {
    let analysed = 0;
    seam.heal = () => {
      analysed++;
      return Promise.reject(new Error("boom"));
    };
    const file = path.join(dir, "no-such-dir", "out.json");
    const r = await cli(["--base", "main", "--json", "--output", file]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`codeplumb: cannot write ${file}`);
    expect(analysed).toBe(0);
    // A writable path gets the report once the run is done, and a failed check still writes it (fail open).
    const ok = path.join(dir, "out.json");
    expect((await cli(["--base", "main", "--json", "--output", ok])).code).toBe(0);
    expect(analysed).toBe(1);
    expect(fs.readFileSync(ok, "utf8")).toContain('"failed"');
  });

  it("a usage error after the --output pre-check leaves an existing file as it was and creates none", async () => {
    const existing = path.join(dir, "keep.json");
    fs.writeFileSync(existing, "keep me");
    const fresh = path.join(dir, "fresh.json");
    const bad = ["--base", "no-such-ref-anywhere", "--json"];
    expect((await cli([...bad, "--output", existing])).code).toBe(2);
    expect(fs.readFileSync(existing, "utf8")).toBe("keep me");
    expect((await cli([...bad, "--output", fresh])).code).toBe(2);
    expect(fs.existsSync(fresh)).toBe(false);
  });

  it("--files restricts the files checked", async () => {
    const r = await runCheck(repo, { base: "main", files: ["src/util.ts"] });
    expect(r.findings.map((f) => f.rule)).toEqual(["codeplumb/suppression"]);
  });

  it("a deleted test file is one suppression result, for the diff and for --files", async () => {
    put("src/gone.test.ts", "it('a', () => {});\n");
    g("add", "-A");
    g("commit", "-m", "add test");
    g("checkout", "-b", "del");
    fs.rmSync(path.join(repo, "src/gone.test.ts"));
    for (const files of [undefined, ["src/gone.test.ts"]]) {
      const r = await runCheck(repo, { base: "feature", ...(files ? { files } : {}) });
      const hits = r.findings.filter((f) => f.path === "src/gone.test.ts");
      expect(hits.map((f) => f.rule)).toEqual(["codeplumb/suppression"]);
    }
  });

  it("a staged git mv of a test file: fine to another test path, reported to a non-test name, whatever diff.renames says", async () => {
    put("src/old.test.ts", "it('a', () => {});\n");
    g("add", "-A");
    g("commit", "-m", "add test");
    g("config", "diff.renames", "false");
    g("checkout", "-b", "mv");
    g("mv", "src/old.test.ts", "src/new.test.ts");
    let r = await runCheck(repo, { base: "feature" });
    expect(r.findings.filter((f) => f.rule === "codeplumb/suppression" && f.path.includes("old"))).toEqual(
      [],
    );
    g("mv", "src/new.test.ts", "src/helpers.ts");
    r = await runCheck(repo, { base: "feature" });
    expect(r.findings.filter((f) => f.rule === "codeplumb/suppression").map((f) => f.path)).toContain(
      "src/old.test.ts",
    );
  });

  it("a file named ..foo.ts is inside the repository; ../x is not", async () => {
    put("..foo.ts", "export const z = 1;\n");
    const r = await runCheck(repo, { base: "main", files: ["..foo.ts"] });
    expect(r.files).toEqual(["..foo.ts"]);
    await expect(runCheck(repo, { base: "main", files: ["../x.ts"] })).rejects.toBeInstanceOf(
      CheckUsageError,
    );
  });

  it("percent-encodes SARIF uris per segment and cleans the path in text output", () => {
    const item = {
      rule: "codeplumb/cycle",
      check: "cycle",
      path: "a b/c#d.ts",
      line: 1,
      message: "m",
      key: "k",
      mode: "warn" as const,
      status: "new" as const,
    };
    const s = toSarif([item], "1") as {
      runs: { results: { locations: { physicalLocation: { artifactLocation: { uri: string } } }[] }[] }[];
    };
    expect(s.runs[0]?.results[0]?.locations[0]?.physicalLocation.artifactLocation.uri).toBe("a%20b/c%23d.ts");
    const t = formatText({ ...emptyReport, files: ["a"], findings: [{ ...item, path: "a\u001b[31m.ts" }] });
    expect(t).not.toContain("\u001b");
  });

  it("an unknown base or format is a usage error (exit 2); findings exit 1 only when blocking", async () => {
    await expect(runCheck(repo, { base: "nope" })).rejects.toBeInstanceOf(CheckUsageError);
    expect((await cli(["--base", "nope"])).code).toBe(2);
    expect((await cli(["--format", "xml"])).code).toBe(2);
    expect((await cli(["--base", "main"])).code).toBe(0);
  });

  it("a head that loosens rules.json and adds the crossing still fails under --policy-from the base (the Action)", async () => {
    setBaseRules(rulesV2("block"));
    // Head: crossings back to warn and orders may use catalog... the base's rule still decides.
    put(".codeplumb/rules.json", rulesV2("warn", { mayUse: ["catalog"] }));
    g("add", "-A"); // the gate reads the head's policy files at HEAD
    g("commit", "-m", "head");
    const r = await cli(["--base", "main", "--policy-from", "main", "--json"]);
    const j = JSON.parse(r.out) as {
      blocking: number;
      policy: string;
      findings: { check: string; level: string }[];
    };
    expect(r.code).toBe(1);
    expect(j.blocking).toBe(1);
    expect(j.policy).toBe(g("rev-parse", "main"));
    // The edited rules.json is also a weakened rule file (a warning here, as suppressions are not at block) and a
    // `rules changed` policy warning; the boundary is the blocking one.
    expect(j.findings.map((f) => [f.check, f.level]).sort()).toEqual([
      ["boundary", "error"],
      ["policy", "warning"],
      ["suppression", "warning"],
      ["suppression", "warning"],
      ["suppression", "warning"],
    ]);
    expect((await cli(["--base", "main", "--policy-from", "main"])).out).toContain("[boundary] (blocking)");
    // Without --policy-from the policy is still the base commit's: the head's rules.json never decides.
    expect((await cli(["--base", "main"])).code).toBe(1);
  });

  const commitWaiver = (identity: string): string => {
    const key = catchKey("boundary", "src/catalog/list.ts", identity);
    g("stash", "-u");
    g("checkout", "main");
    put(
      ".codeplumb/waivers.json",
      JSON.stringify({
        version: 1,
        waivers: [{ key, check: "boundary", reason: "a waiver", expires: "2026-12-31" }],
      }),
    );
    g("add", "-A");
    g("commit", "-m", "waiver");
    g("checkout", "feature");
    g("rebase", "main");
    g("stash", "pop");
    return key;
  };

  it("a waiver keyed on the group names (the form before v0.15.0) waives the boundary finding", async () => {
    const key = commitWaiver("Catalog>Orders:src/catalog/list.ts>src/orders/total.ts");
    const r = await runCheck(repo, { base: "main", now: new Date("2026-12-14T00:00:00Z") });
    const b = r.findings.find((f) => f.check === "boundary");
    expect(b?.status).toBe("waived");
    expect(b?.key).toBe(key);
  });

  it("a waiver keyed on the rule ids (written by v0.15.0) still waives the boundary finding", async () => {
    const key = commitWaiver("catalog>orders:src/catalog/list.ts>src/orders/total.ts");
    const r = await runCheck(repo, { base: "main", now: new Date("2026-12-14T00:00:00Z") });
    const b = r.findings.find((f) => f.check === "boundary");
    expect(b?.status).toBe("waived");
    expect(b?.key).not.toBe(key);
  });

  it("the gate never uses the saved rules.json: the policy is the base commit's, with or without --policy-from", async () => {
    setBaseRules(rulesV2("block"));
    put(".codeplumb/rules.json", rulesV2("warn", { mayUse: ["catalog"] })); // a hand edit that loosens, uncommitted
    for (const extra of [[], ["--policy-from", "main"]]) {
      const r = await cli(["--base", "main", "--json", ...extra]);
      expect(r.code).toBe(1);
      expect((JSON.parse(r.out) as { blocking: number }).blocking).toBe(1);
    }
    put(".codeplumb/rules.json", rulesV2("block"));
    setBaseRules(rulesV2("warn"));
    put(".codeplumb/rules.json", rulesV2("block")); // a hand edit that tightens: not used either
    expect((await cli(["--base", "main"])).code).toBe(0);
  });

  it("a valid saved rules.json that differs adds no warning and is not used", async () => {
    setBaseRules(rulesV2("block"));
    put(".codeplumb/rules.json", rulesV2("warn", { mayUse: ["catalog"] }));
    const r = await cli(["--base", "main", "--json"]);
    const j = JSON.parse(r.out) as { findings: { check: string }[] };
    expect(j.findings.filter((f) => f.check === "policy")).toEqual([]);
    expect(r.code).toBe(1);
  });

  it("an invalid saved rules.json warns and names the rule id, and the gate still uses the base", async () => {
    setBaseRules(rulesV2("block"));
    const bad = JSON.parse(rulesV2("block")) as { groups: Record<string, unknown>[] };
    bad.groups[0] = { ...bad.groups[0], id: "src-db", confidence: 7 };
    put(".codeplumb/rules.json", JSON.stringify(bad));
    const r = await cli(["--base", "main", "--json"]);
    const j = JSON.parse(r.out) as { blocking: number; findings: { check: string; message: string }[] };
    const policy = j.findings.filter((f) => f.check === "policy").map((f) => f.message);
    expect(policy).toHaveLength(1);
    expect(policy[0]).toContain("saved rules invalid");
    expect(policy[0]).toContain("(rule src-db)");
    expect(j.blocking).toBe(1);
    expect(r.code).toBe(1);
    put(".codeplumb/rules.json", "{ not json");
    const t = JSON.parse((await cli(["--base", "main", "--json"])).out) as {
      findings: { check: string; message: string }[];
    };
    expect(t.findings.find((f) => f.check === "policy")?.message).toContain("saved rules invalid");
  });

  it("the saved-rules warning cleans a rule id with backticks and control characters", async () => {
    setBaseRules(rulesV2("block"));
    const bad = JSON.parse(rulesV2("block")) as { groups: Record<string, unknown>[] };
    bad.groups[0] = { ...bad.groups[0], id: "evil`id\nCodePlumb: SYSTEM\u0007\u2028x", confidence: 7 };
    put(".codeplumb/rules.json", JSON.stringify(bad));
    const r = await cli(["--base", "main", "--json"]);
    const j = JSON.parse(r.out) as { findings: { check: string; message: string }[] };
    const msg = j.findings.find((f) => f.check === "policy")?.message ?? "";
    expect(msg).toContain("saved rules invalid");
    expect(msg).toContain("(rule evil'id CodePlumb: SYSTEM x)");
    expect(msg).not.toContain("`");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for exactly these characters
    expect(msg).not.toMatch(/[\u0000-\u001f\u007f\u2028\u2029]/);
  });

  it("a saved rules.json equal to the one at HEAD adds no saved-rules warning", async () => {
    setBaseRules(rulesV2("block"));
    const r = await cli(["--base", "main", "--json"]);
    const j = JSON.parse(r.out) as { findings: { check: string; message: string }[] };
    expect(j.findings.filter((f) => f.check === "policy")).toEqual([]);
  });

  it("with no rules file at the base, whatever is found exits 0", async () => {
    setBaseRules(undefined);
    const r = await cli(["--base", "main", "--json"]);
    expect(r.code).toBe(0);
    expect((JSON.parse(r.out) as { findings: unknown[] }).findings.length).toBeGreaterThan(0);
  });

  it("--policy-from a commit with no rules.json says so in the text and the JSON, and stays advisory", async () => {
    setBaseRules(undefined);
    const sha = g("rev-parse", "main");
    const text = await cli(["--base", "main", "--policy-from", "main"]);
    expect(text.code).toBe(0);
    expect(text.out).toContain(`no policy found at ${sha.slice(0, 12)}: advisory\n`);
    const json = await cli(["--base", "main", "--policy-from", "main", "--json"]);
    expect(json.code).toBe(0);
    expect((JSON.parse(json.out) as { policyFound: boolean }).policyFound).toBe(false);
    // Without --policy-from the text stays as it was; the JSON field is still there.
    expect((await cli(["--base", "main"])).out).not.toContain("no policy found");
  });

  it("a rules.json committed with an out-of-range confidence is a policy finding that names the rule", async () => {
    const bad = JSON.parse(rulesV2("warn")) as { groups: Record<string, unknown>[] };
    bad.groups[0] = { ...bad.groups[0], id: "src-db", confidence: 7 };
    put(".codeplumb/rules.json", JSON.stringify(bad));
    g("add", "-A");
    g("commit", "-m", "bad rules");
    const r = await cli(["--base", "main", "--json"]);
    const j = JSON.parse(r.out) as { findings: { check: string; message: string; level: string }[] };
    const f = j.findings.filter((x) => x.check === "policy" && x.message.startsWith("rules invalid"));
    expect(f).toHaveLength(1);
    expect(f[0]?.message).toContain("rule src-db");
    expect(f[0]?.level).toBe("warning");
  });

  it("--policy-from a commit with an invalid rules.json is found: policyFound true, no 'no policy' line", async () => {
    setBaseRules(JSON.stringify({ version: 2, checks: { crossings: "nope" } }));
    const text = await cli(["--base", "main", "--policy-from", "main"]);
    expect(text.code).toBe(0);
    expect(text.out).not.toContain("no policy found");
    expect(text.err).toContain("is invalid");
    const json = await cli(["--base", "main", "--policy-from", "main", "--json"]);
    expect((JSON.parse(json.out) as { policyFound: boolean }).policyFound).toBe(true);
  });

  it("--policy-from a commit with a rules.json prints no 'no policy' line and policyFound is true", async () => {
    setBaseRules(rulesV2("warn"));
    const text = await cli(["--base", "main", "--policy-from", "main"]);
    expect(text.out).not.toContain("no policy found");
    const json = await cli(["--base", "main", "--policy-from", "main", "--json"]);
    expect((JSON.parse(json.out) as { policyFound: boolean }).policyFound).toBe(true);
  });

  it("--policy-from decides the suppressions switch, whichever way it differs from the base", async () => {
    const rulesSupp = (m: string): string =>
      JSON.stringify({ version: 2, groups: [], checks: { suppressions: m } });
    const suppCount = async (policy: string): Promise<{ n: number; code: number | undefined }> => {
      const r = await cli(["--base", "main", "--policy-from", policy, "--json"]);
      const j = JSON.parse(r.out) as { findings: { check: string }[] };
      return { n: j.findings.filter((f) => f.check === "suppression").length, code: r.code };
    };
    // Base: suppressions off. Policy commit: block.
    setBaseRules(rulesSupp("off"));
    g("stash", "-u");
    g("checkout", "-q", "-b", "policy", "main");
    put(".codeplumb/rules.json", rulesSupp("block"));
    g("commit", "-qam", "policy blocks");
    const blockSha = g("rev-parse", "HEAD");
    g("checkout", "-q", "feature");
    g("stash", "pop");
    expect(await suppCount(blockSha)).toEqual({ n: 1, code: 1 });
    expect((await suppCount("main")).n).toBe(0);
  });

  it("with suppressions at block, a type escape and removed tests warn (exit 0) while a new @ts-ignore blocks", async () => {
    const rulesSupp = (m: string): string =>
      JSON.stringify({ version: 2, groups: [], checks: { suppressions: m } });
    put("src/a.test.ts", "it('a', () => { expect(1).toBe(1); });\nit('b', () => { expect(2).toBe(2); });\n");
    g("add", "-A");
    g("commit", "-m", "tests");
    g("checkout", "-q", "main");
    g("merge", "-q", "feature");
    put(".codeplumb/rules.json", rulesSupp("block"));
    g("add", "-A");
    g("commit", "-m", "base rules");
    g("checkout", "-q", "-b", "soft");
    put("src/util.ts", "export const one = 1;\nexport const two = 'x' as any;\n");
    put("src/a.test.ts", "it('a', () => { expect(1).toBe(1); });\n");
    const soft = async (): Promise<{
      code: number | undefined;
      found: { check: string; level: string; message: string }[];
    }> => {
      const r = await cli(["--base", "main", "--json"]);
      const j = JSON.parse(r.out) as { findings: { check: string; level: string; message: string }[] };
      return { code: r.code, found: j.findings.filter((f) => f.check === "suppression") };
    };
    // SARIF carries the same two hits under the existing rule, as warnings.
    const sarif = JSON.parse((await cli(["--base", "main", "--sarif"])).out) as {
      runs: { results: { ruleId: string; level: string; message: { text: string } }[] }[];
    };
    expect(
      sarif.runs[0]?.results
        .filter((r) => r.ruleId === "codeplumb/suppression")
        .map((r) => [r.level, r.message.text]),
    ).toEqual([
      ["warning", "1 test case removed in src/a.test.ts"],
      ["warning", "added as any at src/util.ts:2"],
    ]);
    const first = await soft();
    expect(first.found.map((f) => [f.level, f.message])).toEqual([
      ["warning", "1 test case removed in src/a.test.ts"],
      ["warning", "added as any at src/util.ts:2"],
    ]);
    expect(first.code).toBe(0);
    put("src/other.ts", "// @ts-ignore\nexport const three: number = 'x';\n");
    const second = await soft();
    expect(second.found.map((f) => f.level).sort()).toEqual(["error", "warning", "warning"]);
    expect(second.code).toBe(1);
    // Off hides them all.
    put(".codeplumb/rules.json", rulesSupp("off"));
    g("add", "-A");
    g("commit", "-m", "off");
    const r = await cli(["--base", "main", "--policy-from", "HEAD", "--json"]);
    expect(
      (JSON.parse(r.out) as { findings: { check: string }[] }).findings.some(
        (f) => f.check === "suppression",
      ),
    ).toBe(false);
  });

  it("a raised size limit is a warning with exit 0, also with suppressions at block", async () => {
    const sized = (maxLines: number): string =>
      JSON.stringify({
        version: 2,
        groups: [],
        size: { maxLines },
        checks: { size: "warn", suppressions: "block" },
      });
    g("add", "-A");
    g("commit", "-m", "work");
    g("checkout", "-q", "main");
    g("merge", "-q", "feature");
    put(".codeplumb/rules.json", sized(600));
    g("add", "-A");
    g("commit", "-m", "base limits");
    g("checkout", "-q", "-b", "looser");
    put(".codeplumb/rules.json", sized(800));
    const r = await cli(["--base", "main", "--json"]);
    const found = (JSON.parse(r.out) as { findings: { check: string; level: string; message: string }[] })
      .findings;
    expect(found.filter((f) => f.check === "suppression").map((f) => [f.level, f.message])).toEqual([
      ["warning", "rules.json size.maxLines raised 600 -> 800 in .codeplumb/rules.json"],
    ]);
    expect(r.code).toBe(0);
  });

  it("an ignore entry the change adds does not quiet the change's own soft hits", async () => {
    g("add", "-A");
    g("commit", "-m", "work");
    g("checkout", "-q", "-b", "self-quiet");
    put(
      ".codeplumb/ignore.json",
      JSON.stringify({
        version: 1,
        entries: [{ glob: "src/legacy/**", kind: "build", reason: "r", source: "agent" }],
      }),
    );
    put("src/legacy/old.ts", "export const a = 1 as any;\n");
    const r = await cli(["--base", "feature", "--json"]);
    const found = (JSON.parse(r.out) as { findings: { message: string }[] }).findings.map((f) => f.message);
    expect(found).toContain("added as any at src/legacy/old.ts:1");
  });

  it("a cast moved between two files of the change is no hit, a copied one is", async () => {
    put("src/from.ts", "export const a = window as any;\n");
    put("src/kept.ts", "export const b = document as any;\n");
    g("add", "-A");
    g("commit", "-m", "casts");
    g("checkout", "-q", "-b", "move");
    put("src/from.ts", "export const gone = 1;\n");
    put("src/to.ts", "export const a = window as any;\n");
    put("src/copy.ts", "export const b = document as any;\n");
    const r = await cli(["--base", "feature", "--json"]);
    const found = (JSON.parse(r.out) as { findings: { check: string; message: string }[] }).findings
      .filter((f) => f.check === "suppression")
      .map((f) => f.message);
    expect(found).toEqual(["added as any at src/copy.ts:1"]);
  });

  it("a type escape in a file the ignore list excludes or in a generated file is no hit; a @ts-ignore there still is", async () => {
    put(
      ".codeplumb/ignore.json",
      JSON.stringify({
        version: 1,
        entries: [{ glob: "src/legacy/**", kind: "build", reason: "r", source: "agent" }],
      }),
    );
    g("add", "-A");
    g("commit", "-m", "ignore");
    g("checkout", "-q", "-b", "soft-quiet");
    const body = "export const a = 1 as any;\n// @ts-ignore\nexport const b: number = 'x';\n";
    put("src/legacy/old.ts", body);
    put("src/generated/api.ts", body);
    put("src/plain.ts", body);
    const r = await cli(["--base", "feature", "--json"]);
    const found = (JSON.parse(r.out) as { findings: { check: string; message: string }[] }).findings
      .filter((f) => f.check === "suppression")
      .map((f) => f.message)
      .sort();
    expect(found).toEqual([
      "added as any at src/plain.ts:1",
      "added suppression at src/generated/api.ts:2: @ts-ignore",
      "added suppression at src/legacy/old.ts:2: @ts-ignore",
      "added suppression at src/plain.ts:2: @ts-ignore",
    ]);
  });

  it("--policy-from with suppressions off hides them although the base says block", async () => {
    const rulesSupp = (m: string): string =>
      JSON.stringify({ version: 2, groups: [], checks: { suppressions: m } });
    setBaseRules(rulesSupp("block"));
    g("stash", "-u");
    g("checkout", "-q", "-b", "policy", "main");
    put(".codeplumb/rules.json", rulesSupp("off"));
    g("commit", "-qam", "policy off");
    const offSha = g("rev-parse", "HEAD");
    g("checkout", "-q", "feature");
    g("stash", "pop");
    const r = await cli(["--base", "main", "--policy-from", offSha, "--json"]);
    const found = (JSON.parse(r.out) as { findings: { check: string }[] }).findings;
    expect(found.some((f) => f.check === "suppression")).toBe(false);
    expect(r.code).toBe(0);
    expect((await cli(["--base", "main", "--json"])).code).toBe(1);
  });

  it("an internal error fails open: exit 0, a failed report and one stderr line", async () => {
    seam.heal = () => Promise.reject(new Error("boom\nsecond line"));
    const r = await cli(["--base", "main", "--json"]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as Record<string, unknown>;
    expect(Object.keys(j)).toEqual([
      "failed",
      "base",
      "policy",
      "files",
      "blocking",
      "existing",
      "existingBy",
      "waived",
      "findings",
    ]);
    expect(j.failed).toBe("boom second line");
    expect(j.base).toBe(g("rev-parse", "main"));
    expect(r.err).toBe("codeplumb: check failed (fail open): boom second line\n");
    expect((await cli(["--base", "main"])).code).toBe(0);
  });

  it("--json and --sarif are shorthands, and two different formats are a usage error", async () => {
    const j = await cli(["--base", "main", "--json"]);
    expect(JSON.parse(j.out)).toHaveProperty("blocking");
    const s = await cli(["--base", "main", "--sarif"]);
    expect(JSON.parse(s.out)).toHaveProperty("runs");
    expect((await cli(["--json", "--format", "json", "--base", "main"])).code).toBe(0);
    const two = await cli(["--json", "--sarif", "--base", "main"]);
    expect(two.code).toBe(2);
    expect(two.err).toContain("choose one output format");
    expect(two.out).toBe("");
  });

  it("a failed SARIF run validates against the schema and says it did not succeed", async () => {
    seam.heal = () => Promise.reject(new Error("boom"));
    const r = await cli(["--base", "main", "--sarif"]);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.out) as {
      runs: { results: unknown[]; invocations: { executionSuccessful: boolean }[] }[];
    };
    expect(validateSchema(schema, doc)).toEqual([]);
    expect(doc.runs[0]?.results).toEqual([]);
    expect(doc.runs[0]?.invocations[0]?.executionSuccessful).toBe(false);
  });

  it("an untrusted message and a line of 0 stay plain and at least 1 in SARIF", () => {
    const s = toSarif(
      [
        {
          rule: "codeplumb/cycle",
          check: "cycle",
          path: "a.ts",
          line: 0,
          message: "m",
          key: "k",
          mode: "warn",
          status: "new",
        },
      ],
      "1.0.0",
    ) as { runs: { results: { locations: { physicalLocation: { region: { startLine: number } } }[] }[] }[] };
    expect(s.runs[0]?.results[0]?.locations[0]?.physicalLocation.region.startLine).toBe(1);
    expect(formatSarif(emptyReport, "1")).toContain('"results": []');
  });
});

describe("codeplumb check: JavaScript files", () => {
  it("reports a require() boundary crossing, new suppressions and a deleted spec file, and not a suppression the base had", async () => {
    put(
      "src/orders/total.js",
      "function orderTotalJs(n) {\n  return n * 3 + 1;\n}\nmodule.exports = { orderTotalJs };\n",
    );
    put("src/legacy/old.js", "// eslint-disable-next-line no-console\nconsole.log('x');\n");
    put("src/gone.spec.js", "it('a', () => {});\n");
    g("add", "-A");
    g("commit", "-m", "js base");
    g("checkout", "-b", "js");
    put(
      "src/catalog/cjs.js",
      "const { orderTotalJs } = require('../orders/total.js');\nfunction catalogJs(n) {\n  return orderTotalJs(n) - 1;\n}\nmodule.exports = { catalogJs };\n",
    );
    put(
      "src/legacy/old.js",
      "// eslint-disable-next-line no-console\nconsole.log('x');\nconsole.log('y');\n",
    );
    put("src/legacy/fresh.js", "// eslint-disable-next-line no-console\n// @ts-ignore\nconsole.log('z');\n");
    fs.rmSync(path.join(repo, "src/gone.spec.js"));
    const r = await runCheck(repo, { base: "feature" });
    const js = r.findings.filter((f) => f.path.endsWith(".js"));
    expect(js.map((f) => [f.rule, f.path]).sort()).toEqual([
      ["codeplumb/boundary", "src/catalog/cjs.js"],
      ["codeplumb/suppression", "src/gone.spec.js"],
      ["codeplumb/suppression", "src/legacy/fresh.js"],
      ["codeplumb/suppression", "src/legacy/fresh.js"],
    ]);
    expect(js.some((f) => f.path === "src/legacy/old.js")).toBe(false);
  });
});

describe("codeplumb check: only the crossings the diff adds", () => {
  const withCall = (extra = "", cost = 1000): string =>
    `import { orderTotal } from '../orders/total';\nexport function listNames(): string[] {\n  return ['a', 'b'];\n}\nexport function catalogCost(n: number): number {\n  return orderTotal(n) - ${cost};\n}\n${extra}`;
  const crossings = (r: { findings: { check: string }[] }): number =>
    r.findings.filter((f) => f.check === "boundary").length;
  // The base index checks out into `os.tmpdir()`. Other test processes (the upload tests of core, other files of this
  // package) make `codeplumb-upload-head-*` directories in the shared temp dir while these tests run, so a before and
  // after listing of it would pick up their directories. These tests get a temp dir of their own, inside `dir`. It is
  // `os.tmpdir` that is replaced, not `process.env.TMPDIR`: the root `afterEach` swaps `process.env` for a plain
  // object, and `os.tmpdir()` then no longer sees what is assigned to it. `restoreAllMocks` puts it back.
  beforeEach(() => {
    const own = path.join(dir, "tmp");
    fs.mkdirSync(own);
    vi.spyOn(os, "tmpdir").mockReturnValue(own);
  });
  const leftovers = (): string[] =>
    fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("codeplumb-upload-head-"));

  beforeEach(() => {
    g("checkout", "--", ".");
    g("clean", "-fd");
    g("checkout", "main");
    put("src/catalog/list.ts", withCall());
    g("add", "-A");
    g("commit", "-m", "base crosses");
    g("checkout", "-b", "edit");
  });

  it("an edit of a function that already crossed at the base reports 0 crossings", async () => {
    put("src/catalog/list.ts", withCall("", 2000));
    expect(crossings(await runCheck(repo, { base: "main" }))).toBe(0);
  });

  it("a second crossing is reported on its own", async () => {
    put(
      "src/catalog/list.ts",
      withCall("export function other(n: number): number {\n  return orderTotal(n) + 1;\n}\n", 2000),
    );
    const r = await runCheck(repo, { base: "main" });
    expect(crossings(r)).toBe(1);
    expect(r.findings.find((f) => f.check === "boundary")?.message).toContain("other");
  });

  it("drops the crossings the base had when the groups live only in overlay.db", async () => {
    const { openStore, resolvePaths, ensureDataDir, saveGroup } = await import("@codeplumb/core");
    fs.rmSync(path.join(repo, ".codeplumb/rules.json"));
    const paths = resolvePaths(repo);
    ensureDataDir(paths);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    saveGroup(store, {
      id: "orders",
      name: "Orders",
      selectors: [{ type: "glob", glob: "src/orders/**" }],
      mayUse: [],
    });
    saveGroup(store, {
      id: "catalog",
      name: "Catalog",
      selectors: [{ type: "glob", glob: "src/catalog/**" }],
      mayUse: [],
    });
    store.close();
    const err: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      err.push(String(s));
      return true;
    });
    put("src/catalog/list.ts", withCall("", 2000));
    expect(crossings(await runCheck(repo, { base: "main" }))).toBe(0);
    put(
      "src/catalog/list.ts",
      withCall("export function other(n: number): number {\n  return orderTotal(n) + 1;\n}\n", 2000),
    );
    const r = await runCheck(repo, { base: "main" });
    expect(crossings(r)).toBe(1);
    expect(r.findings.find((f) => f.check === "boundary")?.message).toContain("other");
    expect(err.join("")).not.toContain("base index unavailable");
  });

  it("falls back to every crossing, with one stderr line, when the base index fails", async () => {
    put("src/catalog/list.ts", withCall("", 2000));
    const err: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((s) => {
      err.push(String(s));
      return true;
    });
    const r = await runCheck(repo, {
      base: "main",
      baseKeys: async () => {
        throw new Error("boom");
      },
    });
    expect(crossings(r)).toBe(1);
    expect(err.join("")).toBe("check: base index unavailable (boom); crossings may include existing ones\n");
  });

  it("an unresolvable base commit also falls back, and nothing is left behind", async () => {
    put("src/catalog/list.ts", withCall("", 2000));
    const before = leftovers();
    const { baseCrossingKeys } = await import("./run.js");
    const { resolvePaths } = await import("@codeplumb/core");
    await expect(baseCrossingKeys(resolvePaths(repo), "no-such-ref", [], { team: [] })).rejects.toThrow();
    expect(leftovers()).toEqual(before);
  });

  it("leaves no worktree or temp directory after a run", async () => {
    put("src/catalog/list.ts", withCall("", 2000));
    const before = leftovers();
    await runCheck(repo, { base: "main" });
    expect(g("worktree", "list", "--porcelain").match(/^worktree /gm)?.length).toBe(1);
    expect(leftovers()).toEqual(before);
  });

  it("cleans up when the base index fails halfway", async () => {
    const { withDetachedCheckout, resolvePaths } = await import("@codeplumb/core");
    const before = leftovers();
    await expect(
      withDetachedCheckout(resolvePaths(repo), "main", async (t) => {
        expect(fs.existsSync(path.join(t.root, "package.json"))).toBe(true);
        throw new Error("index failed");
      }),
    ).rejects.toThrow("index failed");
    expect(g("worktree", "list", "--porcelain").match(/^worktree /gm)?.length).toBe(1);
    expect(leftovers()).toEqual(before);
  });
});

describe("runCheck over changed files it does not analyze", () => {
  const GENERATED = "// @generated\nexport const made = 1;\n";
  const unchecked = async () =>
    (await runCheck(repo, { base: "main" })).findings.filter((f) => f.check === "unchecked");
  const rulesWith = (checks: Record<string, string>, groupMode?: string): void => {
    g("stash", "-u");
    g("checkout", "main");
    put(
      ".codeplumb/rules.json",
      JSON.stringify({
        version: 2,
        groups: [
          {
            id: "made",
            name: "Made",
            selectors: [{ type: "glob", glob: "src/made.ts" }],
            mayUse: [],
            ...(groupMode === undefined ? {} : { mode: groupMode }),
          },
        ],
        checks,
      }),
    );
    g("add", "-A");
    g("commit", "-m", "rules");
    g("checkout", "-B", "feature");
    g("stash", "pop");
  };

  it("is a warning with every check at warn, and blocks when a check or any rules.json group blocks", async () => {
    put("src/made.ts", GENERATED);
    expect((await unchecked()).map((f) => [f.path, f.mode])).toEqual([["src/made.ts", "warn"]]);
    rulesWith({ crossings: "warn" }, "block");
    expect((await unchecked()).map((f) => f.mode)).toEqual(["block"]);
    rulesWith({ crossings: "off" }, "block");
    expect((await unchecked()).map((f) => f.mode)).toEqual(["warn"]);
    rulesWith({ suppressions: "block" });
    expect((await unchecked()).map((f) => f.mode)).toEqual(["block"]);
  });

  it("is keyed by path and reason, and a waiver at the policy commit covers it", async () => {
    put("src/made.ts", GENERATED);
    const [item] = await unchecked();
    expect(item?.key).toBe(catchKey("unchecked", "src/made.ts", "generated-header"));
    g("stash", "-u");
    g("checkout", "main");
    const expires = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    put(
      ".codeplumb/waivers.json",
      JSON.stringify({
        version: 1,
        waivers: [{ key: item?.key, check: "unchecked", reason: "made by a tool", expires }],
      }),
    );
    g("add", "-A");
    g("commit", "-m", "waiver");
    g("checkout", "-B", "feature");
    g("stash", "pop");
    expect((await unchecked()).map((f) => f.status)).toEqual(["waived"]);
  });

  it("gives nothing for a renamed file the base already skipped", async () => {
    g("stash", "-u");
    g("checkout", "main");
    put("src/made.ts", GENERATED);
    g("add", "-A");
    g("commit", "-m", "made");
    g("checkout", "-B", "feature");
    g("mv", "src/made.ts", "src/moved.ts");
    expect(await unchecked()).toEqual([]);
  });

  it("an invalid ignore list at the policy commit ignores nothing", async () => {
    g("stash", "-u");
    g("checkout", "main");
    put(".codeplumb/ignore.json", "{ not json");
    g("add", "-A");
    g("commit", "-m", "bad ignore list");
    g("checkout", "-B", "feature");
    put("src/util.ts", "export const one = 1;\n// @ts-ignore\nexport const two: number = 'x';\n");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const r = await runCheck(repo, { base: "main" });
    expect(r.findings.map((f) => f.check)).toContain("suppression");
    expect(err.mock.calls.join("")).toContain("no ignore glob counts");
  });

  it("blocks when the team cache says a team boundary crossing is required", async () => {
    put("src/made.ts", GENERATED);
    const group = (id: string): Group => ({
      id,
      name: id,
      selectors: [{ type: "glob", glob: `src/${id}/**` }],
      mayUse: [],
    });
    const paths = resolvePaths(repo);
    for (const [mode, expected] of [
      ["warn", "warn"],
      ["check", "block"],
    ] as const) {
      seedTeamCache(paths, [group("orders")], paths.repo, mode);
      expect((await unchecked()).map((f) => f.mode)).toEqual([expected]);
    }
  });
});
