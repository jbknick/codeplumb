import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../config/index.js";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { pathsFor } from "./testkit.js";
import type * as work from "./work.js";
import { runRecipeWorker } from "./worker.js";

// The second claim of the run fails, after the first item was set aside for an agent that can search.
vi.mock("./work.js", async (original) => {
  const real = await original<typeof work>();
  let claims = 0;
  return {
    ...real,
    claimRecipeWork: (...args: Parameters<typeof real.claimRecipeWork>) => {
      if (++claims > 1) throw new Error("store went away");
      return real.claimRecipeWork(...args);
    },
  };
});

const fixturePath = "../../test/helpers/fixture.js";
const fakePath = "../../test/helpers/fakeRecipeClaude.js";
const { materializeFixture } = (await import(/* @vite-ignore */ fixturePath)) as {
  materializeFixture: (name: string) => Promise<{ dir: string; cleanup(): Promise<void> }>;
};
const { writeFakeRecipeClaude } = (await import(/* @vite-ignore */ fakePath)) as {
  writeFakeRecipeClaude: (dir: string, initial?: Record<string, unknown>) => { bin: string };
};

it("releases a held item when the run fails part way", async () => {
  const fx = await materializeFixture("adapters");
  const fakeDir = mkdtempSync(join(tmpdir(), "codeplumb-fake-release-"));
  const paths = pathsFor(fx.dir);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    store.db.prepare("DELETE FROM recipe_work").run();
    store.db
      .prepare(
        `INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status)
         VALUES ('draft:held', ?, 'draft', 'explore:test', '{"sites":0}', 1, 'pending')`,
      )
      .run(store.repo());
    const fake = writeFakeRecipeClaude(fakeDir, {});
    await runRecipeWorker(store, paths, {
      config: { ...loadConfig(paths), worker: { binary: fake.bin } },
      role: "author",
    });
    expect(store.db.prepare("SELECT status, claimed_by FROM recipe_work").all()).toEqual([
      { status: "pending", claimed_by: null },
    ]);
  } finally {
    store.close();
    rmSync(fakeDir, { recursive: true, force: true });
    await fx.cleanup();
  }
});
