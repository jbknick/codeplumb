import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { healthOfCheckout } from "@codeplumb/core";
import { afterAll, describe, expect, it } from "vitest";
import { handleApi } from "../api.js";
import { fixtureStore } from "../testkit.js";
import type { ApiContext } from "../types.js";
import { clearHealthCache } from "./health.js";

const { store, dir } = fixtureStore("pnpm-turbo");
// The snapshot reads the commit and its date from git: an empty commit in the store's temp folder is enough.
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "CodePlumb Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "CodePlumb Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
execFileSync("git", ["init", "-q"], { cwd: dir, env });
execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "fixture"], { cwd: dir, env });

afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const ctx = { store, paths: { root: dir } } as unknown as ApiContext;
const get = () => handleApi(ctx, "/api/health", new URLSearchParams());

describe("GET /api/health", () => {
  it("equals healthOfCheckout for the same store", () => {
    const body = get();
    expect(body).toEqual(healthOfCheckout(store, dir));
    expect((body as ReturnType<typeof healthOfCheckout>).scopes.some((s) => s.kind === "workspace")).toBe(
      true,
    );
  });

  it("keeps the answer until the cache is cleared", () => {
    const first = get();
    expect(get()).toBe(first);
    clearHealthCache();
    expect(get()).not.toBe(first);
  });
});
