import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { FIELD_SINCE, PROTOCOL_VERSION, supports } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodePlumbConfig } from "../config/index.js";
import { CodePlumbError } from "../errors.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { resetTeamProtocolCache, teamClient } from "./client.js";
import { versionFrom } from "./clientVersion.js";
import { writeCredential } from "./credentials.js";

const USER_TOKEN = "tok-user-9f3a";
const paths = { repo: "acme/storefront" } as CodePlumbPaths;
const configFor = (server: string, org = "acme"): CodePlumbConfig =>
  ({ team: { server, org, upload: { descriptions: true, working: false } } }) as unknown as CodePlumbConfig;

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** The global fetch, remembering each request. */
function recorder(): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: { ...(init?.headers as Record<string, string> | undefined) },
        body: init?.body,
      });
      return fetch(input, init);
    },
  };
}

let fake: FakeServer;
let tmp: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  resetTeamProtocolCache();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-team-client-"));
  env = { CODEPLUMB_CREDENTIALS_FILE: path.join(tmp, "credentials.json") };
  fake = await startFakeServer({ tokens: ["gct_fake", USER_TOKEN] });
});
afterEach(async () => {
  await fake.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function failureOf(p: Promise<unknown>): Promise<CodePlumbError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(CodePlumbError);
    return err as CodePlumbError;
  }
  throw new Error("expected a CodePlumbError");
}

describe("request headers", () => {
  it("sends User-Agent codeplumb/<version> on every request, the version being the one --version prints", async () => {
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    await client.whoami({ repo: "acme/storefront" });
    await client.deviceCode();
    expect(rec.calls.length).toBeGreaterThan(1);
    const pluginVersion = (
      JSON.parse(
        fs.readFileSync(path.join(__dirname, "../../../../plugin/.claude-plugin/plugin.json"), "utf8"),
      ) as { version: string }
    ).version;
    expect(pluginVersion).toMatch(/^\d+\.\d+\.\d+$/);
    for (const c of rec.calls) expect(c.headers["User-Agent"]).toBe(`codeplumb/${pluginVersion}`);
  });

  it("finds the version in a source checkout and in the packed layouts (plugin zip, npm package, release tarball)", () => {
    const layout = (file: string, version: string, code: string): string => {
      const top = fs.mkdtempSync(path.join(tmp, "layout-"));
      fs.mkdirSync(path.join(top, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(top, file), JSON.stringify({ version }));
      fs.mkdirSync(path.join(top, code), { recursive: true });
      return path.join(top, code);
    };
    // Bundled code sits in <top>/dist; the manifest is <top>/.claude-plugin/plugin.json (zip, npm package, tarball).
    expect(versionFrom(layout(".claude-plugin/plugin.json", "1.2.3", "dist"))).toBe("1.2.3");
    // A source checkout: plugin/.claude-plugin/plugin.json above packages/core/src/team.
    expect(versionFrom(layout("plugin/.claude-plugin/plugin.json", "4.5.6", "packages/core/src/team"))).toBe(
      "4.5.6",
    );
    expect(versionFrom(fs.mkdtempSync(path.join(tmp, "none-")))).toBe("0.0.0");
  });

  it("reports the real release version, not the 0.0.0 fallback, from a packed bundle layout", () => {
    const manifest = path.join(__dirname, "../../../../plugin/.claude-plugin/plugin.json");
    const real = (JSON.parse(fs.readFileSync(manifest, "utf8")) as { version: string }).version;
    const top = fs.mkdtempSync(path.join(tmp, "packed-"));
    fs.mkdirSync(path.join(top, ".claude-plugin"));
    fs.mkdirSync(path.join(top, "dist"));
    fs.copyFileSync(manifest, path.join(top, ".claude-plugin/plugin.json"));
    expect(versionFrom(path.join(top, "dist"))).toBe(real);
    expect(real).not.toBe("0.0.0");
  });

  it("sends the bearer token, the protocol version and X-CodePlumb-Org for a user token", async () => {
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    const who = await client.whoami({ repo: "acme/storefront" });
    expect(who).toMatchObject({ kind: "user", user: "octo-dev", org: "acme" });
    expect(rec.calls[0]?.headers).toMatchObject({
      Authorization: `Bearer ${USER_TOKEN}`,
      "X-CodePlumb-Protocol": "1",
      "X-CodePlumb-Org": "acme",
    });
  });

  it("sends no X-CodePlumb-Org for a gct_ token, or when org is null", async () => {
    const rec = recorder();
    const ci = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: "gct_fake" });
    expect((await ci.whoami()).kind).toBe("ci");
    const bare = teamClient(paths, configFor(fake.url), {
      env,
      fetch: rec.fetch,
      token: USER_TOKEN,
      org: null,
    });
    expect(await bare.whoami()).toMatchObject({ kind: "user", user: "octo-dev", repo_connected: false });
    for (const c of rec.calls) expect(c.headers["X-CodePlumb-Org"]).toBeUndefined();
  });

  it("takes the token from CODEPLUMB_TOKEN and then does not read the credentials file", async () => {
    writeCredential(fake.url, { token: "tok-from-file", user: "x", expires_at: "2030-01-01T00:00:00Z" }, env);
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), {
      env: { ...env, CODEPLUMB_TOKEN: USER_TOKEN },
      fetch: rec.fetch,
    });
    await client.whoami();
    expect(rec.calls[0]?.headers.Authorization).toBe(`Bearer ${USER_TOKEN}`);
  });

  it("takes a signed-in user's token from the credentials file", async () => {
    writeCredential(
      fake.url,
      { token: USER_TOKEN, user: "octo-dev", expires_at: "2030-01-01T00:00:00Z" },
      env,
    );
    const client = teamClient(paths, configFor(fake.url), { env });
    expect(client.hasToken).toBe(true);
    expect((await client.whoami()).user).toBe("octo-dev");
  });

  it("has no token with no sign-in, and the server then answers 401", async () => {
    const client = teamClient(paths, configFor(fake.url), { env });
    expect(client.hasToken).toBe(false);
    expect((await failureOf(client.whoami())).code).toBe("team_unauthorized");
  });

  it("needs a server", () => {
    expect(() => teamClient(paths, {} as CodePlumbConfig, { env })).toThrow(/No server/);
  });
});

describe("paths", () => {
  it("URL-encodes every path parameter", async () => {
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    await client.deleteGroup("acme/shop", "cs:pr:acme/shop#12");
    const last = rec.calls.at(-1);
    expect(last?.method).toBe("DELETE");
    expect(new URL(last?.url ?? "").pathname).toBe("/v1/repos/acme%2Fshop/groups/cs%3Apr%3Aacme%2Fshop%2312");
  });

  it("puts the query on the URL", async () => {
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    await client.whoami({ repo: "acme/storefront" });
    expect(new URL(rec.calls[0]?.url ?? "").search).toBe("?repo=acme%2Fstorefront");
  });
});

describe("failures", () => {
  it("maps 401 to team_unauthorized", async () => {
    const client = teamClient(paths, configFor(fake.url), { env, token: "nope" });
    expect((await failureOf(client.whoami())).code).toBe("team_unauthorized");
  });

  it("maps 403 to team_forbidden", async () => {
    const client = teamClient(paths, configFor(fake.url, "other-org"), { env, token: USER_TOKEN });
    expect((await failureOf(client.whoami())).code).toBe("team_forbidden");
  });

  it("maps any other error answer to team_rejected", async () => {
    const client = teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN });
    const err = await failureOf(
      client.putGroup("acme/storefront", "g", {
        id: "other",
        name: "G",
        selectors: [{ type: "glob", glob: "a/**" }],
      }),
    );
    expect(err.code).toBe("team_rejected");
  });

  it("maps 400 protocol_version to team_protocol", async () => {
    const answer: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "protocol_version", message: "too new" }), { status: 400 });
    const client = teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN, fetch: answer });
    expect((await failureOf(client.whoami())).code).toBe("team_protocol");
  });

  it("maps a refused connection to team_unreachable", async () => {
    await fake.close();
    const client = teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN });
    expect((await failureOf(client.whoami())).code).toBe("team_unreachable");
    fake = await startFakeServer();
  });

  it("maps a timeout to team_unreachable", async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    const client = teamClient(paths, configFor(fake.url), {
      env,
      token: USER_TOKEN,
      fetch: hang,
      timeoutMs: 20,
    });
    expect((await failureOf(client.whoami())).code).toBe("team_unreachable");
  });

  it("maps an answer that does not match the schema to team_rejected", async () => {
    const odd: typeof fetch = async () => new Response(JSON.stringify({ hello: 1 }), { status: 200 });
    const client = teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN, fetch: odd });
    expect((await failureOf(client.whoami())).code).toBe("team_rejected");
  });

  it("never puts the token in an error", async () => {
    const client = teamClient(paths, configFor(fake.url), { env, token: "tok-leak-check" });
    expect((await failureOf(client.whoami())).message).not.toContain("tok-leak-check");
  });
});

describe("tolerant responses", () => {
  it("ignores a response field it does not know", async () => {
    const newer: typeof fetch = async () =>
      new Response(
        JSON.stringify({ kind: "user", user: "maya", repo_connected: true, protocol: 1, future: [1] }),
        {
          status: 200,
        },
      );
    const client = teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN, fetch: newer });
    const who = await client.whoami();
    expect(who).toEqual({ kind: "user", user: "maya", repo_connected: true, protocol: 1 });
  });
});

describe("protocol version", () => {
  it("knows nothing at first: serverProtocol() is 1", () => {
    expect(teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN }).serverProtocol()).toBe(1);
  });

  it("makes exactly one whoami call on ready(), caches it for the process, and makes none on a second call", async () => {
    const newest = await startFakeServer({ tokens: [USER_TOKEN], protocolMax: PROTOCOL_VERSION });
    try {
      const rec = recorder();
      const client = teamClient(paths, configFor(newest.url), { env, fetch: rec.fetch, token: USER_TOKEN });
      await client.ready();
      expect(rec.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(["GET /v1/whoami"]);
      expect(client.serverProtocol()).toBe(PROTOCOL_VERSION);
      await client.ready();
      expect(rec.calls).toHaveLength(1);
      // The cache is shared by every client in the process.
      const other = teamClient(paths, configFor(newest.url), { env, fetch: rec.fetch, token: USER_TOKEN });
      await other.ready();
      expect(rec.calls).toHaveLength(1);
      expect(other.serverProtocol()).toBe(PROTOCOL_VERSION);
    } finally {
      await newest.close();
    }
  });

  it("makes one whoami call for ready() calls that overlap", async () => {
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    await Promise.all([client.ready(), client.ready(), client.ready()]);
    expect(rec.calls).toHaveLength(1);
  });

  it("makes every typed method wait for ready() first, but not whoami", async () => {
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    await client.uploadStatus("missing").catch(() => undefined);
    expect(rec.calls.map((c) => new URL(c.url).pathname)).toEqual(["/v1/whoami", "/v1/uploads/missing"]);
    resetTeamProtocolCache();
    const rec2 = recorder();
    await teamClient(paths, configFor(fake.url), { env, fetch: rec2.fetch, token: USER_TOKEN }).whoami();
    expect(rec2.calls).toHaveLength(1);
  });

  it("lowers serverProtocol() when a later response names a lower maximum", async () => {
    let max = "3";
    const answer: typeof fetch = async () =>
      new Response(
        JSON.stringify({ kind: "user", user: "m", repo_connected: false, protocol: Number(max) }),
        {
          status: 200,
          headers: { "X-CodePlumb-Protocol-Max": max },
        },
      );
    const client = teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN, fetch: answer });
    await client.ready();
    expect(client.serverProtocol()).toBe(3);
    max = "1";
    await client.whoami();
    expect(client.serverProtocol()).toBe(1);
  });

  it("sends the lower of its own version and the server's maximum", async () => {
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, fetch: rec.fetch, token: USER_TOKEN });
    await client.ready();
    await client.whoami();
    // Nothing is known before the first call, so it sends 1; a server at PROTOCOL_VERSION then lets it send its own.
    expect(rec.calls.map((c) => c.headers["X-CodePlumb-Protocol"])).toEqual(["1", String(PROTOCOL_VERSION)]);
  });

  it("keeps sending 1 to a server whose maximum is 1", async () => {
    const old = await startFakeServer({ tokens: [USER_TOKEN], protocolMax: 1 });
    try {
      const rec = recorder();
      const client = teamClient(paths, configFor(old.url), { env, fetch: rec.fetch, token: USER_TOKEN });
      await client.ready();
      await client.whoami();
      expect(rec.calls.map((c) => c.headers["X-CodePlumb-Protocol"])).toEqual(["1", "1"]);
    } finally {
      await old.close();
    }
  });

  it("sends no field a version 1 server does not know (supports gating)", async () => {
    const old = await startFakeServer({ tokens: [USER_TOKEN], protocolMax: 1 });
    FIELD_SINCE["future.field"] = 2;
    try {
      const client = teamClient(paths, configFor(old.url), { env, token: USER_TOKEN });
      await client.ready();
      expect(client.serverProtocol()).toBe(1);
      expect(supports(client.serverProtocol(), "future.field")).toBe(false);
      expect(supports(client.serverProtocol(), "descriptions")).toBe(true);
      expect(supports(client.serverProtocol(), "POST /v1/descriptions/lookup")).toBe(false);
      expect(supports(2, "future.field")).toBe(true);
      expect(supports(undefined, "future.field")).toBe(false);
    } finally {
      delete FIELD_SINCE["future.field"];
      await old.close();
    }
  });
});

describe("device sign-in", () => {
  it("starts a sign-in and polls until it is approved", async () => {
    const client = teamClient(paths, configFor(fake.url), { env, org: null, token: null });
    const code = await client.deviceCode();
    expect(code.user_code).toMatch(/^[0-9A-F]{8}$/);
    expect(code.interval).toBe(5);
    expect(code.expires_in).toBe(900);
    expect(await client.deviceToken(code.device_code)).toEqual({ status: "pending" });
    expect(fake.state.approveDevice(code.user_code)).toBe(true);
    const done = await client.deviceToken(code.device_code);
    expect(done).toMatchObject({ status: "approved", accessToken: USER_TOKEN });
  });

  it("refuses an unknown device code", async () => {
    const client = teamClient(paths, configFor(fake.url), { env, org: null, token: null });
    expect((await failureOf(client.deviceToken("nope"))).code).toBe("team_rejected");
  });
});

describe("an already serialized body", () => {
  it("is checked against the route's schema and sent byte for byte", async () => {
    const rec = recorder();
    const client = teamClient(paths, configFor(fake.url), { env, token: "gct_fake", fetch: rec.fetch });
    const sha = "7e3d9a1c5b8f20466d1ae9c3b7f45082d6c1e9ab";
    const exact = `{"head_sha":"${sha}","merged":true}`;
    const answer = await client.closeChangeSet("fixture/pnpm-turbo", `cs:pr:fixture/pnpm-turbo#1`, exact);
    expect(answer).toEqual({ closed: false });
    const sent = rec.calls.find((c) => c.url.endsWith("/close"));
    expect(sent?.body).toBe(exact);
    await expect(client.closeChangeSet("fixture/pnpm-turbo", "x", `{"merged":true}`)).rejects.toThrow();
  });
});

/** A local server that records each request path and answers with `answer`. */
async function listen(answer: (path: string) => { status: number; headers?: Record<string, string> }) {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    const a = answer(req.url ?? "");
    res.writeHead(a.status, a.headers).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise((done) => server.close(done)),
  };
}

describe("redirects", () => {
  const REPO = "acme/storefront";
  const sha = "7e3d9a1c5b8f20466d1ae9c3b7f45082d6c1e9ab";
  const start = {
    kind: "main",
    sha,
    counts: { workspaces: 0, files: 0, symbols: 0, edges: 0, adapter_nodes: 0 },
  };
  /** One request of each method the client uses (GET, POST, PUT, DELETE), and the two sign-in requests. */
  const requests: [string, (c: ReturnType<typeof teamClient>) => Promise<unknown>][] = [
    ["GET whoami", (c) => c.whoami()],
    ["GET upload status", (c) => c.uploadStatus("u1")],
    ["GET pull", (c) => c.pullPage({ repo: REPO }, '"etag"')],
    ["POST upload start", (c) => c.beginUpload(REPO, start, "main")],
    ["POST close", (c) => c.closeChangeSet(REPO, "cs:pr:acme/storefront#1", { head_sha: sha, merged: true })],
    [
      "PUT group",
      (c) => c.putGroup(REPO, "g", { id: "g", name: "G", selectors: [{ type: "glob", glob: "a/**" }] }),
    ],
    ["DELETE view", (c) => c.deleteView(REPO, "v")],
    ["POST device code", (c) => c.deviceCode()],
    ["POST device token", (c) => c.deviceToken("code")],
  ];

  for (const where of ["another origin", "the same origin"] as const) {
    for (const status of [301, 302, 303, 307, 308]) {
      it(`follows no ${status} to ${where}, whatever the method`, async () => {
        await teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN }).ready();
        const other = await listen(() => ({ status: 200 }));
        const first = await listen((url) =>
          url === "/elsewhere"
            ? { status: 200 }
            : {
                status,
                headers: { location: where === "another origin" ? `${other.url}/elsewhere` : "/elsewhere" },
              },
        );
        try {
          const client = teamClient(paths, configFor(first.url), { env, token: USER_TOKEN });
          for (const [name, send] of requests) {
            const before = first.seen.length;
            const err = await failureOf(send(client));
            expect(err.code, name).toBe("team_rejected");
            expect(err.message, name).toBe(
              "The server answered with a redirect, which is not followed. Check the server URL.",
            );
            expect(first.seen.length, name).toBe(before + 1);
          }
          expect(first.seen.some((r) => r.endsWith("/elsewhere"))).toBe(false);
          expect(other.seen).toEqual([]);
        } finally {
          await first.close();
          await other.close();
        }
      });
    }
  }

  it("still reads a 304 of a conditional pull as not modified", async () => {
    await teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN }).ready();
    const server = await listen(() => ({ status: 304 }));
    try {
      const client = teamClient(paths, configFor(server.url), { env, token: USER_TOKEN });
      expect(await client.pullPage({ repo: REPO }, '"etag"')).toEqual({ notModified: true });
    } finally {
      await server.close();
    }
  });
});

describe("the size cap of a short answer", () => {
  const big = (status: number): typeof fetch => {
    return async () => new Response("x".repeat(64 * 1024 + 1), { status });
  };

  it("refuses an answer over 64 KiB on a capped route and on a sign-in request", async () => {
    const client = teamClient(paths, configFor(fake.url), { env, token: USER_TOKEN, fetch: big(200) });
    for (const send of [() => client.whoami(), () => client.deviceCode(), () => client.deviceToken("c")]) {
      const err = await failureOf(send());
      expect(err.code).toBe("team_rejected");
      expect(err.message).toBe("The server's answer is over the size limit.");
    }
  });

  it("still maps a 401 with a normal error body", async () => {
    const client = teamClient(paths, configFor(fake.url), { env, token: "nope" });
    expect((await failureOf(client.whoami())).code).toBe("team_unauthorized");
  });
});
