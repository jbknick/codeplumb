import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { args: string[]; opts: { timeout?: number } }[] = [];
let timedOut = false;
/** The git subcommand whose output is more than the buffer holds. */
let overflows: string | undefined;

vi.mock("node:child_process", () => ({
  spawnSync: (_cmd: string, args: string[], opts: { timeout?: number }) => {
    calls.push({ args, opts });
    if (overflows !== undefined && args.includes(overflows))
      return { status: null, stdout: null, error: Object.assign(new Error("ENOBUFS"), { code: "ENOBUFS" }) };
    if (args.includes("ls-tree"))
      return { status: 0, stdout: `100644 blob abc123      12\t${args.at(-1)}\0` };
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
  overflows = undefined;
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

describe("output larger than the buffer", () => {
  it("is a file too large to read, not a git failure", () => {
    overflows = "cat-file";
    expect(readBlobs("/x", ["HEAD:a.bin"], GATE_GIT_TIMEOUT_MS).size).toBe(0);
    const r = baseReader("/x", "main", GATE_GIT_TIMEOUT_MS);
    r.prefetch(["a.bin"]);
    expect(r.read("a.bin")).toBeUndefined();
    expect(r.tooLarge("a.bin")).toBe(true);
    // A hook reader says nothing about sizes.
    expect(baseReader("/x", "main").tooLarge("a.bin")).toBe(false);
  });
});

describe("base reads of many files", () => {
  it("asks git about all of them in one call, then reads each once", () => {
    const paths = Array.from({ length: 500 }, (_, i) => `f${i}.ts`);
    const r = baseReader("/x", "main", GATE_GIT_TIMEOUT_MS);
    calls.length = 0;
    // The mock answers the last path of the call only, so that one is read.
    r.lookUp(paths);
    r.read("f499.ts");
    r.read("f499.ts");
    r.read("f0.ts");
    expect(calls.map((c) => c.args[c.args.includes("ls-tree") ? 3 : 2])).toEqual(["ls-tree", "cat-file"]);
  });
});
