import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { args: string[]; opts: { timeout?: number } }[] = [];
let timedOut = false;

vi.mock("node:child_process", () => ({
  spawnSync: (_cmd: string, args: string[], opts: { timeout?: number }) => {
    calls.push({ args, opts });
    return timedOut
      ? { status: null, stdout: null, error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) }
      : { status: 0, stdout: "abc123\n" };
  },
}));

const {
  baseReader,
  GATE_GIT_TIMEOUT_MS,
  GIT_TIMEOUT_MS,
  GitError,
  readBlobs,
  resolveBaseRef,
  resolveExplicitBase,
} = await import("./base.js");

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

describe("git timeouts of the gate", () => {
  it("passes the caller's timeout to every git call", () => {
    expect(GATE_GIT_TIMEOUT_MS).toBe(30_000);
    expect(resolveExplicitBase("/x", "main", GATE_GIT_TIMEOUT_MS)).toBe("abc123");
    const r = baseReader("/x", "main", GATE_GIT_TIMEOUT_MS);
    r.prefetch(["a.ts"]);
    r.read("b.ts");
    expect(calls.map((c) => c.args[2])).toContain("merge-base");
    expect(calls.map((c) => c.args[2])).toContain("cat-file");
    for (const c of calls) expect(c.opts.timeout).toBe(GATE_GIT_TIMEOUT_MS);
  });

  it("throws on a timed-out git call instead of reading it as no base", () => {
    timedOut = true;
    const failed = "git rev-parse timed out after 30 s";
    expect(() => resolveExplicitBase("/x", "main", GATE_GIT_TIMEOUT_MS)).toThrow(failed);
    expect(() => resolveBaseRef("/x", undefined, GATE_GIT_TIMEOUT_MS)).toThrow(GitError);
    expect(() => baseReader("/x", "main", GATE_GIT_TIMEOUT_MS)).toThrow(failed);
    expect(() => readBlobs("/x", ["HEAD:a.ts"], GATE_GIT_TIMEOUT_MS)).toThrow(
      "git cat-file timed out after 30 s",
    );
  });
});
