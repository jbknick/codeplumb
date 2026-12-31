import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import {
  type CodePlumbConfig,
  type CodePlumbPaths,
  cachedEmbedder,
  type Embedder,
  LONG_CREATE_WAIT_MS,
  loadConfig,
  openStore,
  resetStaleStore,
  type Store,
} from "@codeplumb/core";
import { HttpError, handleApi } from "./api.js";
import { MAX_DISMISS_BODY_BYTES, putDismiss } from "./dismiss.js";
import { estimateWrite, isEstimateWrite, MAX_ESTIMATE_BODY_BYTES } from "./estimates.js";
import { MAX_LAYOUT_BODY_BYTES, putLayout } from "./layout.js";
import { isOverlayWrite, MAX_OVERLAY_BODY_BYTES, overlayWrite } from "./overlay.js";
import { type RefreshResult, runRefresh, singleFlight, staleInfo } from "./refresh.js";
import {
  acquireLock,
  createStateFile,
  ExplorerAlreadyRunning,
  type ExplorerState,
  findRunningExplorer,
  inspectExplorer,
  removeStateFile,
} from "./state.js";
import { isLastViewWrite, isTeamPublish, MAX_TEAM_BODY_BYTES, putLastView, teamPublish } from "./team.js";
import type { ApiContext } from "./types.js";
import { buildExplorerUrl } from "./url.js";
import { clearHealthCache } from "./views/health.js";
import { clearReviewCache } from "./views/review.js";

export {
  ExplorerAlreadyRunning,
  type ExplorerState,
  ExplorerUnresponsive,
  findRunningExplorer,
  stateFilePath,
} from "./state.js";

export interface ExplorerServerOptions {
  paths: CodePlumbPaths;
  /** Port to bind on 127.0.0.1; 0 (default) lets the OS pick. */
  port?: number;
  /** Directory holding the Vite build. Default: none (a placeholder page is served). */
  staticDir?: string;
  /** Inject a store (tests); otherwise `paths.dbPath` is opened and closed with the server. */
  store?: Store;
  config?: CodePlumbConfig;
  /** Default: the embedding model if it is already cached. Tests pass a fake or `async () => undefined`. */
  getEmbedder?: () => Promise<Embedder | undefined>;
  /** Test hook: awaited by a refresh between its writes and its final read of the index. */
  afterWrites?: () => Promise<void>;
  /** Write `<dataDir>/explorer.json` (default true). */
  writeStateFile?: boolean;
  /**
   * Close the server after this many ms without a request (the detached explorer holds a ~640 MB embedding model
   * once a search ran, so it must not live forever). Default: never.
   */
  idleTimeoutMs?: number;
  /** Called after an idle close has finished (the CLI exits the process here). */
  onIdle?: () => void;
}

export interface ExplorerServer {
  port: number;
  token: string;
  url: string;
  server: Server;
  close(): Promise<void>;
}

export const cookieName = (port: number): string => `codeplumb_t_${port}`;

/**
 * Sent with every HTML response. Same-origin scripts only (Vite emits module scripts and an ES worker as
 * same-origin files); inline styles are allowed because React sets `style` attributes; `blob:` covers the
 * layout Web Worker and WebGL texture uploads; everything else is closed.
 */
export const HTML_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");
const REFERRER_POLICY = "no-referrer";
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const LAYOUT_ROUTE = /^\/api\/layout\/[^/]+$/;
const DISMISS_ROUTE = "/api/dismiss";
const REFRESH_ROUTE = "/api/refresh";
const MAX_REFRESH_BODY_BYTES = 1024;
/** Responses that carry `stale: { files }` (spec section 11 (c)). */
const STALE_ROUTE = /^\/api\/(meta|view\/[^/]+)$/;

/** Reads a request body up to `limit` bytes; rejects with a 413 HttpError beyond that. */
function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, "Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": REFERRER_POLICY,
  });
  res.end(data);
}

const PLACEHOLDER = `<!doctype html><meta charset="utf-8"><title>CodePlumb</title><body style="font-family:system-ui;padding:2rem"><h1>CodePlumb</h1><p>The explorer UI is not built yet. The JSON API is available under <code>/api/</code>.</p>`;

function serveStatic(res: ServerResponse, staticDir: string | undefined, pathname: string): void {
  const respondPlaceholder = () => {
    res.writeHead(200, {
      "content-type": MIME[".html"] as string,
      "cache-control": "no-store",
      "referrer-policy": REFERRER_POLICY,
      "content-security-policy": HTML_CSP,
      "x-content-type-options": "nosniff",
    });
    res.end(PLACEHOLDER);
  };
  if (!staticDir || !existsSync(staticDir)) return void respondPlaceholder();
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return void sendJson(res, 400, { error: "Bad path" });
  }
  if (rel.includes("\0")) return void sendJson(res, 400, { error: "Bad path" });
  const root = realpathSync(staticDir);
  let file = path.join(root, path.normalize(`/${rel}`));
  let real: string | undefined;
  try {
    real = realpathSync(file);
  } catch {
    real = undefined;
  }
  if (real && (real === root || !real.startsWith(root + path.sep))) real = undefined; // outside or directory root
  if (real && !statSync(real).isFile()) real = undefined;
  if (!real) {
    // SPA fallback for extension-less routes; missing assets are 404.
    if (path.extname(rel)) return void sendJson(res, 404, { error: "Not found" });
    file = path.join(root, "index.html");
    if (!existsSync(file)) return void respondPlaceholder();
    real = realpathSync(file);
  }
  const type = MIME[path.extname(real).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, {
    "content-type": type,
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
    "referrer-policy": REFERRER_POLICY,
    ...(type === MIME[".html"] ? { "content-security-policy": HTML_CSP } : {}),
  });
  createReadStream(real).pipe(res);
}

/**
 * Starts the server. With a state file (the default) the whole start runs under `explorer.lock`, so concurrent
 * starters take turns (this also keeps them from opening the database together) and a loser that finds a live
 * explorer answers before it opens anything.
 */
export async function startExplorerServer(opts: ExplorerServerOptions): Promise<ExplorerServer> {
  if (opts.writeStateFile === false) return startLocked(opts);
  mkdirSync(opts.paths.dataDir, { recursive: true, mode: 0o700 });
  const release = await acquireLock(opts.paths);
  try {
    const found = await inspectExplorer(opts.paths); // removes an unreadable file or one of a dead process
    if (found.kind === "state") throw new ExplorerAlreadyRunning(found.state.port, found.state.pid);
    return await startLocked(opts);
  } finally {
    release();
  }
}

/** Identity of the file at `file` (device and inode), or undefined when it does not exist. */
function fileKey(file: string): string | undefined {
  try {
    const st = statSync(file);
    return `${st.dev}:${st.ino}`;
  } catch {
    return undefined;
  }
}

async function startLocked(opts: ExplorerServerOptions): Promise<ExplorerServer> {
  const { paths } = opts;
  const ownsStore = !opts.store;
  if (ownsStore) resetStaleStore(paths);
  // Only the open at start waits for a store that is being created; a reopen happens while a request waits.
  const openOwn = (createWaitMs?: number): Store =>
    openStore(paths.dbPath, {
      overlayPath: paths.overlayPath,
      repo: paths.repo,
      ...(createWaitMs === undefined ? {} : { createWaitMs }),
    });
  const firstKey = ownsStore ? fileKey(paths.dbPath) : undefined; // taken before the open, so a swap in between is seen
  const first = opts.store ?? openOwn(LONG_CREATE_WAIT_MS);
  const config = opts.config ?? loadConfig(paths);
  const token = randomBytes(32).toString("base64url");
  // `store` is replaced when the database file is deleted or swapped for another one (`ensureCurrentStore`).
  const ctx: ApiContext = { store: first, paths, config, getEmbedder: opts.getEmbedder ?? cachedEmbedder() };
  let openedKey = firstKey;
  /** The refresh in flight, if any: it may still hold the handle that is being replaced. */
  let refreshing: Promise<unknown> | undefined;
  /**
   * The explorer holds the database open, so a deleted or replaced `codeplumb.db` would keep being served from the old
   * inode while the CLI builds a new one. Before each API request the file is compared with the one that was opened:
   * a deleted file answers 503 with a message (nothing stale is shown as live), a replaced one is opened again.
   */
  const ensureCurrentStore = (): void => {
    if (!ownsStore) return;
    const now = fileKey(paths.dbPath);
    if (now === undefined)
      throw new HttpError(
        503,
        "The index database was deleted. Run `codeplumb init` to build it again, then reload this page",
      );
    if (now === openedKey) return;
    let next: Store;
    try {
      next = openOwn();
    } catch {
      throw new HttpError(
        503,
        "The index database was replaced and cannot be opened. Run `codeplumb map` again",
      );
    }
    const old = ctx.store;
    ctx.store = next;
    openedKey = now;
    clearReviewCache();
    clearHealthCache();
    const closeOld = (): void => {
      try {
        old.close();
      } catch {
        // the old handle points at a deleted file; nothing to save
      }
    };
    // A refresh that started on the old handle finishes before it is closed.
    if (refreshing) void refreshing.then(closeOld, closeOld);
    else closeOld();
  };
  let port = 0;
  // A refresh changes the graph the review view walked, so its cached impacts are dropped too.
  const refresh = singleFlight<RefreshResult>(() => {
    const run = runRefresh(paths, () => ctx.store, opts.afterWrites).finally(() => {
      clearReviewCache();
      clearHealthCache();
      if (refreshing === run) refreshing = undefined;
    });
    refreshing = run;
    return run;
  });
  const withStale = (pathname: string, body: unknown): unknown =>
    STALE_ROUTE.test(pathname) && typeof body === "object" && body !== null
      ? { ...body, stale: staleInfo(paths, ctx.store) }
      : body;

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    try {
      const host = `127.0.0.1:${port}`;
      // DNS-rebinding guard: applies to every request.
      if (req.headers.host !== host) return void sendJson(res, 403, { error: "Bad Host" });
      const url = new URL(req.url ?? "/", `http://${host}`);
      const layoutPut = req.method === "PUT" && LAYOUT_ROUTE.test(url.pathname);
      const dismissPut = req.method === "PUT" && url.pathname === DISMISS_ROUTE;
      const refreshPost = req.method === "POST" && url.pathname === REFRESH_ROUTE;
      const overlayOp = isOverlayWrite(req.method ?? "", url.pathname);
      const teamOp = isTeamPublish(req.method ?? "", url.pathname);
      const lastViewPut = isLastViewWrite(req.method ?? "", url.pathname);
      const estimateOp = isEstimateWrite(req.method ?? "", url.pathname);
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        !layoutPut &&
        !dismissPut &&
        !refreshPost &&
        !overlayOp &&
        !teamOp &&
        !lastViewPut &&
        !estimateOp
      ) {
        res.setHeader("allow", "GET, HEAD");
        return void sendJson(res, 405, { error: "Method not allowed" });
      }

      if (url.pathname.startsWith("/api/") || url.pathname === "/api") {
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== `http://${host}`) {
          return void sendJson(res, 403, { error: "Bad Origin" });
        }
        const header = req.headers["x-codeplumb-token"];
        const supplied =
          (Array.isArray(header) ? header[0] : header) ?? parseCookies(req.headers.cookie)[cookieName(port)];
        if (!supplied || !safeEqual(supplied, token))
          return void sendJson(res, 403, { error: "Missing or bad token" });
        ensureCurrentStore();
        if (layoutPut || dismissPut || refreshPost || overlayOp || teamOp || lastViewPut || estimateOp) {
          let run: (body: unknown) => unknown;
          let limit: number;
          if (overlayOp) {
            limit = MAX_OVERLAY_BODY_BYTES;
            const method = req.method ?? "";
            run = (body) => overlayWrite(ctx, method, url.pathname, body);
          } else if (estimateOp) {
            limit = MAX_ESTIMATE_BODY_BYTES;
            const method = req.method ?? "";
            run = (body) => estimateWrite(ctx, method, url.pathname, body);
          } else if (lastViewPut) {
            limit = MAX_TEAM_BODY_BYTES;
            run = (body) => putLastView(ctx, body);
          } else if (teamOp) {
            limit = MAX_TEAM_BODY_BYTES;
            const method = req.method ?? "";
            run = () => teamPublish(ctx, method, url.pathname);
          } else if (refreshPost) {
            limit = MAX_REFRESH_BODY_BYTES;
            run = () => refresh();
          } else if (dismissPut) {
            limit = MAX_DISMISS_BODY_BYTES;
            run = (body) => putDismiss(ctx, body);
          } else {
            let view: string;
            try {
              view = decodeURIComponent(url.pathname.slice("/api/layout/".length));
            } catch {
              return void sendJson(res, 400, { error: "Malformed id" });
            }
            limit = MAX_LAYOUT_BODY_BYTES;
            run = (body) => putLayout(ctx.store, view, body);
          }
          const noBody = req.method === "DELETE";
          if (!noBody && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
            return void sendJson(res, 415, { error: "Content-Type must be application/json" });
          }
          readBody(req, limit).then(
            (text) => {
              const fail = (err: unknown) => {
                if (err instanceof HttpError) return void sendJson(res, err.status, { error: err.message });
                if (err instanceof SyntaxError) return void sendJson(res, 400, { error: "Invalid JSON" });
                sendJson(res, 500, { error: "Internal error" });
              };
              try {
                const out = run(
                  noBody ? undefined : JSON.parse((refreshPost || teamOp) && text === "" ? "{}" : text),
                );
                // After the write, not before: a read made while the body was still coming in is old now.
                if (dismissPut || overlayOp) clearHealthCache();
                if (out instanceof Promise) out.then((b) => sendJson(res, 200, b), fail);
                else if (estimateOp && out === undefined)
                  res.writeHead(204, { "cache-control": "no-store" }).end();
                else sendJson(res, 200, out);
              } catch (err) {
                fail(err);
              }
            },
            (err: unknown) => {
              const tooLarge = err instanceof HttpError;
              sendJson(res, tooLarge ? err.status : 400, { error: tooLarge ? err.message : "Bad body" });
            },
          );
          return;
        }
        const body = handleApi(ctx, url.pathname, url.searchParams);
        if (body instanceof Promise) {
          body.then(
            (b) => sendJson(res, 200, withStale(url.pathname, b)),
            (err: unknown) => {
              if (err instanceof HttpError) return void sendJson(res, err.status, { error: err.message });
              sendJson(res, 500, { error: "Internal error" });
            },
          );
          return;
        }
        return void sendJson(res, 200, withStale(url.pathname, body));
      }

      // First load: `?t=<token>` sets the cookie and redirects to strip it (the #fragment survives).
      const t = url.searchParams.get("t");
      if (t !== null) {
        if (!safeEqual(t, token)) return void sendJson(res, 403, { error: "Bad token" });
        url.searchParams.delete("t");
        // Collapse leading slashes so `/.//evil.example/` (pathname `//evil.example/`) cannot become a
        // protocol-relative, off-site Location.
        const safePath = `/${url.pathname.replace(/^\/+/, "")}`;
        res.writeHead(302, {
          "set-cookie": `${cookieName(port)}=${token}; HttpOnly; SameSite=Strict; Path=/`,
          location: `${safePath}${url.search}`,
          "referrer-policy": REFERRER_POLICY,
          "cache-control": "no-store",
        });
        return void res.end();
      }
      serveStatic(res, opts.staticDir, url.pathname);
    } catch (err) {
      if (err instanceof HttpError) return void sendJson(res, err.status, { error: err.message });
      sendJson(res, 500, { error: "Internal error" });
    }
  };

  const server = createServer(handler);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(opts.port ?? 0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (err) {
    if (ownsStore) ctx.store.close();
    throw err;
  }
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Unexpected server address");
  port = addr.port;

  const writeState = opts.writeStateFile !== false;
  if (writeState) {
    mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    const state: ExplorerState = { port, token, pid: process.pid, startedAt: new Date().toISOString() };
    try {
      // The caller holds explorer.lock, so nobody else decides "no explorer runs" or writes explorer.json now.
      for (let attempt = 0; ; attempt++) {
        if (createStateFile(paths, state)) break;
        const found = await inspectExplorer(paths); // removes an unreadable file or one of a dead process
        if (found.kind === "state") throw new ExplorerAlreadyRunning(found.state.port, found.state.pid);
        if (attempt >= 20) throw new Error("explorer.json exists but cannot be read or replaced");
        if (found.kind === "young") await new Promise((r) => setTimeout(r, 100));
      }
    } catch (err) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      if (ownsStore) ctx.store.close();
      throw err;
    }
  }
  const removeState = () => removeStateFile(paths, token);

  let closed: Promise<void> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  const handle: ExplorerServer = {
    port,
    token,
    url: buildExplorerUrl({ port, token }),
    server,
    close() {
      closed ??= (async () => {
        if (idleTimer) clearInterval(idleTimer);
        if (writeState) removeState();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        if (ownsStore) ctx.store.close();
      })();
      return closed;
    },
  };
  const idleMs = opts.idleTimeoutMs;
  if (idleMs !== undefined && idleMs > 0) {
    let lastRequest = Date.now();
    let active = 0;
    server.on("request", (_req, res) => {
      active++;
      lastRequest = Date.now();
      res.once("close", () => {
        active--;
        lastRequest = Date.now();
      });
    });
    idleTimer = setInterval(
      () => {
        if (active === 0 && Date.now() - lastRequest >= idleMs) {
          void handle.close().finally(() => opts.onIdle?.());
        }
      },
      Math.max(10, Math.min(Math.floor(idleMs / 4), 30_000)),
    );
    idleTimer.unref();
  }
  return handle;
}

export interface RunningExplorer {
  port: number;
  token: string;
  url: string;
  reused: boolean;
  /** Present only when this call started the server. */
  server?: ExplorerServer;
}

/** One server per worktree: reuse the one in `explorer.json` if it answers, else start a new one. */
export async function startOrReuseExplorer(opts: ExplorerServerOptions): Promise<RunningExplorer> {
  const existing = await findRunningExplorer(opts.paths);
  if (existing) {
    if (opts.port !== undefined && opts.port > 0 && existing.port !== opts.port) {
      throw new Error(
        `Explorer is already running on port ${existing.port} (requested port ${opts.port}); stop it or omit --port to reuse it`,
      );
    }
    return {
      port: existing.port,
      token: existing.token,
      url: buildExplorerUrl({ port: existing.port, token: existing.token }),
      reused: true,
    };
  }
  let server: ExplorerServer;
  try {
    server = await startExplorerServer(opts);
  } catch (err) {
    // Lost the race for explorer.json: serve nothing, hand back the winner.
    if (err instanceof ExplorerAlreadyRunning) {
      const w = await findRunningExplorer(opts.paths);
      if (w) {
        return {
          port: w.port,
          token: w.token,
          url: buildExplorerUrl({ port: w.port, token: w.token }),
          reused: true,
        };
      }
    }
    throw err;
  }
  return { port: server.port, token: server.token, url: server.url, reused: false, server };
}
