import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { request } from "node:http";
import { loadConfig, resolvePaths } from "@codeplumb/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type ExplorerServer, startExplorerServer } from "./index.js";
import { fixtureStore } from "./testkit.js";

// Each read of the health numbers gets its own `sha`, so a cached one is told apart from a new one.
let reads = 0;
vi.mock("@codeplumb/core", async (original) => ({
  ...(await original<typeof import("@codeplumb/core")>()),
  healthOfCheckout: () => ({ repo: "r", sha: String(++reads), committed_at: "", scopes: [] }),
}));

const fixture = fixtureStore("pnpm-turbo");
let server: ExplorerServer;

beforeAll(async () => {
  execFileSync("git", ["init", "-q"], { cwd: fixture.dir });
  const paths = resolvePaths(fixture.dir, {
    ...process.env,
    HOME: fixture.dir,
    CLAUDE_PLUGIN_DATA: fixture.dir,
  });
  server = await startExplorerServer({
    store: fixture.store,
    paths,
    config: loadConfig(paths),
    writeStateFile: false,
  });
});

afterAll(async () => {
  await server.close();
  fixture.store.close();
  rmSync(fixture.dir, { recursive: true, force: true });
});

/** A request whose body is sent by the caller. */
function open(method: string, path: string) {
  const req = request({
    host: "127.0.0.1",
    port: server.port,
    path,
    method,
    headers: {
      host: `127.0.0.1:${server.port}`,
      "x-codeplumb-token": server.token,
      "content-type": "application/json",
    },
  });
  const response = new Promise<{ status: number; body: string }>((ok, fail) => {
    req.on("error", fail);
    req.on("response", (res) => {
      let body = "";
      res.on("data", (c: Buffer) => {
        body += c.toString();
      });
      res.on("end", () => ok({ status: res.statusCode ?? 0, body }));
    });
  });
  return { req, response };
}

const health = async () => {
  const { req, response } = open("GET", "/api/health");
  req.end();
  return JSON.parse((await response).body).sha as string;
};

describe("GET /api/health during a write", () => {
  it("does not keep the numbers read while a PUT was still coming in", async () => {
    const put = open("PUT", "/api/overlay/hidden");
    const body = JSON.stringify({ selectors: [] });
    put.req.write(body.slice(0, 5));
    const during = await health();
    expect(await health()).toBe(during);
    put.req.end(body.slice(5));
    expect((await put.response).status).toBe(200);
    expect(await health()).not.toBe(during);
  });
});
