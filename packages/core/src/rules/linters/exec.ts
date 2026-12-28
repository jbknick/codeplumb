/** Starts one linter: an argument array, no shell, a time limit and an output limit (spec section 14, "Lint rules"). */
import { spawn } from "node:child_process";
import path from "node:path";

export const LINT_TIMEOUT_MS = 60_000;
export const LINT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

export type ExecResult = { code: number; stdout: string; stderr: string } | { failed: string };

export interface ExecOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  maxBytes?: number;
  /** Epoch ms after which nothing runs: a linter gets what is left of it, and none is started once it has passed. */
  deadline?: number;
}

/**
 * The environment of a linter: no relative `PATH` entry (it would resolve inside the repository), and nothing that
 * lets cargo, rustup or go fetch a toolchain or a module.
 */
export function lintEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ...env,
    PATH: (env.PATH ?? "")
      .split(path.delimiter)
      .filter((d) => path.isAbsolute(d))
      .join(path.delimiter),
    NO_COLOR: "1",
    CARGO_NET_OFFLINE: "true",
    RUSTUP_AUTO_INSTALL: "0",
    GOTOOLCHAIN: "local",
    GOPROXY: "off",
  };
  delete out.FORCE_COLOR;
  return out;
}

export function execLinter(file: string, args: readonly string[], options: ExecOptions): Promise<ExecResult> {
  const perStart = options.timeoutMs ?? LINT_TIMEOUT_MS;
  const left = options.deadline === undefined ? perStart : options.deadline - Date.now();
  if (left <= 0) return Promise.resolve({ failed: "not started: the time limit of this call was reached" });
  const timeoutMs = Math.min(perStart, left);
  const maxBytes = options.maxBytes ?? LINT_MAX_OUTPUT_BYTES;
  return new Promise((resolve) => {
    // Its own process group, so the limits also end what the linter started.
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: lintEnv(options.env),
      shell: false,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let failed: string | undefined;
    const kill = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    // Once the linter has exited, the exit handler has ended its group, and the group's id may be another's.
    const killRunning = (): void => {
      if (child.exitCode === null && child.signalCode === null) kill();
    };
    // Raises the signal again only when nothing else listens: a server that closes on it is left to do so.
    const interrupted = (signal: NodeJS.Signals): void => {
      killRunning();
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    // First in line, so that a listener of another is still counted when this one runs.
    for (const s of signals) process.prependOnceListener(s, interrupted);
    // `process.exit` ends this process only: the linter has a group of its own.
    process.once("exit", killRunning);
    // A limit settles at once: a descendant in a session of its own survives the kill and may hold the pipes open.
    const stop = (why: string): void => {
      failed = why;
      killRunning();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      done({ failed: why });
    };
    const timer = setTimeout(() => stop(`timed out after ${Math.ceil(timeoutMs / 1000)} s`), timeoutMs);
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) stop("printed too much output");
      else into.push(chunk);
    };
    child.stdout.on("data", collect(out));
    child.stderr.on("data", collect(err));
    const done = (result: ExecResult): void => {
      clearTimeout(timer);
      for (const s of signals) process.removeListener(s, interrupted);
      process.removeListener("exit", killRunning);
      resolve(result);
    };
    child.on("error", (e) => done({ failed: e.message }));
    // What the linter started and left running ends with it.
    child.on("exit", kill);
    child.on("close", (code, signal) => {
      if (failed !== undefined) done({ failed });
      else if (code === null) done({ failed: `ended by ${signal}` });
      else done({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
}
