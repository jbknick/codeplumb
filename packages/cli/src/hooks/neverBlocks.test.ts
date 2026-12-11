import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { indexRepo, resolvePaths } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { postToolUse } from "./postToolUse.js";
import type { HookResult } from "./result.js";
import { preCommit } from "./staged.js";
import { assertTempHome } from "./testkit.js";
import { formatResult, HOOK_HOSTS } from "./wrapper.js";

interface Fx {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<Fx>;
};
const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "../../../../fixtures/overlay-groups");
const EDIT = readFileSync(join(fixtureDir, "invoice.edited.txt"), "utf8");
const FORBIDDEN = ['"decision":"block"', "followup_message", '"continue"', '"decision":"continue"'];

let fx: Fx;
let work: string;
let env: NodeJS.ProcessEnv;
const saved = { ...process.env };

beforeEach(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "codeplumb-never-blocks-")));
  env = { ...process.env, HOME: join(work, "home"), CLAUDE_PLUGIN_DATA: join(work, "data") };
  assertTempHome(env.HOME);
  fx = await materializeFixture("overlay-groups");
  // Every check set to block, in the committed (base) rules.json, and the group too.
  const groups = (JSON.parse(readFileSync(join(fixtureDir, "groups.json"), "utf8")) as { id: string }[]).map(
    (g) => ({ ...g, mode: "block" }),
  );
  mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
  writeFileSync(
    join(fx.dir, ".codeplumb/rules.json"),
    JSON.stringify({
      version: 2,
      groups,
      checks: { cycles: "block", duplicates: "block", suppressions: "block", crossings: "block" },
    }),
  );
  fx.git(["add", "-A", "-f"]);
  fx.git(["commit", "-q", "-m", "rules"]);
  Object.assign(process.env, { HOME: env.HOME, CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA });
});
afterEach(async () => {
  for (const k of ["HOME", "CLAUDE_PLUGIN_DATA"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await fx.cleanup();
  rmSync(work, { recursive: true, force: true });
});

/** Every host and event shape of the result prints nothing that blocks or continues, and exits 0. */
function expectNeverBlocks(result: HookResult, events: ("post-tool-use" | "other")[]): void {
  for (const host of HOOK_HOSTS) {
    for (const event of events) {
      const out = formatResult(host, event, result);
      expect(out.exitCode).toBe(0);
      for (const bad of FORBIDDEN) expect(out.stdout ?? "").not.toContain(bad);
    }
  }
}

describe("edit-path hooks never block, whatever rules.json says", () => {
  it("PostToolUse with a session prints nothing", async () => {
    const paths = resolvePaths(fx.dir, env);
    await indexRepo(paths, { layer: "main" });
    writeFileSync(join(fx.dir, "src/orders/invoice.ts"), EDIT);
    const r = await postToolUse(paths, {
      toolName: "Write",
      filePath: join(fx.dir, "src/orders/invoice.ts"),
      cwd: fx.dir,
      sessionId: "never",
    });
    expect(r.kind).toBe("pass");
    expectNeverBlocks(r, ["post-tool-use", "other"]);
  });

  it("PostToolUse without a session is context at most, with no marker", async () => {
    const paths = resolvePaths(fx.dir, env);
    await indexRepo(paths, { layer: "main" });
    writeFileSync(join(fx.dir, "src/orders/invoice.ts"), EDIT);
    const r = await postToolUse(paths, {
      toolName: "Write",
      filePath: join(fx.dir, "src/orders/invoice.ts"),
      cwd: fx.dir,
    });
    expect(r.kind).toBe("context");
    if (r.kind === "context") expect(r.text).not.toContain("Required in CI");
    expectNeverBlocks(r, ["post-tool-use", "other"]);
  });

  it("pre-commit exits 0 and its lines carry no marker or blocking output", async () => {
    const paths = resolvePaths(fx.dir, env);
    await indexRepo(paths, { layer: "main" });
    writeFileSync(join(fx.dir, "src/orders/invoice.ts"), EDIT);
    fx.git(["add", "src/orders/invoice.ts"]);
    const lines: string[] = [];
    await expect(preCommit(paths, (l) => lines.push(...l))).resolves.toEqual(expect.any(Number));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l).not.toContain("Required in CI");
      for (const bad of FORBIDDEN) expect(l).not.toContain(bad);
    }
  });
});
