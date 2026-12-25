import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { indexGraph, makeRepo } from "../recipe/testkit.js";
import type { Adapter } from "./framework.js";
import { honoAdapter } from "./hono.js";
import { recipeAdapter } from "./recipe.js";

/**
 * Mount prefixes in three router layouts: type arguments on the constructor, a router exported under another name, and
 * a router a function returns. `fixtures/mount-prefixes` holds one of each, and for each an unresolvable twin whose
 * endpoints keep the path they have on their own.
 */
const root = join(import.meta.dirname, "../../../../fixtures/mount-prefixes");

function readTree(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) readTree(p, out);
    else out[relative(root, p)] = readFileSync(p, "utf8");
  }
  return out;
}

const builtIn = [honoAdapter as Adapter<unknown>];
const recipe = [recipeAdapter as Adapter<unknown>];

/** The endpoint labels of the fixture (with `edit` applied to one file), indexed by the given adapters. */
async function labels(adapters?: Adapter<unknown>[], edit?: Record<string, string>): Promise<string[]> {
  const repo = await makeRepo({ ...readTree(root), ...edit });
  const g = await indexGraph(repo.dir, { adapters });
  return g.nodes
    .filter((n) => n.kind === "endpoint")
    .map((n) => n.label)
    .sort();
}

const typed = ["GET /typed/list", "POST /typed"];
const typedDoc = ["GET /typed-doc/docs"];
const aliased = ["GET /users", "GET /users/:id", "GET /reports/daily"];
const factory = ["GET /orders/open", "POST /orders"];
// Unresolvable: the router is one of two (`audit`), or a function returns one of two (`createPicked`).
const unresolved = ["GET /a", "GET /b", "GET /day", "GET /night"];

describe("mount prefixes: built-in Hono adapter", () => {
  it("keeps the prefix of a router built with type arguments", async () => {
    expect(await labels(builtIn)).toEqual(expect.arrayContaining(typed));
  });

  it("keeps the prefix of a router exported under another name", async () => {
    expect(await labels(builtIn)).toEqual(expect.arrayContaining(aliased));
  });

  it("keeps the prefix of a router a function returns", async () => {
    expect(await labels(builtIn)).toEqual(expect.arrayContaining(factory));
  });

  it("leaves the endpoints of an unresolvable mount as they are, and guesses no prefix", async () => {
    expect(await labels(builtIn)).toEqual([...typed, ...aliased, ...factory, ...unresolved].sort());
  });
});

describe("mount prefixes: recipe adapter", () => {
  it("keeps the prefix of a router built with type arguments, for Hono and OpenAPIHono", async () => {
    expect(await labels(recipe)).toEqual(expect.arrayContaining([...typed, ...typedDoc]));
  });

  it("keeps the prefix of a router exported under another name (`export { app as x }` and `export const x = app`)", async () => {
    expect(await labels(recipe)).toEqual(expect.arrayContaining(aliased));
  });

  it("keeps the prefix of a router a function returns", async () => {
    expect(await labels(recipe)).toEqual(expect.arrayContaining(factory));
  });

  it("leaves the endpoints of an unresolvable mount as they are, and guesses no prefix", async () => {
    expect(await labels(recipe)).toEqual(
      [...typed, ...typedDoc, ...aliased, ...factory, ...unresolved].sort(),
    );
  });
});

describe("mount prefixes: both adapters together", () => {
  it("records each endpoint once, with its full path, and none without the prefix it has", async () => {
    expect(await labels()).toEqual([...typed, ...typedDoc, ...aliased, ...factory, ...unresolved].sort());
  });

  it("a factory that returns its router through a parameter, or one of two routers, is not read", async () => {
    // `createInvoices(app)` registers on its parameter and `createPicked` returns one of two routers.
    const all = await labels();
    expect(
      all.filter((l) => l.includes("/invoices") || l.includes("/picked") || l.includes("/audit")),
    ).toEqual([]);
  });

  it("a name two functions of one file both bind to a router is never taken for either", async () => {
    const twoFactories = [
      'import { Hono } from "hono";',
      "export function createOne() {",
      "  const app = new Hono();",
      '  app.get("/one", (c) => c.text("1"));',
      "  return app;",
      "}",
      "export function createTwo() {",
      "  const app = new Hono();",
      '  app.get("/two", (c) => c.text("2"));',
      "  return app;",
      "}",
      "",
    ].join("\n");
    const app = [
      'import { Hono } from "hono";',
      'import { createOne } from "./two";',
      "const app = new Hono();",
      'app.route("/one", createOne());',
      "export default app;",
      "",
    ].join("\n");
    const got = await labels(builtIn, { "apps/api/src/two.ts": twoFactories, "apps/api/src/app.ts": app });
    expect(got).toContain("GET /one");
    expect(got).toContain("GET /two");
    expect(got.filter((l) => l.startsWith("GET /one/"))).toEqual([]);
  });
});
