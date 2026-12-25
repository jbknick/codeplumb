import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexRepo, readCatches, resolvePaths } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

const lines = (n: number, tag = "v"): string =>
  `${Array.from({ length: n }, (_, i) => `export const ${tag}${i} = ${i};`).join("\n")}\n`;

let fx: MaterializedFixture;
let data: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "codeplumb-size-hook-"));
  env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
});
afterEach(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
});

async function setup(rules: object | undefined, base: Record<string, number>) {
  const files: Record<string, string> = { "package.json": '{"name":"x"}\n' };
  for (const [rel, n] of Object.entries(base)) files[rel] = lines(n);
  fx = await materializeFiles(files);
  if (rules !== undefined) {
    mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
    writeFileSync(join(fx.dir, ".codeplumb", "rules.json"), JSON.stringify(rules));
  }
  const paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
  return paths;
}
const edit = (rel: string, text: string, session = "s1") => {
  mkdirSync(join(fx.dir, rel, ".."), { recursive: true });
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
const stop = async (session = "s1"): Promise<{ text: string; blocked: boolean }> => {
  const out = await runHook(
    "stop",
    [],
    fx.dir,
    env,
    () => undefined,
    JSON.stringify({ session_id: session, cwd: fx.dir }),
  );
  if (out === undefined) return { text: "", blocked: false };
  const j = JSON.parse(out) as { reason?: string; hookSpecificOutput?: { additionalContext?: string } };
  return { text: j.reason ?? j.hookSpecificOutput?.additionalContext ?? "", blocked: j.reason !== undefined };
};

const ON = { version: 2, checks: { size: "warn" } };

describe("size check at turn end", () => {
  it("default rules: a 2,000-line file that grows produces no finding", async () => {
    await setup(undefined, { "src/big.ts": 2000 });
    await edit("src/big.ts", lines(2100));
    expect(await stop()).toEqual({ text: "", blocked: false });
  });

  it("checks.size off: no finding either", async () => {
    await setup({ version: 2, checks: { size: "off" } }, { "src/big.ts": 2000 });
    await edit("src/big.ts", lines(2100));
    expect(await stop()).toEqual({ text: "", blocked: false });
  });

  it("warns, without sending the agent back, when a file grows from 590 to 640 lines", async () => {
    const paths = await setup(ON, { "src/a.ts": 590 });
    await edit("src/a.ts", lines(640));
    const r = await stop();
    expect(r.blocked).toBe(false);
    expect(r.text).toContain(
      "src/a.ts has 640 lines (limit 600), 50 more than on the base branch, which had 590",
    );
    const caught = readCatches(paths.logsDir).filter((e) => e.event === "caught");
    expect(caught).toMatchObject([{ check: "size", path: "src/a.ts", reprompted: false }]);
  });

  it("says nothing at 700 to 710 and warns at 700 to 730", async () => {
    await setup(ON, { "src/a.ts": 700 });
    await edit("src/a.ts", lines(710));
    expect(await stop()).toEqual({ text: "", blocked: false });
    await edit("src/a.ts", lines(730), "s2");
    expect((await stop("s2")).text).toContain(
      "src/a.ts has 730 lines (limit 600), 30 more than on the base branch",
    );
  });

  it("warns for a new file over the limit and never for a test file", async () => {
    await setup(ON, { "src/a.ts": 10 });
    await edit("src/new.ts", lines(650, "n"));
    await edit("src/new.test.ts", lines(900, "t"));
    const r = await stop();
    expect(r.text).toContain("src/new.ts has 650 lines (limit 600), a new or renamed file");
    expect(r.text).not.toContain("new.test.ts");
  });

  it("reads the limits of the size block", async () => {
    await setup({ ...ON, size: { maxLines: 150, minGrowth: 5 } }, { "src/a.ts": 160 });
    await edit("src/a.ts", lines(164));
    expect(await stop()).toEqual({ text: "", blocked: false });
    await edit("src/a.ts", lines(165), "s2");
    expect((await stop("s2")).text).toContain("src/a.ts has 165 lines (limit 150), 5 more");
  });
});
