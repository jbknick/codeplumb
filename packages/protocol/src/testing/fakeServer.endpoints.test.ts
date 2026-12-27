import { afterEach, describe, expect, it } from "vitest";
import { changeSetIdForPr, encodeTarget } from "../ids.js";
import { changeSetRecords, mainSnapshotRecords, splitIntoParts } from "../parts.js";
import {
  buildPath,
  HEADER_ORG,
  HEADER_PART_COUNT,
  HEADER_PROTOCOL,
  HEADER_TARGET,
  PROTOCOL_VERSION,
  ROUTES,
} from "../routes.js";
import {
  type CrossRepoKey,
  CrossRepoResponseSchema,
  type EndpointRecord,
  readCrossRepoMatches,
} from "../schemas.js";
import { type FakeServer, startFakeServer } from "./fakeServer.js";
import { changeSet, ids, REPO, snapshot } from "./samples.js";

/** One below the protocol version that introduced endpoint records (`FIELD_SINCE.endpoints`): an older server. */
const BELOW_ENDPOINTS = 6;
const LIMITS = { part_max_records: 2000, part_max_bytes: 1_048_576 };
const CI = { authorization: "Bearer gct_fake" };
const STORE = "acme/storefront";
const OTHER = "acme/billing";
const FOREIGN = "globex/shop";

let server: FakeServer;
afterEach(() => server.close());

const rec = (
  side: "serves" | "calls",
  method: EndpointRecord["method"],
  segs: string[],
  file_id = ids.FILE,
): EndpointRecord => ({ side, method, segs, file_id, symbol_id: null });
const serves = rec("serves", "GET", ["api", "users", "{}"]);

async function upload(
  kind: "main" | "change_set",
  endpoints: EndpointRecord[],
  protocol = PROTOCOL_VERSION,
): Promise<{ begin: number; status: string; error?: string }> {
  const headers = { ...CI, [HEADER_PROTOCOL]: String(protocol) };
  const snap = { ...snapshot(), endpoints };
  const cs = { ...changeSet(), endpoints };
  const records = kind === "main" ? mainSnapshotRecords(snap) : changeSetRecords(cs);
  const counts =
    kind === "main"
      ? {
          workspaces: 1,
          files: 1,
          symbols: 1,
          edges: 1,
          adapter_nodes: 1,
          ...(protocol >= 7 ? { endpoint_records: endpoints.length } : {}),
        }
      : {
          nodes: cs.nodes.length,
          radius: cs.radius.length,
          ...(protocol >= 7 ? { endpoint_records: endpoints.length } : {}),
        };
  const target = kind === "main" ? "main" : changeSetIdForPr(REPO, 1);
  const begun = await fetch(`${server.url}${buildPath(ROUTES.beginUpload, { repo: REPO })}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", [HEADER_TARGET]: encodeTarget(target) },
    body: JSON.stringify(kind === "main" ? { kind, sha: snap.sha, counts } : { kind, counts }),
  });
  if (begun.status !== 202) return { begin: begun.status, status: "", error: await begun.text() };
  const id = ((await begun.json()) as { upload_id: string }).upload_id;
  const parts = splitIntoParts(records, LIMITS);
  for (const [i, part] of parts.entries()) {
    const res = await fetch(`${server.url}${buildPath(ROUTES.putPart, { id, n: i + 1 })}`, {
      method: "PUT",
      headers: {
        ...headers,
        "content-encoding": "gzip",
        "content-type": "application/x-ndjson",
        [HEADER_PART_COUNT]: String(parts.length),
      },
      body: part,
    });
    if (res.status !== 202) return { begin: 202, status: `part ${res.status}`, error: await res.text() };
  }
  const status = await fetch(`${server.url}${buildPath(ROUTES.uploadStatus, { id })}`, { headers });
  const body = (await status.json()) as { status: string; error?: string };
  return { begin: 202, status: body.status, ...(body.error === undefined ? {} : { error: body.error }) };
}

async function lookup(
  repo: string,
  keys: CrossRepoKey[],
  c: { token?: string; protocol?: number; org?: string } = {},
) {
  const token = c.token ?? "fake-user";
  const res = await fetch(`${server.url}${buildPath(ROUTES.crossRepo)}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      [HEADER_PROTOCOL]: String(c.protocol ?? PROTOCOL_VERSION),
      "content-type": "application/json",
      ...(token === "fake-user" ? { [HEADER_ORG]: c.org ?? "acme" } : {}),
    },
    body: JSON.stringify({ repo, keys }),
  });
  const json = (await res.json()) as unknown;
  return {
    status: res.status,
    json,
    matches: res.status === 200 ? readCrossRepoMatches(CrossRepoResponseSchema.parse(json), keys.length) : [],
  };
}

const callKey: CrossRepoKey = { side: "calls", method: "GET", segs: ["api", "users", "42"] };
const servesKey: CrossRepoKey = { side: "serves", method: "GET", segs: ["api", "users", "{}"] };

describe("fake server: endpoint records", () => {
  it("stores the x records of a main upload and of a pull request's change set", async () => {
    server = await startFakeServer();
    expect(await upload("main", [serves])).toMatchObject({ status: "done" });
    expect(server.state.snapshots.get(REPO)?.endpoints).toEqual([serves]);
    expect(await upload("change_set", [rec("calls", "POST", ["v1", "orders"])])).toMatchObject({
      status: "done",
    });
    expect(server.state.changeSets.get(changeSet().id)?.endpoints).toEqual([
      rec("calls", "POST", ["v1", "orders"]),
    ]);
    expect(server.state.endpoints.get(REPO)).toEqual({
      main: [serves],
      prs: new Map([[1, [rec("calls", "POST", ["v1", "orders"])]]]),
    });
  });

  it("fails an upload whose count differs from its records", async () => {
    server = await startFakeServer();
    const headers = { ...CI, [HEADER_PROTOCOL]: String(PROTOCOL_VERSION) };
    const begun = await fetch(`${server.url}${buildPath(ROUTES.beginUpload, { repo: REPO })}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", [HEADER_TARGET]: "main" },
      body: JSON.stringify({
        kind: "main",
        sha: snapshot().sha,
        counts: { workspaces: 1, files: 1, symbols: 1, edges: 1, adapter_nodes: 1, endpoint_records: 3 },
      }),
    });
    const id = ((await begun.json()) as { upload_id: string }).upload_id;
    const [part] = splitIntoParts(mainSnapshotRecords({ ...snapshot(), endpoints: [serves] }), LIMITS);
    await fetch(`${server.url}${buildPath(ROUTES.putPart, { id, n: 1 })}`, {
      method: "PUT",
      headers: { ...headers, "content-encoding": "gzip", [HEADER_PART_COUNT]: "1" },
      body: part as Uint8Array,
    });
    const status = await fetch(`${server.url}${buildPath(ROUTES.uploadStatus, { id })}`, { headers });
    expect(await status.json()).toMatchObject({ status: "failed", error: "counts differ" });
  });

  it("refuses them below version 7: the count at begin, and an x record in a part", async () => {
    server = await startFakeServer({ protocolMax: BELOW_ENDPOINTS });
    const withCount = await upload("main", [serves]);
    // the header says 7 but the server's maximum is 6, so it answers protocol_version
    expect(withCount.begin).toBe(400);
    const sentCount = await fetch(`${server.url}${buildPath(ROUTES.beginUpload, { repo: REPO })}`, {
      method: "POST",
      headers: { ...CI, [HEADER_PROTOCOL]: "6", "content-type": "application/json", [HEADER_TARGET]: "main" },
      body: JSON.stringify({
        kind: "main",
        sha: snapshot().sha,
        counts: { workspaces: 1, files: 1, symbols: 1, edges: 1, adapter_nodes: 1, endpoint_records: 1 },
      }),
    });
    expect(sentCount.status).toBe(400);
    // with no count, the x record itself is refused in its part
    const begun = await fetch(`${server.url}${buildPath(ROUTES.beginUpload, { repo: REPO })}`, {
      method: "POST",
      headers: { ...CI, [HEADER_PROTOCOL]: "6", "content-type": "application/json", [HEADER_TARGET]: "main" },
      body: JSON.stringify({
        kind: "main",
        sha: snapshot().sha,
        counts: { workspaces: 1, files: 1, symbols: 1, edges: 1, adapter_nodes: 1 },
      }),
    });
    const id = ((await begun.json()) as { upload_id: string }).upload_id;
    const [part] = splitIntoParts(mainSnapshotRecords({ ...snapshot(), endpoints: [serves] }), LIMITS);
    const res = await fetch(`${server.url}${buildPath(ROUTES.putPart, { id, n: 1 })}`, {
      method: "PUT",
      headers: { ...CI, [HEADER_PROTOCOL]: "6", "content-encoding": "gzip", [HEADER_PART_COUNT]: "1" },
      body: part as Uint8Array,
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("unrecognized record tag x");
  });

  it("an upload without endpoint records is accepted as before at every version", async () => {
    server = await startFakeServer({ protocolMax: BELOW_ENDPOINTS });
    expect(await upload("main", [], BELOW_ENDPOINTS)).toMatchObject({ status: "done" });
  });

  it("forgets the endpoints of a pull request when it closes", async () => {
    server = await startFakeServer();
    await upload("change_set", [serves]);
    expect(server.state.endpoints.get(REPO)?.prs.has(1)).toBe(true);
    const res = await fetch(
      `${server.url}${buildPath(ROUTES.closeChangeSet, { repo: REPO, id: changeSetIdForPr(REPO, 1) })}`,
      {
        method: "POST",
        headers: { ...CI, [HEADER_PROTOCOL]: String(PROTOCOL_VERSION), "content-type": "application/json" },
        body: JSON.stringify({ merged: false }),
      },
    );
    expect(res.status).toBe(200);
    expect(server.state.endpoints.get(REPO)?.prs.has(1)).toBe(false);
  });
});

describe("fake server: the cross-repo lookup", () => {
  async function seeded(): Promise<void> {
    server = await startFakeServer({ repo: STORE });
    // The asking repo's own records: a key is answered only when it meets one of them.
    server.state.seedEndpoints(STORE, {
      main: [
        rec("calls", "*", ["api", "users", "{}"]),
        rec("serves", "GET", ["api", "users", "{}"]),
        rec("serves", "POST", ["v1", "orders"]),
      ],
    });
    for (const repo of [STORE, OTHER, FOREIGN, REPO]) server.state.setUserAccess(repo, true);
    server.state.seedEndpoints(OTHER, {
      main: [rec("serves", "GET", ["api", "users", "{}"]), rec("calls", "POST", ["v1", "orders"])],
      prs: { 7: [rec("serves", "DELETE", ["api", "users", "{}"])] },
    });
    server.state.seedEndpoints(FOREIGN, {
      main: [rec("serves", "GET", ["api", "users", "{}"])],
      org: "globex",
    });
  }

  it("answers nothing while sharing is off, which is the default for every pair", async () => {
    await seeded();
    const r = await lookup(STORE, [callKey]);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ matches: [] });
  });

  it("answers from the other repo's main and open pull requests once sharing is on", async () => {
    await seeded();
    server.state.setSharing(STORE, OTHER, true);
    expect((await lookup(STORE, [callKey])).matches).toEqual([
      { repo: OTHER, pr: null, role: "serves", method: "GET", key: 0 },
    ]);
    // a call to the delete route is served by the other repo's pull request only
    expect(
      (await lookup(STORE, [{ side: "calls", method: "DELETE", segs: ["api", "users", "9"] }])).matches,
    ).toEqual([{ repo: OTHER, pr: 7, role: "serves", method: "DELETE", key: 0 }]);
    // the key is the asking repo's own record: what it serves is called by the other side
    expect(
      (await lookup(STORE, [{ side: "serves", method: "POST", segs: ["v1", "orders"] }])).matches,
    ).toEqual([{ repo: OTHER, pr: null, role: "calls", method: "POST", key: 0 }]);
  });

  it("lets the asking repo learn of the other, and not the reverse", async () => {
    await seeded();
    server.state.seedEndpoints(STORE, { main: [rec("calls", "GET", ["api", "users", "{}"])] });
    server.state.setSharing(STORE, OTHER, true);
    expect((await lookup(STORE, [callKey])).matches.map((m) => m.repo)).toEqual([OTHER]);
    expect((await lookup(OTHER, [servesKey])).matches).toEqual([]);
    server.state.setSharing(OTHER, STORE, true);
    expect((await lookup(OTHER, [servesKey])).matches).toEqual([
      { repo: STORE, pr: null, role: "calls", method: "GET", key: 0 },
    ]);
  });

  it("matches a method by equality or `*` and a parameter segment against any segment, and nothing else", async () => {
    await seeded();
    server.state.setSharing(STORE, OTHER, true);
    const keys: CrossRepoKey[] = [
      { side: "calls", method: "POST", segs: ["api", "users", "1"] },
      { side: "calls", method: "GET", segs: ["api", "users"] },
      { side: "calls", method: "GET", segs: ["api", "users", "1", "x"] },
      { side: "calls", method: "GET", segs: ["api", "accounts", "1"] },
      { side: "calls", method: "*", segs: ["api", "users", "{}"] },
    ];
    const r = await lookup(STORE, keys);
    expect(r.matches.map((m) => [m.key, m.pr, m.method])).toEqual([
      [4, null, "GET"],
      [4, 7, "DELETE"],
    ]);
  });

  it("is off for a pair that was never turned on, even when another pair is, and off again after it is turned off", async () => {
    await seeded();
    server.state.seedEndpoints("acme/third", { main: [rec("serves", "GET", ["api", "users", "{}"])] });
    server.state.setSharing(STORE, OTHER, true);
    expect((await lookup(STORE, [callKey])).matches.map((m) => m.repo)).toEqual([OTHER]);
    server.state.setSharing(STORE, OTHER, false);
    expect((await lookup(STORE, [callKey])).matches).toEqual([]);
  });

  it("never answers across organizations, whatever the switch says", async () => {
    await seeded();
    server.state.setSharing(STORE, FOREIGN, true);
    expect((await lookup(STORE, [callKey])).matches).toEqual([]);
    server.state.setSharing(STORE, OTHER, true);
    expect((await lookup(STORE, [callKey])).matches.map((m) => m.repo)).toEqual([OTHER]);
  });

  it("answers from records a repo uploaded through the protocol", async () => {
    server = await startFakeServer();
    for (const repo of [REPO, OTHER]) server.state.setUserAccess(repo, true);
    server.state.seedEndpoints(OTHER, { main: [rec("calls", "GET", ["api", "users", "{}"])] });
    expect(await upload("main", [serves])).toMatchObject({ status: "done" });
    expect(await upload("change_set", [serves])).toMatchObject({ status: "done" });
    server.state.setSharing(OTHER, REPO, true);
    server.state.setSharing(REPO, OTHER, true);
    expect((await lookup(OTHER, [callKey])).matches).toEqual([
      { repo: REPO, pr: null, role: "serves", method: "GET", key: 0 },
      { repo: REPO, pr: 1, role: "serves", method: "GET", key: 0 },
    ]);
    // a repo never matches itself, and REPO's own records are all serves, so a calls key meets none of them
    expect((await lookup(REPO, [callKey])).matches).toEqual([]);
  });

  it("does not have the route below version 7", async () => {
    server = await startFakeServer({ protocolMax: BELOW_ENDPOINTS });
    expect((await lookup(OTHER, [callKey], { protocol: BELOW_ENDPOINTS })).status).toBe(404);
  });

  it("refuses a bad body with 400, takes a CI token for its own repo only, and refuses another organization's header", async () => {
    server = await startFakeServer({ repo: STORE });
    server.state.setUserAccess(STORE, true);
    const bad = await fetch(`${server.url}${buildPath(ROUTES.crossRepo)}`, {
      method: "POST",
      headers: { ...CI, [HEADER_PROTOCOL]: "7", "content-type": "application/json" },
      body: JSON.stringify({ repo: STORE, keys: [] }),
    });
    expect(bad.status).toBe(400);
    expect((await lookup(STORE, [callKey], { token: "gct_fake" })).status).toBe(200);
    expect((await lookup(OTHER, [callKey], { token: "gct_fake" })).status).toBe(403);
    expect((await lookup(STORE, [callKey], { org: "globex" })).status).toBe(403);
  });

  it("returns base_unread on a match from an unread call, and not otherwise", async () => {
    server = await startFakeServer({ repo: STORE });
    for (const repo of [STORE, OTHER, "acme/api"]) server.state.setUserAccess(repo, true);
    server.state.seedEndpoints(STORE, {
      main: [rec("serves", "GET", ["api", "users", "{}"]), rec("calls", "GET", ["api", "users", "{}"])],
    });
    server.state.seedEndpoints(OTHER, {
      main: [{ ...rec("calls", "GET", ["api", "users", "{}"]), base_unread: true }],
      prs: { 3: [rec("calls", "GET", ["api", "users", "{}"])] },
    });
    server.state.seedEndpoints("acme/api", { main: [rec("serves", "GET", ["api", "users", "{}"])] });
    server.state.setSharing(STORE, OTHER, true);
    server.state.setSharing(STORE, "acme/api", true);
    const r = await lookup(STORE, [servesKey]);
    expect(r.matches).toEqual([
      { repo: OTHER, pr: null, role: "calls", method: "GET", key: 0, base_unread: true },
      { repo: OTHER, pr: 3, role: "calls", method: "GET", key: 0 },
    ]);
    expect(r.json).toEqual({
      matches: [
        expect.objectContaining({ base_unread: true }),
        expect.not.objectContaining({ base_unread: true }),
      ],
    });
    const served = await lookup(STORE, [callKey]);
    expect(served.matches).toEqual([{ repo: "acme/api", pr: null, role: "serves", method: "GET", key: 0 }]);
  });

  it.each([
    ["certain first", [false, true]],
    ["unread first", [true, false]],
  ])("answers with the certain record of a place over a base_unread one, %s", async (_, order) => {
    server = await startFakeServer({ repo: STORE });
    for (const repo of [STORE, OTHER]) server.state.setUserAccess(repo, true);
    server.state.seedEndpoints(STORE, { main: [rec("serves", "GET", ["api", "users", "{}"])] });
    const records = order.map((unread) => ({
      ...rec("calls", "GET", ["api", "users", "{}"]),
      ...(unread ? { base_unread: true as const } : {}),
    }));
    server.state.seedEndpoints(OTHER, { main: records, prs: { 3: records } });
    server.state.setSharing(STORE, OTHER, true);
    expect((await lookup(STORE, [servesKey])).matches).toEqual([
      { repo: OTHER, pr: null, role: "calls", method: "GET", key: 0 },
      { repo: OTHER, pr: 3, role: "calls", method: "GET", key: 0 },
    ]);
  });

  it("stores an upload's base_unread record as sent", async () => {
    server = await startFakeServer();
    const unread = { ...rec("calls", "GET", ["v1", "rates"]), base_unread: true as const };
    expect(await upload("main", [unread])).toMatchObject({ status: "done" });
    expect(server.state.endpoints.get(REPO)?.main).toEqual([unread]);
  });

  it("is 404 for a user who may not see the repo, whatever the sharing: the probe of a hidden repo", async () => {
    await seeded();
    server.state.setUserAccess(OTHER, false);
    // sharing is on for each direction asked below, so only the hidden repo stands between the probe and an answer
    for (const asker of [OTHER, "acme/never", FOREIGN]) server.state.setSharing(asker, STORE, true);
    const probe: CrossRepoKey = { side: "calls", method: "*", segs: ["{}", "admin"] };
    expect((await lookup(OTHER, [probe])).status).toBe(404);
    // a repo seeded for no user is hidden by default, and so is a repo of another organization
    server.state.seedEndpoints("acme/never", { main: [] });
    expect((await lookup("acme/never", [probe])).status).toBe(404);
    expect((await lookup(FOREIGN, [probe])).status).toBe(404);
  });

  it("answers a key that meets none of the asking repo's own records with no matches", async () => {
    await seeded();
    server.state.setSharing(STORE, OTHER, true);
    const unrelated: CrossRepoKey = { side: "calls", method: "*", segs: ["{}", "admin"] };
    expect((await lookup(STORE, [unrelated])).json).toEqual({ matches: [] });
    // the same path on the wrong side of the asker's records, and a pull request's own record, are told apart
    expect((await lookup(STORE, [{ side: "calls", method: "GET", segs: ["v1", "orders"] }])).json).toEqual({
      matches: [],
    });
    server.state.seedEndpoints(STORE, { prs: { 4: [rec("calls", "GET", ["v1", "orders"])] } });
    expect((await lookup(STORE, [{ side: "calls", method: "GET", segs: ["v1", "orders"] }])).matches).toEqual(
      [],
    );
  });

  it("refuses a CI token that asks about another repo with 403, and a request over the size limit with 413", async () => {
    await seeded();
    expect((await lookup(OTHER, [callKey], { token: "gct_fake" })).status).toBe(403);
    const res = await fetch(`${server.url}${buildPath(ROUTES.crossRepo)}`, {
      method: "POST",
      headers: {
        authorization: "Bearer fake-user",
        [HEADER_ORG]: "acme",
        [HEADER_PROTOCOL]: "7",
        "content-type": "application/json",
      },
      body: JSON.stringify({ repo: STORE, pad: "x".repeat(2_100_000) }),
    });
    expect(res.status).toBe(413);
  });

  describe("a key is answered only when it is no wider than an own record", () => {
    async function widened(own: EndpointRecord[]): Promise<void> {
      server = await startFakeServer({ repo: STORE });
      for (const repo of [STORE, OTHER]) server.state.setUserAccess(repo, true);
      server.state.seedEndpoints(STORE, { main: own });
      server.state.seedEndpoints(OTHER, {
        main: [rec("calls", "GET", ["api", "health"]), rec("calls", "DELETE", ["api", "admin-purge"])],
      });
      server.state.setSharing(STORE, OTHER, true);
    }
    const ask = async (key: CrossRepoKey) => (await lookup(STORE, [key])).matches.map((m) => m.method);

    it("gives nothing for a key widened with * and {} over a harmless own record", async () => {
      await widened([rec("serves", "GET", ["api", "health"])]);
      expect(await ask({ side: "serves", method: "*", segs: ["api", "{}"] })).toEqual([]);
      expect(await ask({ side: "serves", method: "GET", segs: ["api", "{}"] })).toEqual([]);
      expect(await ask({ side: "serves", method: "*", segs: ["api", "health"] })).toEqual([]);
    });

    it("answers an exact key, and a key narrower than a parameterized own record", async () => {
      await widened([rec("serves", "GET", ["api", "health"])]);
      expect(await ask({ side: "serves", method: "GET", segs: ["api", "health"] })).toEqual(["GET"]);
      await server.close();
      await widened([rec("serves", "GET", ["api", "{}"])]);
      expect(await ask({ side: "serves", method: "GET", segs: ["api", "health"] })).toEqual(["GET"]);
      expect(await ask({ side: "serves", method: "GET", segs: ["api", "{}"] })).toEqual(["GET"]);
      expect(await ask({ side: "serves", method: "POST", segs: ["api", "health"] })).toEqual([]);
    });

    it("answers a * key only when an own record has method *", async () => {
      await widened([rec("serves", "GET", ["api", "{}"])]);
      expect(await ask({ side: "serves", method: "*", segs: ["api", "health"] })).toEqual([]);
      await server.close();
      await widened([rec("serves", "*", ["api", "{}"])]);
      expect(await ask({ side: "serves", method: "*", segs: ["api", "health"] })).toEqual(["GET"]);
    });
  });
});
