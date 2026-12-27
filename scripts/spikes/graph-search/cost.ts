/** Times the prototype hook and three ways to do nothing. Each run is a shell command, as Claude Code starts a hook. */
import { spawnSync } from "node:child_process";
import { cpus, loadavg } from "node:os";

export const RUNS = 50;
export const ON_MEDIAN_BAR_MS = 300;
export const ON_P95_BAR_MS = 600;
export const OFF_BAR_MS = 20;

export interface Timing {
  runs: number;
  median_ms: number;
  p95_ms: number;
}

export function summary(times: number[]): Timing {
  const sorted = [...times].sort((a, b) => a - b);
  // Nearest rank.
  const at = (q: number): number => Math.round((sorted[Math.ceil(q * sorted.length) - 1] ?? 0) * 10) / 10;
  return { runs: sorted.length, median_ms: at(0.5), p95_ms: at(0.95) };
}

/** Runs `command` `runs` times after one warm-up run; `check` sees the output, so a hook that did nothing fails. */
export function time(
  command: string,
  input: string,
  env: NodeJS.ProcessEnv,
  runs: number,
  check: (stdout: string) => boolean,
): Timing {
  const times: number[] = [];
  for (let i = 0; i <= runs; i++) {
    const start = process.hrtime.bigint();
    const r = spawnSync("/bin/sh", ["-c", command], { input, env, encoding: "utf8" });
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    if (r.status !== 0 || !check(r.stdout)) throw new Error("a timed command did not do what it should");
    if (i > 0) times.push(ms);
  }
  return summary(times);
}

/** One-minute load average per core, times 100: how busy the machine was. */
export const loadPercent = (): number => Math.round(((loadavg()[0] ?? 0) / cpus().length) * 100);
