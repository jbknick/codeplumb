import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { indexRepo } from "../indexer.js";
import { resolvePaths } from "../paths/index.js";
import { openStore } from "../store/index.js";
import {
  alsoChangedRecords,
  buildCrossRepoOfHead,
  crossRepoKeys,
  ownEndpointRecords,
  runBasePass,
} from "./crossRepo.js";
import { MAX_PASS_CHANGED, type PassRunner, readPassInput, readPassResult } from "./crossRepoPass.js";

// A route is asked about when the change edits its registration line, or its handler in another file, while the file
// that registers it is otherwise untouched. A small repository: routes.ts registers, handlers.ts holds the handlers.
const helperPath = "../../test/helpers/routes-fixture.js";
interface RoutesHelper {
  materializeRoutesFixture(): {
    dir: string;
    git: (args: string[]) => string;
    write(rel: string, text: string): void;
    cleanup(): void;
  };
  ROUTES: string;
  HANDLERS: string;
}
const helper = (await import(/* @vite-ignore */ helperPath)) as RoutesHelper;

let fx: ReturnType<RoutesHelper["materializeRoutesFixture"]>;
let data: string;
let base = "";
beforeAll(async () => {
  fx = helper.materializeRoutesFixture();
  data = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-also-"));
  vi.stubEnv("CLAUDE_PLUGIN_DATA", data);
  vi.stubEnv("HOME", path.join(data, "home"));
  base = fx.git(["rev-parse", "HEAD"]).trim();
  await indexRepo(resolvePaths(fx.dir), { layer: "main" });
}, 60_000);
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(data, { recursive: true, force: true });
  fx.cleanup();
});
afterEach(() => {
  fx.git(["checkout", "-q", "main"]);
  fx.git(["reset", "-q", "--hard", base]);
  fx.git(["clean", "-qfd"]);
});

const paths = () => resolvePaths(fx.dir, process.env);
const withMiddleware = helper.ROUTES.replace(
  'app.get("/posts/:id", getPost);',
  'app.get("/posts/:id", requireAdmin, getPost);',
);
const withComment = helper.ROUTES.replace("// Posts", "// All the posts");
const withHandler = helper.HANDLERS.replace(
  '{ id: c.req.param("id") }',
  '{ id: c.req.param("id"), ok: true }',
);
const names = (r: { keys: { method: string; segs: string[] }[] }): string[] =>
  r.keys.map((k) => `${k.method} ${k.segs.join("/")}`);

/** What `codeplumb team cross-repo` asks about for the branch `name`, which holds `files` on top of `main`. */
async function headKeys(name: string, files: Record<string, string>): Promise<string[]> {
  fx.git(["checkout", "-q", "-b", name]);
  for (const [rel, text] of Object.entries(files)) fx.write(rel, text);
  fx.git(["commit", "-qam", name]);
  const built = await buildCrossRepoOfHead(paths(), {
    base,
    head: fx.git(["rev-parse", "HEAD"]).trim(),
    pr: 1,
    owner: "ana",
    head_ref: name,
    base_branch: "main",
  });
  const sides =
    built.base !== null && built.served !== null ? { base: built.base, served: built.served } : undefined;
  const plain = names(crossRepoKeys(built.records, built.changed, sides));
  const keys = names(crossRepoKeys(built.records, built.changed, sides, { alsoChanged: built.alsoChanged }));
  // The extra keys are only ever added.
  expect(keys).toEqual(expect.arrayContaining(plain));
  return keys.filter((k) => !plain.includes(k));
}

describe("a pull request: the change set's own records are unchanged, the extra keys come from alsoChanged", () => {
  it("a middleware argument on a registration line whose handler is untouched gives the route's key", async () => {
    expect(await headKeys("middleware", { "routes.ts": withMiddleware })).toEqual(["GET posts/{}"]);
  });

  it("an edit on another line of the file gives none", async () => {
    expect(await headKeys("comment", { "routes.ts": withComment })).toEqual([]);
  });

  it("a handler changed in another file gives the route of the untouched file that registers it, and only that one", async () => {
    expect(await headKeys("handler", { "handlers.ts": withHandler })).toEqual(["GET posts/{}"]);
  });
});

describe("alsoChangedRecords", () => {
  it("takes a route of a touched file by its line, and a route by its changed handler", () => {
    const p = paths();
    const store = openStore(p.dbPath, { overlayPath: p.overlayPath, repo: p.repo });
    try {
      const routesId = `file:${p.repo}:routes.ts`;
      const at = (n: number) => new Map([["routes.ts", [[n, n] as [number, number]]]]);
      const segs = (rs: { segs: string[] }[]): string[] => rs.map((r) => r.segs.join("/"));
      const line = (n: number) =>
        alsoChangedRecords(store, p.repo, { touched: [routesId], changed: new Set(), lines: at(n) });
      expect(segs(line(8))).toEqual(["posts/{}"]);
      expect(segs(line(10))).toEqual(["users"]);
      expect(line(7)).toEqual([]);
      expect(line(9)).toEqual([]);
      // a line range of a file the change does not touch counts for nothing
      expect(alsoChangedRecords(store, p.repo, { touched: [], changed: new Set(), lines: at(8) })).toEqual(
        [],
      );
      const handler = store.effectiveSymbols().find((s) => s.name === "listUsers");
      expect(handler).toBeDefined();
      expect(
        segs(
          alsoChangedRecords(store, p.repo, {
            touched: [],
            changed: new Set([handler?.id ?? ""]),
            lines: new Map(),
          }),
        ),
      ).toEqual(["users"]);
    } finally {
      store.close();
    }
  });
});

describe("the working tree (`codeplumb changes`): the pass finds the same two cases and says nothing for a comment", () => {
  const runner = (): PassRunner => (input) => runBasePass(paths(), input);
  const ask = async (files: Record<string, string>, pass: PassRunner | null = runner()) => {
    for (const [rel, text] of Object.entries(files)) fx.write(rel, text);
    const p = paths();
    const store = openStore(p.dbPath, { overlayPath: p.overlayPath, repo: p.repo });
    try {
      const own = await ownEndpointRecords(store, p, "main", {
        step: async () => 3000,
        ...(pass === null ? {} : { pass }),
      });
      return own === null
        ? null
        : {
            own,
            extra: names(
              crossRepoKeys(own.records, own.changed, undefined, { alsoChanged: own.alsoChanged }),
            ),
          };
    } finally {
      store.close();
    }
  };

  it("a registration-line edit", async () => {
    const got = await ask({ "routes.ts": withMiddleware });
    expect(got?.extra).toEqual(["GET posts/{}"]);
  });

  it("a handler edit in another file", async () => {
    const got = await ask({ "handlers.ts": withHandler });
    expect(got?.extra).toEqual(["GET posts/{}"]);
  });

  it("an edit on another line of the registering file, and an untracked file", async () => {
    expect((await ask({ "routes.ts": withComment }))?.extra).toEqual([]);
    fx.write("extra.ts", "export const e = 1;\n");
    expect((await ask({}))?.extra).toEqual([]);
  });

  it("asks about no route of a file that is no longer what the index holds", async () => {
    const extra = helper.ROUTES.replace(
      'app.get("/posts/:id", getPost);',
      'app.get("/posts/:id", getPost);\napp.get("/extra", getPost);',
    );
    expect(extra).not.toBe(helper.ROUTES);
    fx.write("routes.ts", extra);
    await indexRepo(paths(), { layer: "main" });
    try {
      fx.write("routes.ts", helper.ROUTES); // reverted: the file is not in the diff, the index still has the route
      const got = await ask({ "handlers.ts": withHandler });
      expect(got?.own.base).not.toBeNull(); // the pass ran
      expect(got?.extra).toEqual([]);
    } finally {
      await indexRepo(paths(), { layer: "main" });
    }
  });

  it("without a pass the user's index is not trusted for lines: nothing is added", async () => {
    const got = await ask({ "routes.ts": withMiddleware }, null);
    expect(got?.own.alsoChanged).toEqual([]);
    expect(got?.extra).toEqual([]);
  });

  it("a pass that answers no alsoChanged loses only these keys", async () => {
    const failing: PassRunner = async (input) => {
      const result = await runBasePass(paths(), input);
      return result === null ? null : { ...result, alsoChanged: [] };
    };
    const got = await ask({ "routes.ts": withMiddleware }, failing);
    expect(got?.own.base).not.toBeNull();
    expect(got?.extra).toEqual([]);
  });
});

describe("a chained call and a registration over several lines", () => {
  const CHAIN = [
    'import { Hono } from "hono";',
    'import { getPost, listUsers } from "./handlers";',
    "export const app = new Hono();",
    "app",
    '  .get("/a", getPost)',
    '  .post("/b", listUsers);',
    "app.get(",
    '  "/d",',
    "  getPost,",
    ");",
    "",
  ].join("\n");
  it("a chain says nothing about any one route, and a multi-line registration counts by its first line only", async () => {
    const own = helper.materializeRoutesFixture();
    own.write("routes.ts", CHAIN);
    own.git(["add", "-A"]);
    own.git(["commit", "-qm", "chain"]);
    try {
      const p = resolvePaths(own.dir, process.env);
      await indexRepo(p, { layer: "main" });
      const store = openStore(p.dbPath, { overlayPath: p.overlayPath, repo: p.repo });
      try {
        const id = `file:${p.repo}:routes.ts`;
        const at = (n: number) =>
          alsoChangedRecords(store, p.repo, {
            touched: [id],
            changed: new Set(),
            lines: new Map([["routes.ts", [[n, n] as [number, number]]]]),
          }).map((r) => r.segs.join("/"));
        expect(at(4)).toEqual([]); // the chain's first line: /a and /b share it, with different handlers
        expect(at(5)).toEqual([]); // the line of /a itself is not the line recorded for it
        expect(at(7)).toEqual(["d"]);
        expect(at(8)).toEqual([]);
        expect(at(9)).toEqual([]);
      } finally {
        store.close();
      }
    } finally {
      own.cleanup();
    }
  });
  const WRAPPED = [
    'import { Hono } from "hono";',
    'import { getPost, listUsers } from "./handlers";',
    "const wrap = (h: unknown) => h;",
    "export const app = new Hono();",
    'app.get("/a", wrap(getPost))',
    '  .post("/b", wrap(listUsers));',
    'app.get("/c", wrap(getPost)).get("/e", wrap(listUsers));',
    'app.on(["GET", "POST"], "/f", getPost);',
    'app.get("/x", getPost).post("/x", listUsers);',
    'app.get("/y", getPost)',
    '  .post("/y", listUsers);',
    "",
  ].join("\n");
  it("endpoints with more than one path on a line say nothing, even with the same handler name; one path with several methods counts", async () => {
    const own = helper.materializeRoutesFixture();
    own.write("routes.ts", WRAPPED);
    own.git(["add", "-A"]);
    own.git(["commit", "-qm", "wrapped"]);
    try {
      const p = resolvePaths(own.dir, process.env);
      await indexRepo(p, { layer: "main" });
      const store = openStore(p.dbPath, { overlayPath: p.overlayPath, repo: p.repo });
      try {
        const id = `file:${p.repo}:routes.ts`;
        const at = (n: number) =>
          alsoChangedRecords(store, p.repo, {
            touched: [id],
            changed: new Set(),
            lines: new Map([["routes.ts", [[n, n] as [number, number]]]]),
          }).map((r) => `${r.method} ${r.segs.join("/")}`);
        expect(at(5)).toEqual([]); // /a and /b share the chain's first line, and both handlers are called "wrap"
        expect(at(6)).toEqual([]);
        expect(at(7)).toEqual([]); // /c and /e on one line
        expect(at(8).sort()).toEqual(["GET f", "POST f"]);
        expect(at(9)).toEqual([]); // the same path with two handlers on one line
        expect(at(10)).toEqual([]); // the two-line form: both routes record the chain's first line
        expect(at(11)).toEqual([]);
      } finally {
        store.close();
      }
    } finally {
      own.cleanup();
    }
  });
});

describe("what the child is given and answers", () => {
  const input = (extra: object) =>
    JSON.stringify({
      mergeBase: "a".repeat(40),
      files: [],
      scratchPath: path.join(data, "crossrepo-1-1.db"),
      ...extra,
    });
  it("reads the changed symbol ids, none when absent, and refuses a list that is not strings or is too long", () => {
    expect(readPassInput(input({}), data, fx.dir)?.changed).toEqual([]);
    expect(readPassInput(input({ changed: ["sym:a:b.ts#c"] }), data, fx.dir)?.changed).toEqual([
      "sym:a:b.ts#c",
    ]);
    expect(readPassInput(input({ changed: [1] }), data, fx.dir)).toBeNull();
    expect(readPassInput(input({ changed: "x" }), data, fx.dir)).toBeNull();
    expect(readPassInput(input({ changed: Array(MAX_PASS_CHANGED + 1).fill("s") }), data, fx.dir)).toBeNull();
  });
  it("reads alsoChanged as records, none when absent, and refuses one that is not records", () => {
    const rec = { side: "serves", method: "GET", segs: ["a"], file_id: "file:x/y:a.ts", symbol_id: null };
    const answer = (extra: object) => JSON.stringify({ records: [], served: [], base: [], ...extra });
    expect(readPassResult(answer({}))?.alsoChanged).toEqual([]);
    expect(readPassResult(answer({ alsoChanged: [rec] }))?.alsoChanged).toEqual([rec]);
    expect(readPassResult(answer({ alsoChanged: [{ side: "serves" }] }))).toBeNull();
    expect(readPassResult(answer({ alsoChanged: "x" }))).toBeNull();
  });
});
