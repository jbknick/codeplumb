import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type CodePlumbPaths, grantLintConsent, indexRepo, readCatches, resolvePaths } from "@codeplumb/core";
import { expectProportional } from "@codeplumb/core/testing/ratio";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRulesStats } from "../commands/rules.js";
import { runRulesLint } from "../commands/rulesLint.js";
import { LINT_REQUEST, lintWanted } from "./lintRequest.js";
import { runHookText } from "./testkit.js";

let dir: string;
let repo: string;
let ran: string;
let out: string;

const git = (...a: string[]): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
    cwd: repo,
    stdio: "ignore",
  });
};
const put = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const RULE = {
  id: "no-debug",
  tool: "eslint",
  rule: "no-debugger",
  files: ["src/**"],
  message: "No debugger",
};
const rules = (more: object = {}): void =>
  put(".codeplumb/rules.json", JSON.stringify({ version: 2, lint: [RULE], ...more }));
/** A fake linter that logs each start. */
const linter = (tool: string, body: string): void => {
  put(
    `node_modules/.bin/${tool}`,
    `#!${process.execPath}\nconst fs = require("node:fs");\nconst path = require("node:path");\nfs.appendFileSync(${JSON.stringify(ran)}, "ran\\n");\nconst files = process.argv.slice(2).filter((a) => a.startsWith("./"));\n${body}\n`,
  );
  fs.chmodSync(path.join(repo, `node_modules/.bin/${tool}`), 0o755);
};
const ESLINT = `
const out = files.map((f) => ({
  filePath: path.resolve(f),
  messages: fs.readFileSync(f, "utf8").includes("debugger") ? [{ ruleId: "no-debugger", message: "x", line: 1 }] : [],
}));
console.log(JSON.stringify(out));
process.exit(out.some((f) => f.messages.length > 0) ? 1 : 0);`;
const starts = (): number => (fs.existsSync(ran) ? fs.readFileSync(ran, "utf8").split("\n").length - 1 : 0);

async function setup(): Promise<CodePlumbPaths> {
  git("add", "-A");
  git("commit", "-m", "root");
  const paths = resolvePaths(repo);
  await indexRepo(paths, { layer: "main" });
  return paths;
}
const hook = (name: string, input: object) =>
  runHookText(name, [], repo, process.env, () => undefined, JSON.stringify({ cwd: repo, ...input }));
const edit = async (rel: string, text: string): Promise<void> => {
  put(rel, text);
  await hook("post-tool-use", {
    session_id: "s",
    tool_name: "Write",
    tool_input: { file_path: path.join(repo, rel) },
  });
};
/** The text of the block, or "" when the Stop lets the turn end. */
const stop = async (continuing?: boolean): Promise<string> => {
  const r = await hook("stop", {
    session_id: "s",
    ...(continuing === undefined ? {} : { stop_hook_active: continuing }),
  });
  const j = JSON.parse(r || "{}") as { decision?: string; reason?: string };
  return j.decision === "block" ? (j.reason as string) : "";
};
const lint = () => runRulesLint({ changed: true }, repo, { interactive: false, ask: async () => "" });

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-lint-stop-")));
  repo = path.join(dir, "repo");
  ran = path.join(dir, "ran.log");
  vi.stubEnv("HOME", path.join(dir, "home"));
  vi.stubEnv("CLAUDE_PLUGIN_DATA", path.join(dir, "data"));
  // No linter of this machine: only git and what a test puts into the repository.
  vi.stubEnv("PATH", ["/usr/bin", "/bin"].join(path.delimiter));
  fs.mkdirSync(repo);
  git("init", "-b", "main");
  put(".gitignore", "node_modules/\n");
  put("src/a.ts", "export const a = 1;\n");
  put("other/b.ts", "export const b = 1;\n");
  rules();
  linter("eslint", ESLINT);
  out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("lint request at Stop", () => {
  it("asks without a receipt, not after a clean run, and again after an edit; it starts no linter", async () => {
    await setup();
    grantLintConsent(repo);
    await edit("src/a.ts", "export const a = 2;\n");
    expect(await stop()).toBe(LINT_REQUEST);
    expect(starts()).toBe(0);
    // Once: the file is settled.
    expect(await stop(true)).toBe("");

    await edit("src/a.ts", "export const a = 3;\n");
    expect(await lint()).toBe(0);
    expect(starts()).toBe(1);
    expect(await stop(false)).toBe("");

    await edit("src/a.ts", "export const a = 4;\n");
    expect(await stop(false)).toBe(LINT_REQUEST);
    expect(starts()).toBe(1);
  });

  it("asks again while the content has findings, and records them in the catch log until they are fixed", async () => {
    const paths = await setup();
    grantLintConsent(repo);
    await edit("src/a.ts", "debugger;\n");
    expect(await lint()).toBe(1);
    expect(await stop()).toBe(LINT_REQUEST);
    const caught = readCatches(paths.logsDir).filter((e) => e.check === "lint");
    expect(caught).toMatchObject([{ event: "caught", rule: "no-debug", path: "src/a.ts" }]);

    await edit("src/a.ts", "export const a = 5;\n");
    // A run of one rule says nothing about the rest, so it closes no catch and leaves no receipt.
    expect(await runRulesLint({ rule: "no-debug" }, repo)).toBe(0);
    expect(readCatches(paths.logsDir)).toHaveLength(1);
    expect(await lint()).toBe(0);
    expect(readCatches(paths.logsDir).map((e) => e.event)).toEqual(["caught", "fixed"]);
    out = "";
    expect(runRulesStats({ json: true }, repo)).toBe(0);
    expect(JSON.parse(out)).toEqual([{ rule: "no-debug", fired: 1, fixed: 1, overridden: 0, disputed: 0 }]);
  });

  it("writes no receipt for a run of one rule or of named files", async () => {
    await setup();
    grantLintConsent(repo);
    await edit("src/a.ts", "export const a = 2;\n");
    expect(await runRulesLint({ files: ["src/a.ts"] }, repo)).toBe(0);
    expect(await runRulesLint({ rule: "no-debug" }, repo)).toBe(0);
    expect(await stop()).toBe(LINT_REQUEST);
  });

  it("does not ask again when the tool cannot run, or when nothing was allowed to run", async () => {
    await setup();
    // No consent: the run starts nothing and the file counts as unavailable.
    await edit("src/a.ts", "export const a = 2;\n");
    expect(await lint()).toBe(2);
    expect(starts()).toBe(0);
    expect(await stop()).toBe("");

    grantLintConsent(repo);
    linter("eslint", "process.exit(7);");
    await edit("src/a.ts", "export const a = 3;\n");
    expect(await lint()).toBe(2);
    expect(await stop(false)).toBe("");
  });

  it("takes a short count of Biome as unavailable, never as something to wait for", async () => {
    put("biome.json", "{}\n");
    rules({ lint: [{ ...RULE, tool: "biome", rule: "noDebugger" }] });
    linter(
      "biome",
      `console.log(JSON.stringify({ summary: { changed: 0, unchanged: files.length - 1, diagnosticsNotPrinted: 0 }, diagnostics: [] }));`,
    );
    const paths = await setup();
    grantLintConsent(repo);
    await edit("src/a.ts", "export const a = 2;\n");
    await lint();
    const receipts = path.join(paths.dataDir, "lint");
    const [name] = fs.readdirSync(receipts);
    const { files } = JSON.parse(fs.readFileSync(path.join(receipts, name as string), "utf8"));
    expect(files["src/a.ts"].result).toBe("unavailable");
    expect(await stop()).toBe("");
  });

  it("asks again when the rules or a linter config changed since the receipt", async () => {
    put("eslint.config.js", "export default [];\n");
    await setup();
    grantLintConsent(repo);
    for (const change of [
      () => put("eslint.config.js", "export default [{}];\n"),
      () => rules({ lint: [{ ...RULE, message: "Remove it" }] }),
    ]) {
      await edit("src/a.ts", "export const a = 2;\n");
      expect(await lint()).toBe(0);
      change();
      await edit("src/a.ts", "export const a = 2;\n");
      expect(await stop(false)).toBe(LINT_REQUEST);
    }
  });

  it("asks nothing for an uncovered file, a linter that is gone, checks.lint off or a broken rules file", async () => {
    await setup();
    await edit("other/b.ts", "export const b = 2;\n");
    expect(await stop()).toBe("");

    fs.rmSync(path.join(repo, "node_modules/.bin/eslint"));
    await edit("src/a.ts", "export const a = 2;\n");
    expect(await stop(false)).toBe("");

    linter("eslint", ESLINT);
    rules({ checks: { lint: "off" } });
    await edit("src/a.ts", "export const a = 3;\n");
    expect(await stop(false)).toBe("");

    put(".codeplumb/rules.json", "{ nope");
    await edit("src/a.ts", "export const a = 4;\n");
    expect(await stop(false)).toBe("");
    expect(starts()).toBe(0);
  });

  it("comes after the findings and before the review, within 2 re-prompts a turn", async () => {
    rules({
      forbid: [{ id: "no-todo", files: ["src/**"], regex: "TODO", message: "No TODO" }],
      judgment: [{ id: "small", files: ["src/**"], text: "Keep it small." }],
    });
    await setup();
    await edit("src/a.ts", "export const a = 2; // TODO\n");
    const first = await stop(false);
    expect(first).toContain("CodePlumb turn-end check found 1 issue(s)");
    expect(first.endsWith(`\n${LINT_REQUEST}`)).toBe(true);
    expect(first).not.toContain("rule review");

    await edit("src/a.ts", "export const a = 3;\n");
    expect(await stop(true)).toBe(LINT_REQUEST);
    await edit("src/a.ts", "export const a = 4;\n");
    expect(await stop(true)).toBe("");

    // A new turn: with nothing else to say the review is asked for.
    expect(await stop(false)).toContain("CodePlumb rule review");
  });

  it("costs about the same with 40 lint rules as with 1", { timeout: 120_000, retry: 2 }, async () => {
    const paths = await setup();
    const many = path.join(dir, "many");
    execFileSync("cp", ["-R", repo, many]);
    fs.writeFileSync(
      path.join(many, ".codeplumb/rules.json"),
      JSON.stringify({ version: 2, lint: Array.from({ length: 40 }, (_, i) => ({ ...RULE, id: `r${i}` })) }),
    );
    const big = resolvePaths(many);
    expect(lintWanted(paths, ["src/a.ts"])).toBe(true);
    expect(lintWanted(big, ["src/a.ts"])).toBe(true);
    expectProportional(
      () => lintWanted(paths, ["src/a.ts"]),
      () => lintWanted(big, ["src/a.ts"]),
      1,
    );
  });

  it("does not look when the Stop is out of time, and logs an error instead of blocking", async () => {
    const paths = await setup();
    const lines: string[] = [];
    const log = (m: string) => void lines.push(m);
    expect(lintWanted(paths, ["src/a.ts"], { deadline: 100, now: () => 0, log })).toBe(false);
    const broken = { ...paths, root: path.join(dir, "gone") };
    put(".codeplumb/rules.json", "{}");
    expect(lintWanted(broken, ["src/a.ts"], { log })).toBe(false);
    expect(lines).toEqual(["lint request skipped: out of time"]);
  });
});
