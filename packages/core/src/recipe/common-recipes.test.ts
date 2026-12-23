import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { recipeAdapter } from "../adapters/recipe.js";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { detectRecipe } from "./detect.js";
import { recipeDrift } from "./drift.js";
import { adoptRecipe, checkRecipeText, listRecipeNodes, recipeCheckOk } from "./index.js";
import { parseRecipe } from "./load.js";
import { parseRecipeLock, ruleStates } from "./lock.js";
import { type Graph, indexGraph, pathsFor } from "./testkit.js";

const helperPath = "../../test/helpers/fixture.js";
interface MaterializedFixture {
  dir: string;
  cleanup(): Promise<void>;
}
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function fixture(lang: string): Promise<{ dir: string; recipe: string }> {
  const fx = await materializeFixture(`recipe-langs/${lang}`);
  cleanups.push(() => fx.cleanup());
  return { dir: fx.dir, recipe: readFileSync(join(fx.dir, ".codeplumb/recipe.json"), "utf8") };
}

/** A symbol id as `file#name`. */
const short = (id: string): string => id.replace(/^(sym|file):[^:]+:/, "");

const endpoints = (g: Graph): string[] =>
  g.nodes
    .filter((n) => n.kind === "endpoint")
    .map((n) => n.label)
    .sort();
const tables = (g: Graph): string[] =>
  g.nodes
    .filter((n) => n.kind === "table")
    .map((n) => n.label)
    .sort();
const edges = (g: Graph, kinds: string[]): string[] => {
  const label = new Map(g.nodes.map((n) => [n.id, n.label]));
  return g.edges
    .filter((e) => kinds.includes(e.kind))
    .map((e) =>
      e.kind === "handles"
        ? `${label.get(e.src)} -> ${short(e.dst)}`
        : `${e.kind} ${short(e.src)} ${label.get(e.dst)}`,
    )
    .sort();
};

interface Expected {
  endpoints: string[];
  handles: string[];
  tables: string[];
  access: string[];
}

const EXPECTED: Record<string, Expected> = {
  java: {
    endpoints: ["EVENT user.created", "GET /users/search", "GET /users/{id}", "POST /users"],
    handles: [
      "EVENT user.created -> src/main/java/demo/UserController.java#UserController.created",
      "GET /users/search -> src/main/java/demo/UserController.java#UserController.search",
      "GET /users/{id} -> src/main/java/demo/UserController.java#UserController.get",
      "POST /users -> src/main/java/demo/UserController.java#UserController.create",
    ],
    tables: ["audit", "users"],
    access: [
      "reads src/main/java/demo/UserController.java#UserController.get users",
      "reads src/main/java/demo/UserController.java#UserController.search users",
      "writes src/main/java/demo/UserController.java#UserController.create users",
      "writes src/main/java/demo/UserController.java#UserController.created audit",
    ],
  },
  python: {
    endpoints: [
      "ALL /accounts",
      "ALL /accounts/<int:pk>",
      "GET /api/users/{user_id}",
      "GET /health",
      "MESSAGE user.saved",
      "POST /api/users",
      "PUT /api/users",
    ],
    handles: [
      "ALL /accounts -> site/accounts/views.py#index",
      "ALL /accounts/<int:pk> -> site/accounts/views.py#detail",
      "GET /api/users/{user_id} -> api/app/routers/users.py#get_user",
      "GET /health -> api/app/health.py#health",
      "MESSAGE user.saved -> api/app/routers/users.py#on_saved",
      "POST /api/users -> api/app/routers/users.py#save_user",
      "PUT /api/users -> api/app/routers/users.py#save_user",
    ],
    tables: ["users", "{table}"],
    access: [
      "reads api/app/routers/users.py#get_user users",
      "writes api/app/routers/users.py#save_user users",
      "writes api/app/routers/users.py#save_user {table}",
    ],
  },
  csharp: {
    endpoints: [
      "EVENT user.created",
      "GET /api/users/{id}",
      "GET /api/v1/status",
      "GET /health",
      "GET /todos",
      "POST /api/users",
      "POST /todos/{id}",
    ],
    handles: [
      "EVENT user.created -> Controllers/UsersController.cs#UsersController.OnCreated",
      "GET /api/users/{id} -> Controllers/UsersController.cs#UsersController.Get",
      // A lambda in top-level statements has no symbol of its own.
      "GET /api/v1/status -> TodoHandlers.cs#TodoHandlers.List",
      "GET /health -> Program.cs",
      "GET /todos -> TodoHandlers.cs#TodoHandlers.List",
      "POST /api/users -> Controllers/UsersController.cs#UsersController.Create",
      "POST /todos/{id} -> Program.cs",
    ],
    tables: ["users", "{table}"],
    access: [
      "reads Controllers/UsersController.cs#UsersController.Get users",
      "writes Controllers/UsersController.cs#UsersController.Create users",
      "writes Controllers/UsersController.cs#UsersController.Create {table}",
    ],
  },
  rust: {
    endpoints: [
      "DELETE /admin/members/{id}",
      "DELETE /api/users/{id}",
      "GET /admin/members/{id}",
      "GET /admin/stats",
      "GET /api/health",
      "GET /api/users/{id}",
      "GET /version",
      "MESSAGE server.start",
      "POST /admin/members",
      "POST /api/users",
    ],
    handles: [
      "DELETE /admin/members/{id} -> src/users.rs#remove",
      "DELETE /api/users/{id} -> src/users.rs#remove",
      "GET /admin/members/{id} -> src/users.rs#show",
      "GET /admin/stats -> src/admin/mod.rs#stats",
      "GET /api/health -> src/main.rs#health",
      "GET /api/users/{id} -> src/users.rs#show",
      "GET /version -> src/main.rs#version",
      "MESSAGE server.start -> src/main.rs#health",
      "POST /admin/members -> src/users.rs#create",
      "POST /api/users -> src/users.rs#create",
    ],
    tables: ["sessions", "users"],
    access: [
      "reads src/users.rs#show users",
      "writes src/users.rs#create users",
      "writes src/users.rs#remove sessions",
    ],
  },
  clojure: {
    endpoints: [
      "GET /admin/stats",
      "GET /api/items",
      "GET /api/items/:id",
      "GET /orders",
      "GET /users/:id",
      "NOTIFICATION initialized",
      "POST /api/items",
      "POST /users",
      "REQUEST textDocument/hover",
    ],
    handles: [
      "GET /admin/stats -> src/app/users.clj#stats",
      "GET /api/items -> src/app/api.clj#list-items",
      "GET /api/items/:id -> src/app/api.clj#show-item",
      "GET /orders -> src/app/orders.clj#list-orders",
      "GET /users/:id -> src/app/users.clj#get-user",
      'NOTIFICATION initialized -> src/app/lsp.clj#receive-notification."initialized"',
      "POST /api/items -> src/app/api.clj#create-item",
      "POST /users -> src/app/users.clj#create-user",
      'REQUEST textDocument/hover -> src/app/lsp.clj#receive-request."textDocument/hover"',
    ],
    tables: ["items", "users", "{table}"],
    access: [
      "reads src/app/api.clj#list-items items",
      "reads src/app/users.clj#get-user users",
      "writes src/app/api.clj#create-item items",
      "writes src/app/users.clj#create-user {table}",
    ],
  },
};

describe.each(Object.keys(EXPECTED))("recipe rules on fixtures/recipe-langs/%s", (lang) => {
  const expected = EXPECTED[lang] as Expected;

  it("makes exactly these endpoints, handlers, tables, reads and writes", async () => {
    const { dir } = await fixture(lang);
    const g = await indexGraph(dir);
    expect(endpoints(g)).toEqual(expected.endpoints);
    expect(edges(g, ["handles"])).toEqual(expected.handles);
    expect(tables(g)).toEqual(expected.tables);
    expect(edges(g, ["reads", "writes"])).toEqual(expected.access);
  });

  it("checks clean, and --nodes lists what the index stores", async () => {
    const { dir, recipe } = await fixture(lang);
    const paths = pathsFor(dir);
    const check = checkRecipeText(paths, recipe);
    expect(check.errors).toEqual([]);
    expect(check.rules.filter((r) => !r.valid || r.examples.failed.length > 0 || r.matches === 0)).toEqual(
      [],
    );
    expect(recipeCheckOk(check)).toBe(true);
    const nodes = await listRecipeNodes(paths, recipe, { limit: 1000 });
    expect(
      nodes.entries
        .filter((e) => e.kind === "endpoint")
        .map((e) => e.label)
        .sort(),
    ).toEqual(expected.endpoints);
  });

  it("has a lock that approves every rule, as adopt writes it, and reports no drift", async () => {
    const { dir, recipe } = await fixture(lang);
    const loaded = parseRecipe(recipe).recipe;
    const lock = parseRecipeLock(readFileSync(join(dir, ".codeplumb/recipe.lock.json"), "utf8")).lock;
    if (!loaded || !lock) throw new Error("fixture recipe or lock does not parse");
    expect([...ruleStates(loaded, lock).values()].filter((s) => s !== "approved")).toEqual([]);

    const paths = pathsFor(dir);
    const adopt = await adoptRecipe(paths);
    expect(adopt.errors).toEqual([]);
    expect(adopt.alreadyApproved).toEqual([]);
    expect(adopt.wrote).toBe(false);

    await indexRepo(paths, { layer: "main", adapters: [recipeAdapter] });
    const store = openStore(paths.dbPath);
    try {
      expect(recipeDrift(store, paths).filter((d) => d.reason !== "uncovered_sites")).toEqual([]);
      expect(() => detectRecipe(store, lock)).not.toThrow();
    } finally {
      store.close();
    }
  });
});
