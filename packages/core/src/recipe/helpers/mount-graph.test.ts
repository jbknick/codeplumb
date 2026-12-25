import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recipeAdapter } from "../../adapters/recipe.js";
import { adaptersRecipeText, endpointLabels, indexGraph, makeRepo } from "../testkit.js";
import { mergePaths, patternMatches } from "./mount-graph.js";

describe("mergePaths and patternMatches", () => {
  it("merges base paths, prefixes and route paths", () => {
    expect(mergePaths(["/api", "/posts/:id"])).toBe("/api/posts/:id");
    expect(mergePaths(["/api/users", "/v1", "/"])).toBe("/api/users/v1");
    expect(mergePaths(["", "/"])).toBe("/");
    expect(mergePaths(["/api/", "posts"])).toBe("/api/posts");
  });
  it("matches middleware patterns", () => {
    expect(patternMatches("/*", "/health")).toBe(true);
    expect(patternMatches("/api/*", "/api/posts/:id")).toBe(true);
    expect(patternMatches("/api/*", "/apix")).toBe(false);
  });
});

const pkg = (name: string, deps: Record<string, string>) =>
  JSON.stringify({ name, version: "0.0.0", dependencies: deps });

describe("the spike's Hono cases, from the committed recipe", () => {
  it("mounts a sub-app of another package at /api and /api/users, applies .basePath and reads an imported constant", async () => {
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["apps/*", "packages/*"] }),
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n",
      ".codeplumb/recipe.json": adaptersRecipeText(),
      "apps/server/package.json": pkg("@demo/server", { "@demo/posts": "workspace:*", hono: "^4.0.0" }),
      "apps/server/src/paths.ts": `export const HEALTH_PATH = "/health";\n`,
      "apps/server/src/users.ts": `import { Hono } from "hono";
export const users = new Hono().basePath("/v1").get("/", listUsers).post(createUser);
function listUsers() {}
function createUser() {}
`,
      "apps/server/src/app.ts": `import { Hono } from "hono";
import { posts } from "@demo/posts";
import { HEALTH_PATH } from "./paths";
import { users } from "./users";
export const app = new Hono();
app.get(HEALTH_PATH, (c) => c.text("ok"));
app.route("/api", posts);
app.route("/api/users", users);
`,
      "packages/posts/package.json": JSON.stringify({
        name: "@demo/posts",
        version: "0.0.0",
        main: "./src/index.ts",
        dependencies: { hono: "^4.0.0" },
      }),
      "packages/posts/src/index.ts": `export { posts } from "./routes";\n`,
      "packages/posts/src/routes.ts": `import { Hono } from "hono";
export const posts = new Hono();
posts.get("/posts/:id", (c) => c.json({}));
posts.on(["PUT", "PATCH"], "/posts/:id", (c) => c.json({}));
`,
    });
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual([
      "GET /api/posts/:id",
      "GET /api/users/v1",
      "GET /health",
      "PATCH /api/posts/:id",
      "POST /api/users/v1",
      "PUT /api/posts/:id",
    ]);
    // Every endpoint belongs to the package of the app at the top of the mount chain.
    expect(new Set(g.nodes.filter((n) => n.kind === "endpoint").map((n) => n.ws))).toEqual(
      new Set(["ws:repo:@demo/server"]),
    );
  });
});

const expressRecipeText = readFileSync(
  join(import.meta.dirname, "../../../../../docs/recipes/node-express-realworld-example-app.recipe.json"),
  "utf8",
);

describe("a default-exported router keeps its mount prefix", () => {
  const files = (routerFile: string) => ({
    "package.json": pkg("app", { express: "^4.0.0" }),
    ".codeplumb/recipe.json": expressRecipeText,
    "src/app.ts": `import express from "express";
import tags from "./routes/tags";
const app = express();
app.use("/api", tags);
`,
    "src/routes/tags.ts": routerFile,
  });
  const cases: [string, string][] = [
    [
      "export default of a declared router",
      `import { Router } from "express";
const router = Router();
router.get("/tags", (req, res) => res.json({}));
export default router;
`,
    ],
    [
      "export { r as default }",
      `import { Router } from "express";
const router = Router();
router.get("/tags", (req, res) => res.json({}));
export { router as default };
`,
    ],
    [
      "export default of a call chain on a router",
      `import { Router } from "express";
export default Router().get("/tags", (req, res) => res.json({}));
`,
    ],
  ];
  cases.push([
    "export default with a trailing comment",
    `import { Router } from "express";
const router = Router();
router.get("/tags", (req, res) => res.json({}));
export default router; // mounted at /api
`,
  ]);
  for (const [name, routerFile] of cases) {
    it(`gives GET /api/tags for ${name}`, async () => {
      const repo = await makeRepo(files(routerFile));
      const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
      expect(endpointLabels(g)).toEqual(["GET /api/tags"]);
    });
  }
});

describe("a router that is both a named and the default export", () => {
  it("keeps /api when imported by name", async () => {
    const repo = await makeRepo({
      "package.json": pkg("app", { express: "^4.0.0" }),
      ".codeplumb/recipe.json": expressRecipeText,
      "src/app.ts": `import express from "express";
import { router } from "./routes/tags";
const app = express();
app.use("/api", router);
`,
      "src/routes/tags.ts": `import { Router } from "express";
export const router = Router();
router.get("/tags", (req, res) => res.json({}));
export default router;
`,
    });
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /api/tags"]);
  });

  it("does not re-key a local router for a re-exported default", async () => {
    const repo = await makeRepo({
      "package.json": pkg("app", { express: "^4.0.0" }),
      ".codeplumb/recipe.json": expressRecipeText,
      "src/app.ts": `import express from "express";
import { router } from "./routes/tags";
const app = express();
app.use("/api", router);
`,
      "src/routes/other.ts": `import { Router } from "express";
export const router = Router();
`,
      "src/routes/tags.ts": `import { Router } from "express";
export const router = Router();
router.get("/tags", (req, res) => res.json({}));
export { router as default } from "./other";
`,
    });
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /api/tags"]);
  });
});

describe("a path the helpers cannot read stays visible", () => {
  it("keeps the unreadable piece as {name}, gives the node a reason and its edges low confidence", async () => {
    const repo = await makeRepo({
      "package.json": pkg("app", { hono: "^4.0.0" }),
      ".codeplumb/recipe.json": adaptersRecipeText(),
      "src/app.ts": `import { Hono } from "hono";
import { PREFIX } from "some-config";
export const app = new Hono();
function handler() {}
export function add(path: string) {
  app.get(path, handler);
}
app.get(\`\${PREFIX}/items\`, handler);
app.get("/ok", handler);
`,
    });
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /ok", "GET /{PREFIX}/items", "GET /{path}"].sort());
    const byLabel = (l: string) => g.nodes.find((n) => n.label === l);
    expect(byLabel("GET /{path}")?.data.reason).toBe("path is a function parameter");
    expect(byLabel("GET /{PREFIX}/items")?.data.reason).toBe("path is not a literal or const string");
    expect(byLabel("GET /ok")?.data.reason).toBeUndefined();
    const handles = (label: string) =>
      g.edges.filter((e) => e.kind === "handles" && e.src === byLabel(label)?.id).map((e) => e.confidence);
    expect(handles("GET /{path}")).toEqual(["low"]);
    expect(handles("GET /{PREFIX}/items")).toEqual(["low"]);
    expect(handles("GET /ok")).toEqual(["high"]);
  });

  it("a receiver that is not a declared router is never an endpoint", async () => {
    const repo = await makeRepo({
      "package.json": pkg("app", { hono: "^4.0.0" }),
      ".codeplumb/recipe.json": adaptersRecipeText(),
      "src/app.ts": `import { Hono } from "hono";
export const app = new Hono();
const cache = new Map<string, string>();
cache.get("/not-a-route");
db.select().all("/nope", handler);
app.get("/yes", () => cache.get("x"));
`,
    });
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /yes"]);
  });
});

describe("a router exported under another name, or made by a factory, keeps its mount prefix", () => {
  const files = (extra: Record<string, string>, indexSource: string) => ({
    "package.json": pkg("app", { hono: "^4.0.0" }),
    ".codeplumb/recipe.json": adaptersRecipeText(),
    "src/index.ts": indexSource,
    ...extra,
  });
  const exportedAs = `import { Hono } from "hono";
const app = new Hono();
app.get("/tick", handler);
function handler() {}
export { app as cronRouter };
`;
  const factory = `import { Hono } from "hono";
export function createSlack() {
  const app = new Hono();
  app.post("/events", handler);
  return app;
}
function handler() {}
`;

  it("gives GET /cron/tick for export { app as cronRouter }", async () => {
    const repo = await makeRepo(
      files(
        { "src/cron.ts": exportedAs },
        `import { Hono } from "hono";
import { cronRouter } from "./cron";
const root = new Hono();
root.route("/cron", cronRouter);
`,
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /cron/tick"]);
  });

  it("gives GET /cron/tick for import { cronRouter as c }", async () => {
    const repo = await makeRepo(
      files(
        { "src/cron.ts": exportedAs },
        `import { Hono } from "hono";
import { cronRouter as c } from "./cron";
const root = new Hono();
root.route("/cron", c);
`,
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /cron/tick"]);
  });

  it("keeps the prefix of a router exported under its own name", async () => {
    const repo = await makeRepo(
      files(
        {
          "src/cron.ts": `import { Hono } from "hono";
export const cron = new Hono();
cron.get("/tick", () => {});
`,
        },
        `import { Hono } from "hono";
import { cron } from "./cron";
const root = new Hono();
root.route("/cron", cron);
`,
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /cron/tick"]);
  });

  it("gives POST /slack/events for a mounted call of a factory", async () => {
    const repo = await makeRepo(
      files(
        { "src/slack.ts": factory },
        `import { Hono } from "hono";
import { createSlack } from "./slack";
const root = new Hono();
root.route("/slack", createSlack());
`,
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["POST /slack/events"]);
  });

  it("gives both endpoints together", async () => {
    const repo = await makeRepo(
      files(
        { "src/cron.ts": exportedAs, "src/slack.ts": factory },
        `import { Hono } from "hono";
import { cronRouter } from "./cron";
import { createSlack } from "./slack";
const root = new Hono();
root.route("/cron", cronRouter);
root.route("/slack", createSlack());
`,
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /cron/tick", "POST /slack/events"]);
  });

  it("leaves the mount unresolved for a factory with two different returns, and records no wrong prefix", async () => {
    const repo = await makeRepo(
      files(
        {
          "src/slack.ts": `import { Hono } from "hono";
export function createSlack(flag: boolean) {
  const a = new Hono();
  a.post("/events", handler);
  const b = new Hono();
  b.post("/other", handler);
  if (flag) return a;
  return b;
}
function handler() {}
`,
        },
        `import { Hono } from "hono";
import { createSlack } from "./slack";
const root = new Hono();
root.route("/slack", createSlack(true));
`,
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    const labels = endpointLabels(g);
    expect(labels.filter((l) => l.includes("/slack"))).toEqual([]);
  });

  const slackIndex = (call: string) => `import { Hono } from "hono";
import { createSlack } from "./slack";
const root = new Hono();
root.route("/slack", ${call});
`;

  it("keeps the prefix of a factory with a guard return null before the router", async () => {
    const repo = await makeRepo(
      files(
        {
          "src/slack.ts": `import { Hono } from "hono";
export function createSlack(token?: string) {
  if (!token) return null;
  const app = new Hono();
  app.post("/events", handler);
  return app;
}
function handler() {}
`,
        },
        slackIndex('createSlack("t")!'),
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["POST /slack/events"]);
  });

  it("keeps the prefix of a factory that returns the same router twice", async () => {
    const repo = await makeRepo(
      files(
        {
          "src/slack.ts": `import { Hono } from "hono";
export function createSlack(dev: boolean) {
  const app = new Hono();
  app.post("/events", handler);
  if (dev) {
    return app;
  }
  return app;
}
function handler() {}
`,
        },
        slackIndex("createSlack(true)"),
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["POST /slack/events"]);
  });

  it("does not swap routers when exports alias each other's local names", async () => {
    const repo = await makeRepo(
      files(
        {
          "src/r.ts": `import { Hono } from "hono";
const a = new Hono();
a.get("/a", () => {});
const b = new Hono();
b.get("/b", () => {});
export { a as b, b as a };
`,
        },
        `import { Hono } from "hono";
import { a } from "./r";
const root = new Hono();
root.route("/m", a);
`,
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /a", "GET /m/b"]);
  });

  it("does not file a local router under an exported alias of another router", async () => {
    const repo = await makeRepo(
      files(
        {
          "src/r.ts": `import { Hono } from "hono";
export const a = new Hono();
a.get("/a", () => {});
const x = new Hono();
x.get("/x", () => {});
const root = new Hono();
root.route("/local", x);
export { a as x };
`,
        },
        `import { Hono } from "hono";
const app = new Hono();
`,
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /a", "GET /local/x"]);
  });

  it("a re-export chain is not followed: a barrel's export { r } from keeps no prefix (as before)", async () => {
    const repo = await makeRepo(
      files(
        {
          "src/cron.ts": exportedAs,
          "src/barrel.ts": `export { cronRouter } from "./cron";
`,
        },
        `import { Hono } from "hono";
import { cronRouter } from "./barrel";
const root = new Hono();
root.route("/cron", cronRouter);
`,
      ),
    );
    const g = await indexGraph(repo.dir, { adapters: [recipeAdapter] });
    expect(endpointLabels(g)).toEqual(["GET /tick"]);
  });
});
