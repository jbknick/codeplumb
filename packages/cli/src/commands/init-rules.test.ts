import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "@codeplumb/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initRepo } from "./init.js";

vi.mock("@codeplumb/core", async (orig) => ({
  ...(await orig<typeof import("@codeplumb/core")>()),
  inferAndWriteRules: () => {
    throw new Error("Invalid rules: too many groups\nsecond line");
  },
}));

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

describe("init rule inference", () => {
  it("prints one warning and still completes when inference throws", async () => {
    const fx = await materializeFixture("pnpm-turbo");
    cleanups.push(() => fx.cleanup());
    const data = mkdtempSync(join(tmpdir(), "codeplumb-init-rules-"));
    cleanups.push(() => rmSync(data, { recursive: true, force: true }));
    mkdirSync(join(data, "home"), { recursive: true });
    const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    const err: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((c) => {
      err.push(String(c));
      return true;
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await expect(initRepo(paths, {}, { ...process.env, HOME: join(data, "home") })).resolves.toBeUndefined();
    const warnings = err.filter((l) => l.startsWith("Rule inference skipped:"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.trimEnd().split("\n")).toHaveLength(1);
    expect(warnings[0]).not.toContain("second line");
  });
});
