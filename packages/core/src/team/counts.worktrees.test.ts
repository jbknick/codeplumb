// Counts from several worktrees of one repository: each send leaves the worktree's rows in the ledger and sends the sum.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DriftCounts } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendCatches, type CatchEntry } from "../catchlog/log.js";
import type { CodePlumbConfig } from "../config/index.js";
import { repoCounts, writeLedger } from "../driftcounts/ledger.js";
import { type CodePlumbPaths, resolvePaths } from "../paths/index.js";
import { resetTeamProtocolCache } from "./client.js";
import { sendDriftCounts } from "./counts.js";

const REPO = "acme/storefront";
const TOKEN = "tok-user-9f3a";
const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const CUR = "2026-12";

let tmp: string;
let env: NodeJS.ProcessEnv;
let fake: FakeServer;
let a: CodePlumbPaths;
let b: CodePlumbPaths;

const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    stdio: "ignore",
  });
};

/** `n` closed catches of this month, so a send's stale pass changes nothing. */
function caught(paths: CodePlumbPaths, n: number, repo?: string): void {
  const entries = Array.from({ length: n }, (_, i): CatchEntry => {
    const key = `${paths.worktreeHash}-${repo ?? ""}-${i}`;
    return {
      ts: "2026-12-03T10:00:00.000Z",
      session: "feedfacefeedface",
      check: "boundary",
      key,
      path: "src/one.ts",
      event: "caught",
      reprompted: true,
      ...(repo === undefined ? {} : { repo }),
    };
  });
  appendCatches(paths.logsDir, [...entries, ...entries.map((e) => ({ ...e, event: "fixed" as const }))]);
}

const config = (): CodePlumbConfig =>
  ({
    team: {
      server: fake.url,
      org: "acme",
      upload: { descriptions: true, working: false },
      counts: true,
    },
  }) as unknown as CodePlumbConfig;

const send = (paths: CodePlumbPaths, extra: { fetch?: typeof fetch; now?: number } = {}) =>
  sendDriftCounts(paths, config(), {
    env,
    now: () => extra.now ?? NOW,
    ...(extra.fetch === undefined ? {} : { fetch: extra.fetch }),
  });

/** The caught boundary crossings the server holds for this month. */
const held = (): number => {
  const payload = fake.state
    .counts()
    .filter((c) => c.month === CUR)
    .at(-1) as DriftCounts | undefined;
  return (payload?.rows ?? [])
    .filter((r) => r.check === "crossings" && r.event === "caught")
    .reduce((n, r) => n + r.count, 0);
};

const ledgerFiles = (): string[] => {
  const root = path.join(env.HOME as string, ".codeplumb", "counts");
  return (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".json"))
    .map((f) => path.join(root, f));
};

beforeEach(async () => {
  resetTeamProtocolCache();
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-counts-worktrees-")));
  env = {
    HOME: path.join(tmp, "home"),
    CLAUDE_PLUGIN_DATA: path.join(tmp, "data"),
    CODEPLUMB_CREDENTIALS_FILE: path.join(tmp, "credentials.json"),
    CODEPLUMB_INSTALL_FILE: path.join(tmp, "install-id"),
    CODEPLUMB_TOKEN: TOKEN,
  };
  const main = path.join(tmp, "storefront");
  fs.mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  git(main, "remote", "add", "origin", `https://github.com/${REPO}.git`);
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "-q", path.join(tmp, "task"), "-b", "task");
  a = resolvePaths(main, env);
  b = resolvePaths(path.join(tmp, "task"), env);
  fake = await startFakeServer({ tokens: [TOKEN], repo: REPO });
});
afterEach(async () => {
  await fake.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("counts from several worktrees", () => {
  it("sends the sum from either worktree, and sending twice changes nothing", async () => {
    expect([a.repo, b.repo]).toEqual([REPO, REPO]);
    expect(a.logsDir).not.toBe(b.logsDir);
    caught(a, 2);
    caught(b, 3);
    await send(a);
    expect(held()).toBe(2);
    await send(b);
    expect(held()).toBe(5);
    await send(a);
    expect(held()).toBe(5);
    await send(a);
    expect(held()).toBe(5);
  });

  it("a worktree with no catches does not reduce what was sent, and a removed one stays counted", async () => {
    caught(a, 2);
    await send(a);
    await send(b);
    expect(held()).toBe(2);
    fs.rmSync(a.root, { recursive: true, force: true });
    await send(b);
    expect(held()).toBe(2);
  });

  it("sends again when another worktree sent while its request was on the way", async () => {
    caught(a, 2);
    caught(b, 3);
    let raced = false;
    const racing: typeof fetch = async (input, init) => {
      if (!raced && String(init?.body).includes(`"month":"${CUR}"`)) {
        raced = true;
        await send(b); // arrives first, with the sum; this older request then arrives after it
      }
      return fetch(input, init);
    };
    await send(a, { fetch: racing });
    expect(held()).toBe(5);
  });

  it("keeps the counts of a log that was deleted, as an uninstall does", async () => {
    caught(a, 2);
    await send(a);
    fs.rmSync(a.dataDir, { recursive: true, force: true });
    caught(a, 1);
    await send(a);
    expect(held()).toBe(3);
  });

  it("sends again when another send from the same worktree saw more of the log", async () => {
    caught(a, 2);
    let raced = false;
    const racing: typeof fetch = async (input, init) => {
      if (!raced && String(init?.body).includes(`"month":"${CUR}"`)) {
        raced = true;
        caught(a, 3); // the same keys again plus one more: three catches more in the log
        await send(a);
      }
      return fetch(input, init);
    };
    await send(a, { fetch: racing });
    expect(held()).toBe(5);
  });

  it("gives two creators at once the same id", () => {
    const team = { server: fake.url, org: "acme" };
    const write = () => writeLedger(a, team, CUR, []);
    const link = fs.linkSync;
    const spy = vi.spyOn(fs, "linkSync").mockImplementationOnce((from, to) => {
      write(); // the other creator, between this one's temporary file and its link
      link(from, to);
    });
    try {
      write();
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
    const id = fs.readFileSync(path.join(a.logsDir, "ledger-id"), "utf8");
    expect(ledgerFiles().map((f) => path.basename(f))).toEqual([`${id}.json`]);
    expect(fs.readdirSync(a.logsDir).filter((n) => n.startsWith("ledger-id"))).toEqual(["ledger-id"]);
  });

  it.each([
    ["an empty", ""],
    ["an invalid", "not-an-id"],
  ])("replaces %s id file and sends again", async (_name, text) => {
    caught(a, 2);
    const file = path.join(a.logsDir, "ledger-id");
    fs.writeFileSync(file, text);
    await send(a);
    expect(held()).toBe(2);
    expect(fs.readFileSync(file, "utf8")).toMatch(/^[0-9a-f]{16}$/);
    expect(fs.readdirSync(a.logsDir).filter((n) => n.startsWith("ledger-id"))).toEqual(["ledger-id"]);
  });

  it("keeps files with check, group, event and count only, readable by their owner only", async () => {
    caught(a, 1);
    await send(a);
    const files = ledgerFiles();
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      for (const row of JSON.parse(fs.readFileSync(file, "utf8")) as object[]) {
        expect(Object.keys(row).sort()).toEqual(["check", "count", "event", "group"]);
      }
    }
  });

  it("deletes the months before the previous one", async () => {
    await send(a);
    await send(a, { now: Date.parse("2027-01-05T00:00:00.000Z") });
    expect([...new Set(ledgerFiles().map((f) => path.basename(path.dirname(f))))].sort()).toEqual([
      "2026-12",
      "2027-01",
    ]);
  });

  it("keeps each team's ledger apart", async () => {
    caught(a, 2);
    await send(a);
    const other = repoCounts({
      paths: b,
      team: { server: fake.url, org: "other" },
      month: CUR,
      install: "0".repeat(16),
      entries: [],
    });
    expect(other.total.rows.every((r) => r.count === 0)).toBe(true);
  });

  it("in a workspace, whose log covers several repos, counts only the entries of the repo it sends", async () => {
    const workspace = { ...a, workspace: { file: path.join(tmp, "codeplumb-workspace.json"), repos: [] } };
    caught(workspace, 2, REPO);
    caught(workspace, 3, "acme/api");
    await send(workspace);
    expect(held()).toBe(2);
  });
});
