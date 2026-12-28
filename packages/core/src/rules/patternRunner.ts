import { createRequire } from "node:module";
import { MessageChannel, type MessagePort, receiveMessageOnPort, Worker } from "node:worker_threads";
import { PACKS } from "../lang/packs/index.js";
import type { RegexRunner } from "../recipe/helpers/bounded-regex.js";
import type { PatternLang } from "./schema.js";

/**
 * Syntax patterns of forbid rules (spec section 14) are untrusted input: a small ast-grep rule over a large file can
 * match for minutes, inside a native call. The caller waits synchronously (`Atomics.wait`) on a worker thread, and the
 * worker hands each job to a child process of its own. `Worker.terminate` cannot interrupt a native call, and a
 * process does not exit while one of its threads is in it; a child process can be killed, so a job over budget ends.
 */

/** The longest the worker and its child may take to start; not counted in the run budget. */
const STARTUP_MS = 3000;
const MAX_MATCHES = 10_000;

/** A built-in grammar of `@ast-grep/napi`, or the name a language pack registers. */
export type PatternGrammar = string;

const TS_FILE = /\.(ts|mts|cts)$/;
const JS_FILE = /\.(js|mjs|cjs|jsx)$/;

/** The grammar that parses `file` for a rule of `lang`, or undefined when the rule does not cover the file. */
export function patternGrammar(lang: PatternLang, file: string): PatternGrammar | undefined {
  // JavaScript parses with the TSX grammar (`astLang` in `recipe/engine.ts`).
  if (lang === "ts") return TS_FILE.test(file) ? "TypeScript" : JS_FILE.test(file) ? "Tsx" : undefined;
  if (lang === "tsx") return file.endsWith(".tsx") ? "Tsx" : undefined;
  const pack = PACKS.find((p) => p.id === lang);
  return pack?.extensions.some((x) => file.endsWith(x)) ? pack.grammar.name : undefined;
}

/** Absolute paths of the native packages: a bare `require` in the child would resolve from the checked repository. */
export interface PatternModules {
  napi: string;
  grammars: Record<string, string>;
}

function resolveModules(): PatternModules | undefined {
  const require = createRequire(import.meta.url);
  let napi: string;
  try {
    napi = require.resolve("@ast-grep/napi");
  } catch {
    return undefined;
  }
  const grammars: Record<string, string> = {};
  for (const p of PACKS) {
    try {
      grammars[p.grammar.name] = require.resolve(p.grammar.package);
    } catch {
      // not installed: the rules of this language are skipped
    }
  }
  return { napi, grammars };
}

// Both sources are plain CommonJS run from a string, so nothing has to be shipped as a file next to the bundle.
const CHILD_SOURCE = `
const modules = JSON.parse(process.argv[1]);
const napi = require(modules.napi);
const registered = {};
for (const [name, file] of Object.entries(modules.grammars)) {
  try { registered[name] = require(file); } catch {}
}
try { napi.registerDynamicLanguage(registered); } catch {}
let last;
process.on("disconnect", () => process.exit(0));
process.on("message", (job) => {
  let res;
  try {
    const builtin = job.grammar === "TypeScript" || job.grammar === "Tsx";
    if (!builtin && !Object.hasOwn(registered, job.grammar)) res = { ok: false, reason: "unavailable" };
    else {
      if (!last || last.grammar !== job.grammar || last.text !== job.text) {
        const root = napi.parse(builtin ? napi.Lang[job.grammar] : job.grammar, job.text).root();
        last = { grammar: job.grammar, text: job.text, root };
      }
      const nodes = last.root.findAll({ rule: job.rule }).slice(0, job.max);
      res = { ok: true, matches: nodes.map((n) => n.range().start.index).sort((a, b) => a - b) };
    }
  } catch {
    res = { ok: false, reason: "invalid" };
  }
  process.send(res);
});
process.send({ ready: true });
`;

const WORKER_SOURCE = `
const { workerData } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const path = require("node:path");
const state = new Int32Array(workerData.sab);
const port = workerData.port;
const signal = () => { Atomics.store(state, 0, 1); Atomics.notify(state, 0); };
let ready = false;
const gone = () => {
  if (ready) port.postMessage({ ok: false, reason: "unavailable" });
  ready = false;
  signal();
};
const env = { ...process.env };
delete env.NODE_OPTIONS;
const child = spawn(process.execPath, ["-e", workerData.childSource, JSON.stringify(workerData.modules)], {
  stdio: ["ignore", "ignore", "ignore", "ipc"],
  cwd: path.dirname(workerData.modules.napi),
  env,
});
Atomics.store(state, 1, child.pid || 0);
child.on("error", gone);
child.on("exit", gone);
child.on("message", (m) => {
  if (m.ready) ready = true;
  port.postMessage(m);
  signal();
});
port.on("message", (job) => child.send(job, (e) => { if (e) gone(); }));
`;

export type PatternResult =
  | { ok: true; matches: number[] }
  | { ok: false; reason: "timeout" | "invalid" | "unavailable" };

/**
 * Runs ast-grep rules under the job budget and the run budget of `clock`, the run's `RegexRunner`, so regex and
 * pattern rules spend the same time. Call `close` when the run is over.
 */
export class PatternRunner {
  private worker: Worker | null = null;
  private state: Int32Array | null = null;
  private port: MessagePort | null = null;
  private failed = false;

  constructor(
    private readonly clock: RegexRunner,
    private readonly modules: PatternModules | undefined = resolveModules(),
  ) {}

  private start(): boolean {
    if (this.worker) return true;
    if (this.failed || this.modules === undefined) return false;
    try {
      // [0]: set when the worker has posted something; [1]: the child's process id.
      const sab = new SharedArrayBuffer(8);
      const state = new Int32Array(sab);
      const { port1, port2 } = new MessageChannel();
      const worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: { sab, port: port2, childSource: CHILD_SOURCE, modules: this.modules },
        transferList: [port2],
      });
      worker.unref();
      worker.on("error", () => {});
      this.worker = worker;
      this.state = state;
      this.port = port1;
      Atomics.wait(state, 0, 0, STARTUP_MS);
      const hello = receiveMessageOnPort(port1)?.message as { ready?: boolean } | undefined;
      if (hello?.ready === true) return true;
    } catch {
      // unavailable
    }
    this.failed = true;
    this.close();
    return false;
  }

  /** The start offsets (UTF-16) of the rule's matches in `text`. */
  run(rule: Record<string, unknown>, grammar: PatternGrammar, text: string): PatternResult {
    if (this.clock.leftMs <= 0) return { ok: false, reason: "timeout" };
    if (!this.start() || !this.state || !this.port || !this.worker) {
      return { ok: false, reason: "unavailable" };
    }
    const budget = Math.min(this.clock.jobBudgetMs, this.clock.leftMs);
    Atomics.store(this.state, 0, 0);
    this.port.postMessage({ rule, grammar, text, max: MAX_MATCHES });
    const t0 = performance.now();
    Atomics.wait(this.state, 0, 0, budget);
    this.clock.charge(performance.now() - t0);
    if (Atomics.load(this.state, 0) !== 1) {
      this.close();
      return { ok: false, reason: "timeout" };
    }
    const msg = receiveMessageOnPort(this.port)?.message as PatternResult | undefined;
    return msg ?? { ok: false, reason: "unavailable" };
  }

  /** Kills the child and terminates the worker. */
  close(): void {
    const pid = this.state ? Atomics.load(this.state, 1) : 0;
    if (pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    void this.worker?.terminate();
    this.port?.close();
    this.worker = null;
    this.state = null;
    this.port = null;
  }
}
