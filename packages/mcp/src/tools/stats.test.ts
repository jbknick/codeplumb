import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendCatches, resolvePaths } from "@codeplumb/core";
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

describe("codeplumb_stats", () => {
  it("returns sanitized catch-log stats and rejects bad since windows", async () => {
    const fx = await materializeFixture("pnpm-turbo", { dirName: "repo" });
    dirs.push(fx.dir);
    const data = mkdtempSync(join(tmpdir(), "codeplumb-mcp-stats-"));
    dirs.push(data);
    const env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
    const paths = resolvePaths(fx.dir, env);
    appendCatches(paths.logsDir, [
      {
        ts: new Date().toISOString(),
        key: "k1",
        check: "cycles",
        path: "src/a\u200bb.ts",
        event: "caught",
        session: "s1",
        reprompted: false,
      },
    ]);

    const conn = await connect({ dir: fx.dir, env, paths } as unknown as Repo, {
      getEmbedder: async () => undefined,
    });
    conns.push(conn);

    const ok = await call(conn.client, "codeplumb_stats", { since: "7d" });
    expect(ok.json.error).toBeUndefined();
    const total = ok.json.total as { caught: number };
    expect(total.caught).toBeGreaterThanOrEqual(1);
    const top = ok.json.top_paths as { path: string }[];
    expect(top[0]?.path).not.toContain("\u200b");

    const bad = await call(conn.client, "codeplumb_stats", { since: "invalid" });
    expect(bad.json.error).toBe("bad_arguments");
  });
});
