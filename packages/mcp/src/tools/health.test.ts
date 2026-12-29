import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heal, resolvePaths } from "@codeplumb/core";
import { afterEach, describe, expect, it } from "vitest";
import { call, connect, type Repo } from "../testkit.js";

const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string, opts?: { dirName?: string }) => Promise<{ dir: string }>;
};

const dirs: string[] = [];
const conns: Awaited<ReturnType<typeof connect>>[] = [];

afterEach(async () => {
  while (conns.length > 0) await conns.pop()?.close();
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("codeplumb_health", () => {
  it("returns local health scopes and honors the scope filter", async () => {
    const fx = await materializeFixture("pnpm-turbo", { dirName: "repo" });
    dirs.push(fx.dir);
    const data = mkdtempSync(join(tmpdir(), "codeplumb-mcp-health-"));
    dirs.push(data);
    const env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
    const paths = resolvePaths(fx.dir, env);
    await heal(paths);

    const conn = await connect({ dir: fx.dir, env, paths } as unknown as Repo, {
      getEmbedder: async () => undefined,
    });
    conns.push(conn);

    const all = await call(conn.client, "codeplumb_health", {});
    expect(all.json.error).toBeUndefined();
    const scopes = all.json.scopes as { kind: string; id: string; metrics: { functions: number } }[];
    expect(scopes.some((s) => s.kind === "repo")).toBe(true);
    expect(scopes.find((s) => s.kind === "repo")?.metrics.functions).toBeGreaterThan(0);

    const onlyRepo = await call(conn.client, "codeplumb_health", { scope: "repo" });
    const repoScopes = onlyRepo.json.scopes as { kind: string }[];
    expect(repoScopes.every((s) => s.kind === "repo")).toBe(true);
  });
});
