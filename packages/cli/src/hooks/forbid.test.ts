import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexRepo, readCatches, resolvePaths } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preCommit } from "./staged.js";
import { runHookText as runHook } from "./testkit.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFiles } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFiles: (files: Record<string, string>, repo?: string) => Promise<MaterializedFixture>;
};

const BAD = '  items.push(<p dangerouslySetInnerHTML={{ __html: "y" }} />);';
const BASE = `export function Page(items: unknown[]): unknown[] {\n${BAD}\n  return items;\n}\n`;
const RULE = {
  id: "no-inner-html",
  files: ["**/*.tsx"],
  regex: "dangerouslySetInnerHTML",
  message: "Render text, not HTML",
};

let fx: MaterializedFixture;
let data: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "codeplumb-forbid-hook-"));
  env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
});
afterEach(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
});

const writeRules = (rules: object) => {
  mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
  writeFileSync(join(fx.dir, ".codeplumb", "rules.json"), JSON.stringify({ version: 1, ...rules }));
};
async function setup(rules: object = { forbid: [RULE] }) {
  fx = await materializeFiles({ "src/page.tsx": BASE, "package.json": '{"name":"x"}\n' });
  writeRules(rules);
  const paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
  return paths;
}
const edit = (rel: string, text: string, session = "s1") => {
  writeFileSync(join(fx.dir, rel), text);
  return runHook(
    "post-tool-use",
    [],
    fx.dir,
    env,
    () => undefined,
    JSON.stringify({
      session_id: session,
      cwd: fx.dir,
      tool_name: "Write",
      tool_input: { file_path: join(fx.dir, rel) },
    }),
  );
};
const stop = (session = "s1") =>
  runHook("stop", [], fx.dir, env, () => undefined, JSON.stringify({ session_id: session, cwd: fx.dir }));
const reason = (out: string | undefined): string =>
  (JSON.parse(out ?? "{}") as { reason?: string }).reason ?? "";

describe("forbid rules at turn end", () => {
  it("re-prompts when an edit adds a match, with the rule id, line and message", async () => {
    await setup();
    await edit("src/page.tsx", `${BASE}export const x = <i dangerouslySetInnerHTML={{ __html: "z" }} />;\n`);
    const r = reason(await stop());
    expect(r).toContain("CodePlumb turn-end check found 1 issue(s)");
    expect(r).toContain("forbidden by rule no-inner-html at src/page.tsx:5: Render text, not HTML");
  });

  it("re-prompts for a second copy of an existing bad line", async () => {
    await setup();
    const text = BASE.replace(BAD, `${BAD}\n${BAD}`);
    await edit("src/page.tsx", text);
    expect(reason(await stop())).toContain("forbidden by rule no-inner-html at src/page.tsx:3");
  });

  it("says nothing for an unchanged bad line", async () => {
    await setup();
    await edit("src/page.tsx", `${BASE}// a comment\n`);
    expect(await stop()).toBeUndefined();
  });

  it("logs the catch under the rule id", async () => {
    const paths = await setup();
    await edit("src/page.tsx", `${BASE}export const x = <i dangerouslySetInnerHTML={{ __html: "z" }} />;\n`);
    await stop();
    const caught = readCatches(paths.logsDir).filter((e) => e.event === "caught");
    expect(caught).toMatchObject([
      { check: "forbid", rule: "no-inner-html", path: "src/page.tsx", reprompted: true },
    ]);
  });

  it("checks.forbid off silences it", async () => {
    await setup({ forbid: [RULE], checks: { forbid: "off" } });
    await edit("src/page.tsx", `${BASE}export const x = <i dangerouslySetInnerHTML={{ __html: "z" }} />;\n`);
    expect(await stop()).toBeUndefined();
  });

  it("reports removing the rule in the same turn as weakening", async () => {
    await setup();
    fx.git(["add", "-A"]);
    fx.git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "rules"]);
    writeRules({});
    await edit(".codeplumb/rules.json", JSON.stringify({ version: 1 }));
    expect(reason(await stop())).toContain("rules.json rule removed: no-inner-html");
  });

  it("fires at pre-commit too", async () => {
    await setup();
    writeFileSync(
      join(fx.dir, "src/page.tsx"),
      `${BASE}export const x = <i dangerouslySetInnerHTML={{ __html: "z" }} />;\n`,
    );
    fx.git(["add", "src/page.tsx"]);
    const err: string[] = [];
    await runHook("pre-commit", [], fx.dir, env, (s) => void err.push(s));
    expect(err.join("")).toContain(
      "forbidden by rule no-inner-html at src/page.tsx:5: Render text, not HTML",
    );
  });
});

describe("forbid rule whose regex times out at pre-commit", () => {
  it("logs one line to hooks.log, finds nothing and does not throw", async () => {
    const paths = await setup({
      forbid: [{ id: "slow", files: ["**/*.tsx"], regex: "(a+)+$", message: "m" }],
    });
    writeFileSync(join(fx.dir, "src/page.tsx"), `${BASE}// ${"a".repeat(40)}!\n`);
    fx.git(["add", "src/page.tsx"]);
    const lines: string[] = [];
    await expect(preCommit(paths, (l) => lines.push(...l))).resolves.toEqual(expect.any(Number));
    expect(lines.filter((l) => l.includes("forbidden by rule"))).toEqual([]);
    const log = readFileSync(join(paths.logsDir, "hooks.log"), "utf8")
      .split("\n")
      .filter((l) => l.includes("forbid rule slow skipped"));
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("pre-commit");
  });
});
