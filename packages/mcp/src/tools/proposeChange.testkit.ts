// A temp copy of fixtures/pnpm-turbo, indexed, with a server connected to it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heal, openStore, resolvePaths, type Store } from "@codeplumb/core";
import { type Connected, connect, type Repo } from "../testkit.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const cleanups: (() => Promise<void> | void)[] = [];

export async function cleanupFixtures(): Promise<void> {
  for (const c of cleanups.splice(0).reverse()) await c();
}

export async function setupTurbo() {
  const fx = await materializeFixture("pnpm-turbo");
  cleanups.push(() => fx.cleanup());
  const data = mkdtempSync(join(tmpdir(), "codeplumb-mcp-plan-"));
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  const env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
  const paths = resolvePaths(fx.dir, env);
  await heal(paths);
  const withStore = <T>(f: (s: Store) => T): T => {
    const s = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      return f(s);
    } finally {
      s.close();
    }
  };
  const repo = { dir: fx.dir, env, paths } as unknown as Repo;
  const conn: Connected = await connect(repo, { getEmbedder: async () => undefined });
  cleanups.push(() => conn.close());
  return { fx, data, paths, withStore, ...conn };
}
