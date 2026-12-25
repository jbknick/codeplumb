import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, resolvePaths } from "@codeplumb/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initRepo } from "./init.js";

interface Materialized {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFiles } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFiles: (files: Record<string, string>) => Promise<Materialized>;
};

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0)) await c();
});

const base = {
  "package.json": '{ "name": "x", "private": true }',
  "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n',
  "apps/web/package.json": '{ "name": "@t/web", "private": true, "dependencies": { "axios": "^1.7.0" } }',
};
const apiCalls = `import axios from "axios";
const api = axios.create({ baseURL: "https://example.test/api" });
export const a = () => api.get("/users");
export const b = () => api.get("/orders");
export const c = () => api.get("/items");
`;
const localCalls = `const client = makeClient();
export const d = () => client.get("/one");
export const e = () => client.get("/two");
export const f = () => client.get("/three");
`;

async function init(files: Record<string, string>): Promise<{ queued: string[]; out: string }> {
  const repo = await materializeFiles({ ...base, ...files });
  cleanups.push(() => repo.cleanup());
  const data = mkdtempSync(join(tmpdir(), "codeplumb-init-templates-"));
  cleanups.push(() => rmSync(data, { recursive: true, force: true }));
  mkdirSync(join(data, "home"), { recursive: true });
  const paths = resolvePaths(repo.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    out.push(String(c));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await initRepo(paths, {}, { ...process.env, HOME: join(data, "home") });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    const rows = store.db
      .prepare("SELECT reasons FROM recipe_work WHERE task = 'draft' AND target LIKE 'shape:%'")
      .all() as { reasons: string }[];
    const queued = rows
      .map((r) => JSON.parse(r.reasons) as { probe: string; examples: string[] })
      .filter((r) => r.probe === "http-request")
      .flatMap((r) => r.examples);
    return { queued, out: out.join("") };
  } finally {
    store.close();
  }
}

describe("init proposes from templates before it queues candidates", () => {
  it("queues no http-request candidate for the sites a kept template rule covers", async () => {
    const got = await init({ "apps/web/src/calls.ts": apiCalls });
    expect(got.out).toContain("recipe template: axios, 1 rule proposed");
    expect(got.queued).toEqual([]);
    expect(got.out).not.toContain("recipe candidate: http-request");
  });

  it("queues exactly the sites no template covers", async () => {
    const got = await init({ "apps/web/src/calls.ts": apiCalls, "apps/web/src/local.ts": localCalls });
    expect(got.queued).toEqual([
      "apps/web/src/local.ts:2",
      "apps/web/src/local.ts:3",
      "apps/web/src/local.ts:4",
    ]);
  });
});
