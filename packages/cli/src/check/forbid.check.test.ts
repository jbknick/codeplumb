import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertTempHome } from "../hooks/testkit.js";
import { runCheck } from "./run.js";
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

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-forbid-check-"));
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
      forbid: [{ id: "no-inner-html", files: ["**/*.tsx"], regex: "dangerouslySetInnerHTML", message: "no" }],
    }),
  );
  put("src/a.tsx", "export const a = 1;\n");
  g("add", "-A");
  g("commit", "-m", "base");
  g("checkout", "-b", "feature");
  put(
    "src/a.tsx",
    "export const a = 1;\nexport const b = <p dangerouslySetInnerHTML={{ __html: 'x' }} />;\n",
  );
});
afterEach(() => {
  process.env = { ...saved };
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("codeplumb check with a forbid rule", () => {
  it("reports it as codeplumb/forbid and the SARIF validates", async () => {
    const report = await runCheck(repo, { base: "main", quiet: true });
    expect(report.findings).toMatchObject([
      { rule: "codeplumb/forbid", check: "forbid", path: "src/a.tsx", line: 2, mode: "warn" },
    ]);
    const sarif = toSarif(report.findings, "9.9.9");
    expect(validateSchema(schema, sarif)).toEqual([]);
    const run = (
      sarif as { runs: { results: { ruleId: string }[]; tool: { driver: { rules: { id: string }[] } } }[] }
    ).runs[0];
    expect(run?.results.map((r) => r.ruleId)).toEqual(["codeplumb/forbid"]);
    expect(run?.tool.driver.rules.map((r) => r.id)).toContain("codeplumb/forbid");
  });
});

describe("codeplumb check with a forbid rule whose regex times out", () => {
  it("writes one check: line, reports no forbid finding and does not throw", async () => {
    // The policy is read from the base, so the slow rule goes in a base commit and the feature branch is re-cut.
    g("stash", "-u");
    g("checkout", "main");
    put(
      ".codeplumb/rules.json",
      JSON.stringify({
        version: 1,
        forbid: [{ id: "slow", files: ["**/*.tsx"], regex: "(a+)+$", message: "m" }],
      }),
    );
    g("commit", "-am", "slow rule");
    g("checkout", "feature");
    g("rebase", "main");
    put("src/a.tsx", `export const a = 1;\n// ${"a".repeat(40)}!\n`);
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((s: string | Uint8Array) => {
      writes.push(String(s));
      return true;
    }) as never);
    let report: Awaited<ReturnType<typeof runCheck>>;
    try {
      report = await runCheck(repo, { base: "main" });
    } finally {
      spy.mockRestore();
    }
    expect(report.findings.filter((f) => f.check === "forbid")).toEqual([]);
    expect(writes.filter((w) => w.includes("forbid rule slow skipped"))).toHaveLength(1);
    expect(writes.find((w) => w.includes("forbid rule slow skipped"))).toMatch(/^check: /);
  });
});
