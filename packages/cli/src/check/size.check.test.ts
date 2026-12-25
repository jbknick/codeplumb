import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertTempHome } from "../hooks/testkit.js";
import { formatJson, formatText, runCheck } from "./run.js";
import { toSarif } from "./sarif.js";
import { validateSchema } from "./schemaCheck.js";

const schema = JSON.parse(
  fs.readFileSync(new URL("./testdata/sarif-schema-2.1.0.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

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
/** `n` lines of code, each one a distinct constant so the file is real source. */
const lines = (n: number, tag = "v"): string =>
  Array.from({ length: n }, (_, i) => `export const ${tag}${i} = ${i};`)
    .join("\n")
    .concat("\n");

/** A base commit with the rules file given, the named files at their base sizes, then a feature branch. */
function setup(rules: unknown, base: Record<string, number>): void {
  put("package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));
  if (rules !== undefined) put(".codeplumb/rules.json", JSON.stringify(rules));
  for (const [rel, n] of Object.entries(base)) put(rel, lines(n));
  g("add", "-A");
  g("commit", "-m", "base");
  g("checkout", "-b", "feature");
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-size-check-"));
  process.env.HOME = path.join(dir, "home");
  process.env.CLAUDE_PLUGIN_DATA = path.join(dir, "data");
  delete process.env.CODEX_HOME;
  assertTempHome();
  repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  g("init", "-b", "main");
});
afterEach(() => {
  process.env = { ...saved };
  fs.rmSync(dir, { recursive: true, force: true });
});

const ON = { version: 2, checks: { size: "warn" } };
const sizeItems = async () =>
  (await runCheck(repo, { base: "main", quiet: true })).findings.filter((f) => f.check === "size");

describe("codeplumb check, size check off (the default)", () => {
  it("a 2,000-line file that grows produces no finding, without a rules file", async () => {
    setup(undefined, { "src/big.ts": 2000 });
    put("src/big.ts", lines(2100));
    put("src/new.ts", lines(3000, "n"));
    expect(await sizeItems()).toEqual([]);
  });
  it("is the same with a rules file that does not mention it, or says off", async () => {
    setup({ version: 2, checks: { size: "off" } }, { "src/big.ts": 2000 });
    put("src/big.ts", lines(2100));
    expect(await sizeItems()).toEqual([]);
  });
});

describe("codeplumb check, size check on", () => {
  it("warns for the four cases and for nothing else", async () => {
    setup(ON, { "src/cross.ts": 590, "src/small.ts": 700, "src/grow.ts": 700, "src/test.test.ts": 700 });
    put("src/cross.ts", lines(640)); // 590 -> 640: crossed
    put("src/small.ts", lines(710)); // 700 -> 710: under the growth
    put("src/grow.ts", lines(730)); // 700 -> 730: grew
    put("src/test.test.ts", lines(900)); // a test file never does
    put("src/fresh.ts", lines(650, "f")); // new and over
    put("src/fresh-small.ts", lines(600, "s")); // new, at the limit
    const items = await sizeItems();
    expect(items.map((i) => [i.path, i.message]).sort()).toEqual([
      [
        "src/cross.ts",
        "src/cross.ts has 640 lines (limit 600), 50 more than on the base branch, which had 590",
      ],
      ["src/fresh.ts", "src/fresh.ts has 650 lines (limit 600), a new or renamed file"],
      ["src/grow.ts", "src/grow.ts has 730 lines (limit 600), 30 more than on the base branch"],
    ]);
    expect(items.every((i) => i.rule === "codeplumb/size" && i.mode === "warn")).toBe(true);
  });

  it("exits 0 with only size findings, and lists them in text, JSON and SARIF", async () => {
    setup(ON, { "src/grow.ts": 700 });
    put("src/grow.ts", lines(730));
    const report = await runCheck(repo, { base: "main", quiet: true });
    expect(report.blocking).toBe(0);
    expect(report.findings).toHaveLength(1);
    expect(formatText(report)).toContain(
      "src/grow.ts:1: [size] src/grow.ts has 730 lines (limit 600), 30 more than on the base branch",
    );
    const json = JSON.parse(formatJson(report)) as {
      blocking: number;
      findings: { rule: string; level: string }[];
    };
    expect(json.blocking).toBe(0);
    expect(json.findings).toMatchObject([{ rule: "codeplumb/size", level: "warning" }]);
    const sarif = toSarif(report.findings, "9.9.9");
    expect(validateSchema(schema, sarif)).toEqual([]);
    const run = (
      sarif as {
        runs: {
          results: { ruleId: string; level: string }[];
          tool: { driver: { rules: { id: string }[] } };
        }[];
      }
    ).runs[0];
    expect(run?.results).toMatchObject([{ ruleId: "codeplumb/size", level: "warning" }]);
    expect(run?.tool.driver.rules.map((r) => r.id)).toContain("codeplumb/size");
  });

  it("reads the limits of the size block", async () => {
    setup({ ...ON, size: { maxLines: 150, minGrowth: 5 } }, { "src/a.ts": 160, "src/b.ts": 160 });
    put("src/a.ts", lines(164)); // +4: under minGrowth
    put("src/b.ts", lines(165)); // +5
    expect((await sizeItems()).map((i) => i.path)).toEqual(["src/b.ts"]);
  });

  it("reads the policy from the base: turning it on in the same change does nothing", async () => {
    setup(undefined, { "src/grow.ts": 700 });
    put(".codeplumb/rules.json", JSON.stringify(ON));
    put("src/grow.ts", lines(730));
    expect(await sizeItems()).toEqual([]);
  });

  it("compares a renamed file with its old copy: a pure rename of a big file is no finding, growth is", async () => {
    setup(ON, { "src/old.ts": 700, "src/other.ts": 10 });
    g("mv", "src/old.ts", "src/moved.ts");
    expect(await sizeItems()).toEqual([]);
    put("src/moved.ts", lines(700) + lines(80, "w"));
    expect((await sizeItems()).map((i) => i.message)).toEqual([
      "src/moved.ts has 780 lines (limit 600), 80 more than on the base branch",
    ]);
  });

  it("writing the documented default (size off) is not a weakened rules file under suppressions block", async () => {
    setup({ version: 2, checks: { cycles: "warn", suppressions: "block" } }, { "src/a.ts": 10 });
    put(
      ".codeplumb/rules.json",
      JSON.stringify({ version: 2, checks: { cycles: "warn", suppressions: "block", size: "off" } }),
    );
    g("add", "-A");
    g("commit", "-m", "head");
    const report = await runCheck(repo, { base: "main", quiet: true });
    expect(report.findings.filter((f) => f.check === "suppression")).toEqual([]);
    expect(report.blocking).toBe(0);
  });

  it("keeps the SARIF rule indexes of every rule that was there before the size rule", () => {
    const before = [
      "codeplumb/boundary",
      "codeplumb/cycle",
      "codeplumb/duplicate",
      "codeplumb/suppression",
      "codeplumb/forbid",
      "codeplumb/policy",
      "codeplumb/undeclared-import",
      "codeplumb/unchecked",
    ];
    const rules = (
      toSarif([], "9.9.9") as { runs: { tool: { driver: { rules: { id: string }[] } } }[] }
    ).runs[0]?.tool.driver.rules.map((r) => r.id);
    expect(rules?.slice(0, before.length)).toEqual(before);
    expect(rules?.at(-1)).toBe("codeplumb/size");
  });
});
