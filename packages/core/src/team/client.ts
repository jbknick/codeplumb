import { gunzipSync } from "node:zlib";
import {
  assertNoSource,
  type BugOriginExplanation,
  type BugOriginReport,
  BugOriginUploadSchema,
  buildPath,
  DeviceCodeResponseSchema,
  DeviceTokenResponseSchema,
  type DriftCounts,
  ErrorSchema,
  encodeTarget,
  HEADER_ORG,
  HEADER_PART_COUNT,
  HEADER_PROTOCOL,
  HEADER_PROTOCOL_MAX,
  HEADER_TARGET,
  HEADER_TRUNCATED,
  LIMITS,
  PROTOCOL_VERSION,
  ROUTES,
  supports,
  UploadRefused,
} from "@codeplumb/protocol";
import type { z } from "zod";
import type { CodePlumbConfig } from "../config/index.js";
import { normalizeServer, resolveTeamSettings } from "../config/team.js";
import { serializeDriftCounts } from "../driftcounts/serialize.js";
import { CodePlumbError } from "../errors.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { clientUserAgent } from "./clientVersion.js";
import { readCredential } from "./credentials.js";

// This module is the only place that calls `fetch` for a team server. Nothing under `packages/cli/src/hooks/`
// imports it (a test checks), so no hook ever waits on the network.

const DEFAULT_TIMEOUT_MS = 5000;
const CLIENT_ID = "codeplumb-cli";

/** The highest protocol version any server answer has named in this process; one cache for every client. */
let learned: number | undefined;
let learning: Promise<void> | undefined;

/** Forgets what the process learned about the server's protocol version. For tests. */
export function resetTeamProtocolCache(): void {
  learned = undefined;
  learning = undefined;
}

export interface TeamClientOptions {
  fetch?: typeof fetch;
  /** Default 5,000 ms. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Use this server instead of `CODEPLUMB_SERVER` or `team.server` (the `--server` option). */
  server?: string;
  /** Use this organization; `null` sends no `X-CodePlumb-Org` header at all (a user token before any link exists). */
  org?: string | null;
  /** Use this bearer token; `null` sends none (the server then answers 401, which proves it is reachable). */
  token?: string | null;
  /** Ends every request of this client when it aborts, as `timeoutMs` ends one. */
  signal?: AbortSignal;
}

/** The routes whose bodies carry what an upload sends. Every one is checked by `assertNoSource` before any request. */
const GUARDED_ROUTES: ReadonlySet<string> = new Set([
  "beginUpload",
  "putPart",
  "closeChangeSet",
  "putDescriptions",
  "sendCounts",
  // A pull request title, file paths and symbol names, with no source: nothing in the report uses a forbidden key, and
  // the report schema caps every string below the guard's string limit (the protocol's examples pass the guard).
  "putBugOrigin",
]);

/** The route keys whose bodies `assertNoSource` checks before any request (for a test that none is dropped). */
export const guardedRouteKeys = (): string[] => [...GUARDED_ROUTES];

/** The most a part may decompress to when it is checked (the protocol's whole-upload raw limit). */
const GUARD_PART_MAX_BYTES = 300 * 1024 * 1024;

/** Refuses a body that could carry source; a part is decompressed and every record of it checked. */
function guardBody(key: string, o: { body?: unknown; rawBody?: Uint8Array }): void {
  if (!GUARDED_ROUTES.has(key)) return;
  if (o.rawBody !== undefined) {
    let text: string;
    try {
      text = gunzipSync(o.rawBody, { maxOutputLength: GUARD_PART_MAX_BYTES }).toString("utf8");
    } catch {
      throw new UploadRefused("part");
    }
    for (const line of text.split("\n")) {
      if (line === "") continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        throw new UploadRefused("part");
      }
      assertNoSource(record);
      // JSON.parse drops a repeated key, so the guard would not see the value that is sent: the line must be
      // exactly what its parsed value writes.
      if (JSON.stringify(record) !== line) throw new UploadRefused("part");
    }
    return;
  }
  if (o.body === undefined) return;
  if (typeof o.body === "string") {
    const parsed: unknown = JSON.parse(o.body);
    assertNoSource(parsed);
    // The string is sent byte for byte (it equals the dry run's bytes), so it must be what its parsed value writes:
    // JSON.parse drops a repeated key, which would hide a value from the guard.
    if (JSON.stringify(parsed) !== o.body) throw new UploadRefused("body");
    return;
  }
  assertNoSource(o.body);
}

type RouteKey = keyof typeof ROUTES;
type Answer<K extends RouteKey> = z.output<(typeof ROUTES)[K]["response"]>;

interface CallOptions {
  params?: Record<string, string | number>;
  query?: Record<string, unknown>;
  /** The request object, or a JSON string that is already serialized (it is checked, then sent byte for byte). */
  body?: unknown;
  /** A body that is already bytes (an upload part). */
  rawBody?: Uint8Array;
  headers?: Record<string, string>;
  /** `ready()` itself and `whoami` do not wait for the version to be known. */
  skipReady?: boolean;
  /** Called with the status and headers of every answer, before the status is checked. */
  onResponse?: (status: number, headers: Headers) => void;
  /** Answer `undefined` (instead of throwing) for a 304 with no body. */
  allowNotModified?: boolean;
  /** Read the answer with this hard cap in bytes; a longer one is an error. */
  maxBytes?: number;
}

export type DeviceTokenAnswer =
  | { status: "approved"; accessToken: string; expiresIn: number }
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "denied" }
  | { status: "expired" };

export type PullPage =
  | { notModified: true }
  | {
      notModified: false;
      page: z.output<typeof ROUTES.pull.response>;
      etag: string | undefined;
      truncated: boolean;
    };

export type DeviceCode = z.output<typeof DeviceCodeResponseSchema>;

/** The most of the answer to a bug-origin upload that is read. */
const BUG_ORIGIN_ANSWER_MAX_BYTES = 4096;

/** The most that is read of an answer that is a few bytes long; an ordinary error page still fits. */
const SMALL_ANSWER_MAX_BYTES = 64 * 1024;

/** The routes whose answer is read with `SMALL_ANSWER_MAX_BYTES` unless the caller names a cap. */
const SMALL_ANSWER_ROUTES: ReadonlySet<string> = new Set([
  "whoami",
  "beginUpload",
  "putPart",
  "uploadStatus",
  "closeChangeSet",
  "putDescriptions",
  "sendCounts",
  "putGroup",
  "deleteGroup",
  "putView",
  "deleteView",
]);

/** The redirect statuses; 304 is not one. */
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const TOO_LARGE = "The server's answer is over the size limit.";

/**
 * The body of an answer as text, read in pieces and never past `maxBytes`: a longer body (announced by its length
 * or found while reading) stops the read, closes the stream and is an error. Nothing of it is kept.
 */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const announced = Number(res.headers.get("content-length"));
  const stop = async (): Promise<never> => {
    await res.body?.cancel().catch(() => undefined);
    throw new CodePlumbError("team_rejected", TOO_LARGE, { status: res.status });
  };
  if (Number.isFinite(announced) && announced > maxBytes) return stop();
  if (res.body === null || res.body === undefined) {
    const text = await res.text();
    if (Buffer.byteLength(text) > maxBytes) throw new CodePlumbError("team_rejected", TOO_LARGE);
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new CodePlumbError("team_rejected", TOO_LARGE, { status: res.status });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The single `fetch` wrapper: a failure to connect, or a timeout, is `team_unreachable`. A redirect is never followed,
 * not even to the same origin (a 307 would send the body and the organization header to the new address), and is a
 * `team_rejected` error. With `maxBytes` the body is read with that hard cap, and a longer one is `team_rejected`.
 */
async function exchange(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  maxBytes?: number,
  signal?: AbortSignal,
): Promise<{ status: number; headers: Headers; text: string }> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await doFetch(url, {
      ...init,
      redirect: "manual",
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
    });
    if (REDIRECTS.has(res.status)) {
      await res.body?.cancel().catch(() => undefined);
      throw new CodePlumbError(
        "team_rejected",
        "The server answered with a redirect, which is not followed. Check the server URL.",
        { status: res.status },
      );
    }
    const text = maxBytes === undefined ? await res.text() : await readCapped(res, maxBytes);
    return { status: res.status, headers: res.headers, text };
  } catch (err) {
    if (err instanceof CodePlumbError) throw err;
    throw new CodePlumbError("team_unreachable", `Cannot reach ${new URL(url).origin}.`);
  }
}

function learnFrom(headers: Headers): void {
  const max = Number(headers.get(HEADER_PROTOCOL_MAX));
  if (Number.isInteger(max) && max >= 1) learned = max;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Maps a non-2xx answer to a `CodePlumbError` (spec section 20, "Errors"). */
function failure(status: number, text: string): CodePlumbError {
  const body = ErrorSchema.safeParse(parseJson(text));
  const message = body.success ? body.data.message : `The server answered ${status}.`;
  const answer = { status, ...(body.success ? { error: body.data.error } : {}) };
  if (status === 401) return new CodePlumbError("team_unauthorized", message, answer);
  if (status === 403) return new CodePlumbError("team_forbidden", message, answer);
  if (status === 400 && body.success && body.data.error === "protocol_version") {
    return new CodePlumbError("team_protocol", message, answer);
  }
  return new CodePlumbError("team_rejected", message, answer);
}

/**
 * A typed client for a team server, built from `ROUTES` in `@codeplumb/protocol`. Settings come from the config's
 * `team` block, overridden by `CODEPLUMB_SERVER`, `CODEPLUMB_ORG` and `CODEPLUMB_TOKEN` (and by `opts`). A user's token comes
 * from the credentials file, unless `CODEPLUMB_TOKEN` is set, in which case the file is not read.
 */
export function teamClient(paths: CodePlumbPaths, config: CodePlumbConfig, opts: TeamClientOptions = {}) {
  const env = opts.env ?? process.env;
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const settings = resolveTeamSettings(config, env);
  const server = opts.server === undefined ? settings.server : normalizeServer(opts.server);
  if (server === undefined) {
    throw new CodePlumbError("team_config", "No server. Pass --server or run codeplumb team link first.");
  }
  const org = opts.org === null ? undefined : (opts.org ?? settings.org);
  const token =
    opts.token === null ? undefined : (opts.token ?? settings.token ?? readCredential(server, env)?.token);

  const serverProtocol = (): number => learned ?? 1;

  async function call<K extends RouteKey>(key: K, o: CallOptions = {}): Promise<Answer<K>> {
    guardBody(key, o); // before the protocol handshake: a refused body makes no request at all
    if (o.skipReady !== true && key !== "whoami") await ready();
    const route = ROUTES[key];
    let url = `${server}${buildPath(route, o.params)}`;
    if (route.query !== null) {
      const query = route.query.parse(o.query ?? {}) as Record<string, unknown>;
      const search = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined) search.set(k, String(v));
      const qs = search.toString();
      if (qs !== "") url += `?${qs}`;
    }
    const headers: Record<string, string> = {
      [HEADER_PROTOCOL]: String(Math.min(PROTOCOL_VERSION, serverProtocol())),
      ...o.headers,
      "User-Agent": clientUserAgent(), // after the caller's headers: a caller cannot override it
    };
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;
    if (org !== undefined && !(token ?? "").startsWith("gct_")) headers[HEADER_ORG] = org;
    let body: string | Uint8Array | undefined;
    if (o.rawBody !== undefined) {
      body = o.rawBody;
    } else if (route.request !== null) {
      if (typeof o.body === "string") {
        route.request.parse(JSON.parse(o.body));
        body = o.body;
      } else {
        body = JSON.stringify(route.request.parse(o.body));
      }
      headers["Content-Type"] = "application/json";
    }
    const res = await exchange(
      doFetch,
      url,
      { method: route.method, headers, ...(body === undefined ? {} : { body: body as RequestInit["body"] }) },
      timeoutMs,
      o.maxBytes ?? (SMALL_ANSWER_ROUTES.has(key) ? SMALL_ANSWER_MAX_BYTES : undefined),
      opts.signal,
    );
    learnFrom(res.headers);
    o.onResponse?.(res.status, res.headers);
    if (res.status === 304 && o.allowNotModified === true) return undefined as Answer<K>;
    if (res.status < 200 || res.status >= 300) throw failure(res.status, res.text);
    const parsed = route.response.safeParse(parseJson(res.text));
    if (!parsed.success) {
      throw new CodePlumbError("team_rejected", "The server's answer does not match the protocol.");
    }
    return parsed.data as Answer<K>;
  }

  /**
   * Makes sure the server's protocol version is known: the first call in the process, when no response has been
   * read yet, calls `GET /v1/whoami` once; every later call returns at once. Every typed method awaits it first.
   */
  async function ready(): Promise<void> {
    if (learned !== undefined) return;
    learning ??= call("whoami", { skipReady: true })
      .then((who) => {
        learned = who.protocol;
      })
      .finally(() => {
        learning = undefined;
      });
    await learning;
  }

  async function device(path: string, body: Record<string, string>) {
    return exchange(
      doFetch,
      `${server}${path}`,
      {
        method: "POST",
        headers: { "User-Agent": clientUserAgent(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      timeoutMs,
      SMALL_ANSWER_MAX_BYTES,
      opts.signal,
    );
  }

  return {
    server,
    org,
    /** Whether a bearer token is available (from `CODEPLUMB_TOKEN`, the credentials file or `opts`). */
    hasToken: token !== undefined,
    /** The repo name the paths carry (the one used in ids). */
    repo: paths.repo,
    ready,
    /** The server's highest protocol version learned so far, or 1 when nothing has been learned yet. */
    serverProtocol,

    whoami: (query: { repo?: string } = {}) => call("whoami", { query, skipReady: true }),
    beginUpload: (repo: string, body: unknown, target: string) =>
      call("beginUpload", { params: { repo }, body, headers: { [HEADER_TARGET]: encodeTarget(target) } }),
    putPart: (id: string, n: number, gzipped: Uint8Array, partCount: number) =>
      call("putPart", {
        params: { id, n },
        rawBody: gzipped,
        headers: {
          "Content-Encoding": "gzip",
          "Content-Type": "application/x-ndjson",
          [HEADER_PART_COUNT]: String(partCount),
        },
      }),
    uploadStatus: (id: string) => call("uploadStatus", { params: { id } }),
    closeChangeSet: (repo: string, id: string, body: unknown) =>
      call("closeChangeSet", { params: { repo, id }, body }),
    pull: (query: { repo: string; cursor?: string }) => call("pull", { query }),
    /**
     * One page of a pull with its `ETag` and `X-CodePlumb-Truncated` headers. With `etag` the request is conditional
     * (`If-None-Match`, first page only): a 304 answers `{ notModified: true }`.
     */
    async pullPage(query: { repo: string; cursor?: string }, etag?: string): Promise<PullPage> {
      let headers: Headers | undefined;
      const page = await call("pull", {
        query,
        allowNotModified: true,
        ...(etag === undefined ? {} : { headers: { "If-None-Match": etag } }),
        onResponse: (_status, h) => {
          headers = h;
        },
      });
      if (page === undefined) return { notModified: true };
      return {
        notModified: false,
        page,
        etag: headers?.get("etag") ?? undefined,
        truncated: headers?.get(HEADER_TRUNCATED) === "true",
      };
    },
    putDescriptions: (body: unknown) => call("putDescriptions", { body }),
    /** Sends one month's counts. The body is the bytes `serializeDriftCounts` writes, the ones `report counts --dry-run` prints. */
    sendCounts: (repo: string, body: DriftCounts) =>
      call("sendCounts", { params: { repo }, body: serializeDriftCounts(body) }),
    lookupDescriptions: (body: unknown) => call("lookupDescriptions", { body }),
    /**
     * The cross-repo lookup (`POST /v1/cross-repo`, since protocol 7). The answer is untrusted: it is read with a hard
     * cap of `LIMITS.cross_repo_response_bytes` before it is parsed, and its matches are read with
     * `readCrossRepoMatches`.
     */
    /**
     * Sends the bug-origin report of a fix pull request, with its explanation or `null` (`POST /v1/repos/:repo/bug-origins`,
     * since protocol 10). Before any request to that route: the body is checked with the protocol's schema and the
     * no-source guard, and a body over `LIMITS.bug_origin_request_bytes` is refused with `origin_too_large`. The server's
     * protocol version is then read (one `GET /v1/whoami` when not yet known); a server below the version that
     * introduced the route gets no request and the error is `team_protocol`.
     */
    async uploadBugOrigin(
      repo: string,
      body: { report: BugOriginReport; explanation: BugOriginExplanation | null },
    ): Promise<{ stored: true }> {
      const parsed = BugOriginUploadSchema.safeParse(body);
      if (!parsed.success) {
        throw new CodePlumbError("team_rejected", "The report does not match the protocol.");
      }
      const text = JSON.stringify(parsed.data);
      if (Buffer.byteLength(text) > LIMITS.bug_origin_request_bytes) {
        throw new CodePlumbError(
          "origin_too_large",
          `The report is over the ${LIMITS.bug_origin_request_bytes} byte limit.`,
        );
      }
      guardBody("putBugOrigin", { body: text });
      await ready();
      if (!supports(serverProtocol(), "bug_origins")) {
        throw new CodePlumbError("team_protocol", "The team server does not support bug-origin reports.");
      }
      // The answer is `{ stored: true }` or one error object: a longer one is not read.
      return call("putBugOrigin", { params: { repo }, body: text, maxBytes: BUG_ORIGIN_ANSWER_MAX_BYTES });
    },
    crossRepo: (body: unknown) => call("crossRepo", { body, maxBytes: LIMITS.cross_repo_response_bytes }),
    putGroup: (repo: string, id: string, body: unknown) => call("putGroup", { params: { repo, id }, body }),
    deleteGroup: (repo: string, id: string) => call("deleteGroup", { params: { repo, id } }),
    putView: (repo: string, id: string, body: unknown) => call("putView", { params: { repo, id }, body }),
    deleteView: (repo: string, id: string) => call("deleteView", { params: { repo, id } }),

    /** Starts a device sign-in (`POST /api/auth/device/code`, client id `codeplumb-cli`, no scope). */
    async deviceCode(): Promise<DeviceCode> {
      const res = await device("/api/auth/device/code", { client_id: CLIENT_ID });
      const parsed = DeviceCodeResponseSchema.safeParse(res.status === 200 ? parseJson(res.text) : undefined);
      if (!parsed.success)
        throw new CodePlumbError("team_rejected", `The server did not start a sign-in (${res.status}).`);
      return parsed.data;
    },
    /** One poll of `POST /api/auth/device/token`. */
    async deviceToken(deviceCode: string): Promise<DeviceTokenAnswer> {
      const res = await device("/api/auth/device/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
        client_id: CLIENT_ID,
      });
      if (res.status === 200) {
        const parsed = DeviceTokenResponseSchema.safeParse(parseJson(res.text));
        if (!parsed.success)
          throw new CodePlumbError("team_rejected", "The server's token answer is not valid.");
        return {
          status: "approved",
          accessToken: parsed.data.access_token,
          expiresIn: parsed.data.expires_in,
        };
      }
      const error = (parseJson(res.text) as { error?: unknown } | undefined)?.error;
      if (error === "authorization_pending") return { status: "pending" };
      if (error === "slow_down") return { status: "slow_down" };
      if (error === "access_denied") return { status: "denied" };
      if (error === "expired_token") return { status: "expired" };
      throw new CodePlumbError("team_rejected", `The server refused the sign-in (${res.status}).`);
    },
  };
}

export type TeamClient = ReturnType<typeof teamClient>;
