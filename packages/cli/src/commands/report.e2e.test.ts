import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CatchEntry, resolvePaths } from "@codeplumb/core";
import { FIELD_SINCE } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

/** One below the protocol version that introduced drift counts (`FIELD_SINCE.drift_counts`): an older server. */
const BELOW_COUNTS = (FIELD_SINCE.drift_counts ?? 1) - 1;

// The flow: a copy of fixtures/pnpm-turbo with a seeded catch log, linked to a fake team server behind a recording
// proxy. The built CLI (`pnpm build` first) sends counts only from `report send` and `team pull`, only when the switch is on.

interface MaterializedFixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "../../../../plugin/dist/cli.js");
const USER_TOKEN = "tok-user-e2e";

/** The previous and the current UTC month of the real clock, which the built CLI reads. */
const NOW = new Date();
const CUR = NOW.toISOString().slice(0, 7);
const PREV = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);

const entry = (
  event: CatchEntry["event"],
  month: string,
  check: string,
  key: string,
  path: string,
): CatchEntry => ({
  ts: `${month}-02T${event === "caught" ? "10:00" : "10:30"}:00.000Z`,
  session: "feedfacefeedface",
  check,
  key,
  path,
  event,
  reprompted: true,
});
// Every key is closed, so the command's stale pass adds nothing and the test does not depend on the date.
const seeded: CatchEntry[] = [PREV, CUR].flatMap((m, i) => [
  entry("caught", m, "boundary", `1a2b3c4d5e6f70${i}1`, "packages/ui/src/card0.ts"),
  entry("fixed", m, "boundary", `1a2b3c4d5e6f70${i}1`, "packages/ui/src/card0.ts"),
  entry("caught", m, "duplicate", `9f8e7d6c5b4a30${i}1`, "packages/utils/src/slug.ts"),
  entry("fixed", m, "duplicate", `9f8e7d6c5b4a30${i}1`, "packages/utils/src/slug.ts"),
]);

interface Run {
  code: number | null;
  out: string;
  err: string;
}
interface Proxy {
  url: string;
  requests: string[];
  countsBodies: string[];
  close(): Promise<void>;
}

let fx: MaterializedFixture;
let home: string;
let pluginData: string;
let fake: FakeServer;
let proxy: Proxy;

/** Forwards to the fake server and remembers every request line and every counts body. */
async function recordingProxy(target: string): Promise<Proxy> {
  const requests: string[] = [];
  const countsBodies: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push(`${req.method} ${req.url}`);
      if (req.url?.endsWith("/counts")) countsBodies.push(body.toString("utf8"));
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string" && k !== "host" && k !== "content-length") headers[k] = v;
      }
      const t = new URL(target);
      const u = new URL(req.url ?? "/", target);
      if (u.origin !== t.origin) {
        res.writeHead(400);
        res.end();
        return;
      }
      const up = httpRequest(
        {
          hostname: t.hostname,
          port: t.port,
          path: `${u.pathname}${u.search}`,
          method: req.method,
          headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, {
            "content-type": upRes.headers["content-type"] ?? "application/json",
            "x-codeplumb-protocol-max": String(upRes.headers["x-codeplumb-protocol-max"] ?? "1"),
          });
          upRes.pipe(res);
        },
      );
      up.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      up.end(body.length > 0 ? body : undefined);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    countsBodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function codeplumb(args: string[], stdin?: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn("node", [cli, ...args], {
      cwd: fx.dir,
      env: {
        ...(process.env as Record<string, string>),
        HOME: home,
        CLAUDE_PLUGIN_DATA: pluginData,
        CODEPLUMB_SERVER: "",
        CODEPLUMB_ORG: "",
        CODEPLUMB_TOKEN: USER_TOKEN,
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(stdin ?? "");
  });
}

const STOP_INPUT = JSON.stringify({
  session_id: "e2e-session",
  hook_event_name: "Stop",
  stop_hook_active: false,
});

async function setup(opts: { protocolMax?: number } = {}): Promise<void> {
  const paths = resolvePaths(fx.dir, { HOME: home, CLAUDE_PLUGIN_DATA: pluginData });
  fake = await startFakeServer({ repo: paths.repo, tokens: [USER_TOKEN], ...opts });
  proxy = await recordingProxy(fake.url);
  mkdirSync(paths.logsDir, { recursive: true });
  appendFileSync(join(paths.logsDir, "catches.jsonl"), seeded.map((e) => `${JSON.stringify(e)}\n`).join(""));
  writeFileSync(paths.configPath, JSON.stringify({ team: { server: proxy.url, org: "acme" } }));
}

beforeAll(() => {
  if (!existsSync(cli)) throw new Error("plugin/dist/cli.js is missing: run `pnpm build` first");
});
beforeEach(async () => {
  fx = await materializeFixture("pnpm-turbo");
  home = mkdtempSync(join(tmpdir(), "codeplumb-send-home-"));
  pluginData = mkdtempSync(join(tmpdir(), "codeplumb-send-data-"));
});
afterEach(async () => {
  await proxy.close();
  await fake.close();
  await fx.cleanup();
  rmSync(home, { recursive: true, force: true });
  rmSync(pluginData, { recursive: true, force: true });
});

const countsRequests = (): string[] => proxy.requests.filter((r) => r.includes("/counts"));

describe("counts are sent by report send and team pull only (built CLI)", () => {
  it("with the switch off, team pull, report send and a Stop hook make no counts request", async () => {
    await setup();
    const pull = await codeplumb(["team", "pull"]);
    expect(pull.code).toBe(0);
    expect(pull.out).toMatch(/^pulled: \d+ open changes\n$/);
    const send = await codeplumb(["report", "send"]);
    expect(send).toEqual({ code: 0, out: "counts are off (team.counts): nothing sent\n", err: "" });
    await codeplumb(["hook", "stop"], STOP_INPUT);
    console.log(`request log (switch off):\n${proxy.requests.join("\n")}`);
    expect(countsRequests()).toEqual([]);
    expect(fake.state.counts()).toEqual([]);
  });

  it("with the switch on, report send stores two bodies equal to the dry-run lines", async () => {
    await setup();
    expect((await codeplumb(["config", "set", "team.counts", "true"])).code).toBe(0);
    const send = await codeplumb(["report", "send"]);
    expect(send.code).toBe(0);
    expect(send.out).toMatch(new RegExp(`^sent ${PREV}: \\d+ rows\\nsent ${CUR}: \\d+ rows\\n$`));
    const dryPrev = await codeplumb(["report", "counts", "--dry-run", "--month", PREV]);
    const dryCur = await codeplumb(["report", "counts", "--dry-run", "--month", CUR]);
    console.log(`sent:\n${send.out}`);
    expect(proxy.countsBodies).toEqual([dryPrev.out.trimEnd(), dryCur.out.trimEnd()]);
    expect(fake.state.counts().map((c) => c.month)).toEqual([PREV, CUR]);
  });

  it("with the switch on, a Stop hook still makes no counts request", async () => {
    await setup();
    await codeplumb(["config", "set", "team.counts", "true"]);
    await codeplumb(["hook", "stop"], STOP_INPUT);
    console.log(`request log (switch on, Stop hook):\n${proxy.requests.join("\n") || "(no requests)"}`);
    expect(countsRequests()).toEqual([]);
    expect(fake.state.counts()).toEqual([]);
  });

  it("a server below the counts protocol gets no counts and the protocol line is printed", async () => {
    await setup({ protocolMax: BELOW_COUNTS });
    await codeplumb(["config", "set", "team.counts", "true"]);
    const send = await codeplumb(["report", "send"]);
    expect(send).toEqual({
      code: 0,
      out: `counts: not sent (server protocol ${BELOW_COUNTS})\n`,
      err: "",
    });
    expect(countsRequests()).toEqual([]);
    expect(fake.state.counts()).toEqual([]);
  });
});
