// End to end: the bundled MCP server over real stdio uploads a session change set to the fake team server when
// `team.upload.working` is on, and closes it when stdin closes. Bundles packages/mcp/src/main.ts from source.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heal, resolvePaths, saveProjectConfig, writeCredential } from "@codeplumb/core";
import { assertNoSource, type ChangeSet } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const fixturePath = "../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ fixturePath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};
interface TestBundle {
  home: string;
  cleanup(): void;
}
const bundlePath = "../../../scripts/testBundle.js";
const { bundlePlugin } = (await import(/* @vite-ignore */ bundlePath)) as {
  bundlePlugin: (names: "mcp-server"[]) => Promise<TestBundle>;
};

const REPO = "fixture/pnpm-turbo";
const USER_TOKEN = "fake-user";
const SLUG = "packages/utils/src/slug.ts";

let bundle: TestBundle;
beforeAll(async () => {
  bundle = await bundlePlugin(["mcp-server"]);
}, 120_000);
afterAll(() => bundle?.cleanup());

interface Seen {
  method: string;
  path: string;
}

/** The target URL for a request line, or null when the line is not an origin-form path (`/a/b?c`) on the target. */
function upstreamUrlFor(target: string, requestLine: string | undefined): string | null {
  if (requestLine === undefined || !/^\/(?!\/)[\w\-.~!$&'()*+,;=:@%/?#[\]]*$/.test(requestLine)) return null;
  const base = new URL(target);
  if (new URL(requestLine, base).origin !== base.origin) return null;
  return `${base.origin}/${requestLine.slice(1)}`;
}

/** Forwards to the fake server and remembers each request's method and path. */
async function recordingProxy(
  target: string,
): Promise<{ url: string; seen: Seen[]; close(): Promise<void> }> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const h = req.headers;
      seen.push({ method: req.method ?? "", path: req.url ?? "" });
      const body = Buffer.concat(chunks);
      // Only a path on the target is forwarded: an absolute or protocol-relative request line is refused.
      const upstreamUrl = upstreamUrlFor(target, req.url);
      if (upstreamUrl === null) {
        res.writeHead(400);
        res.end();
        return;
      }
      const upstream = await fetch(upstreamUrl, {
        method: req.method,
        headers: Object.fromEntries(
          Object.entries(h).filter(([k]) => k !== "host" && typeof h[k] === "string"),
        ) as Record<string, string>,
        ...(body.length === 0 ? {} : { body }),
      });
      res.writeHead(upstream.status, Object.fromEntries(upstream.headers));
      res.end(Buffer.from(await upstream.arrayBuffer()));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

let fx: MaterializedFixture;
let data: string;
let env: NodeJS.ProcessEnv;
let fake: FakeServer;
let proxy: Awaited<ReturnType<typeof recordingProxy>>;
let child: ChildProcess | undefined;
let stdout = "";
let stderr = "";

beforeEach(async () => {
  stdout = "";
  stderr = "";
  fx = await materializeFixture("pnpm-turbo");
  fx.git(["remote", "add", "origin", `https://github.com/${REPO}.git`]);
  fx.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  fx.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  data = mkdtempSync(join(tmpdir(), "codeplumb-session-e2e-"));
  env = {
    ...process.env,
    HOME: join(data, "home"),
    CLAUDE_PLUGIN_DATA: data,
    CODEPLUMB_CREDENTIALS_FILE: join(data, "credentials.json"),
  };
  delete env.CODEPLUMB_SERVER;
  delete env.CODEPLUMB_ORG;
  delete env.CODEPLUMB_TOKEN;
  await heal(resolvePaths(fx.dir, env));
  fake = await startFakeServer({ tokens: [USER_TOKEN], repo: REPO });
  proxy = await recordingProxy(fake.url);
  writeCredential(
    proxy.url,
    { token: USER_TOKEN, user: "octo-dev", expires_at: "2099-01-01T00:00:00.000Z" },
    env,
  );
});

afterEach(async () => {
  child?.kill();
  child = undefined;
  await proxy.close();
  await fake.close();
  await fx.cleanup();
  rmSync(data, { recursive: true, force: true });
});

function configure(working: boolean): void {
  saveProjectConfig(resolvePaths(fx.dir, env), {
    team: { server: proxy.url, org: "acme", upload: { descriptions: true, working } },
  });
}

function start(): ChildProcess {
  child = spawn(process.execPath, [join(bundle.home, "dist/mcp-server.js")], {
    cwd: fx.dir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout?.setEncoding("utf8").on("data", (d: string) => {
    stdout += d;
  });
  child.stderr?.setEncoding("utf8").on("data", (d: string) => {
    stderr += d;
  });
  return child;
}

const send = (msg: object): boolean => (child?.stdin?.write(`${JSON.stringify(msg)}\n`) ?? false) as boolean;

async function until(done: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  if (!done()) throw new Error(`timed out waiting for ${what}; stderr: ${stderr}`);
}

const reply = async (id: number): Promise<Record<string, unknown>> => {
  let found: Record<string, unknown> | undefined;
  await until(
    () => {
      found = stdout
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .find((f) => f.id === id);
      return found !== undefined;
    },
    20_000,
    `a reply to ${id}`,
  );
  return found as Record<string, unknown>;
};

async function initialize(): Promise<void> {
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } },
  });
  await reply(1);
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
}

/** A tool call after an edit: the call heals the working layer, which is when the server schedules an upload. */
async function browse(id: number): Promise<void> {
  send({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "codeplumb_browse", arguments: { target: "." } },
  });
  const result = (await reply(id)).result as { isError?: boolean };
  expect(result.isError).toBeUndefined();
}

const editSlug = (): string => {
  const file = join(fx.dir, SLUG);
  const text = readFileSync(file, "utf8");
  const edited = text.replace(
    "const lower = input.toLowerCase();",
    "const lower = input.normalize('NFKD').toLowerCase();",
  );
  writeFileSync(file, edited);
  return edited;
};

const sentToTheServer = () => proxy.seen.filter((s) => /\/uploads|\/parts\/|\/close$/.test(s.path));

describe("the bundled MCP server over stdio, session change sets", () => {
  it("uploads a session change set after an edit and closes it within 2 s of stdin closing", async () => {
    configure(true);
    start();
    await initialize();
    const edited = editSlug();
    await browse(2);

    await until(() => fake.state.changeSets.size === 1, 20_000, "the uploaded change set");
    const [cs] = [...fake.state.changeSets.values()] as [ChangeSet];
    expect(cs.id).toMatch(/^cs:session:fixture\/pnpm-turbo:[0-9a-f]{12}$/);
    expect(cs).toMatchObject({
      repo: REPO,
      source: "session",
      state: "in_progress",
      owner: "octo-dev",
      head_ref: "main",
      base_branch: "main",
      head_sha: fx.git(["rev-parse", "HEAD"]).trim(),
    });
    expect(cs.ref).toBe(cs.id.slice(-12));
    expect(cs.nodes).toContain(`sym:${REPO}:${SLUG}#slugify`);
    expect(cs.nodes).toContain(`file:${REPO}:${SLUG}`);
    expect(fake.state.uploads.size).toBe(1);

    // Nothing from the file leaves the machine: no line of the edited file is in the begin request or any part.
    const upload = [...fake.state.uploads.values()][0];
    const records = [...(upload?.parts.values() ?? [])].flat();
    const wire = `${JSON.stringify(upload?.start)}\n${records.map((r) => JSON.stringify(r)).join("\n")}`;
    for (const record of records) expect(() => assertNoSource(record)).not.toThrow();
    for (const line of edited.split("\n").map((l) => l.trim())) {
      if (line.length >= 8) expect(wire, line).not.toContain(line);
    }
    expect(wire).not.toContain(fx.dir);
    expect(wire).not.toContain(data);

    // Stdin closes: the close arrives within 2 s and the process leaves.
    const exited = new Promise<number | null>((resolve) => child?.once("exit", resolve));
    const closedAt = Date.now();
    child?.stdin?.end();
    await until(() => fake.state.closed.length === 1, 2000, "the close request");
    expect(Date.now() - closedAt).toBeLessThan(2500);
    expect(fake.state.closed[0]).toEqual({ id: cs.id, repo: REPO, merged: false });
    expect(fake.state.changeSets.size).toBe(0);
    await exited;
  }, 120_000);

  it("with the key false the same edit produces no upload, no part and no close", async () => {
    configure(false);
    start();
    await initialize();
    editSlug();
    await browse(2);
    await new Promise((resolve) => setTimeout(resolve, 1500)); // an upload would start at once; give it the chance
    await browse(3);
    child?.stdin?.end();
    await new Promise<void>((resolve) => child?.once("exit", () => resolve()));
    expect(sentToTheServer()).toEqual([]);
    expect(fake.state.uploads.size).toBe(0);
    expect(fake.state.closed).toEqual([]);
  }, 120_000);
});
