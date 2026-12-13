import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexRepo, resolvePaths } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasNoIndex } from "./map.js";

interface Fx {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<Fx>;
};

let data: string;
let fx: Fx | undefined;
beforeEach(() => {
  data = mkdtempSync(join(realpathSync(tmpdir()), "codeplumb-map-index-"));
});
afterEach(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
  fx = undefined;
});

describe("hasNoIndex", () => {
  it("is true before `codeplumb init`, creates no database, and is false once the repo is indexed", async () => {
    fx = await materializeFixture("pnpm-turbo");
    const env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
    const paths = resolvePaths(fx.dir, env);
    expect(hasNoIndex(paths)).toBe(true);
    expect(existsSync(paths.dbPath)).toBe(false); // asking did not create an empty database
    await indexRepo(paths, { layer: "main" });
    expect(hasNoIndex(paths)).toBe(false);
  });
});
