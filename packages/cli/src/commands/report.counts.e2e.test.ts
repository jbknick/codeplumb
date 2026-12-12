import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CatchEntry, resolvePaths } from "@codeplumb/core";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

// The flow: a copy of fixtures/pnpm-turbo with a seeded catch log, linked to a fake team server that sees every request.
// The built CLI (`pnpm build` first) must make none, whatever the switch says.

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

const MONTH = "2026-12";
const TS = "2026-12-05T10:00:00.000Z";
const FIXED = "2026-12-05T10:30:00.000Z";
const SESSION = "feedfacefeedface";
const entry = (event: CatchEntry["event"], check: string, key: string, path: string): CatchEntry => ({
  ts: event === "caught" ? TS : FIXED,
  session: SESSION,
  check,
  key,
  path,
  event,
  reprompted: true,
});
// No key is left open: the command marks an open key older than a day stale, and the test must not depend on the date.
const seeded: CatchEntry[] = [
  entry("caught", "boundary", "1a2b3c4d5e6f7a01", "packages/ui/src/card0.ts"),
  entry("caught", "boundary", "1a2b3c4d5e6f7a02", "packages/ui/src/card1.ts"),
  entry("caught", "boundary", "1a2b3c4d5e6f7a03", "packages/ui/src/card2.ts"),
  entry("fixed", "boundary", "1a2b3c4d5e6f7a01", "packages/ui/src/card0.ts"),
  entry("fixed", "boundary", "1a2b3c4d5e6f7a02", "packages/ui/src/card1.ts"),
  entry("stale", "boundary", "1a2b3c4d5e6f7a03", "packages/ui/src/card2.ts"),
  entry("caught", "duplicate", "9f8e7d6c5b4a3b01", "packages/utils/src/slug.ts"),
  entry("stale", "duplicate", "9f8e7d6c5b4a3b01", "packages/utils/src/slug.ts"),
];

interface Run {
  code: number | null;
  out: string;
  err: string;
}

let fx: MaterializedFixture;
let home: string;
let pluginData: string;
let fake: FakeServer;
let proxy: { url: string; requests: string[]; close(): Promise<void> };

/** Forwards to the fake server and remembers every request line. */
async function countingProxy(target: string) {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const t = new URL(target);
    const u = new URL(req.url ?? "/", target);
    if (u.origin !== t.origin) {
      res.writeHead(400);
      res.end();
      return;
    }
    const up = httpRequest(
      { hostname: t.hostname, port: t.port, path: `${u.pathname}${u.search}`, method: req.method },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502);
        upRes.pipe(res);
      },
    );
    up.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    up.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function codeplumb(args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn("node", [cli, ...args], {
      cwd: fx.dir,
      env: {
        ...(process.env as Record<string, string>),
        HOME: home,
        CLAUDE_PLUGIN_DATA: pluginData,
        CODEPLUMB_SERVER: "",
        CODEPLUMB_ORG: "",
        CODEPLUMB_TOKEN: "",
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
  });
}

beforeAll(() => {
  if (!existsSync(cli)) throw new Error("plugin/dist/cli.js is missing: run `pnpm build` first");
});

beforeEach(async () => {
  fx = await materializeFixture("pnpm-turbo");
  home = mkdtempSync(join(tmpdir(), "codeplumb-counts-home-"));
  pluginData = mkdtempSync(join(tmpdir(), "codeplumb-counts-data-"));
  const paths = resolvePaths(fx.dir, { HOME: home, CLAUDE_PLUGIN_DATA: pluginData });
  fake = await startFakeServer({ repo: paths.repo });
  proxy = await countingProxy(fake.url);
  mkdirSync(paths.logsDir, { recursive: true });
  appendFileSync(join(paths.logsDir, "catches.jsonl"), seeded.map((e) => `${JSON.stringify(e)}\n`).join(""));
  writeFileSync(paths.configPath, JSON.stringify({ team: { server: proxy.url, org: "acme" } }));
});
afterEach(async () => {
  await proxy.close();
  await fake.close();
  await fx.cleanup();
  rmSync(home, { recursive: true, force: true });
  rmSync(pluginData, { recursive: true, force: true });
});

const TABLE = [
  "CHECK         CAUGHT  FIXED  STALE",
  "crossings          3      2      1",
  "cycles             0      0      0",
  "duplicates         1      0      1",
  "suppressions       0      0      0",
].join("\n");
const footer = (state: "on" | "off"): string =>
  `Month: ${MONTH}. Local counts are ${state} for this machine (team.counts). Nothing is sent by this command.`;
const noRequests = (): void => {
  console.log(`fake server requests: ${proxy.requests.length}`);
  expect(proxy.requests).toEqual([]);
  expect(fake.state.counts()).toEqual([]);
  expect(fake.state.uploads.size).toBe(0);
};

describe("codeplumb report counts (built CLI)", () => {
  it("with the switch off: the table, the stderr line, and no request", async () => {
    const table = await codeplumb(["report", "counts", "--month", MONTH]);
    expect(table).toEqual({ code: 0, out: `${TABLE}\n${footer("off")}\n`, err: "" });
    const dry = await codeplumb(["report", "counts", "--dry-run", "--month", MONTH]);
    expect(dry.code).toBe(0);
    expect(dry.err).toBe("team.counts is off: nothing is sent\n");
    expect(dry.out.endsWith("\n")).toBe(true);
    noRequests();
  });

  it("with the switch on: no stderr, the same bytes twice, the on footer, and no request", async () => {
    const set = await codeplumb(["config", "set", "team.counts", "true"]);
    expect(set.code).toBe(0);
    const a = await codeplumb(["report", "counts", "--dry-run", "--month", MONTH]);
    const b = await codeplumb(["report", "counts", "--dry-run", "--month", MONTH]);
    expect(a.err).toBe("");
    expect(a.out).toBe(b.out);
    expect(Object.keys(JSON.parse(a.out))).toEqual(["month", "source", "install", "rows"]);
    const table = await codeplumb(["report", "counts", "--month", MONTH]);
    expect(table.out).toBe(`${TABLE}\n${footer("on")}\n`);
    expect(table.err).toBe("");
    noRequests();
  });

  it("the dry-run bytes hold no path, file name or catch log key of the seeded log", async () => {
    const r = await codeplumb(["report", "counts", "--dry-run", "--month", MONTH]);
    expect(r.out).toContain('"check":"crossings"');
    for (const e of seeded) {
      expect(r.out).not.toContain(e.path);
      expect(r.out).not.toContain(e.path.split("/").at(-1) as string);
      expect(r.out).not.toContain(e.key);
      expect(r.out).not.toContain(e.session);
    }
    expect(r.out).not.toContain("packages/");
    noRequests();
  });
});
