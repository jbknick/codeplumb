import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  type CodePlumbPaths,
  heal,
  openStore,
  refreshWorking,
  resetTeamProtocolCache,
  resolvePaths,
  saveProjectConfig,
  writeCredential,
} from "@codeplumb/core";
import { assertNoSource, type ChangeSet, changeSetIdForSession, parseChangeSetId } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "./log.js";
import { closeServer, createServer } from "./server.js";
import {
  type CancelTimer,
  CLOSE_LIMIT_MS,
  createSessionUploader,
  type SessionUploader,
  UPLOAD_INTERVAL_MS,
} from "./sessionUpload.js";
import { type Connected, call, connect } from "./testkit.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const REPO = "fixture/pnpm-turbo";
const USER_TOKEN = "fake-user";
const LOGIN = "octo-dev";
const SLUG = "packages/utils/src/slug.ts";
const DATE = "packages/utils/src/date.ts";
const MARKER = "SESSION_UPLOAD_SOURCE_MARKER";

/** A clock and timers that only move when the test says so. */
function fakeClock() {
  let at = Date.parse("2026-11-30T09:00:00.000Z");
  let next = 0;
  const timers = new Map<number, { due: number; fn: () => unknown }>();
  return {
    now: () => at,
    pending: () => timers.size,
    setTimer(fn: () => unknown, ms: number): CancelTimer {
      const id = next++;
      timers.set(id, { due: at + ms, fn });
      return () => {
        timers.delete(id);
      };
    },
    /** Moves the clock and runs every timer that falls due, in order, waiting for each. */
    async advance(ms: number): Promise<void> {
      at += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.due <= at).sort((a, b) => a[1].due - b[1].due);
        const first = due[0];
        if (first === undefined) return;
        timers.delete(first[0]);
        await first[1].fn();
      }
    },
  };
}

interface Seen {
  method: string;
  path: string;
  body: string | undefined;
}

let fx: MaterializedFixture;
let data: string;
let paths: CodePlumbPaths;
let env: NodeJS.ProcessEnv;
let fake: FakeServer | undefined;
let seen: Seen[];
let infos: string[];
let errors: string[];
const log: Logger = {
  error: (message) => {
    errors.push(message);
  },
  info: (message) => {
    infos.push(message);
  },
};
let clock: ReturnType<typeof fakeClock>;
let uploaders: SessionUploader[];
let conn: Connected | undefined;

/** The fetch of the team client: remembers every request, gunzipping a part so its records can be read. */
const recording: typeof fetch = async (input, init) => {
  const raw = init?.body;
  let body: string | undefined;
  if (typeof raw === "string") body = raw;
  else if (raw instanceof Uint8Array) body = gunzipSync(raw).toString("utf8");
  seen.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname, body });
  return fetch(input, init);
};

const edit = (rel: string, tag: string): void => {
  const file = join(fx.dir, rel);
  writeFileSync(
    file,
    `${readFileSync(file, "utf8")}\nexport function ${tag}Marker(a: number): number {\n  // ${MARKER} ${tag}\n  const b = a + 1;\n  return b * 2;\n}\n`,
  );
};

const makeUploader = (o: Partial<Parameters<typeof createSessionUploader>[0]> = {}): SessionUploader => {
  const uploader = createSessionUploader({
    paths,
    log,
    env,
    openStore: () => openStoreFor(paths),
    fetch: recording,
    now: clock.now,
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    ...o,
  });
  uploaders.push(uploader);
  return uploader;
};

function openStoreFor(p: CodePlumbPaths) {
  return openStore(p.dbPath, { overlayPath: p.overlayPath, repo: p.repo });
}

const sessionUploads = () => [...(fake?.state.uploads.values() ?? [])];
const requestsTo = (path: RegExp) => seen.filter((s) => path.test(s.path));

async function configure(working: boolean): Promise<void> {
  saveProjectConfig(paths, {
    team: { server: fake?.url as string, org: "acme", upload: { descriptions: true, working } },
  });
}

beforeEach(async () => {
  resetTeamProtocolCache();
  seen = [];
  infos = [];
  errors = [];
  uploaders = [];
  clock = fakeClock();
  fx = await materializeFixture("pnpm-turbo");
  fx.git(["remote", "add", "origin", `https://github.com/${REPO}.git`]);
  fx.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  fx.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  data = mkdtempSync(join(tmpdir(), "codeplumb-mcp-session-"));
  env = {
    ...process.env,
    HOME: join(data, "home"),
    CLAUDE_PLUGIN_DATA: data,
    CODEPLUMB_CREDENTIALS_FILE: join(data, "credentials.json"),
  };
  delete env.CODEPLUMB_TOKEN;
  delete env.CODEPLUMB_SERVER;
  delete env.CODEPLUMB_ORG;
  paths = resolvePaths(fx.dir, env);
  await heal(paths);
  fake = await startFakeServer({ tokens: [USER_TOKEN], repo: REPO });
  writeCredential(fake.url, { token: USER_TOKEN, user: LOGIN, expires_at: "2099-01-01T00:00:00.000Z" }, env);
  await configure(true);
});

afterEach(async () => {
  await conn?.close();
  conn = undefined;
  for (const u of uploaders) await u.close();
  await fake?.close();
  fake = undefined;
  await fx.cleanup();
  rmSync(data, { recursive: true, force: true });
});

/** The id of the one change set the fake server holds. */
const heldId = (): string => [...(fake?.state.changeSets.keys() ?? [])][0] as string;

describe("session change set upload", () => {
  it("(a) key off: edits make no request and start no timer", async () => {
    await configure(false);
    const up = makeUploader();
    edit(SLUG, "a");
    await refreshWorking(paths);
    up.notifyChanged();
    expect(clock.pending()).toBe(0);
    await clock.advance(10 * UPLOAD_INTERVAL_MS);
    await up.flush();
    expect(seen).toEqual([]);
    expect(sessionUploads()).toHaveLength(0);
  });

  it("no sign-in, no link or an expired sign-in: no timer and no request", async () => {
    const up = makeUploader();
    edit(SLUG, "a");
    // not signed in
    writeFileSync(env.CODEPLUMB_CREDENTIALS_FILE as string, JSON.stringify({ servers: {} }));
    up.notifyChanged();
    // signed in, but the sign-in has run out
    writeCredential(
      fake?.url as string,
      { token: USER_TOKEN, user: LOGIN, expires_at: "2020-01-01T00:00:00.000Z" },
      env,
    );
    up.notifyChanged();
    // signed in, but no team is linked
    writeCredential(
      fake?.url as string,
      { token: USER_TOKEN, user: LOGIN, expires_at: "2099-01-01T00:00:00.000Z" },
      env,
    );
    writeFileSync(paths.configPath, "{}");
    up.notifyChanged();
    expect(clock.pending()).toBe(0);
    await up.flush();
    expect(seen).toEqual([]);
  });

  it("(b) key on, one edit: one upload with id cs:session:<repo>:<12 hex> and state in_progress", async () => {
    const up = makeUploader();
    edit(SLUG, "b");
    await refreshWorking(paths);
    up.notifyChanged();
    expect(clock.pending()).toBe(1);
    expect(sessionUploads()).toHaveLength(0); // nothing is sent before the timer runs
    await clock.advance(0);
    expect(sessionUploads()).toHaveLength(1);
    const id = changeSetIdForSession(REPO, up.sessionId);
    expect(id).toMatch(/^cs:session:fixture\/pnpm-turbo:[0-9a-f]{12}$/);
    expect(parseChangeSetId(id)).toEqual({ source: "session", repo: REPO, session: up.sessionId });
    const stored = fake?.state.changeSets.get(id) as ChangeSet;
    expect(stored).toMatchObject({
      id,
      repo: REPO,
      source: "session",
      state: "in_progress",
      ref: up.sessionId,
      head_ref: "main",
      base_branch: "main",
      owner: LOGIN,
      head_sha: fx.git(["rev-parse", "HEAD"]).trim(),
      created_at: "2026-11-30T09:00:00.000Z",
      updated_at: "2026-11-30T09:00:00.000Z",
      links: [],
    });
    expect(stored.nodes).toContain(`file:${REPO}:${SLUG}`);
    expect(stored.nodes.some((n) => n.endsWith("#bMarker"))).toBe(true);
    // The begin request and every part carry the user's token and organization.
    expect(requestsTo(/\/uploads$/)).toHaveLength(1);
    expect(JSON.parse(requestsTo(/\/uploads$/)[0]?.body as string)).toEqual({
      kind: "change_set",
      counts: { nodes: stored.nodes.length, radius: stored.radius.length },
      source: "session",
      owner: LOGIN,
    });
  });

  it("a detached HEAD sends an empty head_ref", async () => {
    fx.git(["checkout", "--detach", "HEAD"]);
    const up = makeUploader();
    edit(SLUG, "d");
    up.notifyChanged();
    await clock.advance(0);
    expect(fake?.state.changeSets.get(changeSetIdForSession(REPO, up.sessionId))?.head_ref).toBe("");
  });

  it("a session that has changed nothing is not announced", async () => {
    const up = makeUploader();
    up.notifyChanged();
    await clock.advance(0);
    expect(sessionUploads()).toHaveLength(0);
    expect(requestsTo(/\/uploads/)).toHaveLength(0);
  });

  it("(c) five edits within 60 s send one upload, and a second goes out once 60 s have passed", async () => {
    const up = makeUploader();
    for (const tag of ["c1", "c2", "c3", "c4", "c5"]) {
      edit(SLUG, tag);
      up.notifyChanged();
      await clock.advance(1000);
    }
    expect(sessionUploads()).toHaveLength(1);
    // More edits to another file while the minute runs: they wait.
    edit(DATE, "c6");
    up.notifyChanged();
    edit(DATE, "c7");
    up.notifyChanged();
    await clock.advance(UPLOAD_INTERVAL_MS - 4000 - 1); // the minute counts from the first upload, 4 s ago
    expect(sessionUploads()).toHaveLength(1);
    await clock.advance(1);
    expect(sessionUploads()).toHaveLength(2);
    const stored = fake?.state.changeSets.get(changeSetIdForSession(REPO, up.sessionId)) as ChangeSet;
    expect(stored.nodes).toContain(`file:${REPO}:${DATE}`);
    expect(stored.updated_at).toBe(new Date(clock.now()).toISOString());
    expect(stored.created_at).toBe("2026-11-30T09:00:00.000Z"); // the server start, not this upload
  });

  it("(d) a payload equal to the last one sent is not sent again", async () => {
    const up = makeUploader();
    edit(SLUG, "d1");
    up.notifyChanged();
    await clock.advance(0);
    expect(sessionUploads()).toHaveLength(1);
    // the same changed code, touched again: the same nodes and radius
    up.notifyChanged();
    await clock.advance(UPLOAD_INTERVAL_MS);
    up.notifyChanged();
    await clock.advance(UPLOAD_INTERVAL_MS);
    expect(sessionUploads()).toHaveLength(1);
    expect(requestsTo(/\/uploads$/)).toHaveLength(1);
  });

  it("an edit that is undone updates the change set to empty", async () => {
    const up = makeUploader();
    const original = readFileSync(join(fx.dir, SLUG), "utf8");
    edit(SLUG, "u");
    up.notifyChanged();
    await clock.advance(0);
    writeFileSync(join(fx.dir, SLUG), original);
    up.notifyChanged();
    await clock.advance(UPLOAD_INTERVAL_MS);
    expect(sessionUploads()).toHaveLength(2);
    expect(fake?.state.changeSets.get(changeSetIdForSession(REPO, up.sessionId))?.nodes).toEqual([]);
  });

  it("a payload the server fails to load after accepting it is sent again, and one that loaded is not", async () => {
    let failures = 1;
    const flaky: typeof fetch = async (input, init) => {
      if (init?.method !== "GET" || !/\/v1\/uploads\/[0-9a-f]{24}$/.test(new URL(String(input)).pathname)) {
        return recording(input, init);
      }
      if (failures > 0) {
        failures -= 1;
        seen.push({ method: "GET", path: new URL(String(input)).pathname, body: undefined });
        return new Response(
          JSON.stringify({
            status: "failed",
            error: "load failed",
            parts: { total: 1, received: 1, done: 0, failed: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return recording(input, init);
    };
    const up = makeUploader({ fetch: flaky });
    edit(SLUG, "r");
    up.notifyChanged();
    await clock.advance(0);
    expect(requestsTo(/\/uploads$/)).toHaveLength(1);
    expect(errors).toEqual(["session upload failed"]);
    up.notifyChanged(); // nothing changed, but the first payload never loaded
    await clock.advance(UPLOAD_INTERVAL_MS);
    expect(requestsTo(/\/uploads$/)).toHaveLength(2);
    expect(fake?.state.changeSets.has(changeSetIdForSession(REPO, up.sessionId))).toBe(true);
    up.notifyChanged(); // it loaded: the same payload is not sent a third time
    await clock.advance(UPLOAD_INTERVAL_MS);
    expect(requestsTo(/\/uploads$/)).toHaveLength(2);
  });

  const statusReply = (status: string, left: { n: number }): typeof fetch => {
    return async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === "GET" && /\/v1\/uploads\/[0-9a-f]{24}$/.test(path) && left.n > 0) {
        left.n -= 1;
        seen.push({ method: "GET", path, body: undefined });
        return new Response(
          JSON.stringify({ status, parts: { total: 1, received: 1, done: 0, failed: 0 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return recording(input, init);
    };
  };

  it("a status that stays loading for five reads counts as not sent: the next upload sends it again, on the fake clock", async () => {
    const left = { n: 5 };
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    try {
      const up = makeUploader({ fetch: statusReply("loading", left) });
      edit(SLUG, "l");
      up.notifyChanged();
      const run = up.flush();
      for (let waits = 0; waits < 4; waits++) {
        const deadline = Date.now() + 10_000;
        while (clock.pending() === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
        await clock.advance(500);
      }
      await run;
      expect(left.n).toBe(0); // five reads, all loading
      expect(requestsTo(/\/v1\/uploads\/[0-9a-f]{24}$/)).toHaveLength(5);
      expect(requestsTo(/\/uploads$/)).toHaveLength(1);
      expect(errors).toEqual([]);
      up.notifyChanged(); // the same payload, but it never reported done
      await clock.advance(UPLOAD_INTERVAL_MS);
      expect(requestsTo(/\/uploads$/)).toHaveLength(2);
      up.notifyChanged(); // it is done now: nothing to send
      await clock.advance(UPLOAD_INTERVAL_MS);
      expect(requestsTo(/\/uploads$/)).toHaveLength(2);
      // The waits between reads used the injected timer, never a real one.
      expect(timeouts.mock.calls.filter(([, ms]) => ms === 500)).toEqual([]);
    } finally {
      timeouts.mockRestore();
    }
  });

  it("a superseded upload is logged under the failure limit and sent again by the next upload", async () => {
    const up = makeUploader({ fetch: statusReply("superseded", { n: 3 }) });
    edit(SLUG, "x");
    up.notifyChanged();
    await clock.advance(0);
    expect(errors).toEqual(["session upload superseded"]);
    up.notifyChanged();
    await clock.advance(UPLOAD_INTERVAL_MS);
    up.notifyChanged();
    await clock.advance(UPLOAD_INTERVAL_MS);
    expect(errors).toEqual(["session upload superseded"]); // once in 10 minutes
    expect(requestsTo(/\/uploads$/).length).toBeGreaterThan(1);
  });

  it("a git index that cannot be copied builds nothing and uploads nothing, never a change set of the whole repo", async () => {
    const index = join(fx.dir, ".git", "index");
    rmSync(index);
    mkdirSync(index); // a directory where the index file should be: statSync works, the copy fails
    const up = makeUploader();
    edit(SLUG, "i");
    up.notifyChanged();
    await clock.advance(0);
    expect(sessionUploads()).toHaveLength(0);
    expect(requestsTo(/\/uploads$/)).toHaveLength(0);
    expect(errors).toEqual(["session upload failed"]);
  });

  it("after a 402 logs the server's message once and makes no further upload request", async () => {
    let asked = 0;
    const refusing: typeof fetch = async (input, init) => {
      if (!/\/uploads$/.test(new URL(String(input)).pathname)) return recording(input, init);
      asked += 1;
      return new Response(JSON.stringify({ error: "plan_required", message: "not for `this`\nrepo" }), {
        status: 402,
        headers: { "content-type": "application/json", "x-codeplumb-protocol-max": "6" },
      });
    };
    const up = makeUploader({ fetch: refusing });
    edit(SLUG, "p1");
    up.notifyChanged();
    await clock.advance(0);
    expect(asked).toBe(1);
    const sent = seen.length;
    edit(SLUG, "p2");
    up.notifyChanged();
    expect(clock.pending()).toBe(0);
    await clock.advance(10 * UPLOAD_INTERVAL_MS);
    await up.flush();
    await up.close();
    expect(asked).toBe(1);
    expect(seen).toHaveLength(sent);
    expect(errors).toEqual([]);
    expect(infos).toEqual([
      "the team server refused the session upload, so no more are sent: not for this repo",
    ]);
  });

  it("no hook imports or names the uploader", () => {
    const hooks = join(dirname(fileURLToPath(import.meta.url)), "../../cli/src/hooks");
    const files = readdirSync(hooks, { recursive: true, withFileTypes: true }).filter(
      (e) => e.isFile() && /\.(ts|tsx|js|mjs)$/.test(e.name),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(readFileSync(join(f.parentPath, f.name), "utf8"), f.name).not.toContain("sessionUpload");
    }
  });

  it("(e) close() sends a close with merged false and no head_sha", async () => {
    const up = makeUploader();
    edit(SLUG, "e");
    up.notifyChanged();
    await clock.advance(0);
    const id = changeSetIdForSession(REPO, up.sessionId);
    await up.close();
    expect(fake?.state.closed).toEqual([{ id, repo: REPO, merged: false }]);
    const sent = requestsTo(/\/close$/);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]?.body as string)).toEqual({ merged: false });
    expect(fake?.state.changeSets.has(id)).toBe(false);
    await up.close(); // a second call is the same close
    expect(requestsTo(/\/close$/)).toHaveLength(1);
  });

  it("(e) close() resolves within 2 s when the server hangs, and sends nothing when nothing was uploaded", async () => {
    const hanging: typeof fetch = (input, init) => {
      if (String(input).endsWith("/close")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      return recording(input, init);
    };
    const up = makeUploader({ fetch: hanging, setTimer: undefined as never });
    edit(SLUG, "h");
    up.notifyChanged();
    await up.flush();
    expect(sessionUploads()).toHaveLength(1);
    const started = Date.now();
    await up.close();
    const took = Date.now() - started;
    expect(took).toBeLessThan(CLOSE_LIMIT_MS + 500);

    const idle = makeUploader({ setTimer: undefined as never });
    await idle.close();
    expect(requestsTo(/\/close$/)).toHaveLength(0);
  });

  it("(f) a 500 from the server does not reject a concurrent tool call, and the failure is logged once in 10 minutes", async () => {
    const failing: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && /\/uploads$/.test(new URL(String(input)).pathname)) {
        seen.push({ method: "POST", path: new URL(String(input)).pathname, body: undefined });
        return new Response(JSON.stringify({ error: "invalid", message: "boom" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return fetch(input, init);
    };
    conn = await connect({ dir: fx.dir, env, paths } as never, {
      env,
      log,
      sessionUpload: { fetch: failing, now: clock.now, setTimer: (fn, ms) => clock.setTimer(fn, ms) },
    });
    edit(SLUG, "f");
    expect((await call(conn.client, "codeplumb_browse", { target: "." })).isError).toBe(false); // sets the timer
    // The upload runs and fails while another tool call is in flight.
    const [during] = await Promise.all([
      call(conn.client, "codeplumb_browse", { target: "." }),
      clock.advance(0),
    ]);
    expect(during.isError).toBe(false);
    expect(requestsTo(/\/uploads$/).length).toBeGreaterThanOrEqual(1);
    expect(errors.filter((e) => e === "session upload failed")).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      edit(SLUG, `f${i}`);
      expect((await call(conn.client, "codeplumb_browse", { target: "." })).isError).toBe(false);
      await clock.advance(UPLOAD_INTERVAL_MS);
    }
    expect(requestsTo(/\/uploads$/).length).toBeGreaterThan(1);
    expect(errors.filter((e) => e === "session upload failed")).toHaveLength(1);
    await clock.advance(10 * 60_000);
    edit(SLUG, "f-late");
    await call(conn.client, "codeplumb_browse", { target: "." });
    await clock.advance(UPLOAD_INTERVAL_MS);
    expect(errors.filter((e) => e === "session upload failed")).toHaveLength(2);
  });

  it("(g) the begin request and every record pass assertNoSource, and no source text is sent", async () => {
    const up = makeUploader();
    edit(SLUG, "g");
    edit(DATE, "g2");
    up.notifyChanged();
    await clock.advance(0);
    expect(sessionUploads()).toHaveLength(1);
    const sent = seen.filter((s) => s.body !== undefined);
    expect(sent.length).toBeGreaterThanOrEqual(2); // begin and at least one part
    for (const s of sent) {
      expect(s.body, s.path).not.toContain(MARKER);
      expect(s.body, s.path).not.toContain("Marker(a: number)");
      for (const line of (s.body as string).split("\n")) {
        if (line !== "") expect(() => assertNoSource(JSON.parse(line))).not.toThrow();
      }
    }
    // Every field of the header record is one the schema lists, and none is a path of this machine.
    const header = sessionUploads()[0]?.parts.get(1)?.[0] as Record<string, unknown>;
    expect(Object.keys(header).sort()).toEqual(
      [
        "base_branch",
        "created_at",
        "estimated",
        "head_ref",
        "head_sha",
        "id",
        "links",
        "owner",
        "ref",
        "source",
        "state",
        "t",
        "updated_at",
      ].sort(),
    );
    for (const s of sent) {
      expect(s.body, s.path).not.toContain(fx.dir);
      expect(s.body, s.path).not.toContain(data);
    }
  });

  it("(h) a server that advertises the earlier protocol gets no upload, and the client says so once", async () => {
    await fake?.close();
    fake = await startFakeServer({ tokens: [USER_TOKEN], repo: REPO, protocolMax: 2 });
    writeCredential(
      fake.url,
      { token: USER_TOKEN, user: LOGIN, expires_at: "2099-01-01T00:00:00.000Z" },
      env,
    );
    await configure(true);
    const up = makeUploader();
    edit(SLUG, "h");
    up.notifyChanged();
    await clock.advance(0);
    edit(DATE, "h2");
    up.notifyChanged();
    await clock.advance(UPLOAD_INTERVAL_MS);
    expect(sessionUploads()).toHaveLength(0);
    expect(requestsTo(/\/uploads/)).toHaveLength(0);
    expect(requestsTo(/\/parts\//)).toHaveLength(0);
    expect(infos.filter((i) => i.includes("session change sets"))).toHaveLength(1);
    expect(errors).toEqual([]);
    await up.close();
    expect(requestsTo(/\/close$/)).toHaveLength(0);
  });

  it("(i) two starts draw different session ids, made from the random bytes alone", async () => {
    const a = makeUploader();
    const b = makeUploader();
    expect(a.sessionId).toMatch(/^[0-9a-f]{12}$/);
    expect(b.sessionId).toMatch(/^[0-9a-f]{12}$/);
    expect(a.sessionId).not.toBe(b.sessionId);

    // The same bytes give the same id in another checkout with another path, user and data dir: nothing else enters.
    const bytes = new Uint8Array(16).map((_, i) => i * 7);
    const first = makeUploader({ randomBytes: () => bytes });
    const other = await materializeFixture("pnpm-turbo");
    try {
      const otherPaths = resolvePaths(other.dir, { ...env, HOME: join(data, "elsewhere") });
      const second = createSessionUploader({
        paths: otherPaths,
        log,
        env: { ...env, HOME: join(data, "elsewhere"), USER: "someone-else", LOGNAME: "someone-else" },
        openStore: () => openStoreFor(otherPaths),
        randomBytes: () => bytes,
      });
      expect(second.sessionId).toBe(first.sessionId);
      await second.close();
    } finally {
      await other.cleanup();
    }
  });
});

describe("the server, with the key on", () => {
  it("uploads after a tool call that follows an edit, and closes when the server is closed", async () => {
    const server = createServer({
      cwd: fx.dir,
      env,
      log,
      sessionUpload: { fetch: recording, now: clock.now, setTimer: (fn, ms) => clock.setTimer(fn, ms) },
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    edit(SLUG, "s");
    expect((await call(client, "codeplumb_browse", { target: "." })).isError).toBe(false);
    await clock.advance(0);
    expect(sessionUploads()).toHaveLength(1);
    const id = heldId();
    expect(id).toMatch(/^cs:session:fixture\/pnpm-turbo:[0-9a-f]{12}$/);
    await client.close();
    await closeServer(server);
    expect(fake?.state.closed).toEqual([{ id, repo: REPO, merged: false }]);
  });

  it("with the key off, a tool call starts no timer and sends nothing", async () => {
    await configure(false);
    conn = await connect({ dir: fx.dir, env, paths } as never, {
      env,
      sessionUpload: { fetch: recording, now: clock.now, setTimer: (fn, ms) => clock.setTimer(fn, ms) },
    });
    edit(SLUG, "k");
    expect((await call(conn.client, "codeplumb_browse", { target: "." })).isError).toBe(false);
    expect(clock.pending()).toBe(0);
    expect(seen).toEqual([]);
  });
});
