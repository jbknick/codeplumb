import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  type CodePlumbPaths,
  healthOfCheckout,
  indexRepo,
  openStore,
  rebuildSimilarEdges,
  resetTeamProtocolCache,
  resolvePaths,
  type Store,
  saveGroup,
} from "@codeplumb/core";
import {
  ChangeSetRecordSchema,
  HealthDeltaSchema,
  HealthMetricsSchema,
  HealthScopeSchema,
  MainRecordSchema,
  PROTOCOL_VERSION,
  UploadStartSchema,
} from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runUpload, type UploadOptions } from "./upload.js";

interface Fixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const uploadHelper = "../../../core/test/helpers/upload-fixture.js";
const fixtureHelper = "../../../core/test/helpers/fixture.js";
const { materializeUploadFixture } = (await import(/* @vite-ignore */ uploadHelper)) as {
  materializeUploadFixture: (name: string, opts: { dirName: string; origin?: string }) => Promise<Fixture>;
};
const { materializeFixture } = (await import(/* @vite-ignore */ fixtureHelper)) as {
  materializeFixture: (
    name: string,
    opts: { feature?: boolean; fixedDates?: boolean; dirName?: string },
  ) => Promise<Fixture>;
};

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, "../../../../fixtures");
const CI_TOKEN = "gct_health-7c1e";
const NO_CREDENTIALS = "no-credentials.json";
/** The one warning a build of this pull request prints: the wire radius is cut. */
const RADIUS_CUT = "radius: sent 219 of 629\n";

interface Call {
  method: string;
  url: string;
  body: string | undefined;
  raw?: Uint8Array;
  headers: Record<string, string>;
}
interface Run {
  code: number;
  out: string;
  err: string;
  calls: Call[];
}

/** The local state of one repo: the checkout, its data directory, its index and a fake server for its repo. */
interface Repo {
  fx: Fixture;
  repo: string;
  data: string;
  paths: CodePlumbPaths;
  store: Store;
  fake: FakeServer;
  upload(opts: UploadOptions): Promise<Run>;
}

/** The protocol version that introduced health; a server below it takes no health numbers. */
const HEALTH_SINCE = 5;

async function openRepo(fx: Fixture, repo: string, protocolMax?: number): Promise<Repo> {
  const data = mkdtempSync(join(tmpdir(), "codeplumb-health-upload-"));
  const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath);
  // The user's own index has the exact and near links (a heal builds them); a main upload builds them in its fresh index.
  await rebuildSimilarEdges(store, { tiers: ["exact", "near"], repo: paths.repo });
  let fake = await startFakeServer({
    tokens: [CI_TOKEN],
    repo,
    ...(protocolMax === undefined ? {} : { protocolMax }),
  });
  const self: Repo = {
    fx,
    repo,
    data,
    paths,
    store,
    get fake() {
      return fake;
    },
    async upload(opts) {
      resetTeamProtocolCache();
      const calls: Call[] = [];
      let out = "";
      let err = "";
      const code = await runUpload(
        {
          paths,
          env: {
            CODEPLUMB_CREDENTIALS_FILE: join(data, NO_CREDENTIALS),
            CODEPLUMB_SERVER: fake.url,
            CODEPLUMB_ORG: "acme",
            CODEPLUMB_TOKEN: CI_TOKEN,
          },
          out: (t) => {
            out += t;
          },
          err: (t) => {
            err += t;
          },
          sleep: async () => undefined,
          fetch: async (input, init) => {
            const body = init?.body;
            calls.push({
              method: init?.method ?? "GET",
              url: String(input),
              body: typeof body === "string" ? body : undefined,
              ...(body instanceof Uint8Array ? { raw: body } : {}),
              headers: { ...(init?.headers as Record<string, string> | undefined) },
            });
            return fetch(input, init);
          },
        },
        opts,
      );
      return { code, out, err, calls };
    },
  } as Repo;
  Object.defineProperty(self, "fake", {
    get: () => fake,
    set: (v: FakeServer) => {
      fake = v;
    },
  });
  return self;
}
async function closeRepo(r: Repo): Promise<void> {
  r.store.close();
  await r.fake.close();
  rmSync(r.data, { recursive: true, force: true });
  await r.fx.cleanup();
}

const beginOf = (run: Run) => run.calls.find((c) => c.method === "POST" && c.url.endsWith("/uploads"));
const partsOf = (run: Run): Uint8Array[] =>
  run.calls
    .filter((c) => c.method === "PUT" && c.raw !== undefined)
    .sort((a, b) => Number(a.url.split("/").pop()) - Number(b.url.split("/").pop()))
    .map((c) => c.raw as Uint8Array);
const recordsOf = (run: Run): Record<string, unknown>[] =>
  partsOf(run).flatMap((p) =>
    gunzipSync(p)
      .toString("utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>),
  );
const keysOf = (shape: { shape: Record<string, unknown> }): string[] => Object.keys(shape.shape);

/** Saves a group of the user's own overlay that selects every file: it must never reach a server. */
function savePrivateGroup(r: Repo): void {
  const store = openStore(r.paths.dbPath, { overlayPath: r.paths.overlayPath, repo: r.repo });
  try {
    saveGroup(store, {
      id: "private-secret-group",
      name: "Private",
      selectors: [{ type: "glob", glob: "**" }],
      mayUse: null,
    });
  } finally {
    store.close();
  }
}
const wireText = (run: Run): string =>
  run.calls.map((c) => c.body ?? "").join("\n") +
  recordsOf(run)
    .map((x) => JSON.stringify(x))
    .join("\n");

// ---- main: fixtures/pnpm-turbo

describe("codeplumb upload carries the health snapshot of main", () => {
  let r: Repo;
  beforeAll(async () => {
    const fx = await materializeUploadFixture("pnpm-turbo", {
      dirName: "pnpm-turbo",
      origin: "https://github.com/fixture/pnpm-turbo.git",
    });
    r = await openRepo(fx, "fixture/pnpm-turbo");
    fx.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  }, 60_000);
  afterAll(async () => closeRepo(r));
  beforeEach(async () => {
    await r.fake.close();
    r.fake = await startFakeServer({ tokens: [CI_TOKEN], repo: "fixture/pnpm-turbo" });
  });

  it("(a) stores a health equal to `codeplumb health --json` for the same index", async () => {
    const run = await r.upload({});
    expect(run).toMatchObject({ code: 0, err: "" });
    const stored = r.fake.state.snapshots.get("fixture/pnpm-turbo");
    const local = healthOfCheckout(r.store, r.fx.dir, { shared: true });
    expect(stored?.health).toEqual(local);
    // the same scopes, in the same order, with the same keys: what `codeplumb health --json` prints
    expect(JSON.stringify(stored?.health)).toBe(JSON.stringify(local));
    expect(stored?.health?.repo).toBe(stored?.repo);
    expect(stored?.health?.sha).toBe(stored?.sha);
    expect(run.out).not.toContain("health:");
  });

  it("sends committed_at and counts.health_scopes with the begin request, and the h records last", async () => {
    const run = await r.upload({});
    const begin = JSON.parse(beginOf(run)?.body ?? "{}") as {
      committed_at: string;
      counts: Record<string, number>;
    };
    const local = healthOfCheckout(r.store, r.fx.dir, { shared: true });
    expect(begin.committed_at).toBe(local.committed_at);
    expect(begin.counts.health_scopes).toBe(local.scopes.length);
    const records = recordsOf(run);
    const h = records.filter((x) => x.t === "h");
    expect(h).toHaveLength(local.scopes.length);
    expect(records.slice(-h.length)).toEqual(h);
  });

  it("(c) uploading twice sends identical begin requests and identical part bytes", async () => {
    const a = await r.upload({});
    const b = await r.upload({});
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(beginOf(b)?.body).toBe(beginOf(a)?.body);
    const pa = partsOf(a).map((p) => Buffer.from(p).toString("hex"));
    const pb = partsOf(b).map((p) => Buffer.from(p).toString("hex"));
    expect(pb).toEqual(pa);
  });

  it("sends only the keys of the schemas: counts and ids, never a body, a signature or a description", async () => {
    const run = await r.upload({});
    const begin = UploadStartSchema.parse(JSON.parse(beginOf(run)?.body ?? "{}"));
    expect(Object.keys(begin).sort()).toEqual(["committed_at", "counts", "kind", "sha"]);
    const h = recordsOf(run).filter((x) => x.t === "h");
    expect(h.length).toBeGreaterThan(0);
    for (const rec of h) {
      expect(Object.keys(rec).sort()).toEqual(["id", "kind", "metrics", "t"]);
      expect(Object.keys(rec.metrics as object).sort()).toEqual(keysOf(HealthMetricsSchema).sort());
      expect(Object.keys(rec).filter((k) => k !== "t")).toEqual(keysOf(HealthScopeSchema));
      expect(MainRecordSchema.safeParse(rec).success).toBe(true);
    }
    const ids = h.map((x) => x.id as string);
    expect(ids.every((id) => id.length <= 1024)).toBe(true);
  });

  it("(d) a server on the earlier protocol version gets neither field, and both uploads succeed", async () => {
    await r.fake.close();
    r.fake = await startFakeServer({
      tokens: [CI_TOKEN],
      repo: "fixture/pnpm-turbo",
      protocolMax: HEALTH_SINCE - 1,
    });
    const run = await r.upload({});
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).toContain(`health: not sent (server protocol ${HEALTH_SINCE - 1})\n`);
    const begin = JSON.parse(beginOf(run)?.body ?? "{}") as { counts: object };
    expect(Object.keys(begin)).not.toContain("committed_at");
    expect(Object.keys(begin.counts)).not.toContain("health_scopes");
    expect(recordsOf(run).some((x) => x.t === "h" || x.t === "d")).toBe(false);
    const stored = r.fake.state.snapshots.get("fixture/pnpm-turbo");
    expect(stored).toBeDefined();
    expect(stored?.health).toBeUndefined();
  });

  const FILE_SIZES_SINCE = 9;
  const NINE_KEYS = [
    "avg_direct_consumers",
    "cross_in",
    "cross_out",
    "dup_functions",
    "dup_groups",
    "dup_rate",
    "functions",
    "hubs",
    "max_fan_in",
  ];
  const metricKeys = (run: Run): string[][] =>
    recordsOf(run)
      .filter((x) => x.t === "h")
      .map((x) => Object.keys(x.metrics as object).sort());

  it("(e) sends eleven metric keys to protocol 9 and nine to protocol 8, which stores the nine and accepts the upload", async () => {
    const eleven = await r.upload({});
    expect(eleven).toMatchObject({ code: 0, err: "" });
    expect(metricKeys(eleven).length).toBeGreaterThan(0);
    for (const keys of metricKeys(eleven))
      expect(keys).toEqual([...NINE_KEYS, "large_files", "max_file_lines"].sort());
    expect(r.fake.state.snapshots.get("fixture/pnpm-turbo")?.health?.scopes[0]?.metrics).toHaveProperty(
      "large_files",
    );

    await r.fake.close();
    r.fake = await startFakeServer({
      tokens: [CI_TOKEN],
      repo: "fixture/pnpm-turbo",
      protocolMax: FILE_SIZES_SINCE - 1,
    });
    const nine = await r.upload({});
    expect(nine).toMatchObject({ code: 0, err: "" });
    expect(nine.out).not.toContain("health: not sent");
    const begin = JSON.parse(beginOf(nine)?.body ?? "{}") as { counts: Record<string, number> };
    expect(begin.counts.health_scopes).toBe(metricKeys(eleven).length);
    expect(metricKeys(nine)).toHaveLength(metricKeys(eleven).length);
    for (const keys of metricKeys(nine)) expect(keys).toEqual(NINE_KEYS);
    const stored = r.fake.state.snapshots.get("fixture/pnpm-turbo")?.health;
    expect(stored?.scopes.length).toBe(metricKeys(eleven).length);
    expect(stored?.scopes[0]?.metrics).not.toHaveProperty("large_files");
    // The same numbers otherwise: the nine keys equal the nine keys of the eleven.
    const local = healthOfCheckout(r.store, r.fx.dir, { shared: true });
    expect(stored?.scopes.map((x) => x.metrics.functions)).toEqual(
      local.scopes.map((x) => x.metrics.functions),
    );
  });

  it("(e) drops the two keys again when the begin answer shows a server below protocol 9", async () => {
    let begins = 0;
    const run = await runWith(r, {}, (c) => {
      if (c.method !== "POST" || !c.url.endsWith("/uploads") || ++begins > 1) return undefined;
      return new Response(JSON.stringify({ error: "invalid", message: "unrecognized key" }), {
        status: 400,
        headers: {
          "content-type": "application/json",
          "x-codeplumb-protocol-max": String(FILE_SIZES_SINCE - 1),
        },
      });
    });
    expect(run.code).toBe(0);
    expect(run.calls.filter((c) => c.method === "POST" && c.url.endsWith("/uploads"))).toHaveLength(2);
    const begin = JSON.parse(run.calls.filter((c) => c.url.endsWith("/uploads"))[1]?.body ?? "{}") as {
      committed_at?: string;
      counts: Record<string, number>;
    };
    expect(begin.committed_at).toBeDefined();
    expect(begin.counts.health_scopes).toBeGreaterThan(0);
    for (const keys of metricKeys(run)) expect(keys).toEqual(NINE_KEYS);
  });

  it("(e) a begin that succeeds and reports protocol 8 leads to parts with nine keys and matching counts", async () => {
    let begins = 0;
    const run = await runWith(r, {}, (c) => {
      if (c.method !== "POST" || !c.url.endsWith("/uploads") || ++begins > 1) return undefined;
      return new Response(
        JSON.stringify({
          upload_id: "u1",
          part_max_records: 2000,
          part_max_bytes: 1_048_576,
          max_parts: 1000,
        }),
        {
          status: 202,
          headers: {
            "content-type": "application/json",
            "x-codeplumb-protocol-max": String(FILE_SIZES_SINCE - 1),
          },
        },
      );
    });
    expect(run.code).toBe(0);
    const posts = run.calls.filter((c) => c.method === "POST" && c.url.endsWith("/uploads"));
    expect(posts).toHaveLength(2);
    const counts = JSON.parse(posts[1]?.body ?? "{}").counts as Record<string, number>;
    expect(counts.health_scopes).toBe(metricKeys(run).length);
    expect(metricKeys(run).length).toBeGreaterThan(0);
    for (const keys of metricKeys(run)) expect(keys).toEqual(NINE_KEYS);
  });

  it("when the server's version is not known, it sends no health either", async () => {
    const run = await r.upload({});
    expect(run.code).toBe(0);
    const blind = await openBlind(r);
    expect(blind).toMatchObject({ code: 0, err: "" });
    expect(recordsOf(blind).some((x) => x.t === "h")).toBe(false);
    expect(Object.keys(JSON.parse(beginOf(blind)?.body ?? "{}"))).not.toContain("committed_at");
  });

  it("never sends a group of the user's own overlay, on main or in a dry run", async () => {
    savePrivateGroup(r);
    const run = await r.upload({});
    expect(run.code).toBe(0);
    expect(wireText(run)).not.toContain("private-secret-group");
    const dry = await r.upload({ dryRun: true });
    expect(dry.out + dry.err).not.toContain("private-secret-group");
    const summary = await r.upload({ dryRun: true, summary: true });
    expect(summary.out + summary.err).not.toContain("private-secret-group");
  });

  it("the dry run says the health on stderr and keeps stdout to what would be sent", async () => {
    const run = await r.upload({ dryRun: true });
    const local = healthOfCheckout(r.store, r.fx.dir, { shared: true });
    const count = (k: string) => local.scopes.filter((s) => s.kind === k).length;
    expect(run.code).toBe(0);
    expect(run.err).toBe(
      `health: ${local.scopes.length} scopes (${count("repo")} repo, ${count("workspace")} workspaces, ${count("group")} groups)\nendpoints: 2 records (2 serves, 0 calls, 0 with a base that was not read)\ndry run: nothing was sent\n`,
    );
    expect(run.out.split("\n").filter((l) => l.startsWith("health"))).toEqual([]);
    expect(run.out.split("\n").filter((l) => l.startsWith('{"t":"h"'))).toHaveLength(local.scopes.length);
    const summary = await r.upload({ dryRun: true, summary: true });
    const parsed = JSON.parse(summary.out) as { fields: Record<string, { count: number }> };
    expect(parsed.fields.health?.count).toBe(local.scopes.length);
    expect(parsed.fields.health_delta).toBeUndefined();
  });
});

/** An upload to a server whose `whoami` never says its version. */
async function openBlind(r: Repo): Promise<Run> {
  resetTeamProtocolCache();
  const calls: Call[] = [];
  let out = "";
  let err = "";
  const code = await runUpload(
    {
      paths: r.paths,
      env: {
        CODEPLUMB_CREDENTIALS_FILE: join(r.data, NO_CREDENTIALS),
        CODEPLUMB_SERVER: r.fake.url,
        CODEPLUMB_ORG: "acme",
        CODEPLUMB_TOKEN: CI_TOKEN,
      },
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      sleep: async () => undefined,
      fetch: async (input, init) => {
        const body = init?.body;
        calls.push({
          method: init?.method ?? "GET",
          url: String(input),
          body: typeof body === "string" ? body : undefined,
          ...(body instanceof Uint8Array ? { raw: body } : {}),
          headers: {},
        });
        if ((init?.method ?? "GET") === "GET" && String(input).endsWith("/v1/whoami")) {
          return new Response(
            JSON.stringify({ kind: "ci", org: "acme", repo: r.repo, repo_connected: true }),
            {
              status: 200,
              headers: { "content-type": "application/json", "x-codeplumb-protocol-max": "1" },
            },
          );
        }
        return fetch(input, init);
      },
    },
    {},
  );
  return { code, out, err, calls };
}

// ---- pull request: fixtures/deep-radius with its feature

describe("codeplumb upload carries the health delta of a pull request", () => {
  let r: Repo;
  let baseSha: string;
  const PR_ID = "cs:pr:fixture/deep-radius#7";
  const PR: UploadOptions = {
    pr: "7",
    base: "main",
    head: "feature",
    owner: "maya",
    headRef: "feature",
    baseBranch: "main",
    title: "Change base",
    createdAt: "2026-01-02T03:04:05.000Z",
  };
  beforeAll(async () => {
    const fx = await materializeFixture("deep-radius", { feature: true, dirName: "repo" });
    fx.git(["remote", "add", "origin", "https://github.com/fixture/deep-radius.git"]);
    baseSha = fx.git(["rev-parse", "main"]).trim();
    // the Action indexes the pull request's head: check it out first
    fx.git(["checkout", "-q", "feature"]);
    r = await openRepo(fx, "fixture/deep-radius");
  }, 60_000);
  afterAll(async () => closeRepo(r));
  beforeEach(async () => {
    await r.fake.close();
    r.fake = await startFakeServer({ tokens: [CI_TOKEN], repo: "fixture/deep-radius" });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-02T03:04:05.000Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("(b) stores a health_delta equal to the committed expected JSON", async () => {
    const run = await r.upload(PR);
    expect(run).toMatchObject({ code: 0, err: RADIUS_CUT });
    const stored = r.fake.state.changeSets.get(PR_ID)?.health_delta;
    expect(stored).toBeDefined();
    expect(HealthDeltaSchema.safeParse(stored).success).toBe(true);
    const expected = JSON.parse(readFileSync(join(fixturesDir, "deep-radius.health-delta.json"), "utf8"));
    expect(stored).toEqual(expected);
    expect(baseSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("sends counts.health_delta of 1, one d record last, and no health_delta key on the c record", async () => {
    const run = await r.upload(PR);
    const begin = JSON.parse(beginOf(run)?.body ?? "{}") as { counts: Record<string, number> };
    expect(begin.counts.health_delta).toBe(1);
    const records = recordsOf(run);
    expect(records.filter((x) => x.t === "d")).toHaveLength(1);
    expect(records.at(-1)?.t).toBe("d");
    expect(records[0]).not.toHaveProperty("health_delta");
    const d = records.at(-1) as Record<string, unknown>;
    expect(Object.keys(d)).toEqual(["t", ...keysOf(HealthDeltaSchema)]);
    expect(ChangeSetRecordSchema.safeParse(d).success).toBe(true);
  });

  it("(c) uploading twice sends identical begin requests and identical part bytes", async () => {
    const a = await r.upload(PR);
    const b = await r.upload(PR);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(beginOf(b)?.body).toBe(beginOf(a)?.body);
    expect(partsOf(b).map((p) => Buffer.from(p).toString("hex"))).toEqual(
      partsOf(a).map((p) => Buffer.from(p).toString("hex")),
    );
  });

  it("the radius numbers are counted over the whole review, not from the uploaded r records", async () => {
    const run = await r.upload(PR);
    const d = recordsOf(run).at(-1) as {
      radius_direct: number;
      radius_potential: number;
      radius_reachable: number;
    };
    const r_ = recordsOf(run).filter((x) => x.t === "r");
    const tier = (t: string) => r_.filter((x) => x.tier === t).length;
    // The wire radius is cut (to 500 and 2,500 entries, and the engine lists fewer than it counts), the delta's
    // numbers are not: the whole review's distinct callers per hop and the reachable total.
    expect(d.radius_reachable).toBeGreaterThan(tier("reachable"));
    expect(d.radius_direct).toBeGreaterThan(0);
    expect(d.radius_potential).toBeGreaterThan(0);
  });

  it("(d) a server on the earlier protocol version gets no d record and no counts.health_delta", async () => {
    await r.fake.close();
    r.fake = await startFakeServer({
      tokens: [CI_TOKEN],
      repo: "fixture/deep-radius",
      protocolMax: HEALTH_SINCE - 1,
    });
    const run = await r.upload(PR);
    expect(run).toMatchObject({ code: 0, err: RADIUS_CUT });
    expect(run.out).toContain(`health: not sent (server protocol ${HEALTH_SINCE - 1})\n`);
    const begin = JSON.parse(beginOf(run)?.body ?? "{}") as { counts: object };
    expect(Object.keys(begin.counts)).not.toContain("health_delta");
    expect(recordsOf(run).some((x) => x.t === "d")).toBe(false);
    const stored = r.fake.state.changeSets.get(PR_ID);
    expect(stored).toBeDefined();
    expect(stored?.health_delta).toBeUndefined();
  });

  it("begins again without health when the begin answer shows the server no longer takes it", async () => {
    let begins = 0;
    const run = await runWith(r, PR, (c) => {
      if (c.method !== "POST" || !c.url.endsWith("/uploads") || ++begins > 1) return undefined;
      return new Response(
        JSON.stringify({ error: "invalid", message: "counts: unrecognized key health_delta" }),
        {
          status: 400,
          headers: {
            "content-type": "application/json",
            "x-codeplumb-protocol-max": String(HEALTH_SINCE - 1),
          },
        },
      );
    });
    expect(run.code).toBe(0);
    const posts = run.calls.filter((c) => c.method === "POST" && c.url.endsWith("/uploads"));
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[0]?.body ?? "{}").counts.health_delta).toBe(1);
    expect(JSON.parse(posts[1]?.body ?? "{}").counts.health_delta).toBeUndefined();
    expect(recordsOf(run).some((x) => x.t === "d")).toBe(false);
    expect(r.fake.state.changeSets.get(PR_ID)?.health_delta).toBeUndefined();
  });

  it("prints the server's own message for a refusal as given, and adds none of its own", async () => {
    const message = "The server does not take this upload.";
    const run = await runWith(r, PR, (c) =>
      c.method === "POST" && c.url.endsWith("/uploads")
        ? new Response(JSON.stringify({ error: "plan_required", message }), {
            status: 402,
            headers: {
              "content-type": "application/json",
              "x-codeplumb-protocol-max": String(PROTOCOL_VERSION),
            },
          })
        : undefined,
    );
    expect(run.code).toBe(3);
    expect(run.err).toBe(`${RADIUS_CUT}team_rejected: ${message}\n`);
  });

  it("never sends a group of the user's own overlay in areas, for --pr or --dry-run", async () => {
    savePrivateGroup(r);
    const run = await r.upload(PR);
    expect(run.code).toBe(0);
    expect(wireText(run)).not.toContain("private-secret-group");
    expect(r.fake.state.changeSets.get(PR_ID)?.health_delta?.areas).toEqual(["default:packages/core"]);
    const dry = await r.upload({ ...PR, dryRun: true });
    expect(dry.out + dry.err).not.toContain("private-secret-group");
    expect(dry.out).toContain('"areas":["default:packages/core"]');
  });

  it("the dry run says the delta on stderr, with the six numbers and the area count", async () => {
    const run = await r.upload({ ...PR, dryRun: true });
    const expected = JSON.parse(
      readFileSync(join(fixturesDir, "deep-radius.health-delta.json"), "utf8"),
    ) as Record<string, number | string[]>;
    expect(run.code).toBe(0);
    expect(run.err).toBe(
      `${RADIUS_CUT}health_delta: dup_added ${expected.dup_added}, dup_removed ${expected.dup_removed}, crossings_added ${expected.crossings_added}, radius_direct ${expected.radius_direct}, radius_potential ${expected.radius_potential}, radius_reachable ${expected.radius_reachable}, areas ${(expected.areas as string[]).length}\ndry run: nothing was sent\n`,
    );
    expect(run.out.split("\n").filter((l) => l.startsWith("health_delta"))).toEqual([]);
  });
});

/** An upload of `opts` where `intercept` may answer a request itself. */
async function runWith(
  r: Repo,
  opts: UploadOptions,
  intercept: (call: Call) => Response | undefined,
): Promise<Run> {
  resetTeamProtocolCache();
  const calls: Call[] = [];
  let out = "";
  let err = "";
  const code = await runUpload(
    {
      paths: r.paths,
      env: {
        CODEPLUMB_CREDENTIALS_FILE: join(r.data, NO_CREDENTIALS),
        CODEPLUMB_SERVER: r.fake.url,
        CODEPLUMB_ORG: "acme",
        CODEPLUMB_TOKEN: CI_TOKEN,
      },
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      sleep: async () => undefined,
      fetch: async (input, init) => {
        const body = init?.body;
        const call: Call = {
          method: init?.method ?? "GET",
          url: String(input),
          body: typeof body === "string" ? body : undefined,
          ...(body instanceof Uint8Array ? { raw: body } : {}),
          headers: {},
        };
        calls.push(call);
        return intercept(call) ?? fetch(input, init);
      },
    },
    opts,
  );
  return { code, out, err, calls };
}
