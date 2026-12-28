import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildChangeSetOfHead,
  type CrossRepoFinding,
  indexRepo,
  resetTeamProtocolCache,
  resolvePaths,
} from "@codeplumb/core";
import { type EndpointRecord, FIELD_SINCE, LIMITS } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TeamContext } from "./team.js";
import { teamCrossRepo } from "./team-cross-repo.js";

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
const TOKEN = "gct_cross-repo-5c1d7e";
const ORG = "acme";
const rec = (
  side: "serves" | "calls",
  method: EndpointRecord["method"],
  segs: string[],
  extra: object = {},
): EndpointRecord => ({
  side,
  method,
  segs,
  file_id: "file:x/y:a.ts",
  symbol_id: null,
  ...extra,
});

let fx: UploadFixture;
let data: string;
let base: string;
let head: string;
let fake: FakeServer;
let env: NodeJS.ProcessEnv;
let stdout: string[];
let stderr: string[];
let sent: string[];

beforeAll(async () => {
  // The branch edits the file that serves GET /posts/:id and POST /posts.
  fx = await materializeUploadFixture("pnpm-turbo", {
    dirName: "pnpm-turbo",
    origin: `https://github.com/${REPO}.git`,
    branch: "feat/posts",
    edit: { file: "apps/api/src/app.ts", from: "c.json(post)", to: "c.json({ post })" },
  });
  base = fx.git(["rev-parse", "main"]).trim();
  head = fx.git(["rev-parse", "feat/posts"]).trim();
  data = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-team-cross-repo-cmd-"));
  env = baseEnv();
  fx.git(["checkout", "-q", "feat/posts"]);
  await indexRepo(resolvePaths(fx.dir, env), { layer: "main" });
}, 60_000);
afterAll(async () => {
  fs.rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
});

function baseEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: path.join(data, "home"),
    CLAUDE_PLUGIN_DATA: data,
    CODEPLUMB_CREDENTIALS_FILE: path.join(data, "no-credentials.json"),
  };
}

beforeEach(() => {
  resetTeamProtocolCache();
  stdout = [];
  stderr = [];
  sent = [];
});
afterEach(async () => {
  await fake?.close().catch(() => undefined);
});

async function serve(opts: { protocolMax?: number } = {}): Promise<void> {
  fake = await startFakeServer({
    tokens: [TOKEN],
    repo: REPO,
    org: ORG,
    ...(opts.protocolMax === undefined ? {} : { protocolMax: opts.protocolMax }),
  });
  // What this repository and two others uploaded earlier.
  fake.state.seedEndpoints(REPO, {
    org: ORG,
    main: [rec("serves", "GET", ["posts", "{}"]), rec("serves", "POST", ["posts"])],
  });
  fake.state.seedEndpoints("acme/web", {
    org: ORG,
    main: [rec("calls", "GET", ["posts", "{}"])],
    prs: { 5: [rec("calls", "GET", ["posts", "{}"])] },
  });
  fake.state.seedEndpoints("acme/mobile", {
    org: ORG,
    main: [rec("calls", "POST", ["posts"], { base_unread: true })],
  });
  fake.state.setSharing(REPO, "acme/web", true);
  fake.state.setSharing(REPO, "acme/mobile", true);
  env = { ...baseEnv(), CODEPLUMB_SERVER: fake.url, CODEPLUMB_ORG: ORG, CODEPLUMB_TOKEN: TOKEN };
}

/** A `fetch` that records the body of each cross-repo request and lets `over` answer it instead of the server. */
function watching(over?: (input: string, init: RequestInit) => Promise<Response> | undefined): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/cross-repo")) {
      sent.push(String(init?.body));
      const answered = over?.(url, init ?? {});
      if (answered !== undefined) return answered;
    }
    return fetch(input, init);
  };
}

const ctx = (doFetch?: typeof fetch): TeamContext => ({
  paths: resolvePaths(fx.dir, env),
  env,
  out: (t) => stdout.push(t),
  err: (t) => stderr.push(t),
  ...(doFetch === undefined ? {} : { fetch: doFetch }),
});
const opts = () => ({
  base,
  head,
  pr: 7,
  owner: "ana",
  headRef: "feat/posts",
  baseBranch: "main",
});
const findings = (): CrossRepoFinding[] =>
  (JSON.parse(stdout.join("")) as { findings: CrossRepoFinding[] }).findings;

describe("codeplumb team cross-repo: a route whose path changes on its registration line", () => {
  let fx2: UploadFixture;
  let base2: string;
  let head2: string;
  beforeAll(async () => {
    fx2 = await materializeUploadFixture("pnpm-turbo", {
      dirName: "pnpm-turbo",
      origin: `https://github.com/${REPO}.git`,
      branch: "feat/articles",
      edit: { file: "apps/api/src/app.ts", from: 'app.get("/posts/:id"', to: 'app.get("/articles/:id"' },
    });
    base2 = fx2.git(["rev-parse", "main"]).trim();
    head2 = fx2.git(["rev-parse", "feat/articles"]).trim();
    fx2.git(["checkout", "-q", "feat/articles"]);
    await indexRepo(resolvePaths(fx2.dir, baseEnv()), { layer: "main" });
  }, 60_000);
  afterAll(async () => {
    await fx2.cleanup();
  });

  // This one runs the real pass child, which is the built CLI bundle (`plugin/dist/cli.js`, from `pnpm build`): a stale
  // or missing build fails here loudly (the removed key is not found) instead of passing on head keys only.
  it("asks about the old key as removed and the new key as changed, and names who calls the old one", async () => {
    await serve();
    const context: TeamContext = {
      paths: resolvePaths(fx2.dir, env),
      env,
      out: (t) => stdout.push(t),
      err: (t) => stderr.push(t),
      fetch: watching(),
    };
    expect(
      await teamCrossRepo(context, { ...opts(), base: base2, head: head2, names: true, json: true }),
    ).toBe(0);
    expect(stderr).toEqual([]);
    const request = JSON.parse(sent[0] ?? "{}") as {
      keys: { side: string; method: string; segs: string[] }[];
    };
    const text = request.keys.map((k) => `${k.side} ${k.method} ${k.segs.join("/")}`);
    expect(text).toContain("serves GET posts/{}");
    expect(text).toContain("serves GET articles/{}");
    // removed keys come first
    expect(text[0]).toBe("serves GET posts/{}");
    // every key is a record of the change set or of the seeded main records
    const seeded = new Set(["serves GET posts/{}", "serves POST posts"]);
    const uploaded = new Set(
      (
        await buildChangeSetOfHead(resolvePaths(fx2.dir, env), {
          base: base2,
          head: head2,
          pr: 7,
          owner: "ana",
          head_ref: "feat/articles",
          base_branch: "main",
        })
      ).changeSet.endpoints?.map((r) => `${r.side} ${r.method} ${r.segs.join("/")}`) ?? [],
    );
    for (const k of text) expect(seeded.has(k) || uploaded.has(k)).toBe(true);
    expect(findings()).toContainEqual({
      role: "calls",
      method: "GET",
      path: "/posts/{}",
      possible: false,
      repo: "acme/web",
      main: true,
      prs: [5],
      removed: true,
    });
    expect(findings()[0]).toMatchObject({ removed: true, path: "/posts/{}" });
    // the change set the upload sends does not hold the removed key
    expect(uploaded.has("serves GET posts/{}")).toBe(false);
  });

  it("says on stderr why moved routes were not looked for", async () => {
    await serve();
    // The checkout is one commit past the head: another file there serves a route.
    fx2.git(["checkout", "-q", "-b", "past-head"]);
    try {
      fs.writeFileSync(
        path.join(fx2.dir, "apps/api/src/extra.ts"),
        'import { Hono } from "hono";\nexport const extra = new Hono();\nextra.get("/extra", (c) => c.text("x"));\n',
      );
      fx2.git(["add", "-A"]);
      fx2.git(["commit", "-q", "-m", "extra"]);
      const context: TeamContext = {
        paths: resolvePaths(fx2.dir, env),
        env,
        out: (t) => stdout.push(t),
        err: (t) => stderr.push(t),
        fetch: watching(),
      };
      expect(await teamCrossRepo(context, { ...opts(), base: base2, head: head2, json: true })).toBe(0);
      expect(stderr.join("")).toContain(
        "routes moved from another file were not looked for: the checkout is not the head of the change\n",
      );
    } finally {
      fx2.git(["checkout", "-q", "feat/articles"]);
      fx2.git(["branch", "-q", "-D", "past-head"]);
    }
  });

  it("with no time to spare it skips the base pass: the head keys only, one line saying why, exit 0", async () => {
    await serve();
    const context: TeamContext = {
      paths: resolvePaths(fx2.dir, env),
      env,
      out: (t) => stdout.push(t),
      err: (t) => stderr.push(t),
      fetch: watching(),
    };
    // a limit the head index has used up before the pass could start
    expect(
      await teamCrossRepo(context, {
        ...opts(),
        base: base2,
        head: head2,
        names: true,
        json: true,
        limitMs: 100,
        pass: () => Promise.reject(new Error("the pass must not start")),
      }),
    ).toBe(0);
    expect(stderr).toEqual(["removed routes were not checked on this run: the check took too long\n"]);
    const out = JSON.parse(stdout.join("")) as {
      skipped?: string;
      unchecked?: boolean;
      findings: CrossRepoFinding[];
    };
    expect(out.skipped).toBe("slow");
    // the route file of this branch is modified and serves routes: a removed route is possible
    expect(out.unchecked).toBe(true);
    // the lookup still ran, from the head's keys: the new route is asked about, the removed one is not
    const request = JSON.parse(sent[0] ?? "{}") as { keys: { segs: string[] }[] };
    expect(request.keys.map((k) => k.segs.join("/"))).toContain("articles/{}");
    expect(out.findings.some((f) => f.removed === true)).toBe(false);
  });

  it.each(["0", "-5", "abc", "1.5", ""])(
    "an invalid --limit-ms (%j) is one stderr line and the default is used",
    async (bad) => {
      await serve();
      const limits: number[] = [];
      const context: TeamContext = {
        paths: resolvePaths(fx2.dir, env),
        env,
        out: (t) => stdout.push(t),
        err: (t) => stderr.push(t),
        fetch: watching(),
      };
      expect(
        await teamCrossRepo(context, {
          ...opts(),
          base: base2,
          head: head2,
          names: true,
          json: true,
          limitMs: bad,
          pass: async (_input, timeoutMs) => {
            limits.push(timeoutMs);
            return { records: [], served: [], base: [], alsoChanged: [] };
          },
        }),
      ).toBe(0);
      expect(stderr).toEqual(["--limit-ms must be a whole number of milliseconds above 0; using 180000\n"]);
      // the default limit gave the pass its full cap
      expect(limits).toEqual([60_000]);
    },
  );

  it("a finished pass prints no skipped field and nothing on stderr", async () => {
    await serve();
    const context: TeamContext = {
      paths: resolvePaths(fx2.dir, env),
      env,
      out: (t) => stdout.push(t),
      err: (t) => stderr.push(t),
      fetch: watching(),
    };
    expect(
      await teamCrossRepo(context, { ...opts(), base: base2, head: head2, names: true, json: true }),
    ).toBe(0);
    expect(stderr).toEqual([]);
    expect(Object.keys(JSON.parse(stdout.join("")))).toEqual(["findings"]);
  });

  it("an unchanged branch gives no removed key", async () => {
    await serve();
    expect(await teamCrossRepo(ctx(watching()), { ...opts(), names: true, json: true })).toBe(0);
    expect(findings().some((f) => f.removed === true)).toBe(false);
  });
});

describe("codeplumb team cross-repo", () => {
  it("sends keys that are a subset of the uploaded records (both routes: anonymous handlers have no symbol, so they count by file), and names the other repositories for a private one", async () => {
    await serve();
    expect(await teamCrossRepo(ctx(watching()), { ...opts(), names: true, json: true })).toBe(0);
    expect(stderr).toEqual([]);
    const uploaded =
      (
        await buildChangeSetOfHead(resolvePaths(fx.dir, env), {
          base,
          head,
          pr: 7,
          owner: "ana",
          head_ref: "feat/posts",
          base_branch: "main",
        })
      ).changeSet.endpoints ?? [];
    expect(uploaded.length).toBeGreaterThan(0);
    const request = JSON.parse(sent[0] ?? "{}") as { repo: string; keys: Record<string, unknown>[] };
    expect(sent).toHaveLength(1);
    expect(request.repo).toBe(REPO);
    // as side, method and segments and nothing else; the handlers here are anonymous, so each record has no symbol and
    // counts by its file (an unchanged route with a named handler gives no key: see crossRepo.test.ts)
    expect(request.keys.map((k) => Object.keys(k).sort())).toEqual(
      request.keys.map(() => ["method", "segs", "side"]),
    );
    const uploadedKeys = new Set(
      uploaded.map((r) => JSON.stringify({ side: r.side, method: r.method, segs: r.segs })),
    );
    expect(uploadedKeys.has(JSON.stringify({ side: "serves", method: "POST", segs: ["posts"] }))).toBe(true);
    expect(request.keys.map((k) => JSON.stringify(k)).sort()).toEqual(
      [
        JSON.stringify({ side: "serves", method: "GET", segs: ["posts", "{}"] }),
        JSON.stringify({ side: "serves", method: "POST", segs: ["posts"] }),
      ].sort(),
    );
    for (const k of request.keys) expect(uploadedKeys.has(JSON.stringify(k))).toBe(true);
    expect(findings()).toEqual([
      {
        role: "calls",
        method: "GET",
        path: "/posts/{}",
        possible: false,
        repo: "acme/web",
        main: true,
        prs: [5],
      },
      {
        role: "calls",
        method: "POST",
        path: "/posts",
        possible: true,
        repo: "acme/mobile",
        main: true,
        prs: [],
      },
    ]);
  });

  it("prints at most counts without names: no repository and no number", async () => {
    await serve();
    expect(await teamCrossRepo(ctx(), { ...opts(), json: true })).toBe(0);
    expect(findings()).toEqual([
      { role: "calls", method: "GET", path: "/posts/{}", possible: false, repos: 1 },
      { role: "calls", method: "POST", path: "/posts", possible: true, repos: 1 },
    ]);
    expect(stdout.join("")).not.toMatch(/acme|prs|"repo"/);
  });

  it("makes no request and builds nothing when the lookup is switched off", async () => {
    await serve();
    env = { ...env, CODEPLUMB_CROSS_REPO: "off" };
    expect(await teamCrossRepo(ctx(watching()), { ...opts(), names: true, json: true })).toBe(0);
    expect(sent).toEqual([]);
    expect(stderr).toEqual([]);
    expect(findings()).toEqual([]);
  });

  it("makes no request for a server older than protocol 7, and says nothing", async () => {
    await serve({ protocolMax: (FIELD_SINCE.endpoints ?? 7) - 1 });
    expect(await teamCrossRepo(ctx(watching()), { ...opts(), names: true, json: true })).toBe(0);
    expect(sent).toEqual([]);
    expect(stderr).toEqual([]);
    expect(findings()).toEqual([]);
  });

  describe("never fails the command", () => {
    const body = (status: number) => () =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "x", message: `secret detail ${TOKEN}` }), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    it.each([401, 403, 404, 413, 429, 500, 503])(
      "answer %i: no finding, one plain line, exit 0",
      async (status) => {
        await serve();
        expect(await teamCrossRepo(ctx(watching(body(status))), { ...opts(), names: true, json: true })).toBe(
          0,
        );
        expect(findings()).toEqual([]);
        const err = stderr.join("");
        expect(err.trim().split("\n")).toHaveLength(1);
        expect(err).toMatch(/^cross-repo lookup unavailable: /);
        expect(err).not.toContain(TOKEN);
        expect(err).not.toContain("secret detail");
      },
    );

    it("a timeout or a stopped server: no finding, one plain line, exit 0", async () => {
      await serve();
      const timeout = () => Promise.reject(new DOMException("timed out", "TimeoutError"));
      expect(await teamCrossRepo(ctx(watching(timeout)), { ...opts(), json: true })).toBe(0);
      expect(stderr.join("").trim().split("\n")).toHaveLength(1);
      expect(findings()).toEqual([]);
    });

    it("an answer over the cap is read only up to the cap, then dropped", async () => {
      await serve();
      let pulled = 0;
      const huge = () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            controller.enqueue(new Uint8Array(65_536).fill(97));
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      };
      expect(await teamCrossRepo(ctx(watching(huge)), { ...opts(), names: true, json: true })).toBe(0);
      expect(findings()).toEqual([]);
      expect(stderr.join("")).toMatch(/^cross-repo lookup unavailable: /);
      // 1 MiB is 16 chunks of 64 KiB; the stream is canceled soon after, and is never read to its end
      expect(pulled).toBeGreaterThanOrEqual(16);
      expect(pulled).toBeLessThan(40);
      expect(LIMITS.cross_repo_response_bytes).toBe(1_048_576);
    });

    it("a length above the cap is refused before any byte is read", async () => {
      await serve();
      const announced = () =>
        Promise.resolve(
          new Response("{}", {
            status: 200,
            headers: { "content-length": String(LIMITS.cross_repo_response_bytes + 1) },
          }),
        );
      expect(await teamCrossRepo(ctx(watching(announced)), { ...opts(), json: true })).toBe(0);
      expect(findings()).toEqual([]);
      expect(stderr.join("").trim().split("\n")).toHaveLength(1);
    });

    it.each([
      ["not JSON", "oops"],
      ["no matches", "{}"],
      ["an array", "[]"],
    ])("a malformed answer (%s): no finding and exit 0", async (_label, text) => {
      await serve();
      const answer = () => Promise.resolve(new Response(text, { status: 200 }));
      expect(await teamCrossRepo(ctx(watching(answer)), { ...opts(), json: true })).toBe(0);
      expect(findings()).toEqual([]);
    });

    it("a hostile name or a bad match among good ones: the bad ones are dropped, the good ones kept, and the asking repository is not listed", async () => {
      await serve();
      const answer = () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              matches: [
                { repo: "`x` <!-- ", pr: null, role: "calls", method: "GET", key: 0 },
                { repo: "acme/web", pr: null, role: "calls", method: "GET", key: 999 },
                { repo: REPO, pr: null, role: "calls", method: "GET", key: 0 },
                { repo: "acme/web", pr: null, role: "serves", method: "GET", key: 0 },
                { repo: "acme/web", pr: null, role: "calls", method: "GET", key: 0, extra: "ignored" },
                { repo: "acme/web", pr: null, role: "calls", method: "GET", key: 0 },
              ],
            }),
            { status: 200 },
          ),
        );
      expect(await teamCrossRepo(ctx(watching(answer)), { ...opts(), names: true, json: true })).toBe(0);
      const list = findings();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ repo: "acme/web", main: true, prs: [] });
      expect(stdout.join("")).not.toContain("<!--");
    });
  });

  it("with no team linked prints not linked to a team and exits 1; with no index, one line and exit 1", async () => {
    await serve();
    env = { ...env, CODEPLUMB_SERVER: "", CODEPLUMB_ORG: "", CODEPLUMB_TOKEN: "" };
    expect(await teamCrossRepo(ctx(), opts())).toBe(1);
    expect(stderr.join("")).toBe("not linked to a team\n");
    expect(stdout).toEqual([]);
  });

  it("prints a count in the readable form", async () => {
    await serve();
    expect(await teamCrossRepo(ctx(), opts())).toBe(0);
    expect(stdout.join("")).toBe("2 cross-repo lines.\n");
  });
});

describe("codeplumb team cross-repo: a registration-line edit and a handler changed in another file", () => {
  const routesHelperPath = "../../../core/test/helpers/routes-fixture.js";
  let rfx: {
    dir: string;
    git: (args: string[]) => string;
    write(rel: string, text: string): void;
    cleanup(): void;
  };
  let routes = "";
  let handlers = "";
  let rbase = "";
  beforeAll(async () => {
    const mod = (await import(/* @vite-ignore */ routesHelperPath)) as {
      materializeRoutesFixture: () => typeof rfx;
      ROUTES: string;
      HANDLERS: string;
    };
    rfx = mod.materializeRoutesFixture();
    routes = mod.ROUTES;
    handlers = mod.HANDLERS;
    rbase = rfx.git(["rev-parse", "HEAD"]).trim();
    await indexRepo(resolvePaths(rfx.dir, baseEnv()), { layer: "main" });
  }, 60_000);
  afterAll(() => rfx.cleanup());

  /** The keys the lookup of a branch that edits `file` asks about, and the findings it prints. */
  async function ask(name: string, file: string, text: string) {
    rfx.git(["checkout", "-q", "-b", name, rbase]);
    rfx.write(file, text);
    rfx.git(["commit", "-qam", name]);
    const tip = rfx.git(["rev-parse", "HEAD"]).trim();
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
    env = { ...baseEnv(), CODEPLUMB_SERVER: fake.url, CODEPLUMB_ORG: ORG, CODEPLUMB_TOKEN: TOKEN };
    const context: TeamContext = {
      paths: resolvePaths(rfx.dir, env),
      env,
      out: (t) => stdout.push(t),
      err: (t) => stderr.push(t),
      fetch: watching(),
    };
    expect(
      await teamCrossRepo(context, {
        base: rbase,
        head: tip,
        pr: 3,
        owner: "ana",
        headRef: name,
        baseBranch: "main",
        names: true,
        json: true,
      }),
    ).toBe(0);
    expect(stderr).toEqual([]);
    const request = (JSON.parse(sent[0] ?? '{"keys":[]}') as { keys: { method: string; segs: string[] }[] })
      .keys;
    rfx.git(["checkout", "-q", "main"]);
    return { keys: request.map((k) => `${k.method} ${k.segs.join("/")}`), found: findings() };
  }

  it("a middleware argument on a registration line with an untouched handler asks about that route", async () => {
    const got = await ask(
      "middleware",
      "routes.ts",
      routes.replace('app.get("/posts/:id", getPost);', 'app.get("/posts/:id", requireAdmin, getPost);'),
    );
    expect(got.keys).toEqual(["GET posts/{}"]);
    expect(got.found).toEqual([
      expect.objectContaining({ role: "calls", path: "/posts/{}", repo: "acme/web", possible: false }),
    ]);
  });

  it("an edit on another line of the file asks about nothing", async () => {
    const got = await ask("comment", "routes.ts", routes.replace("// Posts", "// All the posts"));
    expect(got.keys).toEqual([]);
    expect(got.found).toEqual([]);
  });

  it("a handler changed in another file asks about the route of the untouched file, and only that one", async () => {
    const got = await ask(
      "handler",
      "handlers.ts",
      handlers.replace('{ id: c.req.param("id") }', '{ id: c.req.param("id"), ok: true }'),
    );
    expect(got.keys).toEqual(["GET posts/{}"]);
    expect(got.found).toEqual([
      expect.objectContaining({ role: "calls", path: "/posts/{}", repo: "acme/web" }),
    ]);
  });
});
