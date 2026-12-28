import { createRequire } from "node:module";
import { MessageChannel, type MessagePort, receiveMessageOnPort, Worker } from "node:worker_threads";
import { PACKS } from "../lang/packs/index.js";
import { REGEX_JOB_BUDGET_MS, REGEX_RUN_BUDGET_MS } from "../recipe/helpers/bounded-regex.js";
import type { PatternLang } from "./schema.js";

/**
 * Syntax patterns of forbid rules (spec section 14) are untrusted input: a small ast-grep rule over a large file can
 * match for minutes, inside a native call. The caller waits synchronously (`Atomics.wait`) on a worker thread, and the
 * worker hands each job to a child process of its own. `Worker.terminate` cannot interrupt a native call, and a
 * process does not exit while one of its threads is in it; a child process can be killed, so a job over budget ends.
 */

/**
 * The time all starts of the worker and its child may take together in one run (a job over budget costs a new start).
 * It is not counted in the run budget. A caller that is not a hook gives more.
 */
export const PATTERN_STARTUP_MS = 500;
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

// The sources are plain CommonJS run from strings, so nothing has to be shipped as a file next to the bundle.

// A thread of the child: a native match blocks the main thread, so only another one can end the process when the
// parent is gone. It compares with the pid it was given, so a parent that died before it started is seen too. On
// Windows \`ppid\` does not change when the parent dies; the signal 0 probe answers there.
const WATCHDOG_SOURCE = `
const { workerData: parent } = require("node:worker_threads");
const check = () => {
  let alive = process.platform === "win32" || process.ppid === parent;
  if (alive) {
    try { process.kill(parent, 0); } catch (e) { alive = e.code === "EPERM"; }
  }
  if (!alive) process.kill(process.pid, "SIGKILL");
};
check();
setInterval(check, 100);
`;

/** Run with `node -e`; the arguments are the `PatternModules` as JSON and the parent's process id. */
export const PATTERN_CHILD_SOURCE = `
const { Worker } = require("node:worker_threads");
const watchdog = new Worker(${JSON.stringify(WATCHDOG_SOURCE)}, { eval: true, workerData: Number(process.argv[2]) });
watchdog.unref();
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
watchdog.once("online", () => process.send({ ready: true }));
`;

const WORKER_SOURCE = `
const { workerData } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const path = require("node:path");
const state = new Int32Array(workerData.sab);
const port = workerData.port;
const signal = () => { Atomics.store(state, 0, 1); Atomics.notify(state, 0); };
let ready = false;
// The pid of a child that is gone is cleared first: another process may get it.
const gone = () => {
  Atomics.store(state, 1, 0);
  if (ready) port.postMessage({ ok: false, reason: "unavailable" });
  ready = false;
  signal();
};
const env = { ...process.env };
delete env.NODE_OPTIONS;
const args = ["-e", workerData.childSource, JSON.stringify(workerData.modules), String(process.pid)];
const child = spawn(process.execPath, args, {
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
 * Runs ast-grep rules under a job budget, a run budget and a startup allowance. The budgets have the sizes of the
 * regex ones but are its own, so pattern rules cannot use up the time of regex rules. Call `close` when the run is over.
 */
export class PatternRunner {
  private worker: Worker | null = null;
  private state: Int32Array | null = null;
  private port: MessagePort | null = null;
  private failed = false;
  private spentMs = 0;

  constructor(
    private readonly jobBudgetMs: number = REGEX_JOB_BUDGET_MS,
    private readonly runBudgetMs: number = REGEX_RUN_BUDGET_MS,
    private startupMs: number = PATTERN_STARTUP_MS,
    private readonly modules: PatternModules | undefined = resolveModules(),
  ) {}

  /** What is left of the startup allowance. */
  get startupLeftMs(): number {
    return this.startupMs;
  }

  /** The child's process id; 0 when there is none. */
  get childPid(): number {
    return this.state ? Atomics.load(this.state, 1) : 0;
  }

  private start(): "ok" | "timeout" | "unavailable" {
    if (this.worker) return "ok";
    if (this.failed || this.modules === undefined) return "unavailable";
    if (this.startupMs <= 0) return "timeout";
    try {
      const t0 = performance.now();
      // [0]: set when the worker has posted something; [1]: the child's process id.
      const sab = new SharedArrayBuffer(8);
      const state = new Int32Array(sab);
      const { port1, port2 } = new MessageChannel();
      const worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: { sab, port: port2, childSource: PATTERN_CHILD_SOURCE, modules: this.modules },
        transferList: [port2],
      });
      worker.unref();
      worker.on("error", () => {});
      this.worker = worker;
      this.state = state;
      this.port = port1;
      Atomics.wait(state, 0, 0, this.startupMs);
      const answered = Atomics.load(state, 0) === 1;
      this.startupMs -= performance.now() - t0;
      if (!answered) {
        this.startupMs = 0;
        this.close();
        return "timeout";
      }
      const hello = receiveMessageOnPort(port1)?.message as { ready?: boolean } | undefined;
      if (hello?.ready === true) return "ok";
    } catch {
      // unavailable
    }
    this.failed = true;
    this.close();
    return "unavailable";
  }

  /** The start offsets (UTF-16) of the rule's matches in `text`. */
  run(rule: Record<string, unknown>, grammar: PatternGrammar, text: string): PatternResult {
    const left = this.runBudgetMs - this.spentMs;
    if (left <= 0) return { ok: false, reason: "timeout" };
    // A child that died between jobs: start another one, within the allowance.
    if (this.worker && this.childPid === 0) this.close();
    const started = this.start();
    if (started !== "ok") return { ok: false, reason: started };
    if (!this.state || !this.port) return { ok: false, reason: "unavailable" };
    Atomics.store(this.state, 0, 0);
    this.port.postMessage({ rule, grammar, text, max: MAX_MATCHES });
    const t0 = performance.now();
    Atomics.wait(this.state, 0, 0, Math.min(this.jobBudgetMs, left));
    this.spentMs += performance.now() - t0;
    if (Atomics.load(this.state, 0) !== 1) {
      this.close();
      return { ok: false, reason: "timeout" };
    }
    const msg = receiveMessageOnPort(this.port)?.message as PatternResult | undefined;
    if (this.childPid === 0) this.close();
    return msg ?? { ok: false, reason: "unavailable" };
  }

  /** Kills the child and terminates the worker. */
  close(): void {
    const pid = this.childPid;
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
