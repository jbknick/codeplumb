import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexRepo, readCatches, resolvePaths } from "@codeplumb/core";
import { afterEach, describe, expect, it } from "vitest";
import { runHookText as runHook } from "./testkit.js";

interface Fx {
  repos: { web: string; api: string };
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeMultirepo } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeMultirepo: () => Promise<Fx>;
};

let fx: Fx;
let data: string;
afterEach(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
});

describe("the catch log of a workspace", () => {
  it("says which repo each entry is from", async () => {
    fx = await materializeMultirepo();
    data = mkdtempSync(join(tmpdir(), "codeplumb-catch-workspace-"));
    const env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
    const paths = resolvePaths(fx.repos.api, env);
    await indexRepo(paths, { layer: "main" });
    const file = join(fx.repos.api, "src/quiet.ts");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "// @ts-ignore\nexport const quiet: number = 1;\n");
    const hook = (name: "post-tool-use" | "stop", input: object) =>
      runHook(name, [], fx.repos.api, env, () => undefined, JSON.stringify(input));
    await hook("post-tool-use", {
      session_id: "s1",
      cwd: fx.repos.api,
      tool_name: "Write",
      tool_input: { file_path: file },
    });
    await hook("stop", { session_id: "s1", cwd: fx.repos.api });
    expect(readCatches(paths.logsDir).map((e) => [e.check, e.repo])).toEqual([["suppression", paths.repo]]);
  });
});
