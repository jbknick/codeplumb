import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendCatches,
  CATCH_LOG,
  CATCH_LOG_MAX_BYTES,
  CATCH_LOG_OLD,
  catchKey,
  catchSession,
  markStale,
  parseSince,
  readCatches,
  recordStop,
  summarize,
} from "./log.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeplumb-catchlog-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const T0 = Date.parse("2026-12-01T00:00:00Z");
const f = (check: string, p: string, identity = "x", reprompted = true) => ({
  check,
  path: p,
  identity,
  reprompted,
});

describe("catch log, keys written by v0.15.0 (group rule ids, not names)", () => {
  const now = (identity: string) => ({
    ...f("boundary", "a.ts", identity),
    legacyIdentity: "orders>catalog:a.ts>b.ts",
  });
  it("an open catch under the rule-id identity is the same catch: not logged twice", () => {
    recordStop(dir, "s1", [f("boundary", "a.ts", "orders>catalog:a.ts>b.ts")], ["a.ts"], T0);
    recordStop(dir, "s1", [now("Orders>Catalog:a.ts>b.ts")], ["a.ts"], T0 + 1000);
    expect(readCatches(dir).map((x) => x.event)).toEqual(["caught"]);
  });
  it("an open rule-id catch resolves once the finding is gone", () => {
    recordStop(dir, "s1", [f("boundary", "a.ts", "orders>catalog:a.ts>b.ts")], ["a.ts"], T0);
    recordStop(dir, "s1", [], ["a.ts"], T0 + 1000);
    expect(readCatches(dir).map((x) => x.event)).toEqual(["caught", "fixed"]);
  });
  it("a rule-id catch whose finding is still there is not marked fixed", () => {
    recordStop(dir, "s1", [f("boundary", "a.ts", "orders>catalog:a.ts>b.ts")], ["a.ts"], T0);
    recordStop(dir, "s1", [now("Orders>Catalog:a.ts>b.ts")], ["a.ts"], T0 + 1000);
    expect(readCatches(dir).some((x) => x.event === "fixed")).toBe(false);
  });
});

describe("catch log", () => {
  it("marks a cycle fixed when any member file is re-checked and the cycle is gone", () => {
    const cycle = { ...f("cycle", "a.ts", "a.ts|b.ts"), members: ["a.ts", "b.ts"] };
    recordStop(dir, "s1", [cycle], ["a.ts"], T0);
    recordStop(dir, "s1", [], ["b.ts"], T0 + 1000);
    expect(readCatches(dir).map((x) => x.event)).toEqual(["caught", "fixed"]);
  });

  it("records caught then fixed across two Stops of one session", () => {
    recordStop(dir, "s1", [f("boundary", "a.ts"), f("import", "b.ts")], ["a.ts", "b.ts"], T0);
    // b.ts re-checked and clean; a.ts not re-checked, so still open
    recordStop(dir, "s1", [], ["b.ts"], T0 + 1000);
    const e = readCatches(dir);
    expect(e.map((x) => [x.check, x.event])).toEqual([
      ["boundary", "caught"],
      ["import", "caught"],
      ["import", "fixed"],
    ]);
    expect(e[0]?.session).toBe(catchSession("s1"));
    expect(e[0]?.key).toBe(catchKey("boundary", "a.ts", "x"));
    expect(e[0]?.key).toMatch(/^[0-9a-f]{16}$/);
    const s = summarize(e);
    expect(s.total).toEqual({ caught: 2, fixed: 1, fixRate: 50, reprompted: 2 });
  });

  it("does not log a still-open finding again, and does not fix another session's key", () => {
    recordStop(dir, "s1", [f("cycle", "a.ts")], ["a.ts"], T0);
    recordStop(dir, "s1", [f("cycle", "a.ts")], ["a.ts"], T0 + 1);
    recordStop(dir, "s2", [], ["a.ts"], T0 + 2);
    expect(readCatches(dir).map((x) => x.event)).toEqual(["caught"]);
  });

  it("accepts any finding kind", () => {
    recordStop(dir, "s1", [f("rules", "x.ts", "text", false)], ["x.ts"], T0);
    expect(summarize(readCatches(dir)).checks.map((c) => c.check)).toEqual(["rules"]);
  });

  it("marks keys stale after 24 h on the next Stop or stats call", () => {
    recordStop(dir, "s1", [f("duplicate", "a.ts")], ["a.ts"], T0);
    recordStop(dir, "s2", [], ["z.ts"], T0 + 25 * 3600_000);
    expect(readCatches(dir).map((x) => x.event)).toEqual(["caught", "stale"]);
    recordStop(dir, "s3", [f("duplicate", "c.ts")], [], T0 + 26 * 3600_000);
    expect(markStale(dir, T0 + 60 * 3600_000)).toBe(1);
    expect(markStale(dir, T0 + 61 * 3600_000)).toBe(0);
    // stale is not counted as fixed
    expect(summarize(readCatches(dir)).total.fixed).toBe(0);
  });

  it("rotates past 5 MB keeping one old file, and writes mode 0600", () => {
    const file = path.join(dir, CATCH_LOG);
    fs.writeFileSync(file, "x".repeat(CATCH_LOG_MAX_BYTES + 1));
    fs.writeFileSync(path.join(dir, CATCH_LOG_OLD), "older\n");
    appendCatches(dir, [
      {
        ts: new Date(T0).toISOString(),
        session: "s",
        check: "cycle",
        key: "k",
        path: "p",
        event: "caught",
        reprompted: true,
      },
    ]);
    expect(fs.statSync(path.join(dir, CATCH_LOG_OLD)).size).toBe(CATCH_LOG_MAX_BYTES + 1);
    expect(fs.readFileSync(file, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readCatches(dir)).toHaveLength(1);
  });

  it("never throws on an unwritable logs dir", () => {
    const blocker = path.join(dir, "file");
    fs.writeFileSync(blocker, "");
    expect(() => recordStop(path.join(blocker, "logs"), "s", [f("cycle", "a")], [], T0)).not.toThrow();
  });

  it("summarizes by check with a window, first catch and top 5 paths", () => {
    recordStop(
      dir,
      "s1",
      [f("boundary", "a.ts"), f("boundary", "a.ts", "y"), f("cycle", "b.ts", "x", false)],
      [],
      T0,
    );
    recordStop(dir, "s1", [], ["a.ts"], T0 + 1000);
    for (const p of ["c", "d", "e", "g"]) recordStop(dir, "s9", [f("import", `${p}.ts`)], [], T0 + 2000);
    const all = summarize(readCatches(dir));
    expect(all.firstCatch).toBe(new Date(T0).toISOString());
    expect(all.topPaths).toHaveLength(5);
    expect(all.topPaths[0]).toEqual({ path: "a.ts", caught: 2 });
    expect(all.checks.find((c) => c.check === "boundary")).toEqual({
      check: "boundary",
      caught: 2,
      fixed: 2,
      fixRate: 100,
      reprompted: 2,
    });
    expect(summarize(readCatches(dir), T0 + 1500).total.caught).toBe(4);
  });

  it("parses --since", () => {
    expect(parseSince("all")).toBeUndefined();
    expect(parseSince("7d", 8 * 86_400_000)).toBe(86_400_000);
    expect(() => parseSince("7h")).toThrow(/invalid --since/);
  });

  it("imports no network module", () => {
    const src = fs.readFileSync(new URL("./log.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/node:(http|https|net|dgram|tls|dns)|\bfetch\s*\(|from "undici"/);
  });
});

describe("catch log writes that go wrong", () => {
  it("starts on a new line after a cut-off last line, so the next catch is still read", () => {
    recordStop(dir, "s1", [f("boundary", "a.ts"), f("import", "b.ts")], ["a.ts", "b.ts"], T0);
    const file = path.join(dir, CATCH_LOG);
    const whole = fs.readFileSync(file);
    fs.writeFileSync(file, whole.subarray(0, whole.length - 20)); // the second line is cut in half
    expect(readCatches(dir)).toHaveLength(1);

    recordStop(dir, "s2", [f("duplicate", "c.ts")], ["c.ts"], T0 + 1000);
    const read = readCatches(dir);
    expect(read.map((e) => [e.check, e.event])).toEqual([
      ["boundary", "caught"],
      ["duplicate", "caught"],
    ]);
    // The cut line stays one unreadable line of its own.
    expect(fs.readFileSync(file, "utf8").split("\n").filter(Boolean)).toHaveLength(3);
  });

  it("reports a write that fails to onError and does not throw", () => {
    const file = path.join(dir, CATCH_LOG);
    fs.writeFileSync(file, "", { mode: 0o400 });
    if (process.getuid?.() === 0) return; // root writes to a read-only file
    const messages: string[] = [];
    expect(() =>
      recordStop(dir, "s1", [f("boundary", "a.ts")], ["a.ts"], T0, (m) => messages.push(m)),
    ).not.toThrow();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/catch log not written \(EACCES\): 1 entry dropped/);
  });
});

describe("catch log of a workspace", () => {
  const inApi = { ...f("duplicate", "a.ts"), repo: "api" };
  const events = () => readCatches(dir).map((e) => e.event);

  it("closes a catch only by a check of its own repo", () => {
    recordStop(dir, "s1", [inApi], [{ path: "a.ts", repo: "api" }], T0);
    recordStop(dir, "s1", [], [{ path: "a.ts", repo: "web" }], T0 + 1000);
    expect(events()).toEqual(["caught"]);
    recordStop(dir, "s1", [], [{ path: "a.ts", repo: "api" }], T0 + 2000);
    expect(events()).toEqual(["caught", "fixed"]);
  });

  it("keeps a catch open when the check did not run in its repo, whatever ran in another", () => {
    recordStop(dir, "s1", [inApi], [{ path: "a.ts", repo: "api" }], T0);
    const checked = [
      { path: "a.ts", repo: "api" },
      { path: "a.ts", repo: "web" },
    ];
    recordStop(dir, "s1", [], checked, T0 + 1000, undefined, [
      { check: "duplicate", path: "a.ts", repo: "api" },
    ]);
    expect(events()).toEqual(["caught"]);
    // Not run in another repo does not hold it open.
    recordStop(dir, "s1", [], checked, T0 + 2000, undefined, [
      { check: "duplicate", path: "a.ts", repo: "web" },
    ]);
    expect(events()).toEqual(["caught", "fixed"]);
  });
});
