import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantLintConsent, resolvePaths } from "@codeplumb/core";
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

describe("codeplumb_rules_lint", () => {
  it("refuses with consent_required when human terminal consent does not exist", async () => {
    const fx = await materializeFixture("pnpm-turbo", { dirName: "repo" });
    dirs.push(fx.dir);
    const data = mkdtempSync(join(tmpdir(), "codeplumb-mcp-lint-"));
    dirs.push(data);
    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = join(data, "home");
    process.env.XDG_CONFIG_HOME = join(data, "xdg");
    try {
      const env = { ...process.env, CLAUDE_PLUGIN_DATA: data };
      const paths = resolvePaths(fx.dir, env);
      const conn = await connect({ dir: fx.dir, env, paths } as unknown as Repo, {
        getEmbedder: async () => undefined,
      });
      conns.push(conn);

      const res = await call(conn.client, "codeplumb_rules_lint", { changed: true });
      expect(res.json.error).toBe("consent_required");
      expect(String(res.json.message)).toContain("codeplumb rules lint");
    } finally {
      if (prevHome === undefined) process.env.HOME = undefined;
      else process.env.HOME = prevHome;
      if (prevXdg === undefined) process.env.XDG_CONFIG_HOME = undefined;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  });

  it("runs cleanly when consent exists and rejects conflicting flags", async () => {
    const fx = await materializeFixture("pnpm-turbo", { dirName: "repo" });
    dirs.push(fx.dir);
    const data = mkdtempSync(join(tmpdir(), "codeplumb-mcp-lint-ok-"));
    dirs.push(data);
    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = join(data, "home");
    process.env.XDG_CONFIG_HOME = join(data, "xdg");
    try {
      const env = { ...process.env, CLAUDE_PLUGIN_DATA: data };
      const paths = resolvePaths(fx.dir, env);
      grantLintConsent(paths.root);
      writeFileSync(join(fx.dir, "README.md"), "# Updated\n");

      const conn = await connect({ dir: fx.dir, env, paths } as unknown as Repo, {
        getEmbedder: async () => undefined,
      });
      conns.push(conn);

      const bad = await call(conn.client, "codeplumb_rules_lint", {
        changed: true,
        files: ["README.md"],
      });
      expect(bad.json.error).toBe("bad_arguments");

      const res = await call(conn.client, "codeplumb_rules_lint", { files: ["README.md"] });
      expect(res.json.error).toBeUndefined();
      expect(Array.isArray(res.json.findings)).toBe(true);
      expect(Array.isArray(res.json.problems)).toBe(true);
      expect(typeof res.json.linted_count).toBe("number");
    } finally {
      if (prevHome === undefined) process.env.HOME = undefined;
      else process.env.HOME = prevHome;
      if (prevXdg === undefined) process.env.XDG_CONFIG_HOME = undefined;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  });
});
