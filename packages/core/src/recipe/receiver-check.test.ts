import { spawn } from "node:child_process";
import { cpus } from "node:os";
import { Lang, parse } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import type { AdapterFileContext } from "../adapters/framework.js";
import { expectProportional } from "../testing/ratio.js";
import { RegexRunner } from "./helpers/bounded-regex.js";
import { receiverDeclOf } from "./helpers/receiver-decl.js";
import { runFailure } from "./helpers/text-rules.js";
import { RECIPE_TEMPLATES } from "./templates.js";
import { indexGraph, makeRepo } from "./testkit.js";

// The receiver check of request rules (`receiverDecl`, spec section 5): one verdict per declaration, scope by
// ancestor, one declaration index per file, whatever the load of the machine.

const axiosRules = RECIPE_TEMPLATES.find((t) => t.id === "axios")?.rules ?? [];
const recipe = JSON.stringify({ version: 1, helpers: [], rules: axiosRules });
const base = {
  "package.json": '{ "name": "x", "private": true, "dependencies": { "axios": "^1.7.0" } }',
  ".codeplumb/recipe.json": recipe,
};
const INSTANCE = 'const api = axios.create({ baseURL: "/api" });';

/** `<caller> <rule>/<reason> <label>` of the gaps and `<caller> edge` of the links the recipe rules made. */
async function sitesOf(files: Record<string, string>): Promise<string[]> {
  const g = await indexGraph((await makeRepo({ ...base, ...files })).dir);
  const caller = (id: string): string => id.split("#").pop() ?? id;
  return [
    ...g.nodes
      .filter((n) => n.kind === "client_call" && String(n.data.rule).startsWith("recipe"))
      .map((n) => `${caller(String(n.data.caller))} ${String(n.data.reason)} ${n.label}`),
    ...g.edges.filter((e) => e.kind === "requests").map((e) => `${caller(e.src)} edge ${e.dst}`),
  ].sort();
}

/** Busy loops in processes of their own, two for each core, started and stopped by the test. */
function busyLoop(): { stop: () => void } {
  const ps = Array.from({ length: cpus().length * 2 }, () =>
    spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }),
  );
  return { stop: () => ps.forEach((p) => void p.kill("SIGKILL")) };
}

describe("one verdict per declaration", () => {
  it("10,000 calls on a Map in 100 files, beside a busy loop, do not stop the real call after them from being read", async () => {
    const files: Record<string, string> = {};
    for (let f = 0; f < 100; f++)
      files[`src/decoy${String(f).padStart(3, "0")}.ts`] =
        `const cache = new Map<string, string>();\nexport function d${f}() {\n${'  cache.get("/k");\n'.repeat(100)}}\n`;
    files["src/zreal.ts"] =
      `import axios from "axios";\n${INSTANCE}\nexport function real() { return api.get("/users"); }\n`;
    const loop = busyLoop();
    try {
      expect(await sitesOf(files)).toEqual(["real no_endpoint GET /api/users"]);
    } finally {
      loop.stop();
    }
  }, 120_000);

  it("2,000 calls on one instance give 2,000 sites on each of 10 runs, beside a busy loop", async () => {
    const calls = Array.from({ length: 2000 }, (_, i) => `  api.get("/orders/${i}");`).join("\n");
    const files = {
      "src/many.ts": `import axios from "axios";\n${INSTANCE}\nexport function many() {\n${calls}\n}\n`,
    };
    const loop = busyLoop();
    try {
      for (let run = 0; run < 10; run++) expect((await sitesOf(files)).length, `run ${run}`).toBe(2000);
    } finally {
      loop.stop();
    }
  }, 300_000);
});

describe("a declaration counts only in the scopes around the use", () => {
  it("an instance declared in another function is not the `api` of an import", async () => {
    const sites = await sitesOf({
      "src/store.ts": "export const api = new Map<string, string>();\n",
      "src/use.ts": `import axios from "axios";
import { api } from "./store";
export function real() { const api = axios.create({ baseURL: "/api" }); return api.get("/users"); }
export function notHttp() { return api.get("/users"); }
`,
    });
    expect(sites).toEqual(["real no_endpoint GET /api/users"]);
  });

  it("a top-level instance still serves every function, and a nearer declaration shadows it", async () => {
    const sites = await sitesOf({
      "src/use.ts": `import axios from "axios";
${INSTANCE}
export const a = () => api.get("/a");
export function b() { return api.get("/b"); }
export class C { m() { return api.get("/c"); } }
export function shadowedByParam(api: Map<string, string>) { return api.get("/p"); }
export function shadowedByLocal() { const api = new Map<string, string>(); return api.get("/l"); }
export function shadowedInBlock() { { const api = new Map<string, string>(); api.get("/blk"); } return api.get("/after"); }
export const shadowedByArrow = (api) => api.get("/arrow");
export function loop() { for (const api of [new Map()]) api.get("/for"); }
`,
    });
    expect(sites).toEqual(
      [
        "a no_endpoint GET /api/a",
        "b no_endpoint GET /api/b",
        "C.m no_endpoint GET /api/c",
        "shadowedInBlock no_endpoint GET /api/after",
      ].sort(),
    );
  });
});

describe("the declaration lookup", () => {
  const source = (n: number): string =>
    `import axios from "axios";\n${INSTANCE}\nexport function f() {\n${'  api.get("/k");\n'.repeat(n)}}\n`;
  /** Reads the receiver of every `.get("/k")` call of a file of n calls, with the index of a fresh run. */
  const lookups = (n: number): (() => number) => {
    const root = parse(Lang.TypeScript, source(n)).root();
    const calls = root.findAll('$R.get("/k")');
    const file = { fileId: "f.ts" } as AdapterFileContext;
    expect(calls.length).toBe(n);
    return () => {
      const deps = { rootOf: () => root, fileOf: () => undefined };
      let found = 0;
      for (const c of calls) {
        const recv = c.getMatch("R");
        if (recv && receiverDeclOf(file, recv, deps)) found++;
      }
      return found;
    };
  };

  it("costs time in proportion to the calls of one file (n and 8n)", { timeout: 120_000, retry: 2 }, () => {
    const small = lookups(250);
    const big = lookups(2000);
    expect(small()).toBe(250);
    expect(big()).toBe(2000);
    expectProportional(small, big, 8);
  });
});

describe("the limit named in the message", () => {
  it("a job that runs out of its own 100 ms says so, a run that runs out of 400 ms says that", () => {
    const hostile = `${"a".repeat(100_000)}!`;
    const job = new RegexRunner(50, 5000);
    const r1 = job.run("(a+)+$", "gm", hostile);
    job.close();
    expect(r1).toMatchObject({ ok: false, reason: "timeout" });
    expect(runFailure(r1 as never, job)).toBe("regex exceeded 50 ms");
    const run = new RegexRunner(60, 90);
    const r2 = run.run("(a+)+$", "gm", hostile);
    const r3 = run.run("(a+)+$", "gm", hostile);
    run.close();
    expect(r2).toMatchObject({ ok: false });
    expect(runFailure(r3 as never, run)).toBe("regex exceeded 90 ms for the run");
  });
});
