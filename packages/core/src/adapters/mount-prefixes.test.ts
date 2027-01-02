import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { indexGraph, makeRepo } from "../recipe/testkit.js";
import { expectProportionalAsync } from "../testing/ratio.js";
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

describe("mount prefixes: a router exported as the default under its own name", () => {
  const files = {
    "package.json": JSON.stringify({ name: "api", dependencies: { hono: "4" } }),
    "src/files.ts":
      'import { Hono } from "hono";\nconst route = new Hono();\nroute.get("/raw", (c) => c.text(""));\nexport default route;\n',
    "src/group.ts":
      'import { Hono } from "hono";\nimport raw from "./files";\nexport const group = new Hono();\ngroup.route("/", raw);\n',
    "src/app.ts":
      'import { Hono } from "hono";\nimport { group } from "./group";\nconst app = new Hono();\napp.route("/api/files", group);\n',
  };
  it("keeps every prefix on the way", async () => {
    const repo = await makeRepo(files);
    const g = await indexGraph(repo.dir, { adapters: builtIn });
    expect(g.nodes.filter((n) => n.kind === "endpoint").map((n) => n.label)).toEqual(["GET /api/files/raw"]);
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
});

/**
 * Inputs a mount must not turn into a prefix the endpoint does not have. Each case is read by the built-in adapter,
 * by the recipe (the fixture's recipe without `call-return`, as an adopter of an earlier release has it) and by both
 * together; the three must give the same endpoints, each once.
 */
describe("mount prefixes: no prefix an endpoint does not have", () => {
  const hono = 'import { Hono } from "hono";\n';
  const handler = "(c) => c.text('x')";
  const tree = readTree(root);
  const recipeJson = JSON.parse(tree[".codeplumb/recipe.json"] as string) as { helpers: string[] };
  recipeJson.helpers = recipeJson.helpers.filter((h) => h !== "call-return");
  const base: Record<string, string> = {
    "package.json": tree["package.json"] as string,
    "pnpm-workspace.yaml": tree["pnpm-workspace.yaml"] as string,
    "apps/api/package.json": tree["apps/api/package.json"] as string,
    ".codeplumb/recipe.json": JSON.stringify(recipeJson),
  };
  const src = (files: Record<string, string>): Record<string, string> =>
    Object.fromEntries([
      ...Object.entries(base),
      ...Object.entries(files).map(([k, v]) => [`apps/api/src/${k}`, v]),
    ]);
  async function read(files: Record<string, string>, adapters?: Adapter<unknown>[]): Promise<string[]> {
    const repo = await makeRepo(src(files));
    const g = await indexGraph(repo.dir, { adapters });
    return g.nodes
      .filter((n) => n.kind === "endpoint")
      .map((n) => n.label)
      .sort();
  }
  const get = `app.get("/x", ${handler});`;
  const top = `${hono}const app = new Hono();\n`;
  type Case = [string, Record<string, string>, string[]];
  const cases: Case[] = [
    [
      "two factories of one file that each declare `const app`, mounted at /p1 and /p2",
      {
        "two.ts": `${hono}export function createOne() {\n  const app = new Hono();\n  app.get("/one", ${handler});\n  return app;\n}\nexport function createTwo() {\n  const app = new Hono();\n  app.get("/two", ${handler});\n  return app;\n}\n`,
        "app.ts": `${hono}import { createOne, createTwo } from "./two";\nconst root = new Hono();\nroot.route("/p1", createOne());\nroot.route("/p2", createTwo());\n`,
      },
      ["GET /one", "GET /two"],
    ],
    [
      "a factory whose inner `const app` shadows a top-level `app`",
      {
        "f.ts": `${hono}const app = new Hono();\napp.get("/top", ${handler});\nexport function make() {\n  const app = new Hono();\n  app.get("/in", ${handler});\n  return app;\n}\n`,
        "app.ts": `${hono}import { make } from "./f";\nconst root = new Hono();\nroot.route("/p", make());\n`,
      },
      ["GET /in", "GET /top"],
    ],
    [
      "a function that returns its parameter, named like a top-level app",
      {
        "top.ts": `${hono}const app = new Hono();\napp.get("/top", ${handler});\nexport function wrap(app: Hono) {\n  return app;\n}\n`,
        "app.ts": `${hono}import { wrap } from "./top";\nconst root = new Hono();\nconst x = new Hono();\nroot.route("/sub", wrap(x));\n`,
      },
      ["GET /top"],
    ],
    [
      "a router that is assigned to again, returned by a factory and exported under another name",
      {
        "other.ts": `${hono}export const other = new Hono();\n`,
        "r.ts": `${hono}import { other } from "./other";\nlet r = new Hono();\nr.get("/first", ${handler});\nr = other;\nexport function make() {\n  return r;\n}\nlet q = new Hono();\nq.get("/second", ${handler});\nq = other;\nexport { q as api };\n`,
        "app.ts": `${hono}import { make, api } from "./r";\nconst root = new Hono();\nroot.route("/f", make());\nroot.route("/a", api);\n`,
      },
      ["GET /first", "GET /second"],
    ],
    [
      "a factory mounted by an adopter whose recipe does not list call-return: one node per route",
      {
        "orders.ts": `${hono}export function createOrders() {\n  const app = new Hono();\n  app.get("/open", ${handler});\n  return app;\n}\n`,
        "app.ts": `${hono}import { createOrders } from "./orders";\nconst root = new Hono();\nroot.route("/orders", createOrders());\n`,
      },
      ["GET /orders/open"],
    ],
    [
      "a default-exported factory and a factory that returns a call (one level only)",
      {
        "d.ts": `${hono}export default function make() {\n  const app = new Hono();\n  app.get("/d", ${handler});\n  return app;\n}\n`,
        "n.ts": `${hono}function base() {\n  const app = new Hono();\n  app.get("/n", ${handler});\n  return app;\n}\nexport function nested() {\n  return base();\n}\n`,
        "app.ts": `${hono}import make from "./d";\nimport { nested } from "./n";\nconst root = new Hono();\nroot.route("/p", make());\nroot.route("/q", nested());\n`,
      },
      ["GET /d", "GET /n"],
    ],
    [
      "a router mounted on itself through its alias",
      {
        "a.ts": `${hono}const app = new Hono();\napp.get("/k", ${handler});\nexport { app as alias };\n`,
        "b.ts": `import { alias } from "./a";\nalias.route("/self", alias);\n`,
      },
      ["GET /k"],
    ],
    [
      "a function declared twice in one file (a .js file) is not followed",
      {
        "f.js": `import { Hono } from "hono";\nexport function make() {\n  const a = new Hono();\n  a.get("/one", ${handler});\n  return a;\n}\nexport function make() {\n  const b = new Hono();\n  b.get("/two", ${handler});\n  return b;\n}\n`,
        "app.ts": `${hono}import { make } from "./f";\nconst root = new Hono();\nroot.route("/p", make());\n`,
      },
      ["GET /one", "GET /two"],
    ],
    [
      "a top-level factory and a nested function of the same name, nested first and last",
      {
        "t.ts": `${hono}export function other() {\n  const make = () => 1;\n  return make();\n}\nexport function make() {\n  const app = new Hono();\n  app.get("/t", ${handler});\n  return app;\n}\nexport function later() {\n  const make = () => 2;\n  return make();\n}\n`,
        "app.ts": `${hono}import { make } from "./t";\nconst root = new Hono();\nroot.route("/p", make());\n`,
      },
      ["GET /p/t"],
    ],
    [
      "a function with TypeScript overloads is still one function",
      {
        "ov.ts": `${hono}export function make(a: string): Hono;\nexport function make(a?: string): Hono;\nexport function make(a?: string): Hono {\n  const app = new Hono();\n  app.get("/ov", ${handler});\n  return app;\n}\n`,
        "app.ts": `${hono}import { make } from "./ov";\nconst root = new Hono();\nroot.route("/p", make());\n`,
      },
      ["GET /p/ov"],
    ],
    [
      "a factory that mounts its own call inside itself is not followed",
      {
        "mk.ts": `${hono}export function mk() {\n  const app = new Hono();\n  app.get("/k", ${handler});\n  app.route("/again", mk());\n  return app;\n}\n`,
        "app.ts": `${hono}import { mk } from "./mk";\nconst root = new Hono();\nroot.route("/p", mk());\n`,
      },
      ["GET /p/k"],
    ],
    [
      "a parameter named like a router of another function is not that router",
      {
        "app.ts": `${hono}const root = new Hono();\nfunction a() {\n  const slack = new Hono();\n  slack.get("/s", ${handler});\n  return slack;\n}\nfunction b(slack: any) {\n  root.route("/wrong", slack);\n  slack.get("/param", ${handler});\n}\n`,
      },
      ["GET /s"],
    ],
    [
      "a parameter named like a top-level router is not mounted as it",
      {
        "app.ts": `${hono}const root = new Hono();\nconst slack = new Hono();\nslack.get("/x", ${handler});\nexport function b(slack: any) {\n  root.route("/wrong", slack);\n}\n`,
      },
      ["GET /x"],
    ],
    [
      "a function called in its file with the top-level router reads its parameter as that router",
      {
        "app.ts": `${hono}const app = new Hono();\nfunction routes(app: Hono) {\n  app.get("/x", ${handler});\n}\nroutes(app);\n`,
      },
      ["GET /x"],
    ],
    [
      "a local router declared in a function is mounted in that function",
      {
        "app.ts": `${hono}const root = new Hono();\nexport function setup() {\n  const sub = new Hono();\n  sub.get("/x", ${handler});\n  root.route("/p", sub);\n}\n`,
      },
      ["GET /p/x"],
    ],
    // A call that only passes the parameter on is no evidence either way, and never a loop.
    ...(
      [
        ["calls itself", `function routes(app: Hono) {\n  ${get}\n  if (0) routes(app);\n}\nroutes(app);\n`],
        [
          "and a second one call each other",
          `function r1(app: Hono) {\n  ${get}\n  r2(app);\n}\nfunction r2(app: Hono) {\n  r1(app);\n}\nr1(app);\n`,
        ],
      ] as const
    ).map(
      ([what, body]): Case => [
        `a registering function that ${what}`,
        { "app.ts": `${top}${body}` },
        ["GET /x"],
      ],
    ),
    // A name in a default value, a type or a property key binds nothing.
    ...[
      "export function register(target = app) {",
      "export function register(o = { app }) {",
      "export function register(o: typeof app) {",
      "export function register({ app: other }: any) {",
      "export function register(ctx: any) {\n  const { app: other } = ctx;",
      "export function register(ctx: any) {\n  const { a = app } = ctx;",
      "export function register(ctx: any) {\n  const other: typeof app = ctx;",
    ].map(
      (head): Case => [
        `a use of the name that is no binding: ${head.replace(/\n\s*/g, " ")}`,
        { "app.ts": `${top}${head}\n  ${get}\n}\n` },
        ["GET /x"],
      ],
    ),
    [
      "a parameter default that names a router binds only the parameter",
      {
        "app.ts": `${hono}const root = new Hono();\nconst sub = new Hono();\nsub.get("/x", ${handler});\nexport const go = (s = sub) => {\n  root.route("/p", sub);\n};\n`,
      },
      ["GET /p/x"],
    ],
    ...["const", "export const"].map(
      (decl): Case => [
        `a router declared by ${decl} in a namespace`,
        { "app.ts": `${hono}export namespace Api {\n  ${decl} app = new Hono();\n  ${get}\n}\n` },
        ["GET /x"],
      ],
    ),
    // A loop variable, a switch case, a destructured name and a hoisted `var` are bindings like any other.
    ...[
      `for (const app of [] as any[]) {\n  WRONG\n}`,
      `for (const { app } of [] as any[]) {\n  WRONG\n}`,
      `for (const app in {} as any) {\n  WRONG\n}`,
      `for (let app: any = 1; ; ) {\n  WRONG\n}`,
      `export function f(k: any) {\n  switch (k) {\n    case 1:\n      const app = k;\n      WRONG\n  }\n}`,
      `export function f(o: any) {\n  const { app } = o;\n  WRONG\n}`,
      `export function f(o: any) {\n  const { app = 1 } = o;\n  WRONG\n}`,
      `export function f(o: any) {\n  if (o) {\n    var app = o;\n  }\n  WRONG\n}`,
    ].map(
      (body): Case => [
        `no mount of a name bound again: ${body.replace(/\n\s*/g, " ")}`,
        {
          "app.ts": `${hono}const root = new Hono();\nconst app = new Hono();\n${get}\n${body.replace("WRONG", 'root.route("/wrong", app);')}\n`,
        },
        ["GET /x"],
      ],
    ),
    ...(
      [
        [
          "a switch case",
          `export function f(k: string) {\n  switch (k) {\n    case "a":\n      const app = new Hono();\n      ${get}\n  }\n}\n`,
        ],
        [
          "a for initializer",
          `export function f() {\n  for (const app = new Hono(); ; ) {\n    ${get}\n  }\n}\n`,
        ],
        [
          "a `var` of an inner block of a function",
          `export function f() {\n  if (1) {\n    var app = new Hono();\n  }\n  ${get}\n}\n`,
        ],
        ["a `var` of a top-level block", `if (process.env.X) {\n  var app = new Hono();\n}\n${get}\n`],
      ] as const
    ).map(
      ([where, body]): Case => [`a router declared in ${where}`, { "app.ts": `${hono}${body}` }, ["GET /x"]],
    ),
  ];
  for (const [name, files, want] of cases) {
    it(`${name}: built-in adapter`, async () => expect(await read(files, builtIn)).toEqual(want));
    it(`${name}: recipe adapter`, async () => expect(await read(files, recipe)).toEqual(want));
    it(`${name}: both together`, async () => expect(await read(files)).toEqual(want));
  }
});

describe("registering functions that are passed the top-level router", () => {
  const repoOf = (count: number) => {
    let src = 'import { Hono } from "hono";\nconst app = new Hono();\n';
    for (let i = 0; i < count; i++) {
      src += `function f${i}(app: Hono) {\n`;
      for (let j = 0; j < 10; j++) src += `  app.get("/r${i}_${j}", (c) => c.text("x"));\n`;
      src += `}\nf${i}(app);\n`;
    }
    const tree = readTree(root);
    return makeRepo({
      "package.json": JSON.stringify({ name: "w", version: "0.0.0", dependencies: { hono: "^4.0.0" } }),
      ".codeplumb/recipe.json": tree[".codeplumb/recipe.json"] as string,
      ".codeplumb/recipe.lock.json": tree[".codeplumb/recipe.lock.json"] as string,
      "src/app.ts": src,
    });
  };

  // Every use of the router asks whether its parameter stands for it: that must not read the file each time.
  for (const [name, adapters] of [
    ["built-in", builtIn],
    ["recipe", recipe],
  ] as const) {
    it(`${name} adapter: the cost grows with the file, not its square`, {
      timeout: 600_000,
      retry: 2,
    }, async () => {
      const [small, big] = [await repoOf(20), await repoOf(160)];
      const read = async (dir: string) => (await indexGraph(dir, { adapters })).nodes.length;
      await expectProportionalAsync(
        () => read(small.dir),
        () => read(big.dir),
        8,
      );
    });
  }
});
