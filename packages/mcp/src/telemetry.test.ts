import { setTelemetry } from "@codeplumb/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { InvalidInputError } from "./envelope.js";
import { closeServer, createServer } from "./server.js";
import { makeRepo, type Repo, silentLog } from "./testkit.js";
import type { Tool } from "./tool.js";

let repo: Repo;
beforeEach(() => {
  repo = makeRepo();
  repo.env = { ...repo.env, CODEPLUMB_TELEMETRY: "", CI: "", DO_NOT_TRACK: "" };
});
afterEach(() => repo.cleanup());

const tool = (name: string, run: Tool["run"]): Tool =>
  ({ name, description: name, inputSchema: { q: z.string().optional() }, run }) as unknown as Tool;
const TOOLS = [
  tool("codeplumb_good", async () => ({ ok: true })),
  tool("codeplumb_bad", async () => {
    throw new InvalidInputError("no such file /Users/sam/secret.ts");
  }),
];

async function session(fetch: typeof globalThis.fetch, key?: string) {
  const server = createServer({
    cwd: repo.dir,
    env: repo.env,
    version: "9.9.9",
    tools: TOOLS,
    log: silentLog,
    telemetry: { fetch, setTimer: () => () => {}, ...(key === undefined ? {} : { key }) },
  });
  const client = new Client({ name: "claude-code", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = (name: string) => client.callTool({ name, arguments: { q: "private words" } });
  await call("codeplumb_good");
  await call("codeplumb_good");
  await call("codeplumb_bad");
  return server;
}
const okFetch = () => vi.fn<typeof fetch>(async () => new Response("{}"));

describe("usage analytics of the MCP server", () => {
  it("sends one event per tool and per error code at close, and no argument, path or message", async () => {
    setTelemetry(true, repo.env);
    const fetch = okFetch();
    await closeServer(await session(fetch, "phc_test"));
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = String(fetch.mock.calls[0]?.[1]?.body);
    const { batch } = JSON.parse(body) as { batch: { event: string; properties: Record<string, unknown> }[] };
    expect(batch.map((e) => [e.event, e.properties.tool, e.properties.calls ?? e.properties.count])).toEqual([
      ["plugin_session_started", undefined, undefined],
      ["plugin_tool_used", "codeplumb_good", 2],
      ["plugin_tool_used", "codeplumb_bad", 1],
      ["plugin_tool_failed", "codeplumb_bad", 1],
    ]);
    expect(batch[3]?.properties).toMatchObject({ error: "invalid_input", agent: "claude-code" });
    for (const secret of ["private words", "secret", "sam", repo.dir, repo.paths.repo]) {
      expect(batch.map((e) => JSON.stringify(e.properties)).join()).not.toContain(secret);
    }
  });

  it("sends nothing after an opt-out made while the server runs", async () => {
    setTelemetry(true, repo.env);
    const fetch = okFetch();
    const server = await session(fetch, "phc_test");
    setTelemetry(false, repo.env);
    await closeServer(server);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends nothing from source, where there is no key", async () => {
    setTelemetry(true, repo.env);
    const fetch = okFetch();
    await closeServer(await session(fetch));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("closes within its limit when PostHog hangs", async () => {
    setTelemetry(true, repo.env);
    const fetch = vi.fn<typeof globalThis.fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const server = await session(fetch, "phc_test");
    const start = Date.now();
    await closeServer(server);
    expect(Date.now() - start).toBeLessThan(2500);
  });
});
