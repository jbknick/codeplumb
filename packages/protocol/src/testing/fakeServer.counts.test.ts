import { afterEach, describe, expect, it } from "vitest";
import { changeSetIdForPr, encodeTarget } from "../ids.js";
import { changeSetRecords, splitIntoParts } from "../parts.js";
import {
  buildPath,
  FIELD_SINCE,
  HEADER_ORG,
  HEADER_PART_COUNT,
  HEADER_PROTOCOL,
  HEADER_TARGET,
  PROTOCOL_VERSION,
  ROUTES,
} from "../routes.js";
import { ChangeSetSchema, type DriftCounts } from "../schemas.js";
import { type FakeServer, startFakeServer } from "./fakeServer.js";
import { changeSet, REPO } from "./samples.js";

/** One below the protocol version that introduced drift counts (`FIELD_SINCE.drift_counts`): an older server. */
const BELOW_COUNTS = (FIELD_SINCE.drift_counts ?? 1) - 1;

let server: FakeServer;
afterEach(() => server.close());

const LIMITS = { part_max_records: 2000, part_max_bytes: 1_048_576 };
const rows = [{ check: "crossings", group: null, event: "caught", count: 4 }];
const localBody = { month: "2026-12", source: "local", install: "0123456789abcdef", rows };
const ciBody = { month: "2026-12", source: "ci", rows: [{ ...rows[0], event: "blocked" }] };

async function send(body: unknown, token = "fake-user", protocol = PROTOCOL_VERSION) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    [HEADER_PROTOCOL]: String(protocol),
    "content-type": "application/json",
  };
  if (token === "fake-user") headers[HEADER_ORG] = "acme";
  const res = await fetch(`${server.url}${buildPath(ROUTES.sendCounts, { repo: REPO })}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as unknown };
}

describe("fake server: drift counts", () => {
  it("stores a local body as sent, in order", async () => {
    server = await startFakeServer();
    const second = { ...localBody, month: "2026-11" };
    expect((await send(localBody)).status).toBe(200);
    expect((await send(second)).json).toEqual({ saved: true });
    expect(server.state.counts()).toEqual([localBody, second]);
  });

  it("answers 403 to a CI token", async () => {
    server = await startFakeServer();
    const r = await send(localBody, "gct_fake");
    expect(r.status).toBe(403);
    expect(server.state.counts()).toEqual([]);
  });

  it("answers 400 to source ci on the route", async () => {
    server = await startFakeServer();
    const r = await send(ciBody);
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ error: "invalid" });
    expect(server.state.counts()).toEqual([]);
  });

  async function uploadWithQ(protocol = PROTOCOL_VERSION): Promise<string> {
    const cs = { ...changeSet(), drift_counts: ciBody as DriftCounts & { source: "ci" } };
    const headers = { authorization: "Bearer gct_fake", [HEADER_PROTOCOL]: String(protocol) };
    const target = changeSetIdForPr(REPO, 1);
    const begun = await fetch(`${server.url}${buildPath(ROUTES.beginUpload, { repo: REPO })}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", [HEADER_TARGET]: encodeTarget(target) },
      body: JSON.stringify({
        kind: "change_set",
        counts: {
          nodes: cs.nodes.length,
          radius: cs.radius.length,
          ...(protocol <= BELOW_COUNTS ? {} : { drift_counts: 1 }),
        },
      }),
    });
    expect(begun.status).toBe(202);
    const id = ((await begun.json()) as { upload_id: string }).upload_id;
    const parts = splitIntoParts(changeSetRecords(cs), LIMITS);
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
      if (res.status !== 202) return `part ${res.status}`;
    }
    const status = await fetch(`${server.url}${buildPath(ROUTES.uploadStatus, { id })}`, { headers });
    return ((await status.json()) as { status: string }).status;
  }

  it("comes back as the change set's drift_counts", async () => {
    server = await startFakeServer();
    expect(await uploadWithQ()).toBe("done");
    const stored = server.state.changeSets.get(changeSet().id);
    expect(stored?.drift_counts).toEqual(ciBody);
    expect(ChangeSetSchema.safeParse(stored).success).toBe(true);
  });

  it("below the new version the route is 404 and a q part fails", async () => {
    server = await startFakeServer({ protocolMax: BELOW_COUNTS });
    expect((await send(localBody, "fake-user", BELOW_COUNTS)).status).toBe(404);
    expect(await uploadWithQ(BELOW_COUNTS)).toBe("part 400");
    expect(server.state.changeSets.size).toBe(0);
  });
});
