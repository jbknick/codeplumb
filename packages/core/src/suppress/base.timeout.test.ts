import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { args: string[]; opts: { timeout?: number } }[] = [];
let timedOut = false;

vi.mock("node:child_process", () => ({
  spawnSync: (_cmd: string, args: string[], opts: { timeout?: number }) => {
    calls.push({ args, opts });
    return timedOut
      ? { status: null, stdout: null, error: new Error("ETIMEDOUT") }
      : { status: 0, stdout: "abc123\n" };
  },
}));

const { baseReader, resolveBaseRef, GIT_TIMEOUT_MS } = await import("./base.js");

beforeEach(() => {
  calls.length = 0;
  timedOut = false;
});

describe("git timeouts", () => {
  it("passes a timeout of about 500 ms to every git call", () => {
    expect(GIT_TIMEOUT_MS).toBe(500);
    const r = baseReader("/x");
    r.read("a.ts");
    expect(calls.length).toBeGreaterThan(1);
    for (const c of calls) expect(c.opts.timeout).toBe(500);
  });

  it("treats a timed-out git call as no base and no file", () => {
    timedOut = true;
    expect(resolveBaseRef("/x")).toBeUndefined();
    const r = baseReader("/x");
    expect(r.ref).toBeUndefined();
    expect(r.read("a.ts")).toBeUndefined();
  });
});
