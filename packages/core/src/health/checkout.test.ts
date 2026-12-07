import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import { healthOfCheckout, toUtcSeconds } from "./checkout.js";

// The fixture helper lives outside tsconfig rootDir (src), so load it dynamically by path.
interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string, opts?: { fixedDates?: boolean }) => Promise<MaterializedFixture>;
};

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe("healthOfCheckout", () => {
  it("reads sha and committer date from git and the repo name from the ids", async () => {
    const fx = await materializeFixture("pnpm-turbo", { fixedDates: true });
    const data = mkdtempSync(join(tmpdir(), "codeplumb-health-data-"));
    cleanups.push(
      () => rmSync(data, { recursive: true, force: true }),
      () => fx.cleanup(),
    );
    const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    await indexRepo(paths, { layer: "main" });
    const store = openStore(paths.dbPath, { repo: paths.repo });
    cleanups.push(() => store.close());

    const snap = healthOfCheckout(store, fx.dir);
    expect(snap.repo).toBe("pnpm-turbo");
    expect(snap.sha).toBe(fx.git(["rev-parse", "HEAD"]).trim());
    expect(snap.committed_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(snap.committed_at).toBe("2026-01-01T00:00:00Z");
    const repo = snap.scopes[0];
    expect(repo).toMatchObject({ kind: "repo", id: "pnpm-turbo" });
    expect(repo?.metrics.functions).toBeGreaterThan(0);
    expect(snap.scopes.some((s) => s.kind === "workspace")).toBe(true);
    expect(repo?.metrics.hubs).toBeLessThanOrEqual(repo?.metrics.functions ?? 0);
  });
});

describe("toUtcSeconds", () => {
  it("converts any offset to UTC to the second", () => {
    expect(toUtcSeconds("2026-11-23T10:14:02+01:00")).toBe("2026-11-23T09:14:02Z");
    expect(toUtcSeconds("2026-11-22T23:30:00-05:00")).toBe("2026-11-23T04:30:00Z");
    expect(toUtcSeconds("2026-01-01T00:00:00Z")).toBe("2026-01-01T00:00:00Z");
  });
  it("rejects text that is not a date", () => {
    expect(() => toUtcSeconds("nope")).toThrow();
  });
});
