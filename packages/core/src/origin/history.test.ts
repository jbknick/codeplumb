import { afterEach, describe, expect, it } from "vitest";
import { OriginError, OriginGitError, type runGit } from "./git.js";
import {
  type Budget,
  dependencyClosure,
  fileHistory,
  functionHistory,
  type HistoryNode,
  MAX_CLOSURE_NODES,
  parseLog,
  startBudget,
} from "./history.js";
import { buildIndexedHistory, CHAIN_FILES, type IndexedHistory } from "./testindex.js";
import type { HistoryStep } from "./testkit.js";

const made: IndexedHistory[] = [];
afterEach(() => {
  for (const h of made.splice(0)) h.cleanup();
});
async function scenario(steps: HistoryStep[]): Promise<IndexedHistory> {
  const h = await buildIndexedHistory(steps);
  made.push(h);
  return h;
}

const sha = (n: number) => n.toString(16).padStart(40, "0");
const node = (i: number, hop = 0): HistoryNode => ({
  id: `sym:r:f${i}.ts#f${i}`,
  name: `f${i}`,
  path: `f${i}.ts`,
  start: 1,
  end: 3,
  hop,
});
const logLine = (n: number) => `${sha(n)}\t${1700000000 + n}\tsubject ${n}\n`;

describe("parseLog", () => {
  it("reads sha, time and subject, and keeps tabs inside the subject", () => {
    expect(parseLog(`${logLine(1)}\n${sha(2)}\t5\ta\tb\n`)).toEqual([
      { sha: sha(1), at: 1700000001, subject: "subject 1" },
      { sha: sha(2), at: 5, subject: "a\tb" },
    ]);
  });

  it("ignores lines that are not a commit", () => {
    expect(parseLog(`junk\n${sha(1)}\tnope\tx\nshort\t5\tx\n`)).toEqual([]);
  });
});

describe("the pool", () => {
  /** A fake git that answers `log -L` by the number in the path, after a delay that makes later work finish first. */
  function fake(stats: { running: number; max: number }): typeof runGit {
    return async (_cwd, args) => {
      stats.running += 1;
      stats.max = Math.max(stats.max, stats.running);
      const n = Number(/f(\d+)\.ts/.exec(args.join(" "))?.[1]);
      await new Promise((r) => setTimeout(r, (12 - n) * 3));
      stats.running -= 1;
      return logLine(n);
    };
  }
  const nodes = Array.from({ length: 12 }, (_, i) => node(i));

  it("runs 4 calls at a time and merges in the order of the work, not of completion", async () => {
    const stats = { running: 0, max: 0 };
    const out = await functionHistory(startBudget({ runGit: fake(stats) }), {
      cwd: ".",
      base: sha(900),
      indexed: sha(901),
      targets: nodes,
      closure: [],
    });
    expect(stats.max).toBe(4);
    expect(out.map((r) => r.commits?.[0]?.sha)).toEqual(nodes.map((_, i) => sha(i)));
  });

  it("gives the same answer with a pool of 1, which never overlaps calls", async () => {
    const stats = { running: 0, max: 0 };
    const run = (b: Budget) =>
      functionHistory(b, { cwd: ".", base: sha(900), indexed: sha(901), targets: nodes, closure: [] });
    const one = await run(startBudget({ runGit: fake(stats), poolSize: 1 }));
    expect(stats.max).toBe(1);
    const four = await run(startBudget({ runGit: fake({ running: 0, max: 0 }) }));
    expect(one).toEqual(four);
  });
});

describe("limits", () => {
  const files = ["a.ts", "b.ts", "c.ts"];
  const run = (fake: typeof runGit, opts: Parameters<typeof startBudget>[0] = {}) =>
    fileHistory(startBudget({ runGit: fake, ...opts }), ".", sha(900), files);

  it("skips a call that outlasts its timeout, and the others still answer", async () => {
    const out = await run(
      (_cwd, args) => (args.includes("b.ts") ? new Promise(() => undefined) : Promise.resolve(logLine(1))),
      { callTimeoutMs: 40 },
    );
    expect(out.map((r) => r.commits === null)).toEqual([false, true, false]);
  });

  it("aborts the signal of a call that timed out", async () => {
    let aborted = false;
    await run(
      (_cwd, args, o) => {
        if (!args.includes("a.ts")) return Promise.resolve(logLine(1));
        o?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise(() => undefined);
      },
      { callTimeoutMs: 30 },
    );
    expect(aborted).toBe(true);
  });

  it("does not start calls once the deadline has passed", async () => {
    let calls = 0;
    const out = await run(
      () => {
        calls += 1;
        return Promise.resolve(logLine(1));
      },
      { maxSeconds: 0 },
    );
    expect(calls).toBe(0);
    expect(out.every((r) => r.commits === null)).toBe(true);
  });

  it("holds a running call to what is left of the deadline", async () => {
    const t0 = performance.now();
    const out = await run(() => new Promise(() => undefined), {
      maxSeconds: 0.05,
      callTimeoutMs: 60_000,
      poolSize: 3,
    });
    expect(out.every((r) => r.commits === null)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  it("skips a call that failed or printed too much, and rethrows anything else", async () => {
    const out = await run((_cwd, args) => {
      if (args.includes("a.ts"))
        return Promise.reject(new OriginGitError("git_failed", "log", "fatal: no such path"));
      if (args.includes("b.ts")) return Promise.reject(new OriginError("git_output_too_large", "big"));
      return Promise.resolve(logLine(1));
    });
    expect(out.map((r) => r.commits === null)).toEqual([true, true, false]);
    await expect(run(() => Promise.reject(new TypeError("bug")))).rejects.toThrow("bug");
  });
});

describe("with real git", () => {
  it("reads the history of a function at the base and of a file, newest first", async () => {
    const h = await scenario([
      { label: "a", message: "Initial (#1)", files: CHAIN_FILES },
      {
        label: "b",
        message: "Touch slug (#2)",
        files: { "src/slug.ts": `${CHAIN_FILES["src/slug.ts"]}// more\n` },
      },
      {
        label: "c",
        message: "Touch fold (#3)",
        files: { "src/fold.ts": `${CHAIN_FILES["src/fold.ts"]}// more\n` },
      },
    ]);
    const budget = startBudget();
    const slugify: HistoryNode = { id: "x", name: "slugify", path: "src/slug.ts", start: 2, end: 7, hop: 0 };
    const [fn] = await functionHistory(budget, {
      cwd: h.dir,
      base: h.shas.c as string,
      indexed: h.shas.c as string,
      targets: [slugify],
      closure: [],
    });
    expect(fn?.commits).toEqual([{ sha: h.shas.a, at: expect.any(Number), subject: "Initial (#1)" }]);
    const [file] = await fileHistory(budget, h.dir, h.shas.c as string, ["src/slug.ts"]);
    expect(file?.commits?.map((c) => c.sha)).toEqual([h.shas.b, h.shas.a]);
  });

  it("drops the commits between the base and the indexed commit from closure nodes only", async () => {
    const h = await scenario([
      { label: "a", message: "Initial (#1)", files: CHAIN_FILES },
      {
        label: "base",
        message: "Touch slug (#2)",
        files: { "src/slug.ts": `${CHAIN_FILES["src/slug.ts"]}// more\n` },
      },
      {
        label: "x",
        message: "Touch fold (#3)",
        files: { "src/fold.ts": `${CHAIN_FILES["src/fold.ts"]}// more\n` },
      },
    ]);
    const fold: HistoryNode = { id: "y", name: "fold", path: "src/fold.ts", start: 2, end: 6, hop: 1 };
    const [asClosure] = await functionHistory(startBudget(), {
      cwd: h.dir,
      base: h.shas.base as string,
      indexed: h.shas.x as string,
      targets: [],
      closure: [fold],
    });
    expect(asClosure?.commits?.map((c) => c.sha)).toEqual([h.shas.a]);
  });
});

describe("dependencyClosure", () => {
  const GRAPH = `export function a1(): number {
  return b();
}
export function a2(): number {
  return b();
}
export function b(): number {
  return c();
}
export function c(): number {
  return b();
}
export function d(): number {
  return a1();
}
export function h0(): number {
  return h1();
}
export function h1(): number {
  return h2();
}
export function h2(): number {
  return h3();
}
export function h3(): number {
  return h4();
}
export function h4(): number {
  return 1;
}
`;
  const FAN = `${Array.from({ length: 70 }, (_, i) => `export function g${String(i).padStart(2, "0")}(): number {\n  return ${i};\n}\n`).join("")}export function root(): number {
  return ${Array.from({ length: 70 }, (_, i) => `g${String(i).padStart(2, "0")}()`).join(" + ")};
}
`;
  const HELPERS = "export function onlyForTests(): number {\n  return 1;\n}\n";
  const WITH_TEST = `import { onlyForTests } from "./helper.test";\nexport function usesHelper(): number {\n  return onlyForTests();\n}\n`;

  const idOf = (h: IndexedHistory, file: string, name: string) => `sym:${h.store.repo()}:${file}#${name}`;
  const ids = (nodes: { id: string; hop: number }[]) =>
    nodes.map((n) => `${n.hop}:${n.id.slice(n.id.indexOf("#") + 1)}`);

  it("follows a chain to hop 3, once, in (hop, id) order, and stops there", async () => {
    const h = await scenario([{ label: "a", message: "Initial (#1)", files: { "src/graph.ts": GRAPH } }]);
    const closure = dependencyClosure(h.store, [{ id: idOf(h, "src/graph.ts", "h0") }]);
    expect(ids(closure.nodes)).toEqual(["1:h1", "2:h2", "3:h3"]);
    expect(closure.nodes[0]).toMatchObject({ name: "h1", path: "src/graph.ts", hop: 1 });
    expect(closure.nodes[0]?.end).toBeGreaterThan(closure.nodes[0]?.start as number);
    expect(closure.edgesUsed).toBe(3);
    expect(closure.edgesPrecise).toBe(0);
  });

  it("keeps a node reached by two targets once, survives a cycle, and never lists a target as a dependency", async () => {
    const h = await scenario([{ label: "a", message: "Initial (#1)", files: { "src/graph.ts": GRAPH } }]);
    const closure = dependencyClosure(h.store, [
      { id: idOf(h, "src/graph.ts", "a2") },
      { id: idOf(h, "src/graph.ts", "a1") },
    ]);
    expect(ids(closure.nodes)).toEqual(["1:b", "2:c"]);
    const cyc = dependencyClosure(h.store, [{ id: idOf(h, "src/graph.ts", "b") }]);
    expect(ids(cyc.nodes)).toEqual(["1:c"]);
    const withTarget = dependencyClosure(h.store, [
      { id: idOf(h, "src/graph.ts", "b") },
      { id: idOf(h, "src/graph.ts", "c") },
    ]);
    expect(withTarget.nodes).toEqual([]);
  });

  it("is the same for any order of the targets", async () => {
    const h = await scenario([{ label: "a", message: "Initial (#1)", files: { "src/graph.ts": GRAPH } }]);
    const t = ["a1", "h0", "d"].map((n) => ({ id: idOf(h, "src/graph.ts", n) }));
    expect(dependencyClosure(h.store, [...t].reverse())).toEqual(dependencyClosure(h.store, t));
  });

  it("holds 60 nodes counting the targets, cutting the highest ids of the last hop", async () => {
    const h = await scenario([{ label: "a", message: "Initial (#1)", files: { "src/fan.ts": FAN } }]);
    const closure = dependencyClosure(h.store, [{ id: idOf(h, "src/fan.ts", "root") }]);
    expect(closure.nodes).toHaveLength(MAX_CLOSURE_NODES - 1);
    expect(closure.nodes.every((n) => n.hop === 1)).toBe(true);
    expect(closure.nodes.map((n) => n.name)).toEqual(
      Array.from({ length: 59 }, (_, i) => `g${String(i).padStart(2, "0")}`),
    );
  });

  it("leaves out nodes of skipped paths and counts them", async () => {
    const h = await scenario([{ label: "a", message: "Initial (#1)", files: { "src/graph.ts": GRAPH } }]);
    const closure = dependencyClosure(
      h.store,
      [{ id: idOf(h, "src/graph.ts", "h0") }],
      new Set(["src/graph.ts"]),
    );
    expect(closure.nodes).toEqual([]);
    expect(closure.dropped).toBe(1);
  });

  it("leaves out functions of test files", async () => {
    const h = await scenario([
      {
        label: "a",
        message: "Initial (#1)",
        files: { "src/helper.test.ts": HELPERS, "src/uses.ts": WITH_TEST },
      },
    ]);
    const closure = dependencyClosure(h.store, [{ id: idOf(h, "src/uses.ts", "usesHelper") }]);
    expect(closure.nodes).toEqual([]);
  });
});
