import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRules, resolvePaths } from "@codeplumb/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initRepo } from "./init.js";

interface Fixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<Fixture>;
};

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0)) await c();
});

describe("init rule import", () => {
  it("imports existing eslint-boundaries rules before inference and does not re-infer them", async () => {
    const fx = await materializeFixture("pnpm-turbo");
    cleanups.push(() => fx.cleanup());
    const data = mkdtempSync(join(tmpdir(), "codeplumb-init-import-"));
    cleanups.push(() => rmSync(data, { recursive: true, force: true }));
    mkdirSync(join(data, "home"), { recursive: true });
    writeFileSync(
      join(fx.dir, ".eslintrc.json"),
      JSON.stringify({
        settings: {
          "boundaries/elements": [
            { type: "api", pattern: "apps/api" },
            { type: "db", pattern: "packages/db" },
          ],
        },
        rules: {
          "boundaries/element-types": [
            "error",
            { default: "disallow", rules: [{ from: "api", allow: ["db"] }] },
          ],
        },
      }),
    );
    const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await initRepo(paths, {}, { ...process.env, HOME: join(data, "home") });
    const groups = loadRules(fx.dir).rules.groups;
    const imported = groups.filter((g) => g.source === "imported:eslint-boundaries");
    expect(imported.map((g) => [g.id, g.approved, g.mayUse])).toEqual([
      ["api", true, ["db"]],
      ["db", true, []],
    ]);
    expect(groups.some((g) => g.id === "apps-api" || g.id === "packages-db")).toBe(false);
    expect(groups.some((g) => g.source === "inferred")).toBe(true);
  }, 60_000);
});
