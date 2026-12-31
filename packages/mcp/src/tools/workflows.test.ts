import { indexRepo, syncBacklog } from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeRepo, type Repo, SLUG_SOURCE, silentLog } from "../testkit.js";
import { describeWorkflowTool } from "./describeWorkflow.js";
import { recipeWorkflowTool } from "./recipeWorkflow.js";

describe("compound MCP workflow tools", () => {
  let repo: Repo;

  beforeEach(() => {
    repo = makeRepo({ "src/slug.ts": SLUG_SOURCE });
  });

  afterEach(() => {
    repo.cleanup();
  });

  it("codeplumb_describe_workflow reports unindexed repos and host-specific model routing", async () => {
    const res = await repo.withStore(
      async (store) =>
        (await describeWorkflowTool.run(
          { host: "codex" },
          { paths: repo.paths, store, log: silentLog, env: repo.env, getEmbedder: async () => undefined },
        )) as Record<string, unknown>,
    );
    expect(res.indexed).toBe(false);
    expect(res.model_routing).toMatchObject({
      tier: "fast",
      recommended_model: "luna",
      by_host: {
        claude: "haiku",
        codex: "luna",
        gemini: "helium",
        antigravity: "helium",
        fallback: "calling_model",
      },
    });
  });

  it("codeplumb_describe_workflow returns backlog counts and auto-detects clientName", async () => {
    await indexRepo(repo.paths, { layer: "main", precise: false });
    repo.withStore((store) => syncBacklog(store, { root: repo.paths.root }));

    const agy = await repo.withStore(
      async (store) =>
        (await describeWorkflowTool.run(
          {},
          {
            paths: repo.paths,
            store,
            log: silentLog,
            env: repo.env,
            clientName: "Antigravity",
            getEmbedder: async () => undefined,
          },
        )) as Record<string, unknown>,
    );
    expect(agy.indexed).toBe(true);
    expect(agy.model_routing).toMatchObject({ recommended_model: "helium" });

    const other = await repo.withStore(
      async (store) =>
        (await describeWorkflowTool.run(
          {},
          {
            paths: repo.paths,
            store,
            log: silentLog,
            env: repo.env,
            clientName: "Cursor",
            getEmbedder: async () => undefined,
          },
        )) as Record<string, unknown>,
    );
    expect(other.model_routing).toMatchObject({ recommended_model: "calling_model" });
    expect(String(other.next_steps)).toContain("the calling model");
  });

  it("codeplumb_recipe_workflow runs deterministic detection and returns model routing", async () => {
    await indexRepo(repo.paths, { layer: "main", precise: false });
    const res = await repo.withStore(
      async (store) =>
        (await recipeWorkflowTool.run(
          { detect: true },
          {
            paths: repo.paths,
            store,
            log: silentLog,
            env: repo.env,
            clientName: "Claude Code",
            getEmbedder: async () => undefined,
          },
        )) as Record<string, unknown>,
    );
    expect(res.indexed).toBe(true);
    expect(res.model_routing).toMatchObject({
      tier: "fast",
      recommended_model: "haiku",
    });
    expect(res.detected).toBeDefined();
  });
});
