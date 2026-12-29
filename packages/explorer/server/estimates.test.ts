import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  type CodePlumbConfig,
  type CodePlumbPaths,
  readEstimate,
  readOverlay,
  type Store,
  saveEstimate,
  saveGroup,
  saveView,
  setLabel,
} from "@codeplumb/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type ExplorerServer, startExplorerServer } from "./index.js";
import { fixtureStore } from "./testkit.js";

const SLUGIFY = "sym:pnpm-turbo:packages/utils/src/slug.ts#slugify";
const SLUG_FILE = "file:pnpm-turbo:packages/utils/src/slug.ts";
const GONE = "sym:pnpm-turbo:packages/utils/src/gone.ts#cacheSlug";
const PLAN = "plan:file:docs/my plan.md";
const ROUTE = `/api/estimates/${encodeURIComponent(PLAN)}`;

let dir: string;
let store: Store;
let srv: ExplorerServer;

const send = (method: string, p: string, body?: unknown, extra: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${srv.port}${p}`, {
    method,
    headers: {
      "x-codeplumb-token": srv.token,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extra,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const seed = (area = [{ id: SLUGIFY, confidence: 0.9 }]) =>
  saveEstimate(store, { plan_id: PLAN, state: "proposed", base_sha: "abc123", area });
const versionNow = async () => ((await (await send("GET", ROUTE)).json()) as Body).version;
type Body = {
  version: string;
  estimate: { state: string; base_sha: string; area: { id: string; confidence: number }[] };
  radius: { direct: number; potential: number; reachable: number };
  missing: string[];
  nodes: { id: string; name: string; path: string; ws: string | null }[];
};

beforeAll(async () => {
  ({ store, dir } = fixtureStore("pnpm-turbo"));
  srv = await startExplorerServer({
    paths: { root: dir, dataDir: dir, dbPath: join(dir, "codeplumb.db") } as CodePlumbPaths,
    store,
    config: {} as CodePlumbConfig,
    writeStateFile: false,
  });
});
afterAll(async () => {
  await srv.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  seed();
});

describe("estimate routes", () => {
  it("lists the estimates", async () => {
    const r = await send("GET", "/api/estimates");
    expect(await r.json()).toEqual({
      estimates: [{ plan_id: PLAN, state: "proposed", base_sha: "abc123", area_total: 1 }],
    });
  });

  it("gets one with its radius, names, and the ids that left the index", async () => {
    seed([
      { id: SLUGIFY, confidence: 0.9 },
      { id: GONE, confidence: 0.5 },
    ]);
    const body = (await (await send("GET", ROUTE)).json()) as Body;
    expect(body.missing).toEqual([GONE]);
    expect(body.estimate.area.map((a) => a.id)).toEqual([SLUGIFY, GONE]);
    expect(body.radius.direct).toBeGreaterThan(0);
    expect(body.nodes).toEqual([
      { id: SLUGIFY, name: "slugify", path: "packages/utils/src/slug.ts", ws: "ws:pnpm-turbo:@acme/utils" },
    ]);
  });

  it("refuses 41 nodes with area_too_large and keeps the saved area", async () => {
    const area = Array.from({ length: 41 }, (_, i) => ({ id: `${SLUG_FILE}${i}`, confidence: 1 }));
    const r = await send("PUT", ROUTE, { area, state: "proposed", version: await versionNow() });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "area_too_large" });
    expect(readEstimate(store, PLAN)?.area).toHaveLength(1);
  });

  it("round-trips a PUT, keeping the base commit and the ids that left the index", async () => {
    seed([{ id: GONE, confidence: 0.5 }]);
    const area = [
      { id: SLUG_FILE, confidence: 1 },
      { id: GONE, confidence: 0.5 },
    ];
    const put = (await (
      await send("PUT", ROUTE, { area, state: "confirmed", version: await versionNow() })
    ).json()) as Body;
    const got = (await (await send("GET", ROUTE)).json()) as Body;
    expect(got).toEqual(put);
    expect(got.estimate).toEqual({ plan_id: PLAN, state: "confirmed", base_sha: "abc123", area });
  });

  it("refuses a write when the estimate changed since it was read, and writes nothing", async () => {
    const version = await versionNow();
    // A new proposal for the same plan, as `codeplumb_propose_change` saves it.
    const area = [{ id: SLUG_FILE, confidence: 0.7 }];
    saveEstimate(store, { plan_id: PLAN, state: "proposed", base_sha: "def456", area });
    const stale = { area: [{ id: SLUGIFY, confidence: 0.9 }], state: "confirmed", version };
    const r = await send("PUT", ROUTE, stale);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "estimate_changed" });
    expect(readEstimate(store, PLAN)).toMatchObject({ state: "proposed", area });
  });

  it("does not add an id that the index does not hold", async () => {
    const area = [
      { id: SLUGIFY, confidence: 0.9 },
      { id: GONE, confidence: 1 },
    ];
    const r = await send("PUT", ROUTE, { area, state: "proposed", version: await versionNow() });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "not_in_index" });
    expect(readEstimate(store, PLAN)?.area).toHaveLength(1);
  });

  it("removes an id that left the index", async () => {
    seed([
      { id: SLUGIFY, confidence: 0.9 },
      { id: GONE, confidence: 0.5 },
    ]);
    const area = [{ id: SLUGIFY, confidence: 0.9 }];
    const r = await send("PUT", ROUTE, { area, state: "proposed", version: await versionNow() });
    expect(r.status).toBe(200);
    expect(readEstimate(store, PLAN)?.area).toEqual(area);
  });

  it("checks the version and writes in one transaction", async () => {
    const version = await versionNow();
    const prepare = store.db.prepare.bind(store.db);
    const reads: boolean[] = [];
    const spy = vi.spyOn(store.db, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("SELECT * FROM overlay.estimates WHERE")) reads.push(store.db.inTransaction);
      return prepare(sql);
    });
    await send("PUT", ROUTE, { area: [], state: "proposed", version });
    spy.mockRestore();
    expect(reads[0]).toBe(true);
  });

  it("drops a plan filter from a saved view it is given", async () => {
    const spec = { view: "project-map", filters: { plan: PLAN, hideTests: "false" } };
    const r = await send("PUT", "/api/overlay/views/with-plan", { name: "With plan", spec });
    expect(r.status).toBe(200);
    const saved = readOverlay(store).views.find((v) => v.id === "with-plan");
    expect(saved?.spec.filters).toEqual({ hideTests: "false" });
  });

  it("answers 400 for a bad body and 404 for an unknown id", async () => {
    expect((await send("PUT", ROUTE, { area: [], state: "done" })).status).toBe(400);
    const other = "/api/estimates/plan%3Atext%3A000000000000";
    expect((await send("GET", other)).status).toBe(404);
    expect((await send("PUT", other, { area: [], state: "proposed", version: "x" })).status).toBe(404);
    expect((await send("DELETE", other)).status).toBe(404);
  });

  it("deletes with 204", async () => {
    expect((await send("DELETE", ROUTE)).status).toBe(204);
    expect((await send("GET", ROUTE)).status).toBe(404);
  });

  it("gives writes the same token and origin checks as the overlay", async () => {
    const body = { area: [], state: "proposed", version: await versionNow() };
    expect((await send("PUT", ROUTE, body, { "x-codeplumb-token": "no" })).status).toBe(403);
    expect((await send("DELETE", ROUTE, undefined, { origin: "http://evil.example" })).status).toBe(403);
    expect(readEstimate(store, PLAN)?.area).toHaveLength(1);
  });

  it("leaves groups, views and labels as they were", async () => {
    setLabel(store, { nodeId: SLUG_FILE, text: "Slugs" });
    saveGroup(store, {
      id: "core",
      name: "Core",
      selectors: [{ type: "ids", ids: [SLUG_FILE] }],
      mayUse: null,
    });
    saveView(store, {
      id: "curated",
      name: "Curated",
      spec: { view: "project-map", hidden: [], groups: [], filters: {} },
    });
    const before = readOverlay(store);
    const area = [{ id: SLUG_FILE, confidence: 1 }];
    for (const next of [area, []]) {
      const r = await send("PUT", ROUTE, { area: next, state: "confirmed", version: await versionNow() });
      expect(r.status).toBe(200);
    }
    await send("DELETE", ROUTE);
    expect(readOverlay(store)).toEqual(before);
  });
});
