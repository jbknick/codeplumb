import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changeSetIdForBranch, changeSetIdForPr, changeSetIdForSession, encodeTarget } from "../ids.js";
import { changeSetRecords, decodePart, mainSnapshotRecords, splitIntoParts } from "../parts.js";
import {
  buildPath,
  HEADER_ORG,
  HEADER_PART_COUNT,
  HEADER_PROTOCOL,
  HEADER_PROTOCOL_MAX,
  HEADER_TARGET,
  PROTOCOL_VERSION,
  ROUTES,
  type RouteDef,
} from "../routes.js";
import {
  CloseRequestSchema,
  ErrorSchema,
  type MainSnapshot,
  type PartRecord,
  LIMITS as PROTOCOL_LIMITS,
  type UploadStart,
} from "../schemas.js";
import { type FakeServer, type FakeServerOptions, startFakeServer } from "./fakeServer.js";
import { changeSet, description, group, REPO, SHA, snapshot, view } from "./samples.js";

const CI = "gct_fake";
const USER = "fake-user";
let server: FakeServer;

async function start(opts?: FakeServerOptions): Promise<void> {
  server = await startFakeServer(opts);
}
beforeEach(() => start());
afterEach(() => server.close());

interface Call {
  token?: string | null;
  org?: string;
  headers?: Record<string, string>;
  body?: unknown;
  raw?: Uint8Array;
  protocol?: string | null;
}
async function call(route: RouteDef, params: Record<string, string | number> = {}, c: Call = {}, query = "") {
  const headers: Record<string, string> = { ...c.headers };
  if (c.token !== null) headers.authorization = `Bearer ${c.token ?? CI}`;
  if (c.protocol !== null) headers[HEADER_PROTOCOL] = c.protocol ?? String(PROTOCOL_VERSION);
  if (c.org !== undefined) headers[HEADER_ORG] = c.org;
  let body: string | Uint8Array | undefined;
  if (c.raw !== undefined) body = c.raw;
  else if (c.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(c.body);
  }
  const res = await fetch(`${server.url}${buildPath(route, params)}${query}`, {
    method: route.method,
    headers,
    body,
  });
  const text = await res.text();
  return { res, status: res.status, json: text === "" ? undefined : (JSON.parse(text) as unknown) };
}
const asUser = (c: Call = {}): Call => ({ ...c, token: USER, org: c.org ?? "acme" });

async function begin(start: UploadStart, target = "main", c: Call = {}) {
  return call(
    ROUTES.beginUpload,
    { repo: REPO },
    { ...c, body: start, headers: { [HEADER_TARGET]: encodeTarget(target) } },
  );
}
async function putPart(uploadId: string, n: number, count: number, body: Uint8Array, c: Call = {}) {
  return call(
    ROUTES.putPart,
    { id: uploadId, n },
    {
      ...c,
      raw: body,
      headers: {
        "content-encoding": "gzip",
        "content-type": "application/x-ndjson",
        [HEADER_PART_COUNT]: String(count),
      },
    },
  );
}
const countsOf = (s: MainSnapshot) => ({
  workspaces: s.workspaces.length,
  files: s.files.length,
  symbols: s.symbols.length,
  edges: s.edges.length,
  adapter_nodes: s.adapter_nodes.length,
});
const LIMITS = { part_max_records: 2000, part_max_bytes: 1_048_576 };

/** Sends a whole main snapshot and returns the upload id. */
async function uploadMain(snap = snapshot(), limits = LIMITS): Promise<string> {
  const started = await begin({ kind: "main", sha: SHA, counts: countsOf(snap) });
  const id = (started.json as { upload_id: string }).upload_id;
  const parts = splitIntoParts(mainSnapshotRecords(snap), limits);
  for (const [i, part] of parts.entries()) {
    expect((await putPart(id, i + 1, parts.length, part)).status).toBe(202);
  }
  return id;
}
const status = async (id: string) =>
  (await call(ROUTES.uploadStatus, { id })).json as {
    status: string;
    error?: string;
    parts: Record<string, number>;
  };

describe("one request per route", () => {
  it("runs the whole flow and every response parses with its schema", async () => {
    const check = (route: RouteDef, json: unknown) =>
      expect(route.response.safeParse(json).success, JSON.stringify(json)).toBe(true);

    // whoami: CI and user
    const ci = await call(ROUTES.whoami);
    expect(ci.status).toBe(200);
    check(ROUTES.whoami, ci.json);
    expect(ci.json).toMatchObject({
      kind: "ci",
      org: "acme",
      repo: REPO,
      repo_connected: true,
      protocol: PROTOCOL_VERSION,
    });
    const user = await call(ROUTES.whoami, {}, asUser(), `?repo=${encodeURIComponent(REPO)}`);
    expect(user.json).toMatchObject({
      kind: "user",
      org: "acme",
      role: "owner",
      repo: REPO,
      repo_connected: true,
    });

    // upload of a main snapshot, in several parts, with gzip bodies
    const snap = snapshot();
    snap.files = Array.from({ length: 5 }, (_, i) => ({
      ...(snap.files[0] as MainSnapshot["files"][number]),
      id: `file:${REPO}:f${i}.ts`,
      path: `f${i}.ts`,
    }));
    const id = await uploadMain(snap, { part_max_records: 3, part_max_bytes: 1_048_576 });
    const done = await call(ROUTES.uploadStatus, { id });
    check(ROUTES.uploadStatus, done.json);
    expect(done.json).toMatchObject({ status: "done", parts: { total: 3, received: 3, done: 3, failed: 0 } });
    expect(server.state.snapshots.get(REPO)).toEqual({
      ...snap,
      files: [...snap.files].sort((a, b) => (a.id < b.id ? -1 : 1)),
    });

    // a change set upload, then pull, then close
    const cs = changeSet(12);
    const csId = cs.id;
    const csStart = await begin(
      { kind: "change_set", counts: { nodes: cs.nodes.length, radius: cs.radius.length } },
      csId,
    );
    expect(csStart.status).toBe(202);
    check(ROUTES.beginUpload, csStart.json);
    const upload = (csStart.json as { upload_id: string }).upload_id;
    const parts = splitIntoParts(changeSetRecords(cs), LIMITS);
    expect((await putPart(upload, 1, parts.length, parts[0] as Uint8Array)).json).toMatchObject({
      part: 1,
      status: "queued",
    });
    expect((await status(upload)).status).toBe("done");
    expect(server.state.changeSets.get(csId)).toEqual(cs);

    const pull = await call(ROUTES.pull, {}, {}, `?repo=${encodeURIComponent(REPO)}`);
    check(ROUTES.pull, pull.json);
    expect((pull.json as { change_sets: unknown[] }).change_sets).toHaveLength(1);
    const etag = pull.res.headers.get("etag") as string;
    const again = await fetch(`${server.url}/v1/pull?repo=${encodeURIComponent(REPO)}`, {
      headers: { authorization: `Bearer ${CI}`, [HEADER_PROTOCOL]: "1", "if-none-match": etag },
    });
    expect(again.status).toBe(304);

    const closed = await call(
      ROUTES.closeChangeSet,
      { repo: REPO, id: csId },
      { body: { merged: true, head_sha: SHA } },
    );
    check(ROUTES.closeChangeSet, closed.json);
    expect(closed.json).toEqual({ closed: true });
    expect(server.state.closed).toEqual([{ id: csId, repo: REPO, merged: true, head_sha: SHA }]);
    const nothing = await call(
      ROUTES.closeChangeSet,
      { repo: REPO, id: `${csId}x` },
      { body: { merged: false } },
    );
    expect(nothing.json).toEqual({ closed: false });

    // descriptions, groups, views
    const posted = await call(
      ROUTES.putDescriptions,
      {},
      asUser({ body: { repo: REPO, descriptions: [description()] } }),
    );
    check(ROUTES.putDescriptions, posted.json);
    expect(posted.json).toEqual({ stored: 1 });
    expect(server.state.descriptions.size).toBe(1);
    for (const [putRoute, delRoute, item, store] of [
      [ROUTES.putGroup, ROUTES.deleteGroup, group, server.state.groups],
      [ROUTES.putView, ROUTES.deleteView, view, server.state.views],
    ] as const) {
      const put = await call(putRoute, { repo: REPO, id: item.id }, asUser({ body: item }));
      check(putRoute, put.json);
      expect(store.get(REPO)?.has(item.id)).toBe(true);
      const del = await call(delRoute, { repo: REPO, id: item.id }, asUser());
      check(delRoute, del.json);
      expect(del.json).toEqual({ deleted: true });
      expect((await call(delRoute, { repo: REPO, id: item.id }, asUser())).json).toEqual({ deleted: false });
    }
  });
});

describe("auth, headers and validation", () => {
  it("answers 401 for a wrong or missing token", async () => {
    for (const token of ["nope", null] as const) {
      const r = await call(ROUTES.whoami, {}, { token });
      expect(r.status).toBe(401);
      expect(ErrorSchema.parse(r.json).error).toBe("unauthorized");
    }
  });

  it("answers 400 protocol_version for a missing, malformed or too high version, and sends the maximum on every response", async () => {
    for (const protocol of [null, "0", "x", String(PROTOCOL_VERSION + 1)]) {
      const r = await call(ROUTES.whoami, {}, { protocol });
      expect(r.status).toBe(400);
      expect(ErrorSchema.parse(r.json).error).toBe("protocol_version");
    }
    await server.close();
    await start({ protocolMax: 3 });
    const ok = await call(ROUTES.whoami, {}, { protocol: "3" });
    expect(ok.status).toBe(200);
    expect(ok.res.headers.get(HEADER_PROTOCOL_MAX)).toBe("3");
    expect(ok.json).toMatchObject({ protocol: 3 });
    expect((await call(ROUTES.whoami, {}, { protocol: "4" })).res.headers.get(HEADER_PROTOCOL_MAX)).toBe("3");
  });

  const concrete: [string, RouteDef, Record<string, string>][] = Object.entries(ROUTES).map(([name, def]) => [
    name,
    def,
    { repo: REPO, id: "5f3a9c1e7b2d4a60918c3e7d", n: "1" },
  ]);

  it("answers 400 to a user token without X-CodePlumb-Org on every route but whoami", async () => {
    for (const [name, def, params] of concrete) {
      const r = await call(def, params, { token: USER });
      if (name === "whoami") {
        expect(r.status).toBe(200);
        expect(r.json).toEqual({
          kind: "user",
          user: "octo-dev",
          repo_connected: false,
          protocol: PROTOCOL_VERSION,
        });
      } else {
        expect(r.status, name).toBe(400);
        expect(ErrorSchema.parse(r.json).error).toBe("invalid");
      }
    }
  });

  it("answers 403 to another organization, and to a CI token for another repo or on a user route", async () => {
    for (const [name, def, params] of concrete) {
      const r = await call(def, params, { token: USER, org: "other" });
      expect(r.status, name).toBe(403);
    }
    expect(
      (await begin({ kind: "change_set", counts: { nodes: 0, radius: 0 } }, "main", asUser())).status,
    ).toBe(403);
    expect((await call(ROUTES.beginUpload, { repo: "other/repo" }, { body: {} })).status).toBe(403);
    expect((await call(ROUTES.putDescriptions, {}, { body: { repo: REPO, descriptions: [] } })).status).toBe(
      403,
    );
    expect((await call(ROUTES.pull, {}, {}, "?repo=other%2Frepo")).status).toBe(403);
  });

  it("ignores X-CodePlumb-Org for a CI token", async () => {
    expect((await call(ROUTES.whoami, {}, { org: "anything" })).status).toBe(200);
  });

  it("CloseRequestSchema rejects merged without head_sha and the route answers 400", async () => {
    expect(CloseRequestSchema.safeParse({ merged: false }).success).toBe(true);
    expect(CloseRequestSchema.safeParse({ merged: true }).success).toBe(false);
    const r = await call(
      ROUTES.closeChangeSet,
      { repo: REPO, id: changeSetIdForPr(REPO, 1) },
      { body: { merged: true } },
    );
    expect(r.status).toBe(400);
    expect(ErrorSchema.parse(r.json).error).toBe("invalid");
    const ok = await call(
      ROUTES.closeChangeSet,
      { repo: REPO, id: changeSetIdForPr(REPO, 1) },
      { body: { merged: false } },
    );
    expect(ok.status).toBe(200);
  });

  it("answers 400 when a PUT body id differs from the path id", async () => {
    for (const [route, item] of [
      [ROUTES.putGroup, group],
      [ROUTES.putView, view],
    ] as const) {
      const r = await call(route, { repo: REPO, id: "other" }, asUser({ body: item }));
      expect(r.status).toBe(400);
      expect(ErrorSchema.parse(r.json).error).toBe("invalid");
    }
  });

  it("answers 413 too_large when a group or view is over the item size", async () => {
    // Valid by the schema (50 selectors of 20 ids each) and still over 32 KB serialized.
    const selectors = Array.from({ length: 50 }, () => ({
      type: "ids" as const,
      ids: Array.from({ length: 20 }, () => `sym:${"a".repeat(32)}:src/a.ts#f`),
    }));
    for (const [route, item] of [
      [ROUTES.putGroup, { ...group, selectors }],
      [ROUTES.putView, { ...view, spec: { ...view.spec, hidden: selectors } }],
    ] as const) {
      expect(Buffer.byteLength(JSON.stringify(item))).toBeGreaterThan(PROTOCOL_LIMITS.item_bytes);
      const r = await call(route, { repo: REPO, id: item.id }, asUser({ body: item }));
      expect(r.status).toBe(413);
      expect(ErrorSchema.parse(r.json).error).toBe("too_large");
    }
  });

  it("answers 400 to an invalid body, an extra key and a body that is not JSON", async () => {
    const bad = await call(
      ROUTES.putDescriptions,
      {},
      asUser({ body: { repo: REPO, descriptions: [{ ...description(), behavior: "x".repeat(401) }] } }),
    );
    expect(bad.status).toBe(400);
    const extra = await call(
      ROUTES.putGroup,
      { repo: REPO, id: group.id },
      asUser({ body: { ...group, extra: 1 } }),
    );
    expect(extra.status).toBe(400);
    const notJson = await call(
      ROUTES.putGroup,
      { repo: REPO, id: group.id },
      asUser({ raw: new TextEncoder().encode("{"), headers: { "content-type": "application/json" } }),
    );
    expect(notJson.status).toBe(400);
  });

  it("accepts a gzip JSON body", async () => {
    const r = await call(
      ROUTES.putView,
      { repo: REPO, id: view.id },
      asUser({ raw: gzipSync(JSON.stringify(view)), headers: { "content-encoding": "gzip" } }),
    );
    expect(r.status).toBe(200);
  });

  it("limits groups per repo with 409 conflict, and a member cannot delete a group", async () => {
    for (let i = 0; i < 100; i++) {
      expect(
        (
          await call(
            ROUTES.putGroup,
            { repo: REPO, id: `g${i}` },
            asUser({ body: { ...group, id: `g${i}` } }),
          )
        ).status,
      ).toBe(200);
    }
    expect(
      (await call(ROUTES.putGroup, { repo: REPO, id: "g100" }, asUser({ body: { ...group, id: "g100" } })))
        .status,
    ).toBe(409);
    expect(
      (await call(ROUTES.putGroup, { repo: REPO, id: "g0" }, asUser({ body: group, ...{} }))).status,
    ).toBe(400);
    for (let i = 0; i < 100; i++) {
      await call(ROUTES.putView, { repo: REPO, id: `v${i}` }, asUser({ body: { ...view, id: `v${i}` } }));
    }
    const fullViews = await call(
      ROUTES.putView,
      { repo: REPO, id: "v100" },
      asUser({ body: { ...view, id: "v100" } }),
    );
    expect(fullViews.status).toBe(409);
    expect(ErrorSchema.parse(fullViews.json).error).toBe("conflict");
    expect(
      (await call(ROUTES.putView, { repo: REPO, id: "v0" }, asUser({ body: { ...view, id: "v0" } }))).status,
    ).toBe(200);
    await server.close();
    await start({ role: "member" });
    expect((await call(ROUTES.deleteGroup, { repo: REPO, id: "g0" }, asUser())).status).toBe(403);
  });

  it("keeps the first description unless a model one replaces a fallback one", async () => {
    const post = (d: ReturnType<typeof description>) =>
      call(ROUTES.putDescriptions, {}, asUser({ body: { repo: REPO, descriptions: [d] } }));
    const fallback = { ...description(), provenance: "fallback" as const, model: null };
    expect((await post(fallback)).json).toEqual({ stored: 1 });
    expect((await post(fallback)).json).toEqual({ stored: 0 });
    expect((await post(description())).json).toEqual({ stored: 1 });
    expect((await post({ ...description(), behavior: "other" })).json).toEqual({ stored: 0 });
    expect(server.state.descriptions.get(description().content_key)?.provenance).toBe("model");
  });
});

describe("description lookup", () => {
  const lookup = (keys: string[], c: Call = asUser()) =>
    call(ROUTES.lookupDescriptions, {}, { ...c, body: { repo: REPO, content_keys: keys } });
  const other = description(`${"b".repeat(32)}:p1`);

  it("returns the stored descriptions for the keys asked and leaves the others out", async () => {
    server.state.descriptions.set(description().content_key, description());
    server.state.descriptions.set(other.content_key, other);
    const r = await lookup([description().content_key, `${"c".repeat(32)}:p1`]);
    expect(r.status).toBe(200);
    expect(ROUTES.lookupDescriptions.response.parse(r.json)).toEqual({ descriptions: [description()] });
    expect((await lookup([`${"c".repeat(32)}:p1`])).json).toEqual({ descriptions: [] });
  });

  it("returns what POST /v1/descriptions stored", async () => {
    await call(ROUTES.putDescriptions, {}, asUser({ body: { repo: REPO, descriptions: [other] } }));
    expect((await lookup([other.content_key])).json).toEqual({ descriptions: [other] });
  });

  it("is strict about the request: no keys, over 500 keys, a bad key and an unknown field are 400", async () => {
    for (const keys of [
      [],
      Array.from({ length: 501 }, (_, i) => `${i.toString(16).padStart(32, "0")}:p1`),
      ["x"],
    ]) {
      expect((await lookup(keys)).status).toBe(400);
    }
    const extra = await call(
      ROUTES.lookupDescriptions,
      {},
      asUser({ body: { repo: REPO, content_keys: [other.content_key], source: "x" } }),
    );
    expect(extra.status).toBe(400);
  });

  it("is for a signed-in user: a CI token gets 403 and another organization gets 403", async () => {
    expect((await lookup([other.content_key], { body: undefined })).status).toBe(403);
    expect((await lookup([other.content_key], asUser({ org: "other" }))).status).toBe(403);
  });

  it("answers 404 when the server speaks only version 1, and the client sends version 1 to it", async () => {
    await server.close();
    await start({ protocolMax: 1 });
    const r = await lookup([other.content_key], asUser({ protocol: "1" }));
    expect(r.status).toBe(404);
    expect(ErrorSchema.parse(r.json).error).toBe("not_found");
    expect(r.res.headers.get(HEADER_PROTOCOL_MAX)).toBe("1");
  });
});

describe("uploads in parts", () => {
  it("accepts gzipped parts, readable from state, and supersedes an older upload of the same target", async () => {
    const first = await begin({ kind: "main", sha: SHA, counts: countsOf(snapshot()) });
    const firstId = (first.json as { upload_id: string }).upload_id;
    expect(first.json).toMatchObject({ part_max_records: 2000, part_max_bytes: 1048576, max_parts: 1000 });
    const secondId = await uploadMain();
    expect((await status(firstId)).status).toBe("superseded");
    const part = splitIntoParts(mainSnapshotRecords(snapshot()), LIMITS)[0] as Uint8Array;
    const late = await putPart(firstId, 1, 1, part);
    expect(late.status).toBe(409);
    expect(ErrorSchema.parse(late.json).error).toBe("conflict");
    expect(await status(secondId)).toMatchObject({ status: "done" });
    const stored = server.state.uploads.get(secondId);
    expect(stored?.parts.get(1)).toEqual(decodePart(part));
  });

  it("answers queued, then loading, before the last part", async () => {
    const snap = snapshot();
    const started = await begin({ kind: "main", sha: SHA, counts: countsOf(snap) });
    const id = (started.json as { upload_id: string }).upload_id;
    expect(await status(id)).toEqual({
      status: "queued",
      parts: { total: 0, received: 0, done: 0, failed: 0 },
    });
    const parts = splitIntoParts(mainSnapshotRecords(snap), {
      part_max_records: 2,
      part_max_bytes: 1_048_576,
    });
    expect(parts.length).toBeGreaterThan(1);
    await putPart(id, 2, parts.length, parts[1] as Uint8Array);
    expect(await status(id)).toMatchObject({
      status: "loading",
      parts: { total: parts.length, received: 1 },
    });
    // a resend of a recorded part changes nothing and answers 200
    expect((await putPart(id, 2, parts.length, parts[1] as Uint8Array)).status).toBe(200);
  });

  it("rejects a part with an unknown key, such as a signature, with 400", async () => {
    const snap = snapshot();
    const started = await begin({ kind: "main", sha: SHA, counts: countsOf(snap) });
    const id = (started.json as { upload_id: string }).upload_id;
    const records = mainSnapshotRecords(snap).map((r) =>
      r.t === "s" ? { ...r, signature: "function slugify(title) {" } : r,
    );
    // `splitIntoParts` refuses such a record (see guard.test.ts), so the server is shown a part made by hand
    const part = new Uint8Array(gzipSync(records.map((r) => `${JSON.stringify(r)}\n`).join("")));
    const r = await putPart(id, 1, 1, part);
    expect(r.status).toBe(400);
    expect(ErrorSchema.parse(r.json).error).toBe("invalid");
    expect((await status(id)).parts.received).toBe(0);
    // so does a snapshot that begins with one
    const begun = await call(
      ROUTES.beginUpload,
      { repo: REPO },
      {
        body: { kind: "main", sha: SHA, counts: countsOf(snap), signature: "x" },
        headers: { [HEADER_TARGET]: "main" },
      },
    );
    expect(begun.status).toBe(400);
    expect(ErrorSchema.parse(begun.json).error).toBe("invalid");
  });

  it("rejects a body that is not gzip and a part without Content-Encoding", async () => {
    const started = await begin({ kind: "main", sha: SHA, counts: countsOf(snapshot()) });
    const id = (started.json as { upload_id: string }).upload_id;
    expect((await putPart(id, 1, 1, new TextEncoder().encode("not gzip"))).status).toBe(400);
    const r = await call(
      ROUTES.putPart,
      { id, n: 1 },
      { raw: gzipSync("{}"), headers: { [HEADER_PART_COUNT]: "1" } },
    );
    expect(r.status).toBe(400);
  });

  it("checks X-CodePlumb-Part-Count and the part number", async () => {
    const snap = snapshot();
    const started = await begin({ kind: "main", sha: SHA, counts: countsOf(snap) });
    const id = (started.json as { upload_id: string }).upload_id;
    const parts = splitIntoParts(mainSnapshotRecords(snap), {
      part_max_records: 2,
      part_max_bytes: 1_048_576,
    });
    const part = parts[0] as Uint8Array;
    expect(
      (await call(ROUTES.putPart, { id, n: 1 }, { raw: part, headers: { "content-encoding": "gzip" } }))
        .status,
    ).toBe(400);
    expect((await putPart(id, 1, 0, part)).status).toBe(400);
    expect((await putPart(id, 1, 1001, part)).status).toBe(400);
    expect((await putPart(id, 3, 2, part)).status).toBe(400);
    expect((await putPart(id, 1, parts.length, part)).status).toBe(202);
    expect((await putPart(id, 2, parts.length + 1, part)).status).toBe(400);
    expect((await call(ROUTES.putPart, { id: "ffffffffffffffffffffffff", n: 1 }, { raw: part })).status).toBe(
      404,
    );
  });

  it("answers 413 for a part over the byte limit", async () => {
    await server.close();
    await start({ limits: { part_max_bytes: 100 } });
    const started = await begin({ kind: "main", sha: SHA, counts: countsOf(snapshot()) });
    const id = (started.json as { upload_id: string }).upload_id;
    const big = new Uint8Array(gzipSync(Buffer.alloc(100_000, "x").toString()));
    const r = await putPart(id, 1, 1, new Uint8Array(Buffer.concat([big, Buffer.alloc(200)])));
    expect(r.status).toBe(413);
    expect(ErrorSchema.parse(r.json).error).toBe("too_large");
  });

  it("fails an upload whose counts differ from what its parts held", async () => {
    const snap = snapshot();
    const started = await begin({ kind: "main", sha: SHA, counts: { ...countsOf(snap), symbols: 5 } });
    const id = (started.json as { upload_id: string }).upload_id;
    const [part] = splitIntoParts(mainSnapshotRecords(snap), LIMITS);
    await putPart(id, 1, 1, part as Uint8Array);
    expect(await status(id)).toMatchObject({ status: "failed", error: "counts differ" });
    expect(server.state.snapshots.size).toBe(0);
    expect((await putPart(id, 1, 1, part as Uint8Array)).status).toBe(409);
  });

  it("answers 409 budget for a main part but not for a change set part", async () => {
    await server.close();
    await start({ budgetExhausted: true });
    const started = await begin({ kind: "main", sha: SHA, counts: countsOf(snapshot()) });
    const id = (started.json as { upload_id: string }).upload_id;
    const [part] = splitIntoParts(mainSnapshotRecords(snapshot()), LIMITS);
    const refused = await putPart(id, 1, 1, part as Uint8Array);
    expect(refused.status).toBe(409);
    expect(ErrorSchema.parse(refused.json).error).toBe("budget");
    const cs = changeSet();
    const csStart = await begin({ kind: "change_set", counts: { nodes: 2, radius: 2 } }, cs.id);
    const csId = (csStart.json as { upload_id: string }).upload_id;
    const [csPart] = splitIntoParts(changeSetRecords(cs), LIMITS);
    expect((await putPart(csId, 1, 1, csPart as Uint8Array)).status).toBe(202);
  });

  it("decodes the target header once and checks the c record against it", async () => {
    const cs = changeSet();
    const branch = changeSetIdForBranch(REPO, "feat/100%41 日本語");
    const branchSet = {
      ...cs,
      id: branch,
      source: "branch" as const,
      ref: "feat/100%41 日本語",
      head_ref: "feat/100%41 日本語",
      pr: undefined,
    };
    const { pr: _pr, ...noPr } = branchSet;
    const started = await begin({ kind: "change_set", counts: { nodes: 2, radius: 2 } }, branch);
    expect(started.status).toBe(202);
    const id = (started.json as { upload_id: string }).upload_id;
    expect(server.state.uploads.get(id)?.target).toBe(branch);
    const [good] = splitIntoParts(changeSetRecords(noPr), LIMITS);
    expect((await putPart(id, 1, 1, good as Uint8Array)).status).toBe(202);
    expect((await status(id)).status).toBe("done");
    expect(server.state.changeSets.get(branch)?.head_ref).toBe("feat/100%41 日本語");

    const other = await begin(
      { kind: "change_set", counts: { nodes: 2, radius: 2 } },
      changeSetIdForPr(REPO, 99),
    );
    const otherId = (other.json as { upload_id: string }).upload_id;
    const [wrong] = splitIntoParts(changeSetRecords(cs), LIMITS);
    const mismatch = await putPart(otherId, 1, 1, wrong as Uint8Array);
    expect(mismatch.status).toBe(400);
    expect((mismatch.json as { message: string }).message).toContain("target mismatch");
  });

  it("refuses a record of the other kind of upload", async () => {
    const main = await begin({ kind: "main", sha: SHA, counts: countsOf(snapshot()) });
    const mainId = (main.json as { upload_id: string }).upload_id;
    const [csPart] = splitIntoParts(changeSetRecords(changeSet()), LIMITS);
    const a = await putPart(mainId, 1, 1, csPart as Uint8Array);
    expect(a.status).toBe(400);
    expect(ErrorSchema.parse(a.json).error).toBe("invalid");

    const cs = changeSet();
    const started = await begin({ kind: "change_set", counts: { nodes: 2, radius: 2 } }, cs.id);
    const csId = (started.json as { upload_id: string }).upload_id;
    const records = [...changeSetRecords(cs), ...mainSnapshotRecords(snapshot())];
    const [mixed] = splitIntoParts(records, LIMITS);
    const b = await putPart(csId, 1, 1, mixed as Uint8Array);
    expect(b.status).toBe(400);
    expect(ErrorSchema.parse(b.json).error).toBe("invalid");
    expect((await status(csId)).parts.received).toBe(0);
  });

  it("checks the target header at begin", async () => {
    const snap = countsOf(snapshot());
    expect(
      (await call(ROUTES.beginUpload, { repo: REPO }, { body: { kind: "main", sha: SHA, counts: snap } }))
        .status,
    ).toBe(400);
    expect((await begin({ kind: "main", sha: SHA, counts: snap }, changeSetIdForPr(REPO, 1))).status).toBe(
      400,
    );
    expect((await begin({ kind: "change_set", counts: { nodes: 0, radius: 0 } }, "main")).status).toBe(400);
    expect(
      (
        await begin(
          { kind: "change_set", counts: { nodes: 0, radius: 0 } },
          changeSetIdForPr("other/repo", 1),
        )
      ).status,
    ).toBe(400);
    const bad = await call(
      ROUTES.beginUpload,
      { repo: REPO },
      { body: { kind: "main", sha: SHA, counts: snap }, headers: { [HEADER_TARGET]: "%E0%A4%A" } },
    );
    expect(bad.status).toBe(400);
  });
});

describe("pull", () => {
  it("pages by pageSize, with views and groups on the first page only", async () => {
    await server.close();
    await start({ pageSize: 2 });
    for (let n = 1; n <= 3; n++) {
      const cs = changeSet(n);
      server.state.changeSets.set(cs.id, { ...cs, updated_at: `2026-11-20T09:4${n}:00.000Z` });
    }
    server.state.views.set(REPO, new Map([[view.id, view]]));
    const q = `?repo=${encodeURIComponent(REPO)}`;
    const first = (await call(ROUTES.pull, {}, {}, q)).json as {
      change_sets: { pr: number }[];
      team_views: unknown[];
      next_cursor?: string;
    };
    expect(first.change_sets.map((c) => c.pr)).toEqual([3, 2]);
    expect(first.team_views).toHaveLength(1);
    expect(first.next_cursor).toBeDefined();
    const second = (await call(ROUTES.pull, {}, {}, `${q}&cursor=${first.next_cursor}`)).json as typeof first;
    expect(second.change_sets.map((c) => c.pr)).toEqual([1]);
    expect(second.team_views).toEqual([]);
    expect(second.next_cursor).toBeUndefined();
    expect((await call(ROUTES.pull)).status).toBe(400);
  });
});

describe("pull settings", () => {
  const q = `?repo=${encodeURIComponent(REPO)}`;
  const modeOf = async (): Promise<unknown> =>
    ((await call(ROUTES.pull, {}, {}, q)).json as { settings: { boundary_mode?: string } }).settings
      .boundary_mode;

  it("reports warn until a mode is set for the repo, then the mode, per repo", async () => {
    expect(await modeOf()).toBe("warn");
    server.state.setBoundaryMode(REPO, "check");
    expect(await modeOf()).toBe("check");
    server.state.setBoundaryMode("other/repo", "warn");
    expect(await modeOf()).toBe("check");
    server.state.setBoundaryMode(REPO, "warn");
    expect(await modeOf()).toBe("warn");
  });

  it("changes the ETag when the mode changes", async () => {
    const etagNow = async (): Promise<string | null> =>
      (await call(ROUTES.pull, {}, {}, q)).res.headers.get("etag");
    const before = await etagNow();
    server.state.setBoundaryMode(REPO, "check");
    expect(await etagNow()).not.toBe(before);
  });

  it("answers every pull with the status of the pullStatus option", async () => {
    await server.close();
    await start({ pullStatus: 500 });
    expect((await call(ROUTES.pull, {}, {}, q)).status).toBe(500);
  });

  it("puts the features option into the settings of the pull, and nothing without it", async () => {
    const settings = async (): Promise<unknown> =>
      ((await call(ROUTES.pull, {}, {}, q)).json as { settings: unknown }).settings;
    expect(await settings()).toEqual({ boundary_mode: "warn" });
    await server.close();
    await start({ features: [] });
    expect(await settings()).toEqual({ boundary_mode: "warn", features: [] });
  });
});

describe("pull ETag and 304", () => {
  const q = `?repo=${encodeURIComponent(REPO)}`;
  const conditional = (etag: string | null, extra = ""): Promise<Response> =>
    fetch(`${server.url}/v1/pull${q}${extra}`, {
      headers: {
        authorization: `Bearer ${CI}`,
        [HEADER_PROTOCOL]: "1",
        ...(etag === null ? {} : { "if-none-match": etag }),
      },
    });

  it("answers 304 with no body when If-None-Match equals the ETag, and 200 when it does not", async () => {
    server.state.changeSets.set(changeSet(1).id, changeSet(1));
    const first = await call(ROUTES.pull, {}, {}, q);
    const etag = first.res.headers.get("etag") as string;
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    const same = await conditional(etag);
    expect(same.status).toBe(304);
    expect(await same.text()).toBe("");
    expect(same.headers.get("etag")).toBe(etag);

    expect((await conditional('"other"')).status).toBe(200);
    expect((await conditional(null)).status).toBe(200);
  });

  it("does not depend on pulled_at: two pulls of the same data carry the same ETag", async () => {
    server.state.changeSets.set(changeSet(1).id, changeSet(1));
    const a = (await call(ROUTES.pull, {}, {}, q)).res.headers.get("etag");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const b = (await call(ROUTES.pull, {}, {}, q)).res.headers.get("etag");
    expect(a).toBe(b);
  });

  it("changes when a change set is updated, or a view or a group changes, and not for a title alone", async () => {
    const etagNow = async (): Promise<string | null> =>
      (await call(ROUTES.pull, {}, {}, q)).res.headers.get("etag");
    server.state.changeSets.set(changeSet(1).id, changeSet(1));
    const base = await etagNow();
    server.state.changeSets.set(changeSet(1).id, { ...changeSet(1), updated_at: "2026-11-21T10:00:00.000Z" });
    const retitled = await etagNow();
    server.state.changeSets.set(changeSet(1).id, {
      ...changeSet(1),
      updated_at: "2026-11-21T10:00:00.000Z",
      title: "Same update time, other title",
    });
    expect(await etagNow()).toBe(retitled);
    server.state.views.set(REPO, new Map([[view.id, view]]));
    const withView = await etagNow();
    server.state.groups.set(REPO, new Map([[group.id, group]]));
    const withGroup = await etagNow();
    expect(new Set([base, retitled, withView, withGroup]).size).toBe(4);
  });

  it("sends the same ETag on every page and answers 304 only to a request without a cursor", async () => {
    await server.close();
    await start({ pageSize: 1 });
    for (const n of [1, 2]) server.state.changeSets.set(changeSet(n).id, changeSet(n));
    const first = await call(ROUTES.pull, {}, {}, q);
    const etag = first.res.headers.get("etag") as string;
    const cursor = (first.json as { next_cursor: string }).next_cursor;
    const second = await call(ROUTES.pull, {}, {}, `${q}&cursor=${cursor}`);
    expect(second.res.headers.get("etag")).toBe(etag);
    expect((await conditional(etag)).status).toBe(304);
    expect((await conditional(etag, `&cursor=${cursor}`)).status).toBe(200);
  });

  it("waits pullDelayMs before answering a pull and not before other routes", async () => {
    await server.close();
    await start({ pullDelayMs: 150 });
    const t0 = Date.now();
    await call(ROUTES.whoami);
    expect(Date.now() - t0).toBeLessThan(120);
    const t1 = Date.now();
    await call(ROUTES.pull, {}, {}, q);
    expect(Date.now() - t1).toBeGreaterThanOrEqual(140);
  });
});

describe("device sign-in", () => {
  it("leaves verification_uri_complete out when asked to", async () => {
    const plain = await startFakeServer({ omitVerificationUriComplete: true });
    try {
      const res = await fetch(`${plain.url}/api/auth/device/code`, {
        method: "POST",
        body: JSON.stringify({ client_id: "codeplumb-cli" }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.verification_uri).toBe("http://127.0.0.1/device");
      expect(body).not.toHaveProperty("verification_uri_complete");
    } finally {
      await plain.close();
    }
  });

  it("issues a code, answers pending until approved, then gives a user token that works", async () => {
    const codeRes = await fetch(`${server.url}/api/auth/device/code`, {
      method: "POST",
      body: JSON.stringify({ client_id: "codeplumb-cli" }),
    });
    const code = (await codeRes.json()) as {
      device_code: string;
      user_code: string;
      expires_in: number;
      interval: number;
    };
    expect(code).toMatchObject({ expires_in: 900, interval: 5 });
    const poll = () =>
      fetch(`${server.url}/api/auth/device/token`, {
        method: "POST",
        body: JSON.stringify({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: code.device_code,
          client_id: "codeplumb-cli",
        }),
      });
    const pending = await poll();
    expect(pending.status).toBe(400);
    expect(await pending.json()).toEqual({ error: "authorization_pending" });
    expect(server.state.approveDevice(code.user_code)).toBe(true);
    expect(server.state.approveDevice("NOPE")).toBe(false);
    const ok = await poll();
    const token = (await ok.json()) as { access_token: string; token_type: string };
    expect(token.token_type).toBe("Bearer");
    expect((await call(ROUTES.whoami, {}, { token: token.access_token })).json).toMatchObject({
      kind: "user",
    });
  });
});

describe("splitIntoParts", () => {
  const records = (n: number): PartRecord[] =>
    Array.from({ length: n }, (_, i) => ({
      t: "n" as const,
      id: `sym:${REPO}:a.ts#f${String(i).padStart(4, "0")}`,
    }));

  it("cuts by records", () => {
    const parts = splitIntoParts(records(7), { part_max_records: 3, part_max_bytes: 1_048_576 });
    expect(parts.map((p) => decodePart(p).length)).toEqual([3, 3, 1]);
    expect(parts.flatMap((p) => decodePart(p))).toEqual(records(7));
  });

  it("cuts by decompressed bytes, counting each line and its newline", () => {
    const line = `${JSON.stringify(records(1)[0])}\n`.length;
    const parts = splitIntoParts(records(7), { part_max_records: 1000, part_max_bytes: line * 2 + 1 });
    expect(parts.map((p) => decodePart(p).length)).toEqual([2, 2, 2, 1]);
  });

  it("halves a part whose gzip is over the limit", () => {
    // random-looking ids do not compress, so a part of 40 of them is over 1,200 bytes gzipped but under 8,000 raw
    const noisy: PartRecord[] = Array.from({ length: 40 }, (_, i) => ({
      t: "n" as const,
      id: `n${i}-${Buffer.from(Array.from({ length: 24 }, (_, j) => (i * 31 + j * 17 + i * j * 7) % 256)).toString("hex")}`,
    }));
    const limits = { part_max_records: 1000, part_max_bytes: 1200 };
    const parts = splitIntoParts(noisy, limits);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(limits.part_max_bytes);
    expect(parts.flatMap((p) => decodePart(p))).toEqual(noisy);
  });

  it("is deterministic, and gives no parts for no records", () => {
    const limits = { part_max_records: 3, part_max_bytes: 1_048_576 };
    const a = splitIntoParts(records(5), limits);
    const b = splitIntoParts(records(5), limits);
    expect(a.map((p) => Buffer.from(p).toString("hex"))).toEqual(
      b.map((p) => Buffer.from(p).toString("hex")),
    );
    expect(splitIntoParts([], limits)).toEqual([]);
  });

  it("throws, naming the record, when one record cannot fit an empty part", () => {
    expect(() => splitIntoParts(records(2), { part_max_records: 10, part_max_bytes: 20 })).toThrow(
      /sym:fixture\/pnpm-turbo:a\.ts#f0000/,
    );
  });

  it("decodePart refuses a record that is not valid and a body over the byte limit", () => {
    expect(() => decodePart(new Uint8Array(gzipSync('{"t":"n","id":"a","extra":1}\n')))).toThrow(/record 1/);
    expect(() => decodePart(new Uint8Array(gzipSync("x".repeat(1000))), 10)).toThrow();
  });

  it("orders main records by section and id", () => {
    const snap = snapshot();
    const second = { ...(snap.files[0] as MainSnapshot["files"][number]), id: `file:${REPO}:a.ts` };
    const out = mainSnapshotRecords({
      ...snap,
      files: [snap.files[0] as MainSnapshot["files"][number], second],
    });
    expect(out.map((r) => r.t).join("")).toBe("wffsea");
    expect((out[1] as { id: string }).id).toBe(second.id);
  });
});

describe("session change sets", () => {
  const SESSION = changeSetIdForSession(REPO, "3fa91c20b7de");
  const sessionSet = () => {
    const { pr: _pr, title: _title, ...rest } = changeSet();
    return {
      ...rest,
      id: SESSION,
      source: "session" as const,
      state: "in_progress" as const,
      ref: "3fa91c20b7de",
      head_ref: "feat/slug-cache",
    };
  };
  const start = (owner = "octo-dev"): UploadStart => ({
    kind: "change_set",
    counts: { nodes: sessionSet().nodes.length, radius: sessionSet().radius.length },
    source: "session",
    owner,
  });

  it("takes a session change set from a user token: begin, parts, status, then close", async () => {
    const cs = sessionSet();
    const started = await begin(start(), SESSION, asUser());
    expect(started.status).toBe(202);
    const id = (started.json as { upload_id: string }).upload_id;
    const parts = splitIntoParts(changeSetRecords(cs), LIMITS);
    for (const [i, part] of parts.entries()) {
      expect((await putPart(id, i + 1, parts.length, part, asUser())).status).toBe(202);
    }
    const done = await call(ROUTES.uploadStatus, { id }, asUser());
    expect(done.json).toMatchObject({ status: "done" });
    expect(server.state.changeSets.get(SESSION)).toEqual(cs);
    const closed = await call(
      ROUTES.closeChangeSet,
      { repo: REPO, id: SESSION },
      asUser({ body: { merged: false } }),
    );
    expect(closed.json).toEqual({ closed: true });
    expect(server.state.changeSets.has(SESSION)).toBe(false);
  });

  it("returns a session change set in a pull only to a client that sends version 3 or higher", async () => {
    server.state.changeSets.set(SESSION, sessionSet());
    server.state.changeSets.set(changeSet(1).id, changeSet(1));
    const pull = async (protocol: string) =>
      (await call(ROUTES.pull, {}, { protocol }, `?repo=${encodeURIComponent(REPO)}`)).json as {
        change_sets: { id: string }[];
      };
    expect((await pull("2")).change_sets.map((c) => c.id)).toEqual([changeSet(1).id]);
    expect((await pull("1")).change_sets.map((c) => c.id)).toEqual([changeSet(1).id]);
    expect((await pull("3")).change_sets.map((c) => c.id).sort()).toEqual([changeSet(1).id, SESSION].sort());
  });

  it("answers 403 to a user token for anything but a session change set, and to a CI token for one", async () => {
    expect((await begin(start(), SESSION)).status).toBe(403); // CI token
    expect((await begin(start("someone-else"), SESSION, asUser())).status).toBe(403); // not the signed-in user
    expect(
      (await begin({ kind: "change_set", counts: { nodes: 0, radius: 0 } }, SESSION, asUser())).status,
    ).toBe(403); // no source or owner
    expect((await begin(start(), changeSetIdForBranch(REPO, "feat/x"), asUser())).status).toBe(403);
    expect(
      (await begin({ kind: "main", sha: SHA, counts: countsOf(snapshot()) }, "main", asUser())).status,
    ).toBe(403);
    const closed = await call(
      ROUTES.closeChangeSet,
      { repo: REPO, id: changeSetIdForPr(REPO, 1) },
      asUser({ body: { merged: false } }),
    );
    expect(closed.status).toBe(403);
  });
});

describe("collisions in a change set upload", () => {
  const cs = changeSet(12);
  const other = (n: number) => changeSetIdForPr(REPO, n);
  const collision = (n: number, over: Record<string, unknown> = {}) => ({
    a: cs.id,
    b: other(n),
    tier: "direct" as const,
    nodes: [`sym:${REPO}:src/a.ts#f${n}`],
    nodes_total: 1,
    ...over,
  });
  const list = [collision(20), collision(21, { own: true, land_first: cs.id, land_first_reason: "older" })];

  async function send(
    collisions: { list: ReturnType<typeof collision>[]; total: number } | undefined,
    counts: { collisions?: number } = {},
    c: Call = {},
  ) {
    const records = changeSetRecords(cs, collisions);
    const started = await begin(
      {
        kind: "change_set",
        counts: {
          nodes: cs.nodes.length,
          radius: cs.radius.length,
          ...(collisions === undefined ? {} : { collisions: Math.min(collisions.list.length, 50) }),
          ...counts,
        },
      },
      cs.id,
      c,
    );
    if (started.status !== 202) return { started, id: "", parts: [] as Uint8Array[], putStatus: 0 };
    const id = (started.json as { upload_id: string }).upload_id;
    const parts = splitIntoParts(records, LIMITS);
    let putStatus = 202;
    for (const [i, part] of parts.entries())
      putStatus = (await putPart(id, i + 1, parts.length, part, c)).status;
    return { started, id, parts, putStatus };
  }

  it("stores the k records and collisions_total of the last upload, and the change set without them", async () => {
    const sent = await send({ list, total: 2 });
    expect(sent.putStatus).toBe(202);
    expect((await status(sent.id)).status).toBe("done");
    expect(server.state.changeSets.get(cs.id)).toEqual(cs);
    expect(server.state.collisions.get(cs.id)).toEqual({ records: list, total: 2 });
    // the last upload wins, including an empty list
    const empty = await send({ list: [], total: 0 });
    expect((await status(empty.id)).status).toBe("done");
    expect(server.state.collisions.get(cs.id)).toEqual({ records: [], total: 0 });
  });

  it("keeps the earlier collisions when an upload says nothing about them (unknown is not none)", async () => {
    await status((await send({ list, total: 2 })).id);
    const plain = await send(undefined);
    expect((await status(plain.id)).status).toBe("done");
    expect(server.state.collisions.get(cs.id)).toEqual({ records: list, total: 2 });
  });

  it("carries the full count beside the highest 50", async () => {
    const many = Array.from({ length: 60 }, (_, i) => collision(100 + i));
    const sent = await send({ list: many, total: 60 });
    expect((await status(sent.id)).status).toBe("done");
    const stored = server.state.collisions.get(cs.id);
    expect(stored?.records).toHaveLength(50);
    expect(stored?.total).toBe(60);
  });

  it("fails an upload whose counts.collisions differs from its k records, or whose collision names other change sets", async () => {
    const wrong = await send({ list, total: 2 }, { collisions: 1 });
    expect((await status(wrong.id)).error).toBe("counts differ");
    const stranger = await send({ list: [collision(20, { a: other(1), b: other(2) })], total: 1 });
    expect((await status(stranger.id)).status).toBe("failed");
  });

  it("fails an upload that has counts.collisions but no collisions_total on the c record", async () => {
    const started = await begin(
      { kind: "change_set", counts: { nodes: cs.nodes.length, radius: cs.radius.length, collisions: 0 } },
      cs.id,
    );
    const id = (started.json as { upload_id: string }).upload_id;
    // the records of an upload with no collision list: no collisions_total, and no k record
    const parts = splitIntoParts(changeSetRecords(cs), LIMITS);
    for (const [i, part] of parts.entries()) await putPart(id, i + 1, parts.length, part);
    const done = await status(id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/collisions_total/);
    expect(server.state.collisions.size).toBe(0);
  });

  it("refuses counts.collisions, k records and collisions_total when it advertises the earlier version", async () => {
    await server.close();
    await start({ protocolMax: 3 });
    const v3: Call = { protocol: "3" };
    const early = await send({ list, total: 2 }, {}, v3);
    expect(early.started.status).toBe(400);
    // the parts alone are refused too: begin without the count, then send them
    const started = await begin(
      { kind: "change_set", counts: { nodes: cs.nodes.length, radius: cs.radius.length } },
      cs.id,
      v3,
    );
    const id = (started.json as { upload_id: string }).upload_id;
    const parts = splitIntoParts(changeSetRecords(cs, { list, total: 2 }), LIMITS);
    expect((await putPart(id, 1, parts.length, parts[0] as Uint8Array, v3)).status).toBe(400);
    const total = splitIntoParts(changeSetRecords(cs, { list: [], total: 0 }), LIMITS);
    expect((await putPart(id, 1, total.length, total[0] as Uint8Array, v3)).status).toBe(400);
    // what an older client sends still works
    const plain = await send(undefined, {}, v3);
    expect(((await call(ROUTES.uploadStatus, { id: plain.id }, v3)).json as { status: string }).status).toBe(
      "done",
    );
    expect(server.state.collisions.size).toBe(0);
  });
});

describe("changeSetRecords with collisions", () => {
  const cs = changeSet(12);
  const k = (n: number) => ({
    a: cs.id,
    b: changeSetIdForPr(REPO, n),
    tier: "direct" as const,
    nodes: [],
    nodes_total: 0,
  });

  it("is what it was without collisions", () => {
    const records = changeSetRecords(cs);
    expect(records.some((r) => r.t === "k")).toBe(false);
    expect(records[0]).not.toHaveProperty("collisions_total");
  });

  it("puts collisions_total on the c record and the k records after the radius, in the order given", () => {
    const records = changeSetRecords(cs, { list: [k(30), k(20)], total: 2 });
    expect(records[0]).toMatchObject({ t: "c", collisions_total: 2 });
    expect(records.slice(-2).map((r) => (r.t === "k" ? r.b : ""))).toEqual([
      changeSetIdForPr(REPO, 30),
      changeSetIdForPr(REPO, 20),
    ]);
    expect(records.filter((r) => r.t === "r").length).toBe(cs.radius.length);
    expect(records.findIndex((r) => r.t === "k")).toBeGreaterThan(records.findLastIndex((r) => r.t === "r"));
  });

  it("cuts to 50 records and never gives a total below the number sent", () => {
    const sixty = Array.from({ length: 60 }, (_, i) => k(100 + i));
    const cut = changeSetRecords(cs, { list: sixty, total: 60 });
    expect(cut.filter((r) => r.t === "k")).toHaveLength(50);
    expect(cut[0]).toMatchObject({ collisions_total: 60 });
    expect(changeSetRecords(cs, { list: sixty, total: 3 })[0]).toMatchObject({ collisions_total: 50 });
  });
});

describe("health in an upload", () => {
  const metrics = {
    functions: 3,
    dup_groups: 0,
    dup_functions: 0,
    dup_rate: 0,
    cross_out: 1,
    cross_in: 1,
    hubs: 0,
    max_fan_in: 2,
    avg_direct_consumers: 0.5,
  };
  const scopes = [
    { kind: "repo" as const, id: REPO, metrics },
    { kind: "workspace" as const, id: `ws:${REPO}:@acme/utils`, metrics },
    { kind: "group" as const, id: "default:packages/utils", metrics },
  ];
  const committedAt = "2026-01-01T00:00:00Z";
  const health = { repo: REPO, sha: SHA, committed_at: committedAt, scopes };
  const delta = {
    dup_added: 1,
    dup_removed: 0,
    crossings_added: 0,
    radius_direct: 2,
    radius_potential: 0,
    radius_reachable: 0,
    areas: ["default:packages/utils"],
  };
  const cs = changeSet(12);

  async function sendMain(
    records: PartRecord[],
    start: Partial<UploadStart> & { counts?: object } = {},
    c: Call = {},
  ) {
    const snap = snapshot();
    const started = await begin(
      {
        kind: "main",
        sha: SHA,
        committed_at: committedAt,
        counts: { ...countsOf(snap), health_scopes: scopes.length },
        ...start,
      } as UploadStart,
      "main",
      c,
    );
    if (started.status !== 202) return { started, id: "" };
    const id = (started.json as { upload_id: string }).upload_id;
    const parts = splitIntoParts(records, LIMITS);
    for (const [i, part] of parts.entries()) await putPart(id, i + 1, parts.length, part, c);
    return { started, id };
  }

  it("keeps the h records as the snapshot's health, with the upload's repo and sha", async () => {
    const sent = await sendMain(mainSnapshotRecords({ ...snapshot(), health }));
    expect((await status(sent.id)).status).toBe("done");
    expect(server.state.snapshots.get(REPO)?.health).toEqual(health);
  });

  it("stores no health for an upload without committed_at, and takes counts.health_scopes of 0", async () => {
    const plain = await begin({ kind: "main", sha: SHA, counts: countsOf(snapshot()) });
    const id = (plain.json as { upload_id: string }).upload_id;
    const parts = splitIntoParts(mainSnapshotRecords(snapshot()), LIMITS);
    for (const [i, part] of parts.entries()) await putPart(id, i + 1, parts.length, part);
    expect((await status(id)).status).toBe("done");
    expect(server.state.snapshots.get(REPO)?.health).toBeUndefined();
    const zero = await sendMain(mainSnapshotRecords(snapshot()), {
      counts: { ...countsOf(snapshot()), health_scopes: 0 },
    });
    expect((await status(zero.id)).status).toBe("done");
    expect(server.state.snapshots.get(REPO)?.health).toEqual({ ...health, scopes: [] });
  });

  it("fails an upload whose h records differ from counts.health_scopes, or that has only one of the pair", async () => {
    const records = mainSnapshotRecords({ ...snapshot(), health });
    const counts = { ...countsOf(snapshot()), health_scopes: 2 };
    expect((await status((await sendMain(records, { counts })).id)).error).toBe("counts differ");
    const noTime = await sendMain(records, { committed_at: undefined });
    expect((await status(noTime.id)).error).toMatch(/go together/);
    expect(server.state.snapshots.size).toBe(0);
  });

  it("fails an upload whose scopes are not sorted by kind, then id", async () => {
    const shuffled = mainSnapshotRecords({ ...snapshot(), health }).reverse();
    // the reverse puts the h records first; they are still sorted wrongly among themselves
    const sent = await sendMain([
      ...shuffled.filter((r) => r.t !== "h"),
      ...shuffled.filter((r) => r.t === "h"),
    ]);
    const done = await status(sent.id);
    expect(done.status).toBe("failed");
  });

  it("stores the d record as the change set's health_delta, and none without one", async () => {
    const started = await begin(
      { kind: "change_set", counts: { nodes: cs.nodes.length, radius: cs.radius.length, health_delta: 1 } },
      cs.id,
    );
    const id = (started.json as { upload_id: string }).upload_id;
    const parts = splitIntoParts(changeSetRecords({ ...cs, health_delta: delta }), LIMITS);
    for (const [i, part] of parts.entries()) await putPart(id, i + 1, parts.length, part);
    expect((await status(id)).status).toBe("done");
    expect(server.state.changeSets.get(cs.id)?.health_delta).toEqual(delta);
    const wrong = await begin(
      { kind: "change_set", counts: { nodes: cs.nodes.length, radius: cs.radius.length } },
      cs.id,
    );
    const wid = (wrong.json as { upload_id: string }).upload_id;
    for (const [i, part] of parts.entries()) await putPart(wid, i + 1, parts.length, part);
    expect((await status(wid)).error).toBe("counts differ");
  });

  it("keeps the two file-size numbers at version 9, and refuses them at version 8 while taking nine keys", async () => {
    const sized = scopes.map((x) => ({ ...x, metrics: { ...metrics, large_files: 2, max_file_lines: 700 } }));
    const withSizes = { ...health, scopes: sized };
    const ok = await sendMain(mainSnapshotRecords({ ...snapshot(), health: withSizes }));
    expect((await status(ok.id)).status).toBe("done");
    expect(server.state.snapshots.get(REPO)?.health).toEqual(withSizes);
    // One key of the pair alone is refused at the new version too.
    const half = scopes.map((x) => ({ ...x, metrics: { ...metrics, large_files: 2 } }));
    const halfSent = await sendMain(
      mainSnapshotRecords({ ...snapshot(), health: { ...health, scopes: half } }),
    );
    expect((await status(halfSent.id)).status).not.toBe("done");
    // Nine keys also parse at the new version.
    const nine = await sendMain(mainSnapshotRecords({ ...snapshot(), health }));
    expect((await status(nine.id)).status).toBe("done");
    expect(server.state.snapshots.get(REPO)?.health).toEqual(health);

    await server.close();
    await start({ protocolMax: 8 });
    const old: Call = { protocol: "8" };
    const refused = await sendMain(mainSnapshotRecords({ ...snapshot(), health: withSizes }), {}, old);
    const part = splitIntoParts(
      mainSnapshotRecords({ ...snapshot(), health: withSizes }),
      LIMITS,
    )[0] as Uint8Array;
    expect((await putPart(refused.id, 1, 1, part, old)).status).toBe(400);
    const accepted = await sendMain(mainSnapshotRecords({ ...snapshot(), health }), {}, old);
    const acceptedStatus = (await call(ROUTES.uploadStatus, { id: accepted.id }, old)).json as {
      status: string;
    };
    expect(acceptedStatus.status).toBe("done");
    expect(server.state.snapshots.get(REPO)?.health).toEqual(health);
  });

  it("refuses committed_at, the counts and the h and d records when it advertises the earlier version", async () => {
    await server.close();
    await start({ protocolMax: 4 });
    const early: Call = { protocol: "4" };
    expect((await sendMain(mainSnapshotRecords({ ...snapshot(), health }), {}, early)).started.status).toBe(
      400,
    );
    const bare = await sendMain(
      mainSnapshotRecords({ ...snapshot(), health }),
      {
        committed_at: undefined,
        counts: countsOf(snapshot()),
      },
      early,
    );
    expect(bare.started.status).toBe(202);
    const part = splitIntoParts(mainSnapshotRecords({ ...snapshot(), health }), LIMITS)[0] as Uint8Array;
    expect((await putPart(bare.id, 1, 1, part, early)).status).toBe(400);
    const deltaStart = await begin(
      { kind: "change_set", counts: { nodes: cs.nodes.length, radius: cs.radius.length, health_delta: 1 } },
      cs.id,
      early,
    );
    expect(deltaStart.status).toBe(400);
    const plain = await begin(
      { kind: "change_set", counts: { nodes: cs.nodes.length, radius: cs.radius.length } },
      cs.id,
      early,
    );
    const pid = (plain.json as { upload_id: string }).upload_id;
    const dpart = splitIntoParts(changeSetRecords({ ...cs, health_delta: delta }), LIMITS)[0] as Uint8Array;
    expect((await putPart(pid, 1, 1, dpart, early)).status).toBe(400);
  });
});
