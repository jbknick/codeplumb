import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  indexRepo,
  openStore,
  ownEndpointRecords,
  type PassRunner,
  resetTeamProtocolCache,
  resolvePaths,
  runBasePass,
  seedTeamCache,
  spawnPassRunner,
} from "@codeplumb/core";
import { type EndpointRecord, FIELD_SINCE } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runChanges } from "./changes.js";

interface UploadFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/upload-fixture.js";
const { materializeUploadFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeUploadFixture: (
    name: string,
    opts: {
      dirName: string;
      origin?: string;
      branch?: string;
      edit?: { file: string; from: string; to: string };
    },
  ) => Promise<UploadFixture>;
};

const REPO = "fixture/pnpm-turbo";
const TOKEN = "gct_changes-cross-8a41c0";
const ORG = "acme";
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const SETS = path.join(root, "fixtures/team-changesets/change-sets.json");
const rec = (
  side: "serves" | "calls",
  method: EndpointRecord["method"],
  segs: string[],
  extra: object = {},
): EndpointRecord => ({ side, method, segs, file_id: "file:x/y:a.ts", symbol_id: null, ...extra });

let fx: UploadFixture;
let data: string;
let fake: FakeServer;
let env: NodeJS.ProcessEnv;
let cacheFile: string;

beforeAll(async () => {
  fx = await materializeUploadFixture("pnpm-turbo", {
    dirName: "pnpm-turbo",
    origin: `https://github.com/${REPO}.git`,
    branch: "feat/posts",
    edit: { file: "apps/api/src/app.ts", from: "c.json(post)", to: "c.json({ post })" },
  });
  const base = fx.git(["rev-parse", "main"]).trim();
  fx.git(["checkout", "-q", "feat/posts"]);
  // The default branch as a clone knows it, so the base branch of this one is `main`.
  fx.git(["update-ref", "refs/remotes/origin/main", base]);
  fx.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  data = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-changes-cross-"));
  vi.stubEnv("CLAUDE_PLUGIN_DATA", data);
  vi.stubEnv("HOME", path.join(data, "home"));
  await indexRepo(resolvePaths(fx.dir), { layer: "main" });
  cacheFile = path.join(resolvePaths(fx.dir).dataDir, "team-cache.db");
}, 60_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  fs.rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
});
beforeEach(() => {
  resetTeamProtocolCache();
  fs.rmSync(cacheFile, { force: true });
  seedTeamCache(cacheFile, SETS);
});
afterEach(async () => {
  await fake?.close().catch(() => undefined);
});

async function serve(protocolMax?: number): Promise<void> {
  fake = await startFakeServer({
    tokens: [TOKEN],
    repo: REPO,
    org: ORG,
    ...(protocolMax === undefined ? {} : { protocolMax }),
  });
  fake.state.seedEndpoints(REPO, { org: ORG, main: [rec("serves", "GET", ["posts", "{}"])] });
  fake.state.seedEndpoints("acme/web", {
    org: ORG,
    main: [rec("calls", "GET", ["posts", "{}"], { base_unread: true })],
    prs: { 9: [rec("calls", "GET", ["posts", "{}"])] },
  });
  fake.state.setSharing(REPO, "acme/web", true);
  env = { ...process.env, CODEPLUMB_SERVER: fake.url, CODEPLUMB_ORG: ORG, CODEPLUMB_TOKEN: TOKEN };
}

async function run(
  target: string | undefined,
  opts: { json?: boolean } = {},
  doFetch?: typeof fetch,
  pass?: PassRunner,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runChanges(
    {
      cwd: fx.dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      env,
      ...(doFetch === undefined ? {} : { fetch: doFetch }),
      // run in this process by default, so no test depends on a built CLI bundle
      pass: pass ?? ((input) => runBasePass(resolvePaths(fx.dir, env), input)),
    },
    target,
    opts,
  );
  return { code, out, err };
}

describe("codeplumb changes: callers in other repositories", () => {
  it("puts the cross-repo lines in the JSON and prints them in the text for the checked-out branch", async () => {
    await serve();
    const json = await run(undefined, { json: true });
    expect(json).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(json.out).cross_repo).toEqual([
      {
        role: "calls",
        method: "GET",
        path: "/posts/{}",
        possible: false,
        repo: "acme/web",
        main: true,
        prs: [9],
      },
    ]);
    const text = await run(undefined);
    expect(text.code).toBe(0);
    expect(text.out).toContain("Callers in other repositories (1):");
    expect(text.out).toContain("- GET /posts/{} is called by acme/web. acme/web#9 also changes that call.");
  });

  it("sends keys that are a subset of the records of the touched files", async () => {
    await serve();
    const bodies: { keys: { side: string; method: string; segs: string[] }[] }[] = [];
    const spy: typeof fetch = (input, init) => {
      if (String(input).endsWith("/v1/cross-repo")) bodies.push(JSON.parse(String(init?.body)));
      return fetch(input, init);
    };
    expect((await run(undefined, { json: true }, spy)).code).toBe(0);
    expect(bodies).toHaveLength(1);
    const keys = (bodies[0]?.keys ?? []).map((k) => `${k.side} ${k.method} /${k.segs.join("/")}`);
    const paths = resolvePaths(fx.dir, env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const own = await ownEndpointRecords(store, paths, "main");
      const all = new Set((own?.records ?? []).map((r) => `${r.side} ${r.method} /${r.segs.join("/")}`));
      expect(keys.length).toBeGreaterThan(0);
      for (const k of keys) expect(all.has(k)).toBe(true);
      // (the routes of this file have inline handlers, so they have no symbol and count by their file)
      expect(own?.changed.size).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });

  it("asks only for the branch's own change: a file or a pull request target has an empty list and no request", async () => {
    await serve();
    let asked = 0;
    const counting: typeof fetch = (input, init) => {
      if (String(input).endsWith("/v1/cross-repo")) asked += 1;
      return fetch(input, init);
    };
    const r = await run("pr:138", { json: true }, counting);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).cross_repo).toEqual([]);
    expect(asked).toBe(0);
  });

  it("gives an empty list and the same exit code for a server older than protocol 7", async () => {
    await serve((FIELD_SINCE.endpoints ?? 7) - 1);
    const r = await run(undefined, { json: true });
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(r.out).cross_repo).toEqual([]);
  });

  it.each([401, 403, 404, 413, 429, 500])(
    "a lookup answered %i is an empty list, one plain line on stderr and the same exit code",
    async (status) => {
      await serve();
      const failing: typeof fetch = (input, init) =>
        String(input).endsWith("/v1/cross-repo")
          ? Promise.resolve(
              new Response(JSON.stringify({ error: "x", message: `detail ${TOKEN}` }), { status }),
            )
          : fetch(input, init);
      const r = await run(undefined, { json: true }, failing);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out).cross_repo).toEqual([]);
      expect(r.err.trim().split("\n")).toHaveLength(1);
      expect(r.err).not.toContain(TOKEN);
      expect(r.err).not.toContain("detail");
      const text = await run(undefined, {}, failing);
      expect(text.code).toBe(0);
      expect(text.out).not.toContain("other repositories");
    },
  );

  it("a hostile repository name from the server never prints", async () => {
    await serve();
    const hostile: typeof fetch = (input, init) =>
      String(input).endsWith("/v1/cross-repo")
        ? Promise.resolve(
            new Response(
              JSON.stringify({
                matches: [
                  { repo: "evil/\u001b[2Jname", pr: null, role: "calls", method: "GET", key: 0 },
                  { repo: "acme/ok", pr: 3, role: "calls", method: "GET", key: 0 },
                ],
              }),
              { status: 200 },
            ),
          )
        : fetch(input, init);
    const r = await run(undefined, {}, hostile);
    expect(r.out).not.toContain("\u001b");
    expect(r.out).toContain("acme/ok#3");
  });

  it("a lookup past 3 seconds is dropped without waiting for it", async () => {
    await serve();
    const hang: typeof fetch = (input, init) =>
      String(input).endsWith("/v1/cross-repo") ? new Promise<Response>(() => undefined) : fetch(input, init);
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true });
    try {
      const pending = run(undefined, { json: true }, hang);
      await vi.advanceTimersByTimeAsync(3100);
      const r = await pending;
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out).cross_repo).toEqual([]);
      expect(r.err.trim().split("\n")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes no request at all when the lookup is switched off", async () => {
    await serve();
    env = { ...env, CODEPLUMB_CROSS_REPO: "off" };
    const seen: string[] = [];
    const watching: typeof fetch = (input, init) => {
      seen.push(String(input));
      return fetch(input, init);
    };
    const r = await run(undefined, { json: true }, watching);
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(r.out).cross_repo).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("ends the handshake with the same signal when the 3 seconds are up", async () => {
    await serve();
    let aborted = false;
    const hangs: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true });
    try {
      const pending = run(undefined, { json: true }, hangs);
      await vi.advanceTimersByTimeAsync(3100);
      const r = await pending;
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out).cross_repo).toEqual([]);
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes no request with no team linked", async () => {
    await serve();
    env = { ...process.env, CODEPLUMB_SERVER: "", CODEPLUMB_ORG: "", CODEPLUMB_TOKEN: "" };
    const r = await run(undefined, { json: true });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).cross_repo).toEqual([]);
  });
});

describe("codeplumb changes: an endpoint the branch removes", () => {
  const APP = "apps/api/src/app.ts";
  let original = "";
  beforeEach(() => {
    original = fs.readFileSync(path.join(fx.dir, APP), "utf8");
    // The index was made before this edit, so it is stale for it.
    fs.writeFileSync(
      path.join(fx.dir, APP),
      original.replace('app.get("/posts/:id"', 'app.get("/articles/:id"'),
    );
  });
  afterEach(() => {
    fs.writeFileSync(path.join(fx.dir, APP), original);
    vi.restoreAllMocks();
  });

  const rows = (): Record<string, number> => {
    const paths = resolvePaths(fx.dir, env);
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const n = (sql: string): number => (store.db.prepare(sql).get() as { n: number }).n;
      return {
        working_files: n("SELECT count(*) AS n FROM files WHERE layer = 'working'"),
        working_symbols: n("SELECT count(*) AS n FROM symbols WHERE layer = 'working'"),
        working_edges: n("SELECT count(*) AS n FROM edges WHERE layer = 'working'"),
        main_files: n("SELECT count(*) AS n FROM files WHERE layer = 'main'"),
      };
    } finally {
      store.close();
    }
  };

  it("says the route is removed here and who calls it, and leaves the index as it was", async () => {
    await serve();
    const before = rows();
    const text = await run(undefined);
    expect(text).toMatchObject({ code: 0, err: "" });
    expect(text.out).toContain("- GET /posts/{} is removed here and is called by acme/web.");
    const json = await run(undefined, { json: true });
    expect(JSON.parse(json.out).cross_repo).toEqual([
      expect.objectContaining({
        role: "calls",
        method: "GET",
        path: "/posts/{}",
        repo: "acme/web",
        removed: true,
      }),
    ]);
    expect(rows()).toEqual(before);
    expect(
      fs.readdirSync(resolvePaths(fx.dir, env).dataDir).filter((n) => n.startsWith("crossrepo-")),
    ).toEqual([]);
  });

  it("stops a child that hangs, still asks about the head's keys, leaves no copy and never blocks the event loop", async () => {
    await serve();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-stub-"));
    const stub = path.join(dir, "hang.cjs");
    fs.writeFileSync(
      stub,
      `let t = "";
process.stdin.on("data", (d) => (t += d));
process.stdin.on("end", () => {
  const i = JSON.parse(t);
  require("node:fs").writeFileSync(i.scratchPath, "x");
  setTimeout(() => {}, 60000); // hangs past every limit here, yet ends by itself if the test run is killed
});
`,
    );
    const bodies: { keys: { method: string; segs: string[] }[] }[] = [];
    const spy: typeof fetch = (input, init) => {
      if (String(input).endsWith("/v1/cross-repo")) bodies.push(JSON.parse(String(init?.body)));
      return fetch(input, init);
    };
    let last = performance.now();
    let gap = 0;
    const tick = setInterval(() => {
      const t = performance.now();
      gap = Math.max(gap, t - last);
      last = t;
    }, 50);
    // The child's limit is read from the call: the clock only shows that the child is stopped at all (it never ends by
    // itself) and that the wait for it is not a blocking one, which would stop the ticker for at least that limit.
    const limits: number[] = [];
    const real = spawnPassRunner({ cli: stub, root: fx.dir, env: process.env });
    const pass: PassRunner = (input, timeoutMs) => {
      limits.push(timeoutMs);
      return real(input, timeoutMs);
    };
    try {
      const started = performance.now();
      const r = await run(undefined, { json: true }, spy, pass);
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(limits).toHaveLength(1);
      expect(limits[0]).toBeLessThanOrEqual(2500);
      expect(r).toMatchObject({ code: 0, err: "" });
      // head keys only: the stale index still says the route is posts, and nothing is marked removed
      expect(bodies).toHaveLength(1);
      expect(JSON.parse(r.out).cross_repo).toEqual([expect.not.objectContaining({ removed: true })]);
      expect(gap).toBeLessThan(900);
    } finally {
      clearInterval(tick);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(
      fs.readdirSync(resolvePaths(fx.dir, env).dataDir).filter((n) => n.startsWith("crossrepo-")),
    ).toEqual([]);
  });

  it("makes no lookup request and logs one line when the whole budget is used before the lookup", async () => {
    await serve();
    const real = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => real() + skew);
    const seen: string[] = [];
    const slow: typeof fetch = (input, init) => {
      seen.push(String(input));
      // the handshake is answered, and then the diff, the index copy and the rest take the whole 3 seconds
      return fetch(input, init).finally(() => {
        skew = 3500;
      });
    };
    const r = await run(undefined, { json: true }, slow);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).cross_repo).toEqual([]);
    expect(r.err).toBe("cross-repo lookup unavailable: the server could not be reached in time\n");
    expect(seen.some((u) => u.endsWith("/v1/cross-repo"))).toBe(false);
  });

  it("prints one line for a value that is not on or off, never the value, and still runs the lookup", async () => {
    await serve();
    env = { ...env, CODEPLUMB_CROSS_REPO: "maybe" };
    const r = await run(undefined, {});
    expect(r.err).toBe("CODEPLUMB_CROSS_REPO has a value that is not on or off; the lookup stays on.\n");
    expect(r.err).not.toContain("maybe");
    expect(r.out).toContain("is removed here and is called by acme/web.");
    for (const v of ["on", "TRUE", " yes ", "", "disabled"]) {
      env = { ...env, CODEPLUMB_CROSS_REPO: v };
      expect((await run(undefined, { json: true })).err).toBe("");
    }
  });
});

describe("codeplumb changes: a registration-line edit and a handler edited in another file", () => {
  const routesHelperPath = "../../../core/test/helpers/routes-fixture.js";
  let rfx: {
    dir: string;
    git: (args: string[]) => string;
    write(rel: string, text: string): void;
    cleanup(): void;
  };
  let routes = "";
  let handlers = "";
  let rcache = "";
  beforeAll(async () => {
    const mod = (await import(/* @vite-ignore */ routesHelperPath)) as {
      materializeRoutesFixture: () => typeof rfx;
      ROUTES: string;
      HANDLERS: string;
    };
    rfx = mod.materializeRoutesFixture();
    routes = mod.ROUTES;
    handlers = mod.HANDLERS;
    rfx.git(["update-ref", "refs/remotes/origin/main", rfx.git(["rev-parse", "HEAD"]).trim()]);
    rfx.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    await indexRepo(resolvePaths(rfx.dir), { layer: "main" });
    rcache = path.join(resolvePaths(rfx.dir).dataDir, "team-cache.db");
  }, 60_000);
  afterAll(() => rfx.cleanup());
  afterEach(() => {
    rfx.git(["checkout", "-q", "--", "."]);
  });

  /** What `codeplumb changes --json` asks about and prints for the working tree that holds `files`. */
  async function ask(files: Record<string, string>) {
    for (const [rel, text] of Object.entries(files)) rfx.write(rel, text);
    resetTeamProtocolCache();
    fs.rmSync(rcache, { force: true });
    seedTeamCache(rcache, SETS);
    fake = await startFakeServer({ tokens: [TOKEN], repo: "fixture/routes-app", org: ORG });
    fake.state.seedEndpoints("fixture/routes-app", {
      org: ORG,
      main: [rec("serves", "GET", ["posts", "{}"]), rec("serves", "GET", ["users"])],
    });
    fake.state.seedEndpoints("acme/web", {
      org: ORG,
      main: [rec("calls", "GET", ["posts", "{}"]), rec("calls", "GET", ["users"])],
    });
    fake.state.setSharing("fixture/routes-app", "acme/web", true);
    const own = { ...process.env, CODEPLUMB_SERVER: fake.url, CODEPLUMB_ORG: ORG, CODEPLUMB_TOKEN: TOKEN };
    const sent: { keys: { method: string; segs: string[] }[] }[] = [];
    const spy: typeof fetch = (input, init) => {
      if (String(input).endsWith("/v1/cross-repo")) sent.push(JSON.parse(String(init?.body)));
      return fetch(input, init);
    };
    let out = "";
    let err = "";
    const code = await runChanges(
      {
        cwd: rfx.dir,
        out: (t) => {
          out += t;
        },
        err: (t) => {
          err += t;
        },
        env: own,
        fetch: spy,
        pass: (input) => runBasePass(resolvePaths(rfx.dir, own), input),
      },
      undefined,
      { json: true },
    );
    expect(code).toBe(0);
    expect(err).toBe("");
    return {
      keys: (sent[0]?.keys ?? []).map((k) => `${k.method} ${k.segs.join("/")}`),
      found: (JSON.parse(out).cross_repo ?? []) as { path: string; repo: string }[],
    };
  }

  it("a middleware argument on a registration line with an untouched handler", async () => {
    const got = await ask({
      "routes.ts": routes.replace(
        'app.get("/posts/:id", getPost);',
        'app.get("/posts/:id", requireAdmin, getPost);',
      ),
    });
    expect(got.keys).toEqual(["GET posts/{}"]);
    expect(got.found).toEqual([expect.objectContaining({ path: "/posts/{}", repo: "acme/web" })]);
  });

  it("an edit on another line of the registering file", async () => {
    const got = await ask({ "routes.ts": routes.replace("// Posts", "// All the posts") });
    expect(got.keys).toEqual([]);
    expect(got.found).toEqual([]);
  });

  it("a handler edited in another file", async () => {
    const got = await ask({
      "handlers.ts": handlers.replace('{ id: c.req.param("id") }', '{ id: c.req.param("id"), ok: true }'),
    });
    expect(got.keys).toEqual(["GET posts/{}"]);
    expect(got.found).toEqual([expect.objectContaining({ path: "/posts/{}", repo: "acme/web" })]);
  });
});
